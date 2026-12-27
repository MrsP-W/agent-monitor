import { compareLatestOrder, compareWaitingOrder } from '../../../shared/waiting-order.ts'
import { mainSessionCounts, type MonitorAgent, type MonitorSession } from '../monitor/model.ts'

/** 一家助手里最要紧的那条等待或出错：共几条、是哪个会话、从什么时候起。标题和时间取自同一条。 */
export interface DispatchNotice {
  readonly count: number
  /** 会话的稳定编号，同一个会话每次算出来都一样。 */
  readonly sessionId: string
  /** 对应卡点或报错项的唯一编号，点击时精准定位同一条。 */
  readonly targetKey?: string
  readonly title: string
  /** 有同名会话时，它什么时候开始。和名字分开放：放不下时只截名字。 */
  readonly started?: string
  /** 毫秒时间戳；日志没记时间时为 null，界面不写几点和多久。 */
  readonly since: number | null
}

/** 等待的一条还带着它自己的类型文案（等你批准、等你选择……）。 */
export type DispatchWait = DispatchNotice & { readonly label: string }

/** 调度中心的一道波形对应的一家助手。 */
export interface DispatchSource {
  readonly agent: MonitorAgent
  readonly name: string
  /** 这一家的会话数，不含子任务，和顶部的数一致。 */
  readonly count: number
  /** 正在运行的数量，含没关联到会话的进程。波形起伏按它画。 */
  readonly active: number
  /** 其中没关联到会话的进程数。它们不在会话总数里，读数要分开写。 */
  readonly loose: number
  /** 最近一次有记录的时刻，没有为 null。待命时写出来。 */
  readonly last: number | null
  readonly waiting?: DispatchWait
  readonly error?: DispatchNotice
}

/** 一条最近的执行记录。 */
export interface DispatchEvent {
  readonly key: string
  readonly at: number
  /** 属于第几家（sources 的下标）。 */
  readonly source: number
  readonly text: string
  readonly status: 'error' | 'running' | 'done'
}

export interface DispatchModel {
  readonly sources: readonly DispatchSource[]
  /** 没关联到会话的中台请求：不属于任何一家，只在“全部”视图里算。 */
  readonly unlinked?: Omit<DispatchWait, 'sessionId'>
  readonly events: readonly DispatchEvent[]
  /** 近 30 分钟的记录总数，可能多于 events。 */
  readonly eventCount: number
  /** 会话总数，不含子任务。 */
  readonly sessions: number
  /** 子代理的会话数。 */
  readonly subtasks: number
  readonly active: number
  /** 当前选中的会话属于第几家，没有为 -1。 */
  readonly focused: number
  /** 筛选和搜索的范围。范围变了的那一轮只更新基线，不冒尖峰。 */
  readonly scope: string
  /** 全部已启用来源里刚发生的记录，用来认出新记录；shown 为假的被筛选挡住，不冒尖峰。 */
  readonly fresh: readonly (DispatchEvent & { readonly shown: boolean })[]
  /** 全部已启用来源的会话输出计数：会话编号 → [第几家, 累计次数, 当前筛选下是否显示]。没有输出的记 0。 */
  readonly live: ReadonlyMap<string, readonly [number, number, boolean]>
}

