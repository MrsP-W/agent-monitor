// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BoardItem, DayRecap, Decision, DispatchBridge, EffectAgentSummary, EffectJob, EffectResult, EffectSnapshot, GroupChat, GroupInfo, GroupMessage, RecapDone, RecapTodo } from '../../src/shared/dispatch.ts'
import { DECISIONS_PAGE, DECISIONS_REFRESH_MS } from '../../src/renderer/workbench/DispatchDays.tsx'
import { EFFECT_REFRESH_MS } from '../../src/renderer/workbench/DispatchEffect.tsx'
import { CHAT_REFRESH_MS, DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 20, 15).getTime()
const min = 60_000, day = 24 * 60 * min
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: `/Users/me/${key}`, busy: false, waiting: false, ...more })
const msg = (id: string, from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, ago: number, more: Partial<GroupMessage> = {}): GroupMessage => ({ id, at: now - ago * min, from, kind, text, ...more })
const done = (id: string, goal: string, ago: number, more: Partial<RecapDone> = {}): RecapDone => ({ id: `done:${id}`, project: '网店', projectName: '网店', goal, from: 'claude', at: now - ago * min, source: { type: 'message', id }, results: [], ...more })
const todo = (kind: RecapTodo['kind'], id: string, goal: string, ago: number, more: Partial<RecapTodo> = {}): RecapTodo => ({ id: `${kind}:${id}`, project: '网店', projectName: '网店', kind, goal, from: 'claude', at: now - ago * min, source: { type: 'message', id }, ...more })
const decision = (id: string, ago: number, more: Partial<Decision> = {}): Decision => ({ id, project: '网店', projectName: '网店', kind: 'choice', question: '要上线吗？', choice: '上线', from: 'claude', at: now - ago * min, ...more })
const item = (kind: BoardItem['kind'], id: string, text: string, ago: number, more: Partial<BoardItem> = {}): BoardItem =>
  ({ id: `${kind}:${id}`, project: '网店', projectName: '网店', kind, text, from: 'claude', at: now - ago * min, source: { type: 'message', id }, ...more })
/** 一个等人放行的许诺：open 之后才有结果。 */
function gate<T>() { let open!: (value: T) => void; const wait = new Promise<T>(resolve => { open = resolve }); return { wait, open } }

/** 假的后台：小结按日子给，没有的日子是 null。 */
function bridge(groups: GroupInfo[] = [group('网店'), group('知识库')], chats: Record<string, GroupMessage[]> = {}) {
  const api = {
    list: groups,
    days: new Map<string, DayRecap>(),
    decisionItems: [] as Decision[],
    boardItems: [] as BoardItem[],
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [...api.list] })),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [...api.boardItems] })),
    decisions: vi.fn<DispatchBridge['decisions']>(async () => ({ at: Date.now(), items: [...api.decisionItems] })),
    rules: vi.fn<DispatchBridge['rules']>(async () => []),
    recap: vi.fn<DispatchBridge['recap']>(async wanted => api.days.get(wanted ?? '2026-12-20') ?? null),
    effect: vi.fn<DispatchBridge['effect']>(async () => null),
    chat: vi.fn<DispatchBridge['chat']>(async (key): Promise<GroupChat | null> => ({ key, messages: [...chats[key] ?? []], runs: [], outside: [], tasks: [] })),
    say: vi.fn<DispatchBridge['say']>(async () => 'ok'),
    attach: vi.fn<DispatchBridge['attach']>(async () => 'failed'),
    preview: vi.fn<DispatchBridge['preview']>(async () => null),
    openResult: vi.fn<DispatchBridge['openResult']>(async () => true),
    openFile: vi.fn<DispatchBridge['openFile']>(async () => true),
    discard: vi.fn<DispatchBridge['discard']>(async () => true),
    listen: vi.fn<DispatchBridge['listen']>(async () => 'ok'),
    stopListening: vi.fn<DispatchBridge['stopListening']>(async () => ({ text: '' })),
    onHearing: vi.fn<DispatchBridge['onHearing']>(() => () => {}),
    halt: vi.fn<DispatchBridge['halt']>(async () => true),
    compact: vi.fn<DispatchBridge['compact']>(async () => 'ok'),
    roles: vi.fn<DispatchBridge['roles']>(async () => null),
    setRole: vi.fn<DispatchBridge['setRole']>(async () => null),
    changes: vi.fn<DispatchBridge['changes']>(async () => null),
    changeText: vi.fn<DispatchBridge['changeText']>(async () => null),
    commitChanges: vi.fn<DispatchBridge['commitChanges']>(async () => ({ state: 'failed' })),
    openThing: vi.fn<DispatchBridge['openThing']>(async () => ({ state: 'failed' })),
    mergeThing: vi.fn<DispatchBridge['mergeThing']>(async () => ({ state: 'failed' })),
    dropThing: vi.fn<DispatchBridge['dropThing']>(async () => true),
    detail: vi.fn<DispatchBridge['detail']>(async () => null),
    stop: vi.fn<DispatchBridge['stop']>(async () => 'stopped'),
  }
  return api
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const open = async (api: ReturnType<typeof bridge>, more: Partial<Parameters<typeof DispatchPage>[0]> = {}) => {
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} {...more} />)
  await settle()
  return page
}
const tab = (name: string) => screen.getByRole('tab', { name })
const tabs = () => screen.getAllByRole('tab').map(node => `${node.textContent}${node.getAttribute('aria-selected') === 'true' ? '✓' : ''}`)
const show = async (name: string) => { fireEvent.click(tab(name)); await settle() }
const panel = () => screen.getByRole('tabpanel')
const dayHead = () => within(panel()).getAllByRole('heading', { level: 3 })[0]!.textContent
const step = (name: string) => screen.getByRole('button', { name })
const off = (node: HTMLElement) => node.getAttribute('aria-disabled') === 'true'
const nav = () => within(screen.getByRole('navigation', { name: t('dispatch.groups') }))
const boardRow = () => nav().getAllByRole('listitem')[0]!
const groupButton = (name: string) => nav().getAllByRole('listitem').slice(1).map(node => within(node).getByRole('button')).find(button => button.querySelector('strong')?.textContent === name)!
const regionTexts = (name: string) => within(screen.getByRole('region', { name })).getAllByRole('article').map(node => node.textContent)
const today = (more: Partial<DayRecap> = {}): DayRecap => ({ day: '2026-12-20', at: now, older: '2026-12-18', done: [], todo: [], ...more })

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory() })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; vi.useRealTimers() })

