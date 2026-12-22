import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify, stripVTControlCharacters } from 'node:util'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { acceptCount, type Acceptance, type Criterion, type Proof } from '../shared/acceptance.ts'
import { withFileLock, writeFileAtomic } from '../shared/atomic-write/index.ts'
import type { CommitteeAgent, Milestone } from '../shared/committee.ts'
import type { DispatchRun } from '../shared/dispatch.ts'
import type { TaskPart } from '../shared/group-tasks.ts'
import { runCheck } from './automations.ts'
import { acceptanceState, secret, trees, validTree } from './changes.ts'
import { body, ReadOnlyProcess, sources, type CheckCost } from './committee-run.ts'
import { classifyCommand, readDispatchTail, readSafeFile } from './dispatch.ts'
import { hasExplainCredential, isExplainSensitive, redactExplainText } from './explain-sensitive.ts'
import { observedCommand, observedOutcome } from './observed-command.ts'
import type { GroupsOptions } from './groups.ts'

// 只在验收证据中排除常见的类型声明、计数变量和本机地址。自定义敏感词仍按原文查。
function evidenceProbe(text: string) {
  return text.replace(/\b(?:localhost|127\.0\.0\.1)\b/giu, '本机')
    .replace(/\b(?:key|tokens?)\s*:\s*(?:number|string|boolean|unknown)(?=\s*(?:\[|[,;})]|$))/gu, '变量')
    .replace(/\btokens\s*[:=]\s*(?=\[|\d+\b|[\w$]+(?:\.[\w$]+)+\s*(?:[;,})\[(]|$)|[\w$]+\(|tokens\b)/gu, '数量 ')
}
function sensitive(text: string, words: readonly string[]) {
  return words.some(word => text.toLowerCase().includes(word.toLowerCase())) || isExplainSensitive(evidenceProbe(text), [])
}
function checkText(text: string, words: readonly string[]) {
  if (words.some(word => text.toLowerCase().includes(word.toLowerCase())) || hasExplainCredential(evidenceProbe(text))) return
  return redactExplainText(text)
}

export type Edit = { text: string; index?: number; source?: number }
export function edits(lines: string[], plan = false, tooLong?: () => void) {
  const result: Edit[] = []
  let count = 0
  for (const line of lines) {
    let text = line.trim()
    const change = !plan && /^改\s*(\d+)\s*[：:]\s*(.+)$/u.exec(text)
    const drop = !plan && /^删\s*(\d+)$/u.exec(text)
    if (drop) { if (count < 5) result.push({ index: Number(drop[1]), text: '' }); continue }
    if (!plan && !change && /^(?:改|删)\s*\d/u.test(text)) continue
    text = (change ? change[2]! : text.replace(/^加\s*[：:]/u, '')).trim()
    const source = /（立项书\s*(\d+)）$/u.exec(text)
    if (source) text = text.slice(0, source.index).trim()
    if (!text) continue
    if ([...text].length > 60) { tooLong?.(); continue }
    if (count >= 5) continue
    result.push({ text, ...(change && { index: Number(change[1]) }), ...(source && { source: Number(source[1]) }) })
    count++
  }
  return result
}

interface RecordOfTask extends Acceptance {
  reminded?: true
  unavailable?: true
  original: Record<string, string>
  seen: Record<string, string>
  costs: CheckCost[]
  origin?: string
  before?: string
  stamp?: string
  round?: string
  write?: Pick<DispatchRun, 'id' | 'dir' | 'startedAt'>
  gate?: { id: string; stamp: string }
  observed?: Observed[]
}
const maxObserved = 8
const fresh = (): RecordOfTask => ({ items: [], doer: [], original: {}, seen: {}, costs: [] })
const base = ({ id, text, from }: Criterion) => ({ id, text, ...(from && { from }) })
const reopen = (item: Criterion): Criterion => ({ ...base(item), state: 'open' })
const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
function validProof(proof: Proof) {
  if (!['me', 'monitor', 'claude', 'codex', 'antigravity'].includes(proof.by) ||
    typeof proof.text !== 'string' || !Number.isFinite(proof.at)) return false
  if (proof.kind === 'seen') return proof.by === 'me'
  return (proof.kind === 'test' || proof.kind === 'file' && typeof proof.name === 'string') && typeof proof.raw === 'string'
}
function validItem(item: Criterion) {
  if (typeof item.id !== 'string' || typeof item.text !== 'string' || (item.from !== undefined && typeof item.from !== 'string')) return false
  if (item.state === 'open' || item.state === 'checking') return true
  if (item.state === 'unsure') return typeof item.why === 'string'
  return (item.state === 'met' || item.state === 'unmet' && typeof item.why === 'string') &&
    Array.isArray(item.proof) && item.proof.length > 0 && item.proof.every(validProof)
}
function valid(task: RecordOfTask) {
  return record(task) && Array.isArray(task.items) && task.items.every(validItem) &&
    (task.origin === undefined || typeof task.origin === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(task.origin)) &&
    Array.isArray(task.doer) && task.doer.every(agent => ['claude', 'codex', 'antigravity'].includes(agent)) &&
    [task.before, task.stamp, task.round].every(value => value === undefined || typeof value === 'string') &&
    (task.checkedAt === undefined || Number.isFinite(task.checkedAt)) && (task.reminded === undefined || task.reminded === true) &&
    (task.unavailable === undefined || task.unavailable === true) &&
    (task.write === undefined || typeof task.write.id === 'string' && typeof task.write.dir === 'string' && Number.isFinite(task.write.startedAt)) &&
    (task.gate === undefined || typeof task.gate.id === 'string' && typeof task.gate.stamp === 'string') &&
    (task.observed === undefined || Array.isArray(task.observed) && task.observed.length <= maxObserved &&
      task.observed.every(t => typeof t.stamp === 'string' && typeof t.commandId === 'string' && typeof t.passed === 'boolean' && (t.partial === undefined || typeof t.partial === 'boolean') &&
        ['测试', '类型检查', '构建', '检查'].includes(t.scope) &&
        validProof(t.proof) && t.proof.kind === 'test' && t.proof.by === 'monitor' && t.proof.raw.length <= 5000)) &&
    [task.original, task.seen].every(map => record(map) && Object.values(map).every(value => typeof value === 'string')) &&
    Array.isArray(task.costs) && task.costs.every(cost => typeof cost.id === 'string' && Number.isFinite(cost.at) &&
      ['claude', 'codex', 'antigravity'].includes(cost.agent) && (typeof cost.run === 'string' || Number.isSafeInteger(cost.tokens)))
}

/** 群记录保留多久，这份也保留多久。坏文件只读，不能用一份空白覆盖。 */
export class AcceptanceBook {
  readonly tasks = new Map<string, RecordOfTask>()
  private saving = Promise.resolve()
  private constructor(private path: string, private words: () => readonly string[]) {}
  /** 老记录也按现在的敏感词处理。 */
  private filter(task: RecordOfTask) {
    const words = this.words()
    if (task.observed) task.observed = task.observed.filter(t => !sensitive(t.proof.raw, words))
    task.items = task.items.map(item => {
      if ((item.state === 'met' || item.state === 'unmet') && item.proof.some(p =>
        p.kind === 'file' && privatePath(p.name.replace(/:\d+-\d+$/u, '')) ||
        'raw' in p && (sensitive(p.raw, words) || sensitive(p.text, words)))) return unsure(item, '证据含有敏感信息，已略过。')
      return item
    })
  }
  static async load(path: string, words: () => readonly string[] = () => []) {
    const book = new AcceptanceBook(path, words)
    try {
      const data = JSON.parse(await readFile(path, 'utf8')) as Record<string, RecordOfTask>
      if (!record(data) || !Object.values(data).every(valid)) throw new Error('标准记录不完整')
      for (const [id, task] of Object.entries(data)) {
        if (task.items.some(item => item.state === 'checking')) {
          task.items = task.items.map(item => item.state === 'checking' ? reopen(item) : item)
          delete task.round
        }
        book.filter(task)
        book.tasks.set(id, task)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') book.path = ''
    }
    return book
  }
  save() {
    if (!this.path) return Promise.resolve()
    return this.saving = this.saving.catch(() => {}).then(() => {
      for (const task of this.tasks.values()) this.filter(task)
      return writeFileAtomic(this.path, JSON.stringify(Object.fromEntries(this.tasks)), { mode: 0o600, dirMode: 0o700 })
    })
  }
  get(id: string) {
    if (!this.tasks.has(id)) this.tasks.set(id, fresh())
    return this.tasks.get(id)!
  }
  view(id: string): Acceptance | undefined {
    const task = this.tasks.get(id)
    if (!task?.items.length) return
    this.filter(task)
    const { items, doer, checkedAt } = task
    return { items, doer, ...(checkedAt !== undefined && { checkedAt }) }
  }
  merge(part: TaskPart) {
    let changed = false
    for (const m of part.messages) {
      const other = this.tasks.get(m.id)
      if (m.id === part.id || !other) continue
      const task = this.get(part.id)
      for (const item of other.items) if (!task.items.some(row => row.text === item.text)) task.items.push(item)
      Object.assign(task.original, other.original)
      Object.assign(task.seen, other.seen)
      task.costs.push(...other.costs)
      task.doer = [...new Set([...task.doer, ...other.doer])]
      if (other.reminded) task.reminded = true
      if (other.unavailable) task.unavailable = true
      if (other.write) task.write = other.write
      for (const test of other.observed ?? []) remember(task, test.commandId, test)
      if (!task.before && other.before) {
        task.before = other.before
        if (other.origin) task.origin = other.origin
      }
      if (!task.stamp && other.stamp) task.stamp = other.stamp
      if (!task.checkedAt && other.checkedAt) task.checkedAt = other.checkedAt
      delete task.round
      this.tasks.delete(m.id)
      changed = true
    }
    return changed
  }
  edit(id: string, changes: Edit[], named: boolean, done: string[] = [], stage?: Milestone) {
    const task = this.get(id), lines: string[] = [], prior = task.items.slice()
    const refused = new Set<string>()
    for (const { index, text, source } of changes) {
      const old = index === undefined ? undefined : prior[index - 1]
      if (index !== undefined && !named) { refused.add('只有你亲口要求才能改或删，原标准保留了。'); continue }
      if (index !== undefined && (!old || !task.items.includes(old))) { refused.add('找不到第 ' + index + ' 条，原标准没动。'); continue }
      if (text && task.items.some(item => item.text === text)) {
        if (old) refused.add('这条标准已经有了，原标准没动。')
        continue
      }
      const from = stage?.title ?? (source ? done[source - 1] : old?.from)
      const item: Criterion = { id: randomUUID(), text, state: 'open', ...(from && { from }) }
      if (old) {
        if (!text && task.items.length === 1) { refused.add('至少要留一条标准，最后一条没删。'); continue }
        const original = task.original[old.id]
        if (original && text) task.original[item.id] = original
        if (text && task.seen[old.id]) task.seen[item.id] = task.seen[old.id]!
        delete task.original[old.id]
        delete task.seen[old.id]
        task.items.splice(task.items.indexOf(old), 1, ...text ? [item] : [])
        lines.push((text ? '「' + old.text + '」改成「' + text + '」' : '删去「' + old.text + '」') +
          (original ? '（立项书原文「' + original + '」）' : ''))
      } else {
        task.items.push(item)
        if (stage || from) task.original[item.id] = stage ? text : from!
        lines.push('加上「' + text + '」')
      }
    }
    if (lines.length) delete task.round
    return (lines.length ? '做到什么算完：' + lines.join('，') + '。' : '') + [...refused].join('') || undefined
  }
  async judge(id: string, criterion: string, verdict: 'met' | 'unmet', stamp: string, at: number, historical = false) {
    const task = this.tasks.get(id), item = task?.items.find(row => row.id === criterion)
    if (!task || !this.path || !item || item.state === 'checking' || item.state === 'open' || !historical && task.stamp !== stamp) return false
    const seen: Proof = { kind: 'seen', by: 'me', at, text: verdict === 'met' ? '你看过后确认做到了。' : '你看过后觉得还不对。' }
    task.items[task.items.indexOf(item)] = verdict === 'met' ? { ...base(item), state: verdict, proof: [seen] }
      : { ...base(item), state: verdict, proof: [seen], why: seen.text }
    task.seen[criterion] = stamp
    if (historical) task.stamp = stamp
    await this.save()
    return true
  }
}

export function verdict(items: Criterion[]) {
  const { total, met, unmet, unsure, pending } = acceptCount(items)
  return '逐条核对完了：' + (total === met ? total + ' 条都做到了' :
    [unmet && unmet + ' 条没做到', unsure && unsure + ' 条没法核对', pending && pending + ' 条还没核对完'].filter(Boolean).join('，'))
}

/** 一行里可能先查再派，或者自己改完再派。只用来记录谁动手，不授予工具权限。 */
export function toolWork(tool: string, input: { command?: unknown }, project = process.cwd(), cwd = project): { agents: CommitteeAgent[]; remind: boolean } {
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) return { agents: ['claude'], remind: true }
  if (tool !== 'Bash') return { agents: [], remind: false }
  if (typeof input.command !== 'string' || !input.command.trim()) return { agents: ['claude'], remind: false }
  const agents = new Set<CommitteeAgent>(), args: string[] = []
  let remind = false
  const output = (target: string) => {
    if (!target || /^(?:~|\$(?!PWD\b))/u.test(target)) return
    const path = resolve(cwd, target.replace(/^\$PWD\b/u, cwd))
    if (path.startsWith(project + '/')) { remind = true; agents.add('claude') }
  }
  const segment = () => {
    if (!args.length) return
    const parts = args.splice(0)
    while (parts.length) {
      const name = basename(parts[0]!)
      if (/^\w+=/u.test(parts[0]!) || ['nohup', 'env', 'command'].includes(name)) { parts.shift(); continue }
      if (name === 'timeout') {
        parts.shift()
        while (parts[0]?.startsWith('-')) {
          if (['-k', '-s', '--kill-after', '--signal'].includes(parts.shift()!)) parts.shift()
        }
        if (/^\d+(?:\.\d+)?[smhd]?$/u.test(parts[0] ?? '')) parts.shift()
        continue
      }
      if (name === 'codex-worker' || name === 'agy-worker') {
        if (parts[1] !== '--read') {
          agents.add(name === 'codex-worker' ? 'codex' : 'antigravity')
          remind = true
        }
      } else if (name === 'cd') {
        if (parts[1]) cwd = resolve(cwd, parts[1])
      } else if (!['codex-review', 'agy-ask', 'agent-quota'].includes(name)) {
        const line = parts.join(' ')
        const inplace = ['sed', 'perl', 'ruby'].includes(name) && parts.some(p => /^-(?:[Enpr]*i|I|-in-place)/u.test(p))
        const find = name === 'find' || name === 'fd'
        const awk = /^(?:g|m)?awk$/u.test(name)
        const writes = find && parts.includes('-delete') || awk && /\bprintf?\b[^;]*>/u.test(line)
        if (inplace || writes) { agents.add('claude'); remind = true; return }
        if (find && parts.some(p => /^(?:-(?:exec|execdir|ok|okdir|x|X)|--exec.*)$/u.test(p)) ||
            awk && /\bsystem\s*\(|\|/u.test(line)) { agents.add('claude'); return }
        if (name === 'sort' && parts.includes('-o')) output(parts[parts.indexOf('-o') + 1] ?? '')
        if (find || awk || ['sort', 'jq', 'echo', 'printf', 'ps', 'date', 'which', 'whoami', 'uname', 'du', 'df', 'cut', 'uniq', 'tr', 'tsc', 'vue-tsc'].includes(name) ||
          name === 'git' && /^git\s+(?:(?:-C|-c)\s+\S+\s+)*(?:add|commit|push)\b/u.test(line) ||
          /^(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:test|type-?check)(?:[:\s]|$)/u.test(line)) return
        const unsafe = parts.some(p => /^(?:--(?:output|ext-diff|textconv|pre|exec|exec-batch|open-files-in-pager)(?:=|$)|branch$)/u.test(p))
        if (unsafe || classifyCommand(line) === 'command') agents.add('claude')
      }
      return
    }
    agents.add('claude')
  }
  // 保留带空格的路径和任务原文，分隔符只在引号外生效。
  const command = input.command
    .replace(/\$\(cat\s+<<\s*'([\w]+)'\s*\n[\s\S]*?\n\1\s*\)/gu, '任务正文')
    .replace(/(?:^|\s)2>&1(?=\s|[;|&)]|$)/gu, ' ')
  const tokens = command.match(/(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\;&|()>])+|[12]?>>?|[;&|()\n]|\S/gu) ?? []
  let redirect = false
  for (const token of tokens) {
    if (/^[;&|()\n]$/u.test(token)) { segment(); redirect = false; continue }
    if (/^[12]?>>?$/u.test(token)) { redirect = true; continue }
    const shell = token.replace(/'[^']*'/gu, '')
    if (/`|\$\(/u.test(shell) || token === "'" || token === '"') agents.add('claude')
    const value = token.replace(/['"]/gu, '')
    if (redirect) { output(value); redirect = false }
    else args.push(value)
  }
  segment()
  return { agents: [...agents], remind }
}

export const writers = (tool: string, input: { command?: unknown }) => toolWork(tool, input).agents
export const writer = (tool: string, input: { command?: unknown }) => writers(tool, input)[0]

/** 只看本次写活所在的工作树。群开在子目录时，文件引用也必须留在这个子目录内。 */
export async function codeState(dir: string, home: string, work?: string, copy?: string, origin?: string) {
  const { main, all } = await trees(dir, home)
  const root = work && !copy ? all.sort((a, b) => b.id.length - a.id.length).find(tree => work === tree.id || work.startsWith(tree.id + '/')) ?? main : main
  if (!await validTree(root) || copy && root.id !== copy) throw new Error('工作目录已经变了')
  const code = await acceptanceState(root, origin)
  const folder = join(root.id, relative(main.id, await realpath(dir)))
  if (await realpath(folder) !== folder) throw new Error('项目路径已经变了')
  return { ...code, root: root.id, folder,
    paths: code.paths.filter(path => !privatePath(path)).map(path => relative(folder, join(root.id, path))) }
}
type Code = Awaited<ReturnType<typeof codeState>>
type Test = { partial?: boolean; commandId: string; proof: Proof & { kind: 'test' }; passed: boolean }
type Observed = Test & { stamp: string; scope: '测试' | '类型检查' | '构建' | '检查' }
const commandId = (command: string) => createHash('sha256').update(command.trim()).digest('hex')

export type CheckStart = { cwd: string; stamp: Promise<string | undefined> }

function remember(task: RecordOfTask, id?: string, test?: Observed) {
  const records = (task.observed ?? []).filter(t => id ? t.commandId !== id : !t.passed)
  if (!test && records.length === (task.observed?.length ?? 0)) return
  if (test) records.push(test)
  task.observed = records.slice(-maxObserved)
  // 同一件事可能接着跑检查但没再改代码，保留用户的判断和文件证据。
  task.items = task.items.map(item => item.state === 'unsure' ||
    'proof' in item && item.proof.some(p => p.kind === 'test') ? reopen(item) : item)
}

export async function observeResult(host: GroupsOptions, book: AcceptanceBook, id: string, dir: string,
  run: NonNullable<ReturnType<typeof observedCommand>>, start: CheckStart | undefined, content: unknown, failed: boolean) {
  const task = book.tasks.get(id)
  if (!task?.items.length) return
  const at = (host.now ?? Date.now)()
  const output = stripVTControlCharacters(typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : '')
  // 完整路径换成项目里的相对写法，同一条检查两种写法算一条；指到项目外面的不算。
  const root = await realpath(dir).catch(() => dir)
  let command = run.command, outside = false
  for (const raw of run.paths) {
    const file = await realpath(raw.replace(/['"]/gu, '')).catch(() => undefined), inside = file && relative(root, file)
    if (inside === undefined || inside === '..' || inside.startsWith('../')) outside = true
    else command = command.replace(raw, () => inside || '.')
  }
  const passed = outside ? undefined : observedOutcome(run, output, failed)
  let observed: Observed | undefined
  let known: string | undefined
  if (start && passed !== undefined) {
    const test = sensitive(command, host.sensitiveWords?.() ?? []) ? undefined : evidence(host, command, passed, output, at)
    if (test && run.partial) {
      test.partial = true
      test.proof.raw = '只跑了一部分\n' + test.proof.raw
    }
    if (!test || test.proof.raw.length > 5000) known = commandId(command)
    else {
      const [stamp, place, code] = await Promise.all([start.stamp,
        realpath(resolve(start.cwd, run.folder ?? '.')).catch(() => undefined),
        codeState(dir, host.home, undefined, undefined, task.origin).catch(() => undefined)])
      if (code && code.folder === place && code.stamp === stamp) observed = { ...test, stamp, scope: run.scope }
    }
  }
  // 最新结果不明时，不再沿用这件事里任何一次通过。
  remember(task, observed?.commandId ?? known, observed)
  await book.save()
}

function evidence(host: GroupsOptions, command: string, passed: boolean, output: string, at: number): Test | undefined {
  const words = host.sensitiveWords?.() ?? []
  const clean = checkText(output, words)
  if (clean === undefined) return
  const raw = redactExplainText(command) + '\n' + clean.slice(-4000)
  return { commandId: commandId(command), passed, proof: { kind: 'test', by: 'monitor', at,
    text: passed ? '这次改动的检查通过了。' : '这次改动的检查没有通过。', raw } }
}

async function gate(host: GroupsOptions, task: RecordOfTask, code: Code): Promise<Test | string | undefined> {
  const write = task.write
  if (!write || !/^(?:codex|agy)-worker\/[\w-]+$/u.test(write.id)) return
  const dir = join(host.home, 'agent-tools/runs', write.id)
  if (await realpath(dir) !== dir || await realpath(write.dir) !== write.dir ||
    !(write.dir === code.root || write.dir.startsWith(code.root + '/'))) return
  const [card, result, log] = await Promise.all([readSafeFile(join(dir, 'gate-card.json'), dir, 1024 * 1024),
    readSafeFile(join(dir, 'gate.json'), dir, 65536), readDispatchTail(dir, 'gate.log')])
  if (!card) return
  const { worktree, command } = JSON.parse(card.text)
  if (worktree !== code.root || typeof command !== 'string' || !command.trim() ||
    /^(?:#.*|true|:|exit\s+0|echo(?:\s+[^;&|]*)?)$/u.test(command.trim())) return
  if (sensitive(command, host.sensitiveWords?.() ?? [])) return
  // 第一次读记录时核实先后，绑定内容后只认摘要。两边毫秒数的换算方式不同，同一时刻会差出不到千分之一毫秒的零头。
  if (result && log && card.mtimeMs <= log.mtimeMs && result.mtimeMs >= log.mtimeMs && log.mtimeMs >= write.startedAt && (task.gate?.id === write.id
      ? task.gate.stamp === code.stamp : code.last - log.mtimeMs < 0.001)) {
    const { exit_code, passed } = JSON.parse(result.text)
    if (Number.isSafeInteger(exit_code) && exit_code >= 0 && exit_code < 124) {
      task.gate = { id: write.id, stamp: code.stamp }
      return evidence(host, command, exit_code === 0 && passed !== false, log.value, result.mtimeMs)
    }
  }
  return command
}

// 只认本监控台登记的临时目录。路径被替换、仍被占用或无法核实时都不动。
async function scratchIdentity(path: string) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error('临时目录已变动')
  return info.dev + ':' + info.ino
}

export async function cleanAcceptanceCopies(store: string) {
  const root = await realpath(tmpdir())
  for (const name of await readdir(store).catch(() => [])) {
    if (!/^agent-monitor-accept-[a-zA-Z0-9]{6}$/u.test(name)) continue
    const receipt = join(store, name), temp = join(root, name)
    await withFileLock(receipt, async () => {
      if (!(await lstat(receipt)).isFile() || await readFile(receipt, 'utf8') !== await scratchIdentity(temp)) return
      await rm(temp, { recursive: true })
      await rm(receipt)
    }, { waitMs: 0 }).catch(() => {})
  }
}

type CheckHost = GroupsOptions & { rolesFile?: string }
async function rerun(host: CheckHost, command: string, copy: string, signal: AbortSignal, notices: Set<string>) {
  const env = { ...host.cli.environment('claude', await host.cli.root('claude')), AGENT_ROLES_FILE: host.rolesFile }
  // 只有这次检查可以写这个临时副本。用户同时在原副本新建的文件绝不清理。
  await mkdir(host.store, { recursive: true, mode: 0o700 })
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'agent-monitor-accept-'))
  const receipt = join(host.store, basename(temp)), scratch = join(temp, 'project')
  return withFileLock(receipt, async () => {
    try {
      await writeFileAtomic(receipt, await scratchIdentity(temp), { mode: 0o600 })
      await promisify(execFile)('/bin/cp', ['-cR', copy, scratch], { signal })
      const check = await runCheck(command, scratch, scratch, env, signal)
      if (check.state === 'passed') return evidence(host, command, true, check.text, Date.now())
    } finally {
      await rm(temp, { recursive: true, force: true }).then(() => rm(receipt, { force: true }))
        .catch(() => notices.add('检查用的临时文件没能清理，已留在项目外。'))
    }
  })
}

type Location = { path: string; start: number; end: number }
function privatePath(path: string) {
  return path.split('/').some(p => !p || p === '..' || p === '.' || secret(p) ||
    /^(?:\.git|\.ssh|\.env(?:\..*)?|.*\.env|\.envrc|\.dev\.vars|\.pypirc|auth\.json|cookies?|service[-_]account.*\.json)$|secret|credential|password|private[-_]?key|api[-_]?key|tokens?\./iu.test(p))
}
export async function fileProof(dir: string, { path, start, end }: Location, by: CommitteeAgent, text: string, words: readonly string[] = []): Promise<Proof | undefined> {
  if (typeof path !== 'string' || isAbsolute(path) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start >= 40 ||
    privatePath(path) || isExplainSensitive(path, words)) return
  const full = join(dir, path)
  if (await realpath(full).catch(() => '') !== full) return
  const data = await readSafeFile(full, dir, 4 * 1024 * 1024)
  if (!data || data.text.includes('\0')) return
  const lines = data.text.split('\n')
  if (!lines.at(-1) || data.size > 4 * 1024 * 1024) lines.pop()
  if (end > lines.length) return
  const raw = lines.slice(start - 1, end).join('\n')
  if (!raw.trim() || raw.length > 24000 || sensitive(raw, words) || sensitive(text, words)) return
  return { kind: 'file', by, at: Date.now(), text, name: path + ':' + start + '-' + end, raw }
}

type Answer = { id: string; state: 'met' | 'unmet' | 'unsure'; text: string; proof?: number | Location }
function parse(raw: string, items: Criterion[]): Answer[] | undefined {
  try {
    const rows = JSON.parse(body(raw))?.items
    if (!Array.isArray(rows) || rows.length !== items.length) return
    const ordered = items.map(item => rows.find(r => r.id === item.id))
    if (ordered.every(r => r && ['met', 'unmet', 'unsure'].includes(r.state) && typeof r.text === 'string')) return ordered
  } catch { /* 格式不对，整批重问一次。 */ }
}

const unsure = (item: Criterion, why: string): Criterion => ({ ...base(item), state: 'unsure', why })
async function verify(host: CheckHost, task: RecordOfTask, code: Code, process: ReadOnlyProcess, signal: AbortSignal, gateTest?: Test) {
  const items = task.items.filter(item => item.state === 'checking')
  const words = host.sensitiveWords?.() ?? []
  const tests = new Map<string, Test>()
  if (gateTest) tests.set(gateTest.commandId, gateTest)
  for (const test of task.observed ?? []) {
    if (test.stamp !== code.stamp || sensitive(test.proof.raw, words)) continue
    if ((tests.get(test.commandId)?.proof.at ?? -Infinity) <= test.proof.at) tests.set(test.commandId, test)
  }
  const records = [...tests.values()]
  const instruction = `只读核对每一条标准。只读当前项目的相关代码，不读密钥、凭据和项目外的文件。只交 JSON，格式如下。
{"items":[{"id":"标准编号","state":"met","text":"一句白话","proof":1}]}
每条交一次。做到了填 met，没做到填 unmet，看不出填 unsure。用简短中文说明依据或差在哪里，不写文件名、命令。proof 只填能证明这一条的检查编号，或 {"path":"项目相对路径","start":起始行号,"end":结束行号}，从 1 开始，最多40行。检查通过不能说明所有标准都做到了。没有证据只能填 unsure。\n` +
    sources({ 标准: items.map(base), 改动: code.paths.filter(path => !isExplainSensitive(path, words)).slice(0, 100),
      检查: records.map((test, i) => ({ 编号: i + 1, 来源: 'stamp' in test ? '监控台看到的运行结果' : '派活检查', 通过: test.passed, 记录: test.proof.raw.slice(-5000) })) })
  const quotas = await host.quotas?.('Gemini').catch(() => [])
  for (const agent of ['codex', 'claude', 'antigravity'] as const) {
    if (task.doer.includes(agent) || host.disabled().includes(agent) || quotas?.some(q => q.agent === agent && q.state === 'out')) continue
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted()
      let raw: string
      try {
        raw = await process.run(host, code.folder, agent, instruction + (attempt ? '\n上次格式不对。请按格式完整重答。' : ''),
          { account: cost => task.costs.push(cost) })
      } catch { break }
      const rows = parse(raw, items)
      if (!rows) {
        if (!attempt) continue
        return items.map(item => unsure(item, '核对的回答没能和标准一一对应。'))
      }
      return Promise.all(rows.map(async (row, i): Promise<Criterion> => {
        const item = items[i]!
        if (!row.text.trim() || row.text.length > 120 || /[\r\n`]|[\p{L}\d_-]+\.[a-z][\w-]*\b|(?:npm|git|node|bash|pnpm)\s/iu.test(row.text) ||
          sensitive(row.text, words)) return unsure(item, '没能说明这条标准的依据。')
        if (row.state === 'unsure') return unsure(item, row.text)
        const test = typeof row.proof === 'number' ? records[row.proof - 1] : undefined
        const proof = test && (test.passed || row.state === 'unmet') ? { ...test.proof, text: row.text, by: 'stamp' in test ? test.proof.by : agent }
          : row.proof && typeof row.proof === 'object' ? await fileProof(code.folder, row.proof, agent, row.text, words) : undefined
        if (!proof) return unsure(item, '没有找到能核实这条标准的证据。')
        return row.state === 'met' ? { ...base(item), state: 'met', proof: [proof] }
          : { ...base(item), state: 'unmet', why: row.text, proof: [proof] }
      }))
    }
  }
  return items.map((item): Criterion => {
    const scope = /^(?:全部|所有|这次的|项目的)?(?:自动)?(验收|测试|类型检查|构建|检查|验收检查|验收命令)(?:全部|都)?(?:通过|成功)[。！]?$/u.exec(item.text)?.[1]
    const relevant = records.filter(t => 'scope' in t ? t.scope === scope || scope === '检查' : scope !== '构建' && scope !== '类型检查')
    const test = relevant.find(record => !record.passed) ?? relevant.find(record => !record.partial)
    if (test && scope) {
      return test.passed ? { ...base(item), state: 'met', proof: [test.proof] }
        : { ...base(item), state: 'unmet', why: test.proof.text, proof: [test.proof] }
    }
    return unsure(item, task.doer.length === 3 ? '三家都动过手，没有其他助手能独立核对。' : '没动过手的助手目前都不可用或额度已用完。')
  })
}

