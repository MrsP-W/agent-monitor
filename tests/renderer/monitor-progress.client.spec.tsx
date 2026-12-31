// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { awayItems } from '../../src/renderer/workbench/monitor/away.ts'
import { finishedSessions } from '../../src/renderer/workbench/monitor/finished.ts'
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
  const later = [...asked, reply(now - 8 * MIN, '晴天'), user(now - 7 * MIN, '那明天呢')]
  expect(read(...later).plan, '再问一句，收起的清单不冒出来').toBeUndefined()
  expect(read(...later, call(now - 6 * MIN, 'update_plan', { advance: true })).plan, '助手再动它才回来').toMatchObject({ current: 1 })
  // 整份重报时两步同名，换了位置就重新计时。
  const twice = (...states: string[]) => ({ items: states.map(status => ({ content: '复核', status })) })
  expect(read(plan[0]!, call(now - 50 * MIN, 'update_plan', twice('in_progress', 'pending')), call(now - MIN, 'update_plan', twice('completed', 'in_progress'))).plan).toMatchObject({ current: 1, at: now - MIN })
  expect(read(plan[0]!, reply(now - 2 * MIN, '- -12% 的误差已经修正')).recap, '负号不当成排版去掉').toBe('-12% 的误差已经修正')
  const again = call(now - 7 * MIN, 'update_plan', { advance: true })
  expect(read(...asked, again, again.replace(/"uuid":"[^"]*"/u, '"uuid":"另一行"')).plan).toMatchObject({ current: 1 })
  // 相邻两步同名，推进后重新计时。
  const same = { items: ['in_progress', 'pending'].map(status => ({ content: '审查', status })) }
  expect(read(plan[0]!, call(now - 50 * MIN, 'update_plan', same), call(now - 5 * MIN, 'update_plan', { advance: true })).plan).toMatchObject({ current: 1, at: now - 5 * MIN })
})

it('活派到后台就先停下的，等全部回来才算做完；写了收尾小结、等了两小时没回音的不再等', () => {
  const started = (at: number, result: object) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: result })
  const said = (at: number) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已经派出去，等结果' }] } })
  const note = (id: string, status = '<status>completed</status>') => `<task-notification>\n<task-id>${id}</task-id>\n${status}\n</task-notification>`
  const lines = [user(now - 30 * MIN, '开工'), started(now - 20 * MIN, { backgroundTaskId: 'b1' }), started(now - 19 * MIN, { status: 'async_launched', agentId: 'a1' }), said(now - 18 * MIN)]
  expect(read(...lines).background).toBe(true)
  const one = [...lines, row(now - 9 * MIN, { type: 'queue-operation', operation: 'enqueue', content: note('b1') })]
  expect(read(...one).background, '还有一件没回来').toBe(true)
  expect(read(...one, row(now - 8 * MIN, { type: 'attachment', attachment: { type: 'queued_command', prompt: note('a1', '') } })).background, '没写状态的只是中途消息').toBe(true)
    const back = [...one, row(now - 8 * MIN, { type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: note('a1') } })]
  expect(read(...back), '通知到了、助手还没接着说，仍不算做完').toMatchObject({ background: true })
  expect(read(...back).completion).toBeUndefined()
  const wrapped = read(...back, said(now - 7 * MIN))
  expect(wrapped.background).toBeUndefined()
  expect(wrapped.completion, '完成时间按最后收尾算').toMatchObject({ at: now - 7 * MIN })
  expect(finishedSessions([read(...lines)], new Set(), 0, now), '通知「做完了」走的也是这条').toEqual([])
  expect(finishedSessions([wrapped], new Set(), 0, now)).toHaveLength(1)
  // 开始时间记在别的字段或没记，都不当成早就过期；只提问没写结果的，也还在等。
  for (const time of [{ time: new Date(now - 20 * MIN).toISOString() }, {}]) {
    const started2 = JSON.stringify({ ...JSON.parse(lines[1]!), timestamp: undefined, ...time }) + '\n'
    expect(read(lines[0]!, started2, said(now - 18 * MIN)), JSON.stringify(time)).toMatchObject({ background: true })
  }
  const only = read(...lines.slice(0, 2), call(now - 19 * MIN, 'wrap_up', { ask: '发布吗？' }), said(now - 18 * MIN))
  expect(only.background).toBe(true)
  expect(only.completion).toBeUndefined()
  // 正文里抄了一段通知，不当成真的结束。
  expect(read(...one, user(now - 8 * MIN, '看这段 ' + note('a1')), said(now - 7 * MIN)).background).toBe(true)
  expect(read(...lines, call(now - 5 * MIN, 'wrap_up', { recap: '好了' })).background).toBeUndefined()
  expect(read(user(now - 200 * MIN, '开工'), started(now - 121 * MIN, { backgroundTaskId: 'b2' }), said(now - 120.5 * MIN)).background).toBeUndefined()
  // 收尾以后，旧的后台任务不挂到下一件事上。
  expect(read(...lines, call(now - 5 * MIN, 'wrap_up', { recap: '好了' }), said(now - 5 * MIN), user(now - 4 * MIN, '另一件事'), said(now - 3 * MIN)).completion).toMatchObject({ at: now - 3 * MIN })
})

it('长日志只先读头尾时，开头列的清单和末尾的推进也接得上', async () => {
  const filler = Array.from({ length: 1500 }, (_, i) => row(now - 40 * MIN + i, { type: 'assistant', message: { id: 'f' + i, role: 'assistant', content: [{ type: 'text', text: '字'.repeat(400) }] } }))
  const body = Buffer.from([user(now - 60 * MIN, '开工'), call(now - 50 * MIN, 'update_plan', items('in_progress', 'pending', 'pending')), ...filler, call(now - 5 * MIN, 'update_plan', { advance: true })].join(''))
  const file = { path: '/s.jsonl', product: 'claude' as const, identity: 's', size: body.length, stamp: '1' }
  const bridge = { files: async () => [file], readText: async () => null, read: async (_: string, offset: number, max: number) => {
    const data = body.subarray(offset, offset + max)
    return { data, bytes: data.length, version: '1', size: body.length }
  } }
  const logs = new Map<string, LogCursor>()
  let snapshot = await pollMonitor(bridge as never, logs, now)
  for (let i = 0; i < 24 && logs.get(file.path)?.middle; i++) snapshot = await pollMonitor(bridge as never, logs, now)
  expect(snapshot.sessions[0]!.plan).toMatchObject({ current: 1, at: now - 5 * MIN })
})

const session = (id: string, over: Partial<MonitorSession> = {}): MonitorSession => ({ id: 'claude:' + id, agent: 'claude', surface: 'desktop', status: 'done', title: id, cwd: '/项目',
  startedAt: now - 90 * MIN, lastRecordedAt: now - 5 * MIN, activityAt: now - 5 * MIN, prompt: '', files: [], steps: [], ...over })
const plan = { steps: [{ text: '看清现状', done: true }, { text: '改代码', done: false }, { text: '上线', done: false }], current: 1, at: now - 12 * MIN }
const finished = (at: number) => ({ completion: { key: 'k' + at, at, text: '完' } }) as Partial<MonitorSession>

