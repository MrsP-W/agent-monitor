import type { Decision, EffectDays, EffectPassCount, EffectResult, EffectSnapshot, RecapDone, RecapTodo } from '../../../shared/dispatch.ts'
import { clockText, type DispatchText, type NativeAsk } from './dispatch-view.ts'

/** 「全部项目」看板的每日小结、决定记录和成效：把接口给的数据整理成页面要画的样子。这里不碰界面，也不取数。 */

type Text = DispatchText

/** 看板的四个视图：现在（原来的看板）、每日小结、决定记录、成效。 */
export const boardModes = ['now', 'days', 'decisions', 'effect'] as const
export type BoardMode = typeof boardModes[number]

const pad = (n: number) => String(n).padStart(2, '0')
/** 「年-月-日」，本机时间。 */
export function dayKey(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
/** 「年-月-日」那天零点（本机时间）；写得不对时为空。 */
export function dayStart(day: string): number | undefined {
  const found = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day)
  if (!found) return undefined
  const date = new Date(Number(found[1]), Number(found[2]) - 1, Number(found[3]))
  return dayKey(date.getTime()) === day ? date.getTime() : undefined
}
/** 日期标题：「今天 12月20日 周日」「昨天 12月19日 周六」「12月17日 周四」，不是今年的带上年份。 */
export function dayTitle(day: string, now: number, t: Text): string {
  const start = dayStart(day)
  if (start === undefined) return day
  const date = new Date(start), today = dayStart(dayKey(now))!
  const days = Math.round((today - start) / 86_400_000)
  const text = t(date.getFullYear() === new Date(now).getFullYear() ? 'dispatch.days.date' : 'dispatch.days.dateYear', { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() })
  const week = t('dispatch.days.weekdays').split(' ')[date.getDay()] ?? ''
  const near = days === 0 ? t('dispatch.days.today') : days === 1 ? t('dispatch.yesterday') : ''
  return [near, text, week].filter(Boolean).join(' ')
}
/** 小结里一件事的时间：就在这一天的只写几点几分，别的日子的带上日期。 */
export function whenText(at: number, day: string, t: Text): string {
  if (dayKey(at) === day) return clockText(at)
  const date = new Date(at)
  return `${t('dispatch.date', { m: date.getMonth() + 1, d: date.getDate() })} ${clockText(at)}`
}

export interface DoneGroup { readonly project: string; readonly projectName: string; readonly items: readonly RecapDone[] }
/** 做完的事按项目分组：项目按各自最新一件的先后排，组里照接口给的顺序（新的在前）。 */
export function doneGroups(done: readonly RecapDone[]): DoneGroup[] {
  const groups = new Map<string, { project: string; projectName: string; items: RecapDone[] }>()
  for (const item of done) {
    const group = groups.get(item.project)
    if (group) group.items.push(item)
    else groups.set(item.project, { project: item.project, projectName: item.projectName, items: [item] })
  }
  return [...groups.values()]
}

/** 待办各段的先后：等你拍板、卡住、你点停的、停着没做完、还在做。 */
export const todoKinds = ['ask', 'blocked', 'stopped', 'idle', 'running'] as const satisfies readonly RecapTodo['kind'][]
export type TodoRow = { readonly type: 'item'; readonly id: string; readonly at: number; readonly item: RecapTodo } | { readonly type: 'native'; readonly id: string; readonly at: number; readonly ask: NativeAsk }
export interface TodoGroup { readonly kind: RecapTodo['kind']; readonly rows: readonly TodoRow[] }
/** 待办按段排好，空的段不要。原生待决定并进「等你拍板」，和群里的问题一起按时间倒序（和「现在」同一个口径）；其余照接口给的顺序。 */
export function todoGroups(todo: readonly RecapTodo[], natives: readonly NativeAsk[] = []): TodoGroup[] {
  return todoKinds.map(kind => {
    const rows: TodoRow[] = todo.filter(item => item.kind === kind).map(item => ({ type: 'item', id: item.id, at: item.at, item }))
    if (kind === 'ask' && natives.length > 0) { rows.push(...natives.map(ask => ({ type: 'native' as const, id: ask.id, at: ask.at, ask }))); rows.sort((a, b) => b.at - a.at) }
    return { kind, rows }
  }).filter(group => group.rows.length > 0)
}

