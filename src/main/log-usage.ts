import * as fs from 'node:fs'
import { join } from 'node:path'
import type { SessionUsage } from '../shared/project-usage.ts'

/** 主进程核对过的一份日志。读之前再比一次设备号和节点号，文件被换掉就不读。 */
export interface UsageLog { id: string; agent: 'codex' | 'claude'; path: string; dev: string; ino: string; mtime: number; created: number }
export interface LogUsageRequest { logs: UsageLog[]; archived: string[]; now: number }

type Entry = { tokens: number; at: number }
interface FileState {
  file: string
  offset: number
  /** 上次读到的位置之前的一小段，对不上说明日志改写过，要从头读。 */
  edge: Buffer
  cwd: string
  entries: Map<string, Entry>
  total?: number
}

const CHUNK = 8 * 1024 * 1024
/** 单行超过这个长度就跳过，不让一条超大的工具输出占住内存。 */
const MAX_LINE = 64 * 1024 * 1024
const EDGE = 256
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

export function startOfDay(now: number, daysAgo = 0) {
  const day = new Date(now)
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - daysAgo).getTime()
}

function ingest(state: FileState, agent: UsageLog['agent'], line: Buffer, offset: number) {
  // 只解析带用量的行，外加找到工作目录之前的行。正文不解析也不留存。
  const relevant = line.includes(agent === 'codex' ? '"token_count"' : '"usage"')
  if (!relevant && (state.cwd || !line.includes('"cwd"'))) return
  let row
  try { row = object(JSON.parse(line.toString())) } catch { return }
  if (!row) return
  const payload = object(row.payload)
  if (!state.cwd) {
    const cwd = agent === 'claude' ? row.cwd : row.type === 'session_meta' || row.type === 'turn_context' ? payload?.cwd : undefined
    if (typeof cwd === 'string' && cwd.startsWith('/')) state.cwd = cwd
  }
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
  if (!relevant || !Number.isFinite(at)) return
  if (agent === 'codex') {
    if (payload?.type !== 'token_count') return
    const info = object(payload.info)
    const total = count(object(info?.total_token_usage)?.total_tokens)
    if (total === undefined || total === state.total) return
    const last = count(object(info?.last_token_usage)?.total_tokens)
    // 日志记的是累计数。第一条和累计数回退时，只有本次用量可信。
    const tokens = state.total === undefined || total < state.total ? last ?? total : total - state.total
    state.total = total
    state.entries.set(String(offset), { tokens, at })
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
  // 同一条回复会分几次写入，取最大的一次。
  const prior = state.entries.get(message.id)
  if (!prior || tokens > prior.tokens) state.entries.set(message.id, { tokens, at })
}

function read(log: UsageLog, previous: FileState | undefined, since: number): FileState {
  const fd = fs.openSync(log.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    if (!info.isFile() || String(info.dev) !== log.dev || String(info.ino) !== log.ino) throw new Error('日志已被替换')
    const file = `${log.dev}:${log.ino}`
    const size = Number(info.size)
    let state: FileState = { file, offset: 0, edge: Buffer.alloc(0), cwd: '', entries: new Map() }
    if (previous?.file === file && size >= previous.offset) {
      const edge = Buffer.alloc(previous.edge.length)
      fs.readSync(fd, edge, 0, edge.length, previous.offset - edge.length)
      if (edge.equals(previous.edge)) state = previous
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
        if (length <= MAX_LINE) ingest(state, log.agent, pending.length ? Buffer.concat([...pending, part]) : part, state.offset)
        state.offset += length + 1
        state.edge = Buffer.from(block.subarray(Math.max(0, end + 1 - EDGE), end + 1))
        pending = []; pendingBytes = 0
        start = end + 1
      }
      const rest = block.subarray(start, bytes)
      pendingBytes += rest.length
      if (pendingBytes <= MAX_LINE) pending.push(rest)
      else pending = []
    }
    for (const [id, entry] of state.entries) if (entry.at < since) state.entries.delete(id)
    return state
  } finally { fs.closeSync(fd) }
}

function archivedLogs(dirs: readonly string[], since: number, problem: () => void): UsageLog[] {
  return dirs.flatMap(dir => {
    let names: string[]
    try {
      if (!fs.lstatSync(dir).isDirectory()) return []
      names = fs.readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') problem()
      return []
    }
    return names.filter(name => /^rollout-.*\.jsonl$/u.test(name)).flatMap((name): UsageLog[] => {
      const path = join(dir, name)
      try {
        const info = fs.lstatSync(path, { bigint: true })
        if (!info.isFile() || Number(info.mtimeMs) < since) return []
        return [{ id: 'codex:' + path, agent: 'codex', path, dev: String(info.dev), ino: String(info.ino), mtime: Number(info.mtimeMs), created: Number(info.birthtimeMs) }]
      } catch { problem(); return [] }
    })
  })
}

/** 按会话统计今天和近 7 天的用量。只读新增的部分，读过的数字留在内存里。 */
export class LogUsage {
  private readonly states = new Map<string, FileState>()

  read({ logs, archived, now }: LogUsageRequest): { sessions: SessionUsage[]; partial: boolean } {
    const today = startOfDay(now), since = startOfDay(now, 6)
    let partial = false
    const recent = [...logs.filter(log => log.mtime >= since), ...archivedLogs(archived, since, () => { partial = true })]
    const live = new Set(recent.map(log => log.path))
    for (const path of this.states.keys()) if (!live.has(path)) this.states.delete(path)
    // 续接和分支会把旧回复抄进新日志，同一条回复只算在最早的会话里。
    const replies = new Map<string, { log: UsageLog; entry: Entry }>()
    const files = new Set<string>()
    for (const log of recent.sort((a, b) => a.created - b.created || a.path.localeCompare(b.path))) {
      let state: FileState
      try { state = read(log, this.states.get(log.path), since) } catch { partial = true; this.states.delete(log.path); continue }
      this.states.set(log.path, state)
      if (files.has(state.file)) continue
      files.add(state.file)
      for (const [id, entry] of state.entries) {
        const key = log.agent === 'claude' ? id : log.path + ':' + id
        const prior = replies.get(key)
        if (!prior) replies.set(key, { log, entry })
        else if (entry.tokens > prior.entry.tokens) prior.entry = { tokens: entry.tokens, at: prior.entry.at }
      }
    }
    const sessions = new Map<string, SessionUsage>()
    for (const { log, entry } of replies.values()) {
      if (entry.at < since || entry.at > now || !entry.tokens) continue
      let row = sessions.get(log.id)
      if (!row) sessions.set(log.id, row = { id: log.id, agent: log.agent, cwd: this.states.get(log.path)!.cwd, today: 0, week: 0 })
      row.week += entry.tokens
      if (entry.at >= today) row.today += entry.tokens
    }
    return { sessions: [...sessions.values()], partial }
  }
}
