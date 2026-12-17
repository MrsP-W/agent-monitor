import { samePrintDispatches } from '../../../shared/chat-decision.ts'
import { antigravityCwd } from './antigravity-steps.ts'
import { equalFields } from './equal.ts'
import { sessionSource } from '../../../shared/native-decision.ts'
import type { MonitorAgent, MonitorBridge, MonitorLog, MonitorSnapshot, MonitorSourceHealth } from './model.ts'
import { EMPTY_MONITOR, MONITOR_FILE_MAX, MONITOR_READ_MAX } from './model.ts'
import { initialWindow, listedReader, MIDDLE_SCAN_MS, MiddleScan, readWindowLines, type LogText, type WindowLines } from './tail.ts'
import type { CodexMessageOccurrences } from './codex-conversation.ts'
import { CLAUDE_UPDATE_PLAN, CLAUDE_WRAP_UP, clearClaudePlanBefore, observeClaudeTurn, ingestCodexHistoryLine, createDraft, ingestLines, publishDrafts, quotaSampleTime, scopedSessionId, type LogDraft } from './parse.ts'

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
  if (!trackingTurn && !line.includes('"user"') && !line.includes('"cwd"') && !line.includes('"message"') && !line.includes('"entrypoint"') && !line.includes(CLAUDE_WRAP_UP) && !line.includes(CLAUDE_UPDATE_PLAN) && !/"isSidechain"\s*:\s*true/u.test(line)) return
  let row
  try { row = JSON.parse(line) } catch { return }
  if (row) observeClaudeTurn(draft, row, offset)
}

function applyClaudeGap(draft: LogDraft, gap: number) {
  if (gap < 0) return
  if ((draft.claudeCwdOffset ?? -1) <= gap) draft.sources.gap()
  delete draft.published
  if (draft.surface !== 'subagent') draft.claudeSurfaceUnconfirmed = true
  if (draft.claudeNextStep && draft.claudeNextStep.offset < gap) delete draft.claudeNextStep
  clearClaudePlanBefore(draft.claudePlan, gap)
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
    const end = bytes.indexOf(10, byteOffset)
    if (newline < 0 || end < 0 || end >= limit) break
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
        observeClaudeTurn(draft, row, offset)
      } else if (draft.agent === 'antigravity') {
        const cwd = antigravityCwd(row)
        if (cwd) ingest(JSON.stringify({ cwd, timestamp: row.timestamp ?? row.created_at }))
      }
    } catch { continue }
  }
  return byteOffset
}