/** 搜索词：空格（全角的也算）分开，不分大小写。 */
export const searchWords = (query: string) => query.toLowerCase().split(/\s+/u).filter(Boolean)
/** 每个词都要在问题、回答、项目名或权限那一步的原文里出现；没有词时都算命中。 */
export function decisionMatches(decision: Decision, words: readonly string[]): boolean {
  if (words.length === 0) return true
  const text = [decision.question, decision.choice, decision.projectName, decision.thing?.title, decision.permit?.tool, decision.permit?.detail].filter(Boolean).join('\n').toLowerCase()
  return words.every(word => text.includes(word))
}
/** 先按项目筛，再按词搜；顺序不变。 */
export function filterDecisions(items: readonly Decision[], query: string, project?: string): Decision[] {
  const words = searchWords(query)
  return items.filter(item => (project === undefined || item.project === project) && decisionMatches(item, words))
}
/** 记录里出现过的项目，按最近定过事的先后。 */
export function decisionProjects(items: readonly Decision[]): { key: string; name: string }[] {
  const seen = new Map<string, string>()
  for (const item of items) if (!seen.has(item.project)) seen.set(item.project, item.projectName)
  return [...seen].map(([key, name]) => ({ key, name }))
}
export interface DecisionDay { readonly day: string; readonly items: readonly Decision[] }
/** 按日期分组，新的在前；同一天里也是新的在前。 */
export function decisionDays(items: readonly Decision[]): DecisionDay[] {
  const days: { day: string; items: Decision[] }[] = []
  for (const item of [...items].sort((a, b) => b.at - a.at)) {
    const day = dayKey(item.at), last = days.at(-1)
    if (last?.day === day) last.items.push(item)
    else days.push({ day, items: [item] })
  }
  return days
}
/** 问题超过三行或字数多就先收起。 */
export const longQuestion = (text: string) => text.trim().split(/\r?\n/u).length > 3 || Array.from(text).length > 120

/** 成效能看的两种天数，和并排对照的两家。 */
export const effectDays = [7, 30] as const satisfies readonly EffectDays[]
export const effectAgents = ['codex', 'antigravity'] as const
/** 件数太少时百分比会误导，不到这么多就只写件数。 */
const PERCENT_MIN = 5
/** 一次通过的百分比；件数太少时为空。没有全过不写成 100%，有过的不写成 0%。 */
export function passPercent({ passed, total }: EffectPassCount): number | undefined {
  if (total < PERCENT_MIN) return undefined
  if (passed <= 0 || passed >= total) return passed <= 0 ? 0 : 100
  return Math.min(99, Math.max(1, Math.round(passed / total * 100)))
}
/** 这段时间一件活、一次审查都没有。 */
export const effectEmpty = ({ agents, reviews, top }: EffectSnapshot) => effectAgents.every(agent => agents[agent].jobs === 0) && reviews.total === 0 && top.length === 0
/** 一次通过从哪天开始记：没有记录写从下一件活开始记，否则写那天（不是今年带年份）。 */
export function sinceDay({ at, outcomeSince }: Pick<EffectSnapshot, 'at' | 'outcomeSince'>, t: Text): string {
  if (outcomeSince === null) return t('dispatch.effect.sinceNext')
  const date = new Date(outcomeSince)
  const text = t(date.getFullYear() === new Date(at).getFullYear() ? 'dispatch.days.date' : 'dispatch.days.dateYear', { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() })
  return t('dispatch.effect.since', { date: text })
}
/** 最后结果的状态牌用哪种样式：要改的醒目，没跑完的描边，其余平常。 */
export const effectTag = { passed: 'done', done: 'done', returned: 'done', unreviewed: 'done', no_card: 'done', blocked: 'failed', out_of_scope: 'failed', check_failed: 'failed', not_run: 'stopped', error: 'stopped', unfinished: 'stopped', stopped: 'stopped' } as const satisfies Record<EffectResult, string>
