// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import type { DayUsage, SessionUsage } from '../../src/shared/project-usage.ts'
import { dayTotals, projectNames, projectPath, projectRows, topSessions } from '../../src/renderer/workbench/monitor/project-usage.ts'
import { AWAY_MIN_MS, awayItems, useAwayPeriod } from '../../src/renderer/workbench/monitor/away.ts'
import { AwaySummary } from '../../src/renderer/workbench/AwaySummary.tsx'
import { ProjectUsagePage } from '../../src/renderer/workbench/ProjectUsagePage.tsx'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import { stuckPoints, sessionIssues, sessionRequests } from '../../src/renderer/workbench/monitor/stuck.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))

const now = new Date(2026, 11, 16, 15).getTime()
const agents = ['codex', 'claude', 'antigravity'] as const
const session = (id: string, agent: MonitorSession['agent'], extra: Partial<MonitorSession> = {}): MonitorSession =>
  ({ id, agent, surface: 'cli', title: id, cwd: '/Users/me/甲', startedAt: now - 1, status: 'idle', prompt: '', steps: [], files: [], ...extra })
const used = (id: string, agent: SessionUsage['agent'], cwd: string, today: number, week = today): SessionUsage => ({ id, agent, cwd, today, week })
/** 近 7 天，只填最后几天。 */
const week = (...last: Omit<DayUsage, 'at'>[]): DayUsage[] => Array.from({ length: 7 }, (_, index) => ({ at: new Date(2026, 11, 10 + index).getTime(), ...last[index - 7 + last.length] }))
const titlesOf = (sessions: readonly MonitorSession[]) => new Map(sessions.map(item => [item.id, { title: '标题…', long: '标题' + item.id, ...(item.title === '同名' && { started: '周二 09:00 开始' }) }]))
const foreground = (on: boolean) => act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) })
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); localStorage.clear() })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; vi.useRealTimers() })

it('工作树和隐藏目录算在所属项目里', () => {
  expect(projectPath('/Users/me/甲/.claude/worktrees/x')).toBe('/Users/me/甲')
  expect(projectPath('/Users/me/甲/.burn-wt/x/src')).toBe('/Users/me/甲')
  expect(projectPath('/Users/me/.工具/work/1')).toBe('/Users/me/.工具')
  expect(projectPath('/Users/me')).toBe('/Users/me')
})

it('按项目归拢，子代理并到主会话，清单外的合成一行，停用的助手不算，重名带上一级', () => {
  const agy = 'antigravity-cli:/h/brain/uuid/.system_generated/logs/transcript.jsonl'
  const catalog = [session('主', 'claude'), session('子', 'claude', { parentId: '主' }), session(agy, 'antigravity')]
  const usage = { at: now, partial: false, days: week(), sessions: [used('主', 'claude', '/Users/me/甲', 10), used('子', 'claude', '/private/tmp/子代理', 5),
    used('antigravity-cli:uuid', 'antigravity', '/Users/me/甲', 3), used('归档', 'codex', '/Users/me/甲', 2), used('别的', 'codex', '/Users/me/别处/甲', 1),
    used('临时', 'codex', '/private/tmp/x', 0, 9), used('无', 'codex', '', 4)] }
  const rows = projectRows(usage, catalog, agents, 'today')
  expect(rows.map(row => [row.kind, row.path, row.tokens])).toEqual([['project', '/Users/me/甲', 20], ['unknown', '', 4], ['project', '/Users/me/别处/甲', 1]])
  expect(rows[0]!.sessions.map(item => [item.key, item.tokens])).toEqual([['主', 15], [agy, 3]])
  expect(rows[0]).toMatchObject({ others: { count: 1, tokens: 2 }, agents: { claude: 15, antigravity: 3, codex: 2 } })
  expect([...projectNames(rows).values()]).toEqual(['me/甲', '别处/甲'])
  expect(projectRows(usage, catalog, ['codex'], 'week').map(row => row.tokens)).toEqual([9, 4, 2, 1])
})

