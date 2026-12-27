import * as codex from '../vendor/agent-timeline/codex.mjs'
import { hiddenCodexPrompt } from './prompt-tags.ts'
import { visibleUserText } from './fold.ts'
import { SourceDirectories, executionDirectory, firstCwd } from './source-cwd.ts'
import { MONITOR_MESSAGE_CAP, type MonitorSurface } from './model.ts'

export function codexSurface(payload: Record<string, unknown>): MonitorSurface {
  const source = payload.source
  if (source === 'subagent' || (source !== null && typeof source === 'object') ||
    payload.parent_thread_id || payload.subagent_history_start_ordinal != null) return 'subagent'
  if (source === 'exec' || payload.originator === 'codex_exec') return 'exec'
  return 'desktop'
}

export function acceptsCodexHeader(previous: {id: string; surface: MonitorSurface} | undefined, id: string, surface: MonitorSurface) {
  return !previous || (!!id && previous.id === id && previous.surface !== 'subagent' && surface !== 'subagent')
}

type Payload = {
  cwd?: unknown
  type?: string
  role?: string
  phase?: string
  id?: string
  name?: string
  tool_call_id?: string
  call_id?: string
  item_id?: string
  message_id?: string
  session_id?: string
  turn_id?: string
  internal_chat_message_metadata_passthrough?: { turn_id?: string }
  item?: { type?: string; id?: string; content?: unknown; phase?: string }
  content?: unknown
  message?: unknown
  output?: unknown
}
type Envelope = Payload & {payload?: Payload}

const executionEvents = new Set(['exec_command_begin', 'exec_command_end', 'exec_command_output_delta', 'command_execution', 'CommandExecution'])
function callKind(body: Payload) {
  if (executionEvents.has(body.type ?? '')) return 'execution'
  if ((body.type === 'function_call' || body.type === 'tool_call') && body.name === 'exec_command' ||
    body.type === 'custom_tool_call' && body.name === 'exec') return 'command'
  return 'other'
}

type Input = Envelope & { sourceLine: number; offset: number; end: number }
type Adapted = { sourceLine: number; type: string; message?: { content?: { type?: string; text?: string }[] } }
type Occurrence = {
  cwd: string
  turn: string | number
  role: string
  text: string
  /** Normalized body only for messages carrying their own turn ID. */
  turnText: string | undefined
  id: string | undefined
  line: number
  origin: number
  timestamp: string | null
  layers: number
  priority: number
  hidden?: true
}

/** 兼容记录在 session_id 的线程编号，前缀、中段和增量读取共用此处的会话头。 */
export function codexHeaderMetadata(row: Envelope | null | undefined) {
  if (row?.type !== 'session_meta' || !row.payload) return null
  const payload = row.payload
  const id = typeof payload.id === 'string' && payload.id ? payload.id : payload.session_id
  return codex.codexMetadata([{ type: 'session_meta', payload: { ...payload, id } }])
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(messageText).filter(Boolean).join('\n')
  return value && typeof value === 'object' && 'text' in value && typeof value.text === 'string' ? value.text : ''
}

/** Exec can give the response and completed item different IDs for the same turn message. */
export class CodexMessageOccurrences {
  displayCwd: string | undefined
  constructor(readonly sources = new SourceDirectories(), private header?: {id: string; surface: MonitorSurface}) {}

  afterGap() {
    this.sources.gap()
    return new CodexMessageOccurrences(this.sources, this.header)
  }
  private turn: string | number = 0
  private anonymousTurn = 0
  private answered = false
  private entries: Occurrence[] = []
  private displayEntries: Occurrence[] = []
  private packed: Uint8Array<ArrayBuffer> | undefined

  /** 仅在概要停止追加后压缩去重记录，保留原文、跨层匹配和回合信息。 */
  async compact() {
    if (this.entries.length < 8) return
    const data = new Response(JSON.stringify(this.entries)).body!.pipeThrough(new CompressionStream('deflate-raw'))
    this.packed = new Uint8Array(await new Response(data).arrayBuffer())
    this.entries = []
  }

  private async unpack(): Promise<Occurrence[]> {
    const data = new Response(this.packed).body!.pipeThrough(new DecompressionStream('deflate-raw'))
    return new Response(data).json()
  }

  async restore() {
    if (!this.packed) return
    this.entries = await this.unpack()
    this.packed = undefined
  }

