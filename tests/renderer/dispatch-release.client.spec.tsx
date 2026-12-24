// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { CommandsView, PatrolView, ProjectBridge, ProjectSnapshot, ReleasePlan, ReleaseRun, ReleaseView } from '../../src/shared/project.ts'
import { MonitorBackups } from '../../src/renderer/workbench/MonitorBackups.tsx'
import { ReleaseLivePage, ReleasePlanPage } from '../../src/renderer/workbench/DispatchRelease.tsx'
import { WatchRows } from '../../src/renderer/workbench/DispatchWatch.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const now = new Date('2026-12-23T10:10:00').getTime(), ROOT = 'dir:/示例/换书站'
type Run = ReleaseRun & { doing?: 'run' | 'verify' | 'look' }
const site: PatrolView = { site: 'https://example.com', on: false, asked: true, gaps: [] }, bare: PatrolView = { on: false, gaps: [] }
const runOf = (more: Partial<Run>): Run => ({ id: 'r', kind: 'release', version: now, startedAt: now, state: 'live', ...more })
const snap = (run: Partial<Run>, more: { patrol?: PatrolView; release?: Partial<ReleaseView>; commands?: CommandsView } = {}): ProjectSnapshot =>
  ({ stage: { state: 'doing', step: 0, passed: [] }, patrol: more.patrol ?? site, release: { pending: 0, history: [], now: runOf(run), ...more.release }, limits: { used: 0 }, broken: [], letters: [], ...(more.commands && { commands: more.commands }) })
const fake = (more: Partial<ProjectBridge> = {}) => ({ onChange: () => () => {}, ...more }) as unknown as ProjectBridge
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(5) })
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const live = (snapshot: ProjectSnapshot, more: Partial<ProjectBridge> = {}, onQuote = vi.fn()) => render(<ReleaseLivePage root={ROOT} snapshot={snapshot} bridge={fake(more)} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={onQuote} />)
const said = () => document.querySelector('[data-page="live"]')!.textContent!
vi.useFakeTimers({ now })
afterEach(cleanup)

it('没填网址：不说「网站能打开」，三个「我看过了」照样点得到', async () => {
  const markRelease = vi.fn(async () => ({ state: 'ok' as const }))
  live(snap({ proof: 'reachable' }, { patrol: bare, release: { live: { version: now, at: now, proof: 'reachable' } } }), { markRelease })
  expect(screen.getByRole('status').textContent).toContain('步骤跑完了，但没法确认交付的是不是')
  expect(said()).not.toContain('网站')
  expect(screen.queryByRole('button', { name: '打开网站' })).toBeNull()
  for (const name of ['我看过了，是新的', '我看过了，没变', '不对劲']) { fireEvent.click(button(name)); await settle() }
  expect(markRelease.mock.calls).toEqual([[ROOT, 'r', 'live'], [ROOT, 'r', 'unchanged'], [ROOT, 'r', 'bad']])
})

it('没填网址：不清楚、不对劲时也不提网站，让它查的话跟着换', () => {
  const onQuote = vi.fn(), { unmount } = live(snap({ state: 'unclear' }, { patrol: bare }))
  expect(screen.getByRole('status').textContent).toContain('请自己看一眼，再告诉我是哪种')
  expect(button('我看过了，是新的')).toBeTruthy()
  expect(said()).not.toContain('网站')
  unmount()
  live(snap({ state: 'failed', cause: 'bad' }, { patrol: bare }), {}, onQuote)
  expect(screen.getByRole('status').textContent).toContain('你看过了：不对劲')
  fireEvent.click(button('让它查'))
  expect(onQuote.mock.calls[0]![0]).toMatch(/^交付以后不对劲/u)
  expect(said()).not.toContain('网站')
})

it('不清楚时不咬定是监控台关掉了', () => {
  const onQuote = vi.fn()
  live(snap({ state: 'unclear' }), {}, onQuote)
  expect(screen.getByRole('status').textContent).toContain('没能确认做到了哪一步。监控台没有接着做，也没有重来。请打开网站看一眼')
  expect(said()).not.toContain('关掉')
  fireEvent.click(button('让它查'))
  expect(onQuote.mock.calls[0]![0]).toMatch(/没能确认做完没有/u)
})