it('一个对话只列一次；清单没走完就停住的仍算正在做，昨天做完的不列，派出去的活不单列', () => {
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), running: [], waiting: [], issues: [], waitingMessages: new Map(), tasks: [], catalog: [], sessions: [
    session('停住', { plan, ...finished(now - 5 * MIN) }), session('做完', finished(now - 30 * MIN)), session('昨天', finished(now - 24 * 60 * MIN)),
    session('派的活', { plan, parentId: 'claude:停住' }), session('隔夜的清单', { plan, activityAt: now - 30 * 60 * MIN }),
  ] })
  expect(rows.active.map(item => item.session.title)).toEqual(['停住'])
  expect(rows.done.map(item => item.session.title)).toEqual(['做完'])
})

it('没清单又没说结束的停久了仍列着；子任务没做完，主对话不算做完，也盖不住它自己的中断', () => {
  const child = session('子任务', { parentId: 'claude:主对话', openTurnStart: 0, activityAt: now - MIN })
  const quiet = session('安静的子任务', { id: 'codex:安静', agent: 'codex', parentId: 'claude:派活的', openTurnStart: 0, activityAt: now - 20 * MIN })
  const broken = session('坏了的子任务', { parentId: 'claude:主对话' }), back = session('又跑起来了'), cut = session('断网的')
  const cutChild = session('还在跑的子任务', { parentId: 'claude:断网的', openTurnStart: 0, activityAt: now - MIN })
  const stopped = (key: string, item: MonitorSession) => ({ key, kind: 'stopped', session: item, at: now - 12 * MIN, text: '断了' })
  const main = session('主对话', finished(now - 10 * MIN)), sender = session('派活的', finished(now - 10 * MIN))
  const sessions = [main, sender, broken, back, cut, session('没动静', { agent: 'codex', prompt: '做', openTurnStart: 0, activityAt: now - 50 * MIN }),
    session('没开工', { agent: 'codex', openTurnStart: 0 }), session('等后台', { background: true, activityAt: now - 20 * MIN }), session('跨零点', { plan, activityAt: now - 20 * 60 * MIN })]
  const catalog = [...sessions, child, quiet, cutChild]
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions, catalog,
    running: [{ agent: 'claude', session: child }, { agent: 'claude', session: back }], issues: [{ session: broken, issue: { id: 'e', kind: 'error', at: now } }] as never,
    waiting: [stopped('a', back), stopped('b', cut)] as never })
  expect(rows.active.map(item => [item.session.title, item.running])).toEqual([['主对话', true], ['派活的', true], ['又跑起来了', true], ['等后台', false], ['没动静', false], ['跨零点', false]])
  expect(rows.active[0]!.at, '动静按子任务的算').toBe(now - MIN)
  expect(rows.waiting.map(point => point.session!.title)).toEqual(['断网的'])
  expect([rows.failed, rows.done]).toEqual([[], []])
  expect(finishedSessions(catalog, new Set(), 0, now)).toEqual([])
})

it('主对话停下后，子任务正常做完才算做完；出错或被打断的不报，改写停着', () => {
  const main = session('派活的', { agent: 'codex', ...finished(now - 30 * MIN), activityAt: now - 30 * MIN })
  const child = (over: Partial<MonitorSession>) => session('子任务', { id: 'codex:子', agent: 'codex', surface: 'subagent', parentId: main.id, activityAt: now - 10 * MIN, ...over })
  const rows = (item: MonitorSession) => { const all = [main, item]
    return progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions: all, catalog: all, running: [], waiting: [], issues: [] }) }
  for (const [name, over] of [['出错', { status: 'error' }], ['被打断', {}], ['没了动静', { openTurnStart: 0, activityAt: now - 3 * 60 * MIN }]] as const) {
    const item = child(over), old = name === '没了动静' ? { ...main, ...finished(now - 200 * MIN) } : main
    expect(finishedSessions([old, item], new Set(), 0, now), name).toEqual([])
  }
  expect(rows(child({ status: 'error' })).active.map(item => [item.session.title, item.running])).toEqual([['派活的', false]])
  expect(finishedSessions([main, child(finished(now - 10 * MIN))], new Set(), 0, now)).toHaveLength(1)
  expect(finishedSessions([main, child({ status: 'error', activityAt: now - 40 * MIN, endedAt: now - 40 * MIN })], new Set(), 0, now), '主对话停下前就出过错的，它自己处理过了').toHaveLength(1)
  const view = mount({ running: 0, sessions: [main, child({ status: 'error' })] })
  expect(view.container.querySelector('[data-resting-session]')!.textContent, '调度中心也不写做完').not.toContain('做完')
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

it('窗口看得见但不在最前面时，过了零点「今天做完的」不再列昨天的', () => {
  vi.restoreAllMocks()
  const start = new Date(2026, 11, 28, 23, 58).getTime(), page = document.documentElement.dataset
  vi.useFakeTimers({ now: start })
  page.foreground = 'false'; page.visible = 'true'
  try {
    const view = mount({ running: 0, sessions: [session('备份脚本', { ...finished(start - 30 * MIN), activityAt: start - 30 * MIN })] })
    const done = () => within(view.container.querySelector<HTMLElement>('[data-monitor-region="progress"]')!).queryByRole('region', { name: '今天做完的' })
    expect(done()?.textContent).toContain('备份脚本')
    act(() => { vi.advanceTimersByTime(3 * MIN) })
    expect(done()).toBeNull()
  } finally { delete page.foreground; delete page.visible; vi.useRealTimers() }
})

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
  cleanup()
  const nested = mount({ running: 0, sessions: [session('甲', { title: '改首页', cwd: '/x/甲/官网', plan }), session('乙', { title: '改首页', cwd: '/x/乙/官网', plan })] })
  expect(nested.container.querySelector('[data-monitor-region="progress"]')!.textContent).toMatch(/甲\/官网[\s\S]*乙\/官网|乙\/官网[\s\S]*甲\/官网/u)
})

it('今天什么都没有时说一句，不留空白', () => {
  const view = mount({ running: 0, sessions: [], ready: true })
  expect(view.container.querySelector('[data-monitor-region="progress"]')!.textContent).toContain('今天还没有正在做或做完的对话')
})