it('项目用量页切换时间、展开会话并打开，读取失败时说明', async () => {
  const opened = vi.fn()
  const read = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ at: now, partial: true, days: week({ codex: 30 }), sessions: [used('主', 'claude', '/Users/me/甲', 0, 1200), used('今天', 'codex', '/Users/me/乙', 30)] })
  const page = render(<ProjectUsagePage read={read} catalog={[session('主', 'claude')]} agents={agents} t={t} titlesOf={titlesOf} onOpen={opened} />)
  await act(async () => {})
  expect(page.getByRole('alert').textContent).toBe(t('usage.failed'))
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.queryByRole('alert')).toBeNull()
  expect(page.container.textContent).toContain(t('usage.partial'))
  const projects = () => within(page.getByRole('region', { name: t('usage.projects') })), top = () => within(page.getByRole('region', { name: t('usage.topSessions') }))
  expect(projects().getAllByRole('listitem').map(item => item.querySelector('strong')?.lastChild?.textContent)).toEqual(['乙'])
  // 今天的用量都在清单外的会话里，没有会话可点，就不摆一个空的榜。
  expect(page.queryByRole('region', { name: t('usage.topSessions') })).toBeNull()
  fireEvent.click(page.getByRole('button', { name: t('usage.week') }))
  fireEvent.click(page.getByRole('button', { name: /^甲/u }))
  fireEvent.click(projects().getByRole('button', { name: /标题主/u }))
  expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: '主' }))
  expect(projects().getByRole('button', { name: /标题主/u }).textContent).toContain('100%')
  fireEvent.click(top().getByRole('button', { name: /标题主.*甲/u }))
  expect(opened).toHaveBeenCalledTimes(2)
  fireEvent.click(page.getByRole('button', { name: /^乙/u }))
  expect(projects().getByText(t('usage.others', { count: 1 }))).toBeTruthy()
})

it('用得最多的会话跨项目排，只取前几条；每天的合计不算关掉的助手', () => {
  const catalog = [session('甲一', 'claude'), session('甲二', 'codex'), session('乙一', 'codex')]
  const usage = { at: now, partial: false, days: week({ claude: 7, codex: 9 }, { antigravity: 4 }), sessions: [used('甲一', 'claude', '/Users/me/甲', 10), used('甲二', 'codex', '/Users/me/甲', 30), used('乙一', 'codex', '/Users/me/乙', 20)] }
  expect(topSessions(projectRows(usage, catalog, agents, 'today'), 2).map(item => [item.key, item.row.path])).toEqual([['甲二', '/Users/me/甲'], ['乙一', '/Users/me/乙']])
  expect(dayTotals(usage.days, ['codex', 'antigravity']).map(item => item.tokens)).toEqual([0, 0, 0, 0, 0, 9, 4])
})