it.each([
  ['run', 'running', '停下', '可能只做了一半'],
  ['verify', 'verifying', '停下核实', '停的只是核实，上线的步骤已经跑完'],
  ['look', 'verifying', '停下核对', '只是不再核对，别的都不变'],
] as const)('正在跑的是 %s 时能停下，点之前写明停的是什么，焦点在不停的那个上', async (doing, state, name, body) => {
  const stopRelease = vi.fn(async () => true)
  live(snap({ state, doing }), { stopRelease })
  fireEvent.click(button(name))
  expect(screen.getByRole('alertdialog').textContent).toContain(body)
  expect(document.activeElement?.textContent).toBe('接着等')
  expect(stopRelease).not.toHaveBeenCalled()
  fireEvent.click(button(name)); await settle()
  expect(stopRelease).toHaveBeenCalledWith(ROOT)
})

it('问到一半换到了下一步：收起原来那句，不让他照着旧的点', () => {
  const page = (run: Partial<Run>) => <ReleaseLivePage root={ROOT} snapshot={snap(run)} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={() => {}} />
  const { rerender } = render(page({ state: 'running', doing: 'run' }))
  fireEvent.click(button('停下'))
  rerender(page({ state: 'verifying', doing: 'verify' }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(button('停下核实')).toBeTruthy()
  rerender(page({ state: 'live', proof: 'version' }))
  expect(screen.queryByRole('button', { name: /^停下/u })).toBeNull()
})

it('重开后还在跑：不管写的是哪种结果都说清楚，也停得下', () => {
  const { unmount } = live(snap({ state: 'failed', alive: true, doing: 'look' }))
  expect(screen.getByRole('status').textContent).toContain('刚才的核对还在跑，这期间不能开始新的上线')
  expect(button('停下核对')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '再核对一次' })).toBeNull()
  unmount()
  live(snap({ state: 'unclear', alive: true, doing: 'run' }))
  expect(screen.getByRole('status').textContent).toContain('刚才的步骤还在跑，这期间不能开始新的上线。可以等它跑完，也可以停下。')
  expect(screen.queryByRole('group', { name: '你看到的是哪种' })).toBeNull()
  expect(button('停下')).toBeTruthy()
})

it('再核对时不说「步骤跑完了」', () => {
  const { unmount } = live(snap({ state: 'verifying', doing: 'look' }))
  expect(screen.getByRole('status').textContent).toBe('正在核对线上是哪一版')
  unmount()
  live(snap({ state: 'verifying', doing: 'verify' }))
  expect(screen.getByRole('status').textContent).toContain('步骤跑完了，正在核实')
})

it('上线了没核实到版本：有点过头的核实步骤才给「再核对一次」', async () => {
  const lookRelease = vi.fn(async () => ({ state: 'ok' as const })), commands = (agreed: boolean): CommandsView => ({ digest: 's', items: [{ kind: 'verify', say: '看版本', run: '看', agreed }] })
  const seen = { live: { version: now, at: now, proof: 'reachable' as const } }
  const { unmount } = live(snap({ proof: 'reachable' }, { release: seen, commands: commands(false) }))
  expect(screen.queryByRole('button', { name: '再核对一次' })).toBeNull()
  unmount()
  live(snap({ proof: 'reachable' }, { release: seen, commands: commands(true) }), { lookRelease })
  fireEvent.click(button('再核对一次')); await settle()
  expect(lookRelease).toHaveBeenCalledWith(ROOT, 'r')
})