const codexRow = (at: number, value: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), ...value }) + '\n'
const codexMeta = (at: number, id: string, parent?: string) => codexRow(at, {
  type: 'session_meta',
  payload: { id, cwd: '/项目', ...(parent ? { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } : { originator: 'codex_cli_rs' }) },
})
const codexTaskDone = (at: number) => codexRow(at, { type: 'event_msg', payload: { type: 'task_complete' } })
const codexReply = (at: number, text: string) => codexRow(at, { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
const codexUser = (at: number, text: string) => codexRow(at, { type: 'event_msg', payload: { type: 'user_message', message: text } })
function readCodex(files: readonly { id: string; lines: readonly string[] }[], at = now) {
  const drafts = files.map(({ id, lines }) => {
    const draft = createDraft({ identity: '/codex/' + id, path: '/codex/' + id + '.jsonl', product: 'codex' })
    ingestLines(draft, lines.join(''), at)
    return draft
  })
  return publishDrafts(drafts, at).sessions
}

it('情况 1A：Codex 子任务在主对话停下后写入 error 或 shutdown（不更新 activityAt），主对话不算做完；停下前已明确结束的不影响', () => {
  const mainId = '11111111-1111-4111-8111-111111111111'
  const childId = '22222222-2222-4222-8222-222222222222'
  const mainLines = [codexMeta(now - 20 * MIN, mainId), codexUser(now - 19 * MIN, '开工'), codexReply(now - 4 * MIN, '交给子任务'), codexTaskDone(now - 4 * MIN)]
  const childBase = [codexMeta(now - 18 * MIN, childId, mainId), codexUser(now - 18 * MIN, '跑检查'), codexReply(now - 5 * MIN, '还在跑')]
  // 子任务 14:55 最后输出，主对话 14:56 停下，子任务 14:59 写入 error 或 shutdown（不更新 activityAt）。
  for (const [label, tail] of [
    ['error', codexRow(now - MIN, { type: 'event_msg', payload: { type: 'error', message: '服务断了' } })],
    ['shutdown', codexRow(now - MIN, { type: 'event_msg', payload: { type: 'shutdown' } })],
  ] as const) {
    const sessions = readCodex([{ id: 'main', lines: mainLines }, { id: 'child', lines: [...childBase, tail] }])
    expect(finishedSessions(sessions, new Set(), 0, now), label).toEqual([])
    const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions, catalog: sessions, running: [], waiting: [], issues: [] })
    expect(rows.active.map(item => [item.session.agent, item.running]), label).toEqual([['codex', false]])
    expect(rows.done, label).toEqual([])
  }
  // 子任务在主对话停下前就已明确结束（出错或退出），不影响主对话。
  for (const [label, tail] of [
    ['提前出错', codexRow(now - 6 * MIN, { type: 'event_msg', payload: { type: 'error', message: '旧错' } })],
    ['提前退出', codexRow(now - 6 * MIN, { type: 'event_msg', payload: { type: 'shutdown' } })],
  ] as const) {
    const sessions = readCodex([{ id: 'main', lines: mainLines }, { id: 'child', lines: [...childBase, tail] }])
    expect(finishedSessions(sessions, new Set(), 0, now), label).toHaveLength(1)
  }
  // 子任务先正常 task_complete，主对话停下后再写入 shutdown，仍算正常做完。
  const doneThenShutdown = readCodex([
    { id: 'main', lines: mainLines },
    { id: 'child', lines: [...childBase, codexTaskDone(now - 5 * MIN), codexRow(now - MIN, { type: 'event_msg', payload: { type: 'shutdown' } })] },
  ])
  expect(finishedSessions(doneThenShutdown, new Set(), 0, now)).toHaveLength(1)
})

it('情况 1B：Codex 子任务只有工具出错没下文或早于主对话停下一直静默，过了静默期主对话仍不算做完；Claude 被打断的同步子任务不卡住主对话', () => {
  const mainId = '33333333-3333-4333-8333-333333333333'
  const childId = '44444444-4444-4444-8444-444444444444'
  const tStart = now - 200 * MIN
  // 只有工具出错就没了下文的子任务：在静默期内和过了两小时静默期，主对话都不算做完。
  const toolFailedChild = [
    codexMeta(tStart, childId, mainId),
    codexUser(tStart, '执行构建'),
    codexRow(tStart + 5 * MIN, { type: 'event_msg', payload: { type: 'exec_command_end', call_id: 'c1', command: 'npm test', status: 'failed', exit_code: 1 } }),
  ]
  const mainDone = [codexMeta(tStart, mainId), codexUser(tStart, '主任务'), codexTaskDone(tStart + 10 * MIN)]
  const duringQuiet = readCodex([{ id: 'm1', lines: mainDone }, { id: 'c1', lines: toolFailedChild }], tStart + 30 * MIN)
  expect(finishedSessions(duringQuiet, new Set(), 0, tStart + 30 * MIN), '工具出错在静默期内').toEqual([])
  const afterQuiet = readCodex([{ id: 'm2', lines: mainDone }, { id: 'c2', lines: toolFailedChild }], now)
  expect(finishedSessions(afterQuiet, new Set(), 0, now), '工具出错过了静默期').toEqual([])
  // 最后输出早于主对话停下、之后一直静默的 Codex 子任务：过了静默期主对话仍不算做完，列表写成停着。
  const silentChild = [codexMeta(tStart, childId, mainId), codexUser(tStart, '检查'), codexReply(tStart + 5 * MIN, '正在查')]
  const silentSessions = readCodex([{ id: 'm3', lines: mainDone }, { id: 'c3', lines: silentChild }], now)
  expect(finishedSessions(silentSessions, new Set(), 0, now), '早停静默子任务').toEqual([])
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions: silentSessions, catalog: silentSessions, running: [], waiting: [], issues: [] })
  expect(rows.active.map(item => [item.session.agent, item.running])).toEqual([['codex', false]])
  // Claude 被打断的同步子任务（没有正常结束记录，但已不再运行），不能让主对话永远停着。
  const claudeMain = session('主对话', { ...finished(now - 10 * MIN), activityAt: now - 10 * MIN })
  const claudeAbortedChild = session('被打断的同步子任务', { parentId: claudeMain.id, surface: 'subagent', openTurnStart: 0, activityAt: now - 15 * MIN })
  expect(finishedSessions([claudeMain, claudeAbortedChild], new Set(), 0, now)).toHaveLength(1)
})

it('情况 2：后台的活超过两小时仍不算做完，到点只从等后台改成停着，满一天没动静才收起', () => {
  const started = (at: number, result: object) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: result })
  const said = (at: number, text = '后台还在跑') => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  // 例 1：命令启动后 127 分钟助手才回复「后台还在跑」并结束回合，不能误报做完。
  const lateReply = read(user(now - 140 * MIN, '开工'), started(now - 130 * MIN, { backgroundTaskId: 'b-long' }), said(now - 3 * MIN))
  expect(lateReply.completion).toBeUndefined()
  expect(finishedSessions([lateReply], new Set(), 0, now)).toEqual([])
  // 例 2：助手两小时内先停下，到期后没清单的对话不能消失，只从「在等后台的活」变成「停着」，且不算做完。
  const expired = read(user(now - 160 * MIN, '开工'), started(now - 150 * MIN, { backgroundTaskId: 'b-exp' }), said(now - 140 * MIN, '先等后台'))
  expect(expired.background, '超过两小时不再写等后台').toBeUndefined()
  expect(expired.completion, '仍不算做完').toBeUndefined()
  expect(finishedSessions([expired], new Set(), 0, now)).toEqual([])
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions: [expired], catalog: [expired], running: [], waiting: [], issues: [] })
  expect(rows.active.map(item => [item.session.id, item.running])).toEqual([[expired.id, false]])
  expect(rows.done).toEqual([])
  const view = mount({ running: 0, sessions: [expired] })
  const cardText = view.container.querySelector('[data-monitor-region="progress"]')!.textContent ?? ''
  expect(cardText).toContain('停着')
  expect(cardText).not.toContain('在等后台的活')
  // 满一天没动静后按现有规则收起。
  const later = now + 25 * 60 * MIN
  const rowsLater = progressRows({ now: later, today: new Date(later).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions: [expired], catalog: [expired], running: [], waiting: [], issues: [] })
  expect(rowsLater.active).toEqual([])
  expect(rowsLater.done).toEqual([])
})