it('看板标题栏有四个并列的视图，默认「现在」；切到别的视图后去群里再点「全部项目」、换页回来都还停在那个视图，清掉记忆才回到「现在」', async () => {
  const api = bridge()
  api.boardItems = [item('blocked', 'z', '额度用完了。', 20)]
  api.days.set('2026-12-20', today({ done: [done('s', '结算页加优惠券', 30)] }))
  const page = await open(api)
  expect(tabs()).toEqual(['现在✓', '每日小结', '决定记录', '成效'])
  expect(screen.getByRole('tablist', { name: '看板视图' })).toBeTruthy()
  expect(screen.getByRole('region', { name: '遇到阻碍' })).toBeTruthy()
  expect([api.recap.mock.calls.length, api.decisions.mock.calls.length]).toEqual([0, 0])
  await show('每日小结')
  expect(tabs()).toEqual(['现在', '每日小结✓', '决定记录', '成效'])
  expect(screen.queryByRole('region', { name: '遇到阻碍' })).toBeNull()
  expect(api.recap.mock.calls).toEqual([[]])
  expect(panel().getAttribute('aria-labelledby')).toBe(tab('每日小结').id)
  // 左边「全部项目」那一行照常数着现在的事。
  expect(boardRow().textContent).toContain('1 件卡住')
  // 用键盘：左右键换视图，焦点跟着走。
  tab('每日小结').focus()
  fireEvent.keyDown(tab('每日小结'), { key: 'ArrowRight' })
  await settle()
  expect(tabs()).toEqual(['现在', '每日小结', '决定记录✓', '成效'])
  expect(document.activeElement).toBe(tab('决定记录'))
  expect(api.decisions).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(tab('决定记录'), { key: 'ArrowRight' })
  expect(tabs()).toEqual(['现在', '每日小结', '决定记录', '成效✓'])
  fireEvent.keyDown(tab('成效'), { key: 'ArrowRight' })
  expect(tabs()).toEqual(['现在✓', '每日小结', '决定记录', '成效'])
  fireEvent.keyDown(tab('现在'), { key: 'ArrowLeft' })
  expect(document.activeElement).toBe(tab('成效'))
  fireEvent.keyDown(tab('成效'), { key: 'ArrowLeft' })
  fireEvent.keyDown(tab('决定记录'), { key: 'ArrowLeft' })
  await settle()
  expect(tabs()).toEqual(['现在', '每日小结✓', '决定记录', '成效'])
  expect(tab('每日小结').tabIndex).toBe(0)
  expect(tab('现在').tabIndex).toBe(-1)
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(screen.queryByRole('tablist')).toBeNull()
  fireEvent.click(within(boardRow()).getByRole('button'))
  await settle()
  expect(tabs()).toEqual(['现在', '每日小结✓', '决定记录', '成效'])
  page.unmount()
  await open(api)
  expect(tabs()).toEqual(['现在', '每日小结✓', '决定记录', '成效'])
  expect(regionTexts('今日成果')).toEqual(['CC结算页加优惠券14:30'])
  cleanup()
  resetDispatchMemory()
  await open(api)
  expect(tabs()).toEqual(['现在✓', '每日小结', '决定记录', '成效'])
})

it('每日小结打开是今天：成果按项目分组，写目标、结论和能打开的成果；待办按等你拍板、卡住、停着、正在推进排；今天跟着看板的节奏取', async () => {
  const api = bridge()
  api.days.set('2026-12-20', today({
    done: [done('s1', '结算页加优惠券', 30, { text: '已经能用优惠券下单。', results: [{ name: '结算页.png', kind: 'file', message: 'm9', index: 2 }] }),
      done('k1', '整理常见问题', 60, { project: '知识库', projectName: '知识库', from: 'codex', outside: true, source: { type: 'run', id: 'codex-worker/k1' } }), done('s2', '修首页轮播', 90)],
    todo: [todo('ask', 'a1', '上线优惠券', 5, { text: '要现在上线吗？' }), todo('blocked', 'b1', '同步库存', 40, { text: '额度用完了。', from: 'antigravity' }), todo('idle', 'i1', '改登录页', 120), todo('running', 'r1', '跑回归测试', 2, { from: 'codex', source: { type: 'run', id: 'codex-worker/r1' } })],
  }))
  await open(api)
  await show('每日小结')
  expect(dayHead()).toBe('今天 12月20日 周日')
  expect(within(panel()).getAllByRole('heading').map(node => `${node.tagName}:${node.textContent}`)).toEqual(['H3:今天 12月20日 周日', 'H3:今日成果3', 'H4:网店2', 'H4:知识库1', 'H3:明日待办4', 'H4:等你拍板1', 'H4:遇到阻碍1', 'H4:停着1', 'H4:正在推进1'])
  expect(within(screen.getByRole('group', { name: '网店2' })).getAllByRole('article').map(node => node.textContent)).toEqual(['CC结算页加优惠券14:30已经能用优惠券下单。结算页.png', 'CC修首页轮播13:30'])
  expect(regionTexts('明日待办')).toEqual(['CC网店Claude Code14:55上线优惠券要现在上线吗？', 'AG网店Antigravity14:20同步库存额度用完了。', 'CC网店Claude Code13:00改登录页', 'CX网店Codex14:58跑回归测试'])
  // 这里只看不答：没有回答的按钮。
  expect(within(panel()).queryByRole('button', { name: /回答/u })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '打开成果：结算页.png' }))
  expect(api.openResult).toHaveBeenCalledWith('网店', 'm9', 2)
  // 不在今天时才有「回到今天」；今天没有更晚的一天。
  expect(screen.queryByRole('button', { name: '回到今天' })).toBeNull()
  expect([off(step('更早的一天')), off(step('更晚的一天'))]).toEqual([false, true])
  api.days.set('2026-12-20', today({ done: [done('s3', '新做完的一件', 0)] }))
  await tick(DISPATCH_REFRESH_MS)
  expect(api.recap.mock.calls).toEqual([[], []])
  expect(regionTexts('今日成果')).toEqual(['CC新做完的一件15:00'])
  expect(screen.queryByRole('region', { name: '明日待办' })).toBeNull()
  // 派活那条点了开细节栏。
  api.days.set('2026-12-20', today({ done: [done('k1', '整理常见问题', 60, { from: 'codex', source: { type: 'run', id: 'codex-worker/k1' } })] }))
  await tick(DISPATCH_REFRESH_MS)
  fireEvent.click(screen.getByRole('button', { name: '看这件活的细节：整理常见问题' }))
  await settle()
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
  expect(api.detail).toHaveBeenCalledWith('codex-worker/k1')
  expect(screen.getByRole('button', { name: '看这件活的细节：整理常见问题' }).getAttribute('aria-pressed')).toBe('true')
})

