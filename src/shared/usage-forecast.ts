/** A quota reading as far as a projection needs it. */
export interface QuotaReading {
  readonly usedPercent: number
  readonly observedAt: number
  readonly resetsAt?: number
  readonly windowMinutes?: number
}

/**
 * Where a quota window is heading at its average pace so far.
 * `unknown`: no reset time, no window length, a window already over, or a reading outside its window.
 * `early`: under ten minutes into the window, too little to project from.
 * `overdue`: at the pace of the reading, the quota ran out between the reading and now.
 */
export type QuotaForecast =
  | { readonly state: 'unknown' | 'early' | 'enough' | 'exhausted' | 'overdue' }
  | { readonly state: 'short'; readonly runsOutAt: number }

const MINUTE = 60_000
/** A window that would run out this close to its reset is treated as lasting. */
const RESET_MARGIN = 10 * MINUTE
/** The first minutes after a reset hold too little use to project from. */
const EARLY = 10 * MINUTE

/**
 * Project a quota window forward at the average pace since the window began.
 * @param quota - the reading; its pace is measured up to when it was observed.
 * @param now - current time, used when the reading claims to be from the future.
 * @returns whether the quota lasts until its reset, and when it runs out if it does not.
 */
export function forecastQuota(quota: QuotaReading, now: number): QuotaForecast {
  const { usedPercent, resetsAt, windowMinutes } = quota
  if (resetsAt === undefined || windowMinutes === undefined || !(windowMinutes > 0) || resetsAt <= now) return { state: 'unknown' }
  if (usedPercent >= 100) return { state: 'exhausted' }
  const at = Math.min(quota.observedAt, now)
  const elapsed = at - (resetsAt - windowMinutes * MINUTE)
  if (elapsed < 0) return { state: 'unknown' }
  if (elapsed < EARLY) return { state: 'early' }
  if (usedPercent <= 0) return { state: 'enough' }
  const runsOutAt = at + (100 - usedPercent) / usedPercent * elapsed
  if (runsOutAt >= resetsAt - RESET_MARGIN) return { state: 'enough' }
  return runsOutAt <= now ? { state: 'overdue' } : { state: 'short', runsOutAt }
}

/**
 * The run-out time as shown: to the nearest ten minutes, but never in the past and never after the reset.
 */
export function shownRunOut(runsOutAt: number, now: number, resetsAt: number): number {
  return Math.min(Math.max(Math.round(runsOutAt / RESET_MARGIN) * RESET_MARGIN, now), resetsAt)
}

/**
 * Share of a quota window still ahead, for the time marker on its gauge.
 * @returns 0 to 100, or undefined without a reset time or window length.
 */
export function windowTimeLeft(quota: Pick<QuotaReading, 'resetsAt' | 'windowMinutes'>, now: number): number | undefined {
  if (quota.resetsAt === undefined || quota.windowMinutes === undefined || !(quota.windowMinutes > 0)) return undefined
  return Math.max(0, Math.min(100, (quota.resetsAt - now) / (quota.windowMinutes * MINUTE) * 100))
}