it('情况 3：后台结束通知只认合法来源和四种终态，真人粘贴和 running 状态不解除等待，仅带 turnOrigin 的真通知能解除', () => {
  const started = (at: number, id: string) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: { backgroundTaskId: id } })
  const said = (at: number, text = '已经派出去，等结果') => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const note = (id: string, status: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`
  const base = [user(now - 30 * MIN, '开工'), started(now - 20 * MIN, 'b1'), said(now - 18 * MIN)]
  // 不应解除等待：status=running、用户粘贴、带真人来源、非通知的 queued_command、带额外正文的 queue-operation。
  const falseAlarms: [string, string][] = [
    ['queue-operation running', row(now - 10 * MIN, { type: 'queue-operation', operation: 'enqueue', content: note('b1', 'running') })],
    ['attachment running', row(now - 10 * MIN, { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', origin: { kind: 'task-notification' }, prompt: note('b1', 'running') } })],
    ['user running', row(now - 10 * MIN, { type: 'user', turnOrigin: 'task_notification', message: { role: 'user', content: note('b1', 'running') } })],
    ['用户直接粘贴', row(now - 10 * MIN, { type: 'user', message: { role: 'user', content: note('b1', 'completed') } })],
    ['turnOrigin 为 human 优先', row(now - 10 * MIN, { type: 'user', turnOrigin: 'human', origin: { kind: 'task-notification' }, message: { role: 'user', content: note('b1', 'completed') } })],
    ['origin.kind 为 human 优先', row(now - 10 * MIN, { type: 'user', turnOrigin: 'task_notification', origin: { kind: 'human' }, message: { role: 'user', content: note('b1', 'completed') } })],
    ['用户排队的 queued_command', row(now - 10 * MIN, { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: note('b1', 'completed') } })],
    ['queue-operation 带额外正文', row(now - 10 * MIN, { type: 'queue-operation', operation: 'enqueue', content: note('b1', 'completed') + '\n帮我看下这段' })],
  ]
  for (const [label, line] of falseAlarms) {
    const after = read(...base, line, said(now - 5 * MIN, '收到'))
    expect(after.completion, label).toBeUndefined()
    expect(after.background, label).toBe(true)
  }
  // 合法来源 + 四种终态（completed、failed、killed、stopped）都应解除等待，助手收尾后算做完。
  const validNotifications: [string, string][] = [
    ['queue-operation enqueue completed', row(now - 10 * MIN, { type: 'queue-operation', operation: 'enqueue', content: note('b1', 'completed') })],
    ['queue-operation remove failed', row(now - 10 * MIN, { type: 'queue-operation', operation: 'remove', content: note('b1', 'failed') })],
    ['attachment commandMode killed', row(now - 10 * MIN, { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: note('b1', 'killed') } })],
    ['attachment origin stopped', row(now - 10 * MIN, { type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'task-notification' }, prompt: note('b1', 'stopped') } })],
    ['仅带 turnOrigin 的 user 通知', row(now - 10 * MIN, { type: 'user', turnOrigin: 'task_notification', message: { role: 'user', content: note('b1', 'completed') } })],
    ['仅带 origin.kind 的 user 通知', row(now - 10 * MIN, { type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: note('b1', 'failed') } })],
  ]
  for (const [label, line] of validNotifications) {
    const beforeReply = read(...base, line)
    expect(beforeReply.completion, label + '（助手未开口前）').toBeUndefined()
    expect(beforeReply.background, label + '（助手未开口前）').toBe(true)
    const afterReply = read(...base, line, said(now - 5 * MIN, '后台回来了'))
    expect(afterReply.background, label).toBeUndefined()
    expect(afterReply.completion, label).toMatchObject({ at: now - 5 * MIN })
  }
})

it('情况 4：系统占位回复不开新回合、不记完成、不清待答问题也不解除等待，真报错的占位记录照常停下', () => {
  const started = (at: number, id: string) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: { backgroundTaskId: id } })
  const said = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const note = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`
  const placeholder = (at: number, stopReason: 'end_turn' | 'stop_sequence', extra: object = {}) => row(at, {
    type: 'assistant',
    message: { id: 'm' + ++count, role: 'assistant', model: '<synthetic>', stop_reason: stopReason, content: [{ type: 'text', text: 'No response requested.' }] },
    ...extra,
  })
  // 后台通知到达后只写了占位回复（end_turn / stop_sequence）：不解除等待、不记完成、不刷新动静和回复数。
  for (const stopReason of ['end_turn', 'stop_sequence'] as const) {
    const base = [
      user(now - 30 * MIN, '开工'),
      started(now - 20 * MIN, 'b1'),
      said(now - 18 * MIN, '发布到生产吗？'),
      row(now - 10 * MIN, { type: 'user', turnOrigin: 'task_notification', message: { role: 'user', content: note('b1') } }),
    ]
    const before = read(...base)
    const after = read(...base, placeholder(now - 5 * MIN, stopReason))
    expect(after.background, stopReason).toBe(true)
    expect(after.completion, stopReason).toBeUndefined()
    expect(after.decisionMessage?.text, stopReason).toBe('发布到生产吗？')
    expect(after.replyCount, stopReason).toBe(before.replyCount)
    expect(after.activityAt, stopReason).toBe(before.activityAt)
  }
  // 待确认计划（ExitPlanMode）和 wrap_up 提问框也不会被占位回复清掉。
  const planAsk = [
    user(now - 30 * MIN, '写方案'),
    row(now - 20 * MIN, { type: 'assistant', message: { id: 'mp', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tp', name: 'ExitPlanMode', input: { plan: '先备份再迁移' } }] } }),
  ]
  const afterPlanPlaceholder = read(...planAsk, placeholder(now - 5 * MIN, 'end_turn'))
  expect(afterPlanPlaceholder.attention?.native?.kind).toBe('plan')
  expect(afterPlanPlaceholder.completion).toBeUndefined()
  // isApiErrorMessage 为 true 或带 error 的占位记录是真的报错，仍按现有的停下处理。
  for (const [label, extra] of [
    ['isApiErrorMessage', { isApiErrorMessage: true }],
    ['error 字段', { error: 'rate_limit' }],
  ] as const) {
    const failed = read(user(now - 20 * MIN, '开工'), placeholder(now - 5 * MIN, 'stop_sequence', extra))
    expect(failed.status, label).toBe('error')
    expect(failed.attention?.stopped, label).toBeDefined()
    expect(failed.completion, label).toBeUndefined()
  }
})

it('情况 5：上一轮 wrap_up 收尾后无真人输入又新派后台任务，此前小结失效且不算做完', () => {
  const said = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const runBg = (at: number) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', content: [{ type: 'tool_use', id: 'tb' + count, name: 'Bash', input: { command: 'pnpm build', run_in_background: true } }] } })
  const bgStarted = (at: number, id: string) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: { backgroundTaskId: id } })
  const prior = [user(now - 30 * MIN, '第一轮'), call(now - 25 * MIN, 'wrap_up', { recap: '第一轮已收尾' }), said(now - 24 * MIN, '第一轮好了')]
  // 带前置 tool_use 的常规日志和缺前置 tool_use 的截断日志都要让此前小结失效、不算做完。
  for (const [label, next] of [
    ['带工具调用', [runBg(now - 10 * MIN), bgStarted(now - 9 * MIN, 'b-new'), said(now - 8 * MIN, '开始构建，稍等')]],
    ['仅工具回执', [bgStarted(now - 9 * MIN, 'b-new2'), said(now - 8 * MIN, '开始构建，稍等')]],
  ] as const) {
    const after = read(...prior, ...next)
    expect(after.recap, label).toBeUndefined()
    expect(after.background, label).toBe(true)
    expect(after.completion, label).toBeUndefined()
    expect(finishedSessions([after], new Set(), 0, now), label).toEqual([])
  }
})