it('看今天时原生待决定也进待办的等你拍板，数目和「现在」对得上，点了打开那段对话；在「现在」里刚点过选项的问题这里也先藏起来', async () => {
  const ask = { id: 'q', kind: 'approval' as const, at: now - 2 * min, label: '等你选择', native: { kind: 'question' as const, questions: [{ question: '选一种配色', header: '', multiSelect: false, options: [] }] } }
  const session: MonitorSession = { id: 'a', agent: 'claude', surface: 'cli', title: '改首页', cwd: '/Users/me/网店/src', startedAt: now - 60 * min, status: 'done', prompt: '', steps: [], files: [], activityAt: now - 2 * min, attentions: [ask] }
  const opened = vi.fn<(session: MonitorSession) => void>()
  const api = bridge()
  api.boardItems = [item('ask', 'a1', '要现在上线吗？', 5, { options: ['上线', '等等'] }), item('ask', 'a2', '留哪一版？', 9, { options: ['新版'] })]
  api.days.set('2026-12-20', today({ todo: [todo('ask', 'a1', '上线优惠券', 5, { id: '和看板上的编号不一样', text: '要现在上线吗？' }), todo('ask', 'a2', '挑首页图', 9, { text: '留哪一版？' })] }))
  api.days.set('2026-12-18', { day: '2026-12-18', at: now, newer: '2026-12-20', done: [], todo: [todo('ask', 'old', '定字体', 2 * 24 * 60)] })
  await open(api, { sessions: [session], titleOf: one => one.title, onOpenSession: opened })
  expect(screen.getByRole('heading', { name: '等你拍板3' })).toBeTruthy()
  await show('每日小结')
  expect(screen.getByRole('heading', { level: 3, name: '明日待办3' })).toBeTruthy()
  expect(within(screen.getByRole('group', { name: '等你拍板3' })).getAllByRole('article').map(node => node.textContent)).toEqual(['CC网店Claude Code14:58改首页：选一种配色', 'CC网店Claude Code14:55上线优惠券要现在上线吗？', 'CC网店Claude Code14:51挑首页图留哪一版？'])
  fireEvent.click(screen.getByRole('button', { name: '打开这段对话：改首页：选一种配色' }))
  expect(opened).toHaveBeenCalledWith(session)
  await show('现在')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '回答「网店」：上线' })) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '上线', 'a1')
  await show('每日小结')
  expect(within(screen.getByRole('group', { name: '等你拍板2' })).getAllByRole('article').map(node => node.textContent)).toEqual(['CC网店Claude Code14:58改首页：选一种配色', 'CC网店Claude Code14:51挑首页图留哪一版？'])
  // 以前的日子不并原生待决定。
  fireEvent.click(step('更早的一天'))
  await settle()
  expect(regionTexts('当天没做完')).toEqual(['CC网店Claude Code15:00定字体'])
})

it('翻到以前的日子：标题换说法，后来解决了的待办弱化并写明；以前的日子翻到时只取一次；「回到今天」和翻到头不能点', async () => {
  const api = bridge()
  api.days.set('2026-12-20', today({ done: [done('s', '结算页加优惠券', 30)] }))
  api.days.set('2026-12-18', { day: '2026-12-18', at: now, older: '2026-12-15', newer: '2026-12-20', done: [done('p', '修搜索', 2 * 24 * 60)],
    todo: [todo('ask', 'q', '定字体', 2 * 24 * 60 + 30, { text: '用哪种字体？', settled: true }), todo('idle', 'w', '改登录页', 3 * 24 * 60)] })
  api.days.set('2026-12-15', { day: '2026-12-15', at: now, newer: '2026-12-18', done: [], todo: [] })
  await open(api)
  await show('每日小结')
  fireEvent.click(step('更早的一天'))
  await settle()
  expect(api.recap).toHaveBeenLastCalledWith('2026-12-18')
  expect(within(panel()).getAllByRole('heading').map(node => node.textContent)).toEqual(['12月18日 周五', '当天成果1', '网店1', '当天没做完2', '等你拍板1', '停着1'])
  expect(panel().textContent).not.toMatch(/今日|明日/u)
  const settled = within(screen.getByRole('group', { name: '等你拍板1' })).getByRole('article')
  expect(settled.dataset.settled).toBe('')
  expect(settled.textContent).toBe('CC网店Claude Code后来已处理14:30定字体用哪种字体？')
  // 不是这一天开始的事带上日期。
  expect(within(screen.getByRole('group', { name: '停着1' })).getByRole('article').textContent).toBe('CC网店Claude Code12/17 15:00改登录页')
  expect(within(screen.getByRole('group', { name: '停着1' })).getByRole('article').dataset.settled).toBeUndefined()
  const calls = api.recap.mock.calls.length
  await tick(DISPATCH_REFRESH_MS * 3)
  expect(api.recap).toHaveBeenCalledTimes(calls)
  fireEvent.click(step('更早的一天'))
  await settle()
  expect(dayHead()).toBe('12月15日 周二')
  expect(panel().textContent).toContain(t('dispatch.days.empty.past'))
  expect([off(step('更早的一天')), off(step('更晚的一天'))]).toEqual([true, false])
  // 到头了再点也不取。
  fireEvent.click(step('更早的一天'))
  await settle()
  expect(api.recap).toHaveBeenCalledTimes(calls + 1)
  fireEvent.click(step('更晚的一天'))
  await settle()
  expect(dayHead()).toBe('12月18日 周五')
  fireEvent.click(screen.getByRole('button', { name: '回到今天' }))
  await settle()
  expect(dayHead()).toBe('今天 12月20日 周日')
  expect(regionTexts('今日成果')).toEqual(['CC结算页加优惠券14:30'])
  expect(screen.queryByRole('button', { name: '回到今天' })).toBeNull()
  expect(document.activeElement).toBe(step('更早的一天'))
  // 往后翻到今天那天就是「今天」，接着定时取。
  fireEvent.click(step('更早的一天'))
  await settle()
  fireEvent.click(step('更晚的一天'))
  await settle()
  expect(dayHead()).toBe('今天 12月20日 周日')
  const before = api.recap.mock.calls.length
  await tick(DISPATCH_REFRESH_MS)
  expect(api.recap.mock.calls.slice(before)).toEqual([[]])
})

it('切日子时新的没到先留着旧内容不闪白；连着点时只认最后点的那天，晚回来的旧结果不盖掉正在看的', async () => {
  const api = bridge()
  api.days.set('2026-12-20', today({ done: [done('s', '结算页加优惠券', 30)] }))
  const past: DayRecap = { day: '2026-12-18', at: now, newer: '2026-12-20', done: [done('p', '修搜索', 2 * 24 * 60)], todo: [] }
  await open(api)
  await show('每日小结')
  const slow = gate<DayRecap | null>()
  api.recap.mockImplementationOnce(() => slow.wait)
  fireEvent.click(step('更早的一天'))
  await settle()
  // 标题先换到点的那天，内容还是原来的，标成正在读取，这时不能再往前后翻。
  expect(dayHead()).toBe('12月18日 周五')
  expect(regionTexts('今日成果')).toEqual(['CC结算页加优惠券14:30'])
  expect(panel().querySelector('[aria-busy="true"]')).not.toBeNull()
  expect(within(panel()).getByRole('status').textContent).toBe(t('dispatch.board.loading'))
  expect([off(step('更早的一天')), off(step('更晚的一天'))]).toEqual([true, true])
  fireEvent.click(screen.getByRole('button', { name: '回到今天' }))
  await settle()
  expect(dayHead()).toBe('今天 12月20日 周日')
  expect(panel().querySelector('[aria-busy="true"]')).toBeNull()
  await act(async () => { slow.open(past) })
  await settle()
  expect(dayHead()).toBe('今天 12月20日 周日')
  expect(regionTexts('今日成果')).toEqual(['CC结算页加优惠券14:30'])
  expect(screen.queryByRole('region', { name: '当天成果' })).toBeNull()
  // 晚回来的那份记着：再翻过去马上就有，同时照常再取一次。
  api.days.set('2026-12-18', { ...past, done: [done('p2', '修搜索和筛选', 2 * 24 * 60)] })
  const again = gate<DayRecap | null>()
  api.recap.mockImplementationOnce(() => again.wait)
  fireEvent.click(step('更早的一天'))
  await settle()
  expect(regionTexts('当天成果')).toEqual(['CC修搜索15:00'])
  expect(panel().querySelector('[aria-busy="true"]')).toBeNull()
  await act(async () => { again.open(api.days.get('2026-12-18')!) })
  expect(regionTexts('当天成果')).toEqual(['CC修搜索和筛选15:00'])
})