  /** 独立重放可见尾部，后续追加不能修改核对完成时的边界状态。 */
  async copyForTail() {
    const copy = new CodexMessageOccurrences(this.sources.copy(), this.header)
    copy.turn = this.turn
    copy.anonymousTurn = this.anonymousTurn
    copy.answered = this.answered
    // 只展开新副本，关闭对话后原来的历史边界仍保持压缩。
    const entries = this.packed ? await this.unpack() : this.entries
    copy.entries = entries.map(entry => ({ ...entry, line: -1, hidden: true }))
    return copy
  }

  /**
   * @param row - one rollout record in source order, including turn markers.
   * @param line - its stable source position.
   * @returns the original line and any superseded representation, or undefined for a non-message record.
   */
  observe(row: Envelope, line: number, offset: number, messages: 'all' | 'history' | 'conversation' = 'all') {
    const p = row.payload
    this.displayCwd = undefined
    if (row.type === 'session_meta') {
      const id = p?.id || p?.session_id || ''
      const surface = codexSurface(p ?? {})
      if (!acceptsCodexHeader(this.header, id, surface)) return
      this.header = {id, surface}
    }
    const body = p ?? row
    const kind = callKind(body)
    const cwd = kind === 'execution' ? executionDirectory(row.cwd, p?.cwd) : 'cwd' in row ? row.cwd : p?.cwd
    const sessionDirectory = row.type === 'session_meta' || row.type === 'turn_context'
    this.sources.observe(cwd, sessionDirectory)
    if (sessionDirectory && cwd !== undefined) this.displayCwd = typeof cwd === 'string' ? cwd : ''
    const callId = body.call_id || body.tool_call_id
    if (callId) this.sources.record = this.sources.codexCall(callId, offset, kind).cwd
    if (!p) return
    const priority = row.type === 'response_item' ? 0 : p.type === 'item_completed' ? 1 : 2
    const item = p.item
    let role: string | undefined
    if (row.type === 'response_item' && p.type === 'message') role = p.role
    else if (row.type === 'event_msg' && p.type === 'item_completed') {
      if (item?.type === 'UserMessage') role = 'user'
      if (item?.type === 'AgentMessage') role = 'assistant'
    } else if (row.type === 'event_msg') {
      if (p.type === 'user_message') role = 'user'
      if (p.type === 'agent_message') role = 'assistant'
    }
    const text = role ? messageText(item?.content ?? p.content ?? p.message) : ''
    const hiddenUser = role === 'user' && hiddenCodexPrompt(text)
    // 仅在对话区给带提示前缀的正文去重，使用独立记录，不推进回合。
    if (hiddenUser && (messages !== 'conversation' || visibleUserText(text, hiddenCodexPrompt, 'codex') === undefined)) return
    const entries = hiddenUser ? this.displayEntries : this.entries
    const turn = p.turn_id ?? p.internal_chat_message_metadata_passthrough?.turn_id
    if (!hiddenUser && ((turn && turn !== this.turn) || (!turn && typeof this.turn === 'number' && p.type === 'task_started'))) {
      this.answered = false
      this.turn = turn ?? ++this.anonymousTurn
    }
    if (role !== 'user' && role !== 'assistant') return
    const phase = item?.phase ?? p.phase
    if (phase === 'analysis' || phase === 'reasoning') return
    if (!text.trim()) return
    const id = item?.id ?? p.item_id ?? p.message_id ?? p.id
    if (id) this.sources.record = this.sources.origin(role + ':' + id, offset).cwd
    const turnText = turn ? text.trim().replace(/\s+/gu, ' ') : undefined
    const identified = id && entries.find(entry => entry.role === role && entry.id === id &&
      (!turn || entry.turnText === undefined || entry.turn === turn))
    if (role === 'user' && !hiddenUser && this.answered && typeof this.turn === 'number' && !turn && !identified) {
      this.turn = ++this.anonymousTurn
      this.answered = false
    }
    if (role === 'assistant') this.answered = true
    const messageTurn = hiddenUser && turn ? turn : this.turn
    const bit = 1 << priority
    const sameTurnText = (entry: Occurrence) => turnText !== undefined && entry.turn === turn && entry.turnText === turnText
    const match = identified || entries.find(entry => {
      if (entry.turn !== messageTurn || entry.role !== role) return false
      const otherLayer = !(entry.layers & bit)
      if (sameTurnText(entry)) return role === 'user' || otherLayer
      return otherLayer && (!id || !entry.id) && entry.text === text
    })
    const time = codex.eventTime(row).timestamp
    const timestamp = time && Date.parse(time) > 0 ? time : null
    if (match) {
      if (match.turn === 0) match.turn = messageTurn
      match.id ??= id
      match.layers |= bit
      const replaces = match.line
      const accepted = priority < match.priority && !sameTurnText(match)
      const priorCwd = match.cwd
      match.cwd = firstCwd(priorCwd, this.sources.explicit)
      const updated = priorCwd !== match.cwd
      if (accepted) { match.priority = priority; match.line = line; match.text = text; match.turnText = turnText }
      const filled = match.timestamp === null && timestamp !== null
      match.timestamp ??= timestamp
      const hidden = match.hidden
      if (hidden && messages !== 'history') {
        delete match.hidden
        match.line = line
        return { cwd: match.cwd, role, text: match.text, turn: match.turn, accepted: true, origin: match.origin, timestamp: match.timestamp, hidden }
      }
      return { cwd: match.cwd, role, text: match.text, turn: match.turn, accepted: accepted || filled || updated, origin: match.origin, timestamp: match.timestamp, replaces, timeOnly: (filled || updated) && !accepted }
    }
    entries.push({ cwd: this.sources.record, timestamp, turn: messageTurn, role, text, turnText, id, line, origin: offset, priority, layers: bit,
      ...(messages === 'history' && { hidden: true as const }) })
    if (entries.length > MONITOR_MESSAGE_CAP) entries.shift()
    return { cwd: this.sources.record, role, text, turn: messageTurn, accepted: true, origin: offset, timestamp }
  }
}

