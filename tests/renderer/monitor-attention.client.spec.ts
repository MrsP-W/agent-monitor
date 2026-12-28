import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import type { ChatTask } from '../../src/shared/chat.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { sessionIssues, sessionRequests, stuckPoints } from '../../src/renderer/workbench/monitor/stuck.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'

it('同一会话每类只保留最新记录，同名的其他会话独立计数', () => {
  const quota = (at: number) => ({ id: 'quota-' + at, at, kind: 'error' as const, label: '额度不足' })
  const login = { id: 'login', at: 2, kind: 'error' as const, label: '需要登录' }
  const first: MonitorSession = { id: 'claude:/one', title: '整点任务', agent: 'claude', surface: 'cli',
    status: 'error', cwd: '/project', prompt: '', startedAt: 1, files: [], steps: [],
    attentions: [quota(3), quota(1), login, quota(2)] }
  const second = { ...first, id: 'claude:/two', attentions: [quota(4)] }
  const ids = (tasks: ChatTask[]) => sessionIssues([first, second], [], tasks, 10).map(({ session, issue }) => [session.id, issue.id])
  expect(ids([])).toEqual([[second.id, 'quota-4'], [first.id, 'quota-3'], [first.id, 'login']])
  const resume: ChatTask = { taskId: 'task', requestId: 'resume', sessionId: first.id, agent: 'claude', mode: 'resume',
    startedAt: 1, endedAt: 5, phase: 'failed', error: 'quota' }
  expect(ids([resume])).toEqual([[first.id, 'resume'], [second.id, 'quota-4'], [first.id, 'login']])
  expect(ids([{ ...resume, endedAt: 2 }])).toEqual(ids([]))
})

it('keeps intermediate failures in the trace, including wrapper, scheduler, polling and missing-path tool records', () => {
  const drafts = { claude: createDraft({ identity: '/claude', product: 'claude', path: '/claude' }), codex: createDraft({ identity: '/codex', product: 'codex', path: '/codex' }) }
  const rows = readFileSync('tests/fixtures/attention-turns.jsonl', 'utf8').trim().split('\n')
  for (const [i, line] of rows.entries()) {
    const { product, row } = JSON.parse(line) as { product: keyof typeof drafts; row: object }
    ingestLines(drafts[product], JSON.stringify({ timestamp: i + 1, ...row }), i + 1)
    const sessions = publishDrafts(Object.values(drafts), i + 1).sessions
    expect(sessionIssues(sessions, [], [], i + 1)).toEqual([])
  }
  expect(drafts.claude.steps.map(s => s.label)).toEqual(['grep marker input.txt > /dev/null', '写入文件'])
  expect(drafts.claude.files).toEqual([])
  expect(drafts.codex.steps.filter(s => s.status === 'error')).toHaveLength(4)
})

