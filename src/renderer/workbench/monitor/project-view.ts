import type { BoardItem } from '../../../shared/dispatch.ts'

/** 总看板上「项目状态等他」的一行：没有可以直接点的回答，source 只是那个群最后一条消息，不能当成一道题。 */
export const isHead = (item: Pick<BoardItem, 'id'>) => item.id.startsWith('head:')
/** 用量按万写；不足一万的写成小数。 */
export const wanText = (tokens: number) => (Math.round(tokens / 1000) / 10).toLocaleString('zh-CN')
/** 填的「多少万」换成 token；空着是不限，写得不对是 null。 */
export function fromWan(text: string): number | undefined | null {
  const value = text.trim().replace(/[,，]/gu, '')
  if (!value) return undefined
  const n = Number(value)
  return Number.isFinite(n) && n > 0 && n <= 10_000_000 ? Math.round(n * 10_000) : null
}
