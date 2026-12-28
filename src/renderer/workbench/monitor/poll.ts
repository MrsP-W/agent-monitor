import { samePrintDispatches } from '../../../shared/chat-decision.ts'
import { antigravityCwd } from './antigravity-steps.ts'
import { equalFields } from './equal.ts'
import { sessionSource } from '../../../shared/native-decision.ts'
import type { MonitorAgent, MonitorBridge, MonitorLog, MonitorSnapshot, MonitorSourceHealth } from './model.ts'
import { EMPTY_MONITOR, MONITOR_FILE_MAX, MONITOR_READ_MAX } from './model.ts'
import { initialWindow, lineBreak, listedReader, MiddleScan, readWindowLines, type LogText, type WindowLines } from './tail.ts'
import type { CodexMessageOccurrences } from './codex-conversation.ts'
import { CLAUDE_PLAN, CLAUDE_WRAP_UP, observeClaudeProgress, observeClaudeTurn, ingestCodexHistoryLine, createDraft, ingestLines, publishDrafts, quotaSampleTime, scopedSessionId, type LogDraft } from './parse.ts'

export interface CodexWindowHistory {
  size: number
  start: number
  version: string
  header: LogDraft['historyHeader']
  replies: CodexMessageOccurrences
}

/** Byte cursor and draft for one log file. */
export interface LogCursor {
  /** Next byte to read. */
  offset: number
  /** Session accumulated from this file. */
  draft: LogDraft
  /** Latest file metadata from discovery, including after a failed read. */
  observed: MonitorLog
  claudeWindow?: {start: number; sources: LogDraft['sources']; size: number; version: string}
  windowHistory?: CodexWindowHistory
  middle?: { scan: MiddleScan; history: LogDraft; end: number; tailOffset: number; aligned: boolean }
  readSize?: number
  initialSize?: number
  readStamp?: string
  readFailed?: boolean
}

const HEAD_CONTEXT_BYTES = 256_000

function ingestMiddleLine(draft: LogDraft, line: string, offset: number, now: number, gap: number) {
  if (draft.agent === 'codex') return ingestCodexHistoryLine(draft, line, offset, now, false)
  if (gap >= 0 && (draft.claudeCwdOffset ?? -1) <= gap) draft.sources.gap()
  const trackingTurn = draft.claudeNextStep && draft.claudeNextStep.nextTurnOffset === undefined
  if (!trackingTurn && !line.includes('"user"') && !line.includes('"cwd"') && !line.includes('"message"') && !line.includes('"entrypoint"') && !line.includes(CLAUDE_WRAP_UP) && !line.includes(CLAUDE_PLAN) && !line.includes('<task-id>') && !line.includes('<task-notification') && !line.includes('"toolUseResult"') && !line.includes('"result"') && !line.includes('"turn_duration"') && !/"isSidechain"\s*:\s*true/u.test(line)) return
  let row
  try { row = JSON.parse(line) } catch { return }
  if (row) observeClaudeProgress(draft, row, observeClaudeTurn(draft, row, offset), offset)
}

function applyClaudeGap(draft: LogDraft, gap: number) {
  if (gap < 0) return
  if ((draft.claudeCwdOffset ?? -1) <= gap) draft.sources.gap()
  delete draft.published
  if (draft.surface !== 'subagent') draft.claudeSurfaceUnconfirmed = true
  if (draft.claudeNextStep && draft.claudeNextStep.offset < gap) delete draft.claudeNextStep
  if ((draft.progressOffset ?? gap) < gap) { delete draft.plan; delete draft.recap }
  for (const [id, task] of draft.background ?? []) if (task.offset < gap) draft.background!.delete(id)
  if ((draft.waitingOffset ?? -1) < gap && !draft.background?.size) {
    delete draft.waitingAt
    delete draft.waitingOffset
    delete draft.backgroundBack
  }
  if ((draft.claudeUserOffset ?? -1) <= gap) {
    draft.claudeTurnUnconfirmed = true
    delete draft.hubDispatched
  }
}

function setClaudeRecordPending(draft: LogDraft, pending: boolean) {
  if (!!draft.claudeRecordPending === pending) return
  if (pending) draft.claudeRecordPending = true
  else delete draft.claudeRecordPending
  delete draft.published
}