it.each([
  ['codex', { type: 'turn.failed', error: { message: 'quota exceeded' } }, '额度不足'],
  ['codex', { type: 'turn.failed', error: { message: 'ENOENT: no such file, open /project/quota.ts' } }, '会话错误'],
  ['claude', { type: 'assistant', isApiErrorMessage: true, error: "You've hit your 5-hour limit · resets 12:10pm" }, '额度不足'],
  ['codex', { type: 'task_complete', exit_code: 1 }, '会话错误'],
  ['claude', { type: 'assistant', error: 'authentication_failed' }, '需要登录'],
  ['codex', { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'timeout' } }, '会话超时'],
  ['claude', { type: 'result', is_error: true, result: 'login required' }, '需要登录'],
  ['claude', { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit' }, '额度不足'],
] as const)('keeps explicit terminal failures until a successful turn for %s %j', (product, row, label) => {
  const draft = createDraft({ identity: '/session', product, path: '/session' })
  ingestLines(draft, JSON.stringify({ timestamp: 1, ...row }), 1)
  expect(publishDrafts([draft], 1).sessions[0]?.attention?.label).toBe(label)
  ingestLines(draft, JSON.stringify({ timestamp: 2, type: product === 'codex' ? 'turn.completed' : 'result', subtype: 'success' }), 2)
  expect(publishDrafts([draft], 2).sessions[0]?.attention).toBeUndefined()
})

it('combines deck questions and actual resume timeouts, and clears recovered task errors', () => {
  const draft = createDraft({ identity: '/session', product: 'claude', path: '/session' })
  ingestLines(draft, JSON.stringify({ timestamp: 1, type: 'assistant', message: {
    stop_reason: 'end_turn', content: [{ type: 'text', text: '继续吗？' }],
  } }), 1)
  const sessions = publishDrafts([draft], 2).sessions
  const requests = sessionRequests(sessions, {}, [])
  const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, 2)
  const task: ChatTask = { taskId: 't', requestId: 'r', phase: 'unknown', error: 'timeout', startedAt: 1, endedAt: 2,
    agent: 'claude', mode: 'resume', sessionId: sessions[0]!.id }
  expect(sessionIssues(sessions, points, [task], 2).map(i => i.issue.label)).toEqual(['等你回答', '续跑超时'])
  expect(sessionIssues([{ ...sessions[0]!, successAt: 3 }], [], [task], 3)).toEqual([])
  expect(sessionIssues(sessions, [], [{ ...task, error: 'launch', exitCode: 1 }], 3)[0]?.issue.label).toBe('续跑失败')
  const { error: _error, ...withoutTimeout } = task
  expect(sessionIssues(sessions, [], [{ ...withoutTimeout, signal: 'SIGKILL' }], 3)[0]?.issue.label).toBe('续跑异常终止 · SIGKILL')
  expect(sessionIssues(sessions, [], [{ ...withoutTimeout, phase: 'cancelled' }], 3)).toEqual([])
  expect(sessionIssues(sessions, [], [{ ...withoutTimeout, phase: 'done', exitCode: 1 }], 3)[0]?.issue.label).toBe('续跑失败')
})

it.each([undefined, 'COMPLETED', 'DONE'])('shows a new Antigravity question after an earlier terminal failure (%s)', status => {
  const draft = createDraft({ identity: '/ag', product: 'antigravity', path: '/ag' })
  const add = (at: number, row: object) => ingestLines(draft, JSON.stringify({ timestamp: at, step_index: at, ...row }), at)
  add(1, { type: 'TURN_FAILED', error: 'earlier failure' })
  add(2, { source: 'USER', type: 'USER_INPUT', content: '继续刚才的任务' })
  expect(draft.terminal).toBe(false)
  expect(draft.status).not.toBe('error')
  add(3, { source: 'MODEL', type: 'PLANNER_RESPONSE', content: '要继续吗？', status })
  const sessions = publishDrafts([draft], 3).sessions
  expect(sessions[0]?.status).toBe('done')
  const requests = sessionRequests(sessions, {}, [])
  const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, 3)
  expect(points.map(point => point.kind)).toEqual(['question'])
  expect(sessionIssues(sessions, points, [], 3).map(item => item.issue.label)).toEqual(['等你回答'])
})

it('Claude Code 一次性打印模式的末问不计入待答，桌面手动回合及其续跑仍提醒', () => {
  const draft = createDraft({ identity: '/claude', product: 'claude', path: '/claude' })
  const turn = (at: number, entrypoint: string) => {
    ingestLines(draft, [
      { timestamp: at, entrypoint, type: 'user', promptSource: 'sdk', message: { content: '给出建议' } },
      { timestamp: at + 1, entrypoint, type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '需要继续吗？' }] } },
    ].map(row => JSON.stringify(row)).join('\n'), at + 1)
    const sessions = publishDrafts([draft], at + 1).sessions
    const requests = sessionRequests(sessions, {}, [])
    const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, at + 1)
    return sessionIssues(sessions, points, [], at + 1).map(item => item.issue.label)
  }
  expect(turn(100, 'sdk-cli')).toEqual([])
  expect(turn(200, 'claude-desktop')).toEqual(['等你回答'])
  expect(turn(300, 'sdk-cli')).toEqual(['等你回答'])
})

function questionIds(sessions: readonly MonitorSession[], now: number) {
  const requests = sessionRequests(sessions, {}, [])
  const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, now)
  return sessionIssues(sessions, points, [], now).map(item => item.session.id)
}

