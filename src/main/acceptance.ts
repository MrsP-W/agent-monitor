import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify, stripVTControlCharacters } from 'node:util'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { acceptCount, type Acceptance, type Criterion, type Proof } from '../shared/acceptance.ts'
import { withFileLock, writeFileAtomic } from '../shared/atomic-write/index.ts'
import { recordWrites } from './write-gate.ts'
import { committeeAgents, type CommitteeAgent, type Milestone } from '../shared/committee.ts'
import type { DispatchRun } from '../shared/dispatch.ts'
import type { TaskPart } from '../shared/group-tasks.ts'
import type { Took } from '../shared/project.ts'
import { runCheck } from './automations.ts'
import { acceptanceState, secret, trees, validTree } from './changes.ts'
import { body, Exhausted, ReadOnlyProcess, sources, type CheckCost } from './committee-run.ts'
import { classifyCommand, readDispatchTail, readSafeFile } from './dispatch.ts'
import { hasExplainCredential, isExplainSensitive, redactExplainText } from './explain-sensitive.ts'
import { commandPrefix, observedCommand, observedOutcome, rewrites } from './observed-command.ts'
import type { GroupsOptions } from './groups.ts'
import { commandOf } from './look-only.ts'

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

export const longStandard = '有标准超过 60 字，已略过。请缩短后再列。'
/** 标准只存成一行、不带加粗。Claude 照抄原文写回来时，换行、加粗和首尾空格都会丢。 */
export const oneLine = (text: string) => text.replace(/\*\*/gu, '').replace(/\s+/gu, ' ').trim()
/** 带 index 的是改和删，text 照原样留着「原文 → 新的」或原文，由 edit 对照现有标准核实。 */
export type Edit = { text: string; index?: number; source?: number; drop?: true }
export function edits(lines: string[], plan = false, tooLong?: () => void) {
  const result: Edit[] = []
  let count = 0
  for (const line of lines) {
    let text = line.trim()
    const old = !plan && /^(改|删)\s*(\d+)\s*(?:[：:]\s*(.*))?$/u.exec(text)
    if (!old && !plan && /^(?:改|删)\s*\d/u.test(text)) continue
    if (old && old[1] === '删') { if (count < 5) result.push({ index: Number(old[2]), text: old[3] ?? '', drop: true }); continue }
    text = (old ? old[3] ?? '' : text.replace(/^加\s*[：:]/u, '')).trim()
    const source = /（立项书\s*(\d+)）$/u.exec(text)
    if (source) text = text.slice(0, source.index).trim()
    if (!text && !old) continue
    if (!old && [...text].length > 60) { tooLong?.(); continue }
    if (count >= 5) continue
    result.push({ text, ...(old && { index: Number(old[2]) }), ...(source && { source: Number(source[1]) }) })
    count++
  }
  return result
}

/** 要他亲自看的那一条去哪看：thing 去合回那件；file 是项目里的相对路径；preview 打开用一用；site 要等上线以后才看得出。 */
export type Look = { kind: 'thing'; key: string } | { kind: 'file'; path: string } | { kind: 'preview' | 'site' }
export interface RecordOfTask extends Acceptance {
  addedBy?: Record<string, string>
  reminded?: true
  unavailable?: true
  original: Record<string, string>
  seen: Record<string, string>
  costs: CheckCost[]
  origin?: string
  before?: string
  stamp?: string
  round?: string
  /** 被用量上限挡住、没核对的，他加了用量再排上。 */
  limited?: true
  write?: Pick<DispatchRun, 'id' | 'dir' | 'startedAt'>
  gate?: { id: string; stamp: string }
  observed?: Observed[]
  /** 以下几项只有阶段和总验收有。by 是核对的那一家；why 是没核对成的原因；took 是他逐条点的，重新核对就作废；looks 是每一条去哪看。 */
  by?: CommitteeAgent
  why?: string
  took?: Record<string, Took>
  looks?: Record<string, Look>
  /** 这次核对前跑的自动检查没通过。 */
  checkFailed?: true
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
  if (item.state === 'unsure') return typeof item.why === 'string' && (item.retry === undefined || item.retry === true)
  return (item.state === 'met' || item.state === 'unmet' && typeof item.why === 'string') &&
    Array.isArray(item.proof) && item.proof.length > 0 && item.proof.every(validProof)
}
const validLook = (look: Look) => record(look) && (look.kind === 'preview' || look.kind === 'site' ||
  look.kind === 'thing' && typeof look.key === 'string' || look.kind === 'file' && typeof look.path === 'string')
