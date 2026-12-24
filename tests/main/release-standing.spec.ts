import { expect, it } from 'vitest'
import type { Release } from '../../src/main/project-store.ts'
import { standing } from '../../src/main/release.ts'

/** 历次记录怎么算出线上是哪一版、退回到哪一版。写成一行一次：版本、结果，退回另写从哪版退下来。 */
type Row = [version: number, state: Release['state'], more?: Partial<Release>]
const sha = (version: number) => String(version).repeat(40)
const entries = (rows: Row[]) => rows.map(([version, state, more], i): Release => ({ id: `r${i}`, kind: more?.from ? 'rollback' : 'release', sha: sha(version), version, head: sha(version),
  digest: 'd'.repeat(64), agreedAt: i, startedAt: i, state, ...(state === 'live' && { proof: 'version' as const }), ...more }))
const look = (...rows: Row[]) => {
  const { now, live, back, undone } = standing(entries(rows))
  return { now: now?.id, live: live?.version, back: back && Number(back.sha[0]), ...(back?.half && { half: true }), ...(undone && { undone: Number(undone.from![0]) }) }
}
const from = (version: number, more: Partial<Release> = {}) => ({ from: sha(version), ...more })

it('没上线过、上过一次、上过两次', () => {
  expect(look()).toEqual({ now: undefined, live: undefined, back: undefined })
  expect(look([1, 'live'])).toEqual({ now: 'r0', live: 1, back: undefined })
  expect(look([1, 'live'], [2, 'live'])).toEqual({ now: 'r1', live: 2, back: 1 })
})

it('没成功、停下、不清楚：线上按上一次核实过的说，退回也是那一版', () => {
  for (const state of ['failed', 'unclear', 'running', 'verifying'] as const) expect(look([1, 'live'], [2, 'live'], [3, state]), state).toEqual({ now: 'r2', live: 2, back: 2, half: true })
  expect(look([1, 'failed'])).toEqual({ now: 'r0', live: undefined, back: undefined })
})

it('只知道网站能打开的，不当成核实过：不能退回到它', () => {
  expect(look([1, 'live'], [2, 'live', { proof: 'reachable' }])).toEqual({ now: 'r1', live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'live', { proof: 'reachable' }], [3, 'failed'])).toEqual({ now: 'r2', live: 1, back: 1, half: true })
  expect(look([1, 'live', { proof: 'reachable' }], [2, 'live'])).toEqual({ now: 'r1', live: 2, back: undefined })
  expect(look([1, 'live'], [2, 'live', { proof: 'seen' }], [3, 'failed'])).toMatchObject({ live: 2, back: 2 })
})

it('没上去的那次不改变线上；原来就说不准的，他说「没变」以后还是说不准', () => {
  expect(look([1, 'live'], [2, 'live'], [3, 'kept', { proof: 'seen' }])).toEqual({ now: 'r2', live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'failed'], [3, 'kept', { proof: 'seen' }])).toEqual({ now: 'r1', live: 1, back: 1, half: true })
  // 核实步骤认出线上就是上一版，才说得准。
  expect(look([1, 'live'], [2, 'failed'], [3, 'kept', { proof: 'version' }])).toEqual({ now: 'r2', live: 1, back: undefined })
})

it('单独取回的上线记录：线上按当时核实过的说，不给退回；他说了是哪一版才给，后来又上了一版的能退回到它', () => {
  const lost: Partial<Release> = { restored: true } as never, seen = { ...lost, proof: 'version' } as Partial<Release>, sure = (...rows: Row[]) => standing(entries(rows)).sure?.version
  expect(look([1, 'live'], [2, 'unclear', seen])).toEqual({ now: 'r1', live: 2, back: undefined })
  expect(look([1, 'live'], [2, 'live'], [3, 'unclear', lost])).toEqual({ now: 'r2', live: 2, back: undefined })
  expect(look([1, 'live'], [2, 'live'], [1, 'unclear', from(2, seen)])).toMatchObject({ live: 1, back: undefined })
  // 再核对一次时，不是这一版就看是不是它换下来的那版。
  expect([sure([1, 'live'], [2, 'unclear', seen]), sure([1, 'live'], [2, 'live'], [3, 'unclear', lost]), sure([1, 'live'], [2, 'live'], [1, 'unclear', from(2, seen)]), sure([2, 'live'], [2, 'unclear', seen])]).toEqual([1, 2, 2, 2])
  expect(look([1, 'live'], [2, 'live', { proof: 'seen' }])).toMatchObject({ live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'kept', { proof: 'seen' }])).toMatchObject({ live: 1, back: undefined })
  expect(look([1, 'live'], [2, 'unclear', seen], [3, 'live'])).toEqual({ now: 'r2', live: 3, back: 2 })
  expect(look([1, 'live'], [2, 'unclear', seen], [3, 'failed'])).toEqual({ now: 'r2', live: 2, back: 2, half: true })
  expect(look([1, 'live'], [2, 'unclear', seen], [3, 'kept', { proof: 'seen' }])).toEqual({ now: 'r1', live: 2, back: undefined })
  // 一行都没跑过的，不会让它变得能退。
  expect(look([1, 'live'], [2, 'unclear', seen], [3, 'failed', { startedAt: undefined as never }])).toEqual({ now: 'r2', live: 2, back: undefined })
})

