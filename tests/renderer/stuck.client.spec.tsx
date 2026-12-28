// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { nextStep, nextStepResult } from '../fixtures/claude-next-step.ts'
import { decisionContent, questionOptions } from '../../src/shared/chat-decision.ts'
import { formatLocalClock, stoppedDecisionText } from '../../src/shared/failure-text.ts'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { dismiss, failurePoint } from '../../src/renderer/workbench/monitor/dismissed.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChatBlockReason, ChatBridge, ChatSendResult, ChatTarget, ChatTask } from '../../src/shared/chat.ts'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorConversation, MonitorMessage, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { chatSessions, mergedOutput, MAX_SHOWN, nativePoints, nextChatExpiry, RECENT_CHAT_MS, recentOutput, recentSessions, sessionIssues, sessionRequests, shownSessions, stuckPoints } from '../../src/renderer/workbench/monitor/stuck.ts'

// jsdom has no SubtleCrypto. Use the platform SHA-256 for the same on-click contract.
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: {
    digest: async (_algorithm: string, input: Uint8Array) => Uint8Array.from(createHash('sha256').update(input).digest()).buffer,
  } })
})
const now = 1_800_000_000_000
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const message = (id: string, text: string, at: number, role: MonitorMessage['role'] = 'assistant'): MonitorMessage => ({ id, text, at, role })
const session = (id: string, agent: MonitorSession['agent'], at: number): MonitorSession =>
  ({ id, agent, surface: 'cli', status: 'done', title: id, cwd: '/projects/' + id, startedAt: at, prompt: '', files: [], steps: [] })
const view = (id: string, ...messages: MonitorMessage[]): MonitorConversation => ({ sessionId: id, limited: false, messages })
const snapshot: MonitorSnapshot = {
  sessions: [session('build', 'codex', now - 32_000), session('notes', 'claude', now - 44_000), session('old', 'codex', now - 300_000)],
  running: 0, conversations: {
    build: view('build', message('q', '核对重试设置', now - 150_000, 'user'), message('a', '重试 3 次还是 5 次？', now - 60_000)),
    notes: view('notes', message('q', '整理文档', now - 190_000, 'user'), message('a', '要补上示例吗？', now - 130_000)),
    old: view('old', message('q', '旧会话', now - 300_000)),
  },
}
function fakeChat(reason?: ChatBlockReason) {
  let publish = (_task: ChatTask) => {}
  const send = vi.fn<ChatBridge['send']>()
  const state = vi.fn<ChatBridge['state']>(async id => {
    const targets = (Array.isArray(id) ? id : []).map((key): ChatTarget => ({
      sessionId: key, agent: key === 'notes' ? 'claude' : 'codex', canResume: !reason, ...(reason && { reason }),
    }))
    return { agents: [], tasks: [], targets }
  })
  const bridge: ChatBridge = { state, send, subscribe(cb) { publish = cb; return () => {} } }
  const task = (phase: ChatTask['phase']): ChatTask => ({ ...send.mock.lastCall![0], taskId: 'test', agent: 'codex', phase, startedAt: now })
  return { bridge, state, send, task, push(phase: ChatTask['phase'], extra: Partial<ChatTask> = {}) { act(() => publish({ ...task(phase), ...extra })) } }
}
async function mount(chat: ChatBridge, data = snapshot, openSession = vi.fn(async () => ({ ok: true as const }))) {
  const props = (s: MonitorSnapshot) => <WorkbenchShell t={t} chatBridge={chat} openSession={openSession} useMonitor={select => select(s)}
    useActivity={select => select({ steps: [], files: [], trace: [], file: null, failed: false, sending: false })}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
  const shell = render(props(data))
  await act(async () => {})
  const toggle = shell.container.querySelector<HTMLElement>('[data-monitor-region="stuck"] > button[aria-expanded="false"]')
  if (toggle) await act(async () => fireEvent.click(toggle))
  return { ...shell, deck: () => within(shell.getByRole('region', { name: '等你处理' })),
    filter: (name: RegExp) => within(shell.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name }),
    update: (s: MonitorSnapshot) => shell.rerender(props(s)) }
}
afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); vi.restoreAllMocks() })

it('只提取能原样发送的明确二选一', () => {
  expect(questionOptions('建议提高重试上限。用 3 次还是 5 次？')).toEqual(['3 次', '5 次'])
  expect(questionOptions('选「保留草稿」还是「直接发布」？')).toEqual(['保留草稿', '直接发布'])
  for (const question of ['今天还是明天？', '3 次还是 5 分钟？', '2 次、3 次还是 5 次？', '2 次或 3 次还是 5 次？',
    '3 次还是 3 次？', '3 次还是 5 次还是 7 次？', '先上吗？重试 3 次还是 5 次？', '3–4 次还是 5 次？']) {
    expect(questionOptions(question)).toEqual([])
  }
})

it('原生多选和单选保留标签，同回合文字不重复提醒', () => {
  for (const multiSelect of [true, false]) {
    const draft = createDraft({ identity: '/fixture.jsonl', product: 'claude', path: '/fixture.jsonl' })
    ingestLines(draft, JSON.stringify({ type: 'assistant', timestamp: now, uuid: 'line',
      message: { content: [{ type: 'text', text: '要怎么发布？' }, { type: 'tool_use', id: 'ask', name: 'AskUserQuestion',
        input: { questions: [{ question: '选择发布方式', multiSelect, options: [{ label: '手动' }, { label: '定时' }] }] } }] } }), now)
    const s = publishDrafts([draft], now).sessions[0]!
    const tool: MonitorMessage = { id: 'ask-row', callId: 'ask', kind: 'call', role: 'tool', at: now, text: '完整参数' }
    const points = stuckPoints([s], new Map([[s.id, s.decisionMessage!]]), new Map(), [], { [s.id]: view(s.id, tool) })
    expect(points).toHaveLength(1)
    expect(points[0]).toMatchObject({ kind: 'native', messageId: 'ask-row', native: { kind: 'question', questions: [{ question: '选择发布方式', multiSelect, options: [{ label: '手动' }, { label: '定时' }] }] } })
    expect(points[0]?.options).toBeUndefined()
  }
})

it('Claude 下一步显示题干和标签，只能跳回原会话', async () => {
  const draft = createDraft({ identity: '颜色', product: 'claude', path: '/palette' })
  ingestLines(draft, JSON.stringify({ timestamp: now, type: 'assistant', message: { content: [
    nextStep('色板', { ask: '选择主色', recap: '这是小结', actions: [{ label: '蓝色' }, { action: 'open' }] }),
  ] } }), now)
  ingestLines(draft, JSON.stringify(nextStepResult('色板')), now)
  const service = fakeChat(), open = vi.fn(async () => ({ ok: true as const }))
  const shell = await mount(service.bridge, publishDrafts([draft], now), open)
  const card = within(shell.deck().getByText('选择主色').closest('article')!)
  expect(card.getByText('蓝色')).toBeTruthy()
  expect(card.queryByText('这是小结')).toBeNull()
  expect(card.getAllByRole('button').map(b => b.textContent)).toEqual(['回到原会话', zh['deck.dismiss']])
  await act(async () => fireEvent.click(card.getByRole('button', { name: '回到原会话' })))
  expect(open).toHaveBeenCalledExactlyOnceWith(draft.id, 'approval:颜色:question:byte:0:0')
  expect(service.send).not.toHaveBeenCalled()
})

