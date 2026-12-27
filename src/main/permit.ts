import { randomUUID } from 'node:crypto'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { permitOptions, type GroupMessage, type GroupSay } from '../shared/dispatch.ts'
import { commandOf } from './look-only.ts'

/** agent 是哪个帮手问的，它自己问的没有。 */
type Post = (message: Omit<GroupMessage, 'id' | 'at'> & { id?: string }, agent?: string) => Promise<void>
type Input = Record<string, unknown>
interface Pending {
  request: string
  input: Input
  /** 哪个帮手问的，它自己问的没有。 */
  agent: string | undefined
  showing?: Promise<void>
}

export const visible = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}]|[^\S ]/gu,
  char => '\\u{' + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') + '}')

/** 输入里常见的几项用中文标出来，其余原样写字段名。 */
const labels: Record<string, string> = { command: '命令', file_path: '文件', notebook_path: '文件', content: '写入的内容', old_string: '原来的内容', new_string: '改成',
  new_source: '改成', replace_all: '全部替换', timeout: '最长等多久（毫秒）', run_in_background: '放到后台跑', dangerouslyDisableSandbox: '不受沙箱限制', description: '它的说明' }
/** 多行的值换行照样显示，每行都缩进，看得出是内容，冒充不了别的项。 */
export const field = (name: string, value: unknown) =>
  labeledField(Object.hasOwn(labels, name) ? labels[name]! : visible(JSON.stringify(name)), value)

export const labeledField = (label: string, value: unknown) => {
  const lines = (typeof value === 'string' ? value : JSON.stringify(value)).split('\n').map(visible)
  return label + '：' + (lines.length > 1 ? lines.map(line => '\n    ' + line).join('') : lines[0])
}

export function withDescription(detail: string, description: unknown) {
  if (typeof description !== 'string' || !description.trim()) return detail
  const line = field('description', description)
  if (('\n' + detail + '\n').includes('\n' + line + '\n')) return detail
  return detail ? detail + '\n' + line : line
}

export function question(tool: string, input: Input, description: unknown) {
  const command = tool === 'Bash' || commandOf(input) !== undefined
  const action = command ? '运行一条命令' : tool === 'Write' ? '写入一个文件'
    : ['Edit', 'MultiEdit', 'NotebookEdit'].includes(tool) ? '改一个文件'
    : tool === 'Read' ? '读取一个文件' : '使用一个工具'
  // 常用工具按字段展示原文，连同额外选项一起列出。嵌套的输入保留完整结构。
  const detail = command || ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)
    ? Object.entries(input).map(([name, value]) => field(name, value)).join('\n')
    : visible(JSON.stringify(input))
  return { text: 'Claude Code 想' + action + '，允许这一次吗？', permit: { tool: visible(tool), detail: withDescription(detail, description) } }
}

export const expiredPermit = (expired: string) => ({
  from: 'claude' as const, kind: 'status' as const, expired, text: '刚才那一步没等到允许，已过期，没有做。',
})

const deny = (message = '总指挥没有允许这一步，停下并说明影响。') => ({ behavior: 'deny', message })

/** 每个 Claude 进程单独保管原始输入，群记录里的展示文字永远不能用来执行。 */
export class Permits {
  private readonly pending = new Map<string, Pending>()
  private readonly seen = new Set<string>()
  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly post: Post) {}
  get waiting() { return this.pending.size > 0 }
  has(id: string) { return this.pending.has(id) }
  asker(id: string) { return this.pending.get(id)?.agent }

  reply(request_id: string, response?: object) {
    const body = response ? { subtype: 'success', request_id, response } : { subtype: 'error', request_id, error: '不支持这种请求。' }
    const stream = this.child.stdin
    if (!stream.writable) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      stream.write(JSON.stringify({ type: 'control_response', response: body }) + '\n', error => resolve(!error))
    }).catch(() => false)
  }

  /** 收到就登记，显示排在前面的话之后。只等消息写完，不等总指挥点选。 */
  receive(request: string, data: { tool_name: string; input: Input; description?: unknown }, agent: string | undefined, blocked: boolean, before: Promise<void>) {
    const { tool_name: tool, input, description } = data
    if (typeof request !== 'string' || !request) return before
    if (this.seen.has(request)) return Promise.all([before, this.cancel(request, true)]).then(() => {})
    this.seen.add(request)
    if (blocked || typeof tool !== 'string' || !tool || !input || typeof input !== 'object' || Array.isArray(input)) {
      void this.reply(request, deny())
      return before
    }
    const ask = question(tool, input, description)
    if (ask.permit.detail.length > 20_000 || ask.permit.tool.length + ask.text.length > 20_000) {
      void this.reply(request, deny('这一步太长，看不清全部内容。请拆小再问。'))
      return before
    }
    const id = randomUUID(), item: Pending = { request, input, agent }
    this.pending.set(id, item)
    return before.then(async () => {
      if (!this.pending.has(id)) return
      item.showing = this.post({ id, from: 'claude', kind: 'ask', options: [...permitOptions], ...ask }, agent)
      try { await item.showing } catch {
        if (this.pending.delete(id)) await this.reply(request, deny())
      }
    })
  }

  async answer(id: string, text: string, task?: string): Promise<GroupSay> {
    const item = this.pending.get(id)
    if (!item?.showing) return 'failed'
    this.pending.delete(id)
    const allow = text === permitOptions[0], valid = allow || text === permitOptions[1]
    const sent = await this.reply(item.request, allow ? { behavior: 'allow', updatedInput: item.input } : deny())
    await item.showing
    if (sent && valid) {
      await this.post({ from: 'me', kind: 'say', text, answer: id, ...(task && { task }) })
      return 'ok'
    }
    await this.post(expiredPermit(id))
    return 'failed'
  }

  async cancel(request?: string, respond = false) {
    const expired = []
    for (const [id, item] of this.pending) {
      if (request !== undefined && request !== item.request) continue
      this.pending.delete(id)
      if (respond) void this.reply(item.request, deny())
      if (item.showing) expired.push(item.showing.then(() => this.post(expiredPermit(id))))
    }
    await Promise.all(expired)
  }
}