/** Adapt each representation separately so the adapter's whole-file text matching cannot merge turns. */
export class CodexConversation {
  private pending: Input[] = []
  constructor(readonly tailOnly = false, private occurrences = new CodexMessageOccurrences(),
    private metadata: ReturnType<typeof codex.codexMetadata> = null) {}

  get sources() { return this.occurrences.sources }
  gap() {
    this.pending = []
    this.occurrences = this.occurrences.afterGap()
  }

  /** Rollout identity from the accepted header. */
  get sessionId(): string | undefined { return this.metadata?.id }

  /**
   * @param input - appended records with their positions in the file.
   * @returns accepted records in file order, with the first occurrence's stable ID.
   */
  append(input: Input[]) {
    if (!this.metadata) {
      input = this.pending.concat(input)
      this.metadata = codexHeaderMetadata(input.find(row => row.type === 'session_meta'))
      if (!this.metadata && !this.tailOnly) {
        if (input.some(item => ['thread.started', 'item.completed', 'response_item', 'session_meta'].includes(item.type ?? ''))) throw new Error('Missing Codex rollout metadata')
        this.pending = input.filter(row => row.type === 'event_msg' || row.type === 'turn_context').slice(-MONITOR_MESSAGE_CAP)
        return []
      }
      this.pending = []
    }
    const sources = new Map<number, { input: Input; cwd: string; match: ReturnType<CodexMessageOccurrences['observe']> }>()
    // 无会话头时也能解析已对齐的尾部记录。
    const metadata = this.metadata ?? { id: '', cwd: '', parentAgentId: null, description: '', agentPath: '', agentType: 'Codex', inherited: false }
    const layers: [Input[], Input[], Input[]] = [[], [], []]
    for (const row of input) {
      const match = this.occurrences.observe(row, row.sourceLine, row.offset, 'conversation')
      if (match && !match.accepted) continue
      if (row.type !== 'response_item' && row.type !== 'event_msg') continue
      if (row.payload?.type === 'message' && row.payload.role !== 'user' && row.payload.role !== 'assistant') continue
      sources.set(row.sourceLine, { input: row, cwd: match?.cwd ?? this.occurrences.sources.record, match })
      layers[row.type === 'response_item' ? 0 : row.payload?.type === 'item_completed' ? 1 : 2].push(row)
    }
    const records = layers.flatMap((items) => {
      if (!items.length) return []
      const adapted: unknown = codex.parseCodex(items, metadata)
      return (adapted as Adapted[]).filter(row => row.type === 'user' || row.type === 'assistant').map((row) => {
        const source = sources.get(row.sourceLine)
        if (!source) throw new Error(`Unknown Codex source line ${row.sourceLine}`)
        const { input, match } = source
        const canonical = (match?.hidden || match?.timeOnly) && { message: { content: [{ type: 'text', text: match.text }] } }
        // 适配器会按前缀标记系统消息；这里已按完整提问核过用户身份。
        return { cwd: source.cwd, row: { ...row, ...canonical, ...(match?.role === 'user' && { isMeta: false }), ...(match && { timestamp: match.timestamp }) }, offset: match?.origin ?? input.offset, input, replaces: match?.replaces, timeOnly: match?.timeOnly }
      })
    })
    return records.sort((left, right) => left.row.sourceLine - right.row.sourceLine)
  }
}