export class TaskCheck {
  private readonly process = new ReadOnlyProcess()
  private readonly controller = new AbortController()
  stop(manual = false) {
    this.controller.abort(manual ? '停下' : undefined)
    return this.process.stop()
  }
  async run(host: CheckHost, book: AcceptanceBook, id: string, round: string, startedAt: number, dir: string, copy?: string) {
    const task = book.get(id), { signal } = this.controller
    const notices = new Set<string>()
    const state = () => codeState(dir, host.home, task.write?.dir, copy, task.origin)
    try {
      let code = await state()
      task.origin ??= code.origin
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted()
        if (!task.stamp && (code.stamp === task.before || (!task.before && code.last < startedAt))) return
        const changed = code.stamp !== task.stamp
        task.items = task.items.map(item => {
          if (task.seen[item.id] === code.stamp && (item.state === 'met' || item.state === 'unmet')) return item
          return changed || item.state === 'open' ? { ...base(item), state: 'checking' } : item
        })
        if (!task.items.some(item => item.state === 'checking')) return
        await book.save()
        const record = await gate(host, task, code).catch(() => undefined)
        let test = typeof record === 'string' ? undefined : record
        if (copy && typeof record === 'string') {
          signal.throwIfAborted()
          test = await rerun(host, record, copy, signal, notices).catch(() => undefined)
          signal.throwIfAborted()
          const afterCheck = await state()
          if (afterCheck.stamp !== code.stamp) {
            notices.add('检查期间副本还有别的改动，已原样保留。')
            code = afterCheck
            continue
          }
        }
        signal.throwIfAborted()
        const result = await verify(host, task, code, this.process, signal, test)
        signal.throwIfAborted()
        const after = await state()
        signal.throwIfAborted()
        if (after.stamp !== code.stamp) { code = after; continue }
        task.items = task.items.map(item => {
          const row = result.find(r => r.id === item.id)
          if (!row || item.state !== 'checking') return item
          if (task.seen[item.id]) {
            const note = '你看过之后又改了。'
            if (row.state === 'met') row.proof[0].text = note + row.proof[0].text
            if (row.state === 'unmet' || row.state === 'unsure') row.why = note + row.why
            delete task.seen[item.id]
          }
          return row
        })
        task.stamp = code.stamp
        task.checkedAt = (host.now ?? Date.now)()
        return verdict(task.items) + (notices.size ? '。' + [...notices].join('') : '')
      }
      return ['核对时内容又变了，等下次收尾再核对。', ...notices].join('')
    } catch (error) {
      if (signal.aborted) throw error
      if (!task.unavailable) {
        task.unavailable = true
        return '没法核对这件事，监控台读不到完整的改动记录。'
      }
    } finally {
      task.items = task.items.map(item => item.state === 'checking' ? reopen(item) : item)
      if (!signal.aborted || signal.reason === '停下') task.round = round
      else delete task.round
      await book.save()
    }
  }
}
