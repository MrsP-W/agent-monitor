// @vitest-environment jsdom
/** 总览里的跳转：从搜索、通知和筛选去到一个会话，落在哪一页、停在哪一条。 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { MonitorMessage, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => params && name in params ? String(params[name]) : match)
const activity = { steps: [], trace: [], files: [], file: null, failed: false, sending: false }
const minute = 60_000

afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function session(id: string, extra: Partial<MonitorSession> = {}): MonitorSession {
  return { id, agent: 'codex', surface: 'desktop', title: '任务' + id, cwd: '/demo/项目' + id, startedAt: Date.now() - 30 * minute, lastRecordedAt: Date.now() - minute,
    status: 'done', prompt: '', steps: [], files: [], ...extra }
}
const said = (sessionId: string, ...messages: MonitorMessage[]) => ({ [sessionId]: { sessionId, limited: false, messages } })

function mount(first: MonitorSnapshot, extra: Partial<WorkbenchShellProps> = {}) {
  let monitor = first
  const shell = () => <WorkbenchShell t={t} useActivity={select => select(activity)} useMonitor={select => select(monitor)} sessionOf={() => undefined}
    SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} projectUsage={async () => null} {...extra} />
  const view = render(shell())
  const click = (name: string | RegExp) => fireEvent.click(view.getAllByRole('button', { name })[0]!)
  return {
    view, click,
    show: (next: MonitorSnapshot) => { monitor = next; view.rerender(shell()) },
    search: (text: string) => fireEvent.change(view.getByRole('searchbox'), { target: { value: text } }),
    results: () => within(view.getByRole('region', { name: zh['monitor.searchResults'] })).queryAllByRole('button'),
    detail: () => view.container.querySelector('[data-monitor-region="detail"]'),
    focused: () => view.container.querySelector('[data-focus-message="true"]')?.textContent,
    note: () => view.container.querySelector('[data-monitor-region="conversation"]')?.textContent ?? '',
    title: () => view.container.querySelector('h2')!.textContent,
    pickFilter: (name: string) => fireEvent.click(within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: new RegExp('^' + name, 'u') })),
  }
}

it.each([
  ['详情页', undefined], ['项目用量', zh['usage.title']], ['设置', zh['rail.settings']],
] as const)('看过会话甲的详情后，从%s搜到会话乙的回复、步骤和工具记录，点开都直接到那一条', async (_page, page) => {
  const at = Date.now() - 2 * minute
  const step = { id: 'step', at, action: 'command' as const, label: 'npm run 乙的命令', status: 'done' as const }
  const monitor: MonitorSnapshot = { running: 0, ready: true,
    sessions: [session('甲', { files: [{ path: '甲的文件.ts', name: '甲的文件.ts', content: '', fresh: false, action: 'edit', at }] }), session('乙', { steps: [step] })],
    conversations: { ...said('甲', { id: '甲说', role: 'assistant', text: '甲说的话', at }),
      ...said('乙', { id: '乙问', role: 'user', text: '乙的提问', at: at - 1000 }, { id: '乙说', role: 'assistant', text: '乙的回复', at: at + 1000 },
        { id: '乙做', role: 'tool', kind: 'call', callId: 'c', toolName: 'exec_command', text: '{"cmd":"乙的工具"}', at: at + 2000 }) } }
  for (const [query, kind, landed] of [['乙的回复', '回复', '乙的回复'], ['乙的命令', '动作', '乙的回复'], ['乙的工具', '工具记录', '乙的工具']] as const) {
    const { search, results, detail, focused, click, view } = mount(monitor)
    search('甲的文件')
    fireEvent.click(results().find(row => row.textContent!.includes('文件 ·'))!)
    expect(detail()?.textContent).toContain('任务甲')
    if (page) { click(page); await act(async () => {}) }
    search(query)
    fireEvent.click(results().find(row => row.textContent!.includes(kind + ' ·'))!)
    expect(detail()).toBeNull()
    expect(focused()).toContain(landed)
    view.unmount()
  }
})

it('搜项目名命中很多命令时，会话和回复仍在结果里，总览保留所有命中的会话', () => {
  const at = Date.now() - 2 * minute
  const steps = Array.from({ length: 40 }, (_, n) => ({ id: 'step-' + n, at: at + n, action: 'command' as const, label: `node /demo/小店/${n}.js`, status: 'done' as const }))
  const other = { id: 'other', at, action: 'command' as const, label: '乙自己的命令', status: 'done' as const }
  const { search, results, view } = mount({ running: 0, ready: true, sessions: [session('甲', { cwd: '/demo/小店', steps }), session('乙', { cwd: '/demo/小店', steps: [other] }), session('丙')],
    conversations: said('乙', { id: 'reply', role: 'assistant', text: '小店已经改好', at }) })
  search('小店')
  const kinds = (kind: string) => results().filter(row => row.textContent!.includes(kind + ' ·')).length
  expect(results()).toHaveLength(30)
  expect([kinds('会话'), kinds('回复')]).toEqual([2, 1])
  const events = view.container.querySelector('[data-monitor-region="events"]')!
  expect(events.textContent).toContain('任务乙')
  expect(events.textContent).not.toContain('任务丙')
})

it('会话跨了几天时，详情页的步骤、输入和文件，总览的事件都写明是哪一天，没记时间的照实说', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 23, 12))
  const day = (date: number, year = 2026) => new Date(year, 11, date, 9, 5, 7).getTime()
  const days = [['今天', day(23)], ['昨天', day(22)], ['前几天', day(20)], ['去年', day(20, 2025)]] as const
  const read = (name: string, at: number, extra = {}) => ({ id: name, at, action: 'read' as const, label: `/demo/${name}.md`, status: 'done' as const, ...extra })
  const { search, results, detail, view, click } = mount({ running: 0, ready: true, sessions: [session('甲', { startedAt: day(20), prompt: '整理几天的资料',
    steps: [...days.map(([name, at]) => read(name, at)), read('没记时间', day(23), { atRecorded: false })],
    reads: days.map(([name, at]) => ({ path: `/demo/${name}.md`, name: name + '.md', content: '内容', at })),
    files: [...days, ['没时间的文件', 0] as const].map(([name, at]) => ({ path: `/demo/${name}.ts`, name: name + '.ts', content: '', fresh: false, action: 'edit' as const, at })) })] })
  const written = ['09:05:07', '昨天 09:05', '12/20 09:05', '2025/12/20 09:05']
  const events = view.container.querySelector('[data-monitor-region="events"]')!
  const eventTime = (name: string) => [...events.querySelectorAll('li')].find(row => row.textContent!.includes(name + '.md'))!.querySelector('time')!.textContent
  // 事件列表和对话一样，不写年份。
  expect(days.map(([name]) => eventTime(name))).toEqual([...written.slice(0, 3), '12/20 09:05'])
  expect(events.querySelector('ol')!.hasAttribute('data-dated')).toBe(true)
  expect(eventTime('没记时间')).toBe('时间未记录')
  search('今天.ts')
  fireEvent.click(results().find(row => row.textContent!.includes('文件 ·'))!)
  const stepTime = (name: string) => [...detail()!.querySelectorAll('ol li')].find(row => row.textContent!.includes(name + '.md'))!.querySelector('time')!.textContent
  expect(days.map(([name]) => stepTime(name))).toEqual(written)
  expect(stepTime('没记时间')).toBe('时间未记录')
  const rowTime = (name: string) => [...detail()!.querySelectorAll('tbody tr')].find(row => row.children[1]!.textContent === name)!.children[0]!.textContent
  // 表格窄，今天的只写几点几分。
  const short = ['09:05', ...written.slice(1)]
  expect(days.map(([name]) => rowTime(name + '.ts'))).toEqual(short)
  expect(rowTime('没时间的文件.ts')).toBe('时间未记录')
  fireEvent.click(view.getByRole('tab', { name: zh['monitor.input'] }))
  expect(days.map(([name]) => rowTime(name + '.md'))).toEqual(short)
  expect(rowTime(zh['monitor.promptName'])).toBe('12/20 09:05')
  click(/返回总览/u)
})

const open = (sessionId: string, issueId?: string) => act(async () => { window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: { sessionId, ...(issueId && { issueId }) } })) })
/** 会话甲的提问还在核对：清单里有它，但那张卡读不到。 */
function checking(): { waiting: MonitorSnapshot; ready: MonitorSnapshot } {
  const at = Date.now() - 2 * minute
  const base: MonitorSnapshot = { running: 0, ready: true, sessions: [session('甲'), session('乙', { agent: 'claude' })],
    conversations: { ...said('甲', { id: '甲问', role: 'user', text: '甲的提问', at: at - 1000 }), ...said('乙', { id: '乙说', role: 'assistant', text: '乙的回复', at }) } }
  const attentions = [{ id: 'approval:问', kind: 'approval' as const, at }]
  return { waiting: { ...base, pendingQuestionSessionIds: ['甲'] }, ready: { ...base, sessions: [session('甲', { attentions, attention: attentions[0]! }), base.sessions[1]!] } }
}
const opening = zh['monitor.opening']

