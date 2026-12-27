import type { RoomPermit } from '../../shared/rooms.ts'
import { field, labeledField, question, visible, withDescription } from '../permit.ts'
import type { Packet } from './protocol.ts'

// Git 可能刷新索引、调用仓库配置的外部程序或补取远端对象，不能仅凭子命令认定只读。
const flags = new Map([
  ['ls', /^-[alAFdhirtuS1]+$/u], ['cat', /^-[benstuv]+$/u], ['pwd', /^-[LP]$/u],
  ['head', /^-(?:[nc]?\d+|[nc])$/u], ['tail', /^-(?:[nc]?\d+|[nc])$/u], ['wc', /^-[clmw]+$/u],
])
function commandPaths(command: unknown) {
  if (typeof command !== 'string' || /[^\p{L}\p{M}\p{N}_.@%+,/'" \t-]/u.test(command)) return
  // 只接受完整的一对引号，避免把带空格的一个路径拆成两个来检查。
  const [name, ...args] = command.trim().match(/"[^"]*"|'[^']*'|[^ \t]+/gu) ?? []
  const options = flags.get(name ?? '')
  if (!options || [name, ...args].join(' ') !== command.trim().replace(/[ \t]+/gu, ' ')) return
  const paths: string[] = []
  let filesOnly = false
  for (const arg of args) {
    const value = /^("[^"]*"|'[^']*')$/u.test(arg) ? arg.slice(1, -1) : arg
    if (!value || /['"]/u.test(value) || value.split('/').includes('..')) return
    if (!filesOnly && value === '--') filesOnly = true
    else if (!filesOnly && value.startsWith('-')) {
      if (!options.test(value)) return
    } else {
      filesOnly = true
      paths.push(value)
    }
  }
  return paths
}
export const readOnlyCommand = (command: unknown) => commandPaths(command)?.every(path => !path.startsWith('/')) ?? false

function reading(input: Packet, paths: string[] | undefined) {
  const dirs = [input.cwd, input.Cwd, input.WorkingDirectory, input.workingDirectory, input.working_directory].filter(d => d != null)
  if (!paths || input.dangerouslyDisableSandbox || input.permissions || input.additionalPermissions || input.networkApprovalContext ||
    input.networkAccess || dirs.length > 1) return { readOnly: false }
  return { readOnly: true, reads: paths, cwd: dirs[0] }
}

function summary(tool: string, lines: string[], input: Packet = {}, description?: unknown) {
  const { text } = question(tool, {}, undefined)
  const note = typeof description === 'string' && description !== input.command
    ? description.split('\n').map(line => visible(line.trim())).filter(Boolean).join('\n') : ''
  const extra = input.permissions || input.networkApprovalContext || input.additionalPermissions || input.dangerouslyDisableSandbox || input.networkAccess
  const permit: RoomPermit = tool === 'Bash' ? { kind: 'command', scope: 'once', ...note && { note }, ...extra && { extra: true } }
    : { kind: tool === 'Read' ? 'read' : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool) ? 'edit' : 'tool', scope: 'once' }
  return { permit, text: text.slice('Claude Code '.length), detail: lines.join('\n') || labeledField('工具', tool) }
}

const fields = (input: Packet, command?: unknown) => Object.entries(input)
  .filter(([name, value]) => value != null && !(name === 'description' && value === command))
  .map(([name, value]) => field(name, value))

export function approval(tool: string, input: Packet, description?: unknown) {
  const ask = summary(typeof input.command === 'string' ? 'Bash' : tool, fields(input, input.command), input, input.description ?? description)
  return { ...ask, detail: withDescription(ask.detail, description === input.command ? undefined : description),
    ...reading(input, tool === 'Bash' ? commandPaths(input.command)
      : tool === 'Read' && !input.command ? [input.file_path] : undefined) }
}

export function codexApproval(kind: 'command' | 'edit' | 'permissions', changes: Packet[], p: Packet) {
  const lines: string[] = []
  const add = (label: string, value: unknown) => { if (value != null) lines.push(labeledField(label, value)) }
  if (kind !== 'edit') {
    add('命令', p.command)
    add('工作目录', p.cwd)
    add('原因', p.reason)
    add('申请权限', p.permissions)
    add('网络访问', p.networkApprovalContext)
    add('额外权限', p.additionalPermissions)
    if (kind === 'permissions') {
      const requested = []
      if (p.permissions?.network?.enabled || p.permissions?.network === true) requested.push('联网')
      const files = p.permissions?.fileSystem
      if (files?.read?.length || files?.entries?.some((entry: Packet) => entry.access === 'read')) requested.push('读取文件')
      const action = requested.join('、') || '使用下面列出的权限'
      return { permit: { kind, scope: 'turn' } as const, text: '这一轮想' + action + '。允许后，这一轮后面的步骤也能用这些权限。', detail: lines.join('\n') }
    }
    return { ...summary('Bash', lines, p, p.reason), ...reading(p, commandPaths(p.command)) }
  }
  for (const c of changes) {
    add('文件', c.path)
    add('移动到', c.kind.move_path)
    if (c.kind.type === 'delete') add('操作', '删除')
    add(c.kind.type === 'add' ? '写入的内容' : '改动（- 原来的内容，+ 改成）', c.diff)
  }
  add('原因', p.reason)
  return summary(changes.length && changes.every(c => c.kind.type === 'add') ? 'Write' : 'Edit', lines)
}

const aliases: Record<string, string> = {
  CommandLine: 'command', command_line: 'command', commandLine: 'command',
  Path: 'file_path', AbsolutePath: 'file_path', TargetFile: 'file_path', filepath: 'file_path', path: 'file_path',
  CodeContent: 'content', Content: 'content', TargetContent: 'old_string', ReplacementContent: 'new_string',
}
const ignored = new Set(['NotificationTimeoutSeconds', 'WaitMsBeforeAsync', 'toolSummary', 'toolAction'])
export function agyApproval(tool: Packet, paths: string[]) {
  const inputs = Object.entries(tool.rawInput ?? {}).filter(([key]) => !ignored.has(key))
    .map(([key, value]) => ({ [Object.hasOwn(aliases, key) ? aliases[key]! : key]: value }))
  const diffs: Packet[] = (tool.content ?? []).filter((c: Packet) => c.type === 'diff')
    .map((c: Packet) => ({ file_path: c.path, old_string: c.oldText, new_string: c.newText }))
  const commands = inputs.filter(f => 'command' in f)
  const command = commands.length === 1 ? commands[0]!.command : undefined
  const execute = tool.kind === 'execute'
  const edit = !commands.length && tool.kind === 'edit'
  const write = inputs.some(f => 'content' in f) || diffs.some(d => d.old_string === null)
  if (!inputs.some(f => 'file_path' in f) && !diffs.length) inputs.unshift(...paths.map(file_path => ({ file_path })))
  const lines = inputs.flatMap(input => fields(input, command))
  if (tool.title && tool.title !== command) lines.push(labeledField('说明', tool.title))
  lines.push(...diffs.flatMap(diff => fields(diff)))
  return { paths: edit ? paths : [], ...reading(tool.rawInput ?? {}, diffs.length ? undefined
      : execute ? commandPaths(command) : tool.kind === 'read' && !commands.length && paths.length ? paths : undefined),
    ...summary(execute || commands.length ? 'Bash' : edit ? write ? 'Write' : 'Edit' : tool.kind === 'read' ? 'Read' : '工具',
      lines, { ...tool.rawInput, command }, tool.rawInput?.description ?? tool.title) }
}
