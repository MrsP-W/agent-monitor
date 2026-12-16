// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionUsage } from '../../src/shared/project-usage.ts'
import { projectNames, projectPath, projectRows } from '../../src/renderer/workbench/monitor/project-usage.ts'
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
  const usage = { at: now, partial: false, sessions: [used('主', 'claude', '/Users/me/甲', 10), used('子', 'claude', '/private/tmp/子代理', 5),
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
  const read = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ at: now, partial: true, sessions: [used('主', 'claude', '/Users/me/甲', 0, 1200), used('今天', 'codex', '/Users/me/乙', 30)] })
  const page = render(<ProjectUsagePage read={read} catalog={[session('主', 'claude')]} agents={agents} t={t} nameOf={item => '标题' + item.id} onOpen={opened} />)
  await act(async () => {})
  expect(page.getByRole('alert').textContent).toBe(t('usage.failed'))
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.queryByRole('alert')).toBeNull()
  expect(page.container.textContent).toContain(t('usage.partial'))
  expect(page.getAllByRole('listitem').map(item => item.querySelector('strong')?.lastChild?.textContent)).toEqual(['乙'])
  fireEvent.click(page.getByRole('button', { name: t('usage.week') }))
  fireEvent.click(page.getByRole('button', { name: /^甲/u }))
  fireEvent.click(page.getByRole('button', { name: /标题主/u }))
  expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: '主' }))
  fireEvent.click(page.getByRole('button', { name: /^乙/u }))
  expect(within(page.getByRole('list')).getByText(t('usage.others', { count: 1 }))).toBeTruthy()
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
  const read = vi.fn().mockResolvedValueOnce({ at: now, partial: false, sessions: [used('甲', 'claude', '/Users/me/甲', 5)] }).mockResolvedValue(null)
  const page = render(<ProjectUsagePage read={read} catalog={[]} agents={agents} t={t} nameOf={item => item.id} onOpen={() => {}} />)
  await act(async () => {})
  expect(page.getAllByRole('listitem')).toHaveLength(1)
  // 重算失败可能是目录授权失效，旧数字当场清掉。
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.queryByRole('listitem')).toBeNull()
  read.mockResolvedValueOnce({ at: now + 120_000, partial: false, sessions: [used('甲', 'claude', '/Users/me/甲', 5)] })
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.getAllByRole('listitem')).toHaveLength(1)
  vi.setSystemTime(now + 12 * 3_600_000)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(page.queryByRole('listitem')).toBeNull()
  expect(page.getByRole('alert').textContent).toBe(t('usage.failed'))
})