it('点通知时会话还在核对：先到总览写明正在打开，核对完定位，返回时回到原来那一页', async () => {
  const { waiting, ready } = checking()
  const { click, note, title, show, focused, view, search } = mount(waiting)
  click(zh['usage.title'])
  search('乙')
  await open('甲', 'approval:问')
  expect(title()).toBe(zh['monitor.overview'])
  expect(note()).toContain(opening)
  expect(focused()).toBeUndefined()
  show(ready)
  expect(note()).not.toContain(opening)
  expect(focused()).toContain('甲的提问')
  click(zh['monitor.returnToOrigin'])
  expect(title()).toBe(zh['usage.title'])
  expect((view.getByRole('searchbox') as HTMLInputElement).value).toBe('乙')
})

it('日志还没扫完时点通知，同样写明正在打开', async () => {
  const { ready } = checking()
  const { note, show, focused } = mount({ running: 0, ready: false, sessions: [] })
  await open('甲', 'approval:问')
  expect(note()).toContain(opening)
  show(ready)
  expect(focused()).toContain('甲的提问')
})

it.each([
  ['换到别的页', ({ click }) => click(zh['usage.title']), zh['usage.title']],
  ['点设置', ({ click }) => click(zh['rail.settings']), zh['rail.settings']],
  ['点总览', ({ click }) => click(zh['monitor.overview']), zh['monitor.overview']],
  ['搜索', ({ search }) => search('乙的'), zh['monitor.overview']],
  ['改筛选', ({ pickFilter }) => pickFilter('Claude Code'), zh['monitor.overview']],
  ['点「不等了」', ({ click }) => click(zh['monitor.openingStop']), zh['monitor.overview']],
] as [string, (page: ReturnType<typeof mount>) => void, string][])('等着打开时使用者%s，就不再跳过去', async (_, leave, landed) => {
  const { waiting, ready } = checking()
  const page = mount(waiting)
  await open('甲', 'approval:问')
  expect(page.note()).toContain(opening)
  await act(async () => leave(page))
  const now = () => [page.title(), (page.view.getByRole('searchbox') as HTMLInputElement).value]
  const before = now()
  expect(page.view.container.textContent).not.toContain(opening)
  page.show(ready)
  await act(async () => {})
  expect(page.title()).toBe(landed)
  expect(now()).toEqual(before)
  expect(page.focused()).toBeUndefined()
})