function sourceGap(draft: LogDraft) {
  if (draft.codexReplies) draft.codexReplies = draft.codexReplies.afterGap()
  else draft.sources.gap()
  delete draft.published
}

function ingestWindow(draft: LogDraft, split: WindowLines, now: number, offset: number, initialSize: number) {
  if (split.gap) {
    sourceGap(draft)
    if (draft.agent === 'claude') applyClaudeGap(draft, offset)
  }
  if (split.skipping) draft.skippingRecord = true
  else delete draft.skippingRecord
  setClaudeRecordPending(draft, !!split.pending)
  if (split.complete) ingestLines(draft, split.complete, now, { offset: offset + (split.leadingBytes ?? 0), initialSize }, split.data)
}

function ingestHeadMetadata(draft: LogDraft, head: LogText, tailOffset: number, now: number): number {
  const { text, data: bytes } = head
  const limit = draft.agent === 'codex' ? tailOffset : Math.min(tailOffset, HEAD_CONTEXT_BYTES)
  let start = 0
  let byteOffset = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    // 只处理换行落在上限之内的完整行。
    if (newline < 0) break
    const end = lineBreak(bytes, byteOffset, newline - start)
    if (end < 0 || end >= limit) break
    const line = text.slice(start, newline)
    start = newline + 1
    const offset = byteOffset
    byteOffset = end + 1
    if (draft.agent === 'codex') {
      ingestCodexHistoryLine(draft, line, offset, now, byteOffset <= HEAD_CONTEXT_BYTES)
      continue
    }
    const ingest = (record: string) => ingestLines(draft, record, now, { offset, initialSize: Infinity })
    try {
      const row = JSON.parse(line) as { type?: string; source?: string; isSidechain?: boolean; timestamp?: unknown; created_at?: unknown; payload?: { type?: string; role?: string } }
      if (row.type === 'session_meta') {
        ingest(line)
      } else if (start <= HEAD_CONTEXT_BYTES && (row.type === 'custom-title' || row.type === 'user' || row.payload?.type === 'user_message' || (row.payload?.type === 'message' && row.payload.role === 'user') || row.source === 'USER' || row.source === 'USER_EXPLICIT')) {
        ingest(line)
      } else if (draft.agent === 'claude') {
        observeClaudeProgress(draft, row, observeClaudeTurn(draft, row, offset), offset)
      } else if (draft.agent === 'antigravity') {
        const cwd = antigravityCwd(row)
        if (cwd) ingest(JSON.stringify({ cwd, timestamp: row.timestamp ?? row.created_at }))
      }
    } catch { continue }
  }
  return byteOffset
}

interface DirectoryVersion {
  byPath: Map<string, MonitorLog>
  listed: readonly MonitorLog[]
  health: string
}

export interface PollCache {
  directory?: DirectoryVersion
  summary?: SummaryIndex
  last?: {
    selected: { sessionId: string; path: string } | undefined
    snapshot: MonitorSnapshot
    from: number
    continueReading: boolean
  }
}

// 目录顺序决定失败和待确认列表的顺序。目录结构不变时，只调度变更和上轮未完成的路径。
function changedLogs(previous: DirectoryVersion | undefined, listed: readonly MonitorLog[], health: string, pending: ReadonlySet<string>) {
  if (!previous || health !== previous.health || listed.length !== previous.listed.length) return
  if (previous.listed === listed && !pending.size) return { work: [], reordered: false }
  const work: MonitorLog[] = []
  let reordered = false
  for (const [i, file] of listed.entries()) {
    const old = previous.byPath.get(file.path)
    if (!old || file.product !== old.product) return
    reordered ||= previous.listed[i]!.path !== file.path
    if (pending.has(file.path) || !equalFields(file, old)) work.push(file)
  }
  return { work, reordered }
}

/**
 * Read newly appended log bytes and refresh file text.
 * @param bridge - read-only host bridge.
 * @param cursors - per-file cursors retained between polls.
 * @param now - clock for freshness and running detection.
 * @returns the current snapshot. A failed poll returns the last good picture.
 */
