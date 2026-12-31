import { stoppedDecisionText, type StoppedInfo } from '../../../shared/failure-text.ts'
import { attentionRecord, physicalIdentity } from '../../../shared/native-decision.ts'
import type { MonitorSession } from './model.ts'
import type { StuckPoint } from './stuck.ts'

/** 用户点过「不用处理」的卡点。记在本机，总览、菜单栏和提醒共用，重启后仍有效。 */
const storageKey = 'dsh-monitor-dismissed'
const changed = 'dsh:monitor-dismissed'
/** 只留最近这么多条。按条数而不按天数清，没有记录时间的卡才不会过几天又冒出来。 */
const KEEP = 500

type Dismissible = Pick<StuckPoint, 'native' | 'session' | 'decisionId' | 'at' | 'text'> & { kind: StuckPoint['kind'] | 'error'; stopped?: StoppedInfo }
type Saved = ReadonlyMap<string, number | null>

/** 53 位同步摘要，只用来比对题目有没有换，本机不另存一份原文。 */
function digest(text: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

/** 和托盘用同一条规则认题：日志改写次数不算，原位置换了题干或选项就是新题。 */
function keyOf(point: Dismissible): string {
  const record = attentionRecord(point.decisionId)
  const content = point.stopped ? stoppedDecisionText(point.stopped) : (point.native?.questions ?? point.text)
  return digest(JSON.stringify([point.session?.id, point.native?.kind ?? point.kind,
    record ? [physicalIdentity(record.identity), record.position] : point.decisionId, content]))
}

/** 出错停下的会话，按那一次出错来认；以后再出错会重新提醒。 */
export function failurePoint(session: MonitorSession, issue: NonNullable<MonitorSession['attention']>): Dismissible {
  return { kind: 'error', session, at: issue.timeRecorded === false || !(issue.at > 0) ? null : issue.at, text: issue.label ?? '', ...(issue.id !== undefined && { decisionId: issue.id }) }
}

function read(): Saved {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return new Map(Array.isArray(saved) ? saved.filter((entry): entry is [string, number | null] =>
      Array.isArray(entry) && typeof entry[0] === 'string' && (entry[1] === null || typeof entry[1] === 'number')) : [])
  } catch { return new Map() }
}

let saved: Saved | undefined
/** 内容变化时换成新对象，供画面判断要不要重算。 */
export const dismissedSnapshot = () => saved ??= read()

export function isDismissed(point: Dismissible): boolean {
  const entries = dismissedSnapshot()
  if (!entries.size) return false
  const at = entries.get(keyOf(point))
  // 记录时间可能稍后才补上，缺一边时不当成新题。
  return at !== undefined && (at === null || point.at === null || at === point.at)
}

/** 刚点过的留这么久可以撤销。 */
export const RESTORE_MS = 8_000
let recent: string[] = [], forget: ReturnType<typeof setTimeout> | undefined
export const justDismissed = () => recent.length

function store(next: Saved) {
  saved = next
  try { localStorage.setItem(storageKey, JSON.stringify([...saved])) } catch { /* 存不下时本次运行内仍有效。 */ }
  window.dispatchEvent(new Event(changed))
}

export function dismiss(point: Dismissible): void {
  const key = keyOf(point)
  recent = [...recent.filter(other => other !== key), key]
  clearTimeout(forget)
  forget = setTimeout(() => { recent = []; window.dispatchEvent(new Event(changed)) }, RESTORE_MS)
  store(new Map([...[...dismissedSnapshot()].filter(([other]) => other !== key), [key, point.at] as const].slice(-KEEP)))
}

/** 把刚才点掉的都放回来。 */
export function restoreDismissed(): void {
  const back = new Set(recent)
  recent = []
  clearTimeout(forget)
  store(new Map([...dismissedSnapshot()].filter(([key]) => !back.has(key))))
}

export function subscribeDismissed(listener: () => void): () => void {
  window.addEventListener(changed, listener)
  return () => window.removeEventListener(changed, listener)
}
