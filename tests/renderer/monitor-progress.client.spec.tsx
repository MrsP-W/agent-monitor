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

it('换了话题、那一轮没动清单就结束，旧清单不再算；还在跑或只是插了一句的照旧，重复写入的推进只算一次', () => {
  const plan = [user(now - 60 * MIN, '开工'), call(now - 50 * MIN, 'update_plan', items('in_progress', 'pending', 'pending'))]
  const reply = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const asked = [...plan, user(now - 9 * MIN, '今天天气怎样')]
  expect(read(...asked).plan).toMatchObject({ current: 0 })
  const answered = read(...asked, reply(now - 8 * MIN, '**今天晴天。**\n\n出门不用带伞。'))
  expect(answered.plan).toBeUndefined()
  expect(answered.recap, '没写收尾小结时取头一行').toBe('今天晴天。')
  expect(read(...plan, reply(now - 8 * MIN, '等后台的活')).plan, '自己停下等后台，清单还在').toMatchObject({ current: 0 })
  const again = call(now - 7 * MIN, 'update_plan', { advance: true })
  expect(read(...asked, again, again.replace(/"uuid":"[^"]*"/u, '"uuid":"另一行"')).plan).toMatchObject({ current: 1 })
  // 相邻两步同名，推进后重新计时。
  const same = { items: ['in_progress', 'pending'].map(status => ({ content: '审查', status })) }
  expect(read(plan[0]!, call(now - 50 * MIN, 'update_plan', same), call(now - 5 * MIN, 'update_plan', { advance: true })).plan).toMatchObject({ current: 1, at: now - 5 * MIN })
})

const session = (id: string, over: Partial<MonitorSession> = {}): MonitorSession => ({ id: 'claude:' + id, agent: 'claude', surface: 'desktop', status: 'done', title: id, cwd: '/项目',
  startedAt: now - 90 * MIN, lastRecordedAt: now - 5 * MIN, activityAt: now - 5 * MIN, prompt: '', files: [], steps: [], ...over })
const plan = { steps: [{ text: '看清现状', done: true }, { text: '改代码', done: false }, { text: '上线', done: false }], current: 1, at: now - 12 * MIN }
const finished = (at: number) => ({ completion: { key: 'k' + at, at, text: '完' } }) as Partial<MonitorSession>

it('一个对话只列一次；清单没走完就停住的仍算正在做，昨天做完的不列，派出去的活不单列', () => {
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), running: [], waiting: [], issues: [], waitingMessages: new Map(), tasks: [], sessions: [
    session('停住', { plan, ...finished(now - 5 * MIN) }), session('做完', finished(now - 30 * MIN)), session('昨天', finished(now - 24 * 60 * MIN)),
    session('派的活', { plan, parentId: 'claude:停住' }), session('隔夜的清单', { plan, activityAt: now - 30 * 60 * MIN }),
  ] })
  expect(rows.active.map(item => item.session.title)).toEqual(['停住'])
  expect(rows.done.map(item => item.session.title)).toEqual(['做完'])
})

it('回合末提问取最后一句问话，没有问号照原文；选择题列出每道题，停下的写原因', () => {
  const point = (over: object) => askedText({ key: 'k', at: now, kind: 'question', text: '', ...over } as never)
  expect(point({ text: '先说结论\n**两版首页选哪个？**\n推荐第一版' })).toBe('两版首页选哪个？')
  expect(point({ text: '待你处理：请批准上线\n验收已通过。' })).toBe('待你处理：请批准上线 验收已通过。')
  expect(point({ kind: 'native', native: { questions: [{ question: '选哪版？' }, { question: '何时上线？' }] } })).toBe('选哪版？ / 何时上线？')
  expect(point({ kind: 'stopped', text: '额度用完了' })).toBe('额度用完了')
})

function mount(snapshot: MonitorSnapshot) {
  return render(<WorkbenchShell t={t} useMonitor={select => select(snapshot)} useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
}

it('总览右下默认看进度：写第几步、做了多久和结果，密钥遮掉，点一行打开那个对话，换到事件会记住', () => {
  const said = (id: string, at: number, text: string) => ({ ['claude:' + id]: { sessionId: 'claude:' + id, limited: false, messages: [{ id: 'm' + id, role: 'assistant' as const, at, text }] } })
  const view = mount({ running: 0, conversations: { ...said('首页改版', now - 80 * MIN, '首页那边的话'), ...said('备份脚本', now - 5 * MIN, '备份那边的话') }, sessions: [session('首页改版', { plan }), session('备份脚本', { ...finished(now - 30 * MIN), recap: '备份跑通了 token=abcdefgh12345678' })] })
  const card = view.container.querySelector<HTMLElement>('[data-monitor-region="progress"]')!
  const active = within(within(card).getByRole('region', { name: '正在做' }))
  expect(active.getByText('第 2 步，共 3 步')).toBeTruthy()
  expect(active.getByText('改代码')).toBeTruthy()
  expect(active.getByText('停着，5 分钟前有动静')).toBeTruthy()
  expect(card.querySelectorAll('[data-step="done"], [data-step="now"]')).toHaveLength(2)
  expect(within(card).getByRole('region', { name: '今天做完的' }).textContent).toContain('备份跑通了')
  expect(card.textContent).not.toContain('abcdefgh12345678')
  expect(view.container.querySelector('[data-monitor-region="conversation"]')!.textContent).not.toContain('首页那边的话')
  fireEvent.click(active.getByRole('button'))
  expect(view.container.querySelector('[data-monitor-region="progress"]'), '点对话不翻走进度').toBeTruthy()
  const conversation = view.container.querySelector<HTMLElement>('[data-monitor-region="conversation"]')!
  expect(conversation.textContent, '左边打开的是点的那个对话').toContain('首页那边的话')
  expect(conversation.textContent, '打开整个对话，不去找某一句').not.toContain('没记时间')
  fireEvent.click(within(card).getByRole('button', { name: '事件' }))
  expect(view.container.querySelector('[data-monitor-region="events"]')).toBeTruthy()
  expect(localStorage.getItem('dsh-monitor-side-view')).toBe('events')
})

it('不同项目的同名对话写上项目，同名又同项目的写开始时间', () => {
  const view = mount({ running: 0, sessions: [session('甲', { title: '改首页', cwd: '/x/官网', plan }), session('乙', { title: '改首页', cwd: '/x/商城', plan })] })
  const text = view.container.querySelector('[data-monitor-region="progress"]')!.textContent
  expect(text).toContain('官网')
  expect(text).toContain('商城')
})

it('今天什么都没有时说一句，不留空白', () => {
  const view = mount({ running: 0, sessions: [], ready: true })
  expect(view.container.querySelector('[data-monitor-region="progress"]')!.textContent).toContain('今天还没有正在做或做完的对话')
})