it('同类改 1：长日志中段不含 cwd 或 message 的 result 与 turn_duration 行也会收起旧清单', async () => {
  const filler = Array.from({ length: 1900 }, (_, i) => row(now - 30 * MIN + i, { type: 'assistant', message: { id: 'f' + i, role: 'assistant', content: [{ type: 'text', text: '字'.repeat(400) }] } }))
  for (const [label, endRow] of [
    ['result 行', JSON.stringify({ timestamp: new Date(now - 45 * MIN).toISOString(), type: 'result', subtype: 'success' }) + '\n'],
    ['turn_duration 行', JSON.stringify({ timestamp: new Date(now - 45 * MIN).toISOString(), type: 'system', subtype: 'turn_duration', durationMs: 1200 }) + '\n'],
  ] as const) {
    // 保证换话题和结束行落在头 256 KiB 之后、尾 1.5 MiB 之前的中段里。
    const lines = [
      user(now - 60 * MIN, '开工'),
      call(now - 55 * MIN, 'update_plan', items('in_progress', 'pending')),
      ...filler.slice(0, 400),
      user(now - 46 * MIN, '顺便问个问题'),
      endRow,
      ...filler.slice(400),
    ]
    const full = read(...lines)
    expect(full.plan, label + '（完整读）').toBeUndefined()
    const body = Buffer.from(lines.join(''))
    const file = { path: '/s-' + label + '.jsonl', product: 'claude' as const, identity: 's-' + label, size: body.length, stamp: '1' }
    const bridge = { files: async () => [file], readText: async () => null, read: async (_: string, offset: number, max: number) => {
      const data = body.subarray(offset, offset + max)
      return { data, bytes: data.length, version: '1', size: body.length }
    } }
    const logs = new Map<string, LogCursor>()
    let snapshot = await pollMonitor(bridge as never, logs, now)
    for (let i = 0; i < 24 && logs.get(file.path)?.middle; i++) snapshot = await pollMonitor(bridge as never, logs, now)
    expect(snapshot.sessions[0]!.plan, label + '（分段读）').toBeUndefined()
  }
})

it('同类改 2：update_plan 的空 done 或无效编号不解除旧清单的隐藏', () => {
  const reply = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const hidden = [
    user(now - 60 * MIN, '开工'),
    call(now - 50 * MIN, 'update_plan', items('in_progress', 'pending')),
    user(now - 20 * MIN, '换个话题'),
    reply(now - 19 * MIN, '好的'),
  ]
  expect(read(...hidden).plan).toBeUndefined()
  expect(read(...hidden, call(now - 10 * MIN, 'update_plan', { done: [] })).plan, '空 done 不恢复旧清单').toBeUndefined()
  expect(read(...hidden, call(now - 10 * MIN, 'update_plan', { done: [0, 99], start: 99 })).plan, '全无效编号不恢复旧清单').toBeUndefined()
  expect(read(...hidden, call(now - 10 * MIN, 'update_plan', { start: 2 })).plan, '有效编号才恢复').toMatchObject({ current: 1 })
})

it('同类改 3：只发图片开工和助手只回过文字未调工具的对话静默后仍列为停着，仅有 session_meta 的不列出', () => {
  const claudeImageOnly = read(row(now - 20 * MIN, { type: 'user', message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] } }))
  const codexImageOnly = readCodex([{
    id: 'img',
    lines: [
      codexMeta(now - 25 * MIN, '55555555-5555-4555-8555-555555555555'),
      codexRow(now - 20 * MIN, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] } }),
    ],
  }])[0]!
  const textOnlyReply = readCodex([{
    id: 'reply-only',
    lines: [
      codexMeta(now - 25 * MIN, '66666666-6666-4666-8666-666666666666'),
      codexReply(now - 20 * MIN, '我先看一下'),
    ],
  }])[0]!
  const metaOnly = readCodex([{
    id: 'meta-only',
    lines: [codexMeta(now - 25 * MIN, '77777777-7777-4777-8777-777777777777')],
  }])[0]!
  const sessions = [claudeImageOnly, codexImageOnly, textOnlyReply, metaOnly]
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions, catalog: sessions, running: [], waiting: [], issues: [] })
  expect(rows.active.map(item => [item.session.id, item.running])).toEqual([
    [claudeImageOnly.id, false],
    [codexImageOnly.id, false],
    [textOnlyReply.id, false],
  ])
})

it('同类改 4 与 5：主对话先停下、子任务后来正常做完时各处完成时间按子任务算；未确认的 Claude 会话在调度中心不写做完', () => {
  const main = session('派活的', { agent: 'codex', ...finished(now - 30 * MIN), activityAt: now - 30 * MIN })
  const child = session('子任务', { id: 'codex:子', agent: 'codex', surface: 'subagent', parentId: main.id, ...finished(now - 5 * MIN), activityAt: now - 5 * MIN })
  const all = [main, child]
  // 通知口径（finishedSessions）：即使 since 晚于主对话停下时间，也按子任务完成时间算。
  const doneList = finishedSessions(all, new Set(), now - 10 * MIN, now)
  expect(doneList).toHaveLength(1)
  expect(doneList[0]!.completion.at).toBe(now - 5 * MIN)
  // 离开汇总（awayItems）：落在离开区间 [now - 15m, now] 内，时间按子任务算。
  const away = awayItems([{ from: now - 15 * MIN, to: now }], all, [], [], new Map(), [], now)
  expect(away).toHaveLength(1)
  expect(away[0]).toMatchObject({ state: 'done', at: now - 5 * MIN })
  // 进度（progressRows）：done 中的完成时间按子任务算。
  const rows = progressRows({ now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [], sessions: all, catalog: all, running: [], waiting: [], issues: [] })
  expect(rows.done).toHaveLength(1)
  expect(rows.done[0]!.completion.at).toBe(now - 5 * MIN)
  // 调度中心（RestingRow）：完成时间按子任务算（14:55 做完，而非主对话的 14:30），且未确认的 Claude 会话不写「做完」。
  const unconfirmed = session('待核实', { agent: 'claude', ...finished(now - 8 * MIN), claudeTurnUnconfirmed: true })
  const view = mount({ running: 0, sessions: [main, child, unconfirmed] })
  const mainRow = view.container.querySelector(`[data-resting-session="${main.id}"]`)!.textContent ?? ''
  expect(mainRow).toContain('14:55 做完')
  expect(mainRow).not.toContain('14:30')
  const unconfirmedRow = view.container.querySelector(`[data-resting-session="${unconfirmed.id}"]`)!.textContent ?? ''
  expect(unconfirmedRow).not.toContain('做完')
  expect(unconfirmedRow).toContain('停下')
})

it('收口 1：子任务非正常结束缺少结束时间或与主对话停下同一刻都不放行，只有明确早于主对话停下才放行', () => {
  const main = session('派活的', { agent: 'codex', ...finished(now - 30 * MIN), activityAt: now - 30 * MIN })
  const child = (over: Partial<MonitorSession>) => session('子任务', {
    id: 'codex:子', agent: 'codex', surface: 'subagent', parentId: main.id, status: 'error', activityAt: now - 40 * MIN, ...over,
  })
  expect(finishedSessions([main, child({})], new Set(), 0, now), '缺 endedAt 不回退到 activityAt').toEqual([])
  expect(finishedSessions([main, child({ endedAt: now - 30 * MIN })], new Set(), 0, now), '与主对话同一刻停下算没收好').toEqual([])
  expect(finishedSessions([main, child({ endedAt: now - 40 * MIN })], new Set(), 0, now), '明确早于主对话停下才放行').toHaveLength(1)
})