export interface DispatchInput {
  readonly order: readonly MonitorAgent[]
  readonly names: Readonly<Record<MonitorAgent, string>>
  /** 全部已启用来源的会话，用来数每家的总数、维护“已见”基线。 */
  readonly catalog: readonly MonitorSession[]
  /** catalog 里每家有几个会话，不含子代理。清单没变时用上次数好的；不传就现数。 */
  readonly counts?: Readonly<Record<MonitorAgent, number>>
  /** 当前筛选下显示的会话，等待、出错和尖峰只看这些。 */
  readonly sessions: readonly MonitorSession[]
  /** 会话显示用的标题，要已经脱敏。不传时用日志里的标题。 */
  readonly title?: (session: MonitorSession) => string
  /** 有几个同名会话时，各自什么时候开始。名字太长只截名字，不截它。 */
  readonly started?: (session: MonitorSession) => string | undefined
  readonly running: Readonly<Record<MonitorAgent, number>>
  /** 每家没关联到会话的运行进程数。 */
  readonly loose?: Readonly<Partial<Record<MonitorAgent, number>>>
  /** 每家最近一次有记录的时刻。 */
  readonly last?: Readonly<Partial<Record<MonitorAgent, number>>>
  readonly active: number
  readonly errored: readonly { readonly session: MonitorSession; readonly since: number | null; readonly key?: string }[]
  /** 每条等待带自己的类型文案；没关联会话的带自己的标题；key 为卡点唯一编号。 */
  readonly waiting: readonly { readonly key?: string; readonly session?: MonitorSession | undefined; readonly at: number | null; readonly label: string; readonly title?: string }[]
  /** 是否把没关联会话的等待算进来：只有“全部”视图算。 */
  readonly unlinked?: boolean
  readonly events: readonly DispatchEvent[]
  readonly eventCount: number
  readonly fresh?: DispatchModel['fresh']
  readonly scope?: string
  readonly focused?: MonitorAgent | undefined
}

const TITLE_MAX = 18

/** 会话标题压成一行，太长截断。 */
export function shortTitle(title: string): string {
  const line = title.replace(/\s+/gu, ' ').trim()
  return line.length > TITLE_MAX ? line.slice(0, TITLE_MAX - 1) + '…' : line
}

/** 等得最久的排前面，没记时间的排最后，同一时刻按固定标识排。 */
export function bySince(
  a: { readonly since: number | null; readonly targetKey?: string; readonly sessionId?: string },
  b: { readonly since: number | null; readonly targetKey?: string; readonly sessionId?: string },
): number {
  return compareWaitingOrder(
    { at: a.since, key: a.targetKey ?? a.sessionId ?? '' },
    { at: b.since, key: b.targetKey ?? b.sessionId ?? '' },
  )
}

/** 最新的排前面，没记时间的排最后，同一时刻按固定标识排（用于出错归并）。 */
export function byLatest(
  a: { readonly since: number | null; readonly targetKey?: string; readonly sessionId?: string },
  b: { readonly since: number | null; readonly targetKey?: string; readonly sessionId?: string },
): number {
  return compareLatestOrder(
    { at: a.since, key: a.targetKey ?? a.sessionId ?? '' },
    { at: b.since, key: b.targetKey ?? b.sessionId ?? '' },
  )
}

/** 多条里挑最早的一条：等得最久的最该先处理。 */
function earliest<T>(items: readonly T[], since: (item: T) => number | null, keyOf: (item: T) => string): T | undefined {
  let first: T | undefined
  for (const item of items) {
    if (first === undefined || compareWaitingOrder({ at: since(item), key: keyOf(item) }, { at: since(first), key: keyOf(first) }) < 0) first = item
  }
  return first
}

/** 多条里挑最新的一条：出错按最新优先展示。 */
function latest<T>(items: readonly T[], since: (item: T) => number | null, keyOf: (item: T) => string): T | undefined {
  let first: T | undefined
  for (const item of items) {
    if (first === undefined || compareLatestOrder({ at: since(item), key: keyOf(item) }, { at: since(first), key: keyOf(first) }) < 0) first = item
  }
  return first
}

/**
 * 从「等你处理」的同一份清单里取出当前出错的会话：只要错误项，正在运行的不算，每个会话取最新一条。
 * 错误没有可靠时间时 since 为 null。
 */
