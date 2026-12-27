/** 统一排序键：记录事件开始时间（未知用 null/undefined/<=0 表示）与稳定唯一标识。 */
export interface OrderedItem {
  readonly at?: number | null | undefined
  readonly key: string
}

function validAt(at: number | null | undefined): number | null {
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null
}

function compareKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 待处理事项统一排序：等得最久的在前，时间不明的排最后，同一时刻按固定标识排序。
 */
export function compareWaitingOrder(a: OrderedItem, b: OrderedItem): number {
  const ta = validAt(a.at)
  const tb = validAt(b.at)
  if (ta !== null && tb !== null && ta !== tb) return ta - tb
  if (ta !== null && tb === null) return -1
  if (ta === null && tb !== null) return 1
  return compareKey(a.key, b.key)
}

/**
 * 出错事项统一排序：最新出错的在前，时间不明的排最后，同一时刻按固定标识排序。
 */
export function compareLatestOrder(a: OrderedItem, b: OrderedItem): number {
  const ta = validAt(a.at)
  const tb = validAt(b.at)
  if (ta !== null && tb !== null && ta !== tb) return tb - ta
  if (ta !== null && tb === null) return -1
  if (ta === null && tb !== null) return 1
  return compareKey(a.key, b.key)
}
