import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Limits, type Doing, type Used } from '../../src/main/limits.ts'
import { groupId, ProjectStore } from '../../src/main/project-store.ts'

const group = 'dir:/books', other = 'dir:/shop'
/** 一月五日起的第几天、几点几分，都是本机时间。 */
const time = (hour: number, minute = 0, day = 0) => new Date(2026, 0, 5 + day, hour, minute).getTime()
let root: string, store: ProjectStore, limits: Limits, now: number, used: Used | null, asked: number, told: number
const open = () => { store = new ProjectStore(root); limits = new Limits({ store, now: () => now, usage: async () => { asked++; return used }, changed: () => { told++ } }) }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'limits-')); now = time(12); used = { at: now, day: 0 }; asked = told = 0; open() })
afterEach(async () => { await chmod(join(root, 'projects', groupId(group)), 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }) })
/** 现在用了多少：今天全部的，和问到的那件事的。 */
const use = (day: number, task?: number) => { used = { at: now, day, ...(task !== undefined && { task }) } }
const allow = async (what: Doing, task?: { id?: string; title?: string; fresh?: true }) => (await limits.allow(group, task, what)).state
/** 卡上写的，不带认卡用的那一串。 */
const hit = async () => { const now = (await limits.view(group)).hit; if (!now) return; const { digest, ...rest } = now; expect(digest).toMatch(/^[0-9a-f]{64}$/u); return rest }
/** 他现在看到的那张卡。 */
const card = async () => (await limits.view(group)).hit!
/** 看着现在这张卡点的。 */
const more = async (tokens: number) => limits.more(group, await card(), tokens)
const extra = async () => { const now = await store.read(group, 'settings'); return now.state === 'ok' ? now.value.extra : undefined }

const stopped: [Doing, string][] = [['say', '新的话'], ['open', '另开一件事'], ['auto', '自动开工'], ['direct', '直接派活'], ['delegate', '总负责派活'], ['helper', '总负责起子助手'], ['check', '自动核对'], ['investigate', '去查一下']]
const fine: [Doing, string][] = [['stop', '停下'], ['answer', '回答已经在等的题'], ['changes', '看改动'], ['effect', '看效果'], ['progress', '问进度'], ['merge', '合回'], ['rollback', '退回']]

it.each(stopped)('到线后不再开始：%s（%s）', async what => {
  await limits.set(group, { day: 100, task: 50 })
  use(99, 49)
  expect(await allow(what, { id: 't' })).toBe('ok')
  use(100, 49)
  expect(await limits.allow(group, { id: 't' }, what)).toEqual({ state: 'blocked', kind: 'day', why: '今天的用量到线了，先不开始新的活。' })
  use(99, 50)
  expect(await limits.allow(group, { id: 't' }, what)).toEqual({ state: 'blocked', kind: 'task', why: '这件事的用量到线了，先不接着派新的活。' })
  used = null
  expect(await limits.allow(group, { id: 't' }, what)).toEqual({ state: 'blocked', kind: 'unread', why: '现在读不到用量，先不开始新的活。' })
})

it.each(fine)('到线后照常能做：%s（%s）', async what => {
  await limits.set(group, { day: 100, task: 50 })
  use(500, 500)
  expect(await allow(what, { id: 't' })).toBe('ok')
  used = null
  expect(await allow(what, { id: 't' })).toBe('ok')
  // 能做的不算挡住了什么，也不用去读用量。
  expect(asked).toBe(0)
  expect(await hit()).toEqual({ kind: 'unread', used: 0, max: 100, idle: true })
})

it('没填上限就不限，读不到用量也照常；只填一格只管那一格', async () => {
  used = null
  expect(await allow('say')).toBe('ok')
  // 读一次用量可能要几秒，没填上限的话不能跟着等。
  expect(asked).toBe(0)
  expect(await limits.view(group)).toEqual({ used: null })
  use(1_000_000, 1_000_000)
  expect(await allow('say', { id: 't' })).toBe('ok')
  expect(await limits.view(group)).toEqual({ used: 1_000_000 })
  await limits.set(group, { task: 50 })
  expect(await allow('say', { id: 't' })).toBe('blocked')
  // 新的一件还没有编号，也就没有用量。
  used = { at: now, day: 1_000_000 }
  expect(await allow('open')).toBe('ok')
  await limits.set(group, {})
  use(1_000_000, 1_000_000)
  expect(await allow('say', { id: 't' })).toBe('ok')
  expect(await limits.allow(other, undefined, 'say')).toEqual({ state: 'ok' })
})

