import { useSyncExternalStore } from 'react'
import { dailyAgents, dailyFamilies, type DailyBridge, type DailyChoice, type DailyFamily, type DailyLines, type DailyPlan } from '../../shared/daily-plan.ts'

export interface DailyState {
  /** 要不要他处理；null 表示这台机器上没有今日分工，页面不出现。 */
  need: boolean | null
  plan: DailyPlan | null
  /** saving 正在提交；refreshing 已经生效，正在读最新额度。 */
  phase: 'idle' | 'saving' | 'refreshing'
  loading: boolean
  readError: boolean
  /** stale 计划在别处变过；failed 没提交成。 */
  feedback: 'stale' | 'failed' | null
  /** null 不在调整；否则只存他真正改过的几家。 */
  editing: DailyLines | null
}

/** 今日分工的全部状态。放在页面外面：换页签、换页、查询偶尔失败，都不丢他正在调的数，提交也不会漏掉收尾。 */
export class DailyStore {
  private state: DailyState = { need: null, plan: null, phase: 'idle', loading: true, readError: false, feedback: null, editing: null }
  private readonly listeners = new Set<() => void>()
  private needSeq = 0
  private readSeq = 0
  /** 早于这个序号的读取都是提交之前或更旧的，结果不用。 */
  private oldest = 0
  private viewers = 0
  /** 刚换过安排：这次没读到额度也留着页面，好接着改。 */
  private arranging = false

  constructor(private readonly bridge: DailyBridge) {}

  readonly get = () => this.state
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(change: Partial<DailyState>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener()
  }

  /** 页面打开着；返回关闭时要调的。 */
  readonly watch = () => {
    this.viewers++
    void this.load()
    return () => { this.viewers-- }
  }

  /** 问一次要不要他处理。认出来以后，偶尔一次没问到不算没有。 */
  readonly recheck = async () => {
    const seq = ++this.needSeq, need = await this.bridge.need().catch(() => null)
    if (seq !== this.needSeq) return
    const changed = need !== null && this.state.need !== null && need !== this.state.need
    if (need !== null && need !== this.state.need) this.set({ need })
    // 对话里同意了、三家都到线了或计划过期了，开着的页面跟着更新。
    const over = Object.values(this.state.plan?.modes ?? {}).some(({ until }) => until !== null && until * 1000 <= Date.now())
    const expired = this.expire() || over // 停用这类安排到点了，也要换成新的
    if (this.viewers > 0 && this.state.phase === 'idle' && (changed || expired)) void this.load()
  }

  /** 过了截止时间的计划不能再点。 */
  private expire() {
    const { plan, phase } = this.state
    if (!plan || phase !== 'idle' || plan.end * 1000 > Date.now()) return false
    this.set({ plan: null, editing: null, loading: true, readError: false, feedback: null })
    return true
  }

  readonly load = async () => {
    this.expire()
    const seq = ++this.readSeq
    if (!this.state.plan) this.set({ loading: true, readError: false })
    const read = await this.bridge.read().catch(() => null)
    if (seq < this.oldest) return
    const { phase, editing, plan } = this.state
    // 过了截止时间的不用；正在调的时候没给编号，当没读到，原来的计划和调的数都留着。
    const next = read && read.end * 1000 > Date.now() && (read.id !== null || !editing) ? read : null, refreshed = phase === 'refreshing' && { phase: 'idle' as const }
    if (!next) {
      // 刚提交过的，旧内容还写着等他同意，不能留。
      this.set({ loading: false, readError: true, ...refreshed, ...(refreshed && !this.arranging && { plan: null }) })
      return
    }
    this.oldest = seq
    this.arranging = false
    // 换了计划也留着他调的数，只提醒他看一眼：恢复一家的读数也会换编号，不能因此清掉。
    const moved = editing !== null && next.id !== plan?.id
    this.set({ plan: next, loading: false, readError: false, ...refreshed,
      ...(editing && { editing: kept(editing, next) }), ...(moved && { feedback: 'stale' }) })
  }

  readonly edit = (on: boolean) => this.set({ editing: on ? {} : null, feedback: null })

