import * as fs from 'node:fs'
import { join, relative } from 'node:path'
import type { CodexHomeGrant } from './codex-home-grant.ts'
import { codexSessionBinding } from './codex-session-binding.ts'
import { openCodexLog } from './codex-session-tree.ts'
import type { GroupTokens } from '../shared/dispatch.ts'
import { partOf, type PartSpan } from '../shared/group-tasks.ts'
import type { SessionUsage } from '../shared/project-usage.ts'

/** 主进程核对过的一份日志。读之前再比一次设备号和节点号，文件被换掉就不读。额外添加的目录带授权，从核对过的目录句柄逐级打开。 */
export interface UsageLog { id: string; agent: 'codex' | 'claude'; path: string; home: string; grant?: CodexHomeGrant; dev: string; ino: string; mtime: number; created: number }
/** 另开的事的副本目录与原项目目录的对应关系，用于把副本里的用量算回原项目。 */
export interface CopyOrigin { copy: string; dir: string }
/** archive 是当前 Codex 主目录，只在它下面找归档。 */
export interface LogUsageRequest {
  logs: UsageLog[]
  archive?: { home: string; dev: string; ino: string } | undefined
  copies?: readonly CopyOrigin[] | undefined
  now: number
}

export type GroupLog = Pick<UsageLog, 'path' | 'dev' | 'ino'> & (
  { agent: 'claude'; session?: string; /** 帮手自己的编号，主对话的日志没有。 */ helper?: string } | { /** 存下的用量按它认。同一件活打回重做的几轮用同一个，缺了用日志路径。 */ source?: string; /** 有一轮的日志读不到，算出来的数偏少。 */ partial?: true; id?: string; checkRun?: string; taskAt?: number; agent: 'codex' | 'antigravity'; session: string; startedAt: number; endedAt?: number }
)
/** 成效统计用的一份派活日志（Codex 为 rollout，Antigravity 为 events.jsonl）。 */
export interface EffectLog {
  agent: 'codex' | 'antigravity'
  /** 这份日志对应的会话编号（Codex thread_id / Antigravity conversation_id），用于跨文件去重。 */
  session?: string
  path: string
  dev: string
  ino: string
}
/** 成效统计按单次派活起止时间截取的一份日志；job 为空时是只读续接或临时目录等排除时段，只挡住不计入任何活。 */
export interface EffectLogWindow extends EffectLog {
  job?: string
  startedAt: number
  endedAt?: number
}
export interface EffectUsageRequest {
  logs: EffectLogWindow[]
}
export interface EffectUsageResult {
  totals: Record<string, number>
  /** 必要日志读不到或触到读取上限的活编号。 */
  incomplete: string[]
}
export interface GroupUsageRequest {
  key: string
  now: number
  sessions: string[]
  logs: GroupLog[]
  owners?: Record<string, string>
  /** 从什么时候起在替哪句话干。session 是哪份日志：对话编号，或帮手自己的编号。 */
  turns?: { session: string; at: number; origin: string }[]
  parts: ({ id: string } & PartSpan)[]
}
/** 一份日志（派活按每次派出分开）贡献的用量。日志被清掉后，靠存下的这份接着算。 */
export interface UsageSource { today: GroupTokens; tasks: Record<string, GroupTokens> }
export interface GroupUsage {
  sources: Map<string, UsageSource>
  today: GroupTokens
  tasks: Map<string, GroupTokens>
  last: Map<string, number>
  lastAt: number
}

type Entry = { tokens: number; at: number }
interface FileState {
  file: string
  size: number
  mtime: bigint
  offset: number
  /** 上次读到的位置之前的一小段，对不上说明日志改写过，要从头读。 */
  edge: Buffer
  cwd: string
  session: string
  entries: Map<string, Entry>
  /** 有用量记录缺日期，或有一行太长没读。 */
  incomplete: boolean
  total?: number
}

