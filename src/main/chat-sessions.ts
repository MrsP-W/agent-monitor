import { antigravityCwd } from '../renderer/workbench/monitor/antigravity-steps.ts'
import { createHash } from 'node:crypto'
import { newerSession, decisionContent, questionOptions, sessionDecisionExpired } from '../shared/chat-decision.ts'
import { stoppedDecisionText } from '../shared/failure-text.ts'
import { currentSessionIssues } from '../renderer/workbench/monitor/model.ts'
import { stoppedFailure } from '../renderer/workbench/monitor/finished.ts'
import { pollMonitor, type LogCursor } from '../renderer/workbench/monitor/poll.ts'
import { claudeTurnEnded, inClaudeNextStepTurn, codexSurface, createDraft, ingestLines, publishDrafts } from '../renderer/workbench/monitor/parse.ts'
import { waitingQuestion } from '../renderer/workbench/monitor/autoloop-messages.ts'
import { currentCodexHome } from './codex-home-grant.ts'
import { openCodexLog } from './codex-session-tree.ts'
import { StringDecoder } from 'node:string_decoder'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'
import { CHAT_TEXT_LIMIT, type ChatAgent, type ChatBlockReason, type ChatDecision, type ChatSendRequest, type ChatError } from '../shared/chat.ts'
import { logIdentity, monitorPathAllowed, type GenerationMonitor, type GrantedGenerationLog as Log, readGenerationSlice } from './generation-monitor.ts'
import { uuid } from './chat-cli.ts'

