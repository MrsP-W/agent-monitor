import { attentionSources } from '../../../shared/native-decision.ts'
import { quotaLevel, usageStale, type QuotaAlert, type UsageReport } from '../../../shared/usage-alerts.ts'
import { forecastQuota, windowTimeLeft, type QuotaForecast } from '../../../shared/usage-forecast.ts'
import type { MonitorAgent, MonitorQuota, MonitorUsageSnapshot, MonitorUsageSource } from './model.ts'

const QUOTA_WINDOWS = [
  { key: 'fiveHour', minutes: 300 },
  { key: 'week', minutes: 10080 },
] as const

/** 固定窗口、其他分钟数或未注明时长。 */
export type QuotaWindow = typeof QUOTA_WINDOWS[number]['key'] | number | undefined
/** 固定显示五小时和本周两行，其余额度按实际读数列出。 */
export type QuotaSlot = { readonly key: string; readonly window: QuotaWindow; readonly group?: string } & (
  | { readonly state: 'missing' | 'expired' }
  | { readonly state: 'live'; readonly quota: MonitorQuota; readonly left: number; readonly level: ReturnType<typeof quotaLevel>
    readonly timeLeft: number | undefined; readonly forecast: QuotaForecast
    /** 过期读数显示为淡色，停止推算。 */
    readonly stale: boolean }
)

function tighterReading(reading: MonitorQuota, current: MonitorQuota | undefined) {
  return !current || reading.usedPercent > current.usedPercent
    || (reading.usedPercent === current.usedPercent && reading.observedAt > current.observedAt)
}

function slotOf(key: string, window: QuotaWindow, readings: readonly MonitorQuota[], now: number): QuotaSlot {
  if (!readings.length) return { key, window, state: 'missing' }
  let quota: MonitorQuota | undefined
  for (const reading of readings) {
    if (reading.resetsAt !== undefined && reading.resetsAt <= now) continue
    if (tighterReading(reading, quota)) quota = reading
  }
  if (!quota) return { key, window, state: 'expired' }
  const left = Math.max(0, Math.min(100, 100 - quota.usedPercent))
  const stale = usageStale(quota.observedAt, now)
  return { key, window, state: 'live', quota, left, level: quotaLevel(left), stale,
    timeLeft: windowTimeLeft(quota, now), forecast: stale ? { state: 'unknown' } : forecastQuota(quota, now) }
}

/** 同组同一窗口取剩余最少的读数，额外窗口按时长排列。 */
export function quotaSlots(value: MonitorUsageSource | undefined, now: number): QuotaSlot[] {
  const quotas = value?.quotas ?? []
  if (value?.groupedQuotas) {
    const grouped: QuotaSlot[] = (['Gemini', 'Claude/GPT'] as const).flatMap(group =>
      quotaSlots({ quotas: quotas.filter(reading => reading.group === group) }, now)
        .map(slot => ({ ...slot, group, key: group + ':' + slot.key })))
    const other = quotas.filter(reading => !reading.group)
    return grouped.concat(other.map((reading, index) => {
      const window = QUOTA_WINDOWS.find(item => item.minutes === reading.windowMinutes)?.key ?? reading.windowMinutes
      return { ...slotOf('ungrouped:' + index, window, [reading], now), group: reading.label || '其他额度' }
    }))
  }
  const fixed = QUOTA_WINDOWS.map(({ key, minutes }) => slotOf(key, key, quotas.filter(quota => quota.windowMinutes === minutes), now))
  const others = new Map<number | undefined, MonitorQuota[]>()
  for (const quota of quotas) {
    if (QUOTA_WINDOWS.some(window => window.minutes === quota.windowMinutes)) continue
    others.set(quota.windowMinutes, [...others.get(quota.windowMinutes) ?? [], quota])
  }
  return [...fixed, ...[...others].sort(([a], [b]) => (a ?? Infinity) - (b ?? Infinity))
    .map(([minutes, readings]) => slotOf(`other:${minutes ?? 'unknown'}`, minutes, readings, now))]
}