export interface PollCache {
  last?: {
    listed: readonly MonitorLog[]
    health: string
    selected: { sessionId: string; path: string } | undefined
    snapshot: MonitorSnapshot
    from: number
    until: number
    continueReading: boolean
  }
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
  if (last && now >= last.from && now < last.until && selected === last.selected && healthKey === last.health &&
    listed.length === last.listed.length && listed.every((file, index) => equalFields(file, last.listed[index]!))) return last.snapshot
  const failedInspections = new Set(statuses?.failedSessionIds)
  const live = new Set(listed.map(file => file.path))
  for (const [path, cursor] of cursors) {
    const status = statuses?.[cursor.draft.agent]
    if (live.has(path)) continue
    if (status === 'ok' && !failedInspections.has(cursor.draft.id)) cursors.delete(path)
    else cursor.readFailed = true
  }
  let continueReading = false
  // 一轮里各份大日志的回扫共用这段时间，每份至少读一段；几百 MB 的对话几轮就能读完，不用等几分钟。
  const middleDeadline = performance.now() + MIDDLE_SCAN_MS
  for (const file of listed) {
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
    const beforeOffset = cursor.offset
    const beforeMiddle = cursor.middle?.scan.position
    const middle = cursor.middle
    if (middle) {
      const from = chunk
      const resume = () => middle.scan.read(reader, file.path, middle.end, from,
        (line, offset) => ingestMiddleLine(middle.history, line, offset, now, middle.scan.lastMissingOffset), true, () => sourceGap(middle.history)).catch(() => 'failed' as const)
      let scanned = await resume()
      while (scanned === 'limited' && performance.now() < middleDeadline) scanned = await resume()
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
            replies: middle.history.codexReplies!.copyForTail() }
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
              delete draft.claudePlan
              draft.sources.gap()
            }
          }
          if (scanned === 'failed') {
            retained.readFailed = true
            continue
          }
          if (codex) {
            if (!skippedMiddle && scanned === 'complete' && window.head.aligned) cursor.windowHistory = { start: window.offset, size: window.chunk.size, version: window.chunk.version,
              header: draft.historyHeader, replies: draft.codexReplies!.copyForTail() }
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
        delete cursor.draft.claudePlan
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
    cursors.set(file.path, cursor)
  }
  const drafts = [...cursors.values()].map(cursor => cursor.draft)
  for (const draft of drafts) {
    if (selected?.sessionId !== draft.id) continue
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
  const files = listed.map(file => cursors.get(file.path)!)
  // 读到了文件尾仍可能只收到半行，跳过超长行也要等到它的换行符。
  const unfinished = files.filter(file => file.readFailed || file.draft.replaying || file.draft.skippingRecord || file.offset < file.observed.size)
  const failedSessionIds = [...failedInspections, ...unfinished.map(file => file.draft.id)]
  // 入口待确认只延后问题的通知基线，同会话的错误仍可上报。
  const pendingQuestionSessionIds = files.filter(({ draft }) =>
    draft.claudeTurnUnconfirmed || draft.claudeSurfaceUnconfirmed || draft.claudeRecordPending || draft.codexEntryScan === 'limited' || draft.codexEntryScan === 'pending' || draft.published?.session.awaitingCodexMeta).map(file => file.draft.id)
  const inspectionErrors = new Set(Array.from(failedInspections, sessionSource))
  function sourceHealth(agent: MonitorAgent): MonitorSourceHealth {
    const own = files.filter(file => file.draft.agent === agent)
    const failed = inspectionErrors.has(agent) || own.some(file => file.readFailed)
    const status = statuses?.[agent] ?? 'unchecked'
    const lastActivity = Math.max(0, ...drafts.filter(draft => draft.agent === agent).map(draft => draft.lastRecordedAt))
    return { status: failed ? 'error' : status, ...(lastActivity && { lastActivity }),
      ...(failed && { directoryStatus: status }) }
  }
  const health = { codex: sourceHealth('codex'), antigravity: sourceHealth('antigravity'), claude: sourceHealth('claude') }
  const snapshot = { ...base, health, failedSessionIds, pendingQuestionSessionIds, usage: logUsage(drafts, now) }
  if (cache) {
    // 已读完的清单只在内容、选中文件、日期或展示状态到期时重新汇总。
    const midnight = new Date(now).setHours(24, 0, 0, 0)
    let until = midnight
    for (const cursor of files) {
      if (cursor.readFailed || cursor.middle || cursor.draft.codexEntryScan === 'pending' ||
        cursor.readSize !== cursor.observed.size || cursor.readStamp !== cursor.observed.stamp) { until = now; break }
      until = Math.min(until, cursor.draft.published?.until ?? Infinity)
      for (const item of cursor.draft.claudeUsage.values()) if (item.at > now) until = Math.min(until, item.at)
    }
    cache.last = { listed, health: healthKey, selected, snapshot, from: now, until, continueReading }
  }
  return snapshot
}

export function logUsage(drafts: readonly LogDraft[], now: number) {
  // Cumulative Codex snapshots are deduplicated by session; streamed Claude messages by message id.
  const codex = new Map<string, number>()
  const claude = new Map<string, number>()
  const today = new Date(now); today.setHours(0, 0, 0, 0)
  let latestQuota: typeof drafts[number]['quota']
  for (const draft of drafts) {
    if (draft.agent === 'codex') {
      const id = draft.metaId ? scopedSessionId(draft, draft.metaId) : draft.id
      if (draft.usageTokens !== undefined) codex.set(id, Math.max(codex.get(id) ?? 0, draft.usageTokens))
      const sampledAt = quotaSampleTime(draft.quota)
      const latestAt = quotaSampleTime(latestQuota)
      if (sampledAt !== undefined && (latestAt === undefined || sampledAt > latestAt)) latestQuota = draft.quota
    }
    if (draft.agent === 'claude') for (const [id, item] of draft.claudeUsage) if (item.at >= today.getTime() && item.at <= now) claude.set(id, Math.max(claude.get(id) ?? 0, item.tokens))
  }
  const usage: NonNullable<MonitorSnapshot['usage']> = {
    ...(codex.size || latestQuota ? { codex: { ...(codex.size ? { tokens: [...codex.values()].reduce((a, b) => a + b, 0), tokenScope: 'observed' as const, partial: true } : {}), ...(latestQuota ? { quotas: latestQuota.map(item => ({ ...item, source: 'codex-log' as const })) } : {}) } } : {}),
    ...(claude.size ? { claude: { todayTokens: [...claude.values()].reduce((a, b) => a + b, 0),
      todayKey: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}` } } : {}),
  }
  return usage
}
