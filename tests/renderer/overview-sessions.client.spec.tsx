// @vitest-environment jsdom
/** 总览的对话栏列哪些会话：同时跟读几个、列不下时怎么说、往下翻着看时留哪些、同名的怎么分。 */
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { MAX_SHOWN } from '../../src/renderer/workbench/monitor/stuck.ts'
import { dispatchSources, type MonitorSettingsBridge } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { maxStreams } from '../../src/shared/log-slice.ts'

afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks() })
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(params?.[name]))
const minute = 60_000

function session(id: string, ago: number, extra: Partial<MonitorSession> = {}): MonitorSession {
  const now = Date.now()
  return { id, agent: 'claude', surface: 'cli', title: '任务' + id, cwd: '/demo/小店', startedAt: now - 5 * 60 * minute, lastRecordedAt: now - ago, status: 'done', prompt: '', files: [], steps: [], ...extra }
}
/** 每个会话在最后有动静的那一刻说一句话。 */
const snapshot = (...sessions: MonitorSession[]): MonitorSnapshot => ({ running: 0, ready: true, sessions,
  conversations: Object.fromEntries(sessions.map(item => [item.id, { sessionId: item.id, limited: false, messages: [{ id: 'm', role: 'assistant' as const, text: item.id + '说的话', at: item.lastRecordedAt! }] }])) })

function mount(first: MonitorSnapshot, settingsBridge?: MonitorSettingsBridge) {
  let monitor = first
  const shell = () => <WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, failed: false, sending: false })} useMonitor={select => select(monitor)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} {...(settingsBridge && { settingsBridge })} />
  const view = render(shell())
  const log = () => view.getByRole('log')
  return {
    view, log,
    show: (next: MonitorSnapshot) => { monitor = next; view.rerender(shell()) },
    pick: (name: string) => fireEvent.click(within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: new RegExp('^' + name, 'u') })),
    scrollTo: (top: number) => { log().scrollTop = top; fireEvent.scroll(log()) },
    sources: () => [...log().querySelectorAll('[data-title]')].map(item => { const next = item.parentElement!.querySelector('[data-started]'); return item.textContent + (next ? ' · ' + next.textContent : '') }),
  }
}

it('最近有动静的会话列不下时，底部写明还有几个没列出，列得下和只看一个时不写', () => {
  const many = Array.from({ length: MAX_SHOWN + 5 }, (_, n) => session('甲' + n, n * 1000))
  // 半小时以前的、子代理，不算没列出。
  const others = [session('早', 40 * minute), session('子', 0, { parentId: '甲0', surface: 'subagent' })]
  const { log, view, pick, show } = mount(snapshot(...many, ...others))
  expect(log().textContent).toContain('还有 5 个最近有动静的会话没列出')
  pick('Claude Code')
  expect(log().textContent).toContain('还有 5 个最近有动静的会话没列出')
  pick('Codex')
  expect(log().textContent).not.toContain('没列出')
  pick(zh['monitor.all'])
  fireEvent.click(view.getByRole('button', { name: new RegExp(`^${many.length + 1} 个会话`, 'u') }))
  fireEvent.click(within(view.getByRole('region', { name: zh['monitor.sessionList'] })).getAllByRole('button')[0]!)
  expect(log().textContent).not.toContain('没列出')
  fireEvent.click(view.getByRole('button', { name: zh['monitor.returnAll'] }))
  show(snapshot(...many.slice(0, MAX_SHOWN), ...others))
  expect(log().textContent).not.toContain('没列出')
})

