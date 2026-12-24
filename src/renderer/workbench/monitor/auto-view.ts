import { maxCheckText, maxFixes, maxGroupText, maxThings, type AutoDraft, type AutoResult, type AutoRule, type GroupThing } from '../../../shared/dispatch.ts'
import type { WorkbenchKey } from '../locales/workbench.ts'
import { clockText } from './dispatch-view.ts'

type Text = (key: WorkbenchKey, params?: Record<string, string | number>) => string

/** 正在填的一条：两种的内容各记各的，换来换去不丢。id 有值是在改那一条。 */
export interface AutoForm { id?: string | undefined; kind: AutoDraft['kind']; time: string; text: string; command: string }
export const blankForm = (kind: AutoDraft['kind']): AutoForm => ({ kind, time: '09:00', text: '', command: '' })
export const formOf = (rule: AutoRule): AutoForm => ({ id: rule.id, kind: rule.kind, time: rule.time, text: rule.kind === 'say' ? rule.text : '', command: rule.kind === 'check' ? rule.command : '' })
/** 可点填的常见检查命令。 */
export const checkExamples = ['pnpm test', 'pnpm check', 'npm test'] as const

const timeOk = (time: string) => /^([01]\d|2[0-3]):[0-5]\d$/u.test(time)
/** 现在还不能存的原因；能存时没有。 */
export function formProblem(form: AutoForm, t: Text): string | undefined {
  if (!timeOk(form.time)) return t('dispatch.auto.form.noTime')
  if (form.kind === 'say') return !form.text.trim() ? t('dispatch.auto.form.noText') : form.text.trim().length > maxGroupText ? t('dispatch.auto.form.longText', { n: maxGroupText }) : undefined
  return !form.command.trim() ? t('dispatch.auto.form.noCommand') : form.command.trim().length > maxCheckText ? t('dispatch.auto.form.longCommand', { n: maxCheckText }) : undefined
}
export const draftOf = (form: AutoForm): AutoDraft => form.kind === 'say' ? { time: form.time, kind: 'say', text: form.text.trim() } : { time: form.time, kind: 'check', command: form.command.trim() }

