import { antigravityChatMessage, antigravityToolIds, AntigravitySteps } from './antigravity-steps.ts'
import { recordId } from '../../../shared/chat-decision.ts'
import * as claude from '../vendor/agent-timeline/claude.mjs'
import { safeToolText } from './tool-text.ts'
import {
  MONITOR_READ_MAX as WINDOW_BYTES,
  MONITOR_MESSAGE_CAP as MESSAGE_CAP,
  type MonitorBridge,
  type MonitorConversation,
  type MonitorLog,
  type MonitorMessage,
} from './model.ts'
import { SourceDirectories } from './source-cwd.ts'
import type { CodexWindowHistory, LogCursor } from './poll.ts'
import { CodexConversation, CodexMessageOccurrences, codexHeaderMetadata } from './codex-conversation.ts'
import { hiddenCodexPrompt, isInternal } from './prompt-tags.ts'
import { claudeUserBlock, visibleUserText, withoutAttachmentHeader } from './fold.ts'
import { equalFields } from './equal.ts'
import { findWindowHeader, initialWindow, listedReader, logLineBytes, MiddleScan, readCodexHead, readLogTail, readWindowLines } from './tail.ts'
import { claudeUserDispatch, observeClaudeSource, deleteOldestKey, type LogSource } from './parse.ts'


type Block = { type?: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; is_error?: boolean }
type Parsed = {
  type?: string
  turnOrigin?: unknown
  origin?: { kind?: unknown }
  isMeta?: boolean
  phase?: string
  timestamp?: string | null
  message?: { content?: Block[] }
}

/** Parsing and the last successful message window for one active transcript. */
export interface ConversationCursor {
  readonly sessionId: string
  sources: SourceDirectories
  claudePrefix?: {scan: MiddleScan; sources: SourceDirectories; continuing: boolean}
  claudeWindow?: LogCursor['claudeWindow']
  pendingUserTurn: boolean
  skippingRecord: boolean
  readonly log: LogSource
  offset: number
  /** Set after the first successful read, even if the first record is unfinished. */
  windowStart?: number
  line: number
  codex?: CodexConversation
  codexLines: Map<number, MonitorMessage>
  positions: WeakMap<MonitorMessage, number>
  initialSize?: number
  middleHeaderEnd?: number | undefined
  restart: boolean
  lastRead?: { size: number; version: string }
  calls: Map<string, string>
  history?: CodexWindowHistory | undefined
  completed?: Pick<MonitorLog, 'stamp' | 'size'> | undefined
  messages: MonitorMessage[]
  agSteps?: AntigravitySteps
  agMessages: Map<string, MonitorMessage>
  limited: boolean
}

/** Create a fresh reader for an observed session. */
export function createConversationCursor(sessionId: string, log: LogSource): ConversationCursor {
  return {
    sessionId, log, sources: new SourceDirectories(),
    ...(log.product === 'claude' && {claudePrefix: {scan: new MiddleScan(0), sources: new SourceDirectories(), continuing: false}}),
    pendingUserTurn: false, skippingRecord: false, offset: 0, line: 0, restart: false, limited: false,
    ...(log.product === 'codex' ? { codex: new CodexConversation() } : {}),
    codexLines: new Map(), positions: new WeakMap(),
    ...(log.product.startsWith('antigravity') && { agSteps: new AntigravitySteps() }),
    agMessages: new Map(), calls: new Map(), history: undefined, messages: [],
  }
}

function dateValue(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const at = new Date(value).getTime()
  return Number.isFinite(at) && at > 0 ? at : null
}

function storeAgMessage(cursor: ConversationCursor, message: MonitorMessage, offset: number, key = message.id): void {
  const cwd = message.callId ? cursor.sources.call(message.callId, offset).cwd : cursor.sources.record
  if (cwd) message = {...message, sourceCwd: cwd}
  const previous = cursor.agMessages.get(key)
  const current = previous && equalFields(previous, message) ? previous : message
  cursor.agMessages.set(key, cursor.sources.bind(current))
  cursor.positions.set(current, offset)
}

