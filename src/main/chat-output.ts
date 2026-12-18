import type { ChatAgent, ChatError, ChatTask } from '../shared/chat.ts'
import { outputLimit } from './chat-cli.ts'

export function classify(value: unknown): ChatError | undefined {
  if (typeof value !== 'string') return
  if (/already has an active writer/iu.test(value)) return 'open-elsewhere'
  if (/quota|usage.limit|rate.limit|out of credits|hit your (?:\d+[- ]hour |weekly |daily |monthly |session |usage )?limit|insufficient.credit|limit.reached|too many requests|\b429\b/iu.test(value)) return 'quota'
  if (/unauthenticated|unauthorized|not (?:logged|signed) in|authentication|login required|please (?:log in|run \/login)|\b401\b/iu.test(value)) return 'signed-out'
  if (/permission|not permitted|access.denied|approval.required|\b403\b/iu.test(value)) return 'permission'
}

/** Drain arbitrary chunks, dropping an oversized protocol line until its newline. */
export class ChatOutput {
  private chunks: Buffer[] = []
  private size = 0
  private skip = false
  private stderr = Buffer.alloc(0)
  private diagnostic: ChatError | undefined
  private result: { ok: boolean; error?: ChatError } | undefined

  constructor(private agent: ChatAgent, private input: string, private acknowledge: () => void) {}

  stdout(data: Buffer) {
    let from = 0
    while (from < data.length) {
      const newline = data.indexOf(10, from)
      const part = data.subarray(from, newline < 0 ? data.length : newline)
      if (!this.skip && this.size + part.length <= outputLimit) {
        this.chunks.push(part)
        this.size += part.length
      } else {
        this.skip = true
        this.chunks = []
        this.size = 0
      }
      if (newline < 0) return
      this.line()
      from = newline + 1
    }
  }

  errors(data: Buffer) {
    const tail = data.subarray(-outputLimit)
    const keep = Math.min(this.stderr.length, outputLimit - tail.length)
    this.stderr = Buffer.concat([this.stderr.subarray(this.stderr.length - keep), tail])
  }

  private line() {
    const line = !this.skip && this.size ? Buffer.concat(this.chunks, this.size).toString('utf8') : ''
    this.skip = false
    this.chunks = []
    this.size = 0
    if (!line) return
    let row
    try { row = JSON.parse(line) } catch { return }
    if (!row || typeof row !== 'object' || this.result) return
    if (this.agent === 'codex') {
      if (row.type === 'turn.started') this.acknowledge()
      if (row.type === 'error') this.diagnostic = classify(row.message) ?? this.diagnostic
      if (row.type === 'turn.completed') this.result = { ok: true }
      if (row.type === 'turn.failed') {
        const error = classify(row.error?.code) ?? classify(row.error?.message) ?? this.diagnostic
        this.result = { ok: false, ...(error && { error }) }
      }
    } else {
      const content = row.message?.content
      if (!row.parent_tool_use_id && !row.error && row.message?.role === row.type) {
        if (row.type === 'assistant' && !row.isApiErrorMessage && row.message.model !== '<synthetic>' &&
          (typeof content === 'string' || Array.isArray(content)) && content.length > 0) this.acknowledge()
        if (row.type === 'user' && (content === this.input || (Array.isArray(content) &&
          content.length === 1 && content[0]?.type === 'text' && content[0].text === this.input))) this.acknowledge()
      }
      if (row.type !== 'result') return
      if (Array.isArray(row.permission_denials) && row.permission_denials.length) {
        this.result = { ok: false, error: 'permission' }
      } else if (row.is_error === false && row.subtype === 'success') {
        this.result = { ok: true }
      } else {
        const error = classify(row.subtype) ?? classify(row.result) ??
          (Array.isArray(row.errors) ? row.errors.map(classify).find(Boolean) : undefined)
        this.result = { ok: false, ...(error && { error }) }
      }
    }
  }

  end() { this.line() }

  finish(delivered: boolean, wroteInput: boolean, stopped?: 'timeout' | 'cancelled'): Pick<ChatTask, 'phase' | 'error'> {
    const error = this.result?.error ?? this.diagnostic ?? classify(this.stderr.toString('utf8'))
    this.stderr = Buffer.alloc(0)
    if (wroteInput && !delivered) {
      if (error === 'open-elsewhere') return { phase: 'failed', error }
      if (this.result?.error === 'signed-out') return { phase: 'failed', error: 'signed-out' }
      return { phase: 'unknown', ...(stopped === 'timeout' && { error: stopped }) }
    }
    if (this.result?.ok && delivered) return { phase: 'done' }
    if (this.result) return { phase: 'failed', ...(error && { error }) }
    if (stopped === 'cancelled') return { phase: 'cancelled' }
    if (delivered) return { phase: 'unknown', ...(stopped === 'timeout' && { error: stopped }) }
    return { phase: 'failed', error: stopped ?? error ?? 'launch' }
  }
}