const chatAt = (id: string, minutes: number, extra: Partial<MonitorSession> = {}): MonitorSession => ({ ...snapshot.sessions[0]!, id, agent: 'codex', parentId: undefined, surface: 'cli', lastRecordedAt: now - minutes * 60_000, ...extra } as MonitorSession)

it('只读最近半小时有动静的会话，都没有时读最近的一个，单独看一家时带上更早的', () => {
  const list = [chatAt('上午', 370), chatAt('刚说完', 1, { agent: 'claude' }), chatAt('快到点', 29), chatAt('一小时前', 60, { agent: 'antigravity' }),
    chatAt('子', 0, { parentId: '刚说完', surface: 'subagent' })]
  const ids = (agent: Parameters<typeof shownSessions>[2], at = now) => shownSessions(chatSessions(list, agent), at, agent).map(session => session.id)
  expect(ids('all')).toEqual(['刚说完', '快到点', '一小时前'])
  expect(nextChatExpiry(list, now)).toBe(now + 60_000)
  // 不够三个时补到三个，好挑出最近真正说过话的那个。
  expect(ids('all', now + 40 * 60_000)).toEqual(['刚说完', '快到点', '一小时前'])
  expect(shownSessions([], now, 'all')).toEqual([])
  expect(ids('codex')).toEqual(['快到点', '上午'])
  expect(ids('antigravity')).toEqual(['一小时前'])
  expect(shownSessions(Array.from({ length: 60 }, (_, index) => chatAt('会话' + index, index / 4)), now, 'all')).toHaveLength(MAX_SHOWN)
})

it('时间线按每条消息自己的时间截半小时，同一会话更早的话不带出来；都没说话时留最近的会话', () => {
  const minute = 60_000
  const rows = mergedOutput([view('甲', message('甲上午', '一', now - 370 * minute), message('甲刚才', '二', now - 5 * minute)),
    view('乙', message('乙早', '三', now - 40 * minute), message('乙新', '四', now - 3 * minute)), view('丙', message('丙', '五', now - 60 * minute))])
  const ids = (since: number) => recentOutput(rows, since).map(row => decodeURIComponent(row.id))
  expect(ids(now - RECENT_CHAT_MS)).toEqual(['甲#甲刚才', '乙#乙新'])
  expect(recentOutput(rows, now).map(row => row.sessionId)).toEqual(['乙', '乙'])
  expect(recentOutput([], now)).toEqual([])
  // 只在动手、没说话的会话不列工具行；没人说话时也挑说过话的会话。
  const tool = (at: number): MonitorMessage => ({ ...message('步骤', '读取', at, 'tool'), kind: 'call', callId: '步骤' })
  const busy = mergedOutput([view('丁', message('丁早', '六', now - 60 * minute), tool(now - minute)), view('戊', message('戊', '七', now - 31 * minute))])
  expect(new Set(recentOutput(busy, now - RECENT_CHAT_MS).map(row => row.sessionId))).toEqual(new Set(['戊']))
  // 往下翻着看保底的会话时，来了新消息，屏幕上的都还在。
  const shownRows = new Set(recentOutput(rows, now).map(row => row.id))
  const later = mergedOutput([view('乙', message('乙早', '三', now - 40 * minute), message('乙新', '四', now - 3 * minute), message('乙再说', '八', now + 1))])
  expect(recentOutput(later, now, shownRows).map(row => row.sessionId)).toHaveLength(3)
})

it('按最后活动取每家一个会话，同名工具调用先在各自会话折叠再混排', () => {
  const [a, b, old] = snapshot.sessions
  expect(recentSessions([a!, b!, { ...old!, lastRecordedAt: now }]).map(s => s.id)).toEqual(['old', 'notes'])
  const tool = (kind: 'call' | 'result', at: number): MonitorMessage => ({ ...message(kind, kind, at, 'tool'), kind, callId: 'shared' })
  const rows = mergedOutput([view('A', tool('call', 1), tool('result', 6)), view('B', tool('call', 2), tool('result', 4))])
  expect(rows.map(row => [row.sessionId, row.order])).toEqual([['B', 4], ['A', 6]])
  expect(new Set(rows.map(row => row.id)).size).toBe(2)
})

it('全部视图的晚到工具及回执始终跟随本会话原消息', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const tools: MonitorMessage = { ...message('tool', '读取', now - 60 + 12, 'tool'), kind: 'call', callId: '文件' }
  const receipt = message('receipt', '```agent-autoloop\n{"ask":[]}\n```', now - 60 + 11)
  const a = [message('msg', '正在读取', now - 60 + 10), receipt, tools]
  const data = { ...snapshot, conversations: { build: view('build', ...a), notes: view('notes', message('msg', '另一会话', now - 60 + 11)) } }
  const shell = await mount(fakeChat().bridge, data)
  const ids = () => [...shell.getByRole('log').children].map(el => el.getAttribute('data-stream-id'))
  expect.soft(ids()).toEqual(['notes#msg', 'build#msg', 'build#tool'])
  const result: MonitorMessage = { ...tools, id: 'result', kind: 'result', at: now - 60 + 14 }
  shell.update({ ...data, conversations: { ...data.conversations, build: view('build', ...a, message('later', '稍后补充', now - 60 + 13), result) } })
  expect(ids()).toEqual(['build#later', 'notes#msg', 'build#msg', 'build#tool'])
})

it('单独看一家翻到前几天说的话时写明哪一天，今天的只写时间', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const day = 86_400_000
  const shell = await mount(fakeChat().bridge, { running: 0, sessions: [session('今', 'codex', now), session('昨', 'codex', now - day), session('前', 'codex', now - 3 * day)], conversations: {
    今: view('今', message('a', '今天说的', now - 1000)), 昨: view('昨', message('a', '昨天说的', now - day)), 前: view('前', message('a', '前几天说的', now - 3 * day)) } })
  fireEvent.click(shell.filter(/^Codex/u)!)
  const times = [...shell.getByRole('log').querySelectorAll('time')].map(el => el.textContent)
  expect(times).toEqual([expect.stringMatching(/^\d\d:\d\d:\d\d$/u), expect.stringMatching(/^昨天 \d\d:\d\d$/u), expect.stringMatching(/^\d+\/\d+ \d\d:\d\d$/u)])
})