function addAntigravityRow(cursor: ConversationCursor, row: Record<string, unknown>, offset: number): void {
  const calls: unknown = row.tool_calls ?? row.toolCalls
  const at = dateValue(row.created_at ?? row.timestamp)
  const origin = cursor.agSteps!.observe(cursor.sources, row, offset)
  const key = origin?.key ?? 'byte:' + offset
  const chat = origin === undefined ? undefined : antigravityChatMessage(row, cursor.log.identity, origin.offset, origin.at,
    text => visibleUserText(text, isInternal, 'antigravity') === undefined)
  if (chat) storeAgMessage(cursor, chat, offset, key + chat.role)
  if (row.source === 'MODEL' && Array.isArray(calls)) calls.forEach((value, index) => {
    if (!value || typeof value !== 'object') return
    const call = value as Record<string, unknown>
    const name = typeof call.name === 'string' ? call.name : typeof call.tool === 'string' ? call.tool : ''
    if (!name) return
    const {id, callId} = antigravityToolIds(key, index, call)
    const preview = formatInput(call.args ?? call.arguments ?? call.input)
    const status = row.status === 'ERROR' ? 'error' : row.status === 'DONE' ? 'done' : row.status === 'RUNNING' ? 'running' : undefined
    storeAgMessage(cursor, { id, role: 'tool', kind: 'call', toolName: name, callId, ...preview, at, status }, offset)
    const output = call.result ?? call.output
    if (output !== undefined && output !== null) {
      const resultId = `${id}:result`
      storeAgMessage(cursor, { id: resultId, role: 'tool', kind: 'result', toolName: name, callId, ...formatInput(output), at, status }, offset)
    }
  })
  while (cursor.agMessages.size > MESSAGE_CAP) {
    deleteOldestKey(cursor.agMessages)
    cursor.limited = true
  }
}

function feed(cursor: ConversationCursor, text: string, data: Uint8Array, start: number): void {
  const codexRows: Parameters<CodexConversation['append']>[0] = []
  const claudeMessages: MonitorMessage[] = []
  let nextOffset = start
  for (const line of text.split('\n')) {
    const offset = nextOffset
    // 行的字节长度直接按原始字节里的换行定位，不再把文字编回字节。
    const newline = data.indexOf(10, offset - start)
    nextOffset = start + (newline < 0 ? data.length : newline) + 1
    if (!line.trim()) continue
    cursor.line++
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { continue }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    if (cursor.codex) {
      codexRows.push({ ...row, sourceLine: cursor.line, offset, end: nextOffset - 1 })
      continue
    }
    if (cursor.log.product === 'claude') {
      observeClaudeSource(cursor.sources, row, offset)
      // 助手块保留原数组下标，未知块也占据原始位置。
      if (claudeUserDispatch(row) !== undefined) cursor.pendingUserTurn = true
      const messageRow = row.type === 'assistant' ? row : typeof row.type === 'string' ? claude.trimRecord(row) : null
      if (messageRow) for (const message of messagesOf(cursor, { ...messageRow, turnOrigin: row.turnOrigin } as Parsed, offset)) {
        const cwd = message.callId ? cursor.sources.call(message.callId, offset).cwd : cursor.sources.record
        const entry = { ...message, ...(cwd && {sourceCwd: cwd}), ...(cursor.pendingUserTurn && message.role !== 'user' && {startsTurn: true as const}) }
        cursor.pendingUserTurn = false
        cursor.positions.set(entry, offset)
        claudeMessages.push(cursor.sources.bind(entry))
      }
      continue
    }
    addAntigravityRow(cursor, row, offset)
  }
  let next: MonitorMessage[]
  if (cursor.codex) {
    const records = cursor.codex.append(codexRows)
    for (const { row, input, cwd, offset, replaces, timeOnly } of records) {
      const previous = replaces === undefined ? undefined : cursor.codexLines.get(replaces)
      if (!timeOnly && replaces !== undefined) cursor.codexLines.delete(replaces)
      const [message] = messagesOf(cursor, row, offset, input.payload?.output)
      if (!message) continue
      const entry = cwd ? {...message, sourceCwd: cwd} : message
      const current = previous && equalFields(previous, entry) ? previous : entry
      cursor.positions.set(current, input.offset)
      cursor.codexLines.set(timeOnly && replaces !== undefined ? replaces : row.sourceLine, current)
      if (cursor.codexLines.size > MESSAGE_CAP) {
        deleteOldestKey(cursor.codexLines)
        cursor.limited = true
      }
    }
    next = [...cursor.codexLines.values()]
  } else if (cursor.log.product === 'claude') {
    next = cursor.messages.concat(claudeMessages)
    if (next.length > MESSAGE_CAP) { cursor.limited = true; next = next.slice(-MESSAGE_CAP) }
  } else {
    next = [...cursor.agMessages.values()]
  }
  const sources = cursor.codex?.sources ?? cursor.sources
  next = next.map(message => {
    const checked = sources.checked(message)
    if (checked !== message) cursor.positions.set(checked, cursor.positions.get(message)!)
    return checked
  })
  if (next.length !== cursor.messages.length || next.some((message, i) => message !== cursor.messages[i])) cursor.messages = next
}

