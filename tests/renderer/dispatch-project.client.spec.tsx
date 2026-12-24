// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { CommitteeCase, Proposal } from '../../src/shared/committee.ts'
import { needsLook, recoveredText, siteProblem, type ProjectBridge, type ProjectSnapshot, type ReleasePlan, type ReleaseRun, type SavedDraft, type SavedLetter, type StageReview, type StageState } from '../../src/shared/project.ts'
import { headline, headId, headText, waits } from '../../src/shared/project-head.ts'
import type { BoardItem, DispatchBridge, GroupChat, GroupInfo, GroupMessage, GroupSay, GroupsSnapshot } from '../../src/shared/dispatch.ts'
import { MonitorBackups } from '../../src/renderer/workbench/MonitorBackups.tsx'
import { DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { MergeCheck } from '../../src/renderer/workbench/DispatchCheck.tsx'
import { LimitCard, LimitsForm } from '../../src/renderer/workbench/DispatchLimits.tsx'
import { WatchRows } from '../../src/renderer/workbench/DispatchWatch.tsx'
import { ProjectNotices, ProjectStrip, resetProjectMemory, useSavedDrafts } from '../../src/renderer/workbench/DispatchProject.tsx'
import { ReleaseLivePage, ReleasePlanPage } from '../../src/renderer/workbench/DispatchRelease.tsx'
import { StagePage } from '../../src/renderer/workbench/DispatchStage.tsx'
import { projectZh } from '../../src/renderer/workbench/locales/project.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { fromWan, wanText } from '../../src/renderer/workbench/monitor/project-view.ts'
import { EMPTY_DRAFT, untouched, type Draft } from '../../src/renderer/workbench/monitor/draft-view.ts'
import { onlyLooks } from '../../src/renderer/workbench/monitor/things-view.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const now = new Date('2026-12-23T10:00:00').getTime(), ROOT = 'dir:/示例/换书站'
const proposal = { title: '换书站', milestones: [{ id: 'a', title: '样子', see: '', pass: [], day: 1 }, { id: 'b', title: '找书', see: '', pass: [], day: 3 }], bots: [], spares: [], disputes: [], days: { smooth: 3, steady: 4 } } as unknown as Proposal
const item = { id: 'c', stage: 'started', picks: {}, proposal, approved: { at: now, name: '换书站', dir: '/示例/换书站', key: ROOT, step: 0 } } as unknown as CommitteeCase
const snap = (more: Partial<ProjectSnapshot> = {}): ProjectSnapshot => ({ stage: { state: 'review', step: 0, passed: [] }, release: { pending: 1, history: [] }, patrol: { site: 'https://example.com', on: false, gaps: [] }, limits: { used: 0 }, broken: [], letters: [], ...more })
const review: StageReview = { digest: 'd1', kind: 'stage', step: 0, summary: '做完了', took: {}, things: [], loose: 0, acceptance: { doer: ['claude'], items: [
  { id: 'ok', text: '能打开', state: 'met', proof: [{ kind: 'test', text: '跑过', raw: '', by: 'monitor', at: now }] },
  { id: 'no', text: '能筛选', state: 'unmet', why: '还不能', proof: [{ kind: 'test', text: '没过', raw: '', by: 'monitor', at: now }] }, { id: 'ask', text: '顺手', state: 'unsure', why: '要你看' }] } }
const plan: ReleasePlan = { digest: 'p1', kind: 'release', version: now, changes: ['找书'], files: [], left: { files: [], things: [] }, check: { state: 'passed', at: now }, risks: { money: '不花钱' }, carry: [], back: 'none', cannot: [], steps: [] }
const fake = (more: Partial<ProjectBridge> = {}) => ({ onChange: () => () => {}, read: async () => snap(), review: async () => review, plan: async () => plan, ...more }) as unknown as ProjectBridge
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(5) })
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
vi.useFakeTimers({ now })
afterEach(() => { cleanup(); resetProjectMemory(); resetDispatchMemory(); delete document.documentElement.dataset.visible; delete document.documentElement.dataset.foreground })

it('顶部那一条只说最要紧的一件：打不开、不清楚、等他定、正常进度', () => {
  const run = { id: 'r', kind: 'release', version: now, startedAt: now } as const
  expect(headline(snap())).toMatchObject({ kind: 'review', go: 'stage' })
  expect(headline(snap({ release: { pending: 0, history: [], now: { ...run, state: 'unclear' } } }))?.kind).toBe('unclear')
  expect(headline(snap({ release: { pending: 0, history: [], now: { ...run, state: 'unclear' } }, patrol: { site: 'https://example.com', on: true, gaps: [], outage: { since: now, why: '没有回应' } } }))).toMatchObject({ kind: 'down', go: 'investigate' })
  expect(headline(snap({ stage: { state: 'doing', step: 0, passed: [] } }))?.go).toBeUndefined()
  // 那道题、停下的那件自己已经写明了，顶部不再给按钮，也不多算一件。
  for (const state of ['asked', 'halted'] as const) {
    const calm = snap({ stage: { state, step: 0, passed: [] } })
    expect([headline(calm), waits(calm)]).toEqual([{ kind: state, tone: 'calm' }, []])
  }
  const { stage: _none, ...plain } = snap()
  expect([headline(plain), waits(plain)]).toEqual([undefined, []])
  // 立项书读不出来时没有阶段，但这份坏了要他处理，各处件数都得算上。
  const torn = { ...plain, broken: [{ id: 'x', what: '立项书', effect: '看不到各阶段，也不能往下走。' }] }
  expect(waits(torn).map(kind => [headId(ROOT, kind, torn, '2026-12-23'), headText(kind, torn)])).toEqual([[`head:${ROOT}:broken:now`, '有记录读不出来']])
})

it('那一条上最多一个按钮，点了去看结果', () => {
  const onPage = vi.fn()
  const { container } = render(<ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snap()} bridge={fake()} t={t} now={now} onProposal={() => {}} onPage={onPage} onThing={() => {}} />)
  expect(container.querySelectorAll('[data-go]')).toHaveLength(1)
  fireEvent.click(button('看结果'))
  expect(onPage).toHaveBeenCalledWith('stage')
})

it('那一条的字和上线页对得上：再核对时不说步骤跑完了，没填网址不提网站，点过头的核实步骤能再核对', () => {
  const run = { id: 'r', kind: 'release', version: now, startedAt: now } as const, live = { version: now, at: now, proof: 'reachable' as const }
  const show = (more: Partial<ProjectSnapshot>) => render(<ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snap(more)} bridge={fake()} t={t} now={now} onProposal={() => {}} onPage={() => {}} onThing={() => {}} />)
  const said = (more: Partial<ProjectSnapshot>) => { const { unmount } = show(more), text = screen.getByRole('status').textContent; unmount(); return text }
  const release = (more: Partial<ReleaseRun>): Partial<ProjectSnapshot> => ({ release: { pending: 0, history: [], live, now: { ...run, state: 'live', ...more } } })
  expect(said(release({ state: 'verifying', doing: 'look' }))).toBe('正在核对线上是哪一版')
  expect(said(release({ state: 'verifying', doing: 'verify' }))).toContain('步骤跑完了，正在核实')
  expect(said({ ...release({ state: 'failed', cause: 'bad' }), patrol: { on: false, gaps: [] } })).toBe('交付后不对劲')
  expect(said({ ...release({ state: 'failed', cause: 'bad' }), patrol: { site: 'https://example.com', on: true, gaps: [] } })).toBe('上线后网站不对劲')
  show({ ...release({ proof: 'reachable' }), patrol: { site: 'https://example.com', on: true, gaps: [] }, commands: { digest: 's', items: [{ kind: 'verify', say: '看版本', run: '看', agreed: true }] } })
  fireEvent.click(document.querySelector('[data-project-strip] button')!)
  expect(button('再核对一次')).toBeTruthy()
})

