import { openingSentence } from '../../../shared/sentence.ts'
import type { WorkbenchKey } from '../locales/workbench.ts'

/** 调度页与立项页共用的纯文本与时间格式辅助函数。这里不碰界面，也不取数。 */

export type DispatchText = (key: WorkbenchKey, params?: Record<string, unknown>) => string
type Text = DispatchText

/**
 * 成对包着字的记号：`代码`、**粗体**、~~删除线~~，和两边是空格或标点的 _斜体_、*斜体*。
 * 夹在字母、数字、路径中间的 _ 和 * 是名字和命令的一部分，去掉就成了另一个文件。一对最多隔 300 字，免得很长的一行越找越慢。
 */
const PAIRED = /(?<!`)(`+)(?!`)(.{1,300}?)(?<!`)\1(?!`)|(?<![/\\]|\w(?=\*\*\w))\*\*(?![\s/\\])(.{0,300}?[^\s/\\、，,])\*\*(?![*/\\]|(?<=\w\*\*)\w)|~~(?!\s)(.{0,300}?\S)~~|(?<![\p{L}\p{N}_*/\\])([_*])(?![\s/\\.*_])(.{0,300}?[^\s/\\、，,*_])\5(?![\p{L}\p{N}_*/\\]|[.-]\w)/gu
const unmarked = (text: string): string => text.replace(PAIRED, (_all, _ticks, code?: string, bold?: string, struck?: string, _mark?: string, slant?: string) => code ?? unmarked((bold ?? struck ?? slant)!))
/** 一行行去掉 Markdown 记号，空行不要。整行都是记号的分隔线、代码块开头的那几个也不要。 */
const plainLines = (text: string) => text.split(/\r?\n|\r/u).map(part => unmarked(part.replace(/\p{Cc}/gu, ' ').replace(/^\s*(?:[#>]+|[-*+]|\d+[.)])\s+/u, '').replace(/^\s*(?:[*_`~\s]+$|`{3,}|~{3,})/u, '')).replace(/\s+/gu, ' ').trim()).filter(Boolean)
const opening = (line: string) => openingSentence(line, /[。！？?!；;]|\.(?=\s|$)/gu).trim()
function cut(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : text
}

/** 原话的第一句，去掉 Markdown 记号。 */
export const firstSentence = (text: string, limit = 90): string => cut(opening(plainLines(text)[0] ?? ''), limit)

/** 「gpt-6.3-astra」写成「GPT-6.3 Astra」，「claude-opus-5-5-high」写成「Claude Opus 5.5」。 */
export function modelName(id: string): string {
  const words = id.replace(/-(?:low|medium|high|xhigh|max)$/u, '').replace(/(\d)-(?=\d)/gu, '$1.').split('-').filter(Boolean)
  if (words[0] === 'gpt' && words[1]) words.splice(0, 2, `GPT-${words[1]}`)
  return words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/** 三家在页面上的顺序、名字的文案和头像里的两个字母。 */
export const dispatchAgents = ['claude', 'codex', 'antigravity'] as const
export const agentKeys = { claude: 'monitor.claude', codex: 'monitor.codex', antigravity: 'monitor.ag' } as const
export const agentInitials = { claude: 'CC', codex: 'CX', antigravity: 'AG' } as const

/** 思考强度由浅到深。 */
const effortScale = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
/** 换模型后用哪个强度：原来的还能选就留着，否则挑能选的里最接近的（一样近时取深的）；模型不分强度时为空。 */
export function keepEffort(efforts: readonly string[], prior: string): string {
  if (efforts.length === 0) return ''
  if (efforts.includes(prior)) return prior
  const at = effortScale.indexOf(prior)
  // 原来没有强度或是跟着 Claude 走的：能跟就跟，不能就从「中」找起。
  if (at < 0 && efforts.includes('default')) return 'default'
  const from = at < 0 ? 1 : at
  let best = efforts[0]!, gap = Infinity
  for (const effort of efforts) {
    const rank = effortScale.indexOf(effort)
    if (rank < 0) continue
    const far = Math.abs(rank - from)
    if (far < gap || (far === gap && rank > from)) { best = effort; gap = far }
  }
  return best
}

/** 「41 分钟」「1 小时 12 分钟」「2 天 23 小时」；正好整的只写「3 小时」「6 天」。 */
export function spanText(ms: number, t: Text): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return t('dispatch.time.under')
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return t(hours % 24 ? 'dispatch.time.days' : 'dispatch.time.wholeDays', { d: Math.floor(hours / 24), h: hours % 24 })
  return hours ? t(minutes % 60 ? 'dispatch.time.hours' : 'dispatch.time.wholeHours', { h: hours, m: minutes % 60 }) : t('dispatch.time.minutes', { m: minutes })
}

/** 清单里的时间：今天写几点几分，昨天写「昨天」，更早写日期。 */
export function dayText(at: number, now: number, t: Text): string {
  const date = new Date(at), today = new Date(now)
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000)
  return days <= 0 ? clockText(at) : days === 1 ? t('dispatch.yesterday') : t('dispatch.date', { m: date.getMonth() + 1, d: date.getDate() })
}

export function clockText(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 上下文大小：一万以上写「36.3万」，整数万不带小数；不到一万照写数字。 */
export function countText(count: number): string {
  if (count < 10_000) return String(Math.max(0, Math.round(count)))
  return `${Math.round(count / 1000) / 10}万`
}

/** 今天的只写几点几分，更早的带上日期。 */
export const stampText = (at: number, now: number, t: Text) => {
  const day = dayText(at, now, t), clock = clockText(at)
  return day === clock ? clock : `${day} ${clock}`
}

/** 哪一天的几点：今天、明天、昨天写出来，再远写日期。 */
export function whenText(at: number, now: number, t: Text): string {
  const date = new Date(at), today = new Date(now)
  const days = Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / 86_400_000)
  const day = days === 0 ? t('dispatch.auto.today') : days === 1 ? t('dispatch.auto.tomorrow') : days === -1 ? t('dispatch.yesterday') : t('dispatch.date', { m: date.getMonth() + 1, d: date.getDate() })
  return `${day} ${clockText(at)}`
}