/** Only recognize the exec wrapper envelope, never arbitrary command stdout. */
function execStatus(output: unknown): 'done' | 'error' | undefined {
  if (!Array.isArray(output)) return
  const blocks = output.filter((item): item is { type: string; text: string } => !!item && typeof item === 'object' && item.type === 'input_text' && typeof item.text === 'string')
  if (/^Script failed\b/u.test(blocks[0]?.text ?? '')) return 'error'
  if (!/^Script completed\b/u.test(blocks[0]?.text ?? '')) return
  for (const block of blocks.slice(1)) {
    try {
      const parsed = JSON.parse(block.text) as Record<string, unknown>
      if (typeof parsed.chunk_id === 'string' && typeof parsed.wall_time_seconds === 'number' && Number.isInteger(parsed.exit_code) && typeof parsed.output === 'string') {
        return parsed.exit_code === 0 ? 'done' : 'error'
      }
    } catch { /* Not a structured tool envelope. */ }
  }
}

function formatInput(input: unknown) {
  const raw = typeof input === 'string' ? input : input == null ? '' : JSON.stringify(input, null, 2)
  return { text: safeToolText(raw) }
}

function resultStatus(block: Block): 'error' | 'done' | undefined {
  if (block.is_error) return 'error'
  const match = /^(?:Chunk ID: [^\r\n]+\r?\n)?(?:Wall time: [^\r\n]+\r?\n)?Process exited with code (\d+)(?:\r?\n|$)/u.exec(block.text ?? '')
  if (match) return Number(match[1]) === 0 ? 'done' : 'error'
  return undefined
}

