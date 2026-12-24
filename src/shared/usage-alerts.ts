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

/** 要记上的键，第一个用来判断这次是否报过。真正用完单独算一种；报过用完就把快用完也记上，读数小幅回升时不再报。 */
export function quotaAlertKeys(item: QuotaAlert): [string, ...string[]] {
  const cell = [item.agent, item.group ?? '', item.window].join(':')
  return item.kind === 'low' && item.exhausted ? [cell + ':out', cell + ':low'] : [cell + ':' + item.kind]
}

/** 空列表表示读到新鲜额度，撤回断更只清除旧上报。 */
export type UsageReport = readonly UsageAlert[] | 'withdraw-stale'
export type ReportUsageAlerts = (items: UsageReport) => Promise<boolean>