it('收口 2：Codex 完成记录带 interrupted 原因或取消中断状态时按 turn_aborted 处理且不发报错提醒', () => {
  const cases: [string, object][] = [
    ['task_complete reason=interrupted', { type: 'task_complete', reason: 'interrupted' }],
    ['turn_complete status=cancelled', { type: 'turn_complete', status: 'cancelled' }],
    ['turn.completed status=canceled', { type: 'turn.completed', status: 'canceled' }],
    ['task_complete status=interrupted', { type: 'task_complete', status: 'interrupted' }],
    ['turn_complete status=aborted', { type: 'turn_complete', status: 'aborted' }],
  ]
  for (const [label, payload] of cases) {
    const parentUuid = '11111111-1111-4111-8111-111111111111'
    const childUuid = '22222222-2222-4222-8222-222222222222'
    const sessions = readCodex([
      {
        id: 'main',
        lines: [
          codexMeta(now - 30 * MIN, parentUuid),
          codexRow(now - 29 * MIN, { type: 'event_msg', payload: { type: 'task_started' } }),
          codexReply(now - 25 * MIN, '已派出子任务'),
          codexRow(now - 24 * MIN, { type: 'event_msg', payload: { type: 'task_complete' } }),
        ],
      },
      {
        id: 'sub',
        lines: [
          codexMeta(now - 28 * MIN, childUuid, parentUuid),
          codexRow(now - 27 * MIN, { type: 'event_msg', payload: { type: 'task_started' } }),
          codexRow(now - 10 * MIN, { type: 'event_msg', payload }),
        ],
      },
    ])
    const sub = sessions.find(item => item.surface === 'subagent')!
    expect(sub.completion, label).toBeUndefined()
    expect(sub.endedAt, label).toBe(now - 10 * MIN)
    expect(sub.attention, label).toBeUndefined()
    expect(finishedSessions(sessions, new Set(), 0, now), label + ' 阻断主对话做完').toEqual([])
  }
})

it('收口 3：子任务日志本轮读取失败或没读完时，主对话在通知、离开汇总、进度和调度中心都不算做完，下轮读通恢复', async () => {
  const parentUuid = '33333333-3333-4333-8333-333333333333'
  const childUuid = '44444444-4444-4444-8444-444444444444'
  const mainBody = Buffer.from([
    codexMeta(now - 40 * MIN, parentUuid),
    codexRow(now - 39 * MIN, { type: 'event_msg', payload: { type: 'task_started' } }),
    codexReply(now - 35 * MIN, '交给子任务'),
    codexRow(now - 30 * MIN, { type: 'event_msg', payload: { type: 'task_complete' } }),
  ].join(''))
  const childInitial = [
    codexMeta(now - 38 * MIN, childUuid, parentUuid),
    codexRow(now - 37 * MIN, { type: 'event_msg', payload: { type: 'task_started' } }),
    codexRow(now - 20 * MIN, { type: 'event_msg', payload: { type: 'task_complete' } }),
  ].join('')
  let childBody = Buffer.from(childInitial)
  let childStamp = '1'
  let failChild = false
  const bridge = {
    files: async () => [
      { path: '/main.jsonl', product: 'codex' as const, identity: 'main', size: mainBody.length, stamp: '1' },
      { path: '/child.jsonl', product: 'codex' as const, identity: 'child', size: childBody.length, stamp: childStamp },
    ],
    readText: async () => null,
    read: async (path: string, offset: number, max: number) => {
      if (path === '/child.jsonl' && failChild) throw new Error('EIO')
      const body = path === '/main.jsonl' ? mainBody : childBody
      const data = body.subarray(offset, offset + max)
      return { data, bytes: data.length, version: path === '/child.jsonl' ? childStamp : '1', size: body.length }
    },
  }
  const logs = new Map<string, LogCursor>()
  // 第一轮：父子都读通，主对话算做完。
  const first = await pollMonitor(bridge as never, logs, now)
  expect(finishedSessions(first.sessions, new Set(), 0, now, undefined, first.failedSessionIds)).toHaveLength(1)
  // 第二轮：子任务追加后本轮读取失败，子任务仍留着旧 completion，但主对话各处均不能算做完。
  childBody = Buffer.from(childInitial + codexRow(now - 5 * MIN, { type: 'event_msg', payload: { type: 'task_started' } }))
  childStamp = '2'
  failChild = true
  const failedSnap = await pollMonitor(bridge as never, logs, now)
  const mainId = failedSnap.sessions.find(item => !item.parentId)!.id
  const childId = failedSnap.sessions.find(item => item.parentId === mainId)!.id
  expect(failedSnap.failedSessionIds).toContain(childId)
  expect(finishedSessions(failedSnap.sessions, new Set(), 0, now, undefined, failedSnap.failedSessionIds), '通知').toEqual([])
  expect(awayItems([{ from: now - 60 * MIN, to: now }], failedSnap.sessions, [], [], new Map(), [], now, failedSnap.failedSessionIds), '离开汇总').toEqual([])
  const prog = progressRows({
    now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [],
    sessions: failedSnap.sessions, catalog: failedSnap.sessions, running: [], waiting: [], issues: [],
    failedSessionIds: failedSnap.failedSessionIds,
  })
  expect(prog.done, '进度 done').toEqual([])
  expect(prog.active.map(item => item.session.id), '进度 active').toContain(mainId)
  const view = mount(failedSnap)
  expect(view.container.querySelector(`[data-resting-session="${mainId}"]`)!.textContent, '调度中心').not.toContain('做完')
  cleanup()
  // 第三轮：子任务写完新完成记录且恢复读通，主对话重新算做完。
  childBody = Buffer.from(childInitial + codexRow(now - 5 * MIN, { type: 'event_msg', payload: { type: 'task_started' } })
    + codexRow(now - 4 * MIN, { type: 'event_msg', payload: { type: 'task_complete' } }))
  childStamp = '3'
  failChild = false
  const recovered = await pollMonitor(bridge as never, logs, now)
  expect(recovered.failedSessionIds).toEqual([])
  expect(finishedSessions(recovered.sessions, new Set(), 0, now, undefined, recovered.failedSessionIds)).toHaveLength(1)
})