type Pending = ChatDecision & { options: readonly string[]; resetsAt?: number }
export type Session = {
  agent: ChatAgent | null
  root: string
  nativeId?: string
  cwd?: string
  version?: string
  nativePending?: true
  decision?: Pending
  reason?: ChatBlockReason
}
export const sessionKey = (agent: ChatAgent, root: string, id: string) => JSON.stringify([agent, root, id])
const revisionOf = (file: Log) => [file.configRoot, file.dev, file.ino, file.stamp].join(':')
export const filenameId = (path: string) => basename(path, '.jsonl').slice(-36).toLowerCase()
export function rolloutId(payload: { id?: unknown; session_id?: unknown } | undefined, ...paths: string[]) {
  const id = payload?.id ?? payload?.session_id
  if (!uuid(id)) return
  const normalized = id.toLowerCase()
  if (payload?.session_id !== undefined && (!uuid(payload.session_id) || payload.session_id.toLowerCase() !== normalized)) return
  for (const path of paths) {
    const name = filenameId(path)
    if (uuid(name) && name !== normalized) return
  }
  return normalized
}
export async function directory(path: string | undefined, checkAccess?: () => void) {
  if (!path || !isAbsolute(path)) return
  try {
    checkAccess?.()
    const canonical = await realpath(path)
    checkAccess?.()
    if ((await stat(canonical)).isDirectory()) return canonical
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

class MissingLog extends Error {}

type LogPrefix = { length: number; digest: Buffer }
type ConsumeLines = (lines: string[]) => boolean | void

export async function readChatLog(file: Log, consume: ConsumeLines, allowGrowth = true) {
  return (await streamChatLog(file, consume, allowGrowth)).version
}

async function streamChatLog(file: Log, consume: ConsumeLines, allowGrowth: boolean, previous?: LogPrefix) {
  if (!monitorPathAllowed(file.path, [file.root])) throw new MissingLog()
  const { checkAccess } = file
  checkAccess?.()
  const handle = file.grant ? await openCodexLog(file.grant, relative(file.grant.sessions, file.path), checkAccess) : await open(file.path, 'r')
  try {
    checkAccess?.()
    let info = await handle.stat({ bigint: true })
    checkAccess?.()
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino || (file.grant && !currentCodexHome(file.grant))) throw new MissingLog()
    const version = (st: typeof info) => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
    const initialVersion = version(info)
    const initialSize = Number(info.size)
    const previousHash = previous && createHash('sha256')
    const chunk = 512 * 1024
    let bytes = Buffer.allocUnsafe(Math.min(chunk, Number(info.size)))
    const decoder = new StringDecoder('utf8')
    const prefix = allowGrowth ? createHash('sha256') : undefined
    let grew = false, offset = 0, tail = ''
    while (offset < Number(info.size)) {
      checkAccess?.()
      const length = Math.min(bytes.length, Number(info.size) - offset)
      const { bytesRead } = await handle.read(bytes, 0, length, offset)
      checkAccess?.()
      if (bytesRead !== length) throw new Error('日志在读取时缩短')
      const block = bytes.subarray(0, length)
      if (previous && offset < previous.length) previousHash!.update(block.subarray(0, previous.length - offset))
      offset += length
      prefix?.update(block)
      const lines = decoder.write(block).split('\n')
      lines[0] = tail + lines[0]!
      tail = lines.pop()!
      const after = await handle.stat({ bigint: true })
      checkAccess?.()
      if (version(after) !== version(info)) {
        if (!allowGrowth || after.size <= info.size) throw new Error('日志在读取时改写')
        grew = true
        info = after
        if (bytes.length < chunk && Number(info.size) - offset > bytes.length) bytes = Buffer.allocUnsafe(chunk)
      }
      if (offset === Number(info.size)) {
        tail += decoder.end()
        if (tail) lines.push(tail)
      }
      if (consume(lines)) break
    }
    if (previous && (offset < previous.length || !previousHash!.digest().equals(previous.digest))) throw new Error('旧日志前缀发生变化')
    const digest = prefix?.digest()
    if (grew && digest) {
      const checked = createHash('sha256')
      for (let start = 0; start < offset;) {
        checkAccess?.()
        const length = Math.min(bytes.length, offset - start)
        const { bytesRead } = await handle.read(bytes, 0, length, start)
        checkAccess?.()
        if (bytesRead !== length) throw new Error('日志前缀不完整')
        checked.update(bytes.subarray(0, length))
        start += length
      }
      const after = await handle.stat({ bigint: true })
      checkAccess?.()
      if (!checked.digest().equals(digest) || after.size < info.size || (after.size === info.size && version(after) !== version(info))) throw new Error('日志前缀发生变化')
    }
    if (file.grant && !currentCodexHome(file.grant)) throw new MissingLog()
    return { version: version(info), initialVersion, initialSize, size: Number(info.size), prefix: digest && { length: offset, digest } }
  } finally {
    await handle.close()
    checkAccess?.()
  }
}

function jsonRow(line: string) {
  try {
    const row = JSON.parse(line)
    if (row && typeof row === 'object' && !Array.isArray(row)) return row
  } catch { /* 跳过不完整的单行。 */ }
}

type Header = { id?: unknown; session_id?: unknown; cwd?: unknown; source?: unknown; parent_thread_id?: unknown; subagent_history_start_ordinal?: unknown }
async function readHeader(file: Log, previous?: LogPrefix) {
  let header: Header | undefined
  let startedAt = file.created
  const read = await streamChatLog(file, lines => {
    for (const line of lines) {
      const row = jsonRow(line)
      if (row?.type !== 'session_meta') continue
      const payload = row.payload ?? {}
      header = { id: payload.id, session_id: payload.session_id, cwd: payload.cwd, source: payload.source,
        parent_thread_id: payload.parent_thread_id, subagent_history_start_ordinal: payload.subagent_history_start_ordinal }
      startedAt = (typeof row.timestamp === 'number' ? row.timestamp : Date.parse(row.timestamp)) || file.created
      return true
    }
  }, true, previous)
  return { header, startedAt, ...read }
}

type ReadHeader = () => ReturnType<typeof readHeader>
function scanVersion(file: Log) {
  const ctimeNs = file.stamp.split(':')[2]
  return [file.dev, file.ino, file.size, file.mtimeNs, ctimeNs].join(':')
}

export class CodexHeaderIndex {
  private readonly entries = new Map<string, { root: string; revision: string; result: ReturnType<typeof readHeader> }>()

  reconcile(files: ReadonlyMap<string, Log>) {
    const roots = new Map(Array.from(files.values(), file => [file.path, file.configRoot]))
    for (const [path, entry] of this.entries) {
      if (roots.get(path) !== entry.root) this.entries.delete(path)
    }
  }

  async conflict(path: string, file: CatalogLog, id: string, read: ReadHeader = () => this.get(file)): Promise<'duplicate-session' | 'unverified-catalog' | undefined> {
    if (filenameId(path) === id || filenameId(file.path) === id) return 'duplicate-session'
    const entry = await read().catch(() => undefined)
    if (!entry) return 'unverified-catalog'
    if (!entry.header) return file.historical || !entry.size ? undefined : 'unverified-catalog'
    const ids = [entry.header.id, entry.header.session_id].filter(uuid)
    if (ids.some(peerId => peerId.toLowerCase() === id)) return 'duplicate-session'
    if (!rolloutId(entry.header, path, file.path)) return 'unverified-catalog'
  }

  async confirmTarget(file: Log, header: Awaited<ReturnType<typeof readHeader>>, listed: string, id: string) {
    const latest = await readGenerationSlice(file.path, Number.MAX_SAFE_INTEGER, 1, [file.root], file)
    if (!latest) return false
    if (latest.version === header.version) return true
    if (latest.size <= header.size || !header.prefix) return false
    // 重新解析会话头，同时核对当初用于认定身份的原始字节，覆盖末行尚无换行符的情况。
    const current = await readHeader(file, header.prefix).catch(() => undefined)
    return !!current && (current.initialVersion === latest.version || current.initialSize > latest.size) &&
      rolloutId(current.header, file.path, listed) === id
  }

  async get(file: Log) {
    if (file.grant && !currentCodexHome(file.grant)) throw new MissingLog()
    const revision = scanVersion(file)
    const cached = this.entries.get(file.path)
    if (cached?.root === file.configRoot && cached.revision === revision) return cached.result
    const result = readHeader(file).then(entry => {
      if (entry.initialVersion !== revision) throw new Error('会话头版本已变更')
      return entry
    })
    this.entries.set(file.path, { root: file.configRoot, revision, result })
    if (this.entries.size > 2048) this.entries.delete(this.entries.keys().next().value!)
    try {
      const entry = await result
      if (entry.version !== revision && this.entries.get(file.path)?.result === result) this.entries.delete(file.path)
      return entry
    } catch (error) {
      if (this.entries.get(file.path)?.result === result) this.entries.delete(file.path)
      throw error
    }
  }
}

function parseRecord(session: Session, record: NonNullable<ReturnType<typeof jsonRow>>, file: Log) {
  if (session.agent === 'codex') {
    const p = record.payload
    if (record.type === 'session_meta' && !session.nativeId) {
      const id = rolloutId(p, file.path)
      if (!id || typeof p.cwd !== 'string') { session.reason = 'missing'; return }
      session.nativeId = id
      session.cwd = p.cwd
      if (codexSurface(p) === 'subagent') session.reason = 'subagent'
    }
    if (record.type === 'event_msg') {
      if (['task_started', 'turn_started', 'turn.started', 'user_message'].includes(p?.type)) session.reason = 'running'
      if (['task_complete', 'turn_complete', 'turn.completed', 'turn_aborted', 'shutdown', 'turn.failed', 'turn_failed', 'turn_timeout'].includes(p?.type)
        || (p?.type === 'error' && p?.will_retry !== true && p?.willRetry !== true)) delete session.reason
    } else if (['turn.failed', 'turn_failed', 'turn_timeout'].includes(record.type)) {
      delete session.reason
    }
  } else if (session.agent === 'claude') {
    if (record.isSidechain === true) { session.reason = 'subagent'; return }
    if (record.sessionId !== undefined) {
      if (!uuid(record.sessionId) || record.sessionId.toLowerCase() !== filenameId(file.path)) { session.reason = 'missing'; return }
      session.nativeId = record.sessionId.toLowerCase()
      if (typeof record.cwd === 'string') session.cwd = record.cwd
    }
    const claudeError = (record.type === 'result' && (record.is_error === true || (typeof record.subtype === 'string' && record.subtype.startsWith('error'))))
      || (record.type === 'assistant' && (record.isApiErrorMessage === true || (typeof record.error === 'string' && record.error !== '')))
    if (record.type === 'user' && !record.isMeta) session.reason = 'running'
    if (claudeTurnEnded(record) || claudeError) delete session.reason
    else if (record.type === 'assistant') session.reason = 'running'
  }
}

async function inspect(file: Log, listedPath: string, decisions: boolean): Promise<Session> {
  const agent = file.product === 'codex' || file.product === 'claude' ? file.product : null
  const session: Session = { agent, root: file.configRoot }
  if (agent === 'claude' && (file.path.includes(sep + 'subagents' + sep) || listedPath.includes(sep + 'subagents' + sep))) return { ...session, reason: 'subagent' }
  if (agent === 'claude' && (!uuid(basename(file.path, '.jsonl')) || basename(listedPath) !== basename(file.path))) return { ...session, reason: 'missing' }
  const listedId = filenameId(listedPath)
  const draft = decisions ? createDraft({ identity: logIdentity(file), path: listedPath, product: file.product }) : undefined
  let version: string, lastMalformed = -1, lastTurnEnd = -1, offset = 0
  try {
    version = await readChatLog(file, lines => {
      if (draft && lines.length) ingestLines(draft, lines.join('\n') + '\n', Date.now())
      for (const line of lines) {
        const row = jsonRow(line)
        const position = offset
        offset += Buffer.byteLength(line) + 1
        if (!row) {
          if (line.trim()) lastMalformed = position
          continue
        }
        parseRecord(session, row, file)
        const codexEnded = row.type === 'event_msg'
          ? ['task_complete', 'turn_complete', 'turn.completed', 'turn_aborted', 'turn.failed', 'turn_failed', 'turn_timeout'].includes(row.payload?.type)
            || (row.payload?.type === 'error' && row.payload?.will_retry !== true && row.payload?.willRetry !== true)
          : ['turn.failed', 'turn_failed', 'turn_timeout'].includes(row.type)
        const claudeEnded = claudeTurnEnded(row)
          || (row.type === 'assistant' && (row.isApiErrorMessage === true || (typeof row.error === 'string' && row.error !== '')))
        if (lastMalformed >= 0 && (agent === 'claude' ? claudeEnded : codexEnded)) lastTurnEnd = position
        if (agent === 'codex' && session.nativeId && uuid(listedId) && listedId !== session.nativeId) session.reason = 'missing'
        if (session.reason === 'missing' || session.reason === 'subagent') return true
      }
    }, false)
  } catch (error) {
    const missing = error instanceof MissingLog
    return { ...session, reason: missing ? 'missing' : 'unknown' }
  }
  if (session.reason === 'missing' || session.reason === 'subagent') return session
  if (!agent) return { ...session, reason: 'read-only' }
  if (!session.nativeId || !session.cwd) return { ...session, reason: 'missing' }
  if (!draft && lastMalformed >= 0) return inspect(file, listedPath, true)
  if (draft && version) {
    session.version = version
    if (lastMalformed >= 0 && (draft.decisionPosition ?? -1) <= lastMalformed && (draft.decision || draft.failure || lastTurnEnd < lastMalformed)) {
      return { ...session, reason: 'unknown' }
    }
    const now = Date.now()
    const published = publishDrafts([draft], now).sessions[0]
    const nextStep = draft.claudeNextStep
    // 等待展示回执时，同回合的末问也不能通过快捷回复代答。
    if ((nextStep && !nextStep.shown && inClaudeNextStepTurn(draft) && !sessionDecisionExpired(nextStep.issue.at, now)) ||
      (published && currentSessionIssues(published, now).some(issue => issue.kind === 'approval'))) return { ...session, nativePending: true }
    if (published?.decisionMessage && waitingQuestion(published, published.decisionMessage)) {
      const { id, at, text } = published.decisionMessage
      const options = questionOptions(text)
      const digest = createHash('sha256').update(decisionContent(text, options)).digest('hex')
      session.decision = { kind: 'question', id, at, options, digest }
    } else if (published) {
      // 没有待答提问时，再核对是否仍停在一轮中断上；不放宽现有提问的核对规则。
      const failure = stoppedFailure(published, now)
      // Codex 中途换过目录的，续跑会回到原来的目录，不从这里发。
      if (failure?.stopped && (agent !== 'codex' || !failure.sourceCwd || failure.sourceCwd === session.cwd)) {
        const at = failure.timeRecorded === false || !(failure.at > 0) ? null : failure.at
        const digest = createHash('sha256').update(decisionContent(stoppedDecisionText(failure.stopped), [])).digest('hex')
        session.decision = {
          kind: 'question',
          id: failure.id,
          at,
          options: [],
          digest,
          ...(failure.stopped.resetsAt !== undefined && { resetsAt: failure.stopped.resetsAt }),
        }
      }
    }
  }
  return session
}

type CachedSession = { revision: string; result: Promise<Session>; retryAt?: number; nativeId?: string }

type Peer = { headerVersion?: string; subagent?: boolean; nonInteractive?: boolean; id: string; cwd: string; startedAt: number; lastRecordedAt: number; nativeId: string }
type CatalogLog = Log & { historical: boolean }

function sameCatalog(before: ReadonlyMap<string, CatalogLog>, after: ReadonlyMap<string, CatalogLog>) {
  if (before.size !== after.size) return false
  for (const [path, file] of after) {
    const previous = before.get(path)
    if (!previous || previous.historical !== file.historical || revisionOf(previous) !== revisionOf(file)) return false
  }
  return true
}

async function peerInfo(path: string, file: CatalogLog, now: number, readMeta: ReadHeader): Promise<Peer | undefined> {
  const read = (_path: string, offset: number, max: number) => readGenerationSlice(file.path, offset, max, [file.root], file)
  const id = file.product + ':' + path
  if (!file.historical) {
    const cursors = new Map<string, LogCursor>()
    const bridge = {
      files: async () => [{ path, product: file.product, stamp: file.stamp, size: file.size, identity: logIdentity(file) }],
      read, readText: async () => null,
    }
    await pollMonitor(bridge, cursors, now)
    let cursor = cursors.get(path)
    // 中段可能有唯一的交互入口或会话头，核实后再判断同项目的会话先后。
    while (cursor?.middle && !cursor.readFailed) {
      const { scan, tailOffset } = cursor.middle
      const position = scan.position
      await pollMonitor(bridge, cursors, now)
      cursor = cursors.get(path)
      if (cursor?.middle && cursor.middle.scan.position === position && cursor.middle.tailOffset === tailOffset) return
    }
    if (!cursor || cursor.readFailed || cursor.draft.replaying) return
    const draft = cursor.draft
    if (file.product !== 'codex' || draft.sawMeta) return { id, cwd: draft.cwd, startedAt: draft.startedAt,
      nonInteractive: !!draft.nonInteractive || draft.surface === 'exec',
      subagent: draft.surface === 'subagent' || !!draft.parentMetaId, lastRecordedAt: draft.lastRecordedAt, nativeId: draft.metaId.toLowerCase() }
  }
  if (file.product !== 'codex') return
  const { header, startedAt, size, version } = await readMeta()
  const nativeId = header?.id ?? header?.session_id
  if (!header) {
    if (file.historical || !size) return { id, headerVersion: version, cwd: '', nativeId: '', startedAt: 0, lastRecordedAt: 0 }
    return
  }
  if (!uuid(nativeId)) return
  const surface = codexSurface(header)
  return { id, headerVersion: version, subagent: surface === 'subagent', nonInteractive: surface === 'exec',
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    startedAt, lastRecordedAt: 0, nativeId: nativeId.toLowerCase() }
}

export class ChatSessions {
  readonly headers = new CodexHeaderIndex()
  private readonly targets = new Map<string, CachedSession>()
  private readonly peers = new Map<string, { revision: string; peer: Peer }>()
  constructor(private readonly monitor: () => GenerationMonitor | undefined) {}

  async refresh(ids: readonly string[] = []) {
    const monitor = this.monitor()
    await monitor?.files(new Date(), ids)
    for (const key of this.targets.keys()) if (!this.lookup(key)) this.targets.delete(key)
  }

  lookup(id: string) {
    const colon = id.indexOf(':')
    const file = this.monitor()?.discovered.get(id.slice(colon + 1))
    return file && file.product === id.slice(0, colon) && (!file.grant || currentCodexHome(file.grant)) ? file : undefined
  }

  private readonly directories = new Map<string, { revision: string; cwd?: string }>()

  /** 每份日志只取会话本身的工作目录。子任务不参与交接，也不参与新项目选址。 */
  private async workingDirectory(path: string, file: Log) {
    const revision = revisionOf(file), cached = this.directories.get(path)
    if (cached?.revision === revision) return cached.cwd
    const claude = file.product === 'claude', name = basename(path, '.jsonl')
    if (claude && (!uuid(name) || path.includes(sep + 'subagents' + sep) || file.path.includes(sep + 'subagents' + sep))) return
    let cwd: string | undefined
    await readChatLog(file, lines => {
      for (const line of lines) {
        let row = jsonRow(line)
        if (!row) continue
        if (claude) {
          if (row.isSidechain || row.agentId) return true
          if (row.sessionId !== name || !['user', 'assistant'].includes(row.type) || row.isMeta) continue
        } else if (file.product === 'codex') {
          if (row.type !== 'session_meta' || !row.payload) continue
          row = row.payload
          if (codexSurface(row) === 'subagent') return true
        }
        const dir = file.product.startsWith('antigravity') ? antigravityCwd(row) : row.cwd
        if (typeof dir === 'string' && isAbsolute(dir)) { cwd = dir; return true }
      }
    })
    this.directories.set(path, { revision, ...(cwd && { cwd }) })
    return cwd
  }

  async folders() {
    const files = this.monitor()?.discovered
    if (!files) return []
    for (const path of this.directories.keys()) if (!files.has(path)) this.directories.delete(path)
    const dirs: string[] = []
    for (const [path, file] of files) {
      const cwd = await this.workingDirectory(path, file).catch(() => undefined)
      if (cwd) dirs.push(cwd)
    }
    return dirs
  }

  async projectSession(dir: string, refresh: boolean) {
    const monitor = this.monitor()
    // 点击交接时直接列本机记录，避免会话刚建立、窗口还没刷新就又开一份草稿。
    const files = refresh ? await monitor?.resumeCatalog('claude') : monitor?.discovered
    if (!files) throw new Error('未能读取 Claude 会话清单')
    const ordered = [...files].filter(([, file]) => file.product === 'claude').sort((a, b) => b[1].mtime - a[1].mtime)
    for (const [path, file] of ordered) {
      if (await this.workingDirectory(path, file) === dir) return { id: 'claude:' + path, file }
    }
  }

  // Reserve the filename identity synchronously, then verify against the metadata before launch.
  reservation(sessionId: string, file: Log) {
    const id = filenameId(file.path)
    if (uuid(id)) return sessionKey(file.product as ChatAgent, file.configRoot, id)
    const cached = this.targets.get(sessionId)
    const nativeId = cached?.revision === revisionOf(file) ? cached.nativeId : undefined
    return sessionKey(file.product as ChatAgent, file.configRoot, nativeId ?? file.path)
  }

  private async summary(id: string, file: Log, fresh: boolean) {
    const revision = revisionOf(file)
    const cached = this.targets.get(id)
    if (!fresh && cached?.revision === revision && (cached.retryAt === undefined || cached.retryAt > Date.now())) return cached.result
    const entry: CachedSession = { revision, result: inspect(file, id.slice(id.indexOf(':') + 1), fresh) }
    this.targets.set(id, entry)
    const session = await entry.result
    if (session.reason === 'unknown') entry.retryAt = Date.now() + 1000
    if (session.nativeId) entry.nativeId = session.nativeId
    return session
  }

  private async routingError(file: Log, agent: ChatAgent, nativeId: string, sessionId: string, files: ReadonlyMap<string, CatalogLog> | undefined): Promise<ChatError | undefined> {
    const listed = sessionId.slice(sessionId.indexOf(':') + 1)
    const current = files?.get(listed)
    if (!files || !current || current.dev !== file.dev || current.ino !== file.ino || current.configRoot !== file.configRoot) return 'missing'
    if (agent === 'codex') this.headers.reconcile(files)
    for (const path of this.peers.keys()) if (path.startsWith(agent + ':') && !files.has(path.slice(path.indexOf(':') + 1))) this.peers.delete(path)
    const now = Date.now()
    const load = async (path: string, log: CatalogLog, readMeta: ReadHeader = () => this.headers.get(log)) => {
      if (log.historical) return peerInfo(path, log, now, readMeta).catch(() => undefined)
      const key = log.product + ':' + path
      const revision = revisionOf(log) + ':' + log.historical
      const cached = this.peers.get(key)
      if (cached?.revision === revision) return cached.peer
      const peer = await peerInfo(path, log, now, readMeta).catch(() => undefined)
      if (peer && (!peer.headerVersion || peer.headerVersion === scanVersion(log))) this.peers.set(key, { revision, peer })
      return peer
    }
    const target = await load(listed, current)
    if (!target || (agent === 'codex' && target.nativeId !== nativeId)) return 'busy'
    for (const [path, log] of files) {
      if (log.dev === file.dev && log.ino === file.ino) continue
      const checkId = agent === 'codex' && log.configRoot === file.configRoot
      const checkProject = !log.historical
      let header: ReturnType<typeof readHeader> | undefined
      const readMeta = () => header ??= this.headers.get(log)
      if (checkId) {
        const conflict = await this.headers.conflict(path, log, nativeId, readMeta)
        if (conflict) return conflict === 'unverified-catalog' ? 'busy' : conflict
      }
      if (!checkProject) continue
      const peer = await load(path, log, readMeta)
      if (!peer) return 'busy'
      if (checkId && peer.nativeId === nativeId) return 'duplicate-session'
      if (!target.nonInteractive && !peer.subagent && !peer.nonInteractive && peer.cwd === target.cwd && newerSession(peer, target)) return 'stale'
    }

  }

  async prepareAnswer(file: Log, meta: Session, input: ChatSendRequest): Promise<{ text: string; verifyTarget: () => Promise<ChatError | 'catalog-changed' | undefined> } | { error: ChatError }> {
    const wanted = input.decision
    const item = meta.decision
    if (!item || item.id !== wanted.id || item.kind !== wanted.kind || item.at !== wanted.at || item.digest !== wanted.digest ||
      (item.resetsAt !== undefined && Date.now() < item.resetsAt) ||
      !meta.agent || !meta.nativeId) return { error: 'stale' }
    const text = input.choice === 'continue' ? (item.options.length ? undefined : '继续') : item.options[input.choice]
    if (!text || Buffer.byteLength(text) > CHAT_TEXT_LIMIT) return { error: 'invalid' }
    const { agent, nativeId } = meta
    const projectDirectory = dirname(file.path)
    const catalogTime = agent === 'claude' ? (await stat(projectDirectory, { bigint: true })).ctimeNs : undefined
    const catalog = () => this.monitor()?.resumeCatalog(agent, file.configRoot)
    let files = await catalog()
    const error = await this.routingError(file, agent, nativeId, input.sessionId, files)
    if (error) return { error }
    const verifyTarget = async (): Promise<ChatError | 'catalog-changed' | undefined> => {
      if (agent === 'codex') {
        const latest = await catalog()
        if (!files || !latest) return 'busy'
        const previous = files
        files = latest
        if (!sameCatalog(previous, latest)) {
          return await this.routingError(file, agent, nativeId, input.sessionId, latest) ?? 'catalog-changed'
        }
      }
      if (catalogTime !== undefined && (await stat(projectDirectory, { bigint: true })).ctimeNs !== catalogTime) return 'stale'
      const latest = await readGenerationSlice(file.path, Number.MAX_SAFE_INTEGER, 1, [file.root], file)
      const current = this.lookup(input.sessionId)
      return latest && latest.version === meta.version && current?.dev === file.dev && current.ino === file.ino &&
        current.configRoot === file.configRoot ? undefined : 'busy'
    }
    return { text, verifyTarget }
  }

  async resolve(id: string, fresh = false): Promise<Session | undefined> {
    const file = this.lookup(id)
    if (!file) return
    if (file.product.startsWith('antigravity')) return { agent: null, root: file.configRoot, reason: 'read-only' }
    const session = await this.summary(id, file, fresh)
    if (session.reason === 'missing' || session.reason === 'subagent' || session.reason === 'unknown') return session
    try {
      const cwd = await directory(session.cwd, file.checkAccess)
      return cwd ? { ...session, cwd } : { ...session, reason: 'missing' }
    } catch { return { ...session, reason: 'unknown' } }
  }
}
