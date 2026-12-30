import type { WorkbenchKey } from './locales/workbench.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'

const pad2 = (n: number) => String(n).padStart(2, '0')
export const formatHM = (ms: number) => {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function dayStart(ms: number): Date {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function mondayStart(day: Date): number {
  const offset = (day.getDay() + 6) % 7
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - offset).getTime()
}

export function formatDayTime(seconds: number, nowMs: number, t: WorkbenchText): string {
  const ms = seconds * 1000
  const time = formatHM(ms)
  const targetDay = dayStart(ms)
  const today = dayStart(nowMs)
  const diffDays = Math.round((targetDay.getTime() - today.getTime()) / 86_400_000)
  if (diffDays === 0) return t('daily.day.today', { time })
  if (diffDays === 1) return t('daily.day.tomorrow', { time })
  if (diffDays > 1 && diffDays <= 7) {
    const weekday = targetDay.getDay()
    const nextWeek = mondayStart(targetDay) > mondayStart(today)
    const key = `${nextWeek ? 'daily.nextWeekday' : 'daily.weekday'}.${weekday}` as WorkbenchKey
    return t(key, { time })
  }
  return t('daily.day.date', { m: targetDay.getMonth() + 1, d: targetDay.getDate(), time })
}

/** 下一个早上 9 点；离 9 点不到三小时算第二天的，和分工脚本一样。 */
export function nextNine(nowMs: number): number {
  const at = new Date(nowMs)
  at.setHours(9, 0, 0, 0)
  while (at.getTime() - nowMs < 3 * 3_600_000) at.setDate(at.getDate() + 1)
  return at.getTime() / 1000
}

/** 时间选择框要的本地时间写法。 */
export function localInput(seconds: number): string {
  const at = new Date(seconds * 1000)
  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}T${formatHM(at.getTime())}`
}
