import { codexApproval } from './approval.ts'
import { failure, Rpc, timestamp, type Packet } from './protocol.ts'

const developerInstructions = '你在一个群里和别的岗位一起做事。这里没有下属代理可用，规则里要求委派给代理的写入、检查和操作，都由你自己直接完成；需要别人时在结论里用 @名字。'
const approvalPolicy = 'on-request'
const input = (text: string) => [{ type: 'text', text, text_elements: [] }]

export class Codex extends Rpc {
  private turn = ''
  private files = new Map<string, Packet[]>()
  private streamed = new Set<string>()
  private reset: number | undefined
  private compacting = false

  async open(resume?: string) {
    await this.start(['app-server', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
      ...this.config.context ? ['-c', 'model_auto_compact_token_limit=' + this.config.context] : []])
    await this.call('initialize', { clientInfo: { name: 'agent_monitor', version: '1' }, capabilities: { experimentalApi: true } })
    this.write({ method: 'initialized' })
    // 即使群里全放行也让命令行申请权限。手机插话、权限变更时宿主能立即降档。
    const { model, dir } = this.config
    const params = { cwd: dir, model: model || null, developerInstructions, approvalPolicy, sandbox: 'read-only', approvalsReviewer: 'user' }
    const reopen = () => this.call('thread/resume', { ...params, threadId: resume })
    // Codex 会把旧会话收进归档，取回来才接得上。
    const result = !resume ? await this.call('thread/start', params) : await reopen().catch(async error => {
      if (!/^session \S+ is archived/i.test(error?.message ?? '')) throw error
      await this.call('thread/unarchive', { threadId: resume })
      return reopen()
    })
    if (result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess === true || result.approvalPolicy !== approvalPolicy || result.approvalsReviewer !== 'user') {
      throw new Error('Codex 没有采用只读沙箱和用户审批，已停止。')
    }
    if (resume && result.thread.id !== resume) throw new Error('Codex 没有续上原会话。')
    this.identify(result.thread.id)
  }
  get steerable() { return !!this.turn }
  prompt(text: string, id: string) {
    this.streamed.clear()
    this.files.clear()
    void this.call('turn/start', { threadId: this.session, input: input(text), clientUserMessageId: id,
      sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy, approvalsReviewer: 'user',
      effort: this.config.effort || null }, result => {
      if (!result) return this.emit({ type: 'rejected', id })
      this.turn = result.turn.id
      if (!this.turn) throw new Error('没有收到回合编号')
      this.emit({ type: 'received', id })
    }).catch(error => this.emit(failure(error, this.reset)))
  }
  steer(text: string, id: string) {
    const expectedTurnId = this.turn
    void this.call('turn/steer', { threadId: this.session, expectedTurnId, input: input(text), clientUserMessageId: id }, result => {
      if (!result) this.emit({ type: 'rejected', id })
      else if (result.turnId === expectedTurnId) this.emit({ type: 'received', id })
    }).catch(() => {})
  }
  interrupt() {
    if (this.turn) void this.call('turn/interrupt', { threadId: this.session, turnId: this.turn }).catch(() => {})
  }
  compact() {
    this.compacting = true
    void this.call('thread/compact/start', { threadId: this.session }).catch(error => this.emit(failure(error)))
  }
  private request(method: string, p: Packet, id: number | string) {
    if (/^item\/.+\/requestApproval$/.test(method)) {
      const kind = method === 'item/permissions/requestApproval' ? 'permissions' : method === 'item/fileChange/requestApproval' ? 'edit' : 'command'
      const current = () => !!this.turn && p.threadId === this.session && p.turnId === this.turn
      const respond = (allow: boolean) => this.write({ id, result: kind === 'permissions'
        ? { permissions: allow && current() ? p.permissions : {}, scope: 'turn' }
        : { decision: allow && current() ? 'accept' : 'decline' } })
      if (!current()) return respond(false)
      // 目录授权可持续整段会话，额外写权限至少持续一轮，都不能按单次审批处理。
      if (kind === 'edit' && p.grantRoot != null) return this.write({ id, result: { decision: 'decline' } })
      const fs = p.permissions?.fileSystem
      if (kind === 'permissions' && (fs?.write?.length || fs?.entries?.some((e: Packet) => e.access === 'write'))) {
        return this.write({ id, result: { permissions: {}, scope: 'turn' } })
      }
      const changes: Packet[] = kind === 'edit' ? this.files.get(p.itemId) ?? p.changes ?? [] : []
      const paths = changes.flatMap(c => [c.path, ...(c.kind?.move_path ? [c.kind.move_path] : [])])
      this.emit({ type: 'permit', request: id, paths, ...codexApproval(kind, changes, p), respond })
    } else this.write({ id, error: { code: -32601, message: '不支持这项请求' } })
  }
  protected handle(method: string, p: Packet, id?: number | string) {
    // 其他会话发来的请求也在等答复，只有通知可以忽略。
    if (id !== undefined) return this.request(method, p, id)
    if (p.threadId && p.threadId !== this.session) return
    if (method === 'serverRequest/resolved') this.emit({ type: 'cancel', request: p.requestId })
    if (method === 'account/rateLimits/updated') {
      const { primary, secondary } = p.rateLimits
      const times = [primary, secondary].flatMap(w => w?.usedPercent >= 100 ? [timestamp(w.resetsAt) ?? 0] : [])
      this.reset = Math.max(0, ...times) || undefined
    }
    if (method === 'thread/tokenUsage/updated') this.usage(p.tokenUsage.last.totalTokens, p.tokenUsage.modelContextWindow)
    if (p.turnId && p.turnId !== this.turn) return
    if (method === 'item/agentMessage/delta') {
      this.streamed.add(p.itemId)
      this.emit({ type: 'text', text: p.delta, block: p.itemId })
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = p.item
      if (method === 'item/completed' && item.type === 'contextCompaction') this.emit({ type: 'compacted' })
      if (item.type === 'agentMessage' && item.text && method === 'item/completed' && !this.streamed.has(item.id)) {
        this.emit({ type: 'text', text: item.text, block: item.id })
      }
      if (item.type === 'fileChange') this.files.set(item.id, item.changes)
      if (item.type === 'fileChange' || item.type === 'commandExecution') {
        this.emit({ type: 'step', kind: item.type === 'fileChange' ? 'edit' : 'command', id: item.id,
          state: method === 'item/started' ? 'running' : item.status === 'completed' ? 'ok'
            : ['failed', 'declined'].includes(item.status) ? 'failed' : 'unknown',
          text: item.command ?? item.changes.map((change: Packet) => change.path).join('、') })
      }
    }
    if (method === 'turn/completed') {
      if (!this.compacting && (!this.turn || this.turn !== p.turn.id)) return
      this.compacting = false
      this.turn = ''
      const { error, status } = p.turn
      if (error || status !== 'completed') {
        this.emit(failure(error ?? status, timestamp(error?.resetsAt) ?? this.reset))
      } else this.emit({ type: 'done' })
    }
  }
}