export async function pollMonitor(
  bridge: Pick<MonitorBridge, 'files' | 'health' | 'read' | 'readText'>,
  cursors: Map<string, LogCursor>,
  now: number,
  selected?: { sessionId: string; path: string },
  cache?: PollCache,
): Promise<MonitorSnapshot> {
  const listed: readonly MonitorLog[] = await bridge.files()
  const statuses = await bridge.health?.().catch(() => null)
  const healthKey = JSON.stringify(statuses) ?? ''
  const last = cache?.last
  const previous = cache?.summary
  const changes = last && previous && now >= last.from && now < previous.until
    ? changedLogs(cache?.directory, listed, healthKey, previous.pending) : undefined
  if (last && changes?.work.length === 0 && !changes.reordered && selected === last.selected) return last.snapshot
  const failedInspections = new Set(statuses?.failedSessionIds)
  if (!changes) {
    const live = new Set(listed.map(file => file.path))
    for (const [path, cursor] of cursors) {
      if (live.has(path)) continue
      if (statuses?.[cursor.draft.agent] === 'ok' && !failedInspections.has(cursor.draft.id)) cursors.delete(path)
      else cursor.readFailed = true
    }
  }
  let continueReading = false
  const work = changes?.work ?? listed
  // 同轮待补的历史均分时间，避免每份大文件都用满一轮。
  const sharing = work.reduce((count, file) => count + Number(!!cursors.get(file.path)?.middle), 0)
  for (const file of work) {
    const reader = listedReader(bridge, file.size)
    const freshCursor = (): LogCursor => ({ offset: 0, observed: file, draft: createDraft(file) })
    let retained = cursors.get(file.path)
    if (!retained || retained.observed.identity !== file.identity || retained.observed.cursorRevision !== file.cursorRevision ||
      !samePrintDispatches(retained.observed.printDispatchTimes, file.printDispatchTimes)) {
      retained = freshCursor()
      cursors.set(file.path, retained)
    }
    retained.observed = file
    const retryWindow = retained.draft.codexEntryScan === 'pending'
    if (!retryWindow && !retained.middle && !retained.readFailed && retained.readStamp === file.stamp && retained.readSize === file.size) continue
    const rewritten = retained.readStamp !== undefined && retained.readStamp !== file.stamp
      && file.size <= (retained.readSize ?? retained.offset)
    // 临时发布的头尾可供窗口查看。重试从同一段初始历史重建，避免把新写入的行计入历史。
    let cursor = rewritten ? freshCursor() : retained
    let readFrom = retryWindow ? 0 : cursor.offset
    let chunk = await reader.read(file.path, readFrom, MONITOR_READ_MAX).catch(() => null)
    if (chunk && (chunk.size < cursor.offset || chunk.size < (cursor.initialSize ?? 0))) {
      cursor = freshCursor()
      readFrom = 0
      chunk = await reader.read(file.path, 0, MONITOR_READ_MAX).catch(() => null)
    }
    if (!chunk) {
      retained.readFailed = true
      continue
    }
    if (cursor.draft.codexReplies) await cursor.draft.codexReplies.restore()
    const beforeOffset = cursor.offset
    const beforeMiddle = cursor.middle?.scan.position
    const middle = cursor.middle
    if (middle) {
      const scanned = await middle.scan.read(reader, file.path, middle.end, chunk,
        (line, offset) => ingestMiddleLine(middle.history, line, offset, now, middle.scan.lastMissingOffset), true, () => sourceGap(middle.history), sharing).catch(() => 'failed' as const)
      if (scanned === 'failed') { retained.readFailed = true; continue }
      const claude = middle.history.agent === 'claude'
      if (scanned === 'complete' || scanned === 'incomplete') {
        const tail = await reader.read(file.path, middle.tailOffset, MONITOR_READ_MAX).catch(() => null)
        if (!tail || tail.size < chunk.size || (tail.size === chunk.size && tail.version !== chunk.version)) {
          retained.readFailed = true
          continue
        }
        if (!claude && scanned === 'complete' && middle.aligned && middle.tailOffset === middle.end) {
          cursor.windowHistory = { start: middle.end, size: tail.size, version: tail.version, header: middle.history.historyHeader,
            replies: await middle.history.codexReplies!.copyForTail() }
        }
        // 核对期间窗口可能已经收到回执，追到已发布的位置才替换窗口和托盘状态。
        const split = await readWindowLines(reader, file.path, middle.tailOffset, tail, file.product, middle.history.skippingRecord).catch(() => null)
        if (!split) { retained.readFailed = true; continue }
        if (claude) {
          applyClaudeGap(middle.history, middle.scan.lastMissingOffset)
          cursor.claudeWindow = {start: middle.tailOffset, sources: middle.history.sources.copy(), size: tail.size, version: tail.version}
        }
        if (middle.tailOffset + split.advance < cursor.offset) {
          ingestWindow(middle.history, split, now, middle.tailOffset, cursor.initialSize!)
          middle.tailOffset += split.advance
        } else {
          if (!claude) middle.history.codexEntryScan = scanned === 'complete' ? 'complete' : 'limited'
          cursor = { ...cursor, offset: middle.tailOffset, draft: middle.history }
          delete cursor.middle
          readFrom = middle.tailOffset
          chunk = tail
        }
      }
    }
    let latestSize = chunk.size
    const initialSize = cursor.initialSize ??= chunk.sizeBeforeGrowth ?? chunk.size
    if (readFrom === 0 || readFrom < initialSize) {
      const codex = file.product === 'codex'
      const window = await initialWindow(reader, file.path, file.product, chunk, readFrom, initialSize).catch(() => null)
      if (!window) {
        retained.readFailed = true
        continue
      }
      if (retryWindow && cursor === retained && !window.head) continue
      latestSize = window.latestSize
      if (window.head !== undefined) {
        let draft = createDraft(file)
        if (cursor.draft.agSteps) {
          draft.agSteps = cursor.draft.agSteps
          const status = await draft.agSteps.indexBefore(reader, file.path, window.offset, window.chunk).catch(() => 'failed')
          if (status !== 'complete' && status !== 'incomplete') {
            cursor.readFailed = status === 'failed'
            continueReading = !cursor.readFailed || continueReading
            cursor.draft.replaying = true
            delete cursor.draft.published
            cursors.set(file.path, cursor)
            continue
          }
        }
        const headEnd = ingestHeadMetadata(draft, window.head, window.offset, now)
        if (draft.agSteps) {
          draft.sources.observe(draft.agSteps.cwdBeforeTail(window.offset))
          if (draft.sources.verified) draft.cwd = draft.sources.verified
        }
        const skippedMiddle = draft.surface === 'subagent' && window.offset > headEnd
        delete cursor.windowHistory
        if (codex || (draft.agent === 'claude' && window.offset > headEnd)) {
          const scan = new MiddleScan(headEnd)
          const scanned = draft.surface === 'subagent' ? 'complete' : !window.head.text ? 'limited' : await scan.read(reader, file.path,
            window.offset, window.chunk, (line, offset) => ingestMiddleLine(draft, line, offset, now, scan.lastMissingOffset), false, () => sourceGap(draft),
          ).catch(() => 'failed' as const)
          if (scanned === 'limited' || (!codex && scanned === 'pending')) {
            cursor.middle = { scan, history: draft, end: window.offset, tailOffset: window.offset, aligned: window.head.aligned }
            draft = createDraft(file)
            ingestHeadMetadata(draft, window.head, window.offset, now)
            if (!codex) {
              delete draft.hubDispatched
              delete draft.claudeNextStep
              // 中段还没读，开头的清单可能早就翻篇了，读完再说。
              delete draft.plan
              delete draft.planStale
              delete draft.planHidden
              delete draft.recap
              delete draft.background
              delete draft.waitingAt
              delete draft.waitingOffset
              delete draft.backgroundBack
              draft.sources.gap()
            }
          }
          if (scanned === 'failed') {
            retained.readFailed = true
            continue
          }
          if (codex) {
            if (!skippedMiddle && scanned === 'complete' && window.head.aligned) cursor.windowHistory = { start: window.offset, size: window.chunk.size, version: window.chunk.version,
              header: draft.historyHeader, replies: await draft.codexReplies!.copyForTail() }
            draft.codexEntryScan = scanned === 'incomplete' ? 'limited' : scanned
            if (scanned === 'pending') delete draft.codexTurnSurface
            if (scanned === 'pending' || scanned === 'limited') sourceGap(draft)
          } else applyClaudeGap(draft, scan.lastMissingOffset)
        }
        if (skippedMiddle || !window.head.aligned) sourceGap(draft)
        if (file.product === 'claude') cursor.claudeWindow = {start: window.offset, sources: draft.sources.copy(), size: window.chunk.size, version: window.chunk.version}
        if (codex && (skippedMiddle || !window.head.aligned || draft.codexEntryScan !== 'complete')) {
          delete draft.hubDispatched
          delete draft.codexUserTurn
        } else if (draft.agent === 'antigravity' && window.offset > headEnd) {
          delete draft.hubDispatched
        }
        if (!window.head.aligned) {
          draft.skippingRecord = true
          if (cursor.middle) cursor.middle.history.skippingRecord = true
        }
        cursor.draft = draft
      }
      cursor.offset = window.offset
      chunk = window.chunk
    }
    const split = await readWindowLines(reader, file.path, cursor.offset, chunk, file.product, cursor.draft.skippingRecord).catch(() => null)
    if (!split) {
      retained.readFailed = true
      if (file.product === 'claude') setClaudeRecordPending(retained.draft, true)
      continue
    }
    ingestWindow(cursor.draft, split, now, cursor.offset, initialSize)
    if (split.advance > 0) {
      cursor.offset += split.advance
      if (file.product === 'codex' && cursor.offset >= MONITOR_READ_MAX && !cursor.draft.codexEntryScan) {
        cursor.draft.codexEntryScan = 'complete'
        delete cursor.draft.published
      }
    }
    // 尾窗里的用户输入能确定回合，但中段仍可能含子会话标记或同一工具调用的首份记录。
    if (cursor.middle?.history.agent === 'claude') {
      if (cursor.middle.history.claudeInteractive) {
        cursor.draft.claudeInteractive = true
        delete cursor.draft.nonInteractive
      }
      delete cursor.draft.published
      cursor.draft.claudeTurnUnconfirmed = true
      if (cursor.middle.history.surface === 'subagent' && cursor.draft.surface !== 'subagent') {
        cursor.draft.surface = 'subagent'
        delete cursor.draft.published
      }
    }
    if (file.product === 'codex' && !cursor.draft.sawMeta && !cursor.draft.codexEntryScan) cursor.draft.codexMetaMissingSince ??= now
    const replaying = cursor.offset < initialSize
    if (replaying !== !!cursor.draft.replaying) {
      cursor.draft.replaying = replaying
      delete cursor.draft.published
    }
    cursor.draft.logVersion = file.identity + ':' + file.stamp
    cursor.readFailed = false
    if (file.size === chunk.size && latestSize === chunk.size) cursor.readStamp = file.stamp
    else delete cursor.readStamp
    if (split.readToEnd) cursor.readSize = chunk.size
    else delete cursor.readSize
    if (cursor.middle && cursor.middle.scan.position !== beforeMiddle ||
      !split.readToEnd && cursor.offset > beforeOffset && cursor.offset < file.size) continueReading = true
    if (cursor.draft.terminal && !cursor.middle && !replaying) {
      if (cursor.draft.codexReplies) await cursor.draft.codexReplies.compact()
      if (cursor.windowHistory) await cursor.windowHistory.replies.compact()
      cursor.claudeWindow?.sources.compact()
      cursor.windowHistory?.replies.sources.compact()
    }
    cursors.set(file.path, cursor)
  }
  const summary = changes ? previous! : new SummaryIndex(now)
  if (changes) {
    for (const file of work) summary.observe(file.path, cursors.get(file.path)!.draft, now)
  } else {
    for (const [path, cursor] of cursors) summary.observe(path, cursor.draft, now)
  }
  const drafts = [...summary.drafts.values()]
  if (selected) for (const draft of drafts) {
    if (selected.sessionId !== draft.id) continue
    for (const file of draft.files) {
      if (file.path !== selected.path) continue
      const absolute = /^(?:[A-Za-z]:[\\/]|\/)/u.test(file.path)
        ? file.path : draft.cwd === '' ? '' : `${draft.cwd}/${file.path}`
      if (absolute === '') continue
      const text = await bridge.readText(absolute, MONITOR_FILE_MAX).catch(() => null)
      if (text === null || file.content === text) continue
      delete draft.published
      const index = draft.files.indexOf(file)
      draft.files[index] = { ...file, content: text }
    }
  }
  const base = drafts.length === 0 ? EMPTY_MONITOR : publishDrafts(drafts, now)
  for (const draft of drafts) if (draft.terminal) draft.sources.compact()
  for (const file of work) summary.progress(cursors.get(file.path)!)
  const failedSessionIds = [...failedInspections, ...summary.ordered(summary.unfinished, listed)]
  const pendingQuestionSessionIds = summary.ordered(summary.questions, listed)
  const inspectionErrors = new Set(Array.from(failedInspections, sessionSource))
  function sourceHealth(agent: MonitorAgent): MonitorSourceHealth {
    const failed = inspectionErrors.has(agent) || summary.errors[agent].size > 0
    const status = statuses?.[agent] ?? 'unchecked'
    const lastActivity = summary.activity[agent]
    return { status: failed ? 'error' : status, ...(lastActivity && { lastActivity }),
      ...(failed && { directoryStatus: status }) }
  }
  const health = { codex: sourceHealth('codex'), antigravity: sourceHealth('antigravity'), claude: sourceHealth('claude') }
  const snapshot = { ...base, health, failedSessionIds, pendingQuestionSessionIds, usage: summary.usage.snapshot() }
  if (cache) {
    const byPath = changes ? cache.directory!.byPath : new Map<string, MonitorLog>()
    for (const file of work) byPath.set(file.path, file)
    cache.directory = { listed, byPath, health: healthKey }
    cache.summary = summary
    cache.last = { selected, snapshot, from: now, continueReading }
  }
  return snapshot
}