it('同名消息按时间混排，按来源筛选，卡片和停点跟着切换', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const shell = await mount(fakeChat().bridge)
  const log = shell.getByRole('log')
  expect([...log.children].map(row => row.getAttribute('data-stream-id'))).toEqual(['build#a', 'notes#a', 'build#q', 'notes#q', 'old#q'])
  expect(log.querySelector('[data-stream-id="notes#a"] header')?.textContent).toMatch(/notes.*Claude Code.*等你处理/u)
  expect(shell.deck().getByText('已等 1 分钟')).toBeTruthy()
  fireEvent.click(within(shell.deck().getByText('重试 3 次还是 5 次？').closest('article')!).getByRole('button', { name: '展开原文' }))
  expect(shell.deck().getAllByText('重试 3 次还是 5 次？')).toHaveLength(2)
  expect(shell.deck().getByText('要补上示例吗？')).toBeTruthy()
  fireEvent.click(shell.filter(/^Claude Code 1/u))
  expect([...log.children].map(row => row.getAttribute('data-stream-id'))).toEqual(['notes#a', 'notes#q'])
  fireEvent.click(shell.deck().getByRole('button', { name: '其他助手还有 1 件等你处理 · 看全部' }))
  expect(shell.filter(/^全部 2/u).getAttribute('aria-pressed')).toBe('true')
})

it('发送所点选项后下一张顶上来，已送达后保留状态，旧 IPC 返回不能倒退', async () => {
  const service = fakeChat()
  const pending = Promise.withResolvers<ChatSendResult>()
  service.send.mockReturnValue(pending.promise)
  const shell = await mount(service.bridge)
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '5 次' })))
  expect(service.send.mock.calls[0]?.[0]).toEqual({ requestId: expect.any(String), mode: 'resume', sessionId: 'build', decision: { kind: 'question', id: 'a', at: now - 60_000, digest: createHash('sha256').update(decisionContent('重试 3 次还是 5 次？', ['3 次', '5 次'])).digest('hex') }, choice: 1 })
  expect(shell.deck().getByText(zh['chat.starting'])).toBeTruthy()
  expect(shell.deck().getByText('要补上示例吗？')).toBeTruthy()
  service.push('sent')
  await act(async () => pending.resolve({ ok: true, task: service.task('starting') }))
  expect(shell.deck().getByText('已发送，等它继续')).toBeTruthy()
  service.push('done')
  expect(shell.filter(/^全部 1/u)).toBeTruthy()
  expect(service.send).toHaveBeenCalledTimes(1)
})

it('失败显示原因，重试发送新请求，结果不明后重开也不会再发', async () => {
  const service = fakeChat()
  service.send.mockResolvedValueOnce({ ok: false, error: 'quota' }).mockRejectedValueOnce(new Error('IPC interrupted'))
  const shell = await mount(service.bridge)
  await act(async () => fireEvent.click(shell.filter(/^Claude Code/u)))
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '继续' })))
  expect(shell.deck().getByRole('alert').textContent).toContain(zh['chat.error.quota'])
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '继续' })))
  expect(service.send.mock.calls.map(([v]) => [v.sessionId, v.choice])).toEqual([['notes', 'continue'], ['notes', 'continue']])
  expect(service.send.mock.calls[0]?.[0].requestId).not.toEqual(service.send.mock.calls[1]?.[0].requestId)
  expect(shell.deck().getByText(zh['chat.phase.unknown'])).toBeTruthy()
  shell.unmount()
  const reopened = await mount(service.bridge)
  fireEvent.click(reopened.filter(/^Claude Code/u))
  expect(reopened.deck().getByText(zh['chat.phase.unknown'])).toBeTruthy()
  expect(reopened.deck().queryByRole('button', { name: '继续' })).toBeNull()
  expect(service.send).toHaveBeenCalledTimes(2)
})

it.each(['running', 'open-elsewhere', 'subagent', 'missing', 'unknown', 'read-only'] as const)('占用或阻塞 %s 时显示实际助手与原因', async reason => {
  const service = fakeChat(reason)
  const agent = reason === 'read-only' ? 'antigravity' : 'claude'
  const open = vi.fn(async () => ({ ok: true as const }))
  const shell = await mount(service.bridge, { ...snapshot, sessions: [session('notes', agent, now)] }, open)
  const elsewhere = ['read-only', 'running', 'open-elsewhere'].includes(reason)
  // 在别处开着的会话给跳转按钮，不留点不动的「继续」。
  if (elsewhere) expect(shell.deck().queryByRole('button', { name: '继续' })).toBeNull()
  const button = shell.deck().getByRole('button', { name: !elsewhere ? '继续' : agent === 'claude' ? '回到原会话' : '打开 Antigravity' }) as HTMLButtonElement
  expect(button.disabled).toBe(!elsewhere)
  expect(shell.deck().getByText(elsewhere
    ? t('chat.elsewhere', { name: agent === 'claude' ? 'Claude Code' : 'Antigravity' }) : t(`chat.block.${reason}`))).toBeTruthy()
  await act(async () => fireEvent.click(button))
  expect(open.mock.calls).toEqual(elsewhere ? [['notes']] : [])
  expect(service.send).not.toHaveBeenCalled()
})

it('点「不用处理」后卡片和计数一起消失并记在本机，同一会话的新问题照常提醒', async () => {
  const asked = (id: string, text: string) => ({ ...session('不用处理', 'antigravity', now), decisionMessage: message(id, text, now) })
  const data = (s: MonitorSession) => ({ running: 0, sessions: [s], conversations: {} })
  const shell = await mount(fakeChat().bridge, data(asked('旧', '先改哪个？')))
  const count = () => shell.container.querySelector('summary')?.textContent
  expect(count()).toContain('1')
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: zh['deck.dismiss'] })))
  expect(shell.container.querySelector('article[data-kind]')).toBeNull()
  expect(count() ?? '').not.toContain('1')
  expect(listed([asked('旧', '先改哪个？')])).toEqual([])
  expect(JSON.parse(localStorage.getItem('dsh-monitor-dismissed')!)).toHaveLength(1)
  shell.update(data(asked('新', '还要继续吗？')))
  expect(shell.container.querySelectorAll('article[data-kind]')).toHaveLength(1)
})

it('「不用处理」按原位置、时间和题干认题：日志改写不复活旧题，原位换题照常提醒', () => {
  const asked = (rewrites: number, text: string, at: number | null = now) => listed([{ ...session('改写', 'claude', now),
    decisionMessage: { ...message('', text, now), at, id: `1:2:${rewrites}:assistant:byte:40:0` } }])
  dismiss(asked(0, '现在发布吗？')[0]!)
  expect(asked(0, '现在发布吗？')).toEqual([])
  expect(asked(3, '现在发布吗？')).toEqual([])
  expect(asked(0, '现在发布吗？', null)).toEqual([])
  expect(asked(0, '现在回退吗？')).toHaveLength(1)
  expect(asked(0, '现在发布吗？', now + 1000)).toHaveLength(1)
  const native = (label: string) => nativePoints([{ ...session('原生', 'claude', now), attentions: [{ id: 'approval:1:2:0:question:byte:9:0', kind: 'approval', at: now,
    native: { kind: 'question', questions: [{ question: '选哪个？', header: '', multiSelect: false, options: [{ label, description: '' }] }] } }] }], {}, now)
  dismiss(native('甲')[0]!)
  expect(native('甲')).toEqual([])
  expect(native('乙')).toHaveLength(1)
})