const CHUNK = 8 * 1024 * 1024
/** 单行超过这个长度就跳过，不让一条超大的工具输出占住内存。 */
const MAX_LINE = 64 * 1024 * 1024
/** 成效统计读单份日志的大小上限，超过即标记不完整、不计入用量。 */
const MAX_EFFECT_FILE_BYTES = 256 * 1024 * 1024
const EDGE = 256

interface ReadLimits {
  maxLine?: number
  maxFileBytes?: number
}
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const stripSlash = (path: string) => path.length > 1 ? path.replace(/\/+$/u, '') : path
const canonicalDir = (path: string) => stripSlash(path).replace(/^\/private(?=\/(?:var|tmp)(?:\/|$))/u, '')

/** 把另开的事的副本目录还原成原项目目录；副本删掉后仍按登记表匹配。 */
export function originOf(cwd: string, copies?: readonly CopyOrigin[]): string {
  if (!cwd || !copies?.length) return cwd
  const target = canonicalDir(cwd)
  let matched: CopyOrigin | undefined
  let bestLength = -1
  for (const entry of copies) {
    const copy = canonicalDir(entry.copy)
    if (!copy || copy === '/' || !entry.dir) continue
    if ((target === copy || target.startsWith(copy + '/')) && copy.length > bestLength) {
      matched = entry
      bestLength = copy.length
    }
  }
  return matched ? stripSlash(matched.dir) : cwd
}

/** 从群登记里取出全部另开的事的副本到原项目目录的映射，已删掉的副本也保留在记录里。 */
export function copyOriginsOf(index: Readonly<Record<string, unknown>>, parentDirs?: ReadonlyMap<string, string>): CopyOrigin[] {
  const origins: CopyOrigin[] = []
  const seen = new Set<string>()
  const push = (copy: unknown, dir: string) => {
    if (typeof copy !== 'string' || !copy.startsWith('/')) return
    const normalized = stripSlash(copy)
    if (normalized === '/' || seen.has(normalized)) return
    seen.add(normalized)
    origins.push({ copy: normalized, dir })
  }
  for (const value of Object.values(index)) {
    const entry = object(value)
    const thing = object(entry?.thing)
    const parent = typeof thing?.parent === 'string' ? thing.parent : ''
    if (!parent) continue
    const parentEntry = object(index[parent])
    const rawParentDir = (typeof parentEntry?.dir === 'string' && parentEntry.dir)
      || parentDirs?.get(parent)
      || (parent.startsWith('dir:') ? parent.slice(4) : '')
    if (!rawParentDir.startsWith('/')) continue
    const parentDir = stripSlash(rawParentDir)
    push(thing?.copy, parentDir)
    push(entry?.dir, parentDir)
  }
  return origins
}

export function startOfDay(now: number, daysAgo = 0) {
  const day = new Date(now)
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - daysAgo).getTime()
}

