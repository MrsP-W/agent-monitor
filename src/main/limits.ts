import { digestOf } from '../shared/consent.ts'
import type { LimitCard, LimitsView, ProjectAnswer } from '../shared/project.ts'
import { dayKeyOf } from './monitor-usage.ts'
import type { ProjectSettings, ProjectStore } from './project-store.ts'

/**
 * 到线以后还能不能开始。true 是不再开始，false 是照常能做；已经在做的不来问，也就不会被打断。
 * say 新的话；open 另开一件事；auto 自动开工；direct 直接派活；delegate 总负责派活；helper 总负责起子助手；check 自动核对；investigate 去查一下。
 */
const starts = {
  say: true, open: true, auto: true, direct: true, delegate: true, helper: true, check: true, investigate: true,
  stop: false, answer: false, changes: false, effect: false, progress: false, merge: false, rollback: false,
}
export type Doing = keyof typeof starts
/** 一句话引出来的后面几步，和那句话算同一次。 */
const follows: readonly Doing[] = ['direct', 'delegate', 'helper', 'check']
/** 他自己点、自己说的，其余是后台引出来的。 */
const his: readonly Doing[] = ['say', 'open', 'direct', 'investigate']

/** 哪件事：编号还没有、名字说不出来，就不写。fresh 是这句话才开头的：没发成再发一次，编号会换。 */
export interface Task { id?: string; title?: string; fresh?: true }
const idOf = (task: Task | undefined) => task?.fresh ? undefined : task?.id

/** 现在用了多少，单位都是 token。at 是那一轮什么时候开始算的：不是今天开始的，算出来的「今天」就是昨天。 */
export interface Used {
  at: number
  /** 这个群连同它另开的事，今天一共用了多少。 */
  day: number
  /** 问到的那件事从头到现在用了多少；还没有记录就不写。 */
  task?: number
  /** 最近几天每天用了多少（不含今天）、最近几件做完的事各用了多少。 */
  days?: number[]
  tasks?: number[]
}
type Hit = NonNullable<LimitsView['hit']>
export type Allowed = { state: 'ok' } | { state: 'blocked'; kind: Hit['kind']; why: string }

const why: Record<Hit['kind'], string> = {
  day: '今天的用量到线了，先不开始新的活。',
  task: '这件事的用量到线了，先不接着派新的活。',
  unread: '现在读不到用量，先不开始新的活。',
}
/** extra 整份只管 day.date 那一天：给一件事加的、点了「今天先停」的，过了零点一起作废。put 是停下的那几处：day、unread，或哪件事。 */
type Extra = NonNullable<ProjectSettings['extra']>
const extraOn = (settings: ProjectSettings, date: string): Extra | undefined => settings.extra?.day?.date === date ? settings.extra : undefined
const place = (hit: Pick<Hit, 'kind' | 'task'>) => hit.kind === 'task' ? 'task:' + hit.task : hit.kind

function middle(values: readonly number[] = []) {
  // 三次以内看不出平时是多少。
  if (values.length < 3) return undefined
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length / 2
  return Math.round((sorted[Math.floor(half)]! + sorted[Math.ceil(half) - 1]!) / 2)
}

interface Held { date: string; kind: Hit['kind']; what: Doing; id?: string; title?: string }

/** 每天、每件事最多用多少。群一律传项目自己的那个，另开的事也算在它名下。 */
export class Limits {
  /** 今天最近一次挡住了什么。只在内存里：重开以后，再挡住一次自然又有。 */
  private readonly held = new Map<string, Held>()
  /** 读不到用量时他点了「这次继续」：first 是当时卡上写的那件；used 是已经用掉了，task 是用在哪件上。 */
  private readonly passes = new Map<string, { first?: Held; used?: true; task?: string }>()
  /** 每个群、每件事今天上次读到的，和正在读的。群顶部等不起，先用上次的。 */
  private readonly last = new Map<string, { date: string; used: Used | null }>()
  private readonly reading = new Map<string, Promise<Used | null>>()
  constructor(private readonly options: {
    store: ProjectStore
    now(): number
    /** 读不到就给 null，绝不能给 0。 */
    usage(group: string, task?: string): Promise<Used | null>
    /** 读完以后，到没到线和刚才给他看的不一样，请界面重新取。 */
    changed(group: string): void
  }) {}