it('到线的卡写明用了多少、上限多少、挡住哪件；说不出是哪件就不写', async () => {
  await limits.set(group, { day: 100, task: 50 })
  use(120)
  expect(await limits.view(group)).toEqual({ day: 100, task: 50, used: 120, hit: { kind: 'day', used: 120, max: 100, digest: expect.any(String) } })
  await allow('open', { title: '加一个搜索框' })
  expect(await hit()).toEqual({ kind: 'day', used: 120, max: 100, held: '加一个搜索框' })
  await allow('say')
  expect(await hit()).toEqual({ kind: 'day', used: 120, max: 100 })
  use(90, 60)
  // 做完很久的事用得多，不出卡；要接着做被挡住了才出。
  expect(await hit()).toBeUndefined()
  await allow('delegate', { id: 't', title: '首页' })
  expect(await hit()).toEqual({ kind: 'task', used: 60, max: 50, task: 't', title: '首页' })
  await allow('say', { id: 'u' })
  expect(await hit()).toEqual({ kind: 'task', used: 60, max: 50, task: 'u' })
})

it('当天再加：从现在用到的地方往上加，加的只管今天', async () => {
  await limits.set(group, { day: 100 })
  use(130)
  // 已经超出一些：加 20 就是还能用 20，不是加完仍然到线。
  expect(await more(20)).toEqual({ state: 'ok' })
  expect(await allow('say')).toBe('ok')
  expect((await limits.view(group)).day).toBe(100)
  use(149)
  expect(await allow('say')).toBe('ok')
  use(150)
  expect(await allow('say')).toBe('blocked')
  expect(await hit()).toEqual({ kind: 'day', used: 150, max: 150 })
  expect(await more(10)).toEqual({ state: 'ok' })
  open()
  use(159)
  expect(await allow('say')).toBe('ok')
  now = time(0, 0, 1)
  use(99)
  expect(await allow('say')).toBe('ok')
  use(100)
  expect(await allow('say')).toBe('blocked')
})

it('每件事再加只管那一件，也只管今天', async () => {
  await limits.set(group, { day: 1000, task: 50 })
  use(100, 60)
  await allow('say', { id: 't', title: '首页' })
  expect(await more(20)).toEqual({ state: 'ok' })
  expect(await allow('say', { id: 't' })).toBe('ok')
  use(100, 79)
  expect(await allow('say', { id: 't' })).toBe('ok')
  use(100, 80)
  expect(await allow('say', { id: 't' })).toBe('blocked')
  use(100, 60)
  expect(await allow('say', { id: 'u' })).toBe('blocked')
  // 给另一件加、给一天加，都不碰这一件的。
  await more(5)
  use(1000, 70)
  await more(100)
  expect(await allow('say', { id: 't' })).toBe('ok')
  now = time(0, 5, 1)
  use(5, 70)
  expect(await allow('say', { id: 't' })).toBe('blocked')
  // 第二天给别的事加，昨天给这件加的不会跟着又算数。
  await more(1)
  use(5, 71)
  expect(await allow('say', { id: 't' })).toBe('blocked')
  use(5, 60)
  expect(await allow('say', { id: 'u' })).toBe('blocked')
  await more(10)
  use(5, 70)
  expect(await allow('say', { id: 'u' })).toBe('blocked')
})

it('改大改小都立刻按新数算；没改的那一格，今天加过的还在', async () => {
  await limits.set(group, { day: 100, task: 50 })
  use(110)
  await more(100)
  await limits.set(group, { day: 100, task: 40 })
  use(209)
  expect(await allow('say')).toBe('ok')
  expect(await limits.set(group, { day: 60, task: 40 })).toEqual({ state: 'ok' })
  use(60)
  expect(await allow('say')).toBe('blocked')
  expect(await hit()).toEqual({ kind: 'day', used: 60, max: 60 })
  await limits.set(group, { day: 61, task: 40 })
  expect(await allow('say')).toBe('ok')
})