it.each([['Claude Code', 'claude'], ['Codex', 'codex'], ['Antigravity', 'antigravity']] as const)('只看 %s 往下翻着看时，正在看的会话不会因为到点而消失，回到顶部或换一家再收', (name, agent) => {
  vi.useFakeTimers()
  const mine = (id: string, ago: number) => session(id, ago, { agent })
  const { log, pick, scrollTo, show } = mount(snapshot(mine('正在看', 10 * minute), mine('一', 9 * minute), mine('二', 8 * minute), mine('三', 7 * minute), mine('四', 6 * minute)))
  pick(name)
  expect(log().textContent).toContain('正在看说的话')
  scrollTo(300)
  act(() => { vi.advanceTimersByTime(40 * minute) })
  // 另外四个又有动静，这一个半小时没动静了。
  const later = snapshot(mine('正在看', 50 * minute), mine('一', 4000), mine('二', 3000), mine('三', 2000), mine('四', 1000), mine('五', 45 * minute), mine('六', 46 * minute), mine('七', 47 * minute))
  show(later)
  expect(log().textContent).toContain('正在看说的话')
  expect(log().textContent).toContain('四说的话')
  scrollTo(0)
  expect(log().textContent).not.toContain('正在看说的话')
  // 换一家时旧名单不带过去，换回来重新挑。
  show(snapshot(mine('正在看', 1000)))
  scrollTo(300)
  show(later)
  expect(log().textContent).toContain('正在看说的话')
  const streams: string[][] = []
  const listener = (event: Event) => streams.push((event as CustomEvent<string[]>).detail)
  window.addEventListener('dsh:monitor-streams', listener)
  pick(agent === 'codex' ? 'Claude Code' : 'Codex')
  expect(streams.at(-1)).not.toContain('正在看')
  pick(name)
  window.removeEventListener('dsh:monitor-streams', listener)
  expect(log().textContent).not.toContain('正在看说的话')
})

it('手动加的 Codex 目录失效时，对话栏上方说明里面的会话看不到，点了去设置；只看别家、关掉 Codex 和目录正常时不写', async () => {
  const lost = zh['monitor.codexHomeLost']
  const open = async (invalid: readonly string[], disabled: readonly 'codex'[] = []) => {
    const settings = { version: '6.0.0', disabled, extraCodexHomes: ['/外接盘/codex'], ...(invalid.length && { invalidCodexHomes: invalid }) }
    const got = mount(snapshot(session('甲', 1000)), { get: async () => settings, set: async () => settings })
    await act(async () => {})
    return got
  }
  for (const [invalid, disabled] of [[[], []], [['/外接盘/codex'], ['codex']]] as const) {
    const { view } = await open(invalid, disabled)
    expect(view.queryByText(lost)).toBeNull()
    view.unmount()
  }
  const { view, log, pick } = await open(['/外接盘/codex'])
  const note = view.getByText(lost)
  expect(note.compareDocumentPosition(log()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  pick('Claude Code')
  expect(view.queryByText(lost)).toBeNull()
  pick('Codex')
  fireEvent.click(within(view.getByText(lost).parentElement!).getByRole('button', { name: '去设置' }))
  expect(view.container.querySelector("[data-source='codex']")!.textContent).toContain('有目录需要重新选择')
})

it('同一项目里有同名会话时，出处后面写明各自什么时候开始，不重名的不写', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 23, 12))
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5, 7).getTime()
  const twin = (id: string, ago: number, startedAt: number, extra = {}) => session(id, ago, { title: '改首页', startedAt, ...extra })
  const { sources, view } = mount(snapshot(twin('甲', 1000, at(23, 9)), twin('乙', 2000, at(22, 9)), twin('丙', 3000, at(23, 8), { cwd: '/demo/别的项目' }),
    twin('丁', 4000, at(23, 7), { agent: 'codex' }), session('戊', 5000)))
  expect(sources()).toEqual(['改首页 · 09:05:07 开始', '改首页 · 昨天 09:05 开始', '改首页', '改首页', '任务戊'])
  view.unmount()
  // 在这个项目的另一份工作副本里做的也算同名：两条出处写的是同一个项目。
  const copy = mount(snapshot(twin('甲', 1000, at(23, 9), { cwd: '/demo/小店' }), twin('乙', 2000, at(23, 8), { cwd: '/demo/小店/.claude/worktrees/改版' })))
  expect(copy.sources()).toEqual(['改首页 · 09:05:07 开始', '改首页 · 08:05:07 开始'])
  copy.view.unmount()
  // 正在运行的那几行也分得清。
  const running = mount({ ...snapshot(twin('甲', 1000, at(23, 9), { status: 'running' }), twin('乙', 2000, at(23, 8), { status: 'running' })), running: 2 })
  const lines = [...running.log().querySelectorAll('[data-stream-running]')].map(item => item.closest('[data-agent]')!.textContent)
  expect(lines).toHaveLength(2)
  expect(lines[0]).toContain('改首页09:05:07 开始')
  expect(lines[1]).toContain('改首页08:05:07 开始')
})