  async allow(group: string, task: Task | undefined, what: Doing): Promise<Allowed> {
    if (!starts[what]) return { state: 'ok' }
    // 没填上限就不去读用量：读一次可能要几秒，不能让每句话都等。
    const settings = await this.options.store.read(group, 'settings')
    if (settings.state !== 'ok' || !settings.value.limits) { this.held.delete(group); return { state: 'ok' } }
    const used = await this.used(group, task?.id), hit = this.judge(settings.value, used, task?.id), held = this.blocked(group), id = idOf(task)
    const passed = hit?.kind === 'unread' && this.pass(group, task, what)
    if (!hit || passed) {
      // 一天的没到线，就什么都没挡着了；一件事的没到线，只说明那一件。
      if (held && (held.id === id || !hit && held.kind !== 'task')) this.held.delete(group)
      return { state: 'ok' }
    }
    // 都是同一条线挡住的，卡上留着他自己的那句：后台的事随时会来，换掉了他再点「这次继续」，放行的就不是他那句。
    if (hit.kind === 'task' || held?.kind !== hit.kind || his.includes(what) || !his.includes(held.what))
      this.held.set(group, { date: this.today(), kind: hit.kind, what, ...(id !== undefined && { id }), ...(task?.title !== undefined && { title: task.title }) })
    return { state: 'blocked', kind: hit.kind, why: why[hit.kind] }
  }

  /** 群顶部的别的几样都和它一起等，所以没填上限的不等，填了的最多等一秒：先交上次读到的，读完有变化再请界面重取。 */
  async view(group: string): Promise<LimitsView> {
    const settings = await this.options.store.read(group, 'settings'), held = this.blocked(group)
    // 设置读坏了就不限，由出错的提示说明。没填上限时，读不到用量也不拦。
    const value = settings.state === 'ok' ? settings.value : undefined
    /** 还没读完和读不到是两回事：没读完就写读不到，会闪一张假的卡，还多提醒他一次。 */
    const judge = (used: Used | null | undefined) => value && used !== undefined ? this.judge(value, used, held?.id, held) : undefined
    const used = await this.glance(group, held?.id, value?.limits ? 1000 : 0, used => used === undefined ? '还没读完' : judge(used)?.kind), hit = judge(used)
    const day = middle(used?.days), task = middle(used?.tasks), pass = this.passes.get(group)
    return { ...value?.limits, used: used?.day ?? null, ...(value?.limits && !used && { missed: true as const }), ...(day !== undefined && task !== undefined && { usual: { day, task } }),
      ...(hit && { hit: { ...hit, ...(held?.title !== undefined && (hit.kind === 'task' ? { title: held.title } : { held: held.title })),
        ...(hit.kind === 'unread' && !held && { idle: true as const }),
        ...(hit.kind === 'unread' && pass && !pass.used && { go: !pass.first ? 'next' as const : his.includes(pass.first.what) ? 'again' as const : 'on' as const }) } }) }
  }

  /** 填了立即按新数算：改过的那一格，今天加过的作废。 */
  async set(group: string, { day, task }: { day?: number; task?: number }): Promise<ProjectAnswer> {
    if ([day, task].some(value => value !== undefined && !(Number.isSafeInteger(value) && value > 0))) return { state: 'failed', why: '填一个大于 0 的数，或者空着。' }
    return this.change(group, settings => {
      const extra = extraOn(settings, this.today()), before = settings.limits
      settings.limits = { ...(day !== undefined && { day }), ...(task !== undefined && { task }) }
      if (day === undefined && task === undefined) delete settings.limits
      delete settings.extra
      if (extra) settings.extra = { day: { date: extra.day!.date, tokens: before?.day === day ? extra.day!.tokens : 0 }, ...(before?.task === task && extra.tasks && { tasks: extra.tasks }) }
    })
  }

  /**
   * 他在到线的卡上点的：今天再加多少，0 是今天先停；读不到用量时大于 0 就是这次继续。
   * 只按那张卡写的那一件算；现在的情形和那张卡对不上，什么都不存，请他再看。
   */
  async more(group: string, card: LimitCard, tokens: number): Promise<ProjectAnswer> {
    if (!Number.isSafeInteger(tokens) || tokens < 0) return { state: 'failed', why: '填一个大于 0 的数，或者空着。' }
    const used = await this.used(group, card.task)
    let stale = false
    const saved = await this.change(group, settings => {
      const held = this.blocked(group), hit = this.judge(settings, used, card.task, held)
      if (!hit || hit.digest !== card.digest) { stale = true; return }
      const date = this.today(), extra: Extra = extraOn(settings, date) ?? { day: { date, tokens: 0 } }
      const put = extra.put?.filter(item => item !== place(hit)) ?? []
      const goOn = hit.kind === 'unread' && tokens > 0
      // 自动开工挡住了不补跑，留给它就没人来用，当成没写是哪件。
      if (goOn) this.passes.set(group, held && held.what !== 'auto' ? { first: held } : {})
      // 放行只记在内存里；先点过「今天先停」的，才要把停下的记号去掉。
      if (goOn && !hit.put) return
      settings.extra = extra
      if (!tokens) { extra.put = [...put, place(hit)]; return }
      if (put.length) extra.put = put
      else delete extra.put
      if (goOn) return
      // 到线时已经超出一些，从现在用到的地方往上加，不然加了还是到线。
      const more = Math.max(hit.used, hit.max) + tokens
      if (hit.kind === 'day') extra.day!.tokens = more - settings.limits!.day!
      else extra.tasks = { ...extra.tasks, [hit.task!]: more - settings.limits!.task! }
    })
    return stale ? { state: 'changed' } : saved
  }