  /** 今天多用或少用几个百分点。 */
  readonly step = (agent: keyof DailyLines, more: number) => {
    const { plan, editing } = this.state, item = plan?.agents[agent].plan
    if (!editing || !item) return
    const line = Math.max(0, Math.min(item.start, Math.min(editing[agent] ?? item.line, item.start) - more))
    this.set({ editing: kept({ ...editing, [agent]: line }, plan) })
  }

  /** 定某一家怎么用，马上生效。上一次还在读额度时也能接着点。 */
  readonly arrange = async (family: DailyFamily, choice: DailyChoice) => {
    const { plan, editing, phase } = this.state
    if (!plan?.modes || editing || phase === 'saving') return
    this.set({ phase: 'saving', feedback: null })
    const result = await this.bridge.arrange(family, choice).catch(() => null)
    this.oldest = this.readSeq + 1
    const current = this.state.plan
    if (!result?.ok || !current) this.set({ phase: 'idle', feedback: 'failed' })
    else {
      this.arranging = true
      this.set({ phase: 'refreshing', plan: arranged(current, family, choice) })
    }
    await this.load()
    void this.recheck()
  }

  /** 同意，或带着改动同意。 */
  readonly agree = async () => {
    const { plan, editing, phase } = this.state
    if (!plan?.id || phase !== 'idle') return
    if (this.expire()) { void this.load(); return }
    const lines = editing ?? {}
    if (!complete(plan, lines)) return
    if (plan.agreed && !Object.keys(lines).length) { this.edit(false); return }
    this.set({ phase: 'saving', feedback: null })
    const result = await this.bridge.agree(plan.id, lines).catch(() => null)
    if (!result) { this.set({ phase: 'idle', feedback: 'failed' }); return }
    this.oldest = this.readSeq + 1
    this.arranging = false
    // 没认的那份已经作废，不能留着再点；认了的先换成刚定的线，额度随后重读。
    this.set(result.ok ? { phase: 'refreshing', plan: applied(plan, lines), editing: null, feedback: null }
      : { phase: 'idle', plan: null, loading: true, feedback: 'stale' })
    void this.recheck()
    await this.load()
    // 有没有都到线，要等读完额度才知道。
    if (result.ok) void this.recheck()
  }
}

/** 先按他点的显示：主力只有一家，原来的回到照常。 */
function arranged(plan: DailyPlan, family: DailyFamily, choice: DailyChoice): DailyPlan {
  if (!plan.modes) return plan
  const modes = { ...plan.modes, [family]: choice }
  for (const other of dailyFamilies) {
    if (choice.mode === 'main' && other !== family && modes[other].mode === 'main') modes[other] = { mode: 'normal', until: null, reset: false }
  }
  return { ...plan, modes }
}

function applied(plan: DailyPlan, lines: DailyLines): DailyPlan {
  const agents = { ...plan.agents }
  for (const agent of dailyAgents) {
    const line = lines[agent], state = agents[agent]
    if (line !== undefined && state.plan) agents[agent] = { ...state, plan: { ...state.plan, line } }
  }
  return { ...plan, agreed: true, agents }
}

/** 改过的几家这次都读到了线和余量，才能提交；缺一家就等它回来，不悄悄少交。 */
export const complete = (plan: DailyPlan, lines: DailyLines) => dailyAgents.every(agent => lines[agent] === undefined || (plan.agents[agent].plan !== null && plan.agents[agent].left !== null))

/** 只留和现在的计划不一样的；今天本来就不能用的，少用不算改。 */
function kept(lines: DailyLines, plan: DailyPlan): DailyLines {
  return Object.fromEntries(dailyAgents.flatMap(agent => {
    const line = lines[agent], item = plan.agents[agent].plan
    if (line === undefined) return []
    if (!item) return [[agent, line]] // 这次没读到它的线，先留着
    const next = Math.min(line, item.start)
    return next === item.line || (next >= item.start && item.line >= item.start) ? [] : [[agent, next]]
  }))
}

const stores = new WeakMap<DailyBridge, DailyStore>()
export function dailyStore(bridge: DailyBridge): DailyStore {
  let store = stores.get(bridge)
  if (!store) stores.set(bridge, store = new DailyStore(bridge))
  return store
}

const nothing = () => () => {}, none = () => null
export function useDaily(bridge: DailyBridge | undefined): DailyState | null {
  const store = bridge && dailyStore(bridge)
  return useSyncExternalStore<DailyState | null>(store?.subscribe ?? nothing, store?.get ?? none)
}