it.each(['release', 'rollback'] as const)('%s 核实的步骤分不出是哪一版：标题照旧，说明写清它说的不算、请他自己看，不放「再核对一次」；没成功、不清楚的也有三种可点', async kind => {
  const commands: CommandsView = { digest: 's', items: [{ kind: 'verify', say: '看版本', run: '看', agreed: true }] }, seen = { live: { version: now, at: now, proof: 'reachable' as const } }
  const { unmount } = live(snap({ kind, proof: 'reachable', blind: true }, { release: seen, commands }))
  const text = screen.getByRole('status').textContent!
  expect(text).toContain('网站能打开，但没法确认是不是')
  expect(text).toContain('换一个版本去问，它也说「是」，或者前后说得不一样，所以它说的不算数。请打开网站看一眼，再告诉我是哪种。想让监控台自己认，在群里让总负责把版本编号写进网站，核实时到网站上找这个编号。')
  expect(text).not.toContain('没有写怎么核实')
  expect(screen.getByRole('group', { name: '你看到的是哪种' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '再核对一次' })).toBeNull()
  unmount()
  const bareOne = live(snap({ kind, proof: 'reachable', blind: true }, { patrol: bare, release: seen, commands }))
  expect(screen.getByRole('status').textContent).toContain('请自己看一眼，再告诉我是哪种')
  expect(said()).not.toContain('网站')
  bareOne.unmount()
  for (const state of ['failed', 'unclear'] as const) {
    const page = live(snap({ kind, state, blind: true }, { commands }))
    expect(screen.queryByRole('button', { name: '再核对一次' }), state).toBeNull()
    expect(button('让它查')).toBeTruthy()
    expect(screen.getByRole('group', { name: '你看到的是哪种' }), state).toBeTruthy()
    expect(screen.getByRole('status').textContent, state).toContain('核实的步骤分不出线上是哪一版')
    page.unmount()
  }
  // 没有写核实步骤的，不怪核实步骤。
  live(snap({ kind, state: 'failed', blind: true }))
  expect(screen.getByRole('status').textContent).toContain('项目没有写怎么核实版本。请打开网站看一眼，再告诉我是哪种。')
  expect(screen.getByRole('group', { name: '你看到的是哪种' })).toBeTruthy()
})

it('步骤一行都没跑的那次：写没成功，线上照原来的写，不说还没核实', () => {
  live(snap({ state: 'failed', still: true, tail: '还没有开始上线，线上没有动过。' }, { release: { live: { version: now, at: now, proof: 'version' } } }))
  const text = screen.getByRole('status').textContent!
  expect(text).toContain('这次上线没成功')
  expect(text).toContain('线上是')
  expect(text).not.toContain('还没核实')
  expect(screen.queryByRole('group', { name: '你看到的是哪种' })).toBeNull()
  expect(button('再核对一次')).toBeTruthy()
})

it.each(['release', 'rollback'] as const)('上线记录是单独取回来的（%s）：写不清楚线上是哪一版，按哪一版来问，定了以前不给退回', async kind => {
  const markRelease = vi.fn(async () => ({ state: 'ok' as const })), onQuote = vi.fn(), day = 86_400_000
  const row = (id: string, version: number, end: 'ok' | 'unclear' | 'kept') => ({ id, kind: 'release' as const, version, at: version, end })
  const release = { live: { version: now - day, at: now - day, proof: 'version' as const }, history: [row('r', now - day, 'unclear'), row('b', now - 2 * day, 'kept'), row('a', now - 3 * day, 'ok')] }
  const { unmount } = live(snap({ kind, state: 'unclear', version: now - day }, { release }), { markRelease }, onQuote)
  const text = screen.getByRole('status').textContent!
  expect(text).toContain('不清楚线上是哪一版')
  expect(text).toContain('备份以后上线过的不在里面。请打开网站看一眼')
  expect(text).not.toContain('做到了哪一步')
  expect(said()).not.toContain('没有上一版可退')
  expect(screen.queryByRole('button', { name: '退回上一版' })).toBeNull()
  const names = within(screen.getByRole('group', { name: '你看到的是哪种' })).getAllByRole('button').map(item => item.textContent!)
  expect(names).toEqual(['我看过了，是昨天 10:10 的版本', expect.stringMatching(/^我看过了，是.*20.*10:10 的版本$/u)])
  for (const name of names) { fireEvent.click(button(name)); await settle() }
  expect(markRelease.mock.calls).toEqual([[ROOT, 'r', 'live'], [ROOT, 'r', 'unchanged']])
  expect(button('重新看清单')).toBeTruthy()
  expect(button('再核对一次')).toBeTruthy()
  fireEvent.click(button('让它查'))
  expect(onQuote.mock.calls[0]![0]).toContain('不清楚线上是哪一版')
  unmount()
  // 以前没有上过别的，就只有一种可说；没填网址的不提网站。
  live(snap({ kind, state: 'unclear', version: now - day }, { patrol: bare, release: { ...release, history: release.history.slice(0, 1) } }))
  expect(within(screen.getByRole('group', { name: '你看到的是哪种' })).getAllByRole('button')).toHaveLength(1)
  expect(screen.getByRole('status').textContent).toContain('备份以后交付过的不在里面。请自己看一眼')
  expect(said()).not.toContain('网站')
})