it('只有回合结束后才把普通问句列为卡点，下一轮提问可以再次处理', async () => {
  const s = snapshot.sessions[0]!
  const unfinished = { ...s, openTurnStart: 0 }
  const shell = await mount(fakeChat().bridge, { ...snapshot, sessions: [unfinished] })
  expect(shell.queryByRole('region', { name: '等你处理' })).toBeNull()
  shell.update({ ...snapshot, sessions: [s] })
  expect(shell.deck().getByText('等你回答')).toBeTruthy()
  const body = view(s.id, ...snapshot.conversations![s.id]!.messages, message('later', '这样就完成了。', now))
  shell.update({ ...snapshot, sessions: [s], conversations: { [s.id]: body } })
  expect(shell.queryByRole('region', { name: '等你处理' })).toBeNull()
  shell.update({ ...snapshot, sessions: [s], conversations: { [s.id]: view(s.id, ...body.messages, message('next', '需要存档吗？', now + 1)) } })
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: /展开/u })))
  expect(shell.deck().getByText('需要存档吗？')).toBeTruthy()
})

it('主进程推送结果不明时，迟到的送达回执不能覆盖终态', async () => {
  const service = fakeChat()
  const pending = Promise.withResolvers<ChatSendResult>()
  service.send.mockReturnValue(pending.promise)
  const shell = await mount(service.bridge)
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '3 次' })))
  service.push('unknown')
  await act(async () => pending.resolve({ ok: true, task: service.task('sent') }))
  expect(shell.deck().getByText(zh['chat.phase.unknown'])).toBeTruthy()
  expect(service.send).toHaveBeenCalledTimes(1)
})

it('数字选项保持原有符号、小数与空格，无法完整识别的数值不给按钮', () => {
  expect(questionOptions('时间偏移设为 −3 秒还是 5 秒？')).toEqual(['−3 秒', '5 秒'])
  expect(questionOptions('时间偏移设为 +1.25秒 还是 -0.5 秒？')).toEqual(['+1.25秒', '-0.5 秒'])
  for (const left of ['负3', '＋3', '–3', '− 3', '1,003', '.3', '3/4', '1e3', '2-3', '零下3', '不超过3']) {
    expect(questionOptions('偏移设为 ' + left + ' 秒还是 5 秒？')).toEqual([])
  }
})

function listed(sessions: MonitorSession[]) {
  const requests = sessionRequests(sessions, {}, [])
  return stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {})
}

it('同一日志快照跨过 24 小时后，回合末提问和批准一起退出卡组、来源计数和停点标记', async () => {
  const at = now - 24 * 60 * 60_000
  const m = message('question', '要发布吗？', at)
  const a = { ...session('a', 'antigravity', at), decisionMessage: m, lastRecordedAt: now }
  const b = { ...session('b', 'claude', at), attentions: [{ id: 'approval:ask', kind: 'approval' as const, at }], lastRecordedAt: now }
  const data = { sessions: [a, b], running: 0, conversations: {
    a: view('a', m), b: view('b', { id: 'tool', kind: 'call' as const, callId: 'ask', role: 'tool' as const, text: '批准', at }),
  } }
  const shell = await mount(fakeChat().bridge, data)
  expect(shell.filter(/^全部 2/u)).toBeTruthy()
  expect(shell.filter(/^Antigravity 1/u)).toBeTruthy()
  expect(shell.filter(/^Claude Code 1/u)).toBeTruthy()
  for (const source of [/^Claude Code 1/u, /^Antigravity 1/u]) {
    fireEvent.click(shell.filter(source)!)
    expect(within(shell.getByRole('log')).getAllByText('▲ 等你处理')).toHaveLength(1)
  }
  vi.mocked(Date.now).mockReturnValue(now + 1)
  shell.update(data)
  expect(shell.queryByRole('region', { name: '等你处理' })).toBeNull()
  expect(shell.container.querySelectorAll('[aria-label$="件等你处理"]')).toHaveLength(0)
  expect(within(shell.getByRole('log')).queryByText('▲ 等你处理')).toBeNull()
  expect(within(shell.getByRole('log')).getByText('要发布吗？')).toBeTruthy()
})

it.each(['\n', '\r\n'])('长提问按字数触发八行预览，短提问和短回复直接显示（换行 %j）', async newline => {
  const lines = Array.from({ length: 9 }, (_, i) => 'Question line ' + (i + 1))
  const prompt = [...lines.slice(0, 8), 'x'.repeat(4100) + ' last word'].join(newline)
  const reply = lines.map((_, i) => 'Answer ' + (i + 1)).join(newline)
  const s = session('agy', 'antigravity', now)
  const shell = await mount(fakeChat().bridge, { running: 0, sessions: [s], conversations: {
    agy: view('agy', message('short', lines.slice(0, 8).join(newline) + newline, now, 'user'),
      message('long', prompt, now + 1, 'user'), message('reply', reply, now + 2)),
  } })
  const [answer, long, short] = shell.getByRole('log').querySelectorAll('article')
  expect(short!.textContent).toContain('Question line 8')
  expect(short!.querySelector('button')).toBeNull()
  expect(answer!.textContent).toContain('Answer 9')
  expect(answer!.querySelector('button')).toBeNull()
  const toggle = within(long!).getByRole('button', { name: '展开全文' })
  const preview = lines.slice(0, 8).join(newline)
  expect(long!.querySelector('p')?.textContent).toBe(preview)
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(long!.querySelector('p')?.textContent).toBe(prompt)
  fireEvent.click(within(long!).getByRole('button', { name: '收起全文' }))
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(long!.querySelector('p')?.textContent).toBe(preview)
})

it('等待回答的长回复被其他会话顶下去后仍显示末尾问题', async () => {
  const question = message('wait', '说明。'.repeat(1500) + '\n\n要发布吗？', now - 30)
  const a = { ...session('a', 'antigravity', now - 50), decisionMessage: question }
  const b = session('b', 'codex', now - 10)
  const shell = await mount(fakeChat().bridge, { running: 0, sessions: [a, b], conversations: {
    a: view('a', question), b: view('b', message('new', '另一会话的新消息', now - 5)),
  } })
  const log = shell.getByRole('log')
  const row = log.querySelector<HTMLElement>('[data-stream-id="a#wait"]')!
  expect(log.firstElementChild).not.toBe(row)
  expect(within(row).getByText('▲ 等你处理')).toBeTruthy()
  expect(within(row).getByText('要发布吗？')).toBeTruthy()
  expect(within(row).getByRole('button', { name: '收起全文' })).toBeTruthy()
})