it('小结读取中、这天没有记录、读不到各有一句话；读不到能再试一次且重试时不冒出另一天的内容；换页回来还停在原来那天', async () => {
  const api = bridge()
  const first = gate<DayRecap | null>()
  api.recap.mockImplementationOnce(() => first.wait)
  const page = await open(api)
  await show('每日小结')
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  await act(async () => { first.open(today()) })
  expect(panel().textContent).toContain(t('dispatch.days.empty.today'))
  // 今天有了记录后再翻到更早的一天且失败：重试加载期间显示读取中，不冒出今天的内容。
  api.days.set('2026-12-20', today({ done: [done('s', '结算页加优惠券', 30)] }))
  await tick(DISPATCH_REFRESH_MS)
  expect(regionTexts('今日成果')).toEqual(['CC结算页加优惠券14:30'])
  api.recap.mockRejectedValueOnce(new Error('读不到'))
  fireEvent.click(step('更早的一天'))
  await settle()
  expect(panel().textContent).toContain(t('dispatch.days.failed'))
  expect(panel().textContent).not.toContain('结算页加优惠券')
  const retry = gate<DayRecap | null>()
  api.recap.mockImplementationOnce(() => retry.wait)
  fireEvent.click(screen.getByRole('button', { name: '再试一次' }))
  await settle()
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  expect(panel().textContent).not.toContain('结算页加优惠券')
  expect(panel().querySelector('[aria-busy="true"]')).toBeNull()
  const past: DayRecap = { day: '2026-12-18', at: now, newer: '2026-12-20', done: [done('p', '修搜索', 2 * 24 * 60)], todo: [] }
  api.days.set('2026-12-18', past)
  await act(async () => { retry.open(past) })
  expect(regionTexts('当天成果')).toEqual(['CC修搜索15:00'])
  page.unmount()
  await open(api)
  expect(dayHead()).toBe('12月18日 周五')
  expect(regionTexts('当天成果')).toEqual(['CC修搜索15:00'])
  expect(api.recap).toHaveBeenLastCalledWith('2026-12-18')
})

it('从小结、决定记录、看板点一条群消息：取这个群的聊天带上那条的编号，停在这个群期间一直带着；重新点进这个群或换群就不带', async () => {
  const early = msg('早', 'claude', 'summary', '很早以前做完的。', 9000)
  const api = bridge([group('网店'), group('知识库')], { 网店: [msg('m1', 'me', 'say', '第一件', 9010), early, msg('m2', 'me', 'say', '第二件', 10)] })
  api.days.set('2026-12-20', today({ done: [done('早', '很早以前的一件', 30)] }))
  api.decisionItems = [decision('早', 20)]
  api.boardItems = [item('done', '早', '很早以前做完的。', 30)]
  await open(api)
  await show('每日小结')
  fireEvent.click(screen.getByRole('button', { name: '到「网店」群里看这条：很早以前的一件' }))
  await settle()
  expect(screen.getByRole('region', { name: '网店' })).toBeTruthy()
  expect(api.chat.mock.calls).toEqual([['网店', '早']])
  expect((document.activeElement as HTMLElement).dataset.msg).toBe('早')
  await tick(CHAT_REFRESH_MS * 2)
  expect(api.chat.mock.calls).toEqual([['网店', '早'], ['网店', '早'], ['网店', '早']])
  // 重新点进这个群：不带，而且只传一个参数。
  api.chat.mockClear()
  fireEvent.click(groupButton('网店'))
  await settle()
  await tick(CHAT_REFRESH_MS)
  expect(api.chat.mock.calls).toEqual([['网店'], ['网店']])
  // 回到看板还是每日小结；从决定记录点过去也带，换到别的群不带。
  fireEvent.click(within(boardRow()).getByRole('button'))
  await show('决定记录')
  api.chat.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '到「网店」群里看这条：要上线吗？' }))
  await settle()
  expect(api.chat.mock.calls).toEqual([['网店', '早']])
  api.chat.mockClear()
  fireEvent.click(groupButton('知识库'))
  await settle()
  expect(api.chat.mock.calls).toEqual([['知识库']])
  // 点回答那块也一样跳。
  fireEvent.click(within(boardRow()).getByRole('button'))
  await show('决定记录')
  api.chat.mockClear()
  fireEvent.click(within(panel()).getAllByText(t('dispatch.decisions.answer'))[0]!)
  await settle()
  expect(api.chat.mock.calls[0]).toHaveLength(2)
  // 「现在」里点的也带。
  fireEvent.click(within(boardRow()).getByRole('button'))
  await show('现在')
  api.chat.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '到「网店」群里看这条：很早以前做完的。' }))
  await settle()
  expect(api.chat.mock.calls).toEqual([['网店', '早']])
})

it('要跳的那条在记录里已经找不到：说一声就不再等，之后它真来了也不乱跳', async () => {
  const messages = [msg('m1', 'me', 'say', '第一件', 50), msg('m2', 'claude', 'summary', '好了。', 40)]
  const api = bridge([group('网店')], { 网店: messages })
  api.decisionItems = [decision('没了', 20)]
  await open(api)
  await show('决定记录')
  fireEvent.click(screen.getByRole('button', { name: '到「网店」群里看这条：要上线吗？' }))
  await settle()
  expect(api.chat).toHaveBeenLastCalledWith('网店', '没了')
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.reveal.missing'))
  expect(document.querySelector('[data-reveal]')).toBeNull()
  // 那条后来才冒出来也不再跳过去抢焦点。
  messages.push(msg('没了', 'claude', 'ask', '要上线吗？', 0))
  await tick(CHAT_REFRESH_MS)
  expect(screen.getByRole('heading', { level: 4, name: '要上线吗？' })).toBeTruthy()
  expect((document.activeElement as HTMLElement).dataset.msg).toBeUndefined()
  expect(document.querySelector('[data-reveal]')).toBeNull()
})

