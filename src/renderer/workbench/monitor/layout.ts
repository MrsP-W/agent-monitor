/**
 * 总览页四块（侧栏、对话、调度中心、事件）的尺寸。
 * 侧栏按像素记；对话列宽和调度中心高按所占比例记，窗口放大缩小时比例跟着走。
 */
export type PaneLayout = { rail: number; chat: number; ops: number }
export type PaneKey = keyof PaneLayout
/** 一条分隔当前的位置和能拖到的两头，单位都是像素。 */
export type PaneFit = { value: number; min: number; max: number }

export const DEFAULT_LAYOUT: PaneLayout = { rail: 220, chat: 1.07 / 2.07, ops: 0.55 }
export const LAYOUT_KEY = 'dsh-monitor-layout'

/** 每块最小留多大；拖到这里就停。 */
export const PANE_MIN = { rail: 180, main: 520, chat: 320, side: 280, ops: 160, events: 140 } as const
const RAIL_MAX = 380
/** 外壳左右内边距加侧栏与主区之间的间隔；总览四块之间的间隔。和样式表里的数值一致。 */
export const BOARD_GAP = 14
export const SHELL_CHROME = 3 * BOARD_GAP
/** 方向键每按一次移动的距离。 */
export const PANE_STEP = 16

/** 把一块收进两边都留得下最小尺寸的范围；地方不够放两个最小尺寸时，按两个最小尺寸的比例分。 */
export function fitPane(size: number, room: number, min: number, otherMin: number, ceiling = Infinity): PaneFit {
  if (!(room > 0)) return { value: Math.round(size), min: 0, max: Math.round(size) }
  const tight = room < min + otherMin
  const low = tight ? room * min / (min + otherMin) : min
  const high = Math.max(low, Math.min(ceiling, tight ? low : room - otherMin))
  return { value: Math.round(Math.min(high, Math.max(low, size))), min: Math.round(low), max: Math.round(high) }
}

export type PaneBox = { shell: number; boardWidth: number; boardHeight: number }

/** 按当前窗口把存下的尺寸收紧成实际要用的像素。某一项量不到（为 0）时，那一项原样返回。 */
export function fitLayout(saved: PaneLayout, box: PaneBox): Record<PaneKey, PaneFit> {
  const columns = box.boardWidth - BOARD_GAP
  const rows = box.boardHeight - BOARD_GAP
  return {
    rail: fitPane(saved.rail, box.shell - SHELL_CHROME, PANE_MIN.rail, PANE_MIN.main, RAIL_MAX),
    chat: fitPane(saved.chat * Math.max(0, columns), columns, PANE_MIN.chat, PANE_MIN.side),
    ops: fitPane(saved.ops * Math.max(0, rows), rows, PANE_MIN.ops, PANE_MIN.events),
  }
}

/** 把拖到的像素位置换成要存的值。 */
export function resizePane(saved: PaneLayout, key: PaneKey, px: number, box: PaneBox): PaneLayout {
  const fit = fitLayout(saved, box)[key]
  const value = Math.round(Math.min(fit.max, Math.max(fit.min, px)))
  if (value === fit.value) return saved
  if (key === 'rail') return { ...saved, rail: value }
  const room = (key === 'chat' ? box.boardWidth : box.boardHeight) - BOARD_GAP
  return room > 0 ? { ...saved, [key]: value / room } : saved
}

function valid(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high
}

/** 读上次存的尺寸；没存过、存坏了或本地存储不可用时用默认值。 */
export function readLayout(): PaneLayout {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      const { rail, chat, ops } = stored as Record<string, unknown>
      return {
        rail: valid(rail, 80, 800) ? rail : DEFAULT_LAYOUT.rail,
        chat: valid(chat, 0.05, 0.95) ? chat : DEFAULT_LAYOUT.chat,
        ops: valid(ops, 0.05, 0.95) ? ops : DEFAULT_LAYOUT.ops,
      }
    }
  } catch { /* 用默认尺寸。 */ }
  return DEFAULT_LAYOUT
}

export function writeLayout(layout: PaneLayout): void {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)) } catch { /* 这次窗口里仍然有效。 */ }
}

/** 调度页群清单的宽度，按像素记；没拖过时跟着页面宽度走。 */
export const GROUPS_KEY = 'dsh-dispatch-groups'
/** 群清单和聊天之间的间隔、页面左边的留白，和样式表里的数值一致。 */
export const GROUPS_GAP = 18
export const GROUPS_INSET = 6
export function fitGroups(saved: number | undefined, page: number): PaneFit {
  const room = page - 2 * GROUPS_INSET - GROUPS_GAP
  return fitPane(saved ?? Math.min(300, Math.max(220, (page - 2 * GROUPS_INSET) * 0.27)), room, 180, 360, 480)
}
export function readGroupsWidth(): number | undefined {
  try { const stored: unknown = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? 'null'); return valid(stored, 80, 800) ? stored : undefined } catch { return undefined }
}
export function writeGroupsWidth(width: number | undefined): void {
  try { if (width === undefined) localStorage.removeItem(GROUPS_KEY); else localStorage.setItem(GROUPS_KEY, JSON.stringify(width)) } catch { /* 这次窗口里仍然有效。 */ }
}