  private today() { return dayKeyOf(new Date(this.options.now())) }
  private blocked(group: string) { const held = this.held.get(group); return held?.date === this.today() ? held : undefined }

  private async used(group: string, task?: string) {
    const read = await this.options.usage(group, task).catch(() => null), date = this.today()
    const used = read && dayKeyOf(new Date(read.at)) === date ? read : null
    if (used) this.passes.delete(group)
    this.last.set(group + '\0' + (task ?? ''), { date, used })
    return used
  }

  /**
   * 最多等 wait 毫秒。没读完的先交今天上次读到的，还没读到过就是 undefined。
   * 读完以后，kind 说的情形和刚才交出去的不一样才请界面重取：用量一直在变，数变了就叫会没完没了。
   */
  private async glance(group: string, task: string | undefined, wait: number, kind: (used: Used | null | undefined) => string | undefined) {
    const id = group + '\0' + (task ?? ''), late = Promise.withResolvers<'late'>(), timer = setTimeout(late.resolve, wait, 'late')
    const going = this.reading.get(id) ?? this.used(group, task).finally(() => this.reading.delete(id))
    this.reading.set(id, going)
    const read = await Promise.race([going, late.promise])
    clearTimeout(timer)
    if (read !== 'late') return read
    const last = this.last.get(id), before = last?.date === this.today() ? last.used : undefined
    void going.then(used => { if (kind(used) !== kind(before)) this.options.changed(group) })
    return before
  }

  /** 到线没有。held 只有给他看卡、收他点的那一下时才传。 */
  private judge(settings: ProjectSettings, used: Used | null, task?: string, held?: Held): Hit | undefined {
    const { limits } = settings, date = this.today(), extra = extraOn(settings, date)
    if (!limits) return
    const found = (hit: Pick<Hit, 'kind' | 'used' | 'max' | 'task'>): Hit => {
      const shown = { ...hit, ...(extra?.put?.includes(place(hit)) && { put: true as const }) }
      // 读不到用量时，他点的「这次继续」就是放行挡住的那件，换了一件要重新看；别的卡上它只是说明，加多少和它无关。
      return { ...shown, digest: digestOf({ date, ...shown, ...(hit.kind === 'unread' && { held }) }) }
    }
    if (!used) return found({ kind: 'unread', used: 0, max: limits.day ?? limits.task ?? 0 })
    const day = (limits.day ?? Infinity) + (extra?.day?.tokens ?? 0)
    if (used.day >= day) return found({ kind: 'day', used: used.day, max: day })
    const most = task === undefined ? Infinity : (limits.task ?? Infinity) + (extra?.tasks?.[task] ?? 0), spent = used.task ?? 0
    if (spent >= most) return found({ kind: 'task', used: spent, max: most, task: task! })
  }

  /** 他点的「这次继续」还能不能用在这一步上：先只给卡上写的那一件，用掉以后只跟着放行它引出来的。 */
  private pass(group: string, task: Task | undefined, what: Doing) {
    const pass = this.passes.get(group)
    // 自动开工不是他点的，不能占掉他这一次。
    if (!pass || what === 'auto') return false
    if (pass.used) return follows.includes(what) && pass.task === task?.id
    // 卡上没写是哪件，就等他自己的下一句；写的是他自己的话，后台的事先来也不给。
    if (pass.first && pass.first.id !== idOf(task) || !his.includes(what) && (!pass.first || his.includes(pass.first.what))) return false
    pass.used = true
    if (task?.id !== undefined) pass.task = task.id
    return true
  }

  private async change(group: string, change: (settings: ProjectSettings) => void): Promise<ProjectAnswer> {
    try {
      const saved = await this.options.store.update(group, 'settings', change)
      return saved.state === 'ok' ? { state: 'ok' } : { state: 'failed', why: `${saved.what}读不出来，没有存上。` }
    } catch { return { state: 'failed', why: '没存上，再试一次。' } }
  }
}
