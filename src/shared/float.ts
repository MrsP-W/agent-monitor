/** 浮标上除 Claude 以外、会收到活的两家。 */
export type FloatHelper = 'codex' | 'antigravity'
/** 各家手上的活的编号。 */
export type FloatWork = Record<FloatHelper, number[]>
/** 同一件活来回两封信编号相同，back 为 true 是交回来的。 */
export interface FloatLetter { id: number; to: FloatHelper; back: boolean }
export interface FloatView {
  work: FloatWork
  waiting: number
  letters: FloatLetter[]
  /** 锁屏、休眠了：没飞完的都收掉。 */
  stop?: true
  /** 两边够不够信封飞出去；贴着屏幕边时只走里侧。 */
  room: { left: boolean; right: boolean }
}
export interface FloatBridge {
  onView(listener: (view: FloatView) => void): void
  /** 鼠标是不是在浮标上，不在时点击要落到后面的窗口。 */
  over(inside: boolean): void
  drag(phase: 'start' | 'move' | 'end'): void
  press(item: FloatHelper | 'claude'): void
  menu(): void
}