it.each([
  ['编辑器', { type: 'user', entrypoint: 'claude-vscode', message: { content: '发布方案' } }, true],
  ['旧日志', { type: 'user', message: { content: '发布方案' } }, true],
  ['斜杠命令', { type: 'user', entrypoint: 'cli', message: { content: '<command-name>/项目:发布</command-name>' } }, true],
  ['助手入口', { type: 'assistant', entrypoint: 'claude-ide', message: { content: [] } }, true],
  ['SDK 入口', { type: 'user', entrypoint: 'sdk-python', message: { content: '发布方案' } }, false],
  ['显式人工输入', { type: 'user', entrypoint: 'sdk-cli', turnOrigin: 'human', message: { content: '发布方案' } }, true],
  ['工具回执', { type: 'user', message: { content: [{ type: 'tool_result', content: '已完成' }] } }, false],
  ['自动续接', { type: 'user', turnOrigin: 'auto_continuation', message: { content: '<ci-monitor-event>后台任务完成' } }, false],
  ['元数据', { type: 'user', isMeta: true, message: { content: '<command-name>/发布</command-name>' } }, false],
] as const)('Claude 的%s决定后续快捷回复续跑的末问是否应提醒', (_, first, interactive) => {
  const draft = createDraft({ identity: '会话', product: 'claude', path: '/会话' })
  const rows = [first, { type: 'user', entrypoint: 'sdk-cli', message: { content: '继续' } },
    { type: 'assistant', entrypoint: 'sdk-cli', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '可以发布吗？' }] } }]
  ingestLines(draft, rows.map((row, index) => JSON.stringify({ timestamp: 100 + index, ...row })).join('\n'), 103)
  expect(questionIds(publishDrafts([draft], 103).sessions, 103)).toEqual(interactive ? [draft.id] : [])
})

it.each([[-1001, false], [-1000, true], [0, true], [9999, true], [10000, false]] as const)(
  'Antigravity 用户输入相对发送偏移 %i 毫秒时，打印回合标记为 %s', (offset, expected) => {
    const sent = 30_999
    const draft = createDraft({ identity: '窗口', product: 'antigravity', path: '/窗口', printDispatchTimes: [sent] })
    ingestLines(draft, JSON.stringify({ source: 'USER', type: 'USER_INPUT', content: '运行', created_at: sent + offset }), sent)
    expect(!!publishDrafts([draft], sent).sessions[0]?.nonInteractive).toBe(expected)
  })

