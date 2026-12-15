/** 窗口可见的待办卡。选项顺序与中转服务一致。 */
export interface AutoloopCard {
  /** 中转服务分配的卡号。 */
  readonly id: number
  readonly version: number
  /** 主进程计算的不可变内容摘要，窗口确认时原样传回。 */
  readonly digest: string
  /** 创建时间的毫秒时间戳，未知时仅允许从总览回答。 */
  readonly createdAt: number | null
  readonly kind: 'ask' | 'notice'
  readonly title: string
  readonly text: string
  /** 题干或选项只剩展示预览，无法进行全文判敏。 */
  readonly incompleteQuestion?: true
  /** 通知卡的选项为空。 */
  readonly options: readonly string[]
  /** 推荐选项的索引。 */
  readonly recommend: number | null
}
/** 能核对回答的已结束卡。字段不完整时省略该条。 */
export interface AutoloopDecision {
  readonly id: number
  readonly digest: string
  readonly version: number
  readonly choice: number | null
  readonly answer: string | null
  readonly byOwner: boolean
  readonly acknowledged: boolean
}
/** 服务在线时按卡号倒序返回待办卡，离线时 serviceId 为 null。 */
export interface AutoloopSnapshot { readonly unconfigured?: true; readonly serviceId: string | null; readonly running: boolean; readonly cards: readonly AutoloopCard[]; readonly recentCards?: readonly AutoloopDecision[] }
/** stale 表示确认的服务或卡片有变，unknown 表示回答可能已送达，需要刷新核对。 */
export type AutoloopAnswerResult = { readonly ok: true }
  | { readonly ok: false; readonly reason: 'answered' | 'stale' | 'unknown' | 'network' | 'offline' | 'rejected' | 'invalid' | 'unavailable'; readonly message?: string }
/** 暴露给窗口的 `window.dshDesktop.generationMonitor.autoloop`。 */
export interface AutoloopBridge {
  /** 传入 true 会等主进程完成一次新的读取，用于核对可能已送达的回答。 */
  get(refresh?: boolean): Promise<AutoloopSnapshot | null>
  /** 同时支持选项及补充文字，必须传回打开确认框时的服务标识、卡片版本与内容摘要。 */
  answer(id: number, choice: number | undefined, text: string | undefined, serviceId: string, version: number, digest: string): Promise<AutoloopAnswerResult>
  /** 快照变化时推送，返回取消订阅函数。 */
  subscribe(listener: (snapshot: AutoloopSnapshot) => void): () => void
  /** 点击通知或菜单卡片时推送卡号，返回取消订阅函数。 */
  onFocus(listener: (id: number) => void): () => void
}