it('按助手和完整工作目录保留最新会话，最新会话无需回答时淘汰旧问题', () => {
  const first = { ...session('a', 'codex', now - 100), cwd: '/one/project', decisionMessage: message('a', '继续吗？', now) }
  const next = { ...first, id: 'b', startedAt: now }
  const claude = { ...first, id: 'c', agent: 'claude' as const }
  const elsewhere = { ...first, id: 'd', cwd: '/two/project' }
  expect(listed([first, claude, next, elsewhere]).map(p => p.session?.id).sort()).toEqual(['b', 'c', 'd'])
  expect(listed([first, { ...next, decisionMessage: null }])).toEqual([])
  const earlier = { ...first, attentions: [{ id: 'approval:pending', kind: 'approval' as const, at: now }] }
  expect(nativePoints([earlier, next], {}, now).map(p => p.session?.id)).toEqual(['a'])
  expect(listed([earlier, next]).map(p => [p.session?.id, p.kind])).toEqual([['a', 'native'], ['b', 'question']])
  const later = { ...next, attentions: earlier.attentions }
  expect(nativePoints([earlier, later], {}, now).map(p => p.session?.id)).toEqual(['a', 'b'])
})

it('只用首条用户消息的真实派活开头识别后台会话，忽略引用与后续消息', () => {
  const marker = 'Agent 自动化中台按规则「日报」把这件活派给你。发生了：'
  for (const [first, dispatched] of [[marker, true], ['本轮通过后台 codex exec 运行，使用本轮的浏览器。\n\n' + marker, true], ['这条提示是什么？' + marker, false], ['手工核对', false]] as const) {
    const d = createDraft({ identity: '/fixture', product: 'codex', path: '/fixture' })
    const events = [
      { type: 'user_message', message: first }, { type: 'user_message', message: marker },
      { type: 'agent_message', message: '待你处理：确认发布' }, { type: 'task_complete' },
    ]
    ingestLines(d, events.map(payload => JSON.stringify({ type: 'event_msg', timestamp: now, payload })).join('\n'), now)
    const s = publishDrafts([d], now).sessions[0]!
    expect(!!s.hubDispatched).toBe(dispatched)
    expect(listed([s])).toHaveLength(dispatched ? 0 : 1)
  }
})

it.each(['cli', 'desktop', '用户新回合'])('派活回合结束后由 %s 恢复，仅新一轮的提问进入待答', recovery => {
  const draft = createDraft({ identity: '/fixture', product: 'codex', path: '/fixture' })
  const ingest = (type: string, payload: object) => ingestLines(draft, JSON.stringify({ type, timestamp: now, payload }), now)
  const meta = (source: string, id = 'thread') => ingest('session_meta', { source, id })
  const event = (type: string, message?: string) => ingest('event_msg', { type, message })
  const points = () => listed(publishDrafts([draft], now).sessions)
  meta(recovery === '用户新回合' ? 'cli' : 'exec')
  event('user_message', 'Agent 自动化中台按规则「日报」把这件活派给你。')
  meta('desktop', 'other')
  meta('subagent')
  event('agent_message', '派活结果要发布吗？')
  event('task_complete')
  expect(points()).toEqual([])
  expect(publishDrafts([draft], now).sessions[0]?.hubDispatched).toBe(true)
  if (recovery === '用户新回合') {
    event('task_started')
    event('user_message', '我来继续检查')
  } else meta(recovery)
  expect(points()).toEqual([])
  event('agent_message', '我的新修改要发布吗？')
  event('task_complete')
  expect(points()).toMatchObject([{ kind: 'question', text: '我的新修改要发布吗？' }])
})

it.each(['claude', 'antigravity'] as const)('%s 的用户自行续问后，派活标记随上一回合结束', product => {
  const draft = createDraft({ identity: '/fixture', product, path: '/fixture' })
  const turn = (prompt: string, question: string, index: number) => {
    const records = product === 'claude' ? [
      { type: 'user', message: { content: [{ type: 'text', text: prompt }] } },
      { type: 'assistant', uuid: 'answer-' + index, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: question }] } },
    ] : [
      { type: 'USER_INPUT', source: 'USER', step_index: index, content: prompt },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: index + 1, content: question },
    ]
    ingestLines(draft, records.map(record => JSON.stringify({ ...record, timestamp: now })).join('\n'), now)
    return listed(publishDrafts([draft], now).sessions)
  }
  expect(turn('Agent 自动化中台按规则「日报」把这件活派给你。', '派活结果呢？', 0)).toEqual([])
  expect(turn('我来继续检查', '现在发布吗？', 2)).toMatchObject([{ kind: 'question', text: '现在发布吗？' }])
})

it('无人回答的批准跨过静默期，调用结果、终止或新回合清除它', () => {
  const record = (type: string, payload: object) => JSON.stringify({ type, timestamp: now, payload })
  for (const end of ['turn_aborted', 'error', 'task_complete', 'shutdown', 'task_started', 'function_call_output']) {
    const d = createDraft({ identity: '/fixture', product: 'codex', path: '/fixture' })
    ingestLines(d, record('session_meta', { id: 'thread', source: 'desktop' }), now)
    ingestLines(d, record('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'call', arguments: '{}' }), now)
    expect(listed(publishDrafts([d], now + 4 * 60_000).sessions)).toMatchObject([{ kind: 'native', callId: 'call' }])
    ingestLines(d, record(end === 'function_call_output' ? 'response_item' : 'event_msg', { type: end, call_id: 'call' }), now)
    const after = listed(publishDrafts([d], now).sessions)
    if (end === 'error') expect(after).toMatchObject([{ kind: 'stopped' }])
    else expect(after).toEqual([])
  }
})

it('Claude 工具失败后 end_turn 提问仍待回答，批准问题脱敏且含凭据的选项不提供快捷发送', () => {
  const d = createDraft({ identity: '/fixture', product: 'claude', path: '/fixture' })
  const ingest = (type: string, content: object[], stop_reason?: string) => ingestLines(d,
    JSON.stringify({ type, timestamp: now, message: { content, stop_reason } }), now)
  const secret = 'sample-private-value'
  ingest('assistant', [{ type: 'tool_use', name: 'AskUserQuestion', id: 'ask', input: {
    questions: [{ question: '{"password":"' + secret + '"}', options: [{ label: '跳过' }, { label: '{"token":"' + secret + '"}' }] }],
  } }])
  const [point] = listed(publishDrafts([d], now).sessions)
  expect(point?.text).toContain('[redacted:credential]')
  expect(point?.text).not.toContain(secret)
  expect(point?.options).toBeUndefined()
  ingest('user', [{ type: 'tool_result', tool_use_id: 'ask', content: '已选' }])
  ingest('assistant', [{ type: 'tool_use', name: 'Bash', id: 'shell', input: { command: 'false' } }])
  ingest('user', [{ type: 'tool_result', tool_use_id: 'shell', is_error: true, content: 'failed' }])
  ingest('assistant', [{ type: 'text', text: '改用手工核对吗？' }], 'end_turn')
  const [s] = publishDrafts([d], now).sessions
  expect(s?.status).toBe('done')
  expect(listed([s!])).toMatchObject([{ kind: 'question', text: '改用手工核对吗？' }])
})

it.each([
  ['unknown', { error: 'timeout' }, '不确定是否发到，去原窗口看'],
  ['cancelled', { delivered: true }, '已发出，已停止'],
] as const)('按续跑的收件记录显示 %s', async (phase, info, expected) => {
  const service = fakeChat()
  service.send.mockReturnValue(Promise.withResolvers<ChatSendResult>().promise)
  const shell = await mount(service.bridge)
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '5 次' })))
  service.push(phase, info)
  expect(shell.deck().getByText(expected)).toBeTruthy()
})