function ingest(state: FileState, agent: GroupLog['agent'], line: Buffer) {
  // 只解析带用量的行，外加找到工作目录或会话编号之前的行。正文不解析也不留存。
  const relevant = line.includes(agent === 'codex' ? '"token_count"' : '"usage"') || (agent === 'antigravity' && line.includes('"input_tokens"'))
  const needMeta = (!state.cwd && line.includes('"cwd"'))
    || (!state.session && ((agent === 'codex' && line.includes('"session_meta"'))
      || (agent === 'antigravity' && line.includes('"conversation_id"'))))
  if (!relevant && !needMeta) return
  let row
  try { row = object(JSON.parse(line.toString())) } catch { return }
  if (!row) return
  const payload = object(row.payload)
  if (!state.cwd) {
    const cwd = agent === 'claude' ? row.cwd : row.type === 'session_meta' || row.type === 'turn_context' ? payload?.cwd : undefined
    if (typeof cwd === 'string' && cwd.startsWith('/')) state.cwd = cwd
  }
  if (agent === 'codex' && !state.session && row.type === 'session_meta' && typeof payload?.id === 'string') {
    state.session = payload.id.toLowerCase()
  }
  if (agent === 'antigravity' && !state.session && typeof row.conversation_id === 'string' && row.conversation_id) {
    state.session = row.conversation_id.toLowerCase()
  }
  if (!relevant) return
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : typeof row.timestamp === 'number' ? row.timestamp : NaN
  if (agent === 'antigravity') {
    const step = object(row.step_update) ?? (row.type === 'step_update' ? row : undefined)
    // 只读的活没有派活脚本记的那份，看的是它自己的对话记录：用量和时间直接写在这一行上。
    const own = step === undefined && row.step_index !== undefined
    const usage = own ? row : object(step?.usage)
    if (!usage) return
    const input = count(usage.input_tokens), cache = count(usage.cache_read_tokens ?? 0), output = count(usage.output_tokens ?? 0)
    if (input === undefined || cache === undefined || output === undefined) return
    const tokens = input + cache + output
    const stepId = step?.step_id ?? step?.step_index ?? step?.id ?? row.step_id ?? row.step_index
    const id = stepId === undefined ? 'offset:' + state.offset : 'step:' + stepId
    if (tokens > (state.entries.get(id)?.tokens ?? 0)) state.entries.set(id, { tokens, at: own && typeof row.created_at === 'string' ? Date.parse(row.created_at) : at })
    return
  }
  if (agent === 'codex') {
    if (payload?.type !== 'token_count') return
    const info = object(payload.info)
    const total = count(object(info?.total_token_usage)?.total_tokens)
    if (total === undefined || total === state.total) return
    if (!Number.isFinite(at)) { state.incomplete = true; return }
    const last = count(object(info?.last_token_usage)?.total_tokens)
    // 日志记的是累计数。第一条和累计数回退时，只有本次用量可信。
    const tokens = state.total === undefined || total < state.total ? last ?? total : total - state.total
    state.total = total
    // 同一会话复制或搬到归档后，累计数和时间都一样，按这两个值认出重复。
    state.entries.set(`${at}:${total}`, { tokens, at })
    return
  }
  const message = object(row.message)
  const usage = object(message?.usage)
  if (row.type !== 'assistant' || typeof message?.id !== 'string' || !usage) return
  let tokens = 0
  for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    const value = count(usage[key] ?? 0)
    if (value === undefined) return
    tokens += value
  }
  if (!Number.isFinite(at)) { state.incomplete = true; return }
  // 同一条回复会分几次写入，取最大的一次。
  const prior = state.entries.get(message.id)
  if (!prior || tokens > prior.tokens) state.entries.set(message.id, { tokens, at })
}