function flag(set: Set<string>, path: string, active: boolean) {
  if (active) set.add(path)
  else set.delete(path)
}

class SummaryIndex {
  readonly drafts = new Map<string, LogDraft>()
  readonly pending = new Set<string>()
  readonly unfinished = new Set<string>()
  readonly questions = new Set<string>()
  readonly errors = { codex: new Set<string>(), claude: new Set<string>(), antigravity: new Set<string>() }
  readonly activity = { codex: 0, claude: 0, antigravity: 0 }
  readonly usage: UsageIndex
  until: number

  constructor(now: number) {
    this.usage = new UsageIndex(now)
    this.until = new Date(now).setHours(24, 0, 0, 0)
  }

  observe(path: string, draft: LogDraft, now: number) {
    const { agent, lastRecordedAt } = draft
    const old = this.drafts.get(path)
    this.drafts.set(path, draft)
    // 原游标的时间只会向前走，只有替换掉最新的一份时才需要重找最大值。
    if (old?.lastRecordedAt === this.activity[agent] && lastRecordedAt < this.activity[agent]) {
      this.activity[agent] = 0
      for (const other of this.drafts.values()) if (other.agent === agent) this.activity[agent] = Math.max(this.activity[agent], other.lastRecordedAt)
    }
    this.activity[agent] = Math.max(this.activity[agent], lastRecordedAt)
    this.usage.update(path, draft, now)
  }