it('决定记录按日期分组、新的在前：每条写项目、时间、问题和醒目的回答；授权标出来，那一步的原文原样显示不当 Markdown；长期要求没有问题', async () => {
  const detail = 'rm -rf build && echo "**done**" <b>x</b>\n\tnpm run build   # 两行'
  const api = bridge()
  api.decisionItems = [decision('a', 10, { question: '要**现在**上线吗？', choice: '上线' }),
    decision('p', 30, { kind: 'permit', question: 'Claude Code 想运行一条命令，**等你**允许。', choice: '允许这一次', permit: { tool: 'Bash', detail } }),
    decision('n', day / min + 5, { kind: 'note', question: undefined, choice: '文案一律用简体中文', project: '知识库', projectName: '知识库' })]
  await open(api)
  await show('决定记录')
  expect(within(panel()).getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual(['今天 12月20日 周日2', '昨天 12月19日 周六1'])
  const [choice, permit] = within(screen.getByRole('region', { name: '今天 12月20日 周日' })).getAllByRole('article')
  expect(choice!.textContent).toBe('CC网店14:50要现在上线吗？你的回答上线')
  expect(choice!.querySelector('strong')?.textContent).toBe('现在')
  expect(permit!.textContent).toBe(`CC网店权限14:30Claude Code 想运行一条命令，**等你**允许。要做的这一步Bash${detail}你的回答允许这一次`)
  const box = within(permit!).getByLabelText('要做的这一步（Bash）的原文')
  expect([box.tagName, box.textContent, box.children.length, box.tabIndex]).toEqual(['PRE', detail, 0, 0])
  const note = within(screen.getByRole('region', { name: '昨天 12月19日 周六' })).getByRole('article')
  expect(note.textContent).toBe('CC知识库长期要求14:55文案一律用简体中文')
})

it('决定记录能搜：空格分开的词都要命中、不分大小写，搜得到权限那一步的原文；能按项目筛；搜不到、空的、读取中各有一句话；搜索词和筛选换页回来还在', async () => {
  const api = bridge()
  const slow = gate<{ at: number; items: Decision[] } | null>()
  api.decisions.mockImplementationOnce(() => slow.wait)
  const page = await open(api)
  await show('决定记录')
  expect(panel().textContent).toContain(t('dispatch.board.loading'))
  await act(async () => { slow.open({ at: now, items: [] }) })
  expect(panel().textContent).toContain(t('dispatch.decisions.empty'))
  expect(screen.queryByRole('combobox', { name: '按项目筛选' })).toBeNull()
  api.decisionItems = [decision('a', 10), decision('b', 20, { project: '知识库', projectName: '知识库', question: '留哪一版？', choice: '新版 B' }),
    decision('p', 30, { kind: 'permit', question: '想运行一条命令', choice: '不允许', permit: { tool: 'Bash', detail: 'git push origin Release-2' } }), decision('c', 40, { question: '首页要上线吗？', choice: '等等' })]
  await tick(DECISIONS_REFRESH_MS)
  const shown = () => within(panel()).queryAllByRole('article').map(node => node.textContent)
  expect(shown()).toHaveLength(4)
  const box = screen.getByRole('searchbox', { name: '搜索决定' }) as HTMLInputElement
  fireEvent.change(box, { target: { value: '上线  等等' } })
  expect(shown()).toEqual(['CC网店14:20首页要上线吗？你的回答等等'])
  expect(within(panel()).getByRole('status').textContent).toBe('找到 1 条')
  fireEvent.change(box, { target: { value: 'release-2 BASH' } })
  expect(shown()).toHaveLength(1)
  expect(shown()[0]).toContain('git push origin Release-2')
  fireEvent.change(box, { target: { value: '知识库' } })
  expect(shown()).toEqual(['CC知识库14:40留哪一版？你的回答新版 B'])
  fireEvent.change(box, { target: { value: '没有这个词' } })
  expect(shown()).toEqual([])
  expect(panel().textContent).toContain(t('dispatch.decisions.none'))
  fireEvent.change(box, { target: { value: '上线' } })
  const pick = screen.getByRole('combobox', { name: '按项目筛选' }) as HTMLSelectElement
  expect([...pick.options].map(option => option.textContent)).toEqual(['全部项目', '网店', '知识库'])
  fireEvent.change(pick, { target: { value: '知识库' } })
  expect(shown()).toEqual([])
  fireEvent.change(box, { target: { value: '' } })
  expect(shown()).toEqual(['CC知识库14:40留哪一版？你的回答新版 B'])
  fireEvent.change(box, { target: { value: '新版' } })
  page.unmount()
  await open(api)
  expect(tabs()).toEqual(['现在', '每日小结', '决定记录✓', '成效'])
  expect((screen.getByRole('searchbox', { name: '搜索决定' }) as HTMLInputElement).value).toBe('新版')
  expect((screen.getByRole('combobox', { name: '按项目筛选' }) as HTMLSelectElement).value).toBe('知识库')
  expect(shown()).toEqual(['CC知识库14:40留哪一版？你的回答新版 B'])
})

it('决定很多时先显示一部分，往下再显示更多，搜索搜的是全部；长问题先收起，可以展开看全文', async () => {
  const api = bridge()
  const long = ['第一行', '第二行', '第三行', '第四行', '最后一行在这里'].join('\n\n')
  api.decisionItems = Array.from({ length: DECISIONS_PAGE * 2 + 20 }, (_, index) => decision(`d${index}`, index + 1, { question: index === 0 ? long : `第 ${index} 个问题`, choice: index === DECISIONS_PAGE * 2 + 10 ? '压轴的回答' : '好' }))
  await open(api)
  await show('决定记录')
  const count = () => within(panel()).queryAllByRole('article').length
  expect(count()).toBe(DECISIONS_PAGE)
  // 标题上的数是这一天的全部，不是已经显示的那几条。
  expect(within(panel()).getAllByRole('heading', { level: 3 })[0]!.textContent).toBe(`今天 12月20日 周日${DECISIONS_PAGE * 2 + 20}`)
  fireEvent.click(screen.getByRole('button', { name: `看更早的，还有 ${DECISIONS_PAGE + 20} 条` }))
  expect(count()).toBe(DECISIONS_PAGE * 2)
  // 往下滚到快见底也接着显示。
  fireEvent.scroll(panel().querySelector('[class*="board"]')!)
  expect(count()).toBe(DECISIONS_PAGE * 2 + 20)
  expect(screen.queryByRole('button', { name: /看更早的/u })).toBeNull()
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索决定' }), { target: { value: '压轴' } })
  expect(count()).toBe(1)
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索决定' }), { target: { value: '' } })
  expect(count()).toBe(DECISIONS_PAGE)
  const first = within(panel()).getAllByRole('article')[0]!
  const unfold = within(first).getByRole('button', { name: '展开全文' })
  expect(unfold.getAttribute('aria-expanded')).toBe('false')
  expect(first.querySelector('[data-fold]')).not.toBeNull()
  // 收起只是挡住，全文一直在，读屏和搜索都读得到。
  expect(first.textContent).toContain('最后一行在这里')
  fireEvent.click(unfold)
  expect(first.querySelector('[data-fold]')).toBeNull()
  expect(within(first).getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe('true')
  expect(within(within(panel()).getAllByRole('article')[1]!).queryByRole('button', { name: '展开全文' })).toBeNull()
})

it('决定记录取得慢一点；切到这个视图时取一次新的，刚答完的也看得到', async () => {
  const api = bridge()
  api.boardItems = [item('ask', 'a1', '要现在上线吗？', 5, { options: ['上线', '等等'] })]
  await open(api)
  await show('决定记录')
  expect(api.decisions).toHaveBeenCalledTimes(1)
  expect(panel().textContent).toContain(t('dispatch.decisions.empty'))
  await tick(DISPATCH_REFRESH_MS * 2)
  expect(api.decisions).toHaveBeenCalledTimes(1)
  await tick(DECISIONS_REFRESH_MS - DISPATCH_REFRESH_MS * 2)
  expect(api.decisions).toHaveBeenCalledTimes(2)
  await show('现在')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '回答「网店」：上线' })) })
  api.decisionItems = [decision('a1', 0, { question: '要现在上线吗？', choice: '上线' })]
  await show('决定记录')
  expect(api.decisions).toHaveBeenCalledTimes(3)
  expect(within(panel()).getAllByRole('article').map(node => node.textContent)).toEqual(['CC网店15:00要现在上线吗？你的回答上线'])
})

