import * as fs from 'node:fs'
import { join, relative } from 'node:path'
import type { CodexHomeGrant } from './codex-home-grant.ts'
import { codexSessionBinding } from './codex-session-binding.ts'
import { openCodexLog } from './codex-session-tree.ts'
import type { DayUsage, ProjectUsage, SessionUsage } from '../shared/project-usage.ts'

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
const EDGE = 256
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

/** 近 7 天，每天一条，从早到晚。 */
export const weekDays = (now: number): DayUsage[] => Array.from({ length: 7 }, (_, index) => ({ at: startOfDay(now, 6 - index) }))
/** 把一条记录算进它那一天。时间要在这 7 天里。 */
export function addToDay(days: readonly DayUsage[], agent: SessionUsage['agent'], at: number, tokens: number) {
  const day = days.findLast(day => at >= day.at)!
  day[agent] = (day[agent] ?? 0) + tokens
}

function ingest(state: FileState, agent: UsageLog['agent'], line: Buffer) {
  // 只解析带用量的行，外加找到工作目录或会话编号之前的行。正文不解析也不留存。
  const relevant = line.includes(agent === 'codex' ? '"token_count"' : '"usage"')
  const needMeta = (!state.cwd && line.includes('"cwd"'))
    || (!state.session && agent === 'codex' && line.includes('"session_meta"'))
  if (!relevant && !needMeta) return
  let row
  try { row = object(JSON.parse(line.toString())) } catch { return }
  if (!row) return
  const payload = object(row.payload)
  if (!state.cwd) {
    const cwd = agent === 'claude' ? row.cwd : row.type === 'session_meta' || row.type === 'turn_context' ? payload?.cwd : undefined
    if (typeof cwd === 'string' && cwd.startsWith('/')) state.cwd = cwd
  }
  if (agent === 'codex' && !state.session && row.type === 'session_meta') {
    const id = payload?.id ?? payload?.session_id
    if (typeof id === 'string') state.session = id.toLowerCase()
  }
  if (!relevant) return
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : typeof row.timestamp === 'number' ? row.timestamp : NaN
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
function read(fd: number, log: UsageLog, previous: FileState | undefined): FileState {
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    if (!info.isFile() || String(info.dev) !== log.dev || String(info.ino) !== log.ino) throw new Error('日志已被替换')
    const file = `${log.dev}:${log.ino}`
    const size = Number(info.size)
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
        if (length <= MAX_LINE) ingest(state, log.agent, pending.length ? Buffer.concat([...pending, part]) : part)
        else state.incomplete = true
        state.offset += length + 1
        state.edge = Buffer.from(block.subarray(Math.max(0, end + 1 - EDGE), end + 1))
        pending = []; pendingBytes = 0
        start = end + 1
      }
      const rest = block.subarray(start, bytes)
      pendingBytes += rest.length
      if (pendingBytes <= MAX_LINE) pending.push(rest)
      else {
        pending = []
        state.incomplete = true
      }
    }
    // 最后一行可以没有换行。写完整了就算进来，半行留到下次。
    const tail = pendingBytes <= MAX_LINE ? Buffer.concat(pending) : undefined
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

const ARCHIVE = 'archived_sessions'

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

/** 按会话统计今天和近 7 天的用量，同时给出每天各家的数。只读新增的部分，读过的数字留在内存里。 */
export class LogUsage {
  private readonly states = new Map<string, FileState>()

  async read({ logs, archive, copies, now }: LogUsageRequest): Promise<Pick<ProjectUsage, 'sessions' | 'days' | 'partial'>> {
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
          // 会话编号全机唯一：同一份记录拷进另一个 Codex 目录，也只算一次。
          const key = log.agent === 'claude' ? id : [state.session || log.path, id].join(':')
          const prior = replies.get(key)
          if (!prior) replies.set(key, { log, entry })
          // Claude 分几次写，取最大的；Codex 是和前一条的差，有一份缺了中间几条时差会偏大，取最小的。
          else if (log.agent === 'claude' ? entry.tokens > prior.entry.tokens : entry.tokens < prior.entry.tokens) prior.entry = { tokens: entry.tokens, at: prior.entry.at }
        }
      }
    } finally { if (root !== undefined) fs.closeSync(root) }
    const sessions = new Map<string, SessionUsage>(), days = weekDays(now)
    for (const { log, entry } of replies.values()) {
      if (entry.at < since || entry.at > now || !entry.tokens) continue
      let row = sessions.get(log.id)
      if (!row) sessions.set(log.id, row = { id: log.id, agent: log.agent, cwd: originOf(this.states.get(log.path)!.cwd, copies), today: 0, week: 0 })
      row.week += entry.tokens
      addToDay(days, log.agent, entry.at, entry.tokens)
      if (entry.at >= today) row.today += entry.tokens
    }
    return { sessions: [...sessions.values()], days, partial }
  }
}
