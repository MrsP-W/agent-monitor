/** 浮标上除 Claude 以外、会收到活的两家。 */
export type FloatHelper = 'codex' | 'antigravity'
export type FloatApp = FloatHelper | 'claude'
/** 各家手上的活的编号。 */
export type FloatWork = Record<FloatHelper, number[]>
/** 同一件活来回两封信编号相同，back 为 true 是交回来的。 */
export interface FloatLetter { id: number; to: FloatHelper; back: boolean }
export interface FloatView {
  work: FloatWork
  /** Claude 有对话正在干活。 */
  claude: boolean
  waiting: number
  letters: FloatLetter[]
  /** 锁屏、休眠着：没飞完的都收掉，图标也不呼吸。 */
  stop?: true
  /** 两边够不够信封飞出去；贴着屏幕边时只走里侧。 */
  room: { left: boolean; right: boolean }
}
export interface FloatBridge {
  onView(listener: (view: FloatView) => void): void
  /** 鼠标是不是在浮标上，不在时点击要落到后面的窗口。 */
  over(inside: boolean): void
  /** drop 是抓住了没拖动就松手，不算挪过。 */
  drag(phase: 'start' | 'move' | 'end' | 'drop'): void
  /** 点图标打开那一家；waiting 是点 Claude 角上的红点。 */
  press(item: FloatApp | 'waiting'): void
  /** 右键，或点 Codex、Antigravity 角上的数字：列出手上的活。在图标上就带上是哪一家。 */
  menu(item?: FloatApp): void
}