it('小结和决定记录里另开的事写「群名 · 事名」：点开去那件事的对话并带上那条的编号，成果也从那件事打开；决定记录的项目筛选只列群，搜事名搜得到', async () => {
  const ref = { key: '网店#1', title: '改结算页' }
  const api = bridge([group('网店'), group('网店#1', { name: '网店', thing: { parent: '网店', title: '改结算页', state: 'open', openedAt: now - 60 * min } }), group('知识库')],
    { '网店#1': [msg('早', 'claude', 'summary', '结算页改好了。', 30)] })
  api.days.set('2026-12-20', today({
    done: [done('早', '结算页改成一步', 30, { thing: ref, results: [{ name: '结算页.png', kind: 'file', message: 'm9', index: 2 }] }), done('s2', '修首页轮播', 90)],
    todo: [todo('ask', 'a1', '上线新结算页', 5, { text: '要现在上线吗？', thing: ref })],
  }))
  api.decisionItems = [decision('早', 20, { thing: ref }), decision('d2', 40, { project: '知识库', projectName: '知识库', question: '留哪一版？', choice: '新版' })]
  await open(api)
  // 左栏还是只有两个群。
  expect(nav().getAllByRole('listitem').slice(1).map(node => node.querySelector('strong')!.textContent)).toEqual(['网店', '知识库'])
  await show('每日小结')
  expect(regionTexts('今日成果')[0]).toContain('网店 · 改结算页')
  expect(regionTexts('今日成果')[1]).not.toContain(' · ')
  expect(regionTexts('明日待办')[0]).toContain('网店 · 改结算页')
  // 成果从那件事打开。
  fireEvent.click(within(screen.getByRole('region', { name: '今日成果' })).getByRole('button', { name: /结算页\.png/u }))
  expect(api.openResult).toHaveBeenCalledWith('网店#1', 'm9', 2)
  fireEvent.click(screen.getByRole('button', { name: '到「网店 · 改结算页」群里看这条：结算页改成一步' }))
  await settle()
  // 两段在同一页，编号只带给那件事。
  expect(api.chat.mock.calls).toEqual([['网店'], ['网店#1', '早']])
  expect(screen.getByRole('region', { name: '改结算页' }).contains(document.activeElement)).toBe(true)
  expect(groupButton('网店').getAttribute('aria-current')).toBe('true')
  expect((document.activeElement as HTMLElement).dataset.msg).toBe('早')
  // 待办里的也去那件事。
  fireEvent.click(within(boardRow()).getByRole('button'))
  await settle()
  api.chat.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '到「网店 · 改结算页」群里看这条：上线新结算页' }))
  await settle()
  expect(api.chat.mock.calls).toContainEqual(['网店#1', 'a1'])
  // 决定记录。
  fireEvent.click(within(boardRow()).getByRole('button'))
  await show('决定记录')
  const shown = () => within(panel()).queryAllByRole('article').map(node => node.textContent)
  expect(shown()[0]).toContain('网店 · 改结算页')
  expect([...(screen.getByRole('combobox', { name: t('dispatch.decisions.project') }) as HTMLSelectElement).options].map(option => option.textContent)).toEqual(['全部项目', '网店', '知识库'])
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索决定' }), { target: { value: '改结算页' } })
  expect(shown()).toHaveLength(1)
  api.chat.mockClear()
  fireEvent.click(screen.getByRole('button', { name: '到「网店 · 改结算页」群里看这条：要上线吗？' }))
  await settle()
  expect(api.chat.mock.calls).toEqual([['网店'], ['网店#1', '早']])
})

it('另开的事已经找不到了：小结和决定记录里那条还写着「群名 · 事名」，但点不了', async () => {
  const ref = { key: '网店#9', title: '早就清掉的' }
  const api = bridge()
  api.days.set('2026-12-20', today({ done: [done('x', '试过的配色', 30, { thing: ref })] }))
  api.decisionItems = [decision('y', 20, { thing: ref })]
  await open(api)
  await show('每日小结')
  expect((screen.getByRole('button', { name: '到「网店 · 早就清掉的」群里看这条：试过的配色' }) as HTMLButtonElement).disabled).toBe(true)
  await show('决定记录')
  expect((screen.getByRole('button', { name: '到「网店 · 早就清掉的」群里看这条：要上线吗？' }) as HTMLButtonElement).disabled).toBe(true)
})

it('在「现在」里答了一件事的问题，小结里只藏那件事的那一条：别的对话里编号相同的问题还在', async () => {
  const ref = { key: '网店#1', title: '改结算页' }
  const api = bridge([group('网店'), group('网店#1', { name: '网店', thing: { parent: '网店', title: '改结算页', state: 'open', openedAt: now - 60 * min } })])
  // 不同的事各有各的消息编号，会撞上。
  api.boardItems = [item('ask', 'm1', '结算页留哪一版？', 5, { id: 'ask:thing', options: ['新版'], thing: ref }), item('ask', 'm1', '要上线吗？', 9, { id: 'ask:main', options: ['上线'] })]
  api.days.set('2026-12-20', today({ todo: [todo('ask', 'm1', '改结算页', 5, { id: 'todo:thing', text: '结算页留哪一版？', thing: ref }), todo('ask', 'm1', '上线优惠券', 9, { id: 'todo:main', text: '要上线吗？' })] }))
  await open(api)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '回答「网店 · 改结算页」：新版' })) })
  expect(api.say).toHaveBeenLastCalledWith('网店#1', '新版', 'm1')
  await show('每日小结')
  expect(regionTexts('明日待办')).toEqual(['CC网店Claude Code14:51上线优惠券要上线吗？'])
})