it('等着打开时点「不等了」，回到点通知前在看的那一页；点开别的会话就留在那个会话', async () => {
  const { waiting, ready } = checking()
  const page = mount(waiting)
  page.click(zh['usage.title'])
  await open('甲', 'approval:问')
  page.click(zh['monitor.openingStop'])
  expect(page.title()).toBe(zh['usage.title'])
  await open('甲', 'approval:问')
  page.click(/^2 个会话/u)
  fireEvent.click(within(page.view.getByRole('region', { name: zh['monitor.sessionList'] })).getByRole('button', { name: /任务乙/u }))
  page.show(ready)
  expect(page.note()).toContain(t('monitor.focusSession', { title: '任务乙' }))
  expect(page.note()).not.toContain(opening)
})

it('通知里的会话已经不在清单里时说一声，不静默；之后又出现也不突然跳过去', async () => {
  const { waiting, ready } = checking()
  const { note, show, click, title, focused } = mount({ ...waiting, pendingQuestionSessionIds: [], sessions: [waiting.sessions[1]!] })
  click(zh['usage.title'])
  await open('甲', 'approval:问')
  expect(title()).toBe(zh['monitor.overview'])
  expect(note()).toContain(zh['monitor.openingMissing'])
  show(ready)
  expect(focused()).toBeUndefined()
  click(zh['monitor.returnToOrigin'])
  expect(title()).toBe(zh['usage.title'])
  click(zh['monitor.overview'])
  expect(note()).not.toContain(zh['monitor.openingMissing'])
})

it.each(['甲', '乙', '丙'])('等着打开会话甲时又点了会话%s的通知，返回时仍回到最早在看的那一页', async second => {
  const { waiting, ready } = checking()
  const both = { ...waiting, pendingQuestionSessionIds: ['甲', '丙'], sessions: [...waiting.sessions, session('丙')] }
  const done = { ...ready, sessions: [...ready.sessions, session('丙', { attentions: [{ id: 'approval:问', kind: 'approval', at: Date.now() - minute }] })] }
  const { click, note, title, show, search, view } = mount(both)
  click(zh['usage.title'])
  search('乙')
  await open('甲', 'approval:问')
  expect(note()).toContain(opening)
  await open(second, second === '乙' ? undefined : 'approval:问')
  if (second !== '乙') expect(note()).toContain(opening)
  show(done)
  expect(note()).not.toContain(opening)
  click(zh['monitor.returnToOrigin'])
  expect(title()).toBe(zh['usage.title'])
  expect((view.getByRole('searchbox') as HTMLInputElement).value).toBe('乙')
})

it('第一条通知的会话没找到，再点第二条，返回时也回到最早在看的那一页；自己换过页的从新的那一页算', async () => {
  const { waiting, ready } = checking()
  const { click, note, title, show } = mount(waiting)
  click(zh['usage.title'])
  await open('没了')
  expect(note()).toContain(zh['monitor.openingMissing'])
  await open('甲', 'approval:问')
  expect(note()).toContain(opening)
  expect(note()).not.toContain(zh['monitor.openingMissing'])
  click(zh['monitor.openingStop'])
  expect(title()).toBe(zh['usage.title'])
  await open('甲', 'approval:问')
  click(zh['rail.settings'])
  await open('乙')
  show(ready)
  click(zh['monitor.returnToOrigin'])
  expect(title()).toBe(zh['rail.settings'])
})