it('没做到、没法核对的每条都点过才能通过，通过时带上看到的那一版', async () => {
  const pass = vi.fn(async () => ({ state: 'ok' as const })), reviewLine = vi.fn(async () => ({ state: 'ok' as const })), onPassed = vi.fn()
  render(<StagePage root={ROOT} item={item} snapshot={snap()} bridge={fake({ pass, reviewLine })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onQuote={() => {}} onPassed={onPassed} />)
  await settle()
  expect(button('通过，开始第 2 阶段').disabled).toBe(true)
  expect(screen.getAllByRole('button', { name: '先这样，记着' })).toHaveLength(2)
  fireEvent.click(screen.getAllByRole('button', { name: '先这样，记着' })[0]!); await settle()
  expect(button('通过，开始第 2 阶段').disabled).toBe(true)
  fireEvent.click(screen.getAllByRole('button', { name: '我看过，做到了' })[1]!); await settle()
  expect(reviewLine.mock.calls).toEqual([[ROOT, 'd1', 'no', 'noted'], [ROOT, 'd1', 'ask', 'seen']])
  fireEvent.click(button('通过，开始第 2 阶段')); await settle()
  expect(pass).toHaveBeenCalledWith(ROOT, 'd1')
  expect(onPassed).toHaveBeenCalledOnce()
})

it('看的时候内容变了：不算通过，换成新的一份请他再看', async () => {
  let current: StageReview = { ...review, took: { no: 'seen', ask: 'seen' } }
  const onPassed = vi.fn(), pass = vi.fn(async () => { current = { ...review, digest: 'd2' }; return { state: 'changed' as const } })
  render(<StagePage root={ROOT} item={item} snapshot={snap()} bridge={fake({ review: async () => current, pass })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onQuote={() => {}} onPassed={onPassed} />)
  await settle()
  fireEvent.click(button('通过，开始第 2 阶段')); await settle()
  expect(onPassed).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('刚才点的没有算')
  expect(button('通过，开始第 2 阶段').disabled).toBe(true)
})

it('看结果时有一次没读成，再读到的内容不一样：写明变了', async () => {
  let read = async (): Promise<StageReview | null> => review, tell = () => {}
  render(<StagePage root={ROOT} item={item} snapshot={snap()} bridge={fake({ review: () => read(), onChange: listener => { tell = listener; return () => {} } })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onQuote={() => {}} onPassed={() => {}} />)
  await settle()
  const next = async (other: typeof read) => { read = other; act(() => tell()); await act(async () => { await vi.advanceTimersByTimeAsync(2_000) }) }
  await next(async () => { throw new Error('断了') })
  await next(async () => ({ ...review, digest: 'd2' }))
  expect(screen.getByRole('alert').textContent).toMatch(/变/u)
})

it.each([[undefined, '交付'], ['https://example.com', '上线']] as const)('总验收里现在是哪一版，网址是 %s 时只说「%s」', async (site, go) => {
  const patrol = { on: false, gaps: [], ...(site && { site }) }, live = { version: now, at: now, proof: 'version' as const }
  const said = async (release: ProjectSnapshot['release']) => {
    const { container, unmount } = render(<StagePage root={ROOT} item={item} snapshot={snap({ stage: { state: 'final', step: 2, passed: [] }, patrol, ...(release && { release }) })} bridge={fake({ review: async () => ({ ...review, kind: 'final' }) })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onQuote={() => {}} onPassed={() => {}} />)
    await settle()
    const text = container.querySelector('[data-live] p')!.textContent
    unmount()
    return text
  }
  expect(await said({ pending: 0, history: [] })).toBe(`还没有${go}过。没${go}也能结项。`)
  expect(await said({ pending: 2, history: [], live })).toContain(`项目里还有 2 处改动没${go}。`)
})

it('分不出填没填网址的几句，不只写「上线」', () => {
  for (const key of ['project.commands.onlyCheck', 'project.commands.release', 'project.plan.undo.again', 'project.limit.still', 'dispatch.role.codex-review.desc', 'dispatch.committee.cost', 'dispatch.effect.reviewsClean', 'dispatch.effect.reviewsFound'] as const) expect(zh[key], key).not.toMatch(/上线(?!或交付)|(?<!上线或)交付/u)
})

/** 没填网址的可能是桌面小工具、一份文档：没有「线上」可看。标签上读出来的字也算。 */
const offline = (where: string) => { for (const word of ['线上', '上线', '{']) expect(document.body.innerHTML, `${where}：${word}`).not.toContain(word) }
const bare = { on: false, gaps: [] }, verifies = { digest: 's', items: [{ kind: 'verify', say: '看版本', run: '看', agreed: true }] } satisfies ProjectSnapshot['commands']
it.each(['release', 'rollback'] as const)('没填网址，%s 的清单：整页没有「线上」「上线」', async kind => {
  const row = (state: NonNullable<ReleasePlan['check']>['state']) => ({ check: { state, at: now, tail: '停在这' } })
  const more: Partial<ReleasePlan>[] = [{}, { from: now - 1, undone: now, stage: { step: 0, unmet: 1 }, back: 'own' }, { from: now - 1, half: true, back: 'again', left: { files: ['a.txt', '外观/主题（另一个仓库的内容，步骤里取了才会带上）'], things: ['改标题'] }, carry: [{ name: '.env', changed: true }], to: ['origin'] }, ...(['failed', 'unrun', 'none', 'unseen', 'running'] as const).map(row)]
  for (const [index, one] of more.entries()) for (const agreed of [true, false]) {
    const commands = { digest: 's', items: (['check', 'release', 'verify', 'rollback'] as const).map(kind => ({ kind, say: '说明', run: '命令', agreed })) }
    const { unmount } = render(<ReleasePlanPage root={ROOT} kind={kind} snapshot={snap({ patrol: bare, commands })} bridge={fake({ plan: async () => ({ ...plan, kind, ...one }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
    await settle()
    expect(document.querySelector('[data-risks]')).toBeTruthy()
    offline(`${kind} ${index}`)
    unmount()
  }
})
const ends: [string, Partial<ReleaseRun>][] = [
  ['正在做', { state: 'running', doing: 'run' }], ['正在核实', { state: 'verifying', doing: 'verify' }], ['再核对', { state: 'verifying', doing: 'look' }], ['还在跑', { state: 'unclear', alive: true, doing: 'run' }],
  ['做完', { state: 'live', proof: 'version' }], ['他看过', { state: 'live', proof: 'seen' }], ['请他自己看', { state: 'live', proof: 'reachable' }], ['分不出是哪一版', { state: 'live', proof: 'reachable', blind: true }], ['没换上去', { state: 'kept' }],
  ['没成', { state: 'failed', tail: '停在这' }], ['没成也分不出', { state: 'failed', blind: true }], ['没推上去', { state: 'failed', miss: { kind: 'unsent', branches: [] } }], ['停下', { state: 'failed', cause: 'stopped' }], ['不对劲', { state: 'failed', cause: 'bad', proof: 'version' }],
  ['不清楚', { state: 'unclear' }], ['核对出不对', { state: 'unclear', miss: { kind: 'moved', files: ['a.txt'] } }],
]
it.each(ends.flatMap(([name, run]) => (['release', 'rollback'] as const).map(kind => [name, kind, run] as const)))('没填网址，%s（%s）：上面那一条、情况页、看结果、带给助手的话，都没有「线上」「上线」', async (name, kind, run) => {
  const first = { pending: 1, history: [] }, history = [{ id: 'r', kind, version: now, at: now, end: 'unclear' as const }, { id: 'a', kind: 'release' as const, version: now - 9, at: now - 9, end: 'ok' as const }]
  const live = (proof: 'version' | 'reachable') => ({ live: { version: now - 1, at: now, proof }, history })
  // 第一次、核实过、没确认、单独取回记录的，各一遍。
  for (const [index, release] of [first, { ...live('version'), pending: 0, previous: now - 9 }, { ...live('reachable'), pending: 1, previous: now - 9 }, { ...live('version'), pending: 0 }].entries()) for (const commands of [undefined, verifies]) {
    const snapshot = snap({ stage: { state: 'final', step: 2, passed: [] }, patrol: bare, release: { ...release, now: { id: 'r', kind, version: now, startedAt: now, ...run } as ReleaseRun }, ...(commands && { commands }) }), where = `${name} ${kind} ${index}`, onQuote = vi.fn()
    let page = render(<ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snapshot} bridge={fake()} t={t} now={now} onProposal={() => {}} onPage={() => {}} onThing={() => {}} />)
    if (!document.querySelector('[data-project-strip][data-open]')) fireEvent.click(document.querySelector('[data-project-strip] button')!)
    offline(`${where} 上面那一条`)
    page.unmount()
    page = render(<ReleaseLivePage root={ROOT} snapshot={snapshot} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={onQuote} />)
    for (const press of [/^停下/u, /^历次/u, /^让它查$/u]) { const node = screen.queryByRole('button', { name: press }); if (node) fireEvent.click(node) }
    offline(`${where} 情况页`)
    for (const [text] of onQuote.mock.calls) expect(text, where).not.toMatch(/线上|上线|[{}]/u)
    page.unmount()
    page = render(<StagePage root={ROOT} item={item} snapshot={snapshot} bridge={fake({ review: async () => ({ ...review, kind: 'final' }) })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onPreview={() => {}} onQuote={() => {}} onPassed={() => {}} />)
    await settle()
    expect(document.querySelector('[data-live]')).toBeTruthy()
    offline(`${where} 看结果`)
    page.unmount()
  }
})
it('项目命令.json 写坏了：清单只说哪里不能用，没有「自动检查」那一栏', async () => {
  const { check: _check, ...rest } = plan
  render(<ReleasePlanPage root={ROOT} kind="release" snapshot={snap()} bridge={fake({ plan: async () => ({ ...rest, blocked: '项目命令.json 读不出来。' }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
  await settle()
  expect(screen.queryByRole('heading', { name: '自动检查' })).toBeNull()
  expect(document.body.textContent).not.toContain('还没有自动检查')
  expect(document.querySelector('footer')!.textContent).toContain('项目命令.json 读不出来。')
  expect(button('同意，上线').disabled).toBe(true)
  // 怎么退、步骤、花不花钱也写在那份文件里，一样不画成从没写过。
  for (const words of ['总负责没说', '项目没有专门的退回步骤']) expect(document.body.textContent).not.toContain(words)
  expect(document.querySelector('[data-risks]')).toBeNull()
})

it('自动检查没通过，在「通过」旁边写明，不拦；正在重新核对时不写', async () => {
  const current: StageReview = { ...review, checkFailed: true, took: { no: 'seen', ask: 'seen' } }
  const page = (state: 'review' | 'checking') => <StagePage root={ROOT} item={item} snapshot={snap({ stage: { state, step: 0, passed: [] } })} bridge={fake({ review: async () => current })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onQuote={() => {}} onPassed={() => {}} />
  const { rerender } = render(page('review'))
  await settle()
  const pass = button('通过，开始第 2 阶段')
  expect(pass.disabled).toBe(false)
  expect(pass.parentElement!.textContent).toContain('自动检查没通过，修好以前不能上线')
  rerender(page('checking')); await settle()
  expect(screen.queryByText(/自动检查没通过/u)).toBeNull()
})

it('核对的助手也动过手时，除了监控台亲自跑的，做到的也要他看', () => {
  const by = (who: 'monitor' | 'claude') => ({ partial: true as const, acceptance: { doer: [], items: [{ id: 'x', text: '', state: 'met' as const, proof: [{ kind: 'reply' as const, text: '', raw: '', by: who, at: 0 }] as [never] }] } })
  expect(needsLook(by('claude') as never, 'x')).toBe(true)
  expect(needsLook(by('monitor') as never, 'x')).toBe(false)
})

it('六样都勾过才能上线；清单变了勾全作废', async () => {
  let current = plan
  const release = vi.fn(async () => { current = { ...plan, digest: 'p2' }; return { state: 'changed' as const } }), onLive = vi.fn()
  render(<ReleasePlanPage root={ROOT} kind="release" snapshot={snap()} bridge={fake({ plan: async () => current, release })} t={t} now={now} onBack={() => {}} onLive={onLive} onQuote={() => {}} />)
  await settle()
  expect(screen.getAllByText(/^总负责没说/u)).toHaveLength(5)
  const boxes = () => screen.getAllByRole('checkbox') as HTMLInputElement[]
  boxes().slice(0, 5).forEach(box => fireEvent.click(box))
  expect(button('同意，上线').disabled).toBe(true)
  fireEvent.click(boxes()[5]!)
  fireEvent.click(button('同意，上线')); await settle()
  expect(release).toHaveBeenCalledWith(ROOT, 'p1', ['money', 'delete', 'downtime', 'message', 'secret', 'permission'])
  expect(onLive).not.toHaveBeenCalled()
  expect(boxes().every(box => !box.checked)).toBe(true)
  expect(screen.getByRole('alert').textContent).toContain('刚才的同意没有算')
})

it.each(['failed', 'unrun', 'none'] as const)('自动检查是 %s 时不能上线，也没有跳过的按钮', async state => {
  render(<ReleasePlanPage root={ROOT} kind="release" snapshot={snap()} bridge={fake({ plan: async () => ({ ...plan, check: { state } }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
  await settle()
  screen.getAllByRole('checkbox').forEach(box => fireEvent.click(box))
  expect(button('同意，上线').disabled).toBe(true)
  expect(screen.queryByText(/不查/u)).toBeNull()
})

it('停下上线、恢复备份先问一句，焦点在不做的那个上', async () => {
  const stopRelease = vi.fn(async () => true), restore = vi.fn(async () => ({ state: 'ok' as const }))
  const running = snap({ release: { pending: 0, history: [], now: { id: 'r', kind: 'release', version: now, startedAt: now, state: 'running', doing: 'run' } as ReleaseRun } })
  const { unmount } = render(<ReleaseLivePage root={ROOT} snapshot={running} bridge={fake({ stopRelease })} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={() => {}} />)
  fireEvent.click(button('停下'))
  expect(document.activeElement?.textContent).toBe('接着等')
  expect(stopRelease).not.toHaveBeenCalled()
  unmount()
  render(<MonitorBackups bridge={fake({ restore, backups: async () => ({ busy: [], items: [{ id: 'b1', at: now, kind: 'day' }] }) })} t={t} now={now} />)
  await settle()
  fireEvent.click(button('恢复…')); fireEvent.click(button(/^恢复到这里/u))
  expect(document.activeElement?.textContent).toBe('先不')
  expect(restore).not.toHaveBeenCalled()
})

it('填网址、到线再加一些：点开就能直接打字', async () => {
  const { unmount } = render(<WatchRows root={ROOT} patrol={{ site: 'https://example.com', on: true, gaps: [] }} bridge={fake()} t={t} now={now} />)
  fireEvent.click(button(t('project.site.edit')))
  expect((document.activeElement as HTMLInputElement).type).toBe('url')
  unmount()
  render(<LimitCard go="交付" onStale={() => {}} root={ROOT} limits={{ used: 3, hit: { kind: 'day', used: 3, max: 2 } }} bridge={fake()} t={t} />)
  fireEvent.click(button(t('project.limit.more')))
  expect(document.activeElement?.id).toBe('limit-more')
})

it('挪焦点不用 autoFocus：照确认框的写法，画出来以后再挪到「先不」「留着」上', () => {
  const root = join(import.meta.dirname, '../../src/renderer/workbench')
  // 5.x 就有的两处记在这里，只许减少。
  const debt = ['DispatchAcceptance.tsx', 'DispatchCommittee.tsx']
  expect(readdirSync(root).filter(name => name.endsWith('.tsx') && /\sautoFocus\b/u.test(readFileSync(join(root, name), 'utf8')) && !debt.includes(name))).toEqual([])
})

it('合回前检查没过能让它修、再查一次，没有跳过的按钮；项目没有检查才有', () => {
  const onMerge = vi.fn(), props = { root: ROOT, bridge: fake(), t, held: false, onMerge, onNo: vi.fn(), onQuote: vi.fn() }
  const { rerender } = render(<MergeCheck go="交付" {...props} outcome={{ state: 'check', why: 'failed', detail: '1 项没通过' }} />)
  expect(screen.getAllByRole('button').map(node => node.textContent)).toEqual(['让它修', '再查一次'])
  fireEvent.click(button('再查一次'))
  expect(onMerge.mock.calls).toEqual([[]])
  rerender(<MergeCheck go="交付" {...props} outcome={{ state: 'no-check' }} />)
  fireEvent.click(button('这次不查，直接合'))
  expect(onMerge).toHaveBeenCalledWith('unchecked')
  // 本来有、现在没了的，不说成还没有：写明是不是这件事删的，列出原来那条。
  const was = { run: 'node 检查.mjs', say: '算一遍总价' }
  rerender(<MergeCheck go="交付" {...props} outcome={{ state: 'no-check', was: { ...was, here: true, agreed: true } }} />)
  expect(document.body.textContent).toMatch(/这件事把项目的自动检查删掉了.*原来的检查：算一遍总价.*node 检查\.mjs/u)
  expect(document.body.textContent).not.toContain('还没有自动检查')
  expect(screen.getAllByRole('button').map(node => node.textContent)).toEqual(['用原来的检查再查', '不要检查了，直接合', '先不'])
  fireEvent.click(button('用原来的检查再查'))
  expect(onMerge).toHaveBeenLastCalledWith('former')
  fireEvent.click(button('不要检查了，直接合'))
  expect(onMerge).toHaveBeenLastCalledWith('unchecked')
  rerender(<MergeCheck go="交付" {...props} outcome={{ state: 'no-check', was }} />)
  expect(document.body.textContent).toContain('项目里的自动检查已经不在了')
  expect(screen.getAllByRole('button').map(node => node.textContent)).toEqual(['不要检查了，直接合', '先不'])
})

it('同意步骤以后卡片马上没了，也接着合回', async () => {
  const onMerge = vi.fn(), onNo = vi.fn(), commands = (agreed: boolean) => ({ digest: 's', items: [{ kind: 'check' as const, say: '走一遍', run: '查', agreed }, { kind: 'release' as const, say: '传上去', run: '传', agreed: false }] }), agreeCommands = vi.fn(async () => { view.rerender(<MergeCheck go="交付" {...props} commands={commands(true)} />); return { state: 'ok' as const } })
  const props = { root: ROOT, outcome: { state: 'commands' as const, commands: commands(false) }, bridge: fake({ agreeCommands }), t, held: false, onMerge, onNo, onQuote: vi.fn() }
  const view = render(<MergeCheck go="交付" {...props} />)
  expect(screen.queryByText('传上去')).toBeNull()
  fireEvent.click(button('先不'))
  expect([onNo.mock.calls.length, agreeCommands.mock.calls.length]).toEqual([1, 0])
  fireEvent.click(button('可以，用这一份，接着合回')); await settle()
  expect(agreeCommands).toHaveBeenCalledWith(ROOT, 's', ['check'])
  expect(onMerge).toHaveBeenCalledOnce()
})

it('同意步骤时步骤又变了：不说没做成，不接着合，重新合一次取最新的；合不了时写明怎么看新的', async () => {
  const commands = (digest: string, say: string) => ({ digest, items: [{ kind: 'check' as const, say, run: say, agreed: false }] })
  const props = { root: ROOT, bridge: fake({ agreeCommands: async () => ({ state: 'changed' as const }) }), t, held: false, onMerge: vi.fn(), onAgain: vi.fn(), onNo: vi.fn(), onQuote: vi.fn() }, first = { state: 'commands' as const, commands: commands('s', '走一遍') }
  const { rerender } = render(<MergeCheck go="交付" {...props} outcome={first} />)
  fireEvent.click(button('可以，用这一份，接着合回')); await settle()
  expect([props.onMerge.mock.calls.length, props.onAgain.mock.calls.length, screen.queryByText(t('project.failed'))]).toEqual([0, 1, null])
  rerender(<MergeCheck go="交付" {...props} key="新的" late outcome={{ state: 'commands', commands: commands('s2', '走两遍') }} />)
  expect(document.activeElement?.textContent).toBe(t('project.commands.moved.late'))
  rerender(<MergeCheck go="交付" {...props} key="合不了" held outcome={first} />)
  // 有活在干时「可以」点不了；点下去以后才变成合不了的，也要说清楚。
  rerender(<MergeCheck go="交付" {...props} key="没人重合" onAgain={undefined} outcome={first} />)
  fireEvent.click(button('可以，用这一份，接着合回')); await settle()
  expect(screen.getByRole('alert').textContent).toBe(t('project.commands.gone'))
})

it('草稿停笔半秒存一次；重开原样放回，附件只剩名字', async () => {
  const saveDraft = vi.fn(async () => true), restored = vi.fn(), bridge = fake({ saveDraft, drafts: async () => [{ root: ROOT, text: '写了一半', files: ['图.png'] }] })
  function Page({ drafts }: { drafts: ReadonlyMap<string, Draft> }) { useSavedDrafts(bridge, drafts, restored); return null }
  const { rerender } = render(<Page drafts={new Map()} />)
  await settle()
  expect(restored).toHaveBeenCalledWith(ROOT, expect.objectContaining({ text: '写了一半', files: [] }), ['图.png'])
  rerender(<Page drafts={new Map([[ROOT, { ...EMPTY_DRAFT, text: '写了一半，又' }]])} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(400) })
  expect(saveDraft).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  expect(saveDraft).toHaveBeenCalledWith(ROOT, expect.objectContaining({ text: '写了一半，又' }))
})

it('上限按万填，空着是不限；网址只收网页地址，不收账号密码', () => {
  expect([fromWan(''), fromWan('200'), fromWan('1,000'), fromWan('0'), fromWan('很多')]).toEqual([undefined, 2_000_000, 10_000_000, null, null])
  expect(wanText(2_034_000)).toBe('203.4')
  expect([siteProblem(''), siteProblem('books'), siteProblem('file:///a'), siteProblem('https://a:b@example.com'), siteProblem('https://example.com')]).toEqual(['empty', 'address', 'address', 'login', undefined])
})

it('给他看的字不用技术词', () => {
  const words = /提交号|分支|仓库|进程|哈希|摘要|token|commit|SHA|回滚|部署|脚本|命令行|接口|超时|退出码|沙箱/iu
  expect(Object.entries(projectZh).filter(([, text]) => words.test(text))).toEqual([])
})

it('退回以后不催他上线，也不算等他；内容又变过才再请他看清单', () => {
  const undone = (changed: boolean) => snap({ stage: { state: 'release', step: 1, passed: [] }, release: { pending: 1, history: [], undone: { version: now, at: now, ...(changed && { changed: true as const }) } } })
  expect(headline(undone(false))).toEqual({ kind: 'undone', tone: 'calm' })
  expect(waits(undone(false))).toEqual([])
  expect(headline(undone(true))).toMatchObject({ kind: 'release', go: 'release' })
  expect(waits(undone(true))).toEqual(['release'])
})

it('同时有几件等他，每一件都算：打不开、看结果、用量到线', () => {
  const base = snap(), hit = { kind: 'day' as const, used: 3, max: 2, digest: '卡' }
  const many = { ...base, patrol: { ...base.patrol!, on: true, outage: { since: now, why: '没有回应' } }, limits: { used: 3, hit } }
  expect(waits(many)).toEqual(['down', 'review', 'limit'])
  // 今天先停了、已经点过继续了、读不到用量但什么都没挡住的，不用再催他。
  for (const calm of [{ put: true }, { kind: 'unread', go: 'again' }, { kind: 'unread', idle: true }] as const) expect(waits({ ...many, limits: { used: 3, hit: { ...hit, digest: '', ...calm } } })).toEqual(['down', 'review'])
  expect(waits(snap({ stage: { state: 'closed', step: 2, passed: [] } }))).toEqual([])
})

it.each(['release', 'rollback'] as const)('%s 的清单：退不回来的写在打勾前面', async kind => {
  const { container } = render(<ReleasePlanPage root={ROOT} kind={kind} snapshot={snap()} bridge={fake({ plan: async () => ({ ...plan, kind, from: now - 1 }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
  await settle()
  const cannot = container.querySelector('[data-cannot]')!, risks = container.querySelector('[data-risks]')!
  expect(cannot.compareDocumentPosition(risks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(risks.parentElement!.lastElementChild).toBe(risks)
})

it('会推代码的，清单在步骤下面写明推到哪里；不推的没有这一行', async () => {
  const show = (more: object) => render(<ReleasePlanPage root={ROOT} kind="release" snapshot={snap()} bridge={fake({ plan: async () => ({ ...plan, ...more }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
  const { container, unmount } = show({ to: ['https://example.com/a.git', 'example.com:b.git'] })
  await settle()
  expect(container.querySelector('[data-to]')!.textContent).toBe('代码会推到：https://example.com/a.git、example.com:b.git')
  expect(container.querySelector('[data-to]')!.nextElementSibling).toBe(container.querySelector('[data-risks]'))
  unmount()
  show({})
  await settle()
  expect(screen.queryByText(/代码会推到/u)).toBeNull()
})

it('清单还是退回过的那一版时，最上面写明', async () => {
  const { container } = render(<ReleasePlanPage root={ROOT} kind="release" snapshot={snap()} bridge={fake({ plan: async () => ({ ...plan, undone: now }) })} t={t} now={now} onBack={() => {}} onLive={() => {}} onQuote={() => {}} />)
  await settle()
  expect(container.querySelector('[data-undone]')?.nextElementSibling?.textContent).toContain('这次上线什么')
})

it.each([['没成功', { state: 'failed' }], ['被停下', { state: 'failed', cause: 'stopped' }], ['不清楚', { state: 'unclear' }]] as const)('上线%s时能退回上一版，也能打开网站', (_name, end) => {
  const onPage = vi.fn(), stuck = snap({ release: { previous: now - 1, pending: 1, history: [], now: { id: 'r', kind: 'release', version: now, startedAt: now, ...end } } })
  render(<ReleaseLivePage root={ROOT} snapshot={stuck} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={onPage} onQuote={() => {}} />)
  expect(button('打开网站').disabled).toBe(false)
  fireEvent.click(button('退回上一版'))
  expect(onPage).toHaveBeenCalledWith('rollback')
})

it.each([
  ['release', 'failed', { kind: 'unsent', branches: ['main'] }, '代码要推到的 main 没有变成你点头的那一版，这次没有推上去。', '改好步骤再上线一次。'],
  ['release', 'failed', { kind: 'unsent', branches: [] }, '代码推过了，可是推到的地方找不到你点头的那一版，这次没有推上去。', '改好步骤再上线一次。'],
  ['rollback', 'failed', { kind: 'still', branches: ['production', 'main'] }, '代码要推到的 production、main 没有变成要退到的那一版，这次没有退成。', '改好步骤再退回一次。'],
  ['rollback', 'failed', { kind: 'still', branches: [] }, '代码推过了，可是推到的地方找不到要退到的那一版，这次没有退成。', '改好步骤再退回一次。'],
  ['rollback', 'unclear', { kind: 'still', branches: ['production'] }, '代码要推到的 production 没有变成要退到的那一版，这次没有退成。', '请看一眼线上到底是什么样，再告诉我是哪种。'],
  ['release', 'unclear', { kind: 'mixed', branches: ['main'], files: ['a.txt', 'b.txt'], more: 2 }, '推到 main 的，除了你点头的那一版，还夹着别的改动。不一样的文件：a.txt、b.txt，另有 2 个。', '请看一眼线上到底是什么样，再告诉我是哪种。'],
  ['release', 'unclear', { kind: 'moved', files: ['a.txt'] }, '步骤里换到了别的版本，传上去的可能不是你点头的那一版。不一样的文件：a.txt。', '请看一眼线上到底是什么样，再告诉我是哪种。'],
] as const)('%s %s，跑完核对出 %o：写明是哪里、怎么不对、下一步怎么办，「让它查」也带上', (kind, state, miss, said, next) => {
  const onQuote = vi.fn(), one = snap({ release: { previous: now - 1, pending: 1, history: [], now: { id: 'r', kind, version: now, startedAt: now, state, tail: '最后一行', miss: { ...miss, branches: 'branches' in miss ? [...miss.branches] : [], files: 'files' in miss ? [...miss.files] : [] } } } })
  render(<ReleaseLivePage root={ROOT} snapshot={one} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={onQuote} />)
  const shown = screen.getByRole('status').textContent!
  expect(shown).toContain(said)
  expect(shown).toContain(next)
  expect(shown).not.toContain('中途监控台关掉了')
  expect(shown).not.toMatch(/[{}]/u)
  expect(screen.queryByRole('button', { name: kind === 'release' ? '我看过了，是新版' : '我看过了，已经退回' }) !== null).toBe(state === 'unclear')
  fireEvent.click(button('让它查'))
  expect(onQuote.mock.calls[0]![0]).toContain(said)
  expect(onQuote.mock.calls[0]![0]).toContain('最后一行')
  expect(onQuote.mock.calls[0]![0]).not.toMatch(/中途断了|让它查|[{}]/u)
})

it('自己停下的不说步骤要改', () => {
  const one = snap({ release: { pending: 1, history: [], now: { id: 'r', kind: 'release', version: now, startedAt: now, state: 'failed', cause: 'stopped', miss: { kind: 'unsent', branches: ['main'] } } } })
  render(<ReleaseLivePage root={ROOT} snapshot={one} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={() => {}} />)
  expect(screen.getByRole('status').textContent).toContain('你停下了这次上线')
  expect(screen.getByRole('status').textContent).not.toContain('改好步骤')
})

it('看过说没变：写明这次没有上去，历次里也留着', () => {
  const kept = snap({ release: { live: { version: now - 1, at: now, proof: 'version' }, pending: 1, now: { id: 'r', kind: 'release', version: now, startedAt: now, state: 'kept' }, history: [{ id: 'r', kind: 'release', version: now, at: now, end: 'kept' }] } })
  render(<ReleaseLivePage root={ROOT} snapshot={kept} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={() => {}} />)
  expect(screen.getByRole('status').textContent).toMatch(/线上还是.*这次没有上去/u)
  fireEvent.click(button(/^历次上线/u))
  expect(screen.getByText(/没上去$/u)).toBeTruthy()
})

it('只知道网站能打开：不说线上就是这一版，也不说和项目里的一样；他看过了才说', () => {
  const show = (proof: 'reachable' | 'seen') => { const release = { live: { version: now, at: now, proof }, pending: 0, now: { id: 'r', kind: 'release', version: now, startedAt: now, state: 'live', proof }, history: [] } as const
    const page = render(<ReleaseLivePage root={ROOT} snapshot={snap({ release: { ...release, history: [] } })} bridge={fake()} t={t} now={now} onBack={() => {}} onPage={() => {}} onQuote={() => {}} />)
    const text = page.container.textContent ?? ''; page.unmount(); return text }
  expect(show('reachable')).toMatch(/线上是不是它还没确认/u)
  expect(show('reachable')).not.toMatch(/和项目里的一样|线上是今天/u)
  expect(show('seen')).toMatch(/和项目里的一样/u)
})

it('步骤没看过时说的是没看过，不和「自动检查 通过」打架', () => {
  expect(t('project.plan.stepsFirst', { go: '上线' })).toBe('上线的步骤你还没看过，先看一眼')
  expect(Object.values(projectZh).filter(text => text.includes('还没查过'))).toEqual([zh['project.plan.check.unseen']])
})

it('恢复后没有对不上的：立过项的叫他选阶段，选好了、普通群没有阶段可选的，只说在下面说一句', () => {
  const { stage, ...plain } = snap({ restored: { to: now, gone: [], extra: [] } })
  const said = (snapshot: ProjectSnapshot) => { const page = render(<ProjectNotices root={ROOT} snapshot={snapshot} bridge={fake()} t={t} now={now} />), text = page.container.textContent; page.unmount(); return text }
  expect(said({ ...plain, stage: { state: 'confirm', step: 0, passed: [], restored: true } })).toContain('先选现在做到第几阶段')
  expect(said({ ...plain, ...(stage && { stage }) })).toContain('要接着做就在下面说一句')
  expect(said(plain)).toContain('没有对不上的地方。各家助手都停着，要接着做就在下面说一句。')
})

it('恢复后选阶段：先选、再确定，选错了能重选', async () => {
  const setStep = vi.fn(async () => ({ state: 'ok' as const }))
  render(<ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snap({ stage: { state: 'confirm', step: 0, passed: [], restored: true } })} bridge={fake({ setStep })} t={t} now={now} onProposal={() => {}} onPage={() => {}} onThing={() => {}} />)
  // 名单本来就展开着，点「选阶段」是去选，不是把它收起来。
  fireEvent.click(button('选阶段'))
  expect(document.activeElement).toBe(screen.getAllByRole('button', { name: /现在在做这个/u })[0])
  fireEvent.click(screen.getAllByRole('button', { name: /现在在做这个/u })[1]!)
  expect(setStep).not.toHaveBeenCalled()
  fireEvent.click(button('选错了，重选'))
  expect(setStep).not.toHaveBeenCalled()
  fireEvent.click(screen.getAllByRole('button', { name: /现在在做这个/u })[1]!)
  fireEvent.click(button('选阶段'))
  expect(document.activeElement).toBe(screen.getAllByRole('button', { name: /现在在做这个/u })[0])
  fireEvent.click(screen.getAllByRole('button', { name: /现在在做这个/u })[1]!)
  fireEvent.click(button('确定')); await settle()
  expect(setStep).toHaveBeenCalledWith(ROOT, 1)
})

it.each([
  ['网站打不开', '网站打不开', { patrol: { site: 'https://example.com', on: true, gaps: [], outage: { since: now, why: '没有回应' } } }],
  ['有一份记录坏了', '有记录读不出来', { broken: [{ id: 'x', what: '上线记录', effect: '现在不能上线。' }] }],
  ['上次上线没成', '上线没成功', { release: { pending: 0, history: [], now: { id: 'r', kind: 'release', version: now, startedAt: now, state: 'failed' } } }],
  ['上线后等他看', '等你看一眼是不是新版', { release: { pending: 0, history: [], live: { version: now, at: now, proof: 'reachable' }, now: { id: 'r', kind: 'release', version: now, startedAt: now, state: 'live', proof: 'reachable' } } }],
] as [string, string, Partial<ProjectSnapshot>][])('恢复后选阶段时%s：顶上先说那件，展开照样能选', async (_name, says, more) => {
  const setStep = vi.fn(async () => ({ state: 'ok' as const }))
  const { container } = render(<ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snap({ stage: { state: 'confirm', step: 0, passed: [], restored: true }, ...more })} bridge={fake({ setStep })} t={t} now={now} onProposal={() => {}} onPage={() => {}} onThing={() => {}} />)
  expect(screen.getAllByRole('status')[0]!.textContent).toContain(says)
  const fold = container.querySelector<HTMLButtonElement>('[data-project-strip] button')!
  if (fold.getAttribute('aria-expanded') !== 'true') fireEvent.click(fold)
  expect(button('都做完了')).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button', { name: /现在在做这个/u })[1]!)
  fireEvent.click(button('确定')); await settle()
  expect(setStep).toHaveBeenCalledWith(ROOT, 1)
})

it('只看不改的事不出「合回」；说过一句动手的就出', () => {
  const said = (look: boolean) => ({ from: 'me', text: '查一下', at: now, look }) as unknown as GroupMessage
  expect(onlyLooks([said(true)])).toBe(true)
  expect(onlyLooks([said(true), said(false)])).toBe(false)
  expect(onlyLooks([])).toBe(false)
})

it('替他填的字：一个字没动过才算没改过', () => {
  const filled = { ...EMPTY_DRAFT, text: '还要改', filled: { text: '还要改', step: 0 } }
  expect([untouched(filled), untouched({ ...filled, text: '还要改一点' }), untouched({ ...EMPTY_DRAFT, text: '还要改' })]).toEqual([true, false, false])
})

it('网站恢复的那句：同一分钟里就好的不写成从几点到几点', () => {
  expect(recoveredText(now, now + 20_000)).toBe('网站 10:00 打不开过，不到 1 分钟就好了。')
  expect(recoveredText(now, now + 480_000)).toBe('网站 10:00 到 10:08 打不开，现在能打开了。')
})

/* ── 接上真后台：说话框、草稿、用量卡、总看板 ── */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const later = <T,>() => { let done!: (value: T) => void; const wait = new Promise<T>(resolve => { done = resolve }); return { wait, done } }
const THING = `${ROOT}#1`
/** 整页和一份假后台：群里有「做甲」「做乙」两件，另开着「查一下」。发生的事按先后记在 log 里。 */
function hub(more: Partial<ProjectBridge> = {}) {
  const heard = new Set<() => void>(), log: string[] = []
  const say = (key: string, id: string, text: string, ago: number, extra: Partial<GroupMessage> = {}): GroupMessage => ({ id, at: now - ago * 60_000, from: 'me', kind: 'say', text, ...extra })
  const task = (id: string, goal: string, ago: number): GroupChat['tasks'][number] => ({ id, goal, state: 'running', steps: [], results: [], startedAt: now - ago * 60_000, lastAt: now - ago * 60_000 })
  const chat = (key: string, messages: GroupMessage[], tasks: GroupChat['tasks']): GroupChat => ({ key, messages, tasks, runs: [], outside: [], repo: true })
  const chats = new Map([[ROOT, chat(ROOT, [say(ROOT, 'a', '做甲', 60, { task: 'a' }), say(ROOT, 'b', '做乙', 30, { task: 'new' })], [task('b', '做乙', 30), task('a', '做甲', 60)])], [THING, chat(THING, [say(THING, 'c', '查一下', 20)], [task('c', '查一下', 20)])]])
  const group: GroupInfo = { key: ROOT, name: '换书站', dir: '/示例/换书站', busy: false, waiting: false }
  const api = {
    log, snapshot: snap(), board: [] as BoardItem[], registry: undefined as GroupsSnapshot['registry'], saved: new Map<string, SavedDraft | null>(), chats,
    change: () => act(async () => { for (const listener of [...heard]) listener(); await vi.advanceTimersByTimeAsync(0) }),
    say: vi.fn<DispatchBridge['say']>(async () => 'ok'), openThing: vi.fn<DispatchBridge['openThing']>(async () => ({ state: 'failed' })),
    saveDraft: vi.fn<ProjectBridge['saveDraft']>(async (root, draft) => { log.push(draft ? `存「${draft.text}」` : '存空'); api.saved.set(root, draft); return true }),
    clearLetter: vi.fn<ProjectBridge['clearLetter']>(async (_root, id) => { log.push(`清 ${id}`); return true }),
    read: vi.fn<ProjectBridge['read']>(async key => key === ROOT ? api.snapshot : null),
    bridge: undefined as unknown as DispatchBridge,
  }
  const project = { ...fake(), onChange: (listener: () => void) => { heard.add(listener); return () => { heard.delete(listener) } }, read: api.read, drafts: async () => [], saveDraft: api.saveDraft, clearLetter: api.clearLetter, ...more } as unknown as ProjectBridge
  api.bridge = {
    project, say: api.say, openThing: api.openThing, chat: async (key: string) => chats.get(key) ?? null, rules: async () => [], roles: async () => null, onHearing: () => () => {}, preview: async () => null, detail: async () => null,
    groups: async () => api.registry ? { at: Date.now(), groups: [], registry: api.registry, folder: '/示例/数据' } : { at: Date.now(), groups: [group, { ...group, key: THING, dir: '/示例/副本', thing: { parent: ROOT, title: '查一下', state: 'open', openedAt: now - 20 * 60_000 } }] },
    board: async () => ({ at: Date.now(), items: api.board }), changes: async () => null,
    attach: async (_key: string, file: File) => ({ id: `存${file.name}`, name: file.name, kind: 'file', size: file.size }), discard: async () => true,
  } as unknown as DispatchBridge
  return api
}
const side = () => within(screen.getByRole('navigation', { name: zh['dispatch.groups'] })).getAllByRole('button')
const enter = async () => { fireEvent.click(side().find(node => node.querySelector('strong')?.textContent === '换书站')!); await settle() }
const draw = async (api: ReturnType<typeof hub>) => { const page = render(<DispatchPage bridge={api.bridge} t={t} />); await settle(); return page }
const open = async (api: ReturnType<typeof hub>) => { const page = await draw(api); await enter(); return page }
const box = () => screen.getByRole('textbox', { name: zh['dispatch.say.label'] }) as HTMLTextAreaElement
const aimAt = (label: string) => { const pick = screen.getByRole('combobox', { name: zh['dispatch.sayTo'] }) as HTMLSelectElement; fireEvent.change(pick, { target: { value: [...pick.options].find(item => item.textContent === label)!.value } }) }
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const send = async () => { fireEvent.submit(box().form!); await settle() }
const aimed = () => (screen.getByRole('combobox', { name: zh['dispatch.sayTo'] }) as HTMLSelectElement).selectedOptions[0]!.textContent
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const lost = (more: Partial<SavedLetter> = {}): SavedLetter => ({ id: '11111111-1111-4111-8111-111111111111', key: ROOT, text: '上次没送到', ...more })
const putBack = async () => { fireEvent.click(button('放回输入框')); await settle() }

it('每句话都带一个随机编号；没送到放回来再发，换新的编号', async () => {
  const api = hub()
  api.say.mockResolvedValueOnce('failed')
  await open(api)
  aimAt('接着「做乙」'); type('先说一句'); await send(); await send()
  const ids = api.say.mock.calls.map(call => call[7])
  expect(ids.every(id => UUID.test(id!))).toBe(true)
  expect(ids[0]).not.toBe(ids[1])
  aimAt('新的一件事'); type('另开一件'); await send()
  expect(api.openThing.mock.calls[0]![5]).toMatch(UUID)
})

it('没发出去：字放回说话框，草稿存上以后才让后台清掉那一份', async () => {
  const api = hub(), saving = later<boolean>()
  api.say.mockResolvedValueOnce('failed')
  await open(api)
  aimAt('接着「做乙」'); type('先说一句'); await wait(600)
  api.saveDraft.mockImplementationOnce(async () => { api.log.push('存…'); return saving.wait })
  api.log.length = 0
  await send()
  const id = api.say.mock.calls[0]![7]!
  expect([box().value, api.log]).toEqual(['先说一句', ['存…']])
  await act(async () => { saving.done(true) }); await settle()
  expect(api.log).toEqual(['存…', `清 ${id}`])
  expect(api.saveDraft.mock.calls.at(-1)).toEqual([ROOT, expect.objectContaining({ text: '先说一句' })])
})

it('没存上：写明这几个字没存上，后台那一份不清；下次存上了，提示收走再清', async () => {
  const api = hub()
  api.snapshot = snap({ letters: [lost()] })
  await open(api)
  api.saveDraft.mockResolvedValue(false)
  await putBack()
  expect(box().value).toBe('上次没送到')
  expect(document.body.textContent).toContain('这几个字没存上，关掉监控台会没有')
  expect(api.clearLetter).not.toHaveBeenCalled()
  api.saveDraft.mockResolvedValue(true)
  type('上次没送到，再说一遍'); await wait(600)
  expect(document.body.textContent).not.toContain('这几个字没存上')
  expect(api.clearLetter).toHaveBeenCalledWith(ROOT, lost().id)
})

it('上次没送到的放回输入框：先存草稿再清，说给原来那件事，只看不改也照旧', async () => {
  const api = hub()
  api.snapshot = snap({ letters: [lost({ task: 'a', look: true })] })
  await open(api)
  await putBack()
  expect(api.log).toEqual(['存「上次没送到」', `清 ${lost().id}`])
  expect([box().value, aimed()]).toEqual(['上次没送到', '接着「做甲」'])
  await send()
  expect(api.say.mock.calls[0]!.slice(0, 7)).toEqual([ROOT, '上次没送到', undefined, undefined, true, undefined, 'a'])
  // 没送到就是没送到：再发是新的一句。
  expect(api.say.mock.calls[0]![7]).not.toBe(lost().id)
})

it.each([['另开的事', { key: THING, task: 'c' }, '接着「查一下」'], ['另开一件', { apart: true as const }, '新的一件事']])('放回输入框的话说给原来那处：%s', async (_name, more, to) => {
  const api = hub()
  api.snapshot = snap({ letters: [lost(more)] })
  await open(api)
  await putBack()
  expect(aimed()).toBe(to)
})

it('不确定有没有送到的：原样再发沿用原来的编号，改了字就换新的；关掉再开也记得', async () => {
  const letter = lost({ task: 'a', unsure: true }), api = hub()
  api.snapshot = snap({ letters: [letter] })
  const first = await open(api)
  await putBack()
  const kept = api.saved.get(ROOT)!
  expect(kept.letter).toBe(letter.id)
  first.unmount(); resetProjectMemory(); resetDispatchMemory()
  // 重开后从存下的草稿里接着来。
  const again = hub({ drafts: async () => [kept] })
  await open(again)
  await send()
  expect([again.say.mock.calls[0]![7], again.say.mock.calls[0]![6]]).toEqual([letter.id, 'a'])
  cleanup(); resetProjectMemory(); resetDispatchMemory()
  const changed = hub({ drafts: async () => [kept] })
  await open(changed)
  type('上次没送到，改一下'); type('上次没送到')
  await send()
  expect(changed.say.mock.calls[0]![7]).toMatch(UUID)
  expect(changed.say.mock.calls[0]![7]).not.toBe(letter.id)
})

it('通道断了不知道有没有送到：放回来原样再发，还是那个编号', async () => {
  const api = hub()
  api.say.mockRejectedValueOnce(new Error('断了'))
  await open(api)
  aimAt('接着「做乙」'); type('先说一句'); await send()
  expect(box().value).toBe('先说一句')
  await send()
  expect(api.say.mock.calls[1]![7]).toBe(api.say.mock.calls[0]![7])
})

it('放回来的话正在重发时，存草稿不会把它在后台的那一份清掉；送到了才清', async () => {
  const api = hub(), sending = later<GroupSay>(), letter = lost({ task: 'a' })
  api.snapshot = snap({ letters: [letter] })
  await open(api)
  api.saveDraft.mockResolvedValue(false)
  await putBack()
  api.saveDraft.mockResolvedValue(true)
  api.say.mockReturnValueOnce(sending.wait)
  await send(); await wait(600)
  expect(api.saveDraft).toHaveBeenLastCalledWith(ROOT, null)
  expect(api.clearLetter).not.toHaveBeenCalled()
  await act(async () => { sending.done('ok') }); await settle()
  expect(api.clearLetter).toHaveBeenCalledWith(ROOT, letter.id)
})

it('已经放回去、让后台清掉的那句，旧的读法里还有也不再列；没清成的才又列出来', async () => {
  const api = hub(), letter = lost({ task: 'a' }), shown = () => document.querySelectorAll('[data-lost]').length
  api.snapshot = snap({ letters: [letter] })
  await open(api)
  await putBack(); type('')
  await api.change()
  expect([api.clearLetter.mock.calls.length, shown()]).toEqual([1, 0])
  cleanup(); resetProjectMemory(); resetDispatchMemory()
  api.clearLetter.mockResolvedValue(false)
  await open(api)
  fireEvent.click(button('不要了')); fireEvent.click(button('真的不要，删掉')); await settle(); await settle()
  expect(shown()).toBe(1)
})

it('放回来的话正在重发时，不在上面又列一遍', async () => {
  const api = hub(), sending = later<GroupSay>()
  api.snapshot = snap({ letters: [lost({ task: 'a' })] })
  await open(api)
  api.saveDraft.mockResolvedValue(false)
  await putBack()
  api.say.mockReturnValueOnce(sending.wait)
  await send(); await api.change()
  expect(document.querySelectorAll('[data-lost]')).toHaveLength(0)
  await act(async () => { sending.done('ok') }); await settle()
})

/** 发的途中框里又写了别的，那句没发成：单独列在上面。 */
const listed = async (api: ReturnType<typeof hub>, state: GroupSay, first: string) => {
  const sending = later<GroupSay>()
  api.say.mockReturnValueOnce(sending.wait)
  type(first); await send()
  type('后来写的')
  await act(async () => { sending.done(state) }); await settle()
  return document.querySelector('[data-lost]')!.textContent!
}
it.each(['limit', 'failed', 'not-installed', 'signed-out'] as const)('没发成（%s）时框里已经写了别的：单独列出来的那句不说「还在框里」「再点一次发送」', async state => {
  const api = hub()
  await open(api)
  aimAt('接着「做乙」')
  const text = await listed(api, state, '先说一句')
  expect(text).toContain('先说一句')
  expect(text).toContain('放回输入框')
  expect(text).not.toMatch(/还在框里|再点一次发送|再点发送/u)
  // 这句一直列着，加过用量也不变：不能说成现在还挡着。
  if (state === 'limit') expect(text).toContain('当时被用量上限挡住了')
  expect(text).not.toContain(zh['dispatch.unsent.unkept'])
  expect(box().value).toBe('后来写的')
})

it('打字的回答没送到、框里又写了别的：写明这句没有存着，关掉就没了', async () => {
  const api = hub()
  api.chats.get(ROOT)!.messages.push({ id: 'q1', at: now - 60_000, from: 'claude', kind: 'ask', text: '留哪一版？', options: ['新版', '旧版'], task: 'b' })
  Object.assign(api.chats.get(ROOT)!, { owners: { q1: 'b' } })
  await open(api)
  aimAt('接着「做乙」')
  expect(await listed(api, 'failed', '留新版')).toContain(zh['dispatch.unsent.unkept'])
})

it('几个群都有带附件的草稿：重开后每个群都写要重新放哪几个，放够了、清空了才收走', async () => {
  const other = 'dir:/示例/乙店', api = hub({ drafts: async () => [{ root: ROOT, text: '甲的话', files: ['图.png'] }, { root: other, text: '', files: ['表.xlsx'] }] }), groups = api.bridge.groups
  api.chats.set(other, { ...api.chats.get(THING)!, key: other, messages: [], tasks: [] })
  api.bridge = { ...api.bridge, groups: async () => { const got = await groups(); return { ...got, groups: [...got.groups, { key: other, name: '乙店', dir: '/示例/乙店', busy: false, waiting: false }] } } }
  const go = async (name: string) => { fireEvent.click(side().find(node => node.querySelector('strong')?.textContent === name)!); await settle() }
  await draw(api); await go('换书站')
  expect(document.body.textContent).toContain('附件要重新放：图.png')
  await go('乙店')
  expect(document.body.textContent).toContain('附件要重新放：表.xlsx')
  await go('换书站')
  // 接着写，存的时候名字也还在：再关一次也提得出。
  type('甲的话，又写'); await wait(600)
  expect(api.saved.get(ROOT)).toMatchObject({ text: '甲的话，又写', files: ['图.png'] })
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(picker, 'files', { value: [new File(['x'], '图.png')], configurable: true })
  await act(async () => { fireEvent.change(picker) }); await settle()
  expect(document.body.textContent).not.toContain('附件要重新放')
})

it('上次的草稿没读出来：说一声、这次写的先不存；下次要存时再读，读到了两边都在', async () => {
  const drafts = vi.fn<ProjectBridge['drafts']>(async () => { throw new Error('读不了') }), api = hub({ drafts })
  await open(api)
  type('新写的'); await wait(600)
  expect(document.body.textContent).toContain(zh['project.draft.unread'])
  expect(api.saveDraft).not.toHaveBeenCalled()
  drafts.mockResolvedValue([])
  type('新写的字'); await wait(1_200)
  expect(document.body.textContent).not.toContain(zh['project.draft.unread'])
  expect(api.saved.get(ROOT)).toMatchObject({ text: '新写的字' })
})

it('进度这次没读出来、也数不出几件等他：群标题不写「没有要你处理的事」', async () => {
  const api = hub()
  for (const [key, chat] of api.chats) api.chats.set(key, { ...chat, tasks: chat.tasks.map(task => ({ ...task, state: 'done' as const })) })
  const groups = api.bridge.groups, title = () => document.querySelector('[class*="_sum_"]')!.textContent
  api.bridge = { ...api.bridge, groups: async () => { const got = await groups(); return { ...got, groups: got.groups.filter(group => !group.thing) } } }
  const { stage: _none, ...plain } = snap()
  api.snapshot = { ...plain, release: { pending: 0, history: [] } }
  await open(api)
  expect(title()).toBe(zh['dispatch.group.calm'])
  cleanup(); resetProjectMemory(); resetDispatchMemory()
  api.snapshot = { limits: { used: null }, broken: [], letters: [], missed: true }
  await open(api)
  expect(title()).toBe('')
})

it('在别处提交了新的一版，切回监控台就看得到上线清单；切走时不读', async () => {
  const api = hub(), live = { version: now, at: now, proof: 'reachable' as const }, settled = { stage: { state: 'doing' as const, step: 0, passed: [] } }
  const front = async (on: boolean) => { act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) }); await settle() }
  api.bridge = { ...api.bridge, committee: { read: async () => ({ home: '/示例', busy: false, cases: [item], waiting: [], members: [], models: { claude: [], codex: [], antigravity: [] } }), onChange: () => () => {} } } as unknown as DispatchBridge
  api.snapshot = snap({ ...settled, release: { pending: 0, history: [], live } })
  await open(api)
  fireEvent.click(document.querySelector('[data-project-strip] button[aria-expanded="false"]')!)
  expect(screen.queryByRole('button', { name: '看上线清单' })).toBeNull()
  await front(false)
  const before = api.read.mock.calls.length
  api.snapshot = snap({ ...settled, release: { pending: 1, history: [], live } })
  await front(false)
  expect(api.read.mock.calls.length).toBe(before)
  await front(true)
  expect(screen.getByRole('button', { name: '看上线清单' })).toBeTruthy()
})

it('到线时点「去查一下」没开成：加过用量，那一条上的红字自己收走', async () => {
  const down = { patrol: { site: 'https://example.com', on: true, gaps: [], outage: { since: now, why: '没有回应' } } }, over = '被用量上限挡住了，先不开始新的活。'
  const strip = (limits: ProjectSnapshot['limits']) => <ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snap({ ...down, limits })} bridge={fake({ investigate: async () => ({ state: 'failed', why: over }) })} t={t} now={now} onProposal={() => {}} onPage={() => {}} onThing={() => {}} />
  const { rerender } = render(strip({ used: 1 }))
  await act(async () => { fireEvent.click(button('去查一下')) })
  rerender(strip({ used: 1, hit: hit() }))
  expect(screen.getByRole('alert').textContent).toBe(over)
  rerender(strip({ used: 1 }))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('退回以后等他看一眼：问的是换回来了没有，不问是不是新版', () => {
  const show = (kind: 'release' | 'rollback') => { const { unmount } = render(<ProjectStrip root={ROOT} item={item} models={{ claude: [], codex: [], antigravity: [] }} snapshot={snap({ stage: { state: 'doing', step: 0, passed: [] }, release: { pending: 0, history: [], live: { version: now, at: now, proof: 'reachable' }, now: { id: 'r', kind, version: now, startedAt: now, state: 'live', proof: 'reachable' } } })} bridge={fake()} t={t} now={now} onProposal={() => {}} onPage={() => {}} onThing={() => {}} />); const text = document.querySelector('[data-project-strip]')!.textContent; unmount(); return text }
  expect(show('rollback')).toContain('等你看一眼换回来了没有')
  expect(show('rollback')).not.toContain('新版')
  expect(show('release')).toContain('是不是新版')
})

it('恢复后的提示点「知道了」没存上：旁边写没做成，不是没反应', async () => {
  render(<ProjectNotices root={ROOT} snapshot={snap({ restored: { at: now, from: now - 1_000, gone: [], extra: [] } as unknown as NonNullable<ProjectSnapshot['restored']> })} bridge={fake({ seenRestored: async () => false })} t={t} now={now} />)
  fireEvent.click(button(zh['project.restored.ok'])); await settle()
  expect(screen.getByRole('alert').textContent).toBe(t('project.failed'))
})

it('上限没读出来时不给填；读到以后，只改一项不会把另一项清掉', async () => {
  const setLimits = vi.fn(async () => ({ state: 'ok' as const })), form = (limits: ProjectSnapshot['limits'], unread = false) => <LimitsForm root={ROOT} limits={limits} unread={unread} bridge={fake({ setLimits } as unknown as Partial<ProjectBridge>)} t={t} />
  const { rerender } = render(form({ used: null }, true))
  expect([screen.queryAllByRole('textbox').length, screen.getByRole('status').textContent]).toEqual([0, zh['project.limits.unread']])
  rerender(form({ used: null }))
  rerender(form({ used: 0, day: 2_000_000, task: 500_000 }))
  const boxes = screen.getAllByRole('textbox') as HTMLInputElement[]
  expect(boxes.map(node => node.value)).toEqual(['200', '50'])
  fireEvent.change(boxes[0]!, { target: { value: '300' } })
  fireEvent.submit(boxes[0]!.form!); await settle()
  expect(JSON.stringify(setLimits.mock.calls)).toContain('500000')
  expect(JSON.stringify(setLimits.mock.calls)).toContain('3000000')
})

it('打字回答一道拍板：不带编号，不然后台不收；没送到也没有那一份要清', async () => {
  const api = hub()
  api.chats.get(ROOT)!.messages.push({ id: 'q1', at: now - 60_000, from: 'claude', kind: 'ask', text: '留哪一版？', options: ['新版', '旧版'], task: 'b' })
  Object.assign(api.chats.get(ROOT)!, { owners: { q1: 'b' } })
  api.say.mockRejectedValueOnce(new Error('断了'))
  await open(api)
  aimAt('接着「做乙」'); type('留新版，旧的先别删'); await send()
  expect(api.say.mock.calls[0]).toEqual([ROOT, '留新版，旧的先别删', 'q1', undefined, false, undefined, 'b'])
  expect(box().value).toBe('留新版，旧的先别删')
  await wait(600)
  expect([api.saved.get(ROOT)?.letter, api.clearLetter.mock.calls]).toEqual([undefined, []])
  await send()
  expect(api.say.mock.calls[1]).toEqual(api.say.mock.calls[0])
})

it('上次另开没送到的：放回来原样再发，沿用原来的编号，不会另开第二件', async () => {
  const api = hub()
  api.snapshot = snap({ letters: [lost({ apart: true })] })
  await open(api)
  await putBack(); await send()
  expect(api.openThing.mock.calls[0]).toEqual([ROOT, '上次没送到', undefined, false, undefined, lost().id])
})

it('上次另开没送到的，现在群里不忙了：原样再发照样带原来的编号，改过字的才重新问在哪做', async () => {
  const api = hub(), chat = api.chats.get(ROOT)!
  api.chats.set(ROOT, { ...chat, tasks: chat.tasks.map(task => ({ ...task, state: 'done' as const })) })
  api.snapshot = snap({ letters: [lost({ apart: true })] })
  await open(api)
  await putBack(); await send()
  expect(api.openThing.mock.calls[0]).toEqual([ROOT, '上次没送到', undefined, false, undefined, lost().id])
  expect(api.say).not.toHaveBeenCalled()
  cleanup(); resetProjectMemory(); resetDispatchMemory(); api.openThing.mockClear()
  await open(api)
  await putBack(); type('改成别的事'); await send()
  expect(api.openThing).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh['dispatch.sayTo.stale.inPlace'])
})

it('话排在后面的那件写明不用再说一遍，不写停着', async () => {
  const api = hub(), chat = api.chats.get(ROOT)!
  api.chats.set(ROOT, { ...chat, tasks: chat.tasks.map(task => task.id === 'b' ? { ...task, state: 'idle' as const } : task), claude: { text: '', startedAt: now, lastAt: now, task: 'a' }, queued: ['b'] })
  await open(api)
  const block = document.querySelector('[data-block="b"]')!
  expect(block.querySelector('header')!.textContent).toContain('排队中')
  expect(block.textContent).toContain('前一件做完就送给它，不用再说一遍。')
  expect(block.textContent).not.toMatch(/停着|现在没人在做/u)
  // 停下甲，排着的这句也不送了：先说清楚两件一起停。
  fireEvent.click(within(document.querySelector<HTMLElement>('[data-block="a"]')!).getByRole('button', { name: '停下这 2 件' }))
  expect(screen.getByRole('alertdialog').textContent).toContain('「做乙」')
})

it('正在恢复记录、恢复到一半停住：只写明在做什么、怎么办，什么都点不了，也不说成还没有项目；恢复好了自己换回来', async () => {
  const api = hub()
  api.registry = 'restoring'
  await draw(api)
  expect(screen.getByRole('status').textContent).toBe('正在恢复记录…几秒就好，好了这里会自己换成你的项目。')
  expect([screen.queryAllByRole('button').length, screen.queryByText(zh['dispatch.noProjects'])]).toEqual([0, null])
  api.registry = undefined
  await wait(DISPATCH_REFRESH_MS)
  expect(side().some(node => node.textContent!.includes('换书站'))).toBe(true)
  cleanup(); resetDispatchMemory()
  api.registry = 'halted'
  await draw(api)
  expect(screen.getByRole('alert').textContent).toBe('记录恢复到一半停住了请重新打开监控台，会接着做完。要先退出再打开，只关窗口不算。')
  expect([screen.queryAllByRole('button').length, screen.queryByText(zh['dispatch.noProjects'])]).toEqual([0, null])
})

it('有一样这次没读成：缺的照上一次看到的，不当成没有；已经不要的那句不会又冒出来', async () => {
  const other = '22222222-2222-4222-8222-222222222222', hit = { kind: 'day', used: 3, max: 2, digest: 'x' } as const
  const api = hub()
  api.snapshot = snap({ limits: { used: 3, day: 2, hit }, letters: [lost(), lost({ id: other, text: '另一句' })], broken: [{ id: 'x', what: '验收标准记录', effect: '现在不能核对。' }] })
  await open(api)
  const kept = () => [document.querySelectorAll('[data-lost]').length, document.querySelector('[data-broken="x"]') !== null, /看效果、合回、(上线|交付|上线或交付)、退回都照常/u.test(document.body.textContent!)]
  expect(kept()).toEqual([2, true, true])
  fireEvent.click(screen.getAllByRole('button', { name: '不要了' })[0]!)
  fireEvent.click(button('真的不要，删掉')); await settle()
  api.snapshot = { limits: { used: null }, broken: [], letters: [], missed: true }
  await api.change()
  expect(kept()).toEqual([1, true, true])
  expect(document.querySelector('[data-lost]')!.textContent).toContain('另一句')
  // 都读成了，没有就是没有。
  api.snapshot = snap()
  await api.change()
  expect(kept()).toEqual([0, false, false])
})

it('一打开就没读成进度：不写成停在第 1 步，说清楚怎么再读一次', async () => {
  const api = hub()
  api.bridge = { ...api.bridge, committee: { read: async () => ({ home: '/示例', busy: false, cases: [item], waiting: [], members: [], models: { claude: [], codex: [], antigravity: [] } }), onChange: () => () => {} } } as unknown as DispatchBridge
  api.snapshot = { limits: { used: null }, broken: [], letters: [], missed: true }
  await open(api)
  expect(screen.getByText(zh['project.missed'])).toBeTruthy()
  expect(document.body.textContent).not.toContain(t('dispatch.committee.strip', { n: 1, total: 2, title: '样子' }))
  api.snapshot = snap()
  await api.change()
  expect(screen.queryByText(zh['project.missed'])).toBeNull()
  expect(document.querySelector('[data-project-strip]')).not.toBeNull()
})

it('一打开项目文件夹就不在：顶部写明是找不到文件夹、要做什么，不叫他换项目；接上以后自己换成进度', async () => {
  const api = hub()
  api.bridge = { ...api.bridge, committee: { read: async () => ({ home: '/示例', busy: false, cases: [item], waiting: [], members: [], models: { claude: [], codex: [], antigravity: [] } }), onChange: () => () => {} } } as unknown as DispatchBridge
  api.snapshot = { limits: { used: null }, broken: [], letters: [], missed: true, away: true }
  await open(api)
  expect(screen.getByText(/^找不到这个项目的文件夹了，把硬盘接上，或把文件夹放回原处。.*会自己读/u)).toBeTruthy()
  expect(screen.queryByText(zh['project.missed'])).toBeNull()
  api.snapshot = snap()
  await api.change()
  expect(screen.queryByText(/找不到这个项目的文件夹/u)).toBeNull()
  expect(document.querySelector('[data-project-strip]')).not.toBeNull()
})

it('看结果时项目文件夹不在：写明是找不到文件夹、要做什么；接上以后自己读出来；别的原因照旧', async () => {
  let read: StageReview | 'away' | null = 'away', tell = () => {}
  render(<StagePage root={ROOT} item={item} snapshot={snap()} bridge={fake({ review: async () => read, onChange: listener => { tell = listener; return () => {} } })} t={t} now={now} loadImage={async () => null} onBack={() => {}} onQuote={() => {}} onPassed={() => {}} />)
  await settle()
  expect(screen.getByText(/^找不到这个项目的文件夹了，把硬盘接上，或把文件夹放回原处。.*会自己读/u)).toBeTruthy()
  expect(screen.queryByText(zh['project.review.gone'])).toBeNull()
  read = null
  act(() => tell()); await settle()
  expect(screen.getByText(zh['project.review.gone'])).toBeTruthy()
  read = review
  act(() => tell()); await settle()
  expect(screen.queryByText(/找不到这个项目的文件夹|没读出来/u)).toBeNull()
  expect(screen.getByText('做完了')).toBeTruthy()
})

it('用量还没读完：没挡住什么就什么都不说，不写成读不到用量', async () => {
  const api = hub()
  api.snapshot = snap({ limits: { used: null, day: 2_000_000 } })
  await open(api)
  expect(document.body.textContent).not.toContain('读不到')
})

it.each([['committee/甲/case.json', '立项书'], ['groups/automations.json', '自动开工的安排']])('没有阶段的群，%s 坏了也写明是哪份', (id, what) => {
  const { stage: _none, ...plain } = snap({ broken: [{ id, what, effect: '先停着。' }] })
  render(<ProjectNotices root={ROOT} snapshot={plain} bridge={fake()} t={t} now={now} />)
  expect(screen.getByRole('region', { name: `${what}读不出来` }).textContent).toContain('先停着。')
})

it.each([['有字有附件', '看这张图'], ['只有附件', '']])('没送到的话带过附件，%s：写出名字，放回去时说要重新放', async (_name, text) => {
  const api = hub()
  api.snapshot = snap({ letters: [lost({ text, files: ['封面.png', '清单.xlsx'] })] })
  await open(api)
  expect(document.querySelector('[data-lost] blockquote')!.textContent).toBe(`${text}封面.png、清单.xlsx`)
  await putBack()
  expect(box().value).toBe(text)
  expect(document.body.textContent).toContain('附件要重新放：封面.png、清单.xlsx')
})

it.each([
  ['引用里点的名不算', '请改「@Codex 写的标题」\n改短一点', '改短一点', '改短一点'],
  ['一句都不是他写的', '请改「@Codex 写的标题」', '', ''],
  ['对不上就整句都不算', '请改「@Codex 写的标题」', '@Codex 改短一点', ''],
])('没送到的话是引用来的：%s', async (_name, text, named, own) => {
  const api = hub()
  api.snapshot = snap({ letters: [lost({ text, named, task: 'a' })] })
  await open(api)
  await putBack(); await send()
  expect(api.say.mock.calls[0]!.slice(0, 7)).toEqual([ROOT, text, undefined, undefined, false, own, 'a'])
})

it('没送到的话点「不要了」：只清那一句', async () => {
  const api = hub()
  api.snapshot = snap({ letters: [lost(), lost({ id: '22222222-2222-4222-8222-222222222222', text: '另一句' })] })
  await open(api)
  fireEvent.click(screen.getAllByRole('button', { name: '不要了' })[0]!)
  fireEvent.click(button('真的不要，删掉')); await settle()
  expect(api.clearLetter.mock.calls).toEqual([[ROOT, lost().id]])
  expect(api.saveDraft).not.toHaveBeenCalled()
})

it.each([['切到别的页', () => cleanup()], ['关窗', () => window.dispatchEvent(new Event('pagehide'))], ['窗口收起', () => { document.documentElement.dataset.visible = 'false'; window.dispatchEvent(new Event('monitor-visible')) }]])('%s时马上存一次，不等停笔半秒', async (_name, leave) => {
  const api = hub()
  await open(api)
  document.documentElement.dataset.visible = 'true'
  type('写了一半')
  expect(api.saveDraft).not.toHaveBeenCalled()
  act(() => { leave() })
  expect(api.saveDraft).toHaveBeenCalledWith(ROOT, expect.objectContaining({ text: '写了一半' }))
})

it('离开页面以后才回来的「没发出去」：草稿照样先存上，再清后台那一份', async () => {
  const api = hub(), sending = later<GroupSay>()
  api.say.mockReturnValueOnce(sending.wait)
  const page = await open(api)
  aimAt('接着「做乙」'); type('先说一句'); await send()
  page.unmount(); await settle()
  api.log.length = 0
  await act(async () => { sending.done('failed') }); await settle()
  expect(api.log).toEqual(['存「先说一句」', `清 ${api.say.mock.calls[0]![7]}`])
})

it('正在检查合回后的样子时说话：写明查完再说、急的话怎么办，字和附件还在说话框里', async () => {
  const api = hub()
  await open(api)
  aimAt('接着「做乙」'); type('再改一下')
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(picker, 'files', { value: [new File(['x'], '图.png')], configurable: true })
  await act(async () => { fireEvent.change(picker) }); await settle()
  api.say.mockResolvedValueOnce('checking')
  await send()
  expect(screen.getByRole('alert').textContent).toBe('没发出去：正在检查合回后的样子，查完再说。急的话先去这件事的「看改动」点「停下检查」。')
  expect([box().value, within(screen.getByRole('list', { name: zh['dispatch.attach.list'] })).getAllByRole('listitem').length]).toEqual(['再改一下', 1])
})

const hit = (more: Partial<NonNullable<ProjectSnapshot['limits']['hit']>> = {}) => ({ kind: 'day' as const, used: 3_000_000, max: 2_000_000, digest: '卡一', ...more })
const card = () => document.querySelector<HTMLElement>('[data-limit-card]')!
it('用量到线没发出去：话还在框里，马上读出那张卡，写明能怎么办', async () => {
  const api = hub()
  await open(api)
  aimAt('接着「做乙」'); type('再改一下')
  api.say.mockResolvedValueOnce('limit')
  api.snapshot = snap({ limits: { used: 3_000_000, hit: hit() } })
  await send()
  expect([box().value, card() !== null]).toEqual(['再改一下', true])
  const alert = screen.getByRole('alert').textContent!
  for (const word of ['用量上限', '还在框里', '那张卡里选怎么办', '再点一次发送']) expect(alert).toContain(word)
  // 到线和读不到用量共用这一句，卡上的按钮不一样，不点名按钮。
  expect(alert).not.toContain('这次继续')
  // 点了「这次继续」或加过用量，就不再写挡住了；写的字留着。
  api.snapshot = snap({ limits: { used: 1, hit: hit({ put: true }) } }); await api.change()
  expect(screen.queryByRole('alert')).not.toBeNull()
  api.snapshot = snap({ limits: { used: null, hit: hit({ kind: 'unread', go: 'again' }) } }); await api.change()
  expect([screen.queryByRole('alert'), box().value]).toEqual([null, '再改一下'])
})

it('到线的卡：加上、这次继续、今天先停，交回去的都是当时看到的那张', async () => {
  const limitMore = vi.fn<ProjectBridge['limitMore']>(async () => ({ state: 'ok' })), api = hub({ limitMore })
  api.snapshot = snap({ limits: { used: 1, hit: hit({ kind: 'task', task: 'a', title: '做甲' }) } })
  await open(api)
  fireEvent.click(button('这件事再加一些'))
  fireEvent.click(button('加上')); await settle()
  fireEvent.click(button('今天先停')); await settle()
  api.snapshot = snap({ limits: { used: null, hit: hit({ kind: 'unread', digest: '卡二' }) } })
  await api.change()
  fireEvent.click(button('这次继续')); await settle()
  expect(limitMore.mock.calls).toEqual([
    [ROOT, expect.objectContaining({ task: 'a', digest: '卡一' }), 500_000], [ROOT, expect.objectContaining({ task: 'a', digest: '卡一' }), 0], [ROOT, expect.objectContaining({ digest: '卡二' }), 1]])
  expect(limitMore.mock.calls[2]![1].task).toBeUndefined()
})

it.each([['again', '可以了，把刚才那一步再做一次：话就再发一次，按钮就再点一次。'], ['on', '可以了，让它接着做就行。'], ['next', '可以了，接下来说的一句会照常开始。']] as const)('读不到用量时点过「这次继续」（%s）：写明接着怎么做，不再给按钮，也不催他', async (go, text) => {
  const api = hub()
  api.snapshot = snap({ limits: { used: null, hit: hit({ kind: 'unread' }) } })
  await open(api)
  expect(card().dataset.tone).toBeUndefined()
  api.snapshot = snap({ limits: { used: null, hit: hit({ kind: 'unread', go }) } })
  await api.change()
  expect([within(card()).getByRole('status').textContent, within(card()).queryAllByRole('button'), card().dataset.tone]).toEqual([text, [], 'plain'])
})

it('读不到用量、还没挡住什么：不用「等你」的颜色，按钮照给', async () => {
  const api = hub()
  api.snapshot = snap({ limits: { used: null, hit: hit({ kind: 'unread', idle: true }) } })
  await open(api)
  expect([card().dataset.tone, within(card()).getAllByRole('button').map(node => node.textContent)]).toEqual(['plain', ['这次继续', '今天先停']])
})

it('到线的卡换成别的事：正展开的填数框收起；还是那件、只是数变了就不收', async () => {
  const api = hub(), show = async (more: Parameters<typeof hit>[0]) => { api.snapshot = snap({ limits: { used: 1, hit: hit({ kind: 'task', ...more }) } }); await api.change() }
  await open(api)
  await show({ task: 'a', title: '做甲' })
  fireEvent.click(button('这件事再加一些'))
  fireEvent.change(screen.getByLabelText('再加多少万'), { target: { value: '80' } })
  await show({ task: 'a', title: '做甲', used: 4_000_000, digest: '卡二' })
  expect((screen.getByLabelText('再加多少万') as HTMLInputElement).value).toBe('80')
  await show({ task: 'b', title: '做乙', digest: '卡三' })
  expect(card().textContent).toContain('做乙')
  expect(screen.queryByLabelText('再加多少万')).toBeNull()
})

it('点的时候情形已经变了：重新读一遍，写明请再看一眼，填的数留着；再点一次就用新的那张', async () => {
  const limitMore = vi.fn<ProjectBridge['limitMore']>(async () => ({ state: 'ok' })), api = hub({ limitMore })
  api.snapshot = snap({ limits: { used: 1, hit: hit() } })
  await open(api)
  fireEvent.click(button('今天再加一些'))
  fireEvent.change(screen.getByLabelText('再加多少万'), { target: { value: '80' } })
  limitMore.mockImplementationOnce(async () => { api.snapshot = snap({ limits: { used: 1, hit: hit({ used: 4_000_000, digest: '卡二' }) } }); return { state: 'changed' } })
  const read = api.read.mock.calls.length
  fireEvent.click(button('加上')); await settle()
  expect(api.read.mock.calls.length).toBe(read + 1)
  expect(card().textContent).toContain('用了 400 万')
  expect(card().textContent).toContain('情况刚变了，请再看一眼')
  expect((screen.getByLabelText('再加多少万') as HTMLInputElement).value).toBe('80')
  fireEvent.click(button('加上')); await settle()
  expect(limitMore.mock.calls[1]).toEqual([ROOT, expect.objectContaining({ digest: '卡二' }), 800_000])
  expect(card().textContent).not.toContain('情况刚变了')
})

it.each([
  ['没发的草稿', '这一处写的字先不存。', 'drafts/say.json'], ['验收标准记录', '现在不能核对，也不能通过。', 'groups/一.acceptance.json'], ['项目群的登记', '现在开不了新的事。', 'groups/groups.json'],
])('读不出来的是%s：写明是哪份、什么不能用、能从哪天取回；取回前先问，焦点在「先不」', async (what, effect, id) => {
  const restore = vi.fn<ProjectBridge['restore']>(async () => ({ state: 'ok' })), api = hub({ restore })
  // 没有阶段的群也要说。
  const { stage: _none, ...plain } = snap({ broken: [{ id, what, effect, back: { id: '备份一', at: now - 24 * 3_600_000 } }] })
  api.snapshot = plain
  await open(api)
  const notice = document.querySelector('[data-broken]')!
  for (const word of [`${what}读不出来`, effect, '原样留着']) expect(notice.textContent).toContain(word)
  fireEvent.click(button(/^从.* 的备份取回这一份$/u))
  expect(screen.getByRole('alertdialog').textContent).toContain('取回的是上线交付记录的，备份以后做过的不在里面，现在是哪一版要你看一眼。')
  expect(document.activeElement?.textContent).toBe('先不')
  expect(restore).not.toHaveBeenCalled()
  fireEvent.click(button('取回')); await settle()
  expect(restore).toHaveBeenCalledWith('备份一', id)
})

it('群登记坏了、哪个群都打不开：能从最近一份好的备份取回，先问一句；没有好的备份就不给按钮', async () => {
  const restore = vi.fn<ProjectBridge['restore']>(async () => ({ state: 'ok' }))
  const api = hub({ restore, backups: async () => ({ busy: [], items: [{ id: '旧', at: now - 3_000, kind: 'day' }, { id: '好', at: now - 2_000, kind: 'day' }, { id: '坏', at: now - 1_000, kind: 'day', bad: '少了文件' }] }) })
  api.registry = 'broken'
  await draw(api)
  fireEvent.click(button(/的备份取回登记$/u))
  expect(document.activeElement?.textContent).toBe('先不')
  expect(restore).not.toHaveBeenCalled()
  fireEvent.click(button('取回')); await settle()
  expect(restore).toHaveBeenCalledWith('好', 'groups/groups.json')
  cleanup(); resetDispatchMemory()
  const none = hub({ backups: async () => ({ busy: [], items: [] }) })
  none.registry = 'broken'
  await draw(none)
  expect(screen.getByRole('alert').textContent).toContain(zh['dispatch.registry.broken'])
  expect(screen.queryByRole('button', { name: /取回/u })).toBeNull()
})

/** 总看板上项目状态等他的一行，照后台给的样子；source 是那个群最后一条消息。 */
const head = (kind: string, text: string, source = 'b'): BoardItem => ({ id: `head:${ROOT}:${kind}:0`, project: ROOT, projectName: '换书站', kind: 'ask', text, from: 'claude', at: now, source: { type: 'message', id: source } })
it('项目状态等他的行：不出答题的框，点了去那个群最上面', async () => {
  const api = hub()
  api.board = [head('review', '这一阶段做完了，等你看结果')]
  await draw(api)
  const row = document.querySelector('[data-board] [data-kind="ask"]')!
  expect(row.textContent).toContain('这一阶段做完了，等你看结果')
  expect(row.querySelectorAll('button')).toHaveLength(1)
  fireEvent.click(row.querySelector('button')!); await settle()
  expect(screen.getByRole('heading', { level: 2, name: '换书站' })).toBeTruthy()
  expect(screen.queryByText(zh['dispatch.reveal.missing'])).toBeNull()
})

it('左栏、「全部项目」、群标题的件数和这些行对得上，同一件不数两遍', async () => {
  const api = hub(), ask: GroupMessage = { id: '问', at: now, from: 'claude', kind: 'ask', text: '用哪种颜色？', options: ['红', '蓝'], task: 'b' }
  api.chats.get(ROOT)!.messages.push(ask)
  api.snapshot = snap({ limits: { used: 1, hit: hit() } })
  // 项目状态的两行，source 正好是还没答的那道题。
  api.board = [{ id: 'ask:问', project: ROOT, projectName: '换书站', kind: 'ask', text: ask.text, from: 'claude', at: now, source: { type: 'message', id: '问' }, options: ['红', '蓝'] }, head('review', '等你看结果', '问'), head('limit', '用量到线了，等你选怎么办', '问')]
  await draw(api)
  const count = (name: string) => side().find(node => node.querySelector('strong')?.textContent === name)!.querySelector('[role="img"]')?.textContent
  expect(document.querySelectorAll('[data-board] [data-kind="ask"] article, [data-board] article[data-kind="ask"]')).toHaveLength(3)
  expect([count(zh['dispatch.board']), count('换书站')]).toEqual(['3', '3'])
  await enter()
  expect(screen.getByRole('heading', { level: 2, name: '换书站' }).nextElementSibling!.textContent).toContain('3 件等你')
})

it('答完题以后，项目状态那几行不会让别的题一直点不动', async () => {
  const api = hub(), row = (id: string): BoardItem => ({ id: `ask:${id}`, project: ROOT, projectName: '换书站', kind: 'ask', text: `${id}？`, from: 'claude', at: now, source: { type: 'message', id }, options: [`${id}好`] })
  api.board = [row('甲'), row('乙'), head('review', '等你看结果', '甲')]
  await draw(api)
  api.say.mockImplementation(async () => { api.board = [row('乙'), head('review', '等你看结果', '甲')]; return 'ok' })
  fireEvent.click(button(/甲好/u)); await settle()
  await wait(DISPATCH_REFRESH_MS + 2_000)
  expect(button(/乙好/u).disabled).toBe(false)
})

it('项目状态等他的每一件都有一句话；没填网址的写「交付」，退回写「退回」', () => {
  const run = { id: 'r1', kind: 'release', version: now, startedAt: now } as const, off = { on: false, gaps: [] }
  const one = (more: Partial<ProjectSnapshot>) => { const shown = snap(more); return waits(shown).map(kind => [headId(ROOT, kind, shown, '2026-12-23'), headText(kind, shown)]) }
  const id = (rest: string) => `head:${ROOT}:${rest}`, calm = { stage: { state: 'doing', step: 1, passed: [] } } as const
  const at = (state: StageState) => one({ stage: { state, step: 1, passed: [] } })
  expect((['idle', 'doing', 'asked', 'halted', 'checking', 'release', 'review', 'changed', 'unchecked', 'confirm', 'final', 'closed'] as const).flatMap(at)).toEqual([
    [id('idle:1'), '下一阶段还没开始'], [id('release:1'), '网站做好了，等你看上线清单'], [id('review:1'), '这一阶段做完了，等你看结果'], [id('changed:1'), '核对后内容又改了，等你重新核对'],
    [id('unchecked:1'), '还没核对出来'], [id('confirm:1'), '先说现在做到第几阶段'], [id('final:1'), '各阶段都做完了，等你总验收'],
  ])
  const release = (state: 'unclear' | 'failed' | 'live', kind: 'release' | 'rollback' = 'release') => ({ ...calm, release: { pending: 0, history: [], now: { ...run, kind, state, ...(state === 'live' && { proof: 'reachable' as const }) } } })
  expect([...one(release('unclear')), ...one(release('failed')), ...one(release('live')), ...one(release('failed', 'rollback')), ...one(release('live', 'rollback'))]).toEqual([
    [id('unclear:r1'), '不清楚上线成没成'], [id('failed:r1'), '上线没成功'], [id('unsure:r1'), '上线好了，等你看一眼是不是新版'], [id('failed:r1'), '退回没成功'], [id('unsure:r1'), '退回好了，等你看一眼换回来了没有']])
  expect([...one({ ...release('unclear'), patrol: off }), ...one({ ...release('failed'), patrol: off }), ...one({ stage: { state: 'release', step: 0, passed: [] }, patrol: off })].map(([, text]) => text))
    .toEqual(['不清楚交付成没成', '交付没成功', '成品做好了，等你看交付清单'])
  expect(one({ ...calm, broken: [{ id: 'a', what: '', effect: '' }], patrol: { site: 'https://example.com', on: true, gaps: [], outage: { since: now, why: '' } } })).toEqual([[id('down:now'), '网站打不开'], [id('broken:now'), '有记录读不出来']])
  const hit = (kind: 'day' | 'unread') => one({ ...calm, limits: { used: null, hit: { kind, used: 1, max: 1 } } })
  expect([hit('day'), hit('unread')]).toEqual([[[id('limit:2026-12-23'), '用量到线了，等你选怎么办']], [[id('limit:2026-12-23'), '读不到用量，等你选怎么办']]])
})