it('同名的会话在两份清单里都写什么时候开始，不然分不出该点哪条', async () => {
  const read = vi.fn().mockResolvedValue({ at: now, partial: false, days: week({ claude: 20 }), sessions: [used('一', 'claude', '/Users/me/甲', 12), used('二', 'claude', '/Users/me/甲', 8)] })
  const page = render(<ProjectUsagePage read={read} catalog={[session('一', 'claude', { title: '同名' }), session('二', 'claude')]} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  // 点开哪个项目是跨用例记着的，没开才点。
  const project = page.getByRole('button', { name: /^甲/u })
  if (project.getAttribute('aria-expanded') === 'false') fireEvent.click(project)
  for (const list of ['usage.projects', 'usage.topSessions'] as const) {
    const rows = within(page.getByRole('region', { name: t(list) }))
    expect(rows.getByRole('button', { name: /标题一/u }).textContent).toContain('周二 09:00 开始')
    expect(rows.getByRole('button', { name: /标题二/u }).textContent).not.toContain('开始')
  }
})

it('每天一根柱子，写日期和合计，正下方写各家多少；一天都没有用量时不画', async () => {
  document.documentElement.lang = 'zh-CN'
  onTestFinished(() => document.documentElement.removeAttribute('lang'))
  const read = vi.fn().mockResolvedValue({ at: now, partial: false, days: week({ claude: 20_000 }, { codex: 30_000, claude: 10_000 }), sessions: [] })
  const page = render(<ProjectUsagePage read={read} catalog={[]} agents={['codex', 'claude']} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  const bars = page.getAllByRole('img')
  expect(bars).toHaveLength(7)
  expect(bars[6]!.getAttribute('aria-label')).toBe('12/16 今天 合计 4万（AI 读写内容的计量数，越大用得越多），Codex 3万，Claude Code 1万')
  expect(bars[6]!.textContent).toContain('4万12/16 今天')
  // 柱高按最高那天的几成给，数字占的地方由样式先扣掉。
  expect([4, 5, 6].map(index => bars[index]!.querySelector<HTMLElement>('[style]')!.style.getPropertyValue('--day-part'))).toEqual(['0', '0.5', '1'])
  // 这天没用的那家写 0，几天左右看才对得齐；整天都没有就只写一句。
  expect(bars[6]!.textContent).toMatch(/Codex3万Claude Code1万$/u)
  expect(bars[5]!.textContent).toMatch(/Codex0Claude Code2万$/u)
  expect(bars[4]!.textContent).toMatch(new RegExp(`周一${t('usage.noRecord')}$`, 'u'))
  page.unmount()
  read.mockResolvedValue({ at: now, partial: false, days: week(), sessions: [] })
  const empty = render(<ProjectUsagePage read={read} catalog={[]} agents={['codex']} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  expect(empty.queryByRole('region', { name: t('usage.days') })).toBeNull()
})

it('离开满 10 分钟才汇总，没看过内容的不累计，看过没点知道了的接着算，点过就清掉', () => {
  let state!: ReturnType<typeof useAwayPeriod>
  const Probe = () => { state = useAwayPeriod(); return null }
  const view = render(<Probe />)
  const leave = (ms: number) => { foreground(false); vi.setSystemTime(Date.now() + ms); foreground(true) }
  expect(state.period).toBeUndefined()
  leave(AWAY_MIN_MS - 1)
  expect(state.period).toBeUndefined()
  const left = Date.now()
  leave(AWAY_MIN_MS)
  expect(state.period).toEqual([{ from: left, to: left + AWAY_MIN_MS }])
  // 没有内容，界面没显示过，下次离开重新算。
  const again = Date.now()
  leave(AWAY_MIN_MS)
  expect(state.period?.[0]?.from).toBe(again)
  state.shown.current = true
  vi.setSystemTime(Date.now() + 60_000)
  leave(AWAY_MIN_MS)
  // 中间看着监控台的一分钟不算离开。
  expect(state.period).toEqual([{ from: again, to: again + AWAY_MIN_MS }, { from: again + AWAY_MIN_MS + 60_000, to: again + 2 * AWAY_MIN_MS + 60_000 }])
  // 退出应用再打开也算离开，没点掉的汇总还在。
  state.shown.current = true
  view.unmount()
  vi.setSystemTime(Date.now() + 30 * 3_600_000)
  render(<Probe />)
  expect(state.period).toEqual([{ from: Date.now() - 86_400_000, to: Date.now() }])
  act(() => state.dismiss())
  expect(state.period).toBeUndefined()
  leave(1000)
  expect(state.period).toBeUndefined()
})

it('汇总只列离开期间的待答、出错和做完，一个会话一条', () => {
  const ask = { id: '问', role: 'assistant' as const, text: '要发布吗？', at: now - 100 }
  const error = { kind: 'error' as const, at: now - 90, id: 'e', label: '额度不足' }
  const sessions = [session('等', 'claude', { decisionMessage: ask, completion: { at: now - 100 } }), session('错', 'codex', { cwd: '/b', attention: error, attentions: [error] }),
    session('完', 'claude', { cwd: '/c', completion: { at: now - 80 } }), session('早完', 'claude', { cwd: '/d', completion: { at: now - 900 } }),
    session('回来后完', 'claude', { cwd: '/e', completion: { at: now - 1 } }), session('子', 'claude', { cwd: '/f', parentId: '完', completion: { at: now - 80 } })]
  const requests = sessionRequests(sessions, {}, [])
  const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, now)
  const items = awayItems([{ from: now - 500, to: now - 85 }, { from: now - 82, to: now - 50 }], sessions, points, sessionIssues(sessions, points, [], now), requests.waitingMessages, [], now)
  expect(items.map(item => [item.state, item.session?.id])).toEqual([['waiting', '等'], ['error', '错'], ['done', '完']])
})

it('没点知道了的汇总，再次离开合并后仍留着', () => {
  const item = { key: '甲', state: 'done' as const, at: now, session: session('甲', 'claude') }
  let state!: ReturnType<typeof useAwayPeriod>
  const Probe = () => { state = useAwayPeriod(); return state.period ? <AwaySummary period={state.period} items={[item]} shown={state.shown} t={t} time={String} nameOf={() => '甲'} projectOf={() => ''} onOpen={() => {}} onDismiss={state.dismiss} /> : null }
  const page = render(<Probe />)
  const leave = (ms: number) => { foreground(false); vi.setSystemTime(Date.now() + ms); foreground(true) }
  leave(AWAY_MIN_MS); leave(AWAY_MIN_MS); leave(1000)
  expect(state.period).toHaveLength(2)
  fireEvent.click(page.getByRole('button', { name: t('away.dismiss') }))
  leave(1000)
  expect(page.queryByText(t('away.title'))).toBeNull()
})

it('过了零点不把昨天的数字当成今天的', async () => {
  const read = vi.fn().mockResolvedValueOnce({ at: now, partial: false, days: week({ claude: 5 }), sessions: [used('甲', 'claude', '/Users/me/甲', 5)] }).mockResolvedValue(null)
  const page = render(<ProjectUsagePage read={read} catalog={[]} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  expect(page.getAllByRole('listitem')).toHaveLength(1)
  // 重算失败可能是目录授权失效，旧数字当场清掉。
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.queryByRole('listitem')).toBeNull()
  read.mockResolvedValueOnce({ at: now + 120_000, partial: false, days: week({ claude: 5 }), sessions: [used('甲', 'claude', '/Users/me/甲', 5)] })
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.getAllByRole('listitem')).toHaveLength(1)
  vi.setSystemTime(now + 12 * 3_600_000)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.queryByRole('listitem')).toBeNull()
  expect(page.getByRole('alert').textContent).toBe(t('usage.failed'))
})