it.each([true, false])('已收件后执行失败只显示结果，重开也不能重发，已看见 sent=%s', async pushed => {
  const service = fakeChat()
  const pending = Promise.withResolvers<ChatSendResult>()
  service.send.mockReturnValue(pending.promise)
  const shell = await mount(service.bridge)
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '5 次' })))
  if (pushed) service.push('sent')
  service.push('failed', { error: 'quota', ...(pushed ? {} : { delivered: true }) })
  await act(async () => pending.resolve({ ok: true, task: service.task('starting') }))
  expect(shell.deck().getByText(/已发出但失败：额度用完了/u)).toBeTruthy()
  shell.unmount()
  const reopened = await mount(service.bridge)
  expect(reopened.deck().getByText(/已发出但失败：额度用完了/u)).toBeTruthy()
  expect(reopened.deck().queryByRole('button', { name: '5 次' })).toBeNull()
  expect(reopened.deck().queryByText(/可重试/u)).toBeNull()
  expect(service.send).toHaveBeenCalledTimes(1)
})

it('卡片从日志消失后只保留进行中状态，终态释放临时状态行', async () => {
  const service = fakeChat()
  service.send.mockReturnValue(new Promise(() => {}))
  const shell = await mount(service.bridge)
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '3 次' })))
  shell.update({ ...snapshot, conversations: { notes: snapshot.conversations!.notes! } })
  fireEvent.click(shell.deck().getByRole('button', { name: '收起', expanded: true }))
  // notes（时间更早、等得更久）排在第一，折叠条显示排第一的待处理项，同时另一条处于进行中不计入「等你处理」条数。
  expect(shell.deck().getByRole('button', { name: /还有 1 条/u })).toBeTruthy()
  shell.update({ ...snapshot, conversations: {} })
  service.push('sent')
  expect(shell.deck().getByText('已发送，等它继续')).toBeTruthy()
  service.push('done')
  expect(shell.queryByRole('region', { name: '等你处理' })).toBeNull()
})

it('同项目两张未答原生卡各自跳回，切到旧会话后显示它自己的卡', async () => {
  const issue = { kind: 'approval' as const, native: { kind: 'question' as const, questions: [] } }
  const sessions = ['A', 'B'].map((id, i) => ({ ...session(id, 'codex', now + i), cwd: '/same/project',
    steps: [{ id: 'step', at: now, status: 'done' as const, action: 'command' as const, label: id }],
    attentions: [{ ...issue, at: now - 1 + i, id: 'approval:' + id }] }))
  const open = vi.fn(async () => ({ ok: true as const }))
  const shell = await mount(fakeChat().bridge, { sessions, running: 0 }, open)
  const buttons = shell.deck().getAllByRole('button', { name: '回到原会话' })
  expect(buttons).toHaveLength(2)
  // 等得更久的 A（now - 1）默认排第一。
  await act(async () => fireEvent.click(buttons[0]!))
  expect(open).toHaveBeenCalledWith('A', 'approval:A')
  await act(async () => fireEvent.click(shell.container.querySelector<HTMLElement>('[data-workbench-trace="B:step"]')!))
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '回到原会话' })))
  expect(open).toHaveBeenLastCalledWith('B', 'approval:B')
})

it.each(['/demo/制作台', ''])('Antigravity 从记录取工作目录，只在有目录时显示项目段 %s', async cwd => {
  const d = createDraft({ identity: '/fixture', product: 'antigravity-cli', path: '/fixture' })
  ingestLines(d, JSON.stringify({ type: 'USER_INPUT', source: 'USER', timestamp: now, working_directory: cwd, content: '整理' }), now)
  const s = publishDrafts([d], now).sessions[0]!
  expect(s.cwd).toBe(cwd)
  const shell = await mount(fakeChat().bridge, { running: 0, sessions: [s], conversations: { [s.id]: view(s.id, message('a', '已整理', now)) } })
  const footer = shell.getByRole('log').querySelector('article > header')!
  expect(footer.querySelector('[data-source]')?.textContent).toBe('Antigravity')
  expect(footer.querySelector('[data-project]')?.textContent ?? '').toBe(cwd ? '制作台' : '')
  expect(footer.textContent).not.toContain('项目未知')
})

it('无 uuid 的 Claude 问句在输出行离开最新会话后仍沿用同一把结果不明锁', async () => {
  const service = fakeChat()
  service.send.mockRejectedValue(new Error('interrupted'))
  const scanned = message('notes:assistant:byte:127:0', '继续吗？', now)
  const a = { ...session('notes', 'claude', now), decisionMessage: scanned }
  const shell = await mount(service.bridge, { sessions: [a], running: 0, conversations: {
    notes: view('notes', scanned),
  } })
  expect(shell.getByRole('log').querySelector('[data-stream-id="notes#notes%3Aassistant%3Abyte%3A127%3A0"]')?.textContent).toContain('等你处理')
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '继续' })))
  expect(service.send.mock.lastCall?.[0].decision.id).toBe(scanned.id)
  const b = session('other', 'claude', now + 1000)
  shell.update({ running: 0, sessions: [a, b], conversations: { other: view('other') } })
  expect(shell.deck().getByText(zh['chat.phase.unknown'])).toBeTruthy()
  expect(shell.deck().queryByRole('button', { name: '继续' })).toBeNull()
  expect(service.send).toHaveBeenCalledTimes(1)
})