function messagesOf(cursor: ConversationCursor, row: Parsed, offset: number, output?: unknown): MonitorMessage[] {
  const result: MonitorMessage[] = []
  if ((row.type !== 'user' && row.type !== 'assistant') || row.isMeta || row.phase === 'analysis' || row.phase === 'reasoning') return result
  const blocks = row.message?.content
  if (!Array.isArray(blocks)) return result
  for (const [index, block] of blocks.entries()) {
    if (!block) continue
    const id = recordId(cursor.log.identity, offset, row.type, index)
    if (block.type === 'tool_use' && block.name) {
      if (block.id) {
        cursor.calls.set(block.id, block.name)
        if (cursor.calls.size > 1200) deleteOldestKey(cursor.calls)
      }
      result.push({ id, role: 'tool', kind: 'call', toolName: block.name, callId: block.id, ...formatInput(block.input), at: dateValue(row.timestamp) })
    } else if (block.type === 'tool_result' && row.type === 'user') {
      const toolName = block.tool_use_id ? cursor.calls.get(block.tool_use_id) : undefined
      if (block.tool_use_id) cursor.calls.delete(block.tool_use_id)
      const status = resultStatus(block) ?? (toolName === 'exec' ? execStatus(output) : undefined) ?? (cursor.log.product === 'claude' ? 'done' : undefined)
      result.push({ id, role: 'tool', kind: 'result', toolName, callId: block.tool_use_id, ...formatInput(block.text ?? ''), status, at: dateValue(row.timestamp) })
    } else if (block.type === 'text' && typeof block.text === 'string') {
      let text = block.text
      if (row.type === 'user' && cursor.log.product === 'claude') {
        const part = claudeUserBlock(text, row.turnOrigin, row.origin?.kind)
        if (part) result.push({ id, role: 'user', text: part.text, at: dateValue(row.timestamp),
          ...(part.notification && { notificationOffset: offset }) })
        continue
      }
      if (row.type === 'user') {
        text = withoutAttachmentHeader(text)
        if (visibleUserText(text, hiddenCodexPrompt, 'codex') === undefined) continue
      } else if (isInternal(text)) continue
      if (!text.trim()) continue
      result.push({ id, role: row.type, text, at: dateValue(row.timestamp) })
    }
  }
  return result
}

function trimHistory(cursor: ConversationCursor, start: number): void {
  const retained = (message: MonitorMessage) => {
    const offset = cursor.positions.get(message)
    return offset !== undefined && offset >= start
  }
  const messages = cursor.messages.filter(retained)
  if (messages.length !== cursor.messages.length) {
    cursor.messages = messages
    cursor.limited = true
    for (const [line, message] of cursor.codexLines) if (!retained(message)) cursor.codexLines.delete(line)
    for (const [id, message] of cursor.agMessages) if (!retained(message)) cursor.agMessages.delete(id)
  }
  cursor.windowStart = start
}

function observeHistory(occurrences: CodexMessageOccurrences, line: string, offset: number) {
  if (!line.includes('"payload"') && !line.includes('"cwd"')) return
  let row
  try { row = JSON.parse(line) } catch { return }
  if (!row || typeof row !== 'object') return
  occurrences.observe(row, -1 - offset, offset, 'history')
  return codexHeaderMetadata(row)
}

/** 从已核对的边界补到当前可见窗口。追加过快或增量段超限时从该边界逐块追读。 */
async function restoreWindow(bridge: Pick<MonitorBridge, 'read'>, path: string, history: CodexWindowHistory,
  first: NonNullable<Awaited<ReturnType<MonitorBridge['read']>>>, initialSize: number) {
  let header = history.header
  const replies = history.replies.copyForTail()
  const tail = await readLogTail(bridge, path, initialSize)
  if (!tail || tail.size < first.size || ('version' in tail && tail.size === first.size && tail.version !== first.version)) return null
  if ('offset' in tail && tail.aligned && history.start <= tail.offset) {
    const status = await new MiddleScan(history.start).read(bridge, path, tail.offset, tail, (line, at) => {
      const metadata = observeHistory(replies, line, at)
      if (!header && metadata) header = { metadata, end: at + logLineBytes(line) }
    })
    if (status === 'failed') return null
    if (status === 'complete') return { chunk: tail, start: tail.offset, header, replies, latestSize: tail.size }
  }
  return { chunk: first, start: history.start, header: history.header, replies: history.replies.copyForTail(), latestSize: tail.size }
}

/**
 * Read complete lines, retaining the last successful view on read failure. A rolling rebuild requires overlap with consumed records.
 * @param host - 提供本地日志分片。
 * @param cursor - reader for this file identity.
 * @param observed - latest discovery metadata, when polling through the monitor.
 * @returns the visible messages and the outcome of this read.
 */