const summary = (more: Partial<EffectAgentSummary> = {}): EffectAgentSummary => ({ jobs: 0, unfinished: 0, reworked: 0, checkFirstPass: { passed: 0, total: 0 }, reviewFirstPass: { passed: 0, total: 0 }, ...more })
const job = (id: string, title: string, tokens: number, more: Partial<EffectJob> = {}): EffectJob => ({ id: `codex-worker/${id}`, title, project: '网店', projectName: '网店', agent: 'codex', model: 'm', at: now - 60 * min, tokens, rework: 0, result: 'passed', ...more })
const effect = (days: 7 | 30, more: Partial<EffectSnapshot> = {}): EffectSnapshot => ({ days, at: now, outcomeSince: new Date(2026, 11, 18, 9).getTime(),
  agents: { codex: summary({ jobs: 8, unfinished: 1, reworked: 3, medianTokens: 3_200_000, medianDurationMs: 25 * min, checkFirstPass: { passed: 6, total: 8 }, reviewFirstPass: { passed: 2, total: 3 } }), antigravity: summary() },
  reviews: { total: 6, blocked: 2 }, top: [job('a', '结算页加优惠券', 12_400_000, { rework: 2, result: 'blocked' }), job('b', '补搜索测试', 3_100_000, { agent: 'antigravity', id: 'agy-worker/b' })], ...more })
/** 对照表每一行的字：行名、Codex、Antigravity。 */
const cells = () => within(within(panel()).getByRole('table')).getAllByRole('row').slice(1).map(row => [...row.children].map(cell => cell.textContent))
const period = (name: string) => screen.getByRole('radio', { name })

it('成效：两家并排写件数、一次通过、用量和用时；分母为 0 写还没有数据，不到 5 件不写百分比；一家 0 件照实写', async () => {
  const api = bridge()
  api.effect.mockImplementation(async days => effect(days))
  await open(api)
  expect(api.effect).not.toHaveBeenCalled()
  await show('成效')
  expect(api.effect.mock.calls).toEqual([[7]])
  expect(panel().getAttribute('aria-labelledby')).toBe(tab('成效').id)
  expect(within(panel()).getAllByRole('columnheader').map(node => node.textContent)).toEqual(['CXCodex', 'AGAntigravity'])
  const none = '还没有数据'
  expect(cells()).toEqual([['做了', '8 件', '0 件'], ['没做完', '1 件', '0 件'], ['返过工', '3 件', '0 件'], ['验收一次通过', '75%8 件里 6 件', none], ['审查一次通过', '3 件里 2 件', none], ['每件一般用量', '320 万', none], ['每件一般用时', '25 分钟', none]])
  expect(panel().textContent).toContain('一次通过从12月18日开始记。')
  expect(screen.getByRole('region', { name: '代码审查' }).textContent).toContain('审了 6 次，其中 2 次查出必须先改的问题。')
  expect(regionTexts('最费的活')).toEqual(['CX网店Codex审查有问题要改结算页加优惠券1,240 万返工 2 次', 'AG网店Antigravity审查通过补搜索测试310 万没返工'])
  // 横条按最费的那件比长短。
  expect([...panel().querySelectorAll<HTMLElement>('i > i')].map(bar => bar.style.width)).toEqual(['100%', '25%'])
  expect(panel().textContent).not.toMatch(/NaN|undefined|(?<!\d)0%/u)
  await tick(EFFECT_REFRESH_MS)
  expect(api.effect.mock.calls).toEqual([[7], [7]])
})

it('成效：起始日期支持 null、同年和跨年；审查没查出问题、没审过各有说法', async () => {
  const api = bridge()
  api.effect.mockResolvedValueOnce(effect(7, { outcomeSince: null, reviews: { total: 0, blocked: 0 }, top: [] }))
  await open(api)
  await show('成效')
  expect(panel().textContent).toContain('一次通过从下一件活开始记。')
  expect(panel().textContent).toContain('这段时间没有审查。')
  expect(screen.queryByRole('region', { name: '最费的活' })).toBeNull()
  api.effect.mockResolvedValueOnce(effect(7, { outcomeSince: new Date(2026, 11, 14, 9).getTime(), reviews: { total: 4, blocked: 0 } }))
  await tick(EFFECT_REFRESH_MS)
  expect(panel().textContent).toContain('一次通过从12月14日开始记。')
  expect(panel().textContent).toContain('审了 4 次，没有查出必须先改的问题。')
  api.effect.mockResolvedValueOnce(effect(7, { outcomeSince: new Date(2025, 11, 31, 9).getTime() }))
  await tick(EFFECT_REFRESH_MS)
  expect(panel().textContent).toContain('一次通过从2025年12月31日开始记。')
})

it('成效切天数：没读到的显示加载中不留旧天数内容，读过的立刻显示；晚回来的旧结果不盖掉正在看的；能用方向键换；换页回来还停在原处', async () => {
  const api = bridge()
  const titled = (days: 7 | 30, title: string) => effect(days, { top: [job(title, title, 2_000_000)] })
  const slow = gate<EffectSnapshot | null>(), month = gate<EffectSnapshot | null>()
  api.effect.mockResolvedValueOnce(titled(7, '一周的活')).mockImplementationOnce(() => month.wait).mockImplementationOnce(() => slow.wait)
  const page = await open(api)
  await show('成效')
  expect(cells()[0]).toEqual(['做了', '8 件', '0 件'])
  fireEvent.click(period('近 30 天'))
  await settle()
  expect(api.effect).toHaveBeenLastCalledWith(30)
  expect(period('近 30 天').getAttribute('aria-checked')).toBe('true')
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  expect(within(panel()).queryByRole('table')).toBeNull()
  expect(panel().textContent).not.toContain('一周的活')
  expect(panel().textContent).not.toContain('8 件')
  // 切回读过的 7 天立刻显示；先前那次 30 天的晚回来，不动 7 天的内容。
  period('近 30 天').focus()
  fireEvent.keyDown(period('近 30 天'), { key: 'ArrowLeft' })
  await settle()
  expect(document.activeElement).toBe(period('近 7 天'))
  expect(regionTexts('最费的活')[0]).toContain('一周的活')
  await act(async () => { month.open(titled(30, '晚回来的一月')) })
  expect(regionTexts('最费的活')[0]).toContain('一周的活')
  // 30 天已缓存：切过去立刻显示缓存内容，同时取新数据；先前那次 7 天的晚回来不动 30 天。
  const refresh30 = gate<EffectSnapshot | null>()
  api.effect.mockImplementationOnce(() => refresh30.wait)
  fireEvent.click(period('近 30 天'))
  await settle()
  expect(regionTexts('最费的活')[0]).toContain('晚回来的一月')
  await act(async () => { refresh30.open(titled(30, '一月的活')) })
  expect(regionTexts('最费的活')[0]).toContain('一月的活')
  await act(async () => { slow.open(titled(7, '晚回来的一周')) })
  expect(regionTexts('最费的活')[0]).toContain('一月的活')
  page.unmount()
  await open(api)
  expect(tabs()).toEqual(['现在', '每日小结', '决定记录', '成效✓'])
  expect(period('近 30 天').getAttribute('aria-checked')).toBe('true')
  expect(api.effect).toHaveBeenLastCalledWith(30)
})