it('窗口在最前面过零点，当场重新统计，不空着等下一分钟；之后还是每分钟一次', async () => {
  const start = new Date(2026, 11, 16, 23, 59, 5).getTime()
  vi.setSystemTime(start)
  const read = vi.fn(async () => ({ at: Date.now(), partial: false, days: week({ claude: 5 }), sessions: [used('甲', 'claude', '/Users/me/甲', 5)] }))
  const page = render(<ProjectUsagePage read={read} catalog={[]} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(56_000) })
  expect(read).toHaveBeenCalledTimes(2)
  expect(page.getAllByRole('listitem')).toHaveLength(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
  expect(read).toHaveBeenCalledTimes(3)
})

it('换了一天又换了时区：昨天的数不留着，当场重新统计', async () => {
  const zone = process.env.TZ
  try {
    process.env.TZ = 'Asia/Taipei'
    vi.setSystemTime(Date.parse('2026-12-25T15:55:00Z'))
    const read = vi.fn(async () => ({ at: Date.now(), partial: false, days: week({ claude: 5 }), sessions: [used('甲', 'claude', '/Users/me/甲', 5)] }))
    const props = { read, catalog: [], agents, t, titlesOf, onOpen: () => {} }
    const page = render(<ProjectUsagePage {...props} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(read).toHaveBeenCalledTimes(1)
    expect(page.getAllByRole('listitem')).toHaveLength(1)
    process.env.TZ = 'Asia/Tokyo'
    vi.setSystemTime(Date.parse('2026-12-25T15:55:30Z'))
    page.rerender(<ProjectUsagePage {...props} />)
    expect(page.queryAllByRole('listitem')).toHaveLength(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(page.getAllByRole('listitem')).toHaveLength(1)
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone }
})

it('窗口看得见但不在最前面时，过了零点重新统计一次，之后照旧不再读', async () => {
  const page = document.documentElement.dataset
  const of = (name: string) => ({ at: Date.now(), partial: false, days: week({ claude: 5 }), sessions: [used(name, 'claude', '/Users/me/' + name, 5)] })
  const read = vi.fn(async () => of(read.mock.calls.length === 1 ? '甲' : '乙'))
  page.visible = 'true'
  try {
    const view = render(<ProjectUsagePage read={read} catalog={[]} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
    await act(async () => {})
    foreground(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(8 * 3_600_000) })
    expect(read).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).toContain('甲')
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 3_600_000) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(view.container.textContent).toContain('乙')
    expect(view.container.textContent).not.toContain('甲')
  } finally { delete page.visible }
})