/** 读完关闭 fd。 */
function read(fd: number, log: UsageLog | GroupLog | EffectLog, previous: FileState | undefined, limits?: ReadLimits): FileState {
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    if (!info.isFile() || String(info.dev) !== log.dev || String(info.ino) !== log.ino) throw new Error('日志已被替换')
    const file = `${log.dev}:${log.ino}`
    const size = Number(info.size)
    const maxLine = limits?.maxLine ?? MAX_LINE
    if (limits?.maxFileBytes !== undefined && size > limits.maxFileBytes) {
      return { file, size, mtime: info.mtimeNs, offset: 0, edge: Buffer.alloc(0), cwd: '', session: '', entries: new Map(), incomplete: true }
    }
    let state: FileState = { file, size, mtime: info.mtimeNs, offset: 0, edge: Buffer.alloc(0), cwd: '', session: '', entries: new Map(), incomplete: false }
    // 大小没变却改过，是原地改写，从头读。
    if (previous?.file === file && size >= previous.offset && (size !== previous.size || info.mtimeNs === previous.mtime)) {
      const edge = Buffer.alloc(previous.edge.length)
      fs.readSync(fd, edge, 0, edge.length, previous.offset - edge.length)
      if (edge.equals(previous.edge)) state = Object.assign(previous, { size, mtime: info.mtimeNs })
    }
    let pending: Buffer[] = []
    let pendingBytes = 0
    let position = state.offset
    while (position < size) {
      const block = Buffer.allocUnsafe(Math.min(CHUNK, size - position))
      const bytes = fs.readSync(fd, block, 0, block.length, position)
      if (!bytes) break
      position += bytes
      let start = 0
      for (let end = block.indexOf(10); end >= 0 && end < bytes; end = block.indexOf(10, start)) {
        const part = block.subarray(start, end)
        const length = pendingBytes + part.length
        if (length <= maxLine) ingest(state, log.agent, pending.length ? Buffer.concat([...pending, part]) : part)
        else state.incomplete = true
        state.offset += length + 1
        state.edge = Buffer.from(block.subarray(Math.max(0, end + 1 - EDGE), end + 1))
        pending = []; pendingBytes = 0
        start = end + 1
      }
      const rest = block.subarray(start, bytes)
      pendingBytes += rest.length
      if (pendingBytes <= maxLine) pending.push(rest)
      else {
        pending = []
        state.incomplete = true
      }
    }
    // 最后一行可以没有换行。写完整了就算进来，半行留到下次。
    const tail = pendingBytes <= maxLine ? Buffer.concat(pending) : undefined
    if (tail?.at(-1) === 125) {
      try { JSON.parse(tail.toString()) } catch { return state }
      ingest(state, log.agent, tail)
      state.offset += tail.length
      state.edge = Buffer.from(tail.subarray(-EDGE))
    }
    return state
  } finally {
    fs.closeSync(fd)
  }
}

/** 群统计和成效统计共用：按派活起止时间截取日志条目。脚本只记到秒，交界的一秒只归后派的活。 */
function runOfEntry<T extends { startedAt: number; endedAt?: number }>(runs: readonly T[], at: number): T | undefined {
  const run = Number.isFinite(at) ? partOf(runs, at) : runs[0]
  if (!run || (run.endedAt !== undefined && Number.isFinite(at) && at >= run.endedAt + 1000)) return undefined
  return run
}

const ARCHIVE = 'archived_sessions'
/** 帮手开口，和监控台记下它在替哪句话干，前后差不了这么多。 */
const HELPER_SLACK_MS = 60_000