it.each(['question', 'plan', 'permission'] as const)('原生 %s 只有跳回按钮，失败时保留题目和提醒', async kind => {
  const service = fakeChat()
  const q = { question: '选择时间', header: '时间', multiSelect: true, options: [{ label: '周一', description: '上午可用' }] }
  const s = { ...session('notes', 'claude', now), attentions: ['a', 'b'].map(id => ({
    id: 'approval:' + id, kind: 'approval' as const, native: { kind, questions: [q, { ...q, question: '选择地点' }] }, at: now,
  })) }
  const open = vi.fn().mockResolvedValue({ ok: false, reason: 'missing-window' })
  const shell = await mount(service.bridge, { running: 0, sessions: [s] }, open)
  expect(shell.getByRole('button', { name: /等你处理 · 2/u })).toBeTruthy()
  const cards = shell.container.querySelectorAll(`article[data-kind="${kind}"]`)
  expect(cards).toHaveLength(2)
  for (const article of cards) {
    const card = within(article as HTMLElement)
    expect(card.getAllByRole('button').map(b => b.textContent)).toEqual(['回到原会话', zh['deck.dismiss']])
    expect(article.textContent).toContain('上午可用')
    expect(article.textContent).toContain('选择地点')
    expect(article.textContent).toContain('可多选')
    if (kind === 'permission') expect(article.textContent).toContain('只能在原窗口处理')
  }
  await act(async () => fireEvent.click(shell.deck().getAllByRole('button', { name: '回到原会话' })[1]!))
  expect(open).toHaveBeenCalledWith('notes', 'approval:b')
  expect(shell.deck().getByRole('alert').textContent).toBe('没找到原窗口，请在 Claude Code 里打开')
  expect(service.send).not.toHaveBeenCalled()
})

it('原位改写的旧卡被拒收后，刷新出来的新选项可独立处理', async () => {
  const service = fakeChat()
  service.send.mockResolvedValueOnce({ ok: false, error: 'stale' }).mockRejectedValueOnce(new Error('interrupted'))
  const data = (version: string, question: string) => {
    const m = message('stable', question, now)
    const s = { ...session('notes', 'claude', now), decisionMessage: m, logVersion: version }
    return { running: 0, sessions: [s], conversations: { notes: view('notes', m) } }
  }
  const shell = await mount(service.bridge, data('old', '设为 3 次还是 5 次？'))
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '5 次' })))
  expect(shell.deck().getByText('没发出去：待处理事项已变化')).toBeTruthy()
  await act(async () => shell.update(data('new', '设为 3 次还是 7 次？')))
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '7 次' })))
  expect(service.send.mock.calls[0]![0].decision.digest).not.toBe(service.send.mock.calls[1]![0].decision.digest)
  expect(shell.deck().getByText(zh['chat.phase.unknown'])).toBeTruthy()
})

it('通知跳回失败时即使卡组已收起也定位到同会话的第二张原生卡', async () => {
  const s = { ...session('source', 'claude', now), attentions: ['first', 'second'].map(id => ({
    kind: 'approval' as const, at: now, id: 'approval:' + id,
    native: { kind: 'question' as const, questions: [{ question: id, options: [], header: '', multiSelect: false }] },
  })) }
  const shell = await mount(fakeChat().bridge, { sessions: [s], running: 0 })
  fireEvent.click(shell.deck().getByRole('button', { name: '收起' }))
  await act(async () => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: {
    sessionId: s.id, issueId: 'approval:second', at: now, openFailed: true,
  } })))
  expect(document.activeElement?.textContent).toContain('second')
  expect(shell.deck().getByRole('alert').closest('article')).toBe(document.activeElement)
})

it('Codex 跳转有歧义时保留列表中的最后一张卡和来源提示', async () => {
  const s = { ...session('rollout', 'codex', now), attentions: Array.from({ length: 12 }, (_, i) => ({
    id: 'approval:q' + i, at: now - i, kind: 'approval' as const,
    native: { kind: 'question' as const, questions: [{ question: '第 ' + i + ' 题', header: '', multiSelect: false, options: [] }] },
  })) }
  const shell = await mount(fakeChat().bridge, { sessions: [s], running: 0 }, vi.fn().mockResolvedValue({ ok: false, reason: 'duplicate-session' }))
  const deck = shell.getByRole('region', { name: '等你处理' })
  const cards = Array.from(deck.querySelectorAll('article'))
  const list = cards[0]!.parentElement!
  expect(list.parentElement).toBe(deck)
  expect(cards).toHaveLength(12)
  expect(list.lastElementChild).toBe(cards.at(-1))
  expect(list.contains(shell.deck().getByRole('button', { name: '收起' }))).toBe(false)
  const last = within(cards.at(-1)!)
  await act(async () => fireEvent.click(last.getByRole('button', { name: '回到原会话' })))
  expect(last.getByRole('alert').textContent).toBe('没找到原窗口，请在 Codex 里打开')
  // 按等得最久排前，i=0（最新）排在最后一张。
  expect(last.getByText('第 0 题')).toBeTruthy()
  expect(list.contains(shell.getByRole('log'))).toBe(false)
})

it('a decision resolved during desktop lookup shows its current status in the monitor', async () => {
  const s = { ...session('rollout', 'codex', now), attentions: [{ id: 'approval:ask', at: now, kind: 'approval' as const,
    native: { kind: 'question' as const, questions: [] } }] }
  const shell = await mount(fakeChat().bridge, { sessions: [s], running: 0 }, vi.fn().mockResolvedValue({ ok: false, reason: 'decision-resolved' }))
  await act(async () => fireEvent.click(shell.deck().getByRole('button', { name: '回到原会话' })))
  expect(shell.deck().getByRole('status').textContent).toBe('这张卡已处理')
  expect(shell.deck().queryByRole('alert')).toBeNull()
})

// 5.20.2：卡片里展开的提问原文和对话区正文同一个 Markdown 渲染；原命令仍是等宽原样。
it('卡片展开的提问原文按 Markdown 渲染，单个 ~ 不是删除线；原命令保持原样', async () => {
  const { OriginalText } = await import('../../src/renderer/workbench/StuckDeck.tsx')
  const view = render(<><OriginalText text={'## 需要你定一下\n范围 10~20 篇，放在 ~/blog。\n要保留置顶吗？'} /><OriginalText text={'echo "## 不是标题" ~/a'} command /></>)
  fireEvent.click(view.getByRole('button', { name: '展开原文' }))
  fireEvent.click(view.getByRole('button', { name: '看原命令' }))
  expect(view.container.querySelector('h2')?.textContent).toBe('需要你定一下')
  expect(view.container.querySelector('del')).toBeNull()
  expect(view.container.querySelector('p')?.textContent).toBe('范围 10~20 篇，放在 ~/blog。\n要保留置顶吗？')
  expect(view.container.querySelector('pre[data-command]')?.textContent).toBe('echo "## 不是标题" ~/a')
})

it('请求卡展开原文：题干单独渲染，选项按原顺序逐项原样显示，不被题干的列表、分隔线或没闭合的代码块吞掉', async () => {
  const { OriginalText } = await import('../../src/renderer/workbench/StuckDeck.tsx')
  const options = ['---', '- 方案甲', '`方案乙`', '# 方案丙']
  const view = render(<OriginalText text={'选哪个？\n- 备选一\n```\n没闭合的代码'} options={options} />)
  fireEvent.click(view.getByRole('button', { name: '展开原文' }))
  expect([...view.container.querySelectorAll('ol > li')].map(li => li.textContent)).toEqual(options)
  const stem = view.container.querySelector('[data-human]')!
  expect(stem.textContent).not.toContain('方案')
  expect(stem.querySelector('h1, h2, hr')).toBeNull()
  expect(stem.querySelector('pre')?.textContent).toBe('没闭合的代码')
})