it('没开始就收掉的那次不算：前面那次还等他看的，照样等着；他说了是新版，以后退回的就是它', () => {
  const idle: Partial<Release> = { startedAt: undefined as never }, seen = (proof: 'seen' | 'reachable'): Partial<Release> => ({ proof })
  expect(look([1, 'live'], [2, 'live', seen('reachable')], [3, 'kept', idle])).toEqual({ now: 'r1', live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'live', seen('seen')], [3, 'kept', idle], [3, 'live'])).toEqual({ now: 'r3', live: 3, back: 2 })
  expect(look([1, 'kept', idle])).toEqual({ now: undefined, live: undefined, back: undefined })
  // 准备时停下的那次接着被取回来，他说了、核对出了线上是哪一版的，不是没开始就收掉的。
  expect(look([1, 'live'], [2, 'live', seen('reachable')], [3, 'kept', { ...idle, proof: 'version' }])).toEqual({ now: 'r2', live: 1, back: undefined })
})

it('还等他看的那次以后又上了一版没成，他说「没变」：接着等他看前面那次，不会再也说不了是新版', () => {
  const wait: Partial<Release> = { proof: 'reachable' }, same: Partial<Release> = { proof: 'seen' }
  expect(look([1, 'live'], [2, 'live', wait], [3, 'kept', same])).toEqual(look([1, 'live'], [2, 'live', wait]))
  // 他接着说前面那次是新版，再上的一版没问题以后，退回的就是它。
  expect(look([1, 'live'], [2, 'live', same], [3, 'kept', same], [4, 'live'])).toEqual({ now: 'r3', live: 4, back: 2 })
})

it('取回来以后线上是哪一版一直没定：说清了、核实过新的、核对出还是原来那版才算定', () => {
  const kept: Partial<Release> = { restored: true, proof: 'version' } as never, lost = (...rows: Row[]) => standing(entries([[1, 'live'], [2, 'unclear', kept], ...rows])).adrift
  expect(standing(entries([[1, 'live'], [2, 'failed']]))).not.toHaveProperty('adrift')
  for (const rows of [[], [[3, 'failed']], [[3, 'unclear']], [[3, 'live', { proof: 'reachable' }]], [[3, 'kept', { proof: 'seen' }]], [[3, 'failed', { startedAt: undefined as never }]], [[3, 'failed'], [2, 'failed', from(3)]]] as Row[][]) expect(lost(...rows), JSON.stringify(rows)).toBe(true)
  for (const rows of [[[3, 'live']], [[3, 'live', { proof: 'seen' }]], [[3, 'failed'], [2, 'live', from(3)]], [[3, 'kept', { proof: 'version' }]], [[3, 'live'], [4, 'failed']]] as Row[][]) expect(lost(...rows), JSON.stringify(rows)).toBeUndefined()
})

it('退回以后，退下来的那版不再是「上一版」', () => {
  expect(look([1, 'live'], [2, 'live'], [1, 'live', from(2)])).toEqual({ now: 'r2', live: 1, back: undefined, undone: 2 })
  expect(look([1, 'live'], [2, 'live'], [3, 'live'], [2, 'live', from(3)])).toEqual({ now: 'r3', live: 2, back: 1, undone: 3 })
  // 又上了新的一版，就不再写「已退回」。
  expect(look([1, 'live'], [2, 'live'], [1, 'live', from(2)], [3, 'live'])).toEqual({ now: 'r3', live: 3, back: 1 })
})

it('退回没成：再退还是退到同一版，不会又换回他要退掉的那版', () => {
  expect(look([1, 'live'], [2, 'live'], [1, 'failed', from(2)])).toEqual({ now: 'r2', live: 2, back: 1, half: true })
  expect(look([1, 'live'], [2, 'live'], [1, 'failed', from(2)], [1, 'live', from(2)])).toEqual({ now: 'r3', live: 1, back: undefined, undone: 2 })
})

it('步骤一行都没跑过的那次：写的是它，线上和能退回的那版照原来的算', () => {
  const idle: Partial<Release> = { startedAt: undefined as never }, still = (...rows: Row[]) => standing(entries(rows)).still
  expect(look([1, 'live'], [2, 'live'], [3, 'failed', idle])).toEqual({ now: 'r2', live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'live', { proof: 'reachable' }], [3, 'failed', idle])).toEqual({ now: 'r2', live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'live'], [3, 'failed'], [4, 'failed', idle])).toEqual({ now: 'r3', live: 2, back: 2, half: true })
  expect(look([1, 'failed', idle])).toEqual({ now: 'r0', live: undefined, back: undefined })
  expect([still([1, 'live'], [2, 'failed', idle]), still([1, 'failed'], [2, 'failed', idle]), still([1, 'failed']), still([2, 'failed', idle], [1, 'live'])]).toEqual([true, undefined, undefined, undefined])
  // 他点过「再核对一次」收掉的。
  expect(look([1, 'live'], [2, 'live'], [3, 'kept', idle])).toEqual({ now: 'r1', live: 2, back: 1 })
  expect(look([1, 'live'], [2, 'failed'], [3, 'kept', idle])).toEqual({ now: 'r1', live: 1, back: 1, half: true })
})