it('左边项目多，右边的榜就多列几条，两边差不多高；窄窗口上下排时只列默认条数', async () => {
  let resized = () => {}
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resized = callback } observe() {} disconnect() {} })
  let sessionsLeft = 500
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(1000)
  // 左边的清单占 0～400；右边一行放两条，每行高 50。
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName !== 'LI') return new DOMRect(0, 0, 400, 1000)
    const index = [...this.parentElement!.children].indexOf(this)
    return new DOMRect(sessionsLeft + index % 2 * 300, Math.floor(index / 2) * 50, 300, 50)
  })
  onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const ids = Array.from({ length: 60 }, (_, index) => `会话${index}`)
  const read = vi.fn().mockResolvedValue({ at: now, partial: false, days: week({ claude: 1 }), sessions: ids.map((id, index) => used(id, 'claude', '/Users/me/甲', 100 - index)) })
  const page = render(<ProjectUsagePage read={read} catalog={ids.map(id => session(id, 'claude'))} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  const listed = () => within(page.getByRole('region', { name: t('usage.topSessions') })).getAllByRole('listitem').length
  expect(listed()).toBe(10)
  act(() => resized())
  expect(listed()).toBe(40)
  sessionsLeft = 0
  act(() => resized())
  expect(listed()).toBe(10)
})

it('左边高度不变时，右边变宽变窄也会重算；条数变了只改高度不改宽度时不来回跳', async () => {
  let resized = () => {}
  const observed: Element[] = []
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback }
    observe(target: Element) { observed.push(target) }
    disconnect() {}
  })
  let rightWidth = 600, columns = 2, rowHeight = 50
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'UL') {
      const isRight = this.closest('[aria-label]')?.getAttribute('aria-label') === t('usage.topSessions')
      return isRight ? new DOMRect(500, 0, rightWidth, 600) : new DOMRect(0, 0, 400, 600)
    }
    if (this.tagName !== 'LI') return new DOMRect(0, 0, 400, 600)
    const index = [...this.parentElement!.children].indexOf(this)
    const colWidth = rightWidth / columns
    return new DOMRect(500 + (index % columns) * colWidth, Math.floor(index / columns) * rowHeight, colWidth, rowHeight)
  })
  onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const ids = Array.from({ length: 60 }, (_, index) => `会话${index}`)
  const read = vi.fn().mockResolvedValue({ at: now, partial: false, days: week({ claude: 1 }), sessions: ids.map((id, index) => used(id, 'claude', '/Users/me/甲', 100 - index)) })
  const page = render(<ProjectUsagePage read={read} catalog={ids.map(id => session(id, 'claude'))} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  const listed = () => within(page.getByRole('region', { name: t('usage.topSessions') })).getAllByRole('listitem').length
  expect(observed).toHaveLength(2)
  act(() => resized())
  expect(listed()).toBe(24)
  // 左边固定在 600 不变，继续放宽让右边从两列变三列。
  rightWidth = 900
  columns = 3
  act(() => resized())
  expect(listed()).toBe(36)
  // 条数增加只改变右边高度（平均行高变动），宽度与列数未变，再次触发不重算，避免来回跳。
  rowHeight = 60
  act(() => resized())
  expect(listed()).toBe(36)
  // 缩窄回两列时重新按新宽度算。
  rightWidth = 600
  columns = 2
  act(() => resized())
  expect(listed()).toBe(20)
})