it('跨过零点，昨天的数不当成今天的：重新算出来以前算读不到', async () => {
  await limits.set(group, { day: 100 })
  now = time(23, 59)
  use(150)
  await allow('say', { title: '首页' })
  expect((await hit())!.held).toBe('首页')
  now = time(0, 0, 1)
  expect(await limits.allow(group, undefined, 'say')).toMatchObject({ state: 'blocked', kind: 'unread' })
  expect((await limits.view(group)).used).toBeNull()
  use(0)
  expect(await allow('say')).toBe('ok')
  expect(await limits.view(group)).toEqual({ day: 100, used: 0 })
})

it('读不到用量：点「这次继续」只放行一次，这一次引出的派活跟着放行', async () => {
  await limits.set(group, { day: 100 })
  used = null
  expect(await limits.view(group)).toEqual({ day: 100, used: null, missed: true, hit: { kind: 'unread', used: 0, max: 100, idle: true, digest: expect.any(String) } })
  expect(await allow('say')).toBe('blocked')
  expect(await more(1)).toEqual({ state: 'ok' })
  // 到点的自动开工不占他这一次。
  expect(await allow('auto')).toBe('blocked')
  expect(await allow('say', { id: 't', fresh: true })).toBe('ok')
  expect(await allow('direct', { id: 't' })).toBe('ok')
  expect(await allow('delegate', { id: 't' })).toBe('ok')
  expect(await allow('helper', { id: 't' })).toBe('ok')
  expect(await allow('delegate', { id: 'u' })).toBe('blocked')
  expect(await allow('say', { id: 't' })).toBe('blocked')
  // 又读得到了，就按读到的数算，上次放行的作废。
  use(10)
  expect(await allow('say')).toBe('ok')
  used = null
  expect(await allow('delegate', { id: 't' })).toBe('blocked')
})

it('读用量时出错，也算读不到', async () => {
  await limits.set(group, { day: 100 })
  const failing = new Limits({ store, now: () => now, usage: async () => { throw new Error('读不了') }, changed() {} })
  expect(await failing.allow(group, undefined, 'say')).toMatchObject({ kind: 'unread' })
  expect((await failing.view(group)).used).toBeNull()
})

it('今天先停：卡收起来，仍然拦着；重启还记得，明天作废，改了上限也作废', async () => {
  await limits.set(group, { day: 100, task: 50 })
  use(120)
  expect(await more(0)).toEqual({ state: 'ok' })
  expect(await hit()).toMatchObject({ kind: 'day', put: true })
  expect(await allow('say')).toBe('blocked')
  open()
  expect(await hit()).toMatchObject({ kind: 'day', put: true })
  // 别的到线是另一回事，照样出卡。
  use(90, 60)
  await allow('say', { id: 't' })
  expect(await hit()).toEqual({ kind: 'task', used: 60, max: 50, task: 't' })
  use(120)
  await limits.set(group, { day: 110, task: 50 })
  expect(await hit()).toEqual({ kind: 'day', used: 120, max: 110 })
  await more(0)
  now = time(9, 0, 1)
  use(120)
  expect(await hit()).toEqual({ kind: 'day', used: 120, max: 110 })
  // 停了以后又想加，照样能加。
  await more(0)
  await more(5)
  expect(await hit()).toBeUndefined()
  use(125)
  expect(await hit()).toEqual({ kind: 'day', used: 125, max: 125 })
})

it('加给卡上写的那一件：填数时后台又挡住了别的事，也不会加错', async () => {
  await limits.set(group, { day: 1000, task: 50 })
  use(100, 60)
  await allow('say', { id: 't', title: '首页' })
  const shown = await card()
  await allow('check', { id: 'u', title: '后台' })
  expect((await card()).task).toBe('u')
  expect(await limits.more(group, shown, 500)).toEqual({ state: 'ok' })
  expect((await extra())?.tasks).toEqual({ t: 510 })
  expect(await allow('say', { id: 't' })).toBe('ok')
  expect(await allow('check', { id: 'u' })).toBe('blocked')
  // 今天先停也是停他看到的那一件。
  await limits.more(group, await card(), 0)
  expect(await hit()).toMatchObject({ task: 'u', put: true })
})