export function erroredSessions<S extends { readonly id: string }>(
  issues: readonly { readonly session: S; readonly issue: { readonly id?: string | undefined; readonly stepId?: string | undefined; readonly kind: string; readonly at: number; readonly timeRecorded?: boolean | undefined } }[],
  running: ReadonlySet<string>,
): { session: S; since: number | null; key?: string }[] {
  const best = new Map<string, { session: S; since: number | null; key: string }>()
  for (const { session, issue } of issues) {
    if (issue.kind !== 'error' || running.has(session.id)) continue
    const since = issue.timeRecorded === false || !(issue.at > 0) ? null : issue.at
    const key = issue.id ?? issue.stepId ?? String(issue.at)
    const prior = best.get(session.id)
    if (!prior || compareLatestOrder({ at: since, key }, { at: prior.since, key: prior.key }) < 0) {
      best.set(session.id, { session, since, key })
    }
  }
  return [...best.values()].map(({ session, since, key }) => ({ session, since, key }))
}

/** 把会话、运行清单、卡点和最近记录整理成调度中心要画的数据。 */
export function dispatchModel(input: DispatchInput): DispatchModel {
  const shown = new Set(input.sessions.map(session => session.id)), counts = input.counts ?? mainSessionCounts(input.catalog)
  const name = (session: MonitorSession) => {
    const started = input.started?.(session)
    return { title: shortTitle(input.title ? input.title(session) : session.title), ...(started && { started }) }
  }
  const sources = input.order.map((agent): DispatchSource => {
    const waits = input.waiting.flatMap(point => point.session && point.session.agent === agent && shown.has(point.session.id) ? [{ ...point, session: point.session }] : [])
    const wait = earliest(waits, point => point.at, point => point.key ?? point.session.id)
    const errors = input.errored.filter(item => item.session.agent === agent && shown.has(item.session.id))
    const error = latest(errors, item => item.since, item => 'error:' + item.session.id + ':' + (item.key ?? ''))
    return {
      agent, name: input.names[agent],
      count: counts[agent], active: input.running[agent], last: input.last?.[agent] ?? null,
      loose: Math.min(input.running[agent], input.loose?.[agent] ?? 0),
      ...(wait && { waiting: { count: waits.length, sessionId: wait.session.id, ...(wait.key !== undefined && { targetKey: wait.key }), ...name(wait.session), since: wait.at, label: wait.label } }),
      ...(error && { error: { count: errors.length, sessionId: error.session.id, ...(error.key !== undefined && { targetKey: error.key }), ...name(error.session), since: error.since } }),
    }
  })
  const orphans = input.unlinked ? input.waiting.filter(point => !point.session) : []
  const orphan = earliest(orphans, point => point.at, point => point.key ?? point.title ?? '')
  const live = new Map<string, readonly [number, number, boolean]>()
  for (const session of input.catalog) live.set(session.id, [input.order.indexOf(session.agent), session.liveActivityCount ?? 0, shown.has(session.id)])
  const sessions = input.order.reduce((n, agent) => n + counts[agent], 0)
  return { sources, events: input.events, eventCount: input.eventCount, sessions, subtasks: input.catalog.length - sessions, active: input.active,
    ...(orphan && { unlinked: { count: orphans.length, ...(orphan.key !== undefined && { targetKey: orphan.key }), title: shortTitle(orphan.title ?? ''), since: orphan.at, label: orphan.label } }),
    focused: input.focused ? input.order.indexOf(input.focused) : -1, scope: input.scope ?? '',
    fresh: input.fresh ?? input.events.map(event => ({ ...event, shown: true })), live }
}

/** 画出来的内容：两份数据画面一样时签名相同，用来跳过重复重画。记录的文字后补全了也算变。 */
export function dispatchSignature(model: DispatchModel): string {
  return JSON.stringify([model.sources, model.unlinked ?? 0, model.events.map(event => [event.key, event.text]), model.eventCount, model.sessions, model.subtasks, model.active, model.focused])
}

/** 只用来认新记录的部分：输出计数和刚发生的记录。画面不直接画它，减少动态效果时不看。 */
export function dispatchActivity(model: DispatchModel): string {
  return JSON.stringify([model.scope, model.fresh.map(event => [event.key, event.shown]), [...model.live]])
}
