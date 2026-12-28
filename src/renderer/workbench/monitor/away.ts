import { useCallback, useEffect, useRef, useState } from 'react'
import { useForeground } from '../foreground.ts'
import type { MonitorSession, MonitorSnapshot } from './model.ts'
import { finishedSessions, unfinishedSessions, type FailedSessionIds } from './finished.ts'
import type { sessionIssues, StuckPoint } from './stuck.ts'

/** 离开不到 10 分钟不汇总，来回切窗口时不打扰。 */
export const AWAY_MIN_MS = 10 * 60_000
/** 待答和出错只保留一天，汇总也只看最近一天。 */
const AWAY_MAX_MS = 86_400_000
const storageKey = 'dsh-monitor-away'

/** 还没看完就又离开时有好几段，中间在看监控台的时候发生的事不算。 */
export type AwayPeriod = readonly { readonly from: number; readonly to: number }[]
/** seenAt 是最近一次还在看监控台的时间；period 是还没点「知道了」的汇总，重载后继续显示。 */
interface Saved { seenAt?: number; period?: AwayPeriod }

function read(): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as Saved | null
    const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
    return { ...(time(saved?.seenAt) && { seenAt: saved.seenAt }),
      ...(Array.isArray(saved?.period) && saved.period.length && saved.period.every(span => time(span?.from) && time(span.to)) && { period: saved.period }) }
  } catch { return {} }
}

function write(saved: Saved) {
  try { localStorage.setItem(storageKey, JSON.stringify(saved)) } catch { /* 存不下时只影响重载后的汇总。 */ }
}

/** 记住离开了多久。退出应用、锁屏、切到别的应用都算离开。 */
export function useAwayPeriod() {
  const foreground = useForeground()
  const [period, setPeriod] = useState(() => read().period)
  /** 这次汇总有没有真的显示过。 */
  const shown = useRef(false)
  useEffect(() => {
    if (!foreground) return
    const now = Date.now()
    const saved = read()
    let current = saved.period
    if (saved.seenAt !== undefined && now - saved.seenAt >= AWAY_MIN_MS) {
      // 上次的汇总还没看完就又离开，两段一起列。
      shown.current = false
      const start = now - AWAY_MAX_MS
      current = [...current ?? [], { from: saved.seenAt, to: now }].filter(span => span.to > start).map(span => ({ from: Math.max(span.from, start), to: span.to }))
    }
    setPeriod(current)
    const seen = () => write({ seenAt: Date.now(), ...(current && { period: current }) })
    seen()
    const timer = setInterval(() => { current = read().period; seen() }, 60_000)
    return () => {
      clearInterval(timer)
      // 没有内容、没显示过的汇总不带到下一次。
      current = shown.current ? read().period : undefined
      seen()
    }
  }, [foreground])
  const dismiss = useCallback(() => { shown.current = false; write({ seenAt: Date.now() }); setPeriod(undefined) }, [])
  return { period, dismiss, shown }
}

export type AwayItem = { key: string; state: 'waiting' | 'error' | 'done'; at: number; session?: MonitorSession; point?: StuckPoint }

/** 离开期间新出现、现在仍然成立的事。一个会话只列一次，先待答，再出错，最后做完。 */
export function awayItems(period: AwayPeriod, sessions: readonly MonitorSession[], points: readonly StuckPoint[],
  issues: ReturnType<typeof sessionIssues>, waiting: Parameters<typeof unfinishedSessions>[1], tasks: MonitorSnapshot['resumeTasks'], now: number,
  failedSessionIds?: FailedSessionIds | undefined): AwayItem[] {
  const items: AwayItem[] = []
  const seen = new Set<string>()
  const add = (item: AwayItem) => {
    if (!period.some(span => item.at >= span.from && item.at <= span.to) || (item.session && seen.has(item.session.id))) return
    if (item.session) seen.add(item.session.id)
    items.push(item)
  }
  for (const point of points) if (point.at !== null) add({ key: point.key, state: 'waiting', at: point.at, point, ...(point.session && { session: point.session }) })
  for (const { session, issue } of issues) if (issue.kind === 'error' && issue.timeRecorded !== false) add({ key: 'error:' + session.id, state: 'error', at: issue.at, session })
  for (const { session, completion } of finishedSessions(sessions, unfinishedSessions(issues, waiting, tasks), period[0]?.from ?? now, now, undefined, failedSessionIds)) add({ key: 'done:' + session.id, state: 'done', at: completion.at, session })
  return items
}
