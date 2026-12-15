/** Timing of the live output's motion: how an arriving entry unrolls and how the view keeps up with the newest end. */

export const REVEAL_MIN_MS = 300
export const REVEAL_MAX_MS = 1200
/** Height of the soft edge under the last line shown so far. */
export const REVEAL_EDGE_PX = 20

/** How long arriving entries of this total height take to unroll: a line or two is quick, a long reply is capped. */
export function revealDuration(height: number): number {
  return Math.round(Math.min(REVEAL_MAX_MS, Math.max(REVEAL_MIN_MS, 220 + height * 2.2)))
}

/**
 * Height shown of each arriving entry, oldest first, at `progress` from 0 to 1.
 * The entries unroll one after another as a single column, quick at first and settling at the end.
 */
export function revealHeights(heights: readonly number[], progress: number): number[] {
  const t = Math.min(1, Math.max(0, progress))
  const total = heights.reduce((sum, height) => sum + height, 0)
  let left = t >= 1 ? total : total * (1 - (1 - t) ** 1.5)
  return heights.map((height) => {
    const shown = Math.min(height, Math.max(0, left))
    left -= height
    return shown
  })
}

/**
 * Distance to scroll this frame toward the newest end, `gap` pixels away.
 * Never less than a pixel, so a display that rounds scroll offsets still arrives.
 */
export function followStep(gap: number, elapsed: number): number {
  if (gap <= 1) return Math.max(0, gap)
  return Math.min(gap, Math.max(1, gap * (1 - Math.exp(-elapsed / 110))))
}