export async function pollConversation(host: Pick<MonitorBridge, 'read'>, cursor: ConversationCursor, observed?: Pick<MonitorLog, 'stamp' | 'size'>,
  history?: CodexWindowHistory, agSteps?: AntigravitySteps, claudeWindow?: LogCursor['claudeWindow']): Promise<MonitorConversation> {
  const bridge = observed ? listedReader(host, observed.size) : host
  const view = (error = false, limited = cursor.limited): MonitorConversation => {
    if (error) cursor.completed = undefined
    return { sessionId: cursor.sessionId, messages: cursor.messages, limited, ...(error ? { error: true } : {}) }
  }
  const historyChanged = history !== cursor.history || claudeWindow !== cursor.claudeWindow
  if (!historyChanged && observed && observed.stamp === cursor.completed?.stamp && observed.size === cursor.completed?.size) return view()
  try {
    const readFrom = historyChanged && history ? history.start : cursor.offset
    let chunk = await bridge.read(cursor.log.path, readFrom, WINDOW_BYTES)
    if (!chunk) return view(true)
    const previous = cursor.lastRead
    const rewritten = previous && chunk.size <= previous.size && chunk.version !== previous.version
    const fileChanged = chunk.size < cursor.offset || chunk.size < (cursor.initialSize ?? 0) || rewritten
    const truncated = cursor.restart || fileChanged
    const fresh = () => createConversationCursor(cursor.sessionId, cursor.log)
    let target = truncated || historyChanged || cursor.offset === 0 ? fresh() : cursor
    const firstSize = chunk.sizeBeforeGrowth ?? chunk.size
    let initialSize = truncated || (historyChanged && cursor.offset >= (cursor.initialSize ?? 0)) ? firstSize : (cursor.initialSize ??= firstSize)
    let latestSize = chunk.size
    let start = target.offset
    if (target.codex && history && historyChanged && !fileChanged && initialSize > WINDOW_BYTES &&
      (firstSize > history.size || (firstSize === history.size && (chunk.grew || chunk.version === history.version)))) {
      const window = await restoreWindow(bridge, cursor.log.path, history, chunk, initialSize)
      if (!window) return view(true)
      target.codex = new CodexConversation(!window.header, window.replies, window.header?.metadata)
      target.history = history
      target.middleHeaderEnd = window.header?.end
      target.limited = window.start > 0
      start = window.start
      initialSize = start
      chunk = window.chunk
      latestSize = window.latestSize
    } else if (target.offset === 0 || target.offset < initialSize) {
      if (readFrom !== target.offset || truncated) {
        chunk = await bridge.read(cursor.log.path, target.offset, WINDOW_BYTES)
        if (!chunk) return view(true)
        if (truncated) initialSize = chunk.sizeBeforeGrowth ?? chunk.size
      }
      const window = await initialWindow(bridge, cursor.log.path, cursor.log.product, chunk, start, initialSize)
      if (!window) return view(true)
      if (window.head !== undefined) {
        if (!window.head.aligned) return view(true)
        if (target === cursor) target = fresh()
        if (target.agSteps) {
          const steps = agSteps ?? (truncated ? target.agSteps : cursor.agSteps!)
          const status = await steps.indexBefore(bridge, cursor.log.path, window.offset, window.chunk)
          if (status !== 'complete' && status !== 'incomplete') return view(status === 'failed', true)
          target.agSteps = steps
          target.sources.observe(steps.cwdBeforeTail(window.offset))
        }
        if (target.claudePrefix) {
          if (claudeWindow?.start === window.offset && (window.chunk.size > claudeWindow.size || window.chunk.version === claudeWindow.version)) {
            target.sources = claudeWindow.sources.copy()
          } else {
            const prefix = fileChanged ? target.claudePrefix : cursor.claudePrefix!
            const status = await prefix.scan.read(bridge, cursor.log.path, window.offset, window.chunk, (line, offset) => {
              let row
              try { row = JSON.parse(line) } catch { return }
              if (row && typeof row === 'object') observeClaudeSource(prefix.sources, row, offset)
            }, prefix.continuing, () => prefix.sources.gap())
            if (status === 'failed') return view(true)
            target.claudePrefix = prefix
            prefix.continuing = status === 'limited' || status === 'pending'
            target.restart = prefix.continuing
            target.sources = prefix.sources.copy()
            if (prefix.continuing) target.sources.gap()
          }
        }
        if (target.codex) {
          let occurrences = new CodexMessageOccurrences()
          const { header, status, middleEnd } = await findWindowHeader(bridge, cursor.log.path, window.head, window.offset, window.chunk,
            (line, at) => { observeHistory(occurrences, line, at) }, () => { occurrences = occurrences.afterGap() })
          if (status === 'failed') return view(true)
          target.restart = status === 'pending'
          target.middleHeaderEnd = middleEnd
          target.codex = new CodexConversation(!header, status === 'limited' || status === 'pending' ? occurrences.afterGap() : occurrences,
            header ? codexHeaderMetadata(JSON.parse(header.line)) : null)
        }
        target.limited = window.offset > 0
      }
      chunk = window.chunk
      start = window.offset
      latestSize = window.latestSize
    } else if (!chunk.grew && target.windowStart !== undefined && target.offset - target.windowStart > 2 * WINDOW_BYTES
      && chunk.size - WINDOW_BYTES < target.offset) {
      const tail = await readLogTail(bridge, cursor.log.path, chunk.size)
      if (!tail) return view(true)
      latestSize = tail.size
      if ('offset' in tail && tail.size === chunk.size) {
        if (tail.version !== chunk.version) { cursor.restart = true; return view(true) }
        if (tail.offset < target.offset) {
          if (!tail.aligned) return view(true)
          let canTrim = true
          if (target.codex) {
            const first = await bridge.read(cursor.log.path, 0, WINDOW_BYTES)
            if (!first) return view(true)
            latestSize = first.size
            if (first.size < tail.size || (first.size === tail.size && (first.grew || first.version !== tail.version))) {
              cursor.restart = true
              return view(true)
            }
            if (first.size === tail.size) {
              const prefix = await readCodexHead(bridge, cursor.log.path, first)
              if (prefix === null) return view(true)
              const { header, status } = await findWindowHeader(bridge, cursor.log.path, prefix, target.middleHeaderEnd ?? 0, tail)
              if (status === 'failed' || status === 'pending') return view(true)
              canTrim = status === 'complete'
              if (canTrim && (header ? header.id !== target.codex.sessionId : !target.codex.tailOnly)) { cursor.restart = true; return view(true) }
            }
          }
          if (canTrim && latestSize === chunk.size) trimHistory(target, tail.offset)
        }
      }
    }
    target.initialSize = initialSize
    const complete = await readWindowLines(bridge, cursor.log.path, start, chunk, cursor.log.product, target.skippingRecord)
    if (!complete) return view(true)
    target.claudeWindow = claudeWindow
    if (complete.gap) {
      target.sources.gap()
      target.codex?.gap()
    }
    target.skippingRecord = !!complete.skipping
    if (complete.complete) feed(target, complete.complete, complete.data, start + (complete.leadingBytes ?? 0))
    target.windowStart ??= start
    target.offset = start + complete.advance
    target.lastRead = { size: chunk.size, version: chunk.version }
    target.completed = !target.restart && latestSize === chunk.size && complete.readToEnd && observed?.size === chunk.size
      ? { size: chunk.size, stamp: observed.stamp } : undefined
    if (target !== cursor) Object.assign(cursor, target)
    return view()
  } catch {
    return view(true)
  }
}