it('收口 4：上一轮完成后无单独开工记录但收到新真人文字或图片输入时清掉完成记录，同条补写重复记录不误清', () => {
  // Codex：完成后无 task_started，新文字输入清掉 completion。
  const codexNewText = readCodex([{
    id: 'new-text',
    lines: [
      codexMeta(now - 40 * MIN, '55555555-5555-4555-8555-555555555551'),
      codexRow(now - 35 * MIN, { type: 'event_msg', payload: { type: 'user_message', turn_id: 't1', message: '第一轮问题' } }),
      codexReply(now - 34 * MIN, '第一轮回答'),
      codexRow(now - 30 * MIN, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } }),
      codexRow(now - 5 * MIN, { type: 'event_msg', payload: { type: 'user_message', turn_id: 't2', message: '接着改一下' } }),
    ],
  }])[0]!
  expect(codexNewText.completion, 'Codex 新文字清掉完成').toBeUndefined()
  expect(codexNewText.openTurnStart, 'Codex 新文字重开回合').toBeDefined()

  // Codex：同一条输入（同 turn_id）在 task_complete 后补写的 response_item message 不能误清完成记录。
  const codexReplay = readCodex([{
    id: 'replay-text',
    lines: [
      codexMeta(now - 40 * MIN, '55555555-5555-4555-8555-555555555552'),
      codexRow(now - 35 * MIN, { type: 'event_msg', payload: { type: 'user_message', turn_id: 't1', message: '第一轮问题' } }),
      codexReply(now - 34 * MIN, '第一轮回答'),
      codexRow(now - 30 * MIN, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } }),
      codexRow(now - 29 * MIN, { type: 'response_item', payload: { type: 'message', role: 'user', turn_id: 't1', content: [{ type: 'input_text', text: '第一轮问题' }] } }),
    ],
  }])[0]!
  expect(codexReplay.completion, 'Codex 完成后补写重复记录不误清').toMatchObject({ at: now - 30 * MIN })

  // Codex：完成后无 task_started，新纯图片输入清掉 completion；同 turn_id 补写的纯图片不误清。
  const codexNewImg = readCodex([{
    id: 'new-img',
    lines: [
      codexMeta(now - 40 * MIN, '55555555-5555-4555-8555-555555555553'),
      codexRow(now - 35 * MIN, { type: 'event_msg', payload: { type: 'user_message', turn_id: 't1', message: '第一轮问题' } }),
      codexRow(now - 30 * MIN, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } }),
      codexRow(now - 5 * MIN, { type: 'response_item', payload: { type: 'message', role: 'user', turn_id: 't2', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] } }),
    ],
  }])[0]!
  expect(codexNewImg.completion, 'Codex 新纯图片清掉完成').toBeUndefined()

  const codexReplayImg = readCodex([{
    id: 'replay-img',
    lines: [
      codexMeta(now - 40 * MIN, '55555555-5555-4555-8555-555555555554'),
      codexRow(now - 35 * MIN, { type: 'event_msg', payload: { type: 'user_message', turn_id: 't1', message: '', images: ['a.png'] } }),
      codexRow(now - 30 * MIN, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } }),
      codexRow(now - 29 * MIN, { type: 'response_item', payload: { type: 'message', role: 'user', turn_id: 't1', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] } }),
    ],
  }])[0]!
  expect(codexReplayImg.completion, 'Codex 同 turn_id 补写纯图不误清').toMatchObject({ at: now - 30 * MIN })

  // Antigravity：完成后收到新纯图片输入清掉 completion；重放旧 step_index 不误清。
  const agRow = (at: number, value: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), cwd: '/项目', ...value }) + '\n'
  const readAg = (...lines: string[]) => {
    const draft = createDraft({ identity: '/ag', path: '/ag', product: 'antigravity' })
    ingestLines(draft, lines.join(''), now)
    return publishDrafts([draft], now).sessions[0]!
  }
  const agDone = [
    agRow(now - 30 * MIN, { source: 'USER', type: 'USER_INPUT', step_index: 1, content: [{ type: 'image', url: 'a.png' }] }),
    agRow(now - 25 * MIN, { source: 'MODEL', type: 'ASSISTANT', step_index: 2, status: 'DONE', content: '看完了' }),
  ]
  expect(readAg(...agDone).completion).toMatchObject({ at: now - 25 * MIN })
  expect(readAg(...agDone, agRow(now - 24 * MIN, { source: 'USER', type: 'USER_INPUT', step_index: 1, content: [{ type: 'image', url: 'a.png' }] })).completion, 'Antigravity 重放旧纯图不误清').toMatchObject({ at: now - 25 * MIN })
  const agNext = readAg(...agDone, agRow(now - 5 * MIN, { source: 'USER', type: 'USER_INPUT', step_index: 3, content: [{ type: 'image', url: 'b.png' }] }))
  expect(agNext.completion, 'Antigravity 新纯图清掉完成').toBeUndefined()
  expect(agNext.openTurnStart, 'Antigravity 新纯图重开回合').toBeDefined()
})

