import { agyApproval } from './approval.ts'
import { failure, Rpc, timestamp, type Packet } from './protocol.ts'

export class Antigravity extends Rpc {
  private pending = ''
  private tools = new Map<string, Packet>()
  async open(resume?: string) {
    await this.start(['acp'], this.config.context ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(this.config.context) } : undefined)
    await this.call('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const { dir: cwd, model, effort } = this.config
    const params = { cwd, mcpServers: [] }
    const result = resume ? await this.call('session/load', { ...params, sessionId: resume }) : await this.call('session/new', params)
    this.identify(resume || result.sessionId)
    const options: Packet[] = result.configOptions ?? []
    for (const option of options) {
      const permission = option.category === 'mode' || option.id === 'mode' || /permission/i.test(option.id)
      const value = permission ? 'default' : option.id === 'model' ? model : option.id === 'effort' ? effort : ''
      if (!value || value === option.currentValue) continue
      const reply = await this.call('session/set_config_option', { sessionId: this.session, configId: option.id, value })
      if (reply.configOptions?.find((o: Packet) => o.id === option.id)?.currentValue !== value) throw new Error('助手没有采用指定设置')
    }
    if (model && !options.some(o => o.id === 'model') && result.models) {
      await this.call('session/set_model', { sessionId: this.session, modelId: model })
    }
  }
  get steerable() { return false }
  steer(): never { throw new Error('请等上一段完成') }
  interrupt() { this.write({ method: 'session/cancel', params: { sessionId: this.session } }) }
  compact() { this.prompt('/compact') }
  private receipt(type: 'received' | 'rejected') {
    if (this.pending) this.emit({ type, id: this.pending })
    this.pending = ''
  }
  prompt(text: string, id = '') {
    this.pending = id
    this.tools.clear()
    void this.call('session/prompt', { sessionId: this.session, prompt: [{ type: 'text', text }] }).then(result => {
      this.receipt('received')
      if (result.stopReason === 'end_turn') this.emit({ type: 'done' })
      else this.emit(failure(result, timestamp(result.resetsAt)))
    }).catch(error => {
      this.receipt('rejected')
      this.emit(failure(error, timestamp(error?.data?.resetsAt)))
    })
  }

  protected handle(method: string, p: Packet, id?: number | string) {
    // load 会重放历史，不能当成刚收到的回复。
    if (!this.session || p.sessionId !== this.session) return
    if (method === 'session/request_permission' && id !== undefined) {
      const tool = { ...this.tools.get(p.toolCall.toolCallId), ...p.toolCall }
      const input = tool.rawInput ?? {}
      const paths = [...(tool.locations ?? []).map((l: Packet) => l.path),
        ...(tool.content ?? []).filter((c: Packet) => c.type === 'diff').map((c: Packet) => c.path),
        input.TargetFile, input.Path, input.AbsolutePath, input.path, input.filepath, input.file_path].filter(Boolean)
      this.emit({ type: 'permit', request: id, ...agyApproval(tool, paths), respond: allow => {
          const option = p.options.find((o: Packet) => o.kind === (allow ? 'allow_once' : 'reject_once'))
          this.write({ id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } })
        } })
    }
    if (method !== 'session/update') return
    const u = p.update
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      const text = u.content.text
      const warning = text.trimStart().startsWith('⚠') && failure(text)
      if (warning && warning.problem === 'quota') {
        this.receipt('rejected')
        this.emit(warning)
        return
      }
      if (text.trim()) this.receipt('received')
      this.emit({ type: 'text', text, block: u.messageId ?? u.itemId ?? u.content.id ?? '' })
    }
    if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.text?.trim() ||
      u.sessionUpdate === 'plan' && u.entries?.length) this.receipt('received')
    if (u.sessionUpdate === 'usage_update') this.usage(u.used, u.size)
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      this.receipt('received')
      const tool = { ...this.tools.get(u.toolCallId), ...u }
      this.tools.set(tool.toolCallId, tool)
      this.emit({ type: 'step', id: tool.toolCallId, text: tool.title ?? tool.kind,
        kind: tool.kind === 'edit' ? 'edit' : tool.kind === 'execute' ? 'command' : 'read',
        state: tool.status === 'completed' ? 'ok' : tool.status === 'failed' ? 'failed' : 'running' })
    }
  }
}
