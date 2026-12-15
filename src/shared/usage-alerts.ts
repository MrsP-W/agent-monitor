import type { AttentionSource } from './native-decision.ts'

export const USAGE_STALE_MS = 30 * 60_000

export function usageStale(observedAt: number, now: number) {
  return now - observedAt > USAGE_STALE_MS
}

export function quotaLevel(left: number) {
  return left < 10 ? 'danger' : left < 30 ? 'warn' : 'ok'
}

type QuotaCell = {
  readonly agent: AttentionSource
  readonly group?: 'Gemini' | 'Claude/GPT'
  readonly label?: string
  readonly window: '5h' | 'week'
  readonly observedAt: number
  readonly left: number
}
export type QuotaAlert =
  | (QuotaCell & { readonly kind: 'short'; readonly resetsAt: number; readonly runsOutAt: number })
  | (QuotaCell & { readonly kind: 'low'; readonly exhausted: boolean; readonly resetsAt?: number })
export type UsageAlert = QuotaAlert | { readonly kind: 'stale'; readonly staleSince: number }

export function quotaAlertKey(item: QuotaAlert) {
  return [item.agent, item.group ?? '', item.window, item.kind].join(':')
}

/** 空列表表示读到新鲜额度，撤回断更只清除旧上报。 */
export type UsageReport = readonly UsageAlert[] | 'withdraw-stale'
export type ReportUsageAlerts = (items: UsageReport) => Promise<boolean>
