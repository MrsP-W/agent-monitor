import { approval } from './approval.ts'
import { randomUUID } from 'node:crypto'
import { Adapter, failure, timestamp, type Packet } from './protocol.ts'

export class Claude extends Adapter {
  override readonly queues = true
  private busy = false
  private pending = new Map<string, string>()
  private streamed = false
  private answered = false
  private used = 0
  private kinds = new Map<string, 'edit' | 'command' | 'read'>()

  async open(resume?: string) {
    const id = resume || randomUUID()
    const { model, effort } = this.config
    // 所有写入和命令都送回宿主逐次裁决，避免沿用终端里的预授权。
    const settings = { permissions: { ask: ['Read', 'Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'] } }
    await this.start(['-p', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages',
      '--permission-mode', 'default', '--settings', JSON.stringify(settings),
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
      '--disallowedTools', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', resume ? '--resume' : '--session-id', id],
    this.config.context ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(this.config.context) } : undefined)
    this.identify(id)
  }
  get steerable() { return this.busy }
  prompt(text: string, id: string = randomUUID()) {
    this.busy = true
    this.streamed = this.answered = false
    this.steer(text, id)
  }
  steer(content: string, id: string) {
    this.pending.set(id, content)
    this.write({ type: 'user', uuid: id, session_id: this.session, message: { role: 'user', content }, parent_tool_use_id: null })
  }
  compact() { this.prompt('/compact') }
  interrupt() { this.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }) }

  private rejectPending() {
    for (const id of this.pending.keys()) this.emit({ type: 'rejected', id })
    this.pending.clear()
  }

  protected receive(p: Packet) {
    if (p.type === 'user' && p.isReplay && (!p.session_id || p.session_id === this.session)) {
      const id = p.uuid ?? [...this.pending].find(([, text]) => p.message?.content === text)?.[0]
      if (this.pending.delete(id)) this.emit({ type: 'received', id })
      return
    }
    if (p.type === 'system' && p.subtype === 'compact_boundary') this.emit({ type: 'compacted' })
    if (p.type === 'control_cancel_request') this.emit({ type: 'cancel', request: p.request_id })
    if (p.session_id && p.session_id !== this.session) this.identify(p.session_id)
    if (p.type === 'control_request') {
      const { tool_name, input, subtype } = p.request
      const request_id = p.request_id
      if (subtype !== 'can_use_tool') {
        this.write({ type: 'control_response', response: { subtype: 'error', request_id, error: '不支持这项请求' } })
        return
      }
      const edit = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool_name)
      this.emit({ type: 'permit', request: request_id, ...approval(tool_name, input, p.request.description),
        paths: edit && !input.command ? [input.file_path ?? input.notebook_path] : [],
        respond: allow => this.write({ type: 'control_response', response: { subtype: 'success', request_id,
          response: allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: '用户没有允许这一步。' } } }) })
    }
    if (p.parent_tool_use_id) return
    if (p.type === 'stream_event' && p.event.type === 'content_block_start') this.emit({ type: 'break' })
    if (p.type === 'stream_event' && p.event.delta?.type === 'text_delta') {
      this.streamed = this.answered = true
      this.emit({ type: 'text', text: p.event.delta.text, block: p.event.index ?? 0 })
    }
    if (p.type === 'assistant' || p.type === 'user') {
      const usage = p.message?.usage
      if (usage) this.used = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
      for (const block of p.message?.content ?? []) {
        if (block.type === 'text' && p.type === 'assistant' && !this.streamed) {
          this.answered = true
          this.emit({ type: 'break' })
          this.emit({ type: 'text', text: block.text })
        }
        if (block.type === 'tool_use') {
          const kind = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(block.name) ? 'edit' : block.name === 'Bash' ? 'command' : 'read'
          this.kinds.set(block.id, kind)
          this.emit({ type: 'step', id: block.id, kind, state: 'running', text: block.input.command ?? block.input.file_path ?? block.name })
        }
        if (block.type === 'tool_result') {
          const id = block.tool_use_id
          this.emit({ type: 'step', id, kind: this.kinds.get(id) ?? 'command', state: block.is_error ? 'failed' : 'ok', text: '' })
          this.kinds.delete(id)
        }
      }
      if (p.type === 'assistant') this.streamed = false
    }
    if (p.type === 'rate_limit_event' && p.rate_limit_info?.status === 'rejected') {
      this.busy = false
      this.rejectPending()
      this.emit({ type: 'failure', problem: 'quota', message: '额度用完了。', reset: timestamp(p.rate_limit_info.resetsAt) })
    }
    if (p.type === 'result') {
      // 还有没回执的插话，它会接着做。
      this.busy = this.pending.size > 0
      const model = Object.values<Packet>(p.modelUsage ?? {})[0]
      this.usage(this.used || model?.inputTokens, model?.contextWindow)
      if (p.is_error || p.subtype && p.subtype !== 'success') {
        const event = failure(p, timestamp(p.resetsAt))
        if (event.problem === 'quota') this.rejectPending()
        this.emit(event)
      } else {
        if (!this.answered && p.result) this.emit({ type: 'text', text: p.result })
        this.streamed = this.answered = false
        this.emit({ type: 'done' })
      }
    }
  }
}