it('榜第一次出现时也挂上监听并重算条数', async () => {
  let resized = () => {}
  const observed: Element[] = []
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback }
    observe(target: Element) { observed.push(target) }
    disconnect() {}
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'UL') {
      const isRight = this.closest('[aria-label]')?.getAttribute('aria-label') === t('usage.topSessions')
      return isRight ? new DOMRect(500, 0, 600, 600) : new DOMRect(0, 0, 400, 600)
    }
    if (this.tagName !== 'LI') return new DOMRect(0, 0, 400, 600)
    const index = [...this.parentElement!.children].indexOf(this)
    return new DOMRect(500 + (index % 2) * 300, Math.floor(index / 2) * 50, 300, 50)
  })
  onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const ids = Array.from({ length: 40 }, (_, index) => `会话${index}`)
  // 初始会话目录为空，只有清单外会话，没有榜；目录就绪后榜第一次出现，应挂上监听并重算条数。
  const read = vi.fn().mockResolvedValue({
    at: now, partial: false, days: week({ claude: 1 }),
    sessions: ids.map((id, index) => used(id, 'claude', '/Users/me/甲', 80 - index)),
  })
  const page = render(<ProjectUsagePage read={read} catalog={[]} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  expect(page.queryByRole('region', { name: t('usage.topSessions') })).toBeNull()
  expect(observed).toHaveLength(0)
  page.rerender(<ProjectUsagePage read={read} catalog={ids.map(id => session(id, 'claude'))} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  const listed = () => within(page.getByRole('region', { name: t('usage.topSessions') })).getAllByRole('listitem').length
  expect(observed).toHaveLength(2)
  expect(listed()).toBe(10)
  act(() => resized())
  expect(listed()).toBe(24)
})

it('键盘焦点正停在榜里某一条上时，缩短清单不能把它删掉', async () => {
  let resized = () => {}
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resized = callback } observe() {} disconnect() {} })
  let sessionsLeft = 500, rightWidth = 600
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(1000)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'UL') {
      const isRight = this.closest('[aria-label]')?.getAttribute('aria-label') === t('usage.topSessions')
      return isRight ? new DOMRect(sessionsLeft, 0, rightWidth, 1000) : new DOMRect(0, 0, 400, 1000)
    }
    if (this.tagName !== 'LI') return new DOMRect(0, 0, 400, 1000)
    const index = [...this.parentElement!.children].indexOf(this)
    return new DOMRect(sessionsLeft + (index % 2) * 300, Math.floor(index / 2) * 50, 300, 50)
  })
  onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const ids = Array.from({ length: 60 }, (_, index) => `会话${index}`)
  const read = vi.fn().mockResolvedValue({ at: now, partial: false, days: week({ claude: 1 }), sessions: ids.map((id, index) => used(id, 'claude', '/Users/me/甲', 100 - index)) })
  const page = render(<ProjectUsagePage read={read} catalog={ids.map(id => session(id, 'claude'))} agents={agents} t={t} titlesOf={titlesOf} onOpen={() => {}} />)
  await act(async () => {})
  const region = () => page.getByRole('region', { name: t('usage.topSessions') })
  const buttons = () => within(region()).getAllByRole('button')
  act(() => resized())
  expect(buttons()).toHaveLength(40)
  const focused = buttons()[19]!
  focused.focus()
  expect(document.activeElement).toBe(focused)
  // 缩成上下排本应只留 10 条，但焦点在第 20 条，至少留到这一条且焦点不丢。
  sessionsLeft = 0
  rightWidth = 360
  act(() => resized())
  expect(buttons()).toHaveLength(20)
  expect(document.activeElement).toBe(focused)
  // 焦点移走后，再次改变宽度就能正常缩回默认条数。
  focused.blur()
  rightWidth = 320
  act(() => resized())
  expect(buttons()).toHaveLength(10)
})