it('收口 5：后台通知后 api-request、synthetic 占位与 turn_duration 均不算做完，真实助手内容才重开，长日志分段读与完整读一致', async () => {
  const started = (at: number, id: string) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: { backgroundTaskId: id } })
  const said = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const note = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`
  const apiReq = (at: number) => row(at, { type: 'api-request' })
  const synthetic = (at: number, text = 'No response requested.') => row(at, {
    type: 'assistant',
    message: { id: 'm' + ++count, role: 'assistant', model: '<synthetic>', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  })
  const turnDur = (at: number) => row(at, { type: 'system', subtype: 'turn_duration', durationMs: 1200 })
  const base = [
    user(now - 40 * MIN, '开工'),
    started(now - 30 * MIN, 'b1'),
    said(now - 28 * MIN, '已经派出去'),
    row(now - 10 * MIN, { type: 'user', turnOrigin: 'task_notification', message: { role: 'user', content: note('b1') } }),
  ]
  for (const [label, tail] of [
    ['仅 api-request', [apiReq(now - 9 * MIN)]],
    ['仅 synthetic 其他占位文', [synthetic(now - 9 * MIN, '')]],
    ['仅 turn_duration', [turnDur(now - 9 * MIN)]],
    ['依次出现三者', [apiReq(now - 9 * MIN), synthetic(now - 8 * MIN), turnDur(now - 7 * MIN)]],
  ] as const) {
    const res = read(...base, ...tail)
    expect(res.completion, label).toBeUndefined()
    expect(res.backgroundPending, label).toBe(true)
    expect(finishedSessions([res], new Set(), 0, now), label).toEqual([])
  }
  // 真实助手内容（思考、工具调用、文字）出现后才重开回合，随后结束才算做完。
  for (const [label, real] of [
    ['真实文字回复', [said(now - 5 * MIN, '后台任务已完成')]],
    ['真实思考再收尾', [row(now - 6 * MIN, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', model: 'claude-opus', content: [{ type: 'thinking', thinking: '检查结果' }] } }), turnDur(now - 5 * MIN)]],
    ['真实工具调用再收尾', [row(now - 6 * MIN, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', model: 'claude-opus', content: [{ type: 'tool_use', id: 'tu' + count, name: 'Read', input: { file_path: '/项目/a.ts' } }] } }), turnDur(now - 5 * MIN)]],
  ] as const) {
    const res = read(...base, apiReq(now - 9 * MIN), synthetic(now - 8 * MIN), turnDur(now - 7 * MIN), ...real)
    expect(res.completion, label).toMatchObject({ at: now - 5 * MIN })
    expect(res.backgroundPending, label).toBeUndefined()
  }
  // 长日志分段读（后台启动与助手停下落在中段，通知+api-request+synthetic+turn_duration 在尾窗）：与完整读一致。
  const filler = Array.from({ length: 1900 }, (_, i) => row(now - 50 * MIN + i, { type: 'progress', data: '字'.repeat(400) }))
  const longLines = [
    user(now - 60 * MIN, '开工'),
    ...filler.slice(0, 400),
    started(now - 35 * MIN, 'b-long'),
    said(now - 34 * MIN, '先等后台'),
    ...filler.slice(400),
    row(now - 10 * MIN, { type: 'user', turnOrigin: 'task_notification', message: { role: 'user', content: note('b-long') } }),
    apiReq(now - 9 * MIN),
    synthetic(now - 8 * MIN),
    turnDur(now - 7 * MIN),
  ]
  const full = read(...longLines)
  expect(full.completion, '长日志完整读').toBeUndefined()
  expect(full.backgroundPending, '长日志完整读 pending').toBe(true)
  const body = Buffer.from(longLines.join(''))
  const file = { path: '/long-bg.jsonl', product: 'claude' as const, identity: 'long-bg', size: body.length, stamp: '1' }
  const bridge = { files: async () => [file], readText: async () => null, read: async (_: string, offset: number, max: number) => {
    const data = body.subarray(offset, offset + max)
    return { data, bytes: data.length, version: '1', size: body.length }
  } }
  const logs = new Map<string, LogCursor>()
  let snap = await pollMonitor(bridge as never, logs, now)
  for (let i = 0; i < 24 && logs.get(file.path)?.middle; i++) snap = await pollMonitor(bridge as never, logs, now)
  expect(snap.sessions[0]!.completion, '长日志分段读').toBeUndefined()
  expect(snap.sessions[0]!.backgroundPending, '长日志分段读 pending').toBe(true)
})

it('收口 6：observeBackground 严格校验整条消息边界与顶层字段，拒绝嵌套、杂项和 result 示例，仅 user 允许尾随 system-reminder', () => {
  const started = (at: number, id: string) => row(at, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] }, toolUseResult: { backgroundTaskId: id } })
  const said = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const base = [user(now - 30 * MIN, '开工'), started(now - 20 * MIN, 'b1'), said(now - 18 * MIN, '等着')]
  const validNote = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'
  const reminder = '<system-reminder>请总结结果</system-reminder>'

  // 以下全部应被拒绝（不解除 b1，助手下一句仍不算做完）。
  const rejected: [string, string][] = [
    ['result 子标签里出现的示例', row(now - 10 * MIN, {
      type: 'user', turnOrigin: 'task_notification',
      message: { role: 'user', content: '<task-notification><result><task-id>b1</task-id><status>completed</status></result><task-id>b1</task-id><status>running</status></task-notification>' },
    })],
    ['只有 result 里的示例没有顶层字段', row(now - 10 * MIN, {
      type: 'queue-operation', operation: 'enqueue',
      content: '<task-notification><result><task-id>b1</task-id><status>completed</status></result></task-notification>',
    })],
    ['块内再套开标签', row(now - 10 * MIN, {
      type: 'user', turnOrigin: 'task_notification',
      message: { role: 'user', content: '<task-notification><task-id>b1</task-id><status>completed</status><task-notification><task-id>b2</task-id></task-notification></task-notification>' },
    })],
    ['多个内容块中夹杂普通文字', row(now - 10 * MIN, {
      type: 'user', turnOrigin: 'task_notification',
      message: { role: 'user', content: [{ type: 'text', text: validNote }, { type: 'text', text: '顺便再改一下' }] },
    })],
    ['attachment 夹杂多余文字', row(now - 10 * MIN, {
      type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: validNote + '\n额外文字' },
    })],
    ['queue-operation 尾随 system-reminder 不放行', row(now - 10 * MIN, {
      type: 'queue-operation', operation: 'enqueue',
      content: validNote + '\n' + reminder,
    })],
    ['attachment 尾随 system-reminder 不放行', row(now - 10 * MIN, {
      type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: validNote + '\n' + reminder },
    })],
  ]
  for (const [label, line] of rejected) {
    const after = read(...base, line, said(now - 5 * MIN, '继续'))
    expect(after.completion, label).toBeUndefined()
    expect(after.background, label).toBe(true)
  }

  // user 类真通知允许多个内容块合起来校验并尾随 system-reminder。
  const userWithReminder = read(
    ...base,
    row(now - 10 * MIN, {
      type: 'user', turnOrigin: 'task_notification',
      message: { role: 'user', content: [{ type: 'text', text: validNote }, { type: 'text', text: reminder }] },
    }),
    said(now - 5 * MIN, '已汇总'),
  )
  expect(userWithReminder.background).toBeUndefined()
  expect(userWithReminder.completion).toMatchObject({ at: now - 5 * MIN })
})

it('收口 7：清单未走完或 backgroundPending 时，通知、离开汇总、进度、调度中心统一不算做完', () => {
  const withPlan = session('有清单', { plan, ...finished(now - 5 * MIN) })
  const withBgPending = session('等后台超时', { backgroundPending: true, ...finished(now - 5 * MIN) })
  for (const [label, item] of [['清单未走完', withPlan], ['backgroundPending', withBgPending]] as const) {
    expect(finishedSessions([item], new Set(), 0, now), label + ' 通知').toEqual([])
    expect(awayItems([{ from: now - 30 * MIN, to: now }], [item], [], [], new Map(), [], now), label + ' 离开汇总').toEqual([])
    const prog = progressRows({
      now, today: new Date(now).setHours(0, 0, 0, 0), waitingMessages: new Map(), tasks: [],
      sessions: [item], catalog: [item], running: [], waiting: [], issues: [],
    })
    expect(prog.done, label + ' 进度 done').toEqual([])
    const view = mount({ running: 0, sessions: [item] })
    const rowText = view.container.querySelector(`[data-resting-session="${item.id}"]`)!.textContent ?? ''
    expect(rowText, label + ' 调度中心不写做完').not.toContain('做完')
    expect(rowText, label + ' 调度中心写停下').toContain('停下')
    cleanup()
  }
})

it('收口 8：两小时显示期限按未回来后台任务的最晚启动时间算，没记时间按停下时间算', () => {
  const started = (at: number | undefined, id: string) => {
    const raw: Record<string, unknown> = {
      uuid: 'u' + ++count, sessionId: 's', cwd: '/项目', entrypoint: 'claude-desktop',
      type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + ++count, content: '已在后台运行' }] },
      toolUseResult: { backgroundTaskId: id },
    }
    if (at !== undefined) raw.timestamp = new Date(at).toISOString()
    return JSON.stringify(raw) + '\n'
  }
  const said = (at: number, text: string) => row(at, { type: 'assistant', message: { id: 'm' + ++count, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  // 例：任务启动 130 分钟、助手 3 分钟前才停下 → 显示「停着」，不是「在等后台的活」。
  const expired = read(user(now - 140 * MIN, '开工'), started(now - 130 * MIN, 'old'), said(now - 3 * MIN, '先停一下'))
  expect(expired.background, '启动超两小时不再标 background').toBeUndefined()
  expect(expired.backgroundPending, '仍算未完成').toBe(true)
  expect(expired.completion).toBeUndefined()
  const view = mount({ running: 0, sessions: [expired] })
  const text = within(view.container.querySelector('[data-monitor-region="progress"]')!).getByText('开工').closest('button')!.textContent ?? ''
  expect(text).toContain('停着')
  expect(text).not.toContain('在等后台的活')
  cleanup()

  // 多个后台任务未回来：取最晚启动的（30 分钟前启动仍在两小时内）。
  const multi = read(
    user(now - 140 * MIN, '多任务'),
    started(now - 130 * MIN, 'old'),
    started(now - 30 * MIN, 'fresh'),
    said(now - 3 * MIN, '先停一下'),
  )
  expect(multi.background, '最晚启动任务未超两小时仍显示在等后台').toBe(true)
  // 较新的回来后，只剩 130 分钟前启动的任务 → 变为「停着」。
  const afterFreshDone = read(
    user(now - 140 * MIN, '多任务'),
    started(now - 130 * MIN, 'old'),
    started(now - 30 * MIN, 'fresh'),
    said(now - 3 * MIN, '先停一下'),
    row(now - 2 * MIN, { type: 'queue-operation', operation: 'enqueue', content: '<task-notification><task-id>fresh</task-id><status>completed</status></task-notification>' }),
  )
  expect(afterFreshDone.background, '仅剩超两小时的旧任务时改为停着').toBeUndefined()
  expect(afterFreshDone.backgroundPending).toBe(true)

  // 没记启动时间时，按停下时间算两小时。
  const untimed = read(user(now - 140 * MIN, '无时间'), started(undefined, 'no-time'), said(now - 3 * MIN, '刚停下'))
  expect(untimed.background, '无启动时间按停下时间算仍在两小时内').toBe(true)
})