it('调度中心和事件列表里的同名会话也写明各自什么时候开始，不重名的不写', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 23, 12))
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5, 7).getTime()
  const step = (id: string, ago: number, extra = {}) => ({ id, at: Date.now() - ago, action: 'command' as const, label: '跑测试' + id, status: 'done' as const, ...extra })
  const long = '把首页的按钮放大再把字体换掉顺便改一下颜色'
  const twin = (id: string, ago: number, startedAt: number, extra: Partial<MonitorSession> = {}) => session(id, ago, { title: long, startedAt, status: 'running', steps: [step(id + '1', ago), step(id + '2', ago + 500)], ...extra })
  const failed = (id: string, ago: number, startedAt: number) => twin(id, ago, startedAt, { status: 'error', attention: { id: 'e' + id, kind: 'error', at: Date.now() - ago, label: '会话错误', stepId: id + '1' } })
  const { view } = mount({ ...snapshot(twin('甲', 1000, at(23, 9)), twin('乙', 3000, at(22, 9)), twin('丙', 5000, at(23, 8), { cwd: '/demo/别的项目' }), twin('丁', 7000, at(23, 7), { agent: 'codex' }),
    failed('戊', 9000, at(23, 6)), session('己', 11_000, { steps: [step('己1', 11_000)] })), running: 4 })
  const names = (part: string, name: string) => [...view.container.querySelectorAll(`[data-monitor-region="${part}"] ${name}`)].map(item => item.textContent)
  const line = [long + '09:05:07 开始', long + '昨天 09:05 开始', long]
  // 三家的先后：Codex 在前；同一家里刚有动静的在前。
  expect(names('activity', '[data-running-session] > span:first-child').sort()).toEqual([line[0], line[1], line[2], line[2]].sort())
  // 事件列表里同一个会话连着几条，名字和时间只写一次，另一条悬停可见。
  const lead = '[data-lead] [data-workbench-trace] > span:first-child'
  expect(names('events', lead).map(text => text!.replace(/(?:小店|别的项目)?(?:Claude Code|Codex)$/u, ''))).toEqual([line[0], line[1], line[2], line[2], long + '06:05:07 开始', '任务己'])
  expect([...view.container.querySelectorAll('[data-monitor-region="events"] [data-workbench-trace][title]')].map(item => item.getAttribute('title')))
    .toEqual([long + ' · 09:05:07 开始', long + ' · 昨天 09:05 开始', long, long, long + ' · 06:05:07 开始'])
  // 汇总里最先该看的那条，名字太长时截名字，不截时间。
  expect(view.container.querySelector('[data-dispatch-wave] [data-kind="error"]')!.textContent).toMatch(/把首页的按钮放大再把字体换掉顺便改… · 06:05:07 开始 · /u)
})

it('没人在干活时调度中心列最近的会话，写明几点做完、停下还是出错，点一下打开它的对话；有人在干活时让给正在运行的清单', () => {
  const at = new Date(); at.setHours(9, 5, 0, 0)
  const early = { startedAt: at.getTime() - minute, lastRecordedAt: at.getTime() }
  const list = [session('甲', 0, { ...early, completion: { at: at.getTime() } }), session('乙', 0, { ...early, agent: 'codex' }), session('子', 0, { parentId: '甲', surface: 'subagent', completion: { at: at.getTime() } })]
  const { view, show } = mount(snapshot(...list))
  const rows = () => [...view.container.querySelectorAll('[data-resting-session]')]
  expect(rows().map(row => row.textContent)).toEqual(['任务甲小店Claude Code' + '09:05 做完', '任务乙小店Codex' + '09:05 停下'])
  fireEvent.click(rows()[1]!)
  expect(view.getByText('只看：任务乙')).toBeTruthy()
  show(snapshot(...list, session('丙', 0, { status: 'running', openTurnStart: 0, activityAt: Date.now(), steps: [{ id: 's', at: Date.now(), action: 'read', label: '/a.md', status: 'running' }] })))
  expect(rows()).toEqual([])
})

it('搜不到东西时事件栏说的是没有符合搜索的，步数图照样写原来的数，不让人以为记录丢了', () => {
  const { view } = mount(snapshot(session('甲', 0, { steps: [{ id: 's', at: Date.now() - 1000, action: 'read', label: '/a.md', status: 'done' }] })))
  const chart = () => view.container.querySelector('section[aria-label^="近 30 分钟的活动"]')!.getAttribute('aria-label')
  const before = chart()
  expect(before).toContain('Claude Code 1 步')
  fireEvent.change(view.getByRole('searchbox'), { target: { value: '没有这句' } })
  expect(view.container.querySelector('[data-monitor-region="events"]')!.textContent).toContain(zh['monitor.noEventMatches'])
  expect(chart()).toBe(before)
})