it.each([500, 0])('现在的情形和他看到的那张卡对不上：什么都不存，请他再看（点的是 %i）', async tokens => {
  await limits.set(group, { day: 100, task: 50 })
  const cards: [string, () => void | Promise<unknown>, () => void | Promise<unknown>][] = [
    ['看的是一件事到线，点的时候全天也到线了', () => use(90, 60), () => use(100, 60)],
    ['看的是读不到用量，点的时候读到了，已经超了', () => { used = null }, () => use(120)],
    ['看的是读不到用量，点的时候读到了，没到线', () => { used = null }, () => use(20)],
    ['看的是今天到线，点的时候读不到用量', () => use(120), () => { used = null }],
    ['又用掉了一些', () => use(120), () => use(121)],
    ['看的是昨天的卡，今天碰巧也用了这么多', () => use(120), () => { now = time(12, 0, 1); use(120) }],
    ['别处改了上限', () => use(120), () => limits.set(group, { day: 110, task: 50 })],
    ['读不到用量时，挡住的换成了他后来说的另一句', async () => { used = null; await allow('say', { id: 'u' }) }, () => allow('say', { id: 'w' })],
  ]
  for (const [name, before, after] of cards) {
    now = time(12)
    await limits.set(group, { day: 100, task: 50 })
    use(90, 60)
    await allow('say', { id: 't', title: '首页' })
    await before()
    const shown = await card()
    await after()
    expect(await limits.more(group, shown, tokens), name).toEqual({ state: 'changed' })
    expect(await extra(), name).toBeUndefined()
    used = null
    expect(await allow('say', { id: 't' }), name).toBe('blocked')
  }
})

it('点两下「加上」只加一次', async () => {
  await limits.set(group, { day: 100 })
  use(120)
  const shown = await card()
  const answers = await Promise.all([limits.more(group, shown, 30), limits.more(group, shown, 30)])
  expect(answers).toEqual([{ state: 'ok' }, { state: 'changed' }])
  expect((await extra())?.day?.tokens).toBe(50)
})

it('「这次继续」只放行卡上写的那一件，后台的事先来也占不掉', async () => {
  await limits.set(group, { day: 100 })
  used = null
  await allow('say', { id: 't', title: '首页' })
  // 后台也被挡住，卡上仍写他自己的那句：不然他点了继续，放行的却是后台的。
  await allow('check', { id: 'u', title: '后台' })
  expect(await hit()).toMatchObject({ held: '首页' })
  expect(await more(1)).toEqual({ state: 'ok' })
  for (const what of ['check', 'delegate', 'helper', 'auto'] as const) for (const id of ['u', 't']) expect(await allow(what, { id }), `${what} ${id}`).toBe('blocked')
  expect(await allow('say', { id: 'u' })).toBe('blocked')
  expect(await allow('say', { id: 't' })).toBe('ok')
  for (const what of ['delegate', 'check', 'helper'] as const) {
    expect(await allow(what, { id: 'u' }), what).toBe('blocked')
    expect(await allow(what, { id: 't' }), what).toBe('ok')
  }
  expect(await allow('say', { id: 't' })).toBe('blocked')
})

it('「这次继续」：另开一件事，再点一次换了编号也认得；开成后引出的派活跟着它的编号', async () => {
  await limits.set(group, { day: 100 })
  used = null
  await allow('open', { id: 'n1', title: '加一个搜索框', fresh: true })
  await more(1)
  expect(await allow('check', { id: 'u' })).toBe('blocked')
  expect(await allow('open', { id: 'n2', title: '加一个搜索框', fresh: true })).toBe('ok')
  expect(await allow('delegate', { id: 'u' })).toBe('blocked')
  expect(await allow('delegate', { id: 'n2' })).toBe('ok')
})

it('「这次继续」：挡住的是总负责派活，他让这件事接着做，或它自己再派，都算这一次', async () => {
  await limits.set(group, { day: 100 })
  used = null
  await allow('delegate', { id: 't', title: '首页' })
  await more(1)
  expect(await allow('check', { id: 'u' })).toBe('blocked')
  expect(await allow('say', { id: 't' })).toBe('ok')
  expect(await allow('delegate', { id: 't' })).toBe('ok')
  await allow('delegate', { id: 'u' })
  await more(1)
  expect(await allow('helper', { id: 'u' })).toBe('ok')
  expect(await allow('say', { id: 'u' })).toBe('blocked')
})