/** 固定住核对过的主目录，归档清单和每个文件都从这个句柄逐级打开，中途换成链接也读不到别处。 */
function openArchive({ home, dev, ino }: NonNullable<LogUsageRequest['archive']>) {
  const fd = fs.openSync(home, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  const info = fs.fstatSync(fd, { bigint: true })
  if (String(info.dev) === dev && String(info.ino) === ino) return fd
  fs.closeSync(fd)
  throw new Error('Codex 目录已被替换')
}

async function archivedLogs(home: string, root: number, since: number, problem: () => void): Promise<UsageLog[]> {
  let names: string[]
  try { names = await codexSessionBinding().lookup(root, ARCHIVE, true) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') problem()
    return []
  }
  return names.filter(name => /^rollout-.*\.jsonl$/u.test(name)).flatMap((name): UsageLog[] => {
    const path = join(home, ARCHIVE, name)
    try {
      // 这里只按时间筛选，真正读的时候从句柄打开并核对是同一个文件。
      const info = fs.lstatSync(path, { bigint: true })
      if (!info.isFile() || Number(info.mtimeMs) < since) return []
      return [{ id: 'codex:' + path, agent: 'codex', path, home, dev: String(info.dev), ino: String(info.ino), mtime: Number(info.mtimeMs), created: Number(info.birthtimeMs) }]
    } catch { problem(); return [] }
  })
}

/** 按会话统计今天和近 7 天的用量。只读新增的部分，读过的数字留在内存里。 */
export class LogUsage {
  private readonly states = new Map<string, FileState>()

  async read({ logs, archive, copies, now }: LogUsageRequest): Promise<{ sessions: SessionUsage[]; partial: boolean }> {
    const today = startOfDay(now), since = startOfDay(now, 6)
    let partial = false
    const problem = () => { partial = true }
    let root: number | undefined
    if (archive) try { root = openArchive(archive) } catch { problem() }
    // 续接和分支会把旧回复抄进新日志，同一条回复只算在最早的会话里。
    const replies = new Map<string, { log: UsageLog; entry: Entry }>()
    try {
      const archived = new Set(root === undefined ? [] : await archivedLogs(archive!.home, root, since, problem))
      const recent = [...logs.filter(log => log.mtime >= since), ...archived]
      const live = new Set(recent.map(log => log.path))
      for (const path of this.states.keys()) if (!live.has(path)) this.states.delete(path)
      for (const log of recent.sort((a, b) => a.created - b.created || a.path.localeCompare(b.path))) {
        let state: FileState
        try {
          const fd = archived.has(log) ? await codexSessionBinding().lookup(root!, relative(archive!.home, log.path), false)
            : log.grant ? (await openCodexLog(log.grant, relative(log.grant.sessions, log.path))).fd
              : fs.openSync(log.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
          state = read(fd, log, this.states.get(log.path))
        } catch { problem(); this.states.delete(log.path); continue }
        for (const [id, entry] of state.entries) if (entry.at < since) state.entries.delete(id)
        this.states.set(log.path, state)
        if (state.incomplete) problem()
        for (const [id, entry] of state.entries) {
          const key = log.agent === 'claude' ? id : [log.home, state.session || log.path, id].join(':')
          const prior = replies.get(key)
          if (!prior) replies.set(key, { log, entry })
          else if (entry.tokens > prior.entry.tokens) prior.entry = { tokens: entry.tokens, at: prior.entry.at }
        }
      }
    } finally { if (root !== undefined) fs.closeSync(root) }
    const sessions = new Map<string, SessionUsage>()
    for (const { log, entry } of replies.values()) {
      if (entry.at < since || entry.at > now || !entry.tokens) continue
      let row = sessions.get(log.id)
      if (!row) sessions.set(log.id, row = { id: log.id, agent: log.agent, cwd: originOf(this.states.get(log.path)!.cwd, copies), today: 0, week: 0 })
      row.week += entry.tokens
      if (entry.at >= today) row.today += entry.tokens
    }
    return { sessions: [...sessions.values()], partial }
  }
}

/** 群统计保留跨周的历史，与项目用量分开缓存，复用增量读取和换文件核对。 */
export class GroupLogUsage {
  private readonly groups = new Map<string, Map<string, FileState>>()

  read({ key, now, parts, logs, sessions, owners, turns }: GroupUsageRequest): GroupUsage {
    const previous = this.groups.get(key), files = new Map<string, FileState>()
    this.groups.set(key, files)
    const today = startOfDay(now)
    const result: GroupUsage = { sources: new Map(), tasks: new Map(), today: {}, last: new Map(), lastAt: 0 }
    const sourceOf = (id: string) => {
      let source = result.sources.get(id)
      if (!source) result.sources.set(id, source = { today: {}, tasks: {} })
      return source
    }
    const add = (source: UsageSource, agent: GroupLog['agent'], entry: Entry, taskAt?: number, owner?: string) => {
      if (!entry.tokens || entry.at > now) return
      result.lastAt = Math.max(result.lastAt, entry.at)
      if (entry.at >= today) {
        result.today[agent] = (result.today[agent] ?? 0) + entry.tokens
        source.today[agent] = (source.today[agent] ?? 0) + entry.tokens
      }
      const part = owner ? { id: owner } : taskAt === undefined ? undefined : partOf(parts, taskAt)
      if (!part) return
      const row = result.tasks.get(part.id) ?? {}
      row[agent] = (row[agent] ?? 0) + entry.tokens
      result.tasks.set(part.id, row)
      const own = source.tasks[part.id] ??= {}
      own[agent] = (own[agent] ?? 0) + entry.tokens
      result.last.set(part.id, Math.max(result.last.get(part.id) ?? 0, entry.at))
    }
    const replies = new Map<string, { entry: Entry; source: UsageSource; session: string | undefined; helper: string | undefined }>()
    const turnsOf = Map.groupBy(turns ?? [], turn => turn.session)
    const windows = new Map<string, Extract<GroupLog, { startedAt: number }>[]>()
    let unread: unknown
    for (const log of logs) {
      if (log.agent !== 'claude') {
        const runs = windows.get(log.path) ?? []
        if (!runs.some(other => other.agent === log.agent && other.startedAt === log.startedAt)) runs.push(log)
        windows.set(log.path, runs)
      }
      if (files.has(log.path)) continue
      try {
        const fd = fs.openSync(log.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        const state = read(fd, log, previous?.get(log.path))
        files.set(log.path, state)
        if (log.agent !== 'claude') continue
        const source = sourceOf(log.path)
        for (const [id, entry] of state.entries) {
          const prior = replies.get(id)
          if (!prior) replies.set(id, { entry, source, session: log.session, helper: log.helper })
          else prior.entry = { tokens: Math.max(prior.entry.tokens, entry.tokens), at: Math.min(prior.entry.at, entry.at) }
        }
      } catch (error) {
        // 列出来以后才被清掉的，外面用存下的数。别的读不出来不能当成没用过：读完其余的，这一次算没算成。
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unread ??= error
      }
    }
    if (unread) throw unread
    for (const { entry, source, session, helper } of replies.values()) {
      // 后台帮手可能一直干到别的事开了头，按派它的那句话算。没记下的才按当时轮到谁，旧版派的帮手后来又被叫起来，之前那些也是没记下的。
      const own = turnsOf.get(helper!), first = own?.[0], of = (list = turnsOf.get(session!)) => list?.findLast(turn => turn.at <= entry.at)
      const origin = (first && entry.at > first.at - HELPER_SLACK_MS ? of(own) ?? first : of())?.origin
      add(source, 'claude', entry, entry.at, origin ? owners?.[origin] : undefined)
    }
    const dispatched = new Map<string, { run: Extract<GroupLog, { startedAt: number }>; path: string; at: number; tokens: number }>()
    for (const [path, runs] of windows) {
      // 续接复用同一份累计日志。脚本只记到秒，交界的一秒只归给后派的活。
      runs.sort((a, b) => a.startedAt - b.startedAt)
      const state = files.get(path)
      if (!state) continue
      for (const run of runs) sourceOf((run.source ?? path) + ':' + run.startedAt)
      for (const [id, entry] of state.entries) {
        const run = runOfEntry(runs, entry.at)
        if (!run) continue
        // Antigravity 的步骤没有时间时，按这件活派出的本地日期入账。
        const at = Number.isFinite(entry.at) ? entry.at : run.startedAt
        const item = { run, path, at, tokens: entry.tokens }
        // 打回和续接用同一段会话，交界的步骤可能两份日志都有，按会话加步骤编号只算一次，归最早那次派活。
        const key = run.agent === 'antigravity' && state.session && id.startsWith('step:') ? state.session + ':' + id : path + '\n' + id
        const prior = dispatched.get(key)
        if (!prior) dispatched.set(key, item)
        else dispatched.set(key, { ...(run.startedAt < prior.run.startedAt ? item : prior), tokens: Math.max(prior.tokens, item.tokens) })
      }
    }
    for (const { run, path, at, tokens } of dispatched.values()) {
      const inside = sessions.includes(run.session)
      add(sourceOf((run.source ?? path) + ':' + run.startedAt), run.agent, { at, tokens }, run.taskAt ?? (inside ? run.startedAt : undefined),
        run.checkRun ? owners?.[run.checkRun] : inside && run.id ? owners?.[run.id] : undefined)
    }
    return result
  }
}

/** 成效统计复用与群用量相同的时间截取与增量解析，跨文件去重同会话重复步骤，并对缺日志或触限的活标不完整。 */
export class EffectLogUsage {
  private readonly states = new Map<string, FileState>()
  private readonly limits: ReadLimits

  constructor(limits: ReadLimits = {}) {
    this.limits = {
      maxLine: limits.maxLine ?? MAX_LINE,
      maxFileBytes: limits.maxFileBytes ?? MAX_EFFECT_FILE_BYTES,
    }
  }

  read({ logs }: EffectUsageRequest): EffectUsageResult {
    const groups = new Map<string, {
      agent: EffectLog['agent']
      path: string
      dev: string
      ino: string
      windows: EffectLogWindow[]
    }>()
    for (const log of logs) {
      const fileKey = `${log.dev}:${log.ino}`
      let group = groups.get(fileKey)
      if (!group) {
        group = { agent: log.agent, path: log.path, dev: log.dev, ino: log.ino, windows: [] }
        groups.set(fileKey, group)
      }
      if (!group.windows.some(other =>
        other.job === log.job
        && other.agent === log.agent
        && other.startedAt === log.startedAt
        && other.endedAt === log.endedAt
        && other.session === log.session
      )) {
        group.windows.push(log)
      }
    }

    const ordered = [...groups.values()]
    for (const group of ordered) {
      group.windows.sort((a, b) => a.startedAt - b.startedAt || (a.job ?? '').localeCompare(b.job ?? ''))
    }
    ordered.sort((a, b) => a.windows[0]!.startedAt - b.windows[0]!.startedAt || a.path.localeCompare(b.path))

    const incomplete = new Set<string>()
    const markIncomplete = (windows: readonly EffectLogWindow[]) => {
      for (const win of windows) {
        if (win.job !== undefined) incomplete.add(win.job)
      }
    }

    const deduped = new Map<string, { job: string | undefined; startedAt: number; tokens: number }>()
    const directTotals = new Map<string, number>()

    for (const group of ordered) {
      let state: FileState
      try {
        const fd = fs.openSync(group.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        state = read(fd, group, this.states.get(group.path), this.limits)
      } catch {
        this.states.delete(group.path)
        markIncomplete(group.windows)
        continue
      }
      if (state.incomplete) {
        this.states.delete(group.path)
        markIncomplete(group.windows)
        continue
      }
      this.states.set(group.path, state)
      while (this.states.size > 1024) {
        const oldest = this.states.keys().next().value
        if (oldest === undefined) break
        this.states.delete(oldest)
      }

      for (const [entryId, entry] of state.entries) {
        if (!entry.tokens) continue
        const win = runOfEntry(group.windows, entry.at)
        if (!win) continue
        const session = state.session || win.session || ''
        const canDedup = Boolean(session) && (group.agent === 'codex' || entryId.startsWith('step:'))
        if (canDedup) {
          const key = `${group.agent}:${session}:${entryId}`
          const prior = deduped.get(key)
          if (!prior) {
            deduped.set(key, { job: win.job, startedAt: win.startedAt, tokens: entry.tokens })
          } else {
            const tokens = Math.max(prior.tokens, entry.tokens)
            if (win.startedAt < prior.startedAt) {
              deduped.set(key, { job: win.job, startedAt: win.startedAt, tokens })
            } else {
              prior.tokens = tokens
            }
          }
        } else if (win.job !== undefined) {
          directTotals.set(win.job, (directTotals.get(win.job) ?? 0) + entry.tokens)
        }
      }
    }

    for (const item of deduped.values()) {
      if (item.job !== undefined && !incomplete.has(item.job)) {
        directTotals.set(item.job, (directTotals.get(item.job) ?? 0) + item.tokens)
      }
    }

    const totals: Record<string, number> = {}
    for (const [job, sum] of directTotals) {
      if (!incomplete.has(job) && sum > 0) totals[job] = sum
    }
    return { totals, incomplete: [...incomplete] }
  }
}