it('名字截短了带省略号；对话的标题行和会话详情地方够，写全第一句话', () => {
  const said = '把首页和借书页在手机和电脑上的样子都对一遍，顺便看看楼栋选择为什么会跳两次'
  const long = session('甲', 0, { title: '', prompt: said + '。后面还有别的' })
  const { view, sources } = mount(snapshot(long))
  expect(sources()).toEqual([said])
  expect(view.container.querySelector('[data-resting-session] b')!.textContent).toBe(said.slice(0, 23) + '…')
})

it('会话详情先列输入、再列文件，下面直接列这个会话最近的对话', () => {
  const { view } = mount(snapshot(session('甲', 0, { prompt: '看一下首页' })))
  fireEvent.click(view.container.querySelector('[data-resting-session]')!)
  fireEvent.click(view.getByRole('button', { name: zh['monitor.sessionDetail'] }))
  const page = view.container.querySelector('[data-monitor-region="detail"]')!
  expect([...page.querySelectorAll('h3')].slice(1).map(item => item.textContent)).toEqual(['输入', '文件', '对话', '事件'])
  expect(page.querySelector('[data-monitor-region="detail-talk"]')!.textContent).toContain('甲说的话')
})

// 防什么：没改过文件时「文件」照样占一整栏，大窗口里左边从上到下空着。
it('会话详情里，改过文件才给文件单独一栏；没改过就只占一行', () => {
  const page = (files: MonitorSession['files']) => {
    const { view } = mount(snapshot(session('甲', 0, { prompt: '看一下首页', files })))
    fireEvent.click(view.container.querySelector('[data-resting-session]')!)
    fireEvent.click(view.getByRole('button', { name: zh['monitor.sessionDetail'] }))
    const grid = view.container.querySelector('[data-monitor-region="detail"] [data-has-talk]')!, text = grid.querySelector('[data-monitor-region="output"]')!.textContent
    cleanup()
    return { own: grid.hasAttribute('data-has-files'), text }
  }
  expect(page([])).toEqual({ own: false, text: zh['monitor.outputPane'] + zh['monitor.outputEmpty'] })
  expect(page([{ path: '/demo/小店/首页.tsx', name: '首页.tsx', content: '欢迎', at: Date.now() }]).own).toBe(true)
})

it('一句对话都没有时，中间写明，并给出最近那个会话，点了就打开它', () => {
  const quiet: MonitorSnapshot = { running: 0, ready: true, sessions: [session('旧', 3 * 60 * minute), session('新', 2 * 60 * minute)], conversations: {} }
  const { view, log } = mount({ ...quiet, conversations: Object.fromEntries(quiet.sessions.map(item => [item.id, { sessionId: item.id, limited: false, messages: [] }])) })
  const empty = log().querySelector('[data-chat-empty]')!
  expect(empty.textContent).toBe(zh['monitor.chatEmpty'] + '查看最近会话：任务新')
  fireEvent.click(within(empty as HTMLElement).getByRole('button'))
  expect(view.getByRole('button', { name: zh['monitor.sessionDetail'] })).toBeTruthy()
})

it('界面文字里要填的位置只写一层花括号，写两层会把括号露给用户看', () => {
  expect(Object.entries(zh).filter(([, text]) => /\{\{|\}\}/u.test(text)).map(([key]) => key)).toEqual([])
})

it('两份接入指南写的同时跟读上限和要改的位置，和代码一致', () => {
  // 三家各自最新的一个，加上正在看的那个。
  expect(maxStreams - MAX_SHOWN).toBe(dispatchSources.length + 1)
  for (const [path, row] of [['docs/接入新助手.md', '| 第四家放得下 |'], ['docs/adding-an-agent.md', '| Make room for a fourth agent |']] as const) {
    const text = readFileSync(path, 'utf8').split('\n').find(line => line.startsWith(row))!
    expect(text).toContain('src/shared/log-slice.ts')
    expect(text).toMatch(new RegExp('`maxStreams`[^`]*\\b' + maxStreams + '\\b', 'u'))
    expect(text).toMatch(/monitor\/stuck\.ts[^|]*`MAX_SHOWN`/u)
    expect(text).toContain(`maxStreams - ${maxStreams - MAX_SHOWN}`)
    expect(text).not.toContain('streamIds')
  }
})
