import { describe, expect, it } from 'vitest'
import { forecastQuota, shownRunOut, windowTimeLeft } from '../../src/shared/usage-forecast.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const now = Date.parse('2026-12-04T10:00:00Z')
/** A five-hour window that began `elapsed` ago, read just now. */
const fiveHour = (usedPercent: number, elapsed: number) =>
  ({ usedPercent, observedAt: now, windowMinutes: 300, resetsAt: now - elapsed + 5 * HOUR })

describe('forecastQuota', () => {
  it('says when a quota runs out at the average pace since the window began', () => {
    // 60% in two hours is 30% an hour: the remaining 40% lasts another 80 minutes, 100 minutes short of the reset.
    expect(forecastQuota(fiveHour(60, 2 * HOUR), now)).toEqual({ state: 'short', runsOutAt: now + 80 * MINUTE })
  })

  it('treats a quota that lasts to its reset, or to within ten minutes of it, as enough', () => {
    expect(forecastQuota(fiveHour(30, 2 * HOUR), now)).toEqual({ state: 'enough' })
    // 50% in 2h28m runs out 4 minutes before the reset.
    expect(forecastQuota(fiveHour(50, 148 * MINUTE), now)).toEqual({ state: 'enough' })
    expect(forecastQuota(fiveHour(0, 2 * HOUR), now)).toEqual({ state: 'enough' })
  })

  it('does not project from the first ten minutes after a reset', () => {
    expect(forecastQuota(fiveHour(3, 0), now)).toEqual({ state: 'early' })
    expect(forecastQuota(fiveHour(3, 10 * MINUTE - 1), now)).toEqual({ state: 'early' })
    expect(forecastQuota(fiveHour(3, 10 * MINUTE), now).state).toBe('enough')
    expect(forecastQuota(fiveHour(30, 10 * MINUTE), now).state).toBe('short')
  })

  it('reports a fully used quota as exhausted whatever the pace', () => {
    expect(forecastQuota(fiveHour(100, 4 * HOUR), now)).toEqual({ state: 'exhausted' })
    expect(forecastQuota(fiveHour(100, 0), now)).toEqual({ state: 'exhausted' })
  })

  it('makes no claim without a reset time, a window length, or a window still open', () => {
    const { resetsAt: _reset, ...noReset } = fiveHour(60, 2 * HOUR)
    const { windowMinutes: _window, ...noWindow } = fiveHour(60, 2 * HOUR)
    expect(forecastQuota(noReset, now)).toEqual({ state: 'unknown' })
    expect(forecastQuota(noWindow, now)).toEqual({ state: 'unknown' })
    expect(forecastQuota({ ...fiveHour(60, 2 * HOUR), windowMinutes: 0 }, now)).toEqual({ state: 'unknown' })
    expect(forecastQuota({ ...fiveHour(60, 2 * HOUR), resetsAt: now }, now)).toEqual({ state: 'unknown' })
    // A reset further away than one window means the reading does not belong to this window.
    expect(forecastQuota({ ...fiveHour(60, 0), resetsAt: now + 6 * HOUR }, now)).toEqual({ state: 'unknown' })
  })

  it('measures the pace up to when the share was read, not up to now', () => {
    // Read an hour ago at 40% after one hour: 40% an hour, so the remaining 60% lasted 90 minutes from the reading.
    const quota = { ...fiveHour(40, 2 * HOUR), observedAt: now - HOUR }
    expect(forecastQuota(quota, now)).toEqual({ state: 'short', runsOutAt: now + 30 * MINUTE })
  })
})

describe('windowTimeLeft', () => {
  it('does not name a run-out time that has already passed', () => {
    // Read twenty minutes ago at 99% after 160 minutes: the last 1% lasted under two minutes.
    const reading = { usedPercent: 99, observedAt: now - 20 * MINUTE, windowMinutes: 300, resetsAt: now + 2 * HOUR }
    expect(forecastQuota(reading, now)).toEqual({ state: 'overdue' })
    // The same reading taken just now still has a little left.
    expect(forecastQuota({ ...reading, observedAt: now }, now)).toMatchObject({ state: 'short' })
  })

  it('shows the run-out time to ten minutes, never before now and never after the reset', () => {
    expect(shownRunOut(now + 64 * MINUTE, now, now + 5 * HOUR)).toBe(now + 60 * MINUTE)
    expect(shownRunOut(now + 3 * MINUTE, now + MINUTE, now + 5 * HOUR)).toBe(now + MINUTE)
    expect(shownRunOut(now + 56 * MINUTE, now, now + 57 * MINUTE)).toBe(now + 57 * MINUTE)
  })

  it('gives the share of the window still ahead, clamped to the window', () => {
    expect(windowTimeLeft(fiveHour(0, 2 * HOUR), now)).toBe(60)
    expect(windowTimeLeft({ windowMinutes: 300, resetsAt: now - 1 }, now)).toBe(0)
    expect(windowTimeLeft({ windowMinutes: 300, resetsAt: now + 9 * HOUR }, now)).toBe(100)
    expect(windowTimeLeft({ resetsAt: now + HOUR }, now)).toBeUndefined()
    expect(windowTimeLeft({ windowMinutes: 300 }, now)).toBeUndefined()
  })
})
