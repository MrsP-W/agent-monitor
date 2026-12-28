// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { askedText, progressRows } from '../../src/renderer/workbench/monitor/progress.ts'

const now = new Date(2026, 11, 28, 15, 0).getTime(), MIN = 60_000
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
const activity = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
beforeEach(() => { localStorage.clear(); vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

let count = 0
const row = (at: number, value: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), uuid: 'u' + ++count, sessionId: 's', cwd: '/项目', entrypoint: 'claude-desktop', ...value }) + '\n'
const user = (at: number, text: string) => row(at, { type: 'user', message: { role: 'user', content: text } })
const call = (at: number, tool: string, input: object, extra: object = {}) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', content: [{ type: 'tool_use', id: 'c' + count, name: 'mcp__ccd_turn__' + tool, input }] }, ...extra })
const items = (...states: string[]) => ({ items: states.map((status, index) => ({ content: '步骤' + (index + 1), status })) })
function read(...lines: string[]) {
  const draft = createDraft({ identity: '/s', path: '/s', product: 'claude' })
  ingestLines(draft, lines.join(''), now)
  return publishDrafts([draft], now).sessions[0]!
}

it('整份清单之后，往下走、挑着做完和换一步都算得出现在是第几步、从几点开始', () => {
  const start = [user(now - 60 * MIN, '开工'), call(now - 50 * MIN, 'update_plan', items('in_progress', 'pending', 'pending', 'pending'))]
  expect(read(...start).plan).toMatchObject({ current: 0, at: now - 50 * MIN })
  const second = [...start, call(now - 40 * MIN, 'update_plan', { advance: true })]
  expect(read(...second).plan).toMatchObject({ current: 1, at: now - 40 * MIN })
  const jumped = read(...second, call(now - 30 * MIN, 'update_plan', { done: [2, 3], start: 4 })).plan!
  expect(jumped).toMatchObject({ current: 3, at: now - 30 * MIN })
  expect(jumped.steps.map(step => step.done)).toEqual([true, true, true, false])
  // 只勾掉别的步，手上这一步和它开始的时间不变。
  expect(read(...second, call(now - 30 * MIN, 'update_plan', { done: [4] })).plan).toMatchObject({ current: 1, at: now - 40 * MIN })
  // 重写清单时手上还是同一步，接着算时间。
  expect(read(...second, call(now - 20 * MIN, 'update_plan', items('completed', 'in_progress', 'pending'))).plan).toMatchObject({ current: 1, at: now - 40 * MIN })
})

it('收尾后清单走完、留下结果；他再说话就不算数，子代理的清单不算', () => {
  const lines = [user(now - 9 * MIN, '开工'), call(now - 8 * MIN, 'update_plan', items('in_progress')), call(now - 7 * MIN, 'wrap_up', { recap: ' 已经装好 ' })]
  expect(read(...lines)).toMatchObject({ recap: '已经装好' })
  expect(read(...lines).plan).toBeUndefined()
  expect(read(...lines, user(now - MIN, '再改改')).recap).toBeUndefined()
  expect(read(user(now - 9 * MIN, '开工'), call(now - 8 * MIN, 'update_plan', items('in_progress'), { isSidechain: true })).plan).toBeUndefined()
  // 全做完、没有整份清单、内容不对的，都不显示步骤。
  expect(read(user(now - 9 * MIN, '开工'), call(now - 8 * MIN, 'update_plan', items('completed'))).plan).toBeUndefined()
  expect(read(user(now - 9 * MIN, '开工'), call(now - 8 * MIN, 'update_plan', { advance: true })).plan).toBeUndefined()
  expect(read(user(now - 9 * MIN, '开工'), call(now - 8 * MIN, 'update_plan', { items: [null, { content: 3 }] })).plan).toBeUndefined()
})

const session = (id: string, over: Partial<MonitorSession> = {}): MonitorSession => ({ id: 'claude:' + id, agent: 'claude', surface: 'desktop', status: 'done', title: id, cwd: '/项目',
  startedAt: now - 90 * MIN, lastRecordedAt: now - 5 * MIN, activityAt: now - 5 * MIN, prompt: '', files: [], steps: [], ...over })
const plan = { steps: [{ text: '看清现状', done: true }, { text: '改代码', done: false }, { text: '上线', done: false }], current: 1, at: now - 12 * MIN }
const finished = (at: number) => ({ completion: { key: 'k' + at, at, text: '完' } }) as Partial<MonitorSession>

it('一个对话只列一次；清单没走完就停住的仍算正在做，昨天做完的不列，派出去的活不单列', () => {
  const rows = progressRows({ now, running: [], waiting: [], issues: [], waitingMessages: new Map(), tasks: [], sessions: [
    session('停住', { plan, ...finished(now - 5 * MIN) }), session('做完', finished(now - 30 * MIN)), session('昨天', finished(now - 24 * 60 * MIN)),
    session('派的活', { plan, parentId: 'claude:停住' }), session('隔夜的清单', { plan, activityAt: now - 30 * 60 * MIN }),
  ] })
  expect(rows.active.map(item => item.session.title)).toEqual(['停住'])
  expect(rows.done.map(item => item.session.title)).toEqual(['做完'])
})

it('长问题只取最后一句问话，没有问话取最后一行', () => {
  expect(askedText('先说结论\n**两版首页选哪个？**\n推荐第一版')).toBe('两版首页选哪个？')
  expect(askedText('- 等你批准\n')).toBe('等你批准')
})

function mount(snapshot: MonitorSnapshot) {
  return render(<WorkbenchShell t={t} useMonitor={select => select(snapshot)} useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
}

it('总览右下默认看进度：写第几步、做了多久和结果，密钥遮掉，点一行打开那个对话，换到事件会记住', () => {
  const view = mount({ running: 0, sessions: [session('首页改版', { plan }), session('备份脚本', { ...finished(now - 30 * MIN), recap: '备份跑通了 token=abcdefgh12345678' })] })
  const card = view.container.querySelector<HTMLElement>('[data-monitor-region="progress"]')!
  const active = within(within(card).getByRole('region', { name: '正在做' }))
  expect(active.getByText('第 2 步，共 3 步')).toBeTruthy()
  expect(active.getByText('改代码')).toBeTruthy()
  expect(card.querySelectorAll('[data-step="done"], [data-step="now"]')).toHaveLength(2)
  expect(within(card).getByRole('region', { name: '今天做完的' }).textContent).toContain('备份跑通了')
  expect(card.textContent).not.toContain('abcdefgh12345678')
  fireEvent.click(active.getByRole('button'))
  expect(view.container.querySelector('[data-monitor-region="progress"]'), '点对话不翻走进度').toBeTruthy()
  fireEvent.click(within(card).getByRole('button', { name: '事件' }))
  expect(view.container.querySelector('[data-monitor-region="events"]')).toBeTruthy()
  expect(localStorage.getItem('dsh-monitor-side-view')).toBe('events')
})

it('今天什么都没有时说一句，不留空白', () => {
  const view = mount({ running: 0, sessions: [] })
  expect(view.container.querySelector('[data-monitor-region="progress"]')!.textContent).toContain('今天还没有正在做或做完的对话')
})