type QuotaSample = { at: number; source: 'logs' | 'codexbar' }

export function usageStatus(usage: MonitorUsageSnapshot | undefined, now: number, lastWidgetAt?: number) {
  let widgetAt = usage?.widgetState === 'not-installed' ? -Infinity : Math.max(usage?.widgetQuotaAt ?? -Infinity, lastWidgetAt ?? -Infinity)
  let logAt = usage?.lastLogQuotaAt ?? -Infinity
  for (const agent of attentionSources) {
    for (const quota of usage?.[agent]?.quotas ?? []) {
      if (quota.source === 'codexbar') widgetAt = Math.max(widgetAt, quota.observedAt)
      else logAt = Math.max(logAt, quota.observedAt)
    }
  }
  let latestQuota: QuotaSample | undefined
  if (widgetAt >= logAt && Number.isFinite(widgetAt)) latestQuota = { at: widgetAt, source: 'codexbar' }
  else if (Number.isFinite(logAt)) latestQuota = { at: logAt, source: 'logs' }
  const pending = usage === undefined || usage.widgetState === 'loading' || usage.widgetState === 'pending'
  const allStale = latestQuota !== undefined && usageStale(latestQuota.at, now)
  const updatedAt = latestQuota?.at ?? usage?.widgetUpdatedAt
  const source = latestQuota?.source ?? (updatedAt !== undefined ? 'codexbar' : undefined)
  return { pending, widgetAt: Number.isFinite(widgetAt) ? widgetAt : undefined, latestQuota, updatedAt, allStale, source, staleSource: allStale && !pending ? source : undefined }
}

export function quotaCardStale(slots: readonly QuotaSlot[], updatedAt: number | undefined, now: number) {
  const live = slots.filter(slot => slot.state === 'live')
  return live.length ? live.some(slot => slot.stale) : updatedAt !== undefined && usageStale(updatedAt, now)
}

export function usageAlertReport(status: ReturnType<typeof usageStatus>, cards: readonly { agent: MonitorAgent; slots: readonly QuotaSlot[] }[]): UsageReport {
  if (!status.latestQuota || !cards.length) return 'withdraw-stale'
  if (status.allStale) return status.staleSource === 'codexbar' ? [{ kind: 'stale', staleSince: status.latestQuota.at }] : 'withdraw-stale'
  const items: QuotaAlert[] = []
  for (const { agent, slots } of cards) {
    const selected = new Map<string, Extract<QuotaSlot, { state: 'live' }>>()
    for (const slot of slots) {
      if (slot.state !== 'live' || slot.stale || (slot.window !== 'fiveHour' && slot.window !== 'week')) continue
      const key = (slot.quota.group ?? '') + ':' + slot.window
      if (tighterReading(slot.quota, selected.get(key)?.quota)) selected.set(key, slot)
    }
    for (const slot of selected.values()) {
      const { group, resetsAt, observedAt } = slot.quota
      const label = agent === 'antigravity' && !group ? slot.quota.label?.replace(/\p{Cc}/gu, ' ').trim() : undefined
      const window: '5h' | 'week' = slot.window === 'fiveHour' ? '5h' : 'week'
      const cell = { agent, observedAt, ...(group && { group }), ...(label && { label }), window, left: Math.floor(slot.left) }
      if (slot.forecast.state === 'short' && resetsAt !== undefined) items.push({ ...cell, kind: 'short', resetsAt: Math.trunc(resetsAt), runsOutAt: Math.ceil(slot.forecast.runsOutAt) })
      if (slot.level === 'danger') items.push({ ...cell, kind: 'low', exhausted: slot.quota.usedPercent >= 100, ...(resetsAt !== undefined && { resetsAt: Math.trunc(resetsAt) }) })
    }
  }
  return items
}