it('「这次继续」：卡上没写挡住谁，或挡住的是不补跑的自动开工，放行他接下来的一句', async () => {
  await limits.set(group, { day: 100 })
  for (const before of [undefined, 'auto'] as const) {
    open()
    used = null
    if (before) await allow(before, { title: '每天整理' })
    await more(1)
    expect(await allow('check', { id: 'u' })).toBe('blocked')
    expect(await allow('auto')).toBe('blocked')
    // 后台的又被挡了一次，不影响已经点过的。
    expect(await allow('say', { id: 't' })).toBe('ok')
  }
})

it.each([
  ['挡住的是他自己那句，要再发一次', 'say', { id: 't', title: '首页' }, 'again', { held: '首页' }],
  ['挡住的是后台的活，让它接着做就行', 'check', { id: 't', title: '首页' }, 'on', { held: '首页' }],
  ['没挡住什么，接下来的一句能开始', undefined, undefined, 'next', { idle: true }],
] as const)('点了「这次继续」，卡上看得出已经可以了；用掉以后没有：%s', async (_name, what, task, go, more_) => {
  await limits.set(group, { day: 100 })
  used = null
  if (what) await allow(what, task)
  // 先点了停下又想继续的，停下的记号也要去掉。
  await more(0)
  expect(await hit()).toMatchObject({ put: true })
  const shown = await card()
  expect(await limits.more(group, shown, 1)).toEqual({ state: 'ok' })
  expect(await hit()).toEqual({ kind: 'unread', used: 0, max: 100, go, ...more_ })
  expect(await extra()).toEqual({ day: { date: expect.any(String), tokens: 0 } })
  // 手上这张卡没有因为他点过就过时。
  const again = await card()
  expect(await limits.more(group, again, 1)).toEqual({ state: 'ok' })
  expect(await allow('say', { id: 't' })).toBe('ok')
  expect((await hit())!).not.toHaveProperty('go')
  use(10)
  expect(await hit()).toBeUndefined()
})

it('没填上限，读用量再慢也马上交出来；读到了说一声，后来数变了不再说', async () => {
  let gate = Promise.withResolvers<Used>()
  limits = new Limits({ store, now: () => now, usage: () => gate.promise, changed: () => { told++ } })
  const usual = { days: [10, 900, 30], tasks: [5, 1, 3] }
  expect(await limits.view(group)).toEqual({ used: null })
  expect(await limits.view(group)).toEqual({ used: null })
  gate.resolve({ at: now, day: 7, ...usual })
  await expect.poll(() => told).toBeGreaterThan(0)
  gate = Promise.withResolvers()
  told = 0
  // 又在读：先交上次读到的。
  expect(await limits.view(group)).toEqual({ used: 7, usual: { day: 30, task: 3 } })
  gate.resolve({ at: now, day: 8, ...usual })
  await expect.poll(async () => (await limits.view(group)).used).toBe(8)
  expect(told).toBe(0)
})

it('填了上限、还没读完：不写成读不到用量；读完到线了才出卡，并说一声', async () => {
  await limits.set(group, { day: 100 })
  const gate = Promise.withResolvers<Used>()
  limits = new Limits({ store, now: () => now, usage: () => gate.promise, changed: () => { told++ } })
  expect(await limits.view(group)).toEqual({ day: 100, used: null, missed: true })
  gate.resolve({ at: now, day: 120 })
  await expect.poll(() => told).toBe(1)
  expect(await limits.view(group)).toMatchObject({ used: 120, hit: { kind: 'day', used: 120 } })
  expect(told).toBe(1)
})

it('填了上限、这次没读到用量，要说得出来；没填上限、读到了的不说', async () => {
  await limits.set(group, { task: 50 })
  used = null
  expect(await limits.view(group)).toMatchObject({ used: null, missed: true, hit: { idle: true } })
  await allow('say', { id: 't' })
  expect(await limits.view(group)).toMatchObject({ missed: true, hit: { kind: 'unread' } })
  use(10)
  expect(await limits.view(group)).toEqual({ task: 50, used: 10 })
  used = null
  await limits.set(group, {})
  expect(await limits.view(group)).toEqual({ used: null })
})

