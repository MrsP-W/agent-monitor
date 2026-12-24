import { realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { milestoneDate, schedule, type CommitteeAgent } from '../shared/committee.ts'
import { digestOf } from '../shared/consent.ts'
import type { GroupMessage, GroupSay, GroupTask } from '../shared/dispatch.ts'
import { needsLook, type LimitsView, type LookAt, type ProjectAnswer, type StageReview, type StageView } from '../shared/project.ts'
import { checkStage, codeState, type AcceptanceBook, type CheckHost, type RecordOfTask, type StageCheck } from './acceptance.ts'
import { trees } from './changes.ts'
import type { Committee, PassedLine } from './committee.ts'
import { stageTask } from './committee-build.ts'
import { ReadOnlyProcess } from './committee-run.ts'
import type { Allowed } from './limits.ts'

/**
 * 阶段往下走：现在到哪一步、看结果、通过、开始、选阶段、结项。
 * 往下推只认他在页面上点的，而且要对得上他当时看到的那一份；群里谁说了什么都不算。
 */

/** 群里现在的样子。 */
export interface StageFacts {
  /** 有人在干，或者马上要接着干：main 是主项目里，thing 是只有另开的事在干。只读核对不算。 */
  busy?: 'main' | 'thing' | undefined
  /** 主群里还没答的题有几道。 */
  asks: number
  /** 这一阶段那件事，id 以群里记的为准；首条消息还没进群时没有。round 是他在这件事里最后说的那句。 */
  first?: { id: string; state: GroupTask['state']; round: string; summary?: string } | undefined
  /** 还没合回的事。 */
  things: { key: string; title: string }[]
  /** 从 since 起，主群和合回来的事里动过手的几家。 */
  doer: CommitteeAgent[]
}
export interface StageGroups {
  /** first 是这一阶段首条消息的编号。群不在了、不能用时没有。 */
  facts(key: string, first: string | undefined, since: number): Promise<StageFacts | undefined>
  book(key: string): Promise<AcceptanceBook>
  host(key: string): Promise<CheckHost>
  /** 替他下达一件新的事。id 就是首条消息的编号，同一个编号只送一次。 */
  send(key: string, text: string, id: string, tap: NonNullable<GroupMessage['tap']>): Promise<GroupSay>
  /** 记进「决定记录」：问的是什么、他选了什么；says 另在群里说一句。只当记录看，哪里都不拿它做判断。 */
  decided(key: string, question: string, choice: string, says?: string): Promise<void>
}
interface Options {
  committee: Pick<Committee, 'stageOf' | 'pass' | 'startStage' | 'setStep' | 'repick' | 'close'>
  groups: StageGroups
  home: string
  now?: () => number
  changed: (key: string) => void
  /** 现在的内容在不在线上，还差几处没上；项目没有上线的步骤时没有。 */
  online?: (key: string) => Promise<{ live: boolean; pending: number } | undefined>
  /** 自动核对开始以前问一次用量上限，task 是这一阶段那件事。他自己点的「重新核对」不问。 */
  allow?: (key: string, task: string | undefined) => Promise<Allowed>
  /** 用量上限现在的样子：上次没送到是它挡的，不再挡着就把那句收走。 */
  limits?: (key: string) => Promise<LimitsView>
  /** 核对前先把他同意过的自动检查跑一遍。只给对着现在的内容查出来的：没有检查、有没提交的改动时都没有结果。 */
  check?: (key: string, signal: AbortSignal) => ReturnType<NonNullable<StageCheck['check']>>
}

interface Now {
  key: string
  item: NonNullable<ReturnType<Committee['stageOf']>>
  total: number
  /** 从 0 起，都通过了就等于阶段总数。 */
  step: number
  final: boolean
  /** 标准记在哪一份：stage:0、stage:1……final。 */
  id: string
  /** 这一阶段首条消息的编号；总验收时是最后一个阶段的。 */
  first: string | undefined
  facts: StageFacts
  book: AcceptanceBook
  record: RecordOfTask | undefined
  /** 项目现在的内容。没有结论可比时不算，读不到时也没有。 */
  stamp: string | undefined
  /** 这一阶段那件事又做完一轮：内容变了是 due，该自动核对；没变是 same，结论照旧。 */
  due: boolean
  same: boolean
  state: StageView['state']
  why?: string | undefined
}

const OK: ProjectAnswer = { state: 'ok' }, CHANGED: ProjectAnswer = { state: 'changed' }
const failed = (why: string): ProjectAnswer => ({ state: 'failed', why }), blocked = (why: string): ProjectAnswer => ({ state: 'blocked', why })
const unread = '标准记录读不出来，现在不能核对，也不能通过。'
const unreachable = blocked('现在读不到这个项目群。先看看设置里 Claude Code 是不是关着，打开以后再点一次。')
/** 外接硬盘拔了、文件夹搬走了：这次当没读成，不能说成「没核对出来」，不然提醒会换一件重弹，放回来又弹一遍。 */
class Away extends Error {}
const away = blocked('找不到这个项目的文件夹了，把硬盘接上，或把文件夹放回原处再点。')
export const present = (dir: string) => stat(dir).then(info => info.isDirectory(), () => false)
const resumed = '核对到一半又开始干活了，做完会再核对一次。'
const overLimit = (unread: boolean) => `${unread ? '现在读不到用量，还没核对。读到了' : '被用量上限挡住了，还没核对。加了用量'}就接着核对，也可以自己点「重新核对」。`
/** 内容变没变要读一遍项目，几秒内连着问的用同一次结果。他点按钮时每次都重新读。 */
const STAMP_MS = 3000

const refusals: Record<Exclude<GroupSay, 'ok' | 'limit'>, string> = {
  'not-installed': '这台电脑上没装 Claude Code，装好再点「开始」。',
  'signed-out': 'Claude Code 还没登录，登录以后再点「开始」。',
  'folder-missing': '项目文件夹不在了，找回来再点「开始」。',
  full: '同时在做的事已经满了，等做完一件再点「开始」。',
  closed: '没能送到，再点一次「开始」。',
  checking: '正在检查合回后的样子，查完再点「开始」。',
  failed: '没能送到，再点一次「开始」。',
}

const calendar = (at: number | Date) => { const date = new Date(at); return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000 }
const noted = (lines: readonly PassedLine[]) => lines.filter(line => line.took === 'noted').map(line => line.text)
/** 要等上线以后才看得出的那几条。 */
const online = (record: RecordOfTask) => record.items.filter(item => item.state === 'unsure' && record.looks?.[item.id]?.kind === 'site')

/** 核对的那一家自己也动过手。 */
const partly = (record: RecordOfTask) => record.by !== undefined && record.doer.includes(record.by)

/** 群顶部那一条写哪一种。先后不能换：还没开始的，不因为别的事在干就写成「正在做」。 */
export function stageState(at: Pick<Now, 'final' | 'facts' | 'record' | 'stamp' | 'due'> & {
  progress: Now['item']['approved']['progress']; broken: boolean; sending: boolean; checking: boolean
  /** 有上线的步骤，现在的内容还没上去。 */
  offline: boolean
  /** 上一次没送到的原因。 */
  refused?: string | undefined
  /** 该自动核对了，用量上限不让开始。 */
  held?: string | undefined
}): Pick<StageView, 'state' | 'why'> {
  const { progress, final, record, facts: { first, busy } } = at
  if (progress?.closedAt !== undefined) return { state: 'closed' }
  if (!progress || progress.confirm) return { state: 'confirm' }
  if (at.sending) return { state: 'doing' }
  if (!final && !first) return { state: 'idle', ...(at.refused && { why: at.refused }) }
  if (busy) return { state: 'doing' }
  if (at.checking) return { state: 'checking' }
  if (first?.state === 'waiting') return { state: 'asked' }
  if (!final && first!.state !== 'done') return { state: 'halted' }
  if (at.broken || !record) return { state: 'unchecked', why: unread }
  if (at.due) return at.held ? { state: 'unchecked', why: at.held } : { state: 'checking' }
  if (record.checkedAt === undefined || record.why !== undefined) return { state: 'unchecked', why: record.why ?? '还没有核对过。' }
  if (at.stamp === undefined) return { state: 'unchecked', why: '现在读不到项目的内容。' }
  if (at.stamp !== record.stamp) return { state: 'changed' }
  // 除了等上线的那几条，要他看的都点过了才请他上线：还有没点过的，先看结果。
  const later = online(record), seen = { acceptance: record, ...(partly(record) && { partial: true as const }) }
  if (!final && at.offline && later.length && record.items.every(item => later.includes(item) || !needsLook(seen, item.id) || record.took?.[item.id])) return { state: 'release' }
  return { state: final ? 'final' : 'review' }
}

export class Stages {
  private readonly runs = new Map<string, { stop: (why?: string) => Promise<void> }>()
  private readonly turns = new Map<string, Promise<unknown>>()
  private readonly ticking = new Set<string>()
  private readonly sending = new Set<string>()
  /** 上一次没送到的原因。只在开着时记着，重开后写「还没开始」就够了。 */
  private readonly refused = new Map<string, { id: string; why: string; limit: boolean }>()
  /** 用量到线、没开始的自动核对，写给他看的原因。不记成核对过，下次有动静再问。 */
  private readonly held = new Map<string, string>()
  private readonly stamps = new Map<string, { at: number; origin: string | undefined; stamp: Promise<string | undefined> }>()
  private readonly shown = new Map<string, string>()
  private readonly now: () => number
  private closed = false
  /** 停下时叫醒还在等用量的。 */
  private readonly stopping = new AbortController()

  constructor(private options: Options) { this.now = options.now ?? Date.now }

  /** 正在核对的、正在往群里发的。退出以前要等它们停下。 */
  get count() { return this.runs.size + this.sending.size }

  /** 同一个项目的动作一个接一个做：连点两下，第二下看到的已经是点过以后的样子。 */
  private queued<T>(key: string, action: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(key) ?? Promise.resolve()).then(action)
    this.turns.set(key, turn.catch(() => {}))
    return turn
  }
  /** 是立项项目、群却读不到。这时不说「内容变了」：他再看一遍也一样。 */
  private gone(key: string, now: Now | undefined) { return !now && this.options.committee.stageOf(key) !== undefined }
  private act(key: string, action: () => Promise<ProjectAnswer>) {
    if (this.closed) return Promise.resolve(failed('监控台正在关闭。'))
    return this.queued(key, action).catch(error => error instanceof Away ? away : failed('没做成，再试一次。')).finally(() => this.options.changed(key))
  }

  private stamp(key: string, dir: string, origin: string | undefined, exact: boolean) {
    const kept = this.stamps.get(key), at = performance.now()
    if (!exact && kept && kept.origin === origin && at - kept.at < STAMP_MS) return kept.stamp
    const stamp = codeState(dir, this.options.home, undefined, undefined, origin).then(code => code.stamp, () => undefined)
    this.stamps.set(key, { at, origin, stamp })
    return stamp
  }

  private async look(key: string, exact = false): Promise<Now | undefined> {
    const item = this.options.committee.stageOf(key)
    if (!item) return undefined
    const { approved, proposal } = item, { progress } = approved, total = proposal.milestones.length
    const open = progress && !progress.confirm ? progress : undefined
    const step = open ? open.passed.length : approved.step, final = step === total, id = final ? 'final' : 'stage:' + step
    const first = open?.started[Math.min(step, total - 1)], last = open?.passed.at(-1)
    // 上一阶段是他说「以前做完了」的，不知道谁做的，从批准那天算起；总验收看的是整个项目。
    const facts = await this.options.groups.facts(key, first, !final && last?.digest ? last.at : approved.at)
    if (!facts) return undefined
    const book = await this.options.groups.book(key), { broken } = book, milestone = proposal.milestones[step]
    const record = !open || broken ? undefined : milestone ? book.stage(id, milestone.pass, milestone.title) : book.stage(id, proposal.done.map(line => line.text))
    const stamp = record?.checkedAt !== undefined && (exact || !facts.busy) ? await this.stamp(key, approved.dir, record.origin, exact) : undefined
    // 读完内容才看：读到一半拔掉的也算。还没选阶段、已经结项的用不着项目的内容。
    if (open && open.closedAt === undefined && !await present(approved.dir)) { this.stamps.delete(key); throw new Away() }
    if (this.refused.get(key)?.limit && await this.lifted(key)) this.refused.delete(key)
    const checking = this.runs.has(key), sending = this.sending.has(key), refused = this.refused.get(key)
    // 这一阶段那件事每做完一轮，自动核对一次。别的事改的、合回来的、他自己改的，等他点「重新核对」。
    const again = record !== undefined && open!.closedAt === undefined && !facts.busy && !checking && !sending && !this.closed &&
      (facts.first ? facts.first.state === 'done' : final) && record.round !== (facts.first?.round ?? '')
    const same = again && record.checkedAt !== undefined && record.why === undefined && record.stamp === stamp, due = again && !same
    const offline = record !== undefined && !final && online(record).length > 0 && (await this.options.online?.(key))?.live === false
    const at = { key, item, total, step, final, id, first, facts, book, record, stamp, due, same }
    return { ...at, ...stageState({ ...at, progress, broken, sending, checking, offline, held: this.held.get(key), refused: refused && refused.id === first ? refused.why : undefined }) }
  }

  /** 用量上限不再挡着新的一阶段了。没读完的说不准，只有一件事到线的不挡它。 */
  private async lifted(key: string) {
    const now = await this.options.limits?.(key).catch(() => undefined)
    return now !== undefined && (now.hit ? now.hit.go !== undefined || now.hit.kind === 'task' : !now.missed)
  }

  private view({ item, step, facts, state, why }: Now): StageView {
    const { approved, proposal, picks } = item, { progress } = approved
    const planned = state === 'confirm' || state === 'closed' ? undefined : schedule(proposal, picks).days[step]
    const late = planned === undefined ? 0 : calendar(this.now()) - calendar(milestoneDate(approved.at, planned))
    return {
      state, step, ...(why && { why }), ...(facts.first && { task: facts.first.id }),
      passed: (progress?.passed ?? []).map(({ step, at, digest, lines }) => ({ step, at, noted: noted(lines).length, ...(!digest && { old: true as const }) })),
      ...(late > 0 && { late }), ...(progress?.confirm === 'restored' && { restored: true as const }), ...(progress?.repick && { repick: true as const }),
      ...(progress?.closedAt !== undefined && { closed: { at: progress.closedAt, noted: [...progress.passed.flatMap(pass => noted(pass.lines)), ...noted(progress.final?.lines ?? [])] } }),
    }
  }

  async read(key: string): Promise<StageView | undefined> {
    const now = await this.look(key)
    if (now?.due) void this.tick(key)
    return now && this.view(now)
  }

  /** 上线清单上写「第几阶段还没通过，几条没做到」用。要等上线以后才看得出的不算；都通过了的没有。 */
  async unmet(key: string): Promise<{ step: number; unmet: number } | undefined> {
    const now = await this.look(key), record = now?.record
    if (!record || now.final) return undefined
    const later = online(record), unmet = record.items.filter(item => item.state !== 'met' && !later.includes(item)).length
    return unmet || now.state !== 'release' ? { step: now.step, unmet } : undefined
  }

  /** 看结果那一页。还没下达的阶段没有结果可看。 */
  private sheet({ book, id, record, facts, final, step, total, item, stamp, state }: Now): Omit<StageReview, 'loose'> | undefined {
    if (!record || state === 'confirm' || state === 'closed' || (!final && !facts.first)) return undefined
    const acceptance = book.view(id)!, partial = partly(record), kind = final ? 'final' : 'stage'
    const stale = record.checkedAt === undefined || record.why !== undefined || stamp === undefined ? 'unchecked' : stamp !== record.stamp ? 'changed' : undefined
    const looks: Record<string, LookAt> = {}
    for (const { id } of acceptance.items) {
      const look = record.looks?.[id], thing = look?.kind === 'thing' ? facts.things.find(row => row.key === look.key) : undefined
      if (thing) looks[id] = { kind: 'merge', key: thing.key, title: thing.title }
      else if (look?.kind === 'file') looks[id] = { kind: 'file', name: basename(look.path) }
      else if (look?.kind === 'preview' || look?.kind === 'site') looks[id] = { kind: look.kind }
    }
    const summary = facts.first?.summary?.trim() || '总负责没有写小结。', checkFailed = record.checkFailed === true
    const earlier = final ? item.approved.progress!.passed.flatMap(pass => noted(pass.lines).map(text => ({ step: pass.step, text }))) : undefined
    // 另开的事在副本里干，不影响主项目现在的内容，不拦。
    const why = facts.busy === 'main' ? '项目里还有活在干，等它做完再通过。' : facts.asks ? `还有 ${facts.asks} 道题等你答，答了再通过。` : undefined
    return {
      // 他点了哪几条另外存着，不算在里面：点一条就换一次摘要的话，页面会以为内容变了。
      // 没合回的事、没提交的文件数也不算：只是告诉他一声，不影响通过；别的事在另外干活，不该一变就让他从头再看。
      digest: digestOf({ version: item.proposal.version, kind, step, summary, items: acceptance.items, partial, checkFailed, noted: earlier, stamp }),
      kind, step: Math.min(step, total - 1), summary, acceptance, looks,
      took: Object.fromEntries(Object.entries(record.took ?? {}).filter(([line]) => acceptance.items.some(one => one.id === line))),
      things: facts.things.map(thing => thing.title), ...(partial && { partial: true as const }), ...(checkFailed && { checkFailed }), ...(why && { blocked: why }), ...(stale && { stale }),
      ...(earlier && { noted: earlier }),
    }
  }

  async review(key: string): Promise<StageReview | null> {
    const now = await this.look(key, true), sheet = now && this.sheet(now)
    if (!sheet) return null
    const loose = await trees(now.item.approved.dir, this.options.home)
      .then(({ main }) => main.git(['status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z', '--', ...main.scope]))
      .then(rows => rows.split('\0').filter(Boolean).length, () => 0)
    return { ...sheet, loose }
  }

  /** 记下他对一条标准点了什么。只有要他看的才收。 */
  reviewLine(key: string, digest: unknown, line: unknown, took: unknown) {
    return this.act(key, async () => {
      if (typeof line !== 'string' || (took !== 'seen' && took !== 'noted')) return failed('没记下，再点一次。')
      const now = await this.look(key, true), sheet = now && this.sheet(now)
      if (this.gone(key, now)) return unreachable
      if (!sheet || sheet.stale || sheet.digest !== digest) return CHANGED
      if (!needsLook(sheet, line)) return failed('这一条不用点。')
      const record = now.record!, before = record.took
      record.took = { ...before, [line]: took }
      try { await now.book.save() } catch {
        record.took = before ?? {}
        return failed('没存上，再点一次。')
      }
      return OK
    })
  }

  pass(key: string, digest: unknown) { return this.advance(key, digest, false) }
  close(key: string, digest: unknown) { return this.advance(key, digest, true) }
  private advance(key: string, digest: unknown, final: boolean) {
    return this.act(key, async () => {
      const { committee, groups } = this.options
      const now = await this.look(key, true), sheet = now && this.sheet(now)
      if (this.gone(key, now)) return unreachable
      if (now?.book.broken) return blocked(unread)
      if (!sheet || now.final !== final || sheet.stale || sheet.digest !== digest) return CHANGED
      if (sheet.blocked) return blocked(sheet.blocked)
      const left = sheet.acceptance.items.filter(line => needsLook(sheet, line.id) && !sheet.took[line.id]).length
      if (left) return blocked(`还有 ${left} 条要你点一下。`)
      const lines = sheet.acceptance.items.map((line): PassedLine => {
        const by = 'proof' in line ? line.proof[0].by : undefined, took = needsLook(sheet, line.id) ? sheet.took[line.id] : undefined
        return { text: line.text, state: line.state as PassedLine['state'], ...(by && by !== 'me' && { by }), ...(took && { took }) }
      })
      const { step, total, item } = now, kept = noted(lines), rest = kept.length ? `，${kept.length} 条先记着：${kept.join('；')}` : ''
      // 照这一份往下推，先真的写进磁盘。
      await now.book.save(true)
      if (final) {
        if (!await committee.close(item.id, sheet.digest, lines)) return failed('没存上，还没有结项。再点一次。')
        await groups.decided(key, '总验收', '通过，结项' + rest, '你通过了总验收，项目结项了。记录都留着，以后还能在这里说话。').catch(() => {})
        return OK
      }
      if (!await committee.pass(item.id, step, sheet.digest, lines)) return failed('没存上，没有进入下一阶段。再点一次。')
      await groups.decided(key, `第 ${step + 1} 阶段做完了，看结果`, '通过' + rest).catch(() => {})
      // 通过已经存好，下一阶段接着下达，不让页面等。送不到就停在「没开始」，由他点「开始」。
      if (step + 1 < total) {
        this.sending.add(key)
        void this.queued(key, () => this.dispatch(key, 'pass'))
      } else void this.tick(key)
      return OK
    })
  }

  /** 下达现在这一阶段，编号存盘时已经定好。没送到的原因写在群顶部那一条里，不再另报一次。 */
  private async dispatch(key: string, tap: 'pass' | 'start') {
    this.sending.add(key)
    this.options.changed(key)
    try {
      const now = await this.look(key)
      if (!now?.first || now.final) return false
      const { first, step, item } = now
      await this.mark(now).catch(() => {})
      const said = this.closed ? 'failed' : await this.options.groups.send(key, stageTask(item.proposal, step), first, tap).catch(() => 'failed' as const)
      if (said === 'ok') this.refused.delete(key)
      else this.refused.set(key, { id: first, limit: said === 'limit', why: said === 'limit' ? `被用量上限挡住了，第 ${step + 1} 阶段先不开始。在下面选怎么办，或明天再点「开始」。` : refusals[said] })
      return said === 'ok'
    } finally {
      this.sending.delete(key)
      this.options.changed(key)
    }
  }
  /** 记下这一阶段从哪次提交开始，核对时才说得清改了哪些。总验收从第一阶段算起。 */
  private async mark({ record, book, item, final }: Now) {
    if (!record || record.origin !== undefined) return
    const origin = (final && book.tasks.get('stage:0')?.origin) || (await codeState(item.approved.dir, this.options.home).catch(() => undefined))?.origin
    if (origin) { record.origin = origin; await book.save() }
  }

  /** 从第 step 阶段起，连同总验收，以前核对的和他点过的都不算数。进度存盘以前先存这一份：断在中间也只是要再核对一次。 */
  private async forget(book: AcceptanceBook, step: number, total: number) {
    book.forget([...Array.from({ length: total - step }, (_, index) => 'stage:' + (step + index)), 'final'])
    await book.save(true)
  }

  start(key: string) {
    return this.act(key, async () => {
      const now = await this.look(key)
      if (this.gone(key, now)) return unreachable
      if (!now || now.final || now.state === 'confirm' || now.state === 'closed') return failed('现在没有要开始的阶段。')
      // 已经下达过了：连点了两下，或者重开以后又点了一次。
      if (now.facts.first) return OK
      const { step, item } = now
      if (now.first === undefined) await this.forget(now.book, step, now.total)
      if (!await this.options.committee.startStage(item.id)) return failed('没存上，还没有开始。再点一次。')
      if (await this.dispatch(key, 'start')) await this.options.groups.decided(key, `第 ${step + 1} 阶段：${item.proposal.milestones[step]!.title}`, '开始').catch(() => {})
      return OK
    })
  }

  setStep(key: string, step: unknown) {
    return this.act(key, async () => {
      const { committee, groups } = this.options, item = committee.stageOf(key)
      if (!item) return failed('没存上，再选一次。')
      const { approved: { progress, at: since }, proposal: { milestones } } = item, total = milestones.length
      if (typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step > total || progress && !progress.confirm) return failed('没存上，再选一次。')
      if (!await present(item.approved.dir)) return away
      // 选回正在做的那个阶段、那件事还在群里：接着做，不再下达一遍。
      const was = progress?.before ?? progress, first = was?.passed.length === step ? was.started[Math.min(step, total - 1)] : undefined
      const facts = first === undefined ? undefined : await groups.facts(key, first, since), going = facts?.first !== undefined
      if (first !== undefined && !facts) return unreachable
      await this.forget(await groups.book(key), step, total)
      if (!await committee.setStep(item.id, step, going)) return failed('没存上，再选一次。')
      const title = milestones[step]?.title
      await groups.decided(key, '现在做到第几阶段', title === undefined ? '都做完了' : `第 ${step + 1} 阶段：${title}`).catch(() => {})
      // 都做完了的接着核对整个项目，不用他再点；接着做的那件已经做完了也一样。
      if (title === undefined || going) void this.tick(key)
      return OK
    })
  }
  repick(key: string) {
    return this.act(key, async () => {
      const item = this.options.committee.stageOf(key)
      if (!item || !await this.options.committee.repick(item.id)) return blocked('已经开始了，不能再重选。')
      await this.runs.get(key)?.stop('你重选了阶段，核对停下了。')
      return OK
    })
  }

  recheck(key: string) {
    return this.act(key, async () => {
      const now = await this.look(key, true)
      if (this.gone(key, now)) return unreachable
      if (now?.book.broken) return blocked(unread)
      if (!now || !this.sheet(now)) return failed('现在没有可以核对的。')
      if (this.runs.has(key)) return OK
      if (now.facts.busy === 'main') return blocked('项目里还有活在干，等它做完再核对。')
      await this.mark(now)
      this.check(now)
      return OK
    })
  }

  private check({ key, id, item, facts, book, record }: Now) {
    if (this.runs.has(key) || this.closed || !record) return
    const process = new ReadOnlyProcess(), controller = new AbortController(), { signal } = controller, { check } = this.options
    const { why } = record, { dir } = item.approved
    this.held.delete(key)
    record.round = facts.first?.round ?? ''
    const reviewer = (item.approved.bots ?? item.proposal.bots).find(bot => bot.kind === 'review')?.agent
    const done = this.options.groups.host(key)
      .then(host => checkStage(host, book, id, dir, { doer: facts.doer, reviewer, things: facts.things, check: check && (signal => check(key, signal)) }, process, signal))
      // 被新的活打断的不算核对过，做完再自动核对。
      .then(async () => {
        // 核对到一半文件夹不在了的也不算，原来的结论照旧。
        const lost = !signal.aborted && record.why !== undefined && !await present(dir)
        if (lost) { if (why === undefined) delete record.why; else record.why = why }
        if (lost || signal.reason === resumed) { delete record.round; await book.save() }
      })
      .catch(() => {})
      .then(() => {
        this.runs.delete(key)
        this.stamps.delete(key)
        this.options.changed(key)
      })
    this.runs.set(key, { stop: async why => { controller.abort(why); await process.stop(); await done } })
    this.options.changed(key)
  }

  /** 群里有动静就看一眼：该核对的开始核对，又开始干活的停下核对，写法变了就告诉页面。 */
  async tick(key: string) {
    // 已经排着一次的不再排，那一次看到的就是最新的。
    if (this.closed || this.ticking.has(key)) return
    this.ticking.add(key)
    await this.queued(key, async () => {
      this.ticking.delete(key)
      this.stamps.delete(key)
      let now = await this.look(key)
      if (!now) return
      if (now.facts.busy === 'main') await this.interrupt(key)
      if (now.facts.first || now.final) await this.mark(now)
      // 说过话、内容没变的也记下这一轮：以后别的事改了内容，不能算到他这句话上。
      if (now.same) { now.record!.round = now.facts.first?.round ?? ''; await now.book.save() }
      if (now.due) {
        const allowed = await this.allowed(key, now.facts.first?.id)
        if (this.closed) return
        if (allowed?.state === 'blocked') this.held.set(key, overLimit(allowed.kind === 'unread'))
        else this.check(now)
        now = await this.look(key) ?? now
      }
      // 看结果那一页的小结、线上差几处也算：合回来一件、又提交了一次，阶段可以不变（结项以后一直不变），页面也要跟着换。
      const text = JSON.stringify([this.view(now), this.sheet(now)?.digest, await this.options.online?.(key).catch(() => undefined)])
      if (this.shown.get(key) === text) return
      this.shown.set(key, text)
      this.options.changed(key)
    }).catch(() => {})
  }

  /** 用量还能不能开始核对。读一次用量最长要两分钟，停下时不等它。 */
  private async allowed(key: string, task: string | undefined) {
    const { signal } = this.stopping, { promise, resolve } = Promise.withResolvers<undefined>(), leave = () => resolve(undefined)
    if (signal.aborted) return
    signal.addEventListener('abort', leave, { once: true })
    try { return await Promise.race([this.options.allow?.(key, task), promise]) } finally { signal.removeEventListener('abort', leave) }
  }

  /** 主项目里又有活开始：正在核对的先停下，做完再核对。 */
  async interrupt(key: string) { await this.runs.get(key)?.stop(resumed) }
  /** 他点了「都停下」。 */
  async halt(key: string) { await this.runs.get(key)?.stop('你停下了核对。') }

  /** 一条标准要他看的那份文件在哪；不在项目里、不是普通文件的不给。 */
  async lookFile(key: string, line: unknown): Promise<string | null> {
    const now = await this.look(key), look = typeof line === 'string' ? now?.record?.looks?.[line] : undefined
    if (!now || look?.kind !== 'file') return null
    // 项目本身可以放在链接指过去的位置；项目里面的链接不跟。
    const dir = await realpath(now.item.approved.dir).catch(() => ''), path = join(dir, look.path)
    return dir && path.startsWith(dir + '/') && await realpath(path).catch(() => '') === path && (await stat(path)).isFile() ? path : null
  }

  async shutdown() {
    this.closed = true
    this.stopping.abort()
    await Promise.all([...this.runs.values()].map(run => run.stop()))
    await Promise.all(this.turns.values())
  }
}