it('后来才写的核实步骤他还没点过同意：不说它分不出版本，写明去哪里看、点同意；点过以后请他再核对', () => {
  const steps = (more: object): CommandsView => ({ digest: 's', items: [{ kind: 'verify', say: '看版本', run: '看', agreed: false, ...more }] }), seen = { live: { version: now, at: now, proof: 'reachable' as const } }
  const text = (...args: Parameters<typeof snap>) => { const { unmount } = live(snap(...args)), found = [screen.getByRole('status').textContent!, said()]; unmount(); return found as [string, string] }
  const failed: Partial<Run> = { state: 'failed', blind: true }
  for (const [run, more, name] of [[failed, {}, '重新看清单'], [{ ...failed, kind: 'rollback' }, { previous: now - 1 }, '退回上一版'], [{ proof: 'reachable' }, { ...seen, pending: 1 }, '看上线清单']] as [Partial<Run>, Partial<ReleaseView>, string][]) {
    const [status, page] = text(run, { release: more, commands: steps({}) })
    expect(status).toContain(`核实的步骤写好了，你还没看过。点「${name}」，看一眼步骤，点「可以，用这一份」，回到这里就能「再核对一次」。也可以打开网站看一眼，再告诉我是哪种。`)
    expect(status).not.toMatch(/分不出|没有写怎么核实/u)
    // 说的那个按钮，这一页上真的有。
    expect(page.split(name)).toHaveLength(3)
  }
  expect(text(failed, { patrol: bare, commands: steps({}) })[1]).not.toMatch(/网站|线上/u)
  // 点过头的旧步骤问过、分不出，后来又改了：说的是跑过的那份，记着分不出的也不能再核对。
  expect(text(failed, { commands: steps({ was: '旧的' }) })[0]).toContain('核实的步骤分不出线上是哪一版')
  const [agreed, page] = text({ proof: 'reachable' }, { release: seen, commands: steps({ agreed: true }) })
  expect(agreed).toContain('还没核实出线上是不是这一版。点「再核对一次」，或者打开网站看一眼，再告诉我是哪种。')
  expect(page).toMatch(/再核对一次.*再核对一次/u)
  const using = text({ proof: 'reachable' }, { patrol: bare, release: seen, commands: steps({ agreed: true }) })[1]
  expect(using).toContain('还没核实出现在用的是不是这一版。')
  expect(using).not.toMatch(/网站|线上/u)
})

it('取回上线记录后没说是哪一版，再上一次又没开始：不说没有上一版可退，请他先收掉这一次', () => {
  const release = { live: { version: now - 1, at: now, proof: 'version' as const } }
  const { unmount } = live(snap({ state: 'failed' }, { release }))
  expect(said()).toContain('先点「再核对一次」收掉这一次，再说线上是哪一版，定了才能退回。')
  expect(said()).not.toContain('没有上一版可退')
  expect(button('再核对一次')).toBeTruthy()
  unmount()
  const using = live(snap({ state: 'failed' }, { patrol: bare, release }))
  expect(said()).toContain('再说现在用的是哪一版')
  using.unmount()
  // 真的没有上一版的照旧。
  for (const more of [{ state: 'failed', still: true }, { state: 'failed' }] as Partial<Run>[]) {
    const page = live(snap(more, more.still ? { release } : {}))
    expect(said()).toContain('没有上一版可退。')
    page.unmount()
  }
})

it('他说过不对劲、又核对出就是这一版：两句都写', () => {
  live(snap({ state: 'failed', cause: 'bad', proof: 'version' }))
  expect(screen.getByRole('status').textContent).toMatch(/你看过了：网站打不开，或者不对劲.*核对过了，线上确实是这一版。/u)
})