it('挡住过的事后来开成了，下午再到线，卡上不再写它', async () => {
  await limits.set(group, { day: 100 })
  use(100)
  await allow('open', { title: '加一个搜索框' })
  await more(50)
  expect(await allow('open', { title: '加一个搜索框' })).toBe('ok')
  use(150)
  expect(await hit()).toEqual({ kind: 'day', used: 150, max: 150 })
  // 读不到用量时放行的也一样。
  used = null
  await allow('say', { id: 't', title: '首页' })
  await more(1)
  await allow('say', { id: 't', title: '首页' })
  expect(await hit()).toEqual({ kind: 'unread', used: 0, max: 100, idle: true })
  // 上限清掉的时候做成的也一样。
  use(200)
  await allow('say', { title: '首页' })
  await limits.set(group, {})
  await allow('say', { title: '首页' })
  await limits.set(group, { day: 100 })
  expect(await hit()).toEqual({ kind: 'day', used: 200, max: 100 })
})

it('一件事到线，别的事照常开始，不会把它的卡弄没', async () => {
  await limits.set(group, { day: 1000, task: 50 })
  use(100, 60)
  await allow('say', { id: 't', title: '首页' })
  use(100, 10)
  expect(await allow('say', { id: 'u' })).toBe('ok')
  use(100, 60)
  expect(await hit()).toMatchObject({ task: 't', title: '首页' })
  use(100, 40)
  expect(await allow('say', { id: 't' })).toBe('ok')
  use(100, 60)
  expect(await hit()).toBeUndefined()
})

it('平时用多少取中间那个数，记录不够就不写', async () => {
  const view = async (days: number[], tasks: number[]) => { used = { at: now, day: 1, days, tasks }; return (await limits.view(group)).usual }
  expect(await view([10, 900, 30], [5, 1, 3, 100])).toEqual({ day: 30, task: 4 })
  expect(await view([10, 900], [5, 1, 3])).toBeUndefined()
  expect(await view([10, 900, 30], [5, 1])).toBeUndefined()
})

it('填的数不对、没到线却点再加、没存上，都不算成', async () => {
  for (const bad of [{ day: 0 }, { day: -1 }, { task: 1.5 }, { task: NaN }, { day: '5' as unknown as number }]) expect(await limits.set(group, bad)).toEqual({ state: 'failed', why: '填一个大于 0 的数，或者空着。' })
  await limits.set(group, { day: 100 })
  use(100)
  const old = await card()
  use(1)
  expect(await limits.more(group, old, 5)).toEqual({ state: 'changed' })
  expect(await limits.more(group, { digest: undefined as unknown as string }, 5)).toEqual({ state: 'changed' })
  use(100)
  for (const bad of [-5, 1.5, NaN, '5' as unknown as number]) expect(await more(bad)).toEqual({ state: 'failed', why: '填一个大于 0 的数，或者空着。' })
  await chmod(join(root, 'projects', groupId(group)), 0o500)
  expect(await more(5)).toEqual({ state: 'failed', why: '没存上，再试一次。' })
  expect(await limits.set(group, { day: 200 })).toEqual({ state: 'failed', why: '没存上，再试一次。' })
  expect(await allow('say')).toBe('blocked')
})

it('这份记录坏了：上限停用，不当成空的接着写；别的内容不动', async () => {
  const file = join(root, `projects/${groupId(group)}/settings.json`)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, '{')
  expect(await allow('say')).toBe('ok')
  expect(await limits.view(group)).toEqual({ used: 0 })
  expect(await limits.set(group, { day: 1 })).toEqual({ state: 'failed', why: '同意过的步骤、网址和用量上限读不出来，没有存上。' })
  expect(await readFile(file, 'utf8')).toBe('{')
  const site = { url: 'https://example.com', on: true, at: now }
  await writeFile(file, JSON.stringify({ version: 1, site }))
  await limits.set(group, { day: 1 })
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, site, limits: { day: 1 } })
})