  progress(cursor: LogCursor) {
    const { observed: file, draft } = cursor
    this.until = Math.min(this.until, this.usage.until, draft.published?.until ?? Infinity)
    flag(this.pending, file.path, !!cursor.readFailed || !!cursor.middle || draft.codexEntryScan === 'pending' ||
      cursor.readSize !== file.size || cursor.readStamp !== file.stamp)
    flag(this.errors[draft.agent], file.path, !!cursor.readFailed)
    // 半行即使读到了文件末尾，也要等到换行才算核验完成。
    flag(this.unfinished, file.path, !!cursor.readFailed || !!draft.replaying || !!draft.skippingRecord || cursor.offset < file.size)
    flag(this.questions, file.path, !!draft.claudeTurnUnconfirmed || !!draft.claudeSurfaceUnconfirmed ||
      !!draft.claudeRecordPending || draft.codexEntryScan === 'limited' || draft.codexEntryScan === 'pending' || !!draft.published?.session.awaitingCodexMeta)
  }

  ordered(paths: Set<string>, listed: readonly MonitorLog[]) {
    return paths.size ? listed.filter(file => paths.has(file.path)).map(file => this.drafts.get(file.path)!.id) : []
  }
}

// 同一条消息或会话可能还在别的日志里。撤掉一份时，剩余副本的最大值接替它。
class TokenTotals {
  // 大多数消息只出现于一份日志，只有重复时才需要保存多份计数。
  private readonly copies = new Map<string, number | number[]>()
  private readonly byPath = new Map<string, Map<string, number>>()
  private total = 0