function valid(task: RecordOfTask) {
  return record(task) && Array.isArray(task.items) && task.items.every(validItem) &&
    (task.by === undefined || committeeAgents.includes(task.by)) && (task.why === undefined || typeof task.why === 'string') &&
    (task.checkFailed === undefined || task.checkFailed === true) && (task.limited === undefined || task.limited === true) &&
    (task.took === undefined || record(task.took) && Object.values(task.took).every(took => took === 'seen' || took === 'noted')) &&
    (task.looks === undefined || record(task.looks) && Object.values(task.looks).every(validLook)) &&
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
    [task.original, task.seen, task.addedBy ?? {}].every(map => record(map) && Object.values(map).every(value => typeof value === 'string')) &&
    Array.isArray(task.costs) && task.costs.every(cost => typeof cost.id === 'string' && Number.isFinite(cost.at) &&
      ['claude', 'codex', 'antigravity'].includes(cost.agent) && (typeof cost.run === 'string' || Number.isSafeInteger(cost.tokens)))
}

/** 整份标准记录读不读得出来。备份也用它。 */
export function validBook(value: unknown): value is Record<string, RecordOfTask> {
  try { return record(value) && Object.values(value as object).every(valid) } catch { return false }
}

/** 群记录保留多久，这份也保留多久。坏文件只读，不能用一份空白覆盖。 */
export class AcceptanceBook {
  readonly tasks = new Map<string, RecordOfTask>()
  private saving = Promise.resolve()
  private constructor(private path: string, private words: () => readonly string[]) {}
  /** 记录读不出来：什么都不往里写，靠它推进的都先停用。 */
  get broken() { return !this.path }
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
      const data: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (!validBook(data)) throw new Error('标准记录不完整')
      for (const [id, task] of Object.entries(data)) {
        if (task.items.some(item => item.state === 'checking')) {
          task.items = task.items.map(item => item.state === 'checking' ? reopen(item) : item)
          delete task.round
        }
        task.items = task.items.map(item => item.state === 'unsure' && [mismatched, nobody].some(why => item.why.endsWith(why)) ? { ...item, retry: true } : item)
        // 以前自动生成的标准可能带换行和加粗。
        task.items = task.items.map(item => ({ ...item, text: oneLine(item.text) }))
        book.filter(task)
        book.tasks.set(id, task)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') book.path = ''
    }
    return book
  }
  /** flush 是真的写进磁盘才算存好：照它往下推、下达新活以前用。 */
  save(flush = false) {
    if (!this.path) return Promise.resolve()
    return this.saving = this.saving.catch(() => {}).then(() => {
      for (const task of this.tasks.values()) this.filter(task)
      return recordWrites.write(() => writeFileAtomic(this.path, JSON.stringify(Object.fromEntries(this.tasks)), { mode: 0o600, dirMode: 0o700, flush }))
    })
  }
  get(id: string) {
    if (!this.tasks.has(id)) this.tasks.set(id, fresh())
    return this.tasks.get(id)!
  }
  /** 阶段和总验收的标准单独记一份，不挂在哪一件事上。已经有了就照原来的，编号不变。 */
  stage(id: string, texts: readonly string[], from?: string) {
    const task = this.get(id)
    if (!task.items.length) task.items = texts.map(text => ({ id: randomUUID(), text: oneLine(text), state: 'open', ...(from && { from }) }))
    return task
  }
  /** 这几份以前的结论和他点过的都不算数了；标准原文和用量留着。 */
  forget(ids: readonly string[]) {
    for (const id of ids) {
      const task = this.tasks.get(id)
      if (!task) continue
      task.items = task.items.map(reopen)
      task.doer = []
      for (const part of ['checkedAt', 'stamp', 'round', 'by', 'why', 'took', 'looks', 'checkFailed'] as const) delete task[part]
    }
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
    // 先列标准后改分工目标时，只带走拆出的那句新增的标准。
    const owner = part.messages[0]?.owner
    const prior = owner && owner !== part.id ? this.tasks.get(owner) : undefined
    if (prior?.addedBy) {
      const addedBy = prior.addedBy
      prior.items = prior.items.filter(item => {
        if (addedBy[item.id] !== part.id) return true
        const task = this.get(part.id)
        task.items.push(item)
        for (const field of ['original', 'seen'] as const) {
          const value = prior[field][item.id]
          if (value !== undefined) task[field][item.id] = value
          delete prior[field][item.id]
        }
        delete addedBy[item.id]
        delete task.round
        changed = true
        return false
      })
    }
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
  edit(id: string, changes: Edit[], named: boolean, done: string[] = [], stage?: Milestone, origin?: string) {
    const task = this.get(id), lines: string[] = [], prior = task.items.slice()
    const refused = new Set<string>()
    for (const { index, text: raw, source, drop } of changes) {
      const written = oneLine(raw)
      const old = index === undefined ? undefined : prior[index - 1]
      if (index !== undefined && !named) { refused.add('只有你亲口要求才能改或删，原标准保留了。'); continue }
      if (index !== undefined && (!old || !task.items.includes(old))) { refused.add('找不到第 ' + index + ' 条，原标准没动。'); continue }
      let text = written
      if (old) {
        const rest = text.startsWith(old.text) ? text.slice(old.text.length) : undefined
        const next = drop ? rest : /^\s*→\s*(\S.*)$/u.exec(rest ?? '')?.[1]
        if (next === undefined || drop && next) { refused.add('第 ' + index + ' 条是「' + old.text + '」，写的原文对不上，原标准没动。'); continue }
        if ([...next].length > 60) { refused.add(longStandard); continue }
        text = next
      }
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
        if (task.addedBy?.[old.id]) {
          if (text) task.addedBy[item.id] = task.addedBy[old.id]!
          delete task.addedBy[old.id]
        }
        delete task.original[old.id]
        delete task.seen[old.id]
        task.items.splice(task.items.indexOf(old), 1, ...text ? [item] : [])
        lines.push((text ? '「' + old.text + '」改成「' + text + '」' : '删去「' + old.text + '」') +
          (original ? '（立项书原文「' + original + '」）' : ''))
      } else {
        task.items.push(item)
        if (origin && origin !== id) (task.addedBy ??= {})[item.id] = origin
        if (stage || from) task.original[item.id] = stage ? raw : from!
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
  const raw = commandOf(input)
  if (tool !== 'Bash' && raw === undefined) return { agents: [], remind: false }
  if (!raw?.trim()) return { agents: ['claude'], remind: false }
  const agents = new Set<CommitteeAgent>(), args: string[] = []
  let remind = false
  const output = (target: string) => {
    if (!target || /^(?:~|\$(?!PWD\b))/u.test(target)) return
    const path = resolve(cwd, target.replace(/^\$PWD\b/u, cwd))
    if (path.startsWith(project + '/')) { remind = true; agents.add('claude') }
  }
  const segment = () => {
    if (!args.length) return
    const words = args.splice(0), { count } = commandPrefix(words)
    const before = words.slice(0, count), parts = words.slice(count)
    if (parts.length) {
      const name = basename(parts[0]!)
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
          name === 'git' && /^git\s+(?:(?:-C|-c)\s+\S+\s+)*(?:add|commit|push)\b/u.test(line)) return
        const kind = classifyCommand(line)
        if (kind === 'test' && rewrites(parts, before)) { agents.add('claude'); return }
        if (/^(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:test|type-?check)(?:[:\s]|$)/u.test(line)) return
        const unsafe = parts.some(p => /^(?:--(?:output|ext-diff|textconv|pre|exec|exec-batch|open-files-in-pager)(?:=|$)|branch$)/u.test(p))
        if (unsafe || kind === 'command') agents.add('claude')
      }
      return
    }
    agents.add('claude')
  }
  // 保留带空格的路径和任务原文，分隔符只在引号外生效。
  const command = raw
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
type Test = { partial?: boolean; /** 监控台自己跑的，不是看到助手跑的。只在核对阶段时有，不存。 */ own?: true; commandId: string; proof: Proof & { kind: 'test' }; passed: boolean }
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

export type CheckHost = GroupsOptions & { rolesFile?: string }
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

type Answer = { id: string; state: 'met' | 'unmet' | 'unsure'; text: string; proof?: number | Location; look?: unknown }
function parse(raw: string, items: Criterion[]): Answer[] | undefined {
  try {
    const rows = JSON.parse(body(raw))?.items
    if (!Array.isArray(rows) || rows.length !== items.length) return
    const ordered = items.map(item => rows.find(r => r.id === item.id))
    if (ordered.every(r => r && ['met', 'unmet', 'unsure'].includes(r.state) && typeof r.text === 'string')) return ordered
  } catch { /* 格式不对，整批重问一次。 */ }
}

const unsure = (item: Criterion, why: string): Criterion => ({ ...base(item), state: 'unsure', why })
/** 没核对成、下次收尾要再核对的两种理由。以前的记录没有标记，也按这两句认。 */
const mismatched = '核对的回答没能和标准一一对应。', nobody = '没动过手的助手目前都不可用或额度已用完。'
const retry = (item: Criterion, why: string): Criterion => ({ ...base(item), state: 'unsure', why, retry: true })
/** 能当依据的检查结果：对着现在的内容跑的，同一条命令只留最近一次。 */
function testRecords(observed: readonly Observed[], stamp: string, words: readonly string[], first?: Test) {
  const tests = new Map<string, Test>()
  if (first) tests.set(first.commandId, first)
  for (const test of observed) {
    if (test.stamp !== stamp || sensitive(test.proof.raw, words)) continue
    if ((tests.get(test.commandId)?.proof.at ?? -Infinity) <= test.proof.at) tests.set(test.commandId, test)
  }
  return [...tests.values()]
}

type Thing = { key: string; title: string }
interface Question {
  items: Criterion[]
  code: Code
  records: Test[]
  /** 按这个先后问，前一家用不了再问下一家。 */
  order: readonly CommitteeAgent[]
  account: (cost: CheckCost) => void
  /** 只有阶段和总验收有：还没合回的事。要他亲自看的，顺便问清去哪看。 */
  things?: readonly Thing[]
}
/** missed：format 两次都没按格式答；quota 额度用完；none 都用不了。 */
type Answered = { by: CommitteeAgent; items: Criterion[]; looks: Record<string, Look> } | { missed: 'format' | 'quota' | 'none' }

function lookOf(value: unknown, things: readonly Thing[], words: readonly string[]): Look | undefined {
  if (value === 'try') return { kind: 'preview' }
  if (value === 'site') return { kind: 'site' }
  if (!value || typeof value !== 'object') return
  const { file, thing } = value as { file?: unknown; thing?: unknown }
  if (typeof file === 'string') return isAbsolute(file) || privatePath(file) || isExplainSensitive(file, words) ? undefined : { kind: 'file', path: file }
  const found = typeof thing === 'number' ? things[thing - 1] : undefined
  return found && { kind: 'thing', key: found.key }
}

/** 交给一家只读核对。每条结论都要有能核实的依据，说做到了又拿不出来的算没法核对。 */
async function consult(host: CheckHost, { items, code, records, order, account, things }: Question, process: ReadOnlyProcess, signal: AbortSignal): Promise<Answered> {
  const words = host.sensitiveWords?.() ?? []
  const instruction = `只读核对每一条标准。只读当前项目的相关代码，不读密钥、凭据和项目外的文件。只交 JSON，格式如下。
{"items":[{"id":"标准编号","state":"met","text":"一句白话","proof":1}]}
每条交一次。做到了填 met，没做到填 unmet，看不出填 unsure。用简短中文说明依据或差在哪里，不写文件名、命令。proof 只填能证明这一条的检查编号，或 {"path":"项目相对路径","start":起始行号,"end":结束行号}，从 1 开始，最多40行。检查通过不能说明所有标准都做到了。没有证据只能填 unsure。\n` +
    (things ? `这些标准说的是整个项目现在的样子。没做到、看不出，或要他亲自看一眼才放心的，加一项 look 写去哪看：看一份文件就清楚的填 {"file":"项目相对路径"}，要打开用一用的填 "try"${things.length ? '，在另开的事里做了、还没合回来的填 {"thing":编号}' : ''}。要等上线以后才看得出的，state 填 unsure，look 填 "site"。说不出去哪看就不加。\n` : '') +
    sources({ 标准: items.map(base), 改动: code.paths.filter(path => !isExplainSensitive(path, words)).slice(0, 100),
      检查: records.map((test, i) => ({ 编号: i + 1, 来源: 'stamp' in test ? '监控台看到的运行结果' : '派活检查', 通过: test.passed, 记录: test.proof.raw.slice(-5000) })),
      ...(things?.length && { 还没合回来的事: things.map(({ title }, i) => ({ 编号: i + 1, 名称: title })) }) })
  const quotas = await host.quotas?.('Gemini').catch(() => [])
  let missed: 'quota' | 'none' = 'none'
  for (const agent of order) {
    if (host.disabled().includes(agent)) continue
    if (quotas?.some(q => q.agent === agent && q.state === 'out')) { missed = 'quota'; continue }
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted()
      let raw: string
      try {
        raw = await process.run(host, code.folder, agent, instruction + (attempt ? '\n上次格式不对。请按格式完整重答。' : ''), { account })
      } catch (error) {
        if (error instanceof Exhausted) missed = 'quota'
        break
      }
      const rows = parse(raw, items)
      if (!rows) {
        if (!attempt) continue
        return { missed: 'format' }
      }
      const looks: Record<string, Look> = {}
      const judged = await Promise.all(rows.map(async (row, i): Promise<Criterion> => {
        const item = items[i]!
        const look = things && lookOf(row.look, things, words)
        // 只有说看不出的才是要等上线：说了做到、没做到又拿不出依据的，留着「网站」会催他先上线。
        if (look && (look.kind !== 'site' || row.state === 'unsure')) looks[item.id] = look
        if (!row.text.trim() || row.text.length > 120 || /[\r\n`]|[\p{L}\d_-]+\.[a-z][\w-]*\b|(?:npm|git|node|bash|pnpm)\s/iu.test(row.text) ||
          sensitive(row.text, words)) return unsure(item, row.state === 'unmet' ? '核对的助手说没做到，但没能说明依据。' : '没能说明这条标准的依据。')
        if (row.state === 'unsure') return unsure(item, row.text)
        const test = typeof row.proof === 'number' ? records[row.proof - 1] : undefined
        // 阶段核对时，助手自己跑的只当依据：监控台亲自跑的那条才能不用他看。
        const by = things ? test?.own ? 'monitor' : agent : test && 'stamp' in test ? test.proof.by : agent
        const proof = test && (test.passed || row.state === 'unmet') ? { ...test.proof, text: row.text, by }
          : row.proof && typeof row.proof === 'object' ? await fileProof(code.folder, row.proof, agent, row.text, words) : undefined
        if (!proof) return unsure(item, row.state === 'unmet' ? '核对的助手说没做到，但没给出能核实的依据：' + row.text : '没有找到能核实这条标准的证据。')
        return row.state === 'met' ? { ...base(item), state: 'met', proof: [proof] }
          : { ...base(item), state: 'unmet', why: row.text, proof: [proof] }
      }))
      return { by: agent, items: judged, looks }
    }
  }
  return { missed }
}

const checkers = ['codex', 'claude', 'antigravity'] as const
async function verify(host: CheckHost, task: RecordOfTask, code: Code, process: ReadOnlyProcess, signal: AbortSignal, gateTest?: Test) {
  const items = task.items.filter(item => item.state === 'checking')
  const records = testRecords(task.observed ?? [], code.stamp, host.sensitiveWords?.() ?? [], gateTest)
  const answer = await consult(host, { items, code, records, order: checkers.filter(agent => !task.doer.includes(agent)),
    account: cost => task.costs.push(cost) }, process, signal)
  if ('items' in answer) return answer.items
  if (answer.missed === 'format') return items.map(item => retry(item, mismatched))
  return items.map((item): Criterion => {
    const scope = /^(?:全部|所有|这次的|项目的)?(?:自动)?(验收|测试|类型检查|构建|检查|验收检查|验收命令)(?:全部|都)?(?:通过|成功)[。！]?$/u.exec(item.text)?.[1]
    const relevant = records.filter(t => 'scope' in t ? t.scope === scope || scope === '检查' : scope !== '构建' && scope !== '类型检查')
    const test = relevant.find(record => !record.passed) ?? relevant.find(record => !record.partial)
    if (test && scope) {
      return test.passed ? { ...base(item), state: 'met', proof: [test.proof] }
        : { ...base(item), state: 'unmet', why: test.proof.text, proof: [test.proof] }
    }
    return task.doer.length === 3 ? unsure(item, '三家都动过手，没有其他助手能独立核对。') : retry(item, nobody)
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
          return changed || item.state === 'open' || item.state === 'unsure' && item.retry ? { ...base(item), state: 'checking' } : item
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

export interface StageCheck {
  /** 这一阶段里动过手的几家，先找没动过手的核对。设置里关掉的不算能核对的。 */
  doer: CommitteeAgent[]
  /** 没有没动过手的能核对时，由审查岗核对；没有这个岗、或者它关着，就照固定顺序找一家。 */
  reviewer?: CommitteeAgent | undefined
  things: readonly Thing[]
  /** 先把他同意过的自动检查跑一遍，结果当依据；没有就不跑。 */
  check?: ((signal: AbortSignal) => Promise<{ command: string; passed: boolean; text: string; at: number } | undefined>) | undefined
}
export const cutShort = '核对到一半，监控台关掉了。'
const missedWhy = { format: '核对的助手交回的结果看不懂，再核对一次试试。', quota: '能核对的助手额度用完了，等恢复以后再核对。', none: '能核对的助手现在都用不了，过一会儿再核对。' }

/**
 * 阶段和总验收：对着整个项目现在的内容逐条核对，不管是哪件事做的。
 * 核对成了才换掉上一次的结论；没成时旧结论原样留着，why 写明原因。停下时 signal.reason 就是原因。
 */
export async function checkStage(host: CheckHost, book: AcceptanceBook, id: string, dir: string, { doer, reviewer, things, check }: StageCheck,
  process: ReadOnlyProcess, signal: AbortSignal) {
  const task = book.get(id), words = host.sensitiveWords?.() ?? []
  // 先写好原因再开始：断电、强制退出时来不及补，重开后看到的就是这一句。
  task.why = cutShort
  let why: string | undefined = '核对的时候内容又变了，再核对一次。'
  try {
    await book.save()
    for (let attempt = 0; attempt < 2; attempt++) {
      const code = await codeState(dir, host.home, undefined, undefined, task.origin)
      task.origin ??= code.origin
      signal.throwIfAborted()
      const ran = await check?.(signal).catch(() => undefined)
      signal.throwIfAborted()
      const test = ran && !sensitive(ran.command, words) ? evidence(host, ran.command, ran.passed, ran.text, ran.at) : undefined
      const observed = [...book.tasks.values()].flatMap(row => row.observed ?? [])
      if (test) observed.push({ ...test, own: true, stamp: code.stamp, scope: '检查' })
      // 名单里有 Claude 只会是额度用完：设置里关掉它，群就读不到，到不了这里。用完的等恢复，不改找动过手的。
      const off = host.disabled().filter(agent => agent !== 'claude'), on = checkers.filter(agent => !off.includes(agent))
      const order = on.filter(agent => !doer.includes(agent)), spare = on.find(agent => agent === reviewer)
      const answer = await consult(host, { items: task.items.map(reopen), code, things, account: cost => task.costs.push(cost),
        records: testRecords(observed, code.stamp, words),
        order: spare && !order.includes(spare) ? [...order, spare] : order.length ? order : on }, process, signal)
      signal.throwIfAborted()
      if ('missed' in answer) { why = missedWhy[answer.missed]; return }
      if ((await codeState(dir, host.home, undefined, undefined, task.origin)).stamp !== code.stamp) continue
      signal.throwIfAborted()
      const { items, looks, by } = answer
      Object.assign(task, { items, looks, by, doer: [...doer], stamp: code.stamp, checkedAt: (host.now ?? Date.now)() })
      if (ran?.passed === false) task.checkFailed = true
      else delete task.checkFailed
      delete task.took
      why = undefined
      return
    }
  } catch {
    why = !signal.aborted ? '项目的内容读不全，或者记录没存上，没能核对。' : typeof signal.reason === 'string' ? signal.reason : cutShort
  } finally {
    if (why) task.why = why
    else delete task.why
    await book.save()
  }
}