it('卡片两行题干只去掉 Markdown 标题的井号', async () => {
  const { summaryText } = await import('../../src/renderer/workbench/StuckDeck.tsx')
  expect(summaryText('## 需要你定一下\n保留置顶吗？')).toBe('需要你定一下\n保留置顶吗？')
  expect(summaryText('先跑这个：\n```sh\n# 注释不是标题\nmake test\n```\n### 然后呢？')).toBe('先跑这个：\n```sh\n# 注释不是标题\nmake test\n```\n然后呢？')
  expect(summaryText('issue #12 和 C# 怎么办？\n#标签 不是标题')).toBe('issue #12 和 C# 怎么办？\n#标签 不是标题')
  expect(summaryText('- ## 列表里的标题\n> # 引用里的标题')).toBe('- 列表里的标题\n> 引用里的标题')
})

it('卡片展开原文里的网页链接可点，交给系统浏览器打开', async () => {
  const { OriginalText } = await import('../../src/renderer/workbench/StuckDeck.tsx')
  const { MarkdownDelegateProvider } = await import('../../src/renderer/primitives/markdown/MarkdownDelegate.tsx')
  const open = vi.fn()
  const view = render(<MarkdownDelegateProvider openExternalLink={open}><OriginalText text="先看 [示例书单](https://example.com/demo-books) 再定？" /></MarkdownDelegateProvider>)
  fireEvent.click(view.getByRole('button', { name: '展开原文' }))
  fireEvent.click(view.getByRole('link', { name: '示例书单' }))
  expect(open.mock.calls).toEqual([['https://example.com/demo-books']])
})

it('「不用处理」只消掉这一次出错，没记时间的重读后仍算同一次，并报给菜单栏', () => {
  const quota = { id: 'q', at: 5, timeRecorded: false, kind: 'error' as const, label: '额度不足' }
  const login = { id: 'l', at: 2, kind: 'error' as const, label: '需要登录' }
  const session: MonitorSession = { id: 'codex:/消掉', title: '任务', agent: 'codex', surface: 'cli', status: 'error',
    cwd: '/project', prompt: '', startedAt: 1, files: [], steps: [], attentions: [quota, login] }
  dismiss(failurePoint(session, quota))
  const reread = { ...session, attentions: [{ ...quota, at: 5000 }, login] }, hidden: (readonly [string, string])[] = []
  expect(sessionIssues([reread], [], [], 10, hidden).map(({ issue }) => issue.id)).toEqual(['l'])
  expect(hidden).toEqual([[session.id, 'q']])
})

it('停下卡片写明中文原因，额度未到点不可点且到点后可继续，Antigravity 不给按钮且不同时算关注', async () => {
  const resetsAt = now + 10 * 60_000
  const expectedClock = formatLocalClock(resetsAt)
  const codexStopped: MonitorSession = {
    ...session('codex:/work/app.jsonl', 'codex', now - 120_000),
    status: 'error',
    attentions: [{
      id: 'failure:/work/app.jsonl:error:byte:120:0',
      kind: 'error',
      at: now - 60_000,
      timeRecorded: true,
      label: '额度不足',
      stopped: { reason: 'quota', resetsAt },
    }],
  }
  const agyStopped: MonitorSession = {
    ...session('antigravity:/work/agy.jsonl', 'antigravity', now - 90_000),
    status: 'error',
    attentions: [{
      id: 'failure:/work/agy.jsonl:error:byte:80:0',
      kind: 'error',
      at: now - 30_000,
      timeRecorded: true,
      label: '网络错误',
      stopped: { reason: 'offline' },
    }],
  }

  // 口径一致：停下项进入等你处理，不同时落入关注（kind: 'error'）。
  const points = stuckPoints([codexStopped, agyStopped], new Map(), new Map(), [], {}, {}, now)
  expect(points).toHaveLength(2)
  const issues = sessionIssues([codexStopped, agyStopped], points, [], now)
  expect(issues.every(item => item.issue.kind === 'approval')).toBe(true)
  expect(issues.filter(item => item.issue.kind === 'error')).toEqual([])

  // 渲染卡片：左栏等你处理数为 2；Codex 额度未到恢复时间按钮禁用；Antigravity 不给按钮。
  const chat = fakeChat()
  const shell = await mount(chat.bridge, { sessions: [codexStopped, agyStopped], running: 0 })
  expect(shell.getByRole('button', { name: '等你处理 · 2' })).toBeTruthy()
  const cards = Array.from(shell.getByRole('region', { name: '等你处理' }).querySelectorAll('article'))
  expect(cards).toHaveLength(2)

  const codexCard = within(cards[0]!)
  expect(codexCard.getByText('▲ 没做完，停下了')).toBeTruthy()
  expect(codexCard.getByText(`额度用完，${expectedClock} 恢复`)).toBeTruthy()
  const waitButton = codexCard.getByRole('button', { name: `${expectedClock} 恢复后可以继续` })
  expect((waitButton as HTMLButtonElement).disabled).toBe(true)

  const agyCard = within(cards[1]!)
  expect(agyCard.getByText('网络断了')).toBeTruthy()
  expect(agyCard.queryByRole('button', { name: '继续' })).toBeNull()
  expect(agyCard.getByRole('button', { name: '打开 Antigravity' })).toBeTruthy()

  // 到了恢复时间后，Codex 按钮变成可点的「继续」，点击发送 choice='continue' 及核对信息。
  vi.spyOn(Date, 'now').mockReturnValue(resetsAt + 1000)
  shell.rerender(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })}
    useMonitor={select => select({ sessions: [codexStopped, agyStopped], running: 0 })} chatBridge={chat.bridge}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
  await act(async () => {})
  const updatedCards = Array.from(shell.getByRole('region', { name: '等你处理' }).querySelectorAll('article'))
  const resumeBtn = within(updatedCards[0]!).getByRole('button', { name: '继续' })
  expect((resumeBtn as HTMLButtonElement).disabled).toBe(false)
  await act(async () => fireEvent.click(resumeBtn))
  const expectedDigest = createHash('sha256').update(decisionContent(stoppedDecisionText({ reason: 'quota', resetsAt }), [])).digest('hex')
  expect(chat.send).toHaveBeenCalledWith(expect.objectContaining({
    mode: 'resume',
    sessionId: codexStopped.id,
    choice: 'continue',
    decision: { kind: 'question', id: 'failure:/work/app.jsonl:error:byte:120:0', at: now - 60_000, digest: expectedDigest },
  }))
})