  clear(path: string) {
    const previous = this.byPath.get(path)
    if (!previous) return
    for (const [id, tokens] of previous) {
      const values = this.copies.get(id)!
      if (typeof values === 'number') {
        this.total -= values
        this.copies.delete(id)
      } else {
        this.total -= Math.max(...values)
        values.splice(values.indexOf(tokens), 1)
        this.total += Math.max(...values)
        if (values.length === 1) this.copies.set(id, values[0]!)
      }
    }
    previous.clear()
  }

  add(path: string, id: string, tokens: number) {
    let entries = this.byPath.get(path)
    if (!entries) this.byPath.set(path, entries = new Map())
    entries.set(id, tokens)
    const old = this.copies.get(id)
    if (old === undefined) {
      this.total += tokens
      this.copies.set(id, tokens)
    } else {
      const values = typeof old === 'number' ? [old] : old
      this.total += Math.max(0, tokens - Math.max(...values))
      values.push(tokens)
      this.copies.set(id, values)
    }
  }

  get tokens() { return this.copies.size ? this.total : undefined }
}

class UsageIndex {
  private readonly codex = new TokenTotals()
  private readonly claude = new TokenTotals()
  private readonly quotas = new Map<string, LogDraft['quota']>()
  private latestQuota: LogDraft['quota']
  private quotasChanged = false
  private readonly today: Date
  until = Infinity