it('成效里点一件活打开它的细节，再点一次收起；每种最后结果都有中文说法，没归到项目、没有标题的也写明', async () => {
  const api = bridge()
  const says: Record<EffectResult, string> = { passed: '审查通过', blocked: '审查有问题要改', unreviewed: '做完了，还没审', out_of_scope: '改到了范围外', check_failed: '验收没过', not_run: '没跑完', error: '检查时出错', no_card: '没设验收', done: '做完了', returned: '交回了，没过检查', unfinished: '没做完' }
  api.effect.mockResolvedValue(effect(7, { top: Object.keys(says).map((result, index) => job(result, index ? `活 ${result}` : '', 2_000_000, { result: result as EffectResult, ...(!index && { project: '', projectName: '' }) })) }))
  await open(api)
  await show('成效')
  const rows = regionTexts('最费的活')
  Object.values(says).forEach((say, index) => expect(rows[index]).toContain(`Codex${say}${index ? '活' : '没有标题的活'}`))
  expect(within(screen.getByRole('region', { name: '最费的活' })).getByText('交回了，没过检查').getAttribute('data-s')).toBe('done')
  expect(rows[0]).toContain('CX其他')
  const button = screen.getByRole('button', { name: '看这件活的细节：活 blocked' })
  fireEvent.click(button)
  await settle()
  expect(api.detail).toHaveBeenCalledWith('codex-worker/blocked')
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
  expect(button.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(button)
  await settle()
  expect(screen.queryByRole('complementary', { name: t('dispatch.drawer') })).toBeNull()
})

it('成效读取中、读取失败、后台给 null、没有活各有一句话；失败重试不冒出别的天数数字且焦点回到选中的天数按钮；空数据切天数不写错天数', async () => {
  const api = bridge()
  const empty = (days: 7 | 30) => effect(days, { outcomeSince: null, agents: { codex: summary(), antigravity: summary() }, reviews: { total: 0, blocked: 0 }, top: [] })
  const first = gate<EffectSnapshot | null>()
  api.effect.mockImplementationOnce(() => first.wait)
  await open(api)
  await show('成效')
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  await act(async () => { first.open(null) })
  expect(panel().textContent).toContain(t('dispatch.effect.failed'))
  api.effect.mockRejectedValueOnce(new Error('读不到'))
  fireEvent.click(screen.getByRole('button', { name: '再试一次' }))
  expect(document.activeElement).toBe(period('近 7 天'))
  await settle()
  expect(panel().textContent).toContain(t('dispatch.effect.failed'))
  api.effect.mockResolvedValueOnce(empty(7))
  fireEvent.click(screen.getByRole('button', { name: '再试一次' }))
  expect(document.activeElement).toBe(period('近 7 天'))
  await settle()
  expect(panel().textContent).toContain('近 7 天还没有写代码的活。')
  expect(within(panel()).queryByRole('table')).toBeNull()
  // 空数据切到未读到的 30 天：加载中不写错成 7 天，读到后写 30 天。
  const empty30 = gate<EffectSnapshot | null>()
  api.effect.mockImplementationOnce(() => empty30.wait)
  fireEvent.click(period('近 30 天'))
  await settle()
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  expect(panel().textContent).not.toContain('近 7 天还没有写代码的活。')
  expect(panel().textContent).not.toContain('近 30 天还没有写代码的活。')
  await act(async () => { empty30.open(empty(30)) })
  expect(panel().textContent).toContain('近 30 天还没有写代码的活。')
  // 切回 7 天并读到有数据，之后偶尔读不到留着上次的。
  api.effect.mockResolvedValueOnce(effect(7))
  fireEvent.click(period('近 7 天'))
  await settle()
  expect(cells()[0]).toEqual(['做了', '8 件', '0 件'])
  await tick(EFFECT_REFRESH_MS)
  expect(cells()[0]).toEqual(['做了', '8 件', '0 件'])
})

it('成效：7 天读到后切 30 天加载中、失败和点再试一次都不出现 7 天的数字，重试后焦点放到选中的天数按钮上', async () => {
  const api = bridge()
  api.effect.mockResolvedValueOnce(effect(7))
  await open(api)
  await show('成效')
  expect(cells()[0]).toEqual(['做了', '8 件', '0 件'])
  const first30 = gate<EffectSnapshot | null>()
  api.effect.mockImplementationOnce(() => first30.wait)
  fireEvent.click(period('近 30 天'))
  await settle()
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  expect(within(panel()).queryByRole('table')).toBeNull()
  expect(panel().textContent).not.toContain('8 件')
  expect(panel().textContent).not.toContain('结算页加优惠券')
  await act(async () => { first30.open(null) })
  expect(panel().textContent).toContain(t('dispatch.effect.failed'))
  expect(within(panel()).queryByRole('table')).toBeNull()
  const retry30 = gate<EffectSnapshot | null>()
  api.effect.mockImplementationOnce(() => retry30.wait)
  fireEvent.click(screen.getByRole('button', { name: '再试一次' }))
  expect(document.activeElement).toBe(period('近 30 天'))
  await settle()
  expect(within(panel()).getByText(t('dispatch.board.loading'), { selector: 'p' })).toBeTruthy()
  expect(within(panel()).queryByRole('table')).toBeNull()
  expect(panel().textContent).not.toContain('8 件')
  expect(panel().textContent).not.toContain('结算页加优惠券')
  await act(async () => { retry30.open(effect(30, { agents: { codex: summary({ jobs: 15 }), antigravity: summary({ jobs: 4 }) }, top: [] })) })
  expect(cells()[0]).toEqual(['做了', '15 件', '4 件'])
})

it('成效里接着派过几次的活，点开后标题和列表一样，写明共几次、合计用时，下面是最后一次', async () => {
  const api = bridge()
  api.effect.mockResolvedValue(effect(7, { top: [
    job('多次', '结算页加优惠券', 2_000_000, { runs: 3, rework: 2, durationMs: 50 * min }), job('缺时间', '改搜索', 2_000_000, { runs: 2, rework: 1 }), job('一次', '补测试', 1_000_000, { durationMs: 5 * min })] }))
  api.detail.mockImplementation(async id => ({ run: { id, session: 's', agent: 'codex', role: 'write', dir: '/p', title: '把第三条意见改掉', model: 'm', state: 'done', startedAt: now - 20 * min, lastAt: now - 10 * min, endedAt: now - 10 * min, files: 0, steps: [] }, task: '', report: '' }))
  await open(api)
  await show('成效')
  const drawer = () => screen.getByRole('complementary', { name: t('dispatch.drawer') })
  for (const [title, note] of [['结算页加优惠券', '这件活前后派了 3 次，合计用了 50 分钟。下面是最后一次。'], ['改搜索', '这件活前后派了 2 次。下面是最后一次。']] as const) {
    fireEvent.click(screen.getByRole('button', { name: `看这件活的细节：${title}` }))
    await settle()
    expect(within(drawer()).getByRole('heading', { level: 2 }).textContent).toBe(title)
    expect(drawer().textContent).toContain(note)
    expect(drawer().textContent).toContain('用了 10 分钟')
  }
  fireEvent.click(screen.getByRole('button', { name: '看这件活的细节：补测试' }))
  await settle()
  expect(within(drawer()).getByRole('heading', { level: 2 }).textContent).toBe('补测试')
  expect(drawer().textContent).not.toContain('前后派了')
})