const plan: ReleasePlan = { digest: 'p', kind: 'release', version: now, changes: [], files: [], left: { files: [], things: [] }, risks: {}, carry: [], back: 'none', cannot: [], steps: [] }
const sheet = (kind: 'release' | 'rollback', read: ProjectBridge['plan']) => render(<ReleasePlanPage root={ROOT} kind={kind} snapshot={snap({})} bridge={fake({ plan: read })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
it('上线清单写明装好的依赖不在这一版里', async () => {
  sheet('release', async () => plan); await settle()
  expect(screen.getByRole('heading', { name: '这次不会带上的' }).parentElement!.textContent).toContain('装好的依赖直接用项目文件夹里现有的，不在你同意的这一版里。')
})
it('上线记录是取回来的、没定线上是哪一版：上线清单不说换下哪版，退回清单写明可能更旧；没填网址的不提线上', async () => {
  const shown = async (kind: 'release' | 'rollback', more: Partial<ReleasePlan>, patrol = site) => {
    const { unmount } = render(<ReleasePlanPage root={ROOT} kind={kind} snapshot={snap({}, { patrol })} bridge={fake({ plan: async () => ({ ...plan, kind, adrift: true, check: { state: 'passed', at: now }, ...more }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
    await settle()
    const text = document.querySelector(`[data-page="${kind}"]`)!.textContent!
    unmount()
    return text
  }
  const from = now - 86_400_000, swap = await shown('release', { from }), back = await shown('rollback', { from, version: from, half: true })
  expect(swap).toMatch(/放到线上。上一次核实过的是昨天 10:10 的版本，线上是不是它不清楚。/u)
  expect(swap).not.toContain('换下')
  expect(back).toContain('没有做完，可能停在一半')
  expect(back).toContain('上线记录是从备份取回来的，不清楚这次以前线上是哪一版。会回到记录里最后核实过的那一版，可能比原来的旧。')
  // 记录里一版核实过的都没有：不能说成第一次上线。
  const first = await shown('release', {})
  expect(first).toContain('上线记录是从备份取回来的，线上是哪一版不清楚。')
  expect(first).toContain('没有上一版可退。')
  expect(first).not.toMatch(/第一次|第一版/u)
  expect(await shown('release', { from }, bare)).toMatch(/上一次核实过的是昨天 10:10 的版本，现在用的是不是它不清楚。/u)
  expect(await shown('release', {}, bare)).toContain('交付记录是从备份取回来的，现在用的是哪一版不清楚。')
  expect(await shown('rollback', { from }, bare)).toContain('交付记录是从备份取回来的，不清楚这次以前用的是哪一版。')
  for (const kind of ['release', 'rollback'] as const) for (const more of [{ from }, {}]) expect(await shown(kind, more, bare), kind).not.toMatch(/线上|上线/u)
})
it('不会带上的里有子模块：照后台写的列，不说成改了没提交', async () => {
  sheet('release', async () => ({ ...plan, left: { files: ['首页.html', '外观/主题（另一个仓库的内容，步骤里取了才会带上）'], things: [] } })); await settle()
  const list = screen.getByRole('heading', { name: '这次不会带上的' }).parentElement!
  expect(within(list).getAllByRole('listitem').map(item => item.textContent)).toEqual(['改了没提交的文件：首页.html', '外观/主题（另一个仓库的内容，步骤里取了才会带上）'])
})

/** 清单页，读出来的由测试换；reload 让它再读一遍（后台说有变化时就是这样）。 */
const moving = async (kind: 'release' | 'rollback', more: Partial<ProjectBridge> = {}, props: { onRefresh?: () => void; onQuote?: (text: string) => void; commands?: CommandsView } = {}) => {
  let read: ProjectBridge['plan'] = async () => ({ ...plan, kind, check: { state: 'passed', at: now } }), tell = () => {}
  const bridge = fake({ plan: (...args) => read(...args), onChange: listener => { tell = listener; return () => {} }, ...more })
  const page = (commands?: CommandsView) => <ReleasePlanPage root={ROOT} kind={kind} snapshot={snap({}, { release: { previous: { version: now - 1, at: now - 1 } } as Partial<ReleaseView>, ...(commands && { commands }) })} bridge={bridge} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={props.onQuote ?? (() => {})} onRefresh={props.onRefresh} />
  const { rerender } = render(page(props.commands))
  await settle()
  return { next: async (other: ProjectBridge['plan']) => { read = other; act(() => tell()); await act(async () => { await vi.advanceTimersByTimeAsync(2_000) }) }, commands: (now: CommandsView) => rerender(page(now)) }
}
it('打开清单那一次说明是重新打开的；群里有动静、自己刷新时不说，免得没通过的检查从头再查', async () => {
  const read = vi.fn<ProjectBridge['plan']>(async (_key, kind) => ({ ...plan, kind, check: { state: 'failed', at: now } })), { next } = await moving('release', { plan: read })
  await next(read)
  await next(read)
  expect(read.mock.calls).toEqual([[ROOT, 'release', true], [ROOT, 'release', false], [ROOT, 'release', false]])
})
const ticks = () => screen.queryAllByRole('checkbox') as HTMLInputElement[]
it.each([['release', /^同意，上线/u], ['rollback', /^同意，退回/u]] as const)('%s：勾满以后有一次没读成，再读到的内容不一样——勾全清、写明变了、点不了同意', async (kind, name) => {
  const { next } = await moving(kind)
  ticks().forEach(box => fireEvent.click(box))
  expect([ticks().length > 0, button(name).disabled]).toEqual([true, false])
  await next(async () => { throw new Error('断了') })
  await next(async () => ({ ...plan, kind, digest: 'p2', check: { state: 'passed', at: now } }))
  expect(ticks().filter(box => box.checked)).toHaveLength(0)
  expect(screen.getByRole('alert').textContent).toMatch(/变/u)
  expect(button(name).disabled).toBe(true)
})

it('有一次没读成、再读到的还是那一份：勾照旧，不说变了', async () => {
  const { next } = await moving('release')
  ticks().forEach(box => fireEvent.click(box))
  await next(async () => { throw new Error('断了') })
  await next(async () => ({ ...plan, check: { state: 'passed', at: now } }))
  expect([ticks().every(box => box.checked), screen.queryByRole('alert')]).toEqual([true, null])
})

it.each([['failed', '修好再告诉我'], ['unrun', '弄好再告诉我']] as const)('自动检查是 %s：能带着最后一段输出让它修，由他自己发', async (state, word) => {
  const onQuote = vi.fn()
  await moving('release', { plan: async () => ({ ...plan, check: { state, tail: '第 3 项不对' } }) }, { onQuote })
  fireEvent.click(button('让它修'))
  expect(onQuote.mock.calls[0]![0]).toContain(word)
  expect(onQuote.mock.calls[0]![0]).toContain('第 3 项不对')
})

const steps = (digest: string, say: string): CommandsView => ({ digest, items: [{ kind: 'release', say, run: say, agreed: false }] })
it('正看着的步骤换成了新的：写明变了，键盘的位置放到那句上；只是重新读了一遍就不说', async () => {
  const { commands } = await moving('release', {}, { commands: steps('s1', '传上去') })
  commands(steps('s1', '传上去'))
  expect(screen.queryByText(t('project.commands.moved.fresh'))).toBeNull()
  commands(steps('s2', '换个地方传'))
  expect(document.activeElement).toBe(screen.getByText(t('project.commands.moved.fresh')))
})

it('清单里同意步骤时已经变了：写明没有算，项目状态和清单都重新读', async () => {
  const onRefresh = vi.fn(), read = vi.fn(async () => plan)
  await moving('release', { plan: read, agreeCommands: async () => ({ state: 'changed' }) }, { commands: steps('s1', '传上去'), onRefresh })
  const before = read.mock.calls.length
  fireEvent.click(screen.getAllByRole('button').find(node => /^可以/u.test(node.textContent!))!); await settle()
  expect(screen.getByText(t('project.commands.moved.late'))).toBeTruthy()
  expect(screen.queryByText(t('project.failed'))).toBeNull()
  expect([onRefresh.mock.calls.length, read.mock.calls.length]).toEqual([1, before + 1])
})

it('历次记录：退回没成写「没退回」，不写成没上去', () => {
  const past = (id: string, kind: 'release' | 'rollback', end: 'kept' | 'bad') => ({ id, kind, version: now, at: now, end })
  live(snap({}, { release: { history: [past('a', 'rollback', 'kept'), past('b', 'rollback', 'bad'), past('c', 'release', 'kept'), past('d', 'release', 'bad')] } }))
  fireEvent.click(button(/^历次上线/u))
  for (const word of ['没退回', '退回了，但不对劲', '没上去', '上去了，但不对劲']) expect(said()).toContain(word)
})

it('有上一版、清单却交不出来：写没读出来，不说没有上一版可退', async () => {
  await moving('rollback', { plan: async () => null })
  expect(document.body.textContent).toContain('清单没读出来')
  expect(document.body.textContent).not.toContain('没有上一版可退')
})

it('上线记录没读出来：不说还没上线过，能再读一次', () => {
  const { release: _none, ...rest } = snap({}), onRefresh = vi.fn()
  render(<ReleaseLivePage root={ROOT} snapshot={rest} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={() => {}} onRefresh={onRefresh} />)
  expect(said()).toContain('上线记录没读出来')
  fireEvent.click(button(t('project.review.retry')))
  expect(onRefresh).toHaveBeenCalledOnce()
})

it.each([['断了', async () => { throw new Error('断了') }], ['交回空的', async () => null]] as const)('备份清单没读出来（%s）：照实写，能再读一次，不写成没有备份', async (_name, broken) => {
  const backups = vi.fn<() => Promise<unknown>>(broken)
  render(<MonitorBackups bridge={fake({ backups: backups as unknown as ProjectBridge['backups'] })} t={t} now={now} />)
  await settle()
  expect(screen.getByRole('alert').textContent).toContain('备份清单没读出来')
  backups.mockResolvedValue({ busy: [], items: [{ id: 'a', at: now, kind: 'hand' }] })
  fireEvent.click(button(t('project.review.retry'))); await settle()
  expect(screen.queryByText('备份清单没读出来')).toBeNull()
  expect(button('恢复…')).toBeTruthy()
})

it('退回清单算不出来写没有上一版；读的时候出错和上线清单一样，请他再试', async () => {
  const shown = async (kind: 'release' | 'rollback', read: ProjectBridge['plan']) => { const { unmount } = sheet(kind, read); await settle(); const text = document.querySelector(`[data-page="${kind}"]`)!.textContent!; unmount(); return text }
  expect(await shown('rollback', async () => null)).toContain('没有上一版可退')
  expect(await shown('rollback', async () => { throw new Error('断了') })).toContain('清单没读出来')
  expect(await shown('release', async () => null)).toContain('清单没读出来')
})

it.each([
  [{ state: 'ok' }, '10:10 看过，打得开'],
  [{ state: 'ok', why: '转到了另一个网址' }, '10:10 看过，打得开，转到了另一个网址'],
  [{ state: 'down', why: '网站不让访问（403）' }, '10:10 看过，打不开：网站不让访问（403）'],
  [{ state: 'ok', why: '会转到 https://www.example.com 开头的网址，填那个才看得准' }, '10:10 看过，打得开，会转到 https://www.example.com 开头的网址，填那个才看得准'],
  [{ state: 'unknown', why: '这台电脑的代理连不上' }, '10:10 没查成：这台电脑的代理连不上'],
  [{ state: 'unknown' }, '10:10 没查成，这台电脑没联网'],
] as const)('巡检 %o 写成「%s」', (last, text) => {
  const { container } = render(<WatchRows root={ROOT} patrol={{ ...site, on: true, last: { at: now, ...last } }} bridge={fake()} t={t} now={now} />)
  expect(container.querySelector('[data-watch] div')!.textContent).toContain(`· ${text}电脑休眠`)
})

it('一直打不开时，原因写在上面那一块，巡检这一行不再写一遍', () => {
  const why = '网站自己出错了（500）'
  const { container } = render(<WatchRows root={ROOT} patrol={{ ...site, on: true, last: { at: now, state: 'down', why }, outage: { since: now, why } }} bridge={fake()} t={t} now={now} />)
  expect(container.querySelector('[data-watch] div')!.textContent).toContain('· 10:10 看过，打不开电脑休眠')
})

it('恢复后对不上的，在「记录备份」下面一句一条；没有就不出', async () => {
  const lines = ['新店：那时还没有这个项目，现在看不到它了；项目文件夹还在', '新店：「开张」的副本还在']
  const { unmount } = render(<MonitorBackups bridge={fake({ backups: async () => ({ busy: [], items: [], elsewhere: lines }) })} t={t} now={now} />)
  await settle()
  expect(screen.getByRole('heading', { name: '恢复后对不上的' })).toBeTruthy()
  expect(screen.getAllByRole('listitem').map(node => node.textContent)).toEqual(lines)
  unmount()
  render(<MonitorBackups bridge={fake({ backups: async () => ({ busy: [], items: [], elsewhere: [] }) })} t={t} now={now} />)
  await settle()
  expect(screen.queryByText('恢复后对不上的')).toBeNull()
})

it('有问题的那份写明原因、不能选，别的照样能选', async () => {
  render(<MonitorBackups bridge={fake({ backups: async () => ({ busy: [], items: [{ id: 'b', at: now, kind: 'day', bad: '少了几个文件' }, { id: 'a', at: now - 3_600_000, kind: 'hand' }] }) })} t={t} now={now} />)
  await settle()
  fireEvent.click(button('恢复…'))
  expect(document.querySelector('[data-backup="b"]')!.textContent).toContain('不能用：少了几个文件')
  expect(screen.getAllByRole('button', { name: /^恢复到这里/u }).map(node => (node as HTMLButtonElement).disabled)).toEqual([true, false])
})