/** 哪一天的几点：今天、明天、昨天写出来，再远写日期。 */
export function whenText(at: number, now: number, t: Text): string {
  const date = new Date(at), today = new Date(now)
  const days = Math.round((new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / 86_400_000)
  const day = days === 0 ? t('dispatch.auto.today') : days === 1 ? t('dispatch.auto.tomorrow') : days === -1 ? t('dispatch.yesterday') : t('dispatch.date', { m: date.getMonth() + 1, d: date.getDate() })
  return `${day} ${clockText(at)}`
}

/** 存好后第一次什么时候跑：按本机时间，今天这个时刻已经过了就是明天。时间还没填对时没有。 */
export function firstRun(time: string, now: number): number | undefined {
  if (!timeOk(time)) return undefined
  const date = new Date(now)
  date.setHours(Number(time.slice(0, 2)), Number(time.slice(3)), 0, 0)
  if (date.getTime() <= now) date.setDate(date.getDate() + 1)
  return date.getTime()
}

/** 停下了的那件事现在怎样：合回了、不要了；还开着的，仍算自动开工的是他叫停了，不算了是他接手了；查不到就没有，用通用说法。 */
export type StoppedAs = 'merged' | 'dropped' | 'halted' | 'open' | undefined
export const stoppedAs = (result: AutoResult, thing: GroupThing | undefined): StoppedAs =>
  result.state !== 'stopped' || !thing ? undefined : thing.state === 'merged' || thing.state === 'dropped' ? thing.state : thing.state === 'open' ? thing.auto !== undefined ? 'halted' : 'open' : undefined
/** 动过手才停下的：没动手的一次不留副本。上一件没收尾的，带的是上一件。 */
const halfway = ({ state, thing, why }: AutoResult) => state === 'skipped' && thing !== undefined && why !== 'active'
export const resultTagText = (result: AutoResult, t: Text, as?: StoppedAs) => as ? t(`dispatch.auto.tag.stopped.${as}`) : t(`dispatch.auto.tag.${halfway(result) ? 'half' : result.state}`)
/** 要他本人动手的结果：「去看」做成醒目按钮。 */
export const resultUrgent = (state: AutoResult['state']) => state === 'waiting' || state === 'review' || state === 'stuck'

/** 上次结果的标签颜色：在跑、等你、好了、没跑、出错。 */
export const resultTag = (state: AutoResult['state']): 'run' | 'ask' | 'done' | 'stopped' | 'failed' =>
  state === 'checking' || state === 'working' ? 'run' : state === 'waiting' || state === 'review' || state === 'stuck' ? 'ask'
    : state === 'passed' || state === 'done' ? 'done' : state === 'failed' ? 'failed' : 'stopped'
/** 还在进行：这时不能再点「现在跑一次」。 */
export const resultLive = (result: AutoResult | undefined) => result?.state === 'checking' || result?.state === 'working'

/** 上次结果的一句人话。 */
export function resultText(result: AutoResult, t: Text, as?: StoppedAs): string {
  const fixes = result.fixes ?? 0
  if (as) return t(`dispatch.auto.result.stopped.${as}`)
  // 到线了没开工也记成 quota，靠后台写的这句分开：没动手的以「被用量上限挡住」开头，以前记下的写「用量到线」，动过手的前面多一句停在半路；检查没过、没额度去修时，这里带的是检查输出，照旧不写出来。
  const line = result.text?.split('\n', 1)[0] ?? '', capped = /^(?:用量到线|(?:做到一半停下了，改了的还在副本里。)?被用量上限挡住)/u.test(line)
  if (halfway(result)) return t('dispatch.auto.result.half') + (capped ? t('dispatch.auto.result.half.limit') : result.why === 'quota' || result.why === 'unread' ? t(`dispatch.auto.result.half.${result.why}`) : '')
  switch (result.state) {
    case 'working': return fixes > 0 ? t('dispatch.auto.result.fixing', { n: fixes, max: maxFixes }) : t('dispatch.auto.result.working')
    case 'stuck': return t('dispatch.auto.result.stuck', { n: fixes > 0 ? fixes : maxFixes })
    // 以前记下的可能是系统报的英文原文，不写出来。
    case 'failed': return /\p{Script=Han}/u.test(line) && !/Error:/u.test(line) ? line : t('dispatch.auto.result.failed')
    case 'skipped': return capped ? line : result.why === 'full' ? t('dispatch.auto.result.skipped.full', { n: maxThings }) : result.why ? t(`dispatch.auto.result.skipped.${result.why}`) : t('dispatch.auto.result.skipped')
    default: return t(`dispatch.auto.result.${result.state}`)
  }
}

/** 需要他看一眼的结果：群头入口上带提醒圆点，进过自动开工页就消掉。 */
const NOTABLE: ReadonlySet<AutoResult['state']> = new Set(['waiting', 'review', 'stuck', 'failed', 'skipped', 'missed'])
/**
 * 看过哪些结果记在本机：群的 key → 规则 id → 看过的那一次。
 * 同一次运行从头到尾时间不变、只有状态在变，所以时间和状态一起记。
 */
const seenKey = 'dsh-dispatch-auto-seen'
type Seen = Record<string, Record<string, string>>
const stamp = (result: AutoResult) => `${result.at}:${result.state}`
function readSeen(): Seen {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(seenKey) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Seen : {}
  } catch { return {} }
}
/** 这个群有没有还没看过、需要他看的结果。 */
export function autoAlert(key: string, rules: readonly AutoRule[] | null | undefined): boolean {
  if (!rules) return false
  const seen = readSeen()[key]
  return rules.some(rule => rule.last !== undefined && NOTABLE.has(rule.last.state) && seen?.[rule.id] !== stamp(rule.last))
}
/**
 * 自动开工页在前台、这些结果显示出来了：记下来。covered 是正被表单盖住的那一条，它的结果没显示，不算看过。
 * 已经删掉的规则顺手清掉。
 */
export function markAutoSeen(key: string, rules: readonly AutoRule[], covered?: string) {
  const all = readSeen(), before = all[key] ?? {}
  const next = Object.fromEntries(rules.flatMap((rule): [string, string][] => rule.id === covered ? (before[rule.id] !== undefined ? [[rule.id, before[rule.id]!]] : []) : rule.last ? [[rule.id, stamp(rule.last)]] : []))
  if (JSON.stringify(before) === JSON.stringify(next)) return
  try { localStorage.setItem(seenKey, JSON.stringify({ ...all, [key]: next })) } catch { /* 存不了就下次还提醒 */ }
}
export function resetAutoSeen() { try { localStorage.removeItem(seenKey) } catch { /* 没有可清的 */ } }