  constructor(now: number) {
    this.today = new Date(now)
    this.today.setHours(0, 0, 0, 0)
  }

  update(path: string, draft: LogDraft, now: number) {
    if (draft.agent === 'codex') {
      this.codex.clear(path)
      const id = draft.metaId ? scopedSessionId(draft, draft.metaId) : draft.id
      if (draft.usageTokens !== undefined) this.codex.add(path, id, draft.usageTokens)
      if (this.quotas.get(path) !== draft.quota) this.quotasChanged = true
      this.quotas.set(path, draft.quota)
    }
    if (draft.agent === 'claude') {
      this.claude.clear(path)
      for (const [id, item] of draft.claudeUsage) {
        if (item.at > now) this.until = Math.min(this.until, item.at)
        else if (item.at >= this.today.getTime()) this.claude.add(path, id, item.tokens)
      }
    }
  }

  snapshot(): NonNullable<MonitorSnapshot['usage']> {
    if (this.quotasChanged) {
      this.quotasChanged = false
      this.latestQuota = undefined
      for (const quota of this.quotas.values()) {
        const sampledAt = quotaSampleTime(quota)
        if (sampledAt !== undefined && sampledAt > (quotaSampleTime(this.latestQuota) ?? -Infinity)) this.latestQuota = quota
      }
    }
    const latestQuota = this.latestQuota
    const tokens = this.codex.tokens, todayTokens = this.claude.tokens, today = this.today
    return {
      ...(tokens !== undefined || latestQuota ? { codex: {
        ...(tokens !== undefined && { tokens, tokenScope: 'observed' as const, partial: true }),
        ...(latestQuota && { quotas: latestQuota.map(item => ({ ...item, source: 'codex-log' as const })) }),
      } } : {}),
      ...(todayTokens !== undefined && { claude: { todayTokens,
        todayKey: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}` } }),
    }
  }
}

export function logUsage(drafts: readonly LogDraft[], now: number) {
  const usage = new UsageIndex(now)
  for (const [index, draft] of drafts.entries()) usage.update(String(index), draft, now)
  return usage.snapshot()
}