it('Antigravity 的空块、后台通知和系统注入不占发送窗口，同一步补写时间后只绑定首条真实输入', () => {
  const draft = createDraft({ identity: '输入', product: 'antigravity', path: '/输入', printDispatchTimes: [20_000] })
  const add = (row: object) => {
    ingestLines(draft, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', ...row }) + '\n', 28_000)
    return publishDrafts([draft], 28_000).sessions[0]!
  }
  for (const content of ['  ', [{ type: 'image', text: '图片' }], '<SYSTEM_MESSAGE>系统通知</SYSTEM_MESSAGE>',
    '<task-notification>后台完成</task-notification>', '<scheduled-task>检查</scheduled-task>']) {
    expect(add({ timestamp: 20_001, content }).nonInteractive).toBeUndefined()
  }
  expect(add({ step_index: 4, content: [{ type: 'input_text', text: '发布' }] }).nonInteractive).toBeUndefined()
  expect(add({ step_index: 4, timestamp: 20_500 }).nonInteractive).toBe(true)
  expect(add({ step_index: 5, timestamp: 21_000, content: '<SYSTEM_MESSAGE>已完成</SYSTEM_MESSAGE>' }).nonInteractive).toBe(true)
  expect(add({ step_index: 6, timestamp: 22_000, content: '我来接手' }).nonInteractive).toBeUndefined()
  expect(add({ step_index: 4, timestamp: 20_500, content: '发布' }).nonInteractive).toBeUndefined()
})

it.each(['antigravity', 'antigravity-cli', 'claude'] as const)('%s 一次性回合从用户行起就不遮住交互末问，明确待办独立计数', product => {
  const manual = createDraft({ path: '/交互', identity: '交互', product })
  const batch = createDraft({ path: '/打印', identity: '打印', product, printDispatchTimes: [20_000] })
  const add = (draft: typeof batch, at: number, user: boolean, content: string) => {
    const row = product === 'claude'
      ? { type: user ? 'user' : 'assistant', entrypoint: draft === manual ? 'cli' : 'sdk-cli',
        message: { content: [{ type: 'text', text: content }], stop_reason: 'end_turn' } }
      : { type: user ? 'USER_INPUT' : 'PLANNER_RESPONSE', source: user ? 'USER' : 'MODEL', content, status: 'DONE' }
    ingestLines(draft, JSON.stringify({ ...row, timestamp: at, cwd: '/项目' }) + '\n', at)
  }
  add(manual, 1000, true, '核对')
  add(manual, 2000, false, '是否上线？')
  const issues = () => questionIds(publishDrafts([manual, batch], 30_000).sessions, 30_000)
  add(batch, 20_000, true, '检查')
  expect(issues()).toEqual([manual.id])
  for (const text of ['检查完成', '需要继续吗？', '待你处理：暂无']) {
    add(batch, 21_000, false, text)
    expect(issues()).toEqual([manual.id])
  }
  add(batch, 22_000, false, '待你处理：需要登录')
  expect(issues()).toEqual([manual.id, batch.id])
})

it.each([
  [{ type: 'PLANNER_RESPONSE', error: 'quota exceeded' }, '额度不足'],
  [{ type: 'MESSAGE', content: [{ type: 'text', text: 'login required' }] }, '需要登录'],
  [{ type: 'ASSISTANT', tool_calls: [{ name: 'read_file' }], error: 'timed out' }, '会话超时'],
  [{ type: 'ASSISTANT', content: 'login required', tool_calls: [{ name: 'read_file' }] }, '需要登录'],
  [{ type: 'ASSISTANT', tool_calls: [{ name: 'read_file' }] }, undefined],
] as const)('classifies model errors independently of visible Antigravity text: %j', (row, label) => {
  const draft = createDraft({ identity: '/ag', product: 'antigravity', path: '/ag' })
  ingestLines(draft, JSON.stringify({ source: 'MODEL', status: 'ERROR', timestamp: 1, ...row }), 1)
  const sessions = publishDrafts([draft], 1).sessions
  const points = stuckPoints(sessions, new Map(), new Map(), [], {}, {}, 1)
  expect(sessionIssues(sessions, points, [], 1).map(item => item.issue.label)).toEqual(label ? [label] : [])
})

it('drops attention issues recorded more than 24 hours ago, keeping undated ones', async () => {
  const { currentSessionIssues } = await import('../../src/renderer/workbench/monitor/model.ts')
  const now = Date.parse('2026-12-06T12:00:00Z')
  const day = 24 * 60 * 60_000
  const session = { attentions: [
    { kind: 'error', id: 'old', at: now - day - 1 },
    { kind: 'error', id: 'fresh', at: now - day + 60_000 },
    { kind: 'error', id: 'undated', at: 0, timeRecorded: false },
  ] } as unknown as MonitorSession
  expect(currentSessionIssues(session, now).map(issue => ('id' in issue ? issue.id : ''))).toEqual(['fresh', 'undated'])
})

it.each(['menu', 'notifications'] as const)('expires resume failures before deduplication in %s', view => {
  const day = 86_400_000
  const endedAt = 100
  const loggedAt = 200
  const session: MonitorSession = { id: 'claude:/quota', agent: 'claude', status: 'error', title: '', surface: 'cli',
    startedAt: 1, cwd: '', prompt: '', files: [], steps: [],
    attention: { id: 'log', kind: 'error', at: loggedAt, label: '额度不足' } }
  const task: ChatTask = { taskId: 't', requestId: 'resume', phase: 'failed', error: 'quota', startedAt: 1,
    endedAt, agent: 'claude', mode: 'resume', sessionId: session.id }
  const issues = (now: number, withLog = true) => sessionIssues([withLog ? session : { ...session, attentions: [] }],
    [], [task], now, view).map(item => item.issue.id)
  expect(issues(endedAt + day, false)).toEqual(['resume'])
  expect(issues(endedAt + day + 1, false)).toEqual([])
  expect(issues(loggedAt + day)).toEqual(['log'])
  expect(issues(loggedAt + day + 1)).toEqual([])
})
