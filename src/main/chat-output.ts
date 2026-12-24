import type { ChatAgent, ChatError, ChatTask } from '../shared/chat.ts'
import { failureText } from '../shared/failure-text.ts'
import { outputLimit } from './chat-cli.ts'

const signedOut = failureText('signed-out'), quota = failureText('quota')

/** 群聊、快捷回复和后台派活共用。说法写在 shared/failure-text.ts，提到额度接口或快到上限都不算用完。 */
export function accountError(value: string) {
  if (signedOut.test(value)) return 'signed-out'
  if (quota.test(value)) return 'quota'
}

export function classify(value: unknown): ChatError | undefined {
  if (typeof value !== 'string') return
  if (/already has an active writer/iu.test(value)) return 'open-elsewhere'
  const account = accountError(value)
  if (account) return account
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
        const error = classify([row.error?.code, row.error?.message].filter(value => typeof value === 'string').join('\n')) ?? this.diagnostic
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
        const details = [row.subtype, row.result, ...Array.isArray(row.errors) ? row.errors : []]
        const error = classify(details.filter(value => typeof value === 'string').join('\n'))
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
