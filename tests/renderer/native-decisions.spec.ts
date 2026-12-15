import { expect, it } from 'vitest'
import { nextStep, nextStepResult } from '../fixtures/claude-next-step.ts'
import { agRequest, agUser, choiceReply, codexUser } from '../fixtures/conversation-wrappers.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { nativePoints } from '../../src/renderer/workbench/monitor/stuck.ts'

const now = Date.UTC(2026, 11, 6)
function log(product: 'codex' | 'claude' | 'antigravity', path = '/session.jsonl') {
  const draft = createDraft({ identity: path, product, path })
  const add = (row: object) => ingestLines(draft, JSON.stringify({ timestamp: now, ...row }) + '\n', now)
  const points = () => nativePoints(publishDrafts([draft], now).sessions, {}, now)
  return { draft, add, points }
}

it('Claude 下一步只随新题替换或真实输入销卡', () => {
  const { add, points } = log('claude')
  const ask = (id: string, input: object) => add({ type: 'assistant', message: { content: [nextStep(id, input)] } })
  for (const askText of [undefined, null, 3, '', '  ']) ask('无题干', { ask: askText, recap: '只有小结' })
  expect(points()).toEqual([])
  ask('第一题', { ask: '选择目录', actions: [{ label: '资料夹' }, { action: 'open' }, '无标签', { label: ' ' }, { label: '归档夹' }] })
  expect(points()).toEqual([])
  add(nextStepResult('第一题'))
  const first = points()
  expect(first).toMatchObject([{ callId: '第一题', kind: 'native', native: { kind: 'question', questions: [
    { question: '选择目录', options: [{ label: '资料夹' }, { label: '归档夹' }] },
  ] } }])
  add({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '第一题', content: '已展示' }] } })
  add({ type: 'user', isMeta: true, message: { content: '后台提示' } })
  add({ type: 'user', isCompactSummary: true, message: { content: '自动整理的会话摘要' } })
  add({ type: 'user', origin: { kind: 'task-notification' }, message: { content: '任务结束' } })
  add({ type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>工具可用</system-reminder>' }] } })
  add({ type: 'user', message: { content: '<ci-monitor-event>检查结束</ci-monitor-event>' } })
  add({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '目录已就绪。' }] } })
  ask('仅小结', { recap: '目录已就绪' })
  expect(points().map(p => p.decisionId)).toEqual([first[0]!.decisionId])
  ask('第二题', { ask: '选择语言' })
  add(nextStepResult('第二题'))
  expect(points()).toMatchObject([{ callId: '第二题', text: '选择语言', native: { questions: [{ options: [] }] } }])
  expect(points()[0]!.decisionId).not.toBe(first[0]!.decisionId)
  add({ type: 'user', message: { content: '中文' } })
  expect(points()).toEqual([])
})

const dispatch = 'Agent 自动化中台按规则「书单」把这件活派给你'
const prefixedDispatch = '<system-reminder>系统提示</system-reminder>\n' + dispatch

it.each([false, true])('Claude 计划卡保有原目录，下一步回执显式标注冲突目录=%s', explicit => {
  const {add, points} = log('claude')
  add({type: 'assistant', cwd: '/work/a', message: {content: [
    {type: 'tool_use', name: 'ExitPlanMode', id: '计划', input: {plan: '检查构建'}},
    nextStep('下一步', {ask: '何时发布？'}),
  ]}})
  add({type: 'system', cwd: '/work/b'})
  add({...nextStepResult('下一步'), ...(explicit && {cwd: '/work/b'})})
  expect(points().map(p => [p.callId, p.sourceCwd, p.session?.cwd])).toEqual([
    ['计划', '/work/a', '/work/b'], ['下一步', explicit ? undefined : '/work/a', '/work/b'],
  ])
})

it('Antigravity 原生多题卡沿用提问记录的目录', () => {
  const {add, points} = log('antigravity')
  add({cwd: '/work/a'})
  add({source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', tool_calls: [{
    name: 'ask_question', args: {questions: [{question: '何时发布？'}, {question: '需要通知吗？'}]},
  }]})
  add({metadata: {workingDirectory: '/work/b'}})
  expect(points()).toMatchObject([{sourceCwd: '/work/a', session: {cwd: '/work/b'},
    native: {questions: [{question: '何时发布？'}, {question: '需要通知吗？'}]}}])
})

it('Antigravity 的 USER_REQUEST 到来后清除已有原生题和回合末提问', () => {
  const { draft, add, points } = log('antigravity')
  add({ ...agUser(dispatch), step_index: 0 })
  add({ source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', tool_calls: [{ name: 'ask_question' }] })
  add({ source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 2, status: 'DONE', content: '想看哪一类书目？' })
  expect(points().map(p => p.callId)).toEqual(['step:1'])
  expect(draft.decision?.text).toBe('想看哪一类书目？')
  expect(draft.hubDispatched).toBe(true)
  add({ ...agUser(agRequest), step_index: 3 })
  expect(points()).toEqual([])
  expect(draft.decision).toBeUndefined()
  expect(draft.decisionPosition).toBe(3)
  expect(draft.hubDispatched).toBe(false)
})

it('Codex 桌面选择题回答只清对应卡，保留本轮派活归属', () => {
  const { draft, add, points } = log('codex')
  add({ type: 'session_meta', payload: { id: '会话', source: 'desktop' } })
  add(codexUser(dispatch))
  for (const call_id of ['时间', '另一题']) {
    add({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id, arguments: '{}' } })
    add({ type: 'response_item', payload: { type: 'function_call_output', call_id, output: '{"accepted":true}' } })
  }
  expect([...draft.pendingApprovals.keys()]).toEqual(['时间', '另一题'])
  expect(draft.hubDispatched).toBe(true)
  add(codexUser(choiceReply))
  expect([...draft.pendingApprovals.keys()]).toEqual(['另一题'])
  expect([...draft.asyncQuestions.keys()]).toEqual(['另一题'])
  expect(draft.hubDispatched).toBe(true)
  expect(draft.decision).toBeUndefined()
  expect(points().some(p => p.callId === '时间')).toBe(false)
})

it.each(['原生卡和下一步', '回合末提问'])('Claude 自动续接的 CI 通知保留既有%s和回合归属', kind => {
  const { draft, add, points } = log('claude')
  const native = kind === '原生卡和下一步'
  add({ type: 'user', message: { content: native ? dispatch : '开始检查' } })
  if (native) {
    add({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: '选择', name: 'AskUserQuestion', input: {} },
      { type: 'tool_use', id: '计划', name: 'ExitPlanMode', input: { plan: '检查构建' } },
      nextStep('下一步', { ask: '是否发布？' }),
    ] } })
    add(nextStepResult('下一步'))
  } else {
    add({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '是否发布？' }] } })
  }
  const state = () => {
    const session = publishDrafts([draft], now).sessions[0]!
    return { cards: points().map(point => [point.callId, point.decisionId]), decision: session.decisionMessage,
      hubDispatched: draft.hubDispatched, userOffset: draft.claudeUserOffset, openTurnStart: session.openTurnStart }
  }
  const before = state()
  expect(before.cards.map(([id]) => id)).toEqual(native ? ['选择', '计划', '下一步'] : [])
  expect(before.decision?.text).toBe(native ? undefined : '是否发布？')
  expect(before.hubDispatched).toBe(native)
  add({ type: 'user', turnOrigin: 'auto_continuation', message: { content: '<ci-monitor-event>"Auto-fix pull requests" is watching…' } })
  expect(state()).toEqual(before)
  // 主线把没有 CI 标签的普通正文判作新输入，显示来源不能改变这个决定。
  add({ type: 'user', turnOrigin: 'auto_continuation', message: { content: '后台继续工作' } })
  const next = state()
  expect(next.cards.map(([id]) => id)).toEqual(native ? ['选择'] : [])
  expect(next.decision).toBeNull()
  expect(next.hubDispatched).toBe(false)
  expect(next.userOffset).not.toBe(before.userOffset)
})

it('Claude 已展示的下一步遇到夹带标签、未闭合通知和带前缀的派活消息时保留原卡', () => {
  const { draft, add, points } = log('claude')
  add({ type: 'assistant', message: { content: [nextStep('选择', { ask: '继续吗？' })] } })
  add(nextStepResult('选择'))
  const ids = () => points().map(point => point.decisionId)
  const first = ids()
  expect(first).toHaveLength(1)
  for (const content of [
    '<system-reminder>请使用 <task-notification> 标签</system-reminder>',
    '<task-notification>\n<task-id>t1</task-id>\n<summary>跑完 `pnpm test`</summary>',
    '<environment_context>\n<cwd>/repo</cwd>', prefixedDispatch,
  ]) {
    add({ type: 'user', message: { content } })
    expect(ids()).toEqual(first)
    expect(draft.hubDispatched).toBeUndefined()
  }
})

it('Codex 待选期间遇到未闭合上下文和带正文的系统块时保留同步题、审批及派活归属', () => {
  const { draft, add } = log('codex')
  const user = (message: string) => add({ type: 'event_msg', payload: { type: 'user_message', message } })
  add({ type: 'session_meta', payload: { id: '线程', source: 'desktop' } })
  user(dispatch)
  add({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: '选择' } })
  for (const text of ['<environment_context>\n<cwd>/repo</cwd>', '<skills_instructions>技能</skills_instructions>\n修一下书单页']) {
    user(text)
    expect([...draft.pendingApprovals.keys()]).toEqual(['选择'])
    expect([...draft.syncQuestions]).toEqual(['选择'])
    expect(draft.hubDispatched).toBe(true)
  }
})

it('Antigravity 等待回答时纯提示和带前缀的提问都保留末问及派活归属', () => {
  const { draft, add } = log('antigravity')
  const user = (content: string) => add({ source: 'USER', type: 'USER_INPUT', content })
  user(dispatch)
  add({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '选哪个目录？' })
  const decision = draft.decision
  expect(decision?.text).toBe('选哪个目录？')
  for (const content of ['<system-reminder>只供参考</system-reminder>', '<system-reminder>提示</system-reminder>\n我选第一个']) {
    user(content)
    expect(draft.decision).toBe(decision)
    expect(draft.hubDispatched).toBe(true)
  }
})

it('Antigravity 首条带系统前缀的中台指令只从正文取标题，按原文判定派活', () => {
  const { draft, add } = log('antigravity')
  add({ source: 'USER', type: 'USER_INPUT', content: prefixedDispatch })
  expect(draft.prompt).toBe(dispatch)
  expect(draft.hubDispatched).toBe(false)
})

it('下一步到期刷新缓存，无新日志也能显示后续末问', () => {
  const { draft, add } = log('claude')
  add({ type: 'assistant', message: { content: [nextStep('选择', { ask: '要补哪份材料？' })] } })
  add(nextStepResult('选择'))
  add({ type: 'system', subtype: 'turn_duration' })
  add({ type: 'api-request', timestamp: now + 1000 })
  add({ type: 'assistant', timestamp: now + 2000, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '材料放在哪里？' }] } })
  const deadline = now + 86_400_000
  const at = (time: number) => publishDrafts([draft], time).sessions[0]!
  expect(at(deadline).attention?.callId).toBe('选择')
  const expired = at(deadline + 1)
  expect(expired.attention).toBeUndefined()
  expect(expired.decisionMessage?.text).toBe('材料放在哪里？')
})

it('下一步过期后同回合稍晚写出的收尾末问保持关闭，新用户回合仍能提问', () => {
  const { draft, add } = log('claude')
  const end = (text: string, timestamp: number) => add({ type: 'assistant', timestamp, message: {
    stop_reason: 'end_turn', content: [{ type: 'text', text }],
  } })
  add({ type: 'assistant', message: { content: [nextStep('选择', { ask: '选哪份材料？' })] } })
  add(nextStepResult('选择'))
  end('准备好了吗？', now + 2000)
  const deadline = now + 86_400_000
  const at = (time: number) => publishDrafts([draft], time).sessions[0]!
  expect(at(deadline)).toMatchObject({ attention: { callId: '选择' }, decisionMessage: null })
  expect(at(deadline + 1).attention).toBeUndefined()
  expect(at(deadline + 1).decisionMessage).toBeNull()
  add({ type: 'user', timestamp: deadline + 2, message: { content: '使用第一份' } })
  end('需要打印吗？', deadline + 3)
  expect(at(deadline + 3).decisionMessage?.text).toBe('需要打印吗？')
})

it('同一模型消息重写到另一日志编号时沿用收尾回合，同消息的不同内容块分别读取', () => {
  const { draft, add } = log('claude')
  add({ type: 'assistant', message: { content: [nextStep('选择', { ask: '选目录' })] } })
  add(nextStepResult('选择'))
  const end = (uuid: string, text: string) => add({ type: 'assistant', uuid, timestamp: now + 1000,
    message: { id: 'msg', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  end('记录一', '继续吗？')
  end('记录二', '继续吗？')
  const expired = () => publishDrafts([draft], now + 86_400_001).sessions[0]!
  expect.soft(expired().decisionMessage).toBeNull()
  end('记录三', '换个目录吗？')
  expect(expired().decisionMessage?.text).toBe('换个目录吗？')
})

it('下一步只提醒 Claude 主会话', () => {
  for (const product of ['claude', 'codex', 'antigravity'] as const) {
    const { add, points } = log(product)
    add({ type: 'assistant', isSidechain: product === 'claude', message: { content: [nextStep('子题', { ask: '要保存吗？' })] } })
    add(nextStepResult('子题'))
    expect(points()).toEqual([])
  }
})

it.each(['assistant', 'user'])('Claude keeps all questions until their matching result, retires a plan on a later %s', role => {
  const { add, points } = log('claude')
  const tool = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input })
  add({ type: 'assistant', message: { content: [
    tool('a', 'AskUserQuestion', { questions: [
      { header: '范围', question: '选哪些模块？', multiSelect: true, options: [{ label: '前端', description: '页面和样式' }] },
      { question: '备注？', options: [] },
    ] }), tool('b', 'AskUserQuestion', {}), tool('p', 'ExitPlanMode', { plan: '更新文档' }),
  ] } })
  expect(points().map(p => p.native?.kind)).toEqual(['question', 'question', 'plan'])
  expect(points()[0]?.native?.questions).toMatchObject([{ header: '范围', question: '选哪些模块？', multiSelect: true,
    options: [{ label: '前端', description: '页面和样式' }] }, { question: '备注？' }])
  expect(points()[1]?.text).toBe('等你选择')
  add({ type: 'system', subtype: 'turn_duration' })
  expect(points()).toHaveLength(3)
  add({ type: role, message: { content: [{ type: 'text', text: '已读' }] } })
  expect(points().map(p => p.callId)).toEqual(['a', 'b'])
  add({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: '已选择' }] } })
  expect(points().map(p => p.callId)).toEqual(['b'])
})

it('pairs accepted async calls within each rollout and clears the remaining ones on a new user turn', () => {
  const ask = (call_id: string) => ({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async',
    call_id, arguments: JSON.stringify({ questions: [{ title: '自由题' }, { title: '范围', question: '发布到哪里？', options: ['测试', '正式'] }] }) } })
  const homes = ['/default', '/worker'].map((root, i) => {
    const file = log('codex', root + '/sessions/rollout-1.jsonl')
    file.add({ type: 'session_meta', payload: { id: 'thread', cwd: '/project' + i } })
    for (const id of ['call_A', 'call_B']) {
      file.add(ask(id))
      file.add({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: '{"accepted":true}' } })
    }
    file.add({ type: 'event_msg', payload: { type: 'task_complete' } })
    return file
  })
  const all = () => nativePoints(publishDrafts(homes.map(h => h.draft), now).sessions, {}, now)
  expect(all()).toHaveLength(4)
  expect(all()[0]?.native?.questions).toMatchObject([{ question: '自由题', options: [] }, { header: '范围', question: '发布到哪里？', options: [{ label: '测试' }, { label: '正式' }] }])
  const message = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
  const reply = [{ questionItemId: JSON.stringify(['request_user_input_async', 'call_A', 0]), question: '自由题', answer: '完成' }]
  homes[0]!.add(message('<send_user_message_question_reply>\n' + JSON.stringify(reply) + '\n</send_user_message_question_reply>'))
  expect(homes[0]!.points().map(p => p.callId)).toEqual(['call_B'])
  homes[0]!.add(message('开始另一项工作'))
  expect(all().map(p => p.session?.id)).toEqual([homes[1]!.draft.id, homes[1]!.draft.id])
})

it.each([true, false])('Antigravity DONE planner step stays pending until later user step, encoded=%s', encoded => {
  const { add, points } = log('antigravity')
  const questions = [{ question: '选哪些？', is_multi_select: true, options: ['甲', '乙'] }]
  const ask = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 6, tool_calls: [
    { name: 'ask_question', args: { questions: encoded ? JSON.stringify(questions) : questions } },
  ] }
  add(ask); add(ask)
  expect(points()).toMatchObject([{ callId: 'step:6', native: { questions: [{ question: '选哪些？', multiSelect: true, options: [{ label: '甲' }, { label: '乙' }] }] } }])
  const input = { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '甲' }
  add({ ...input, step_index: 5 })
  expect(points()).toHaveLength(1)
  add({ ...input, step_index: 7 }); add(ask)
  expect(points()).toEqual([])
})

it('an expired unmatched tool call does not suppress a later turn-end question', async () => {
  const { draft, add } = log('claude')
  add({ timestamp: now - 86_400_001, type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'old', input: {} }] } })
  add({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '继续整理吗？' }] } })
  const sessions = publishDrafts([draft], now).sessions
  const { stuckPoints, sessionRequests } = await import('../../src/renderer/workbench/monitor/stuck.ts')
  const { waitingMessages, owners } = sessionRequests(sessions, {}, [])
  expect(stuckPoints(sessions, waitingMessages, owners, [], {}, {}, now)).toMatchObject([{ kind: 'question', text: '继续整理吗？' }])
})

it('keeps an explicit undated Claude question with no readable arguments', () => {
  const draft = createDraft({ identity: '/empty-question.jsonl', product: 'claude', path: '/empty-question.jsonl' })
  ingestLines(draft, JSON.stringify({ type: 'assistant', message: {
    content: [{ type: 'tool_use', id: 'ask', name: 'AskUserQuestion' }],
  } }), now)
  const points = nativePoints(publishDrafts([draft], now).sessions, {}, now)
  expect(points).toMatchObject([{ text: '等你选择', decisionId: 'approval:/empty-question.jsonl:question:byte:0:0', session: { id: draft.id }, at: null }])
})

it.each(['result', 'assistant', 'user'])('keeps Claude plan through split messages and sibling results, resolves on %s', end => {
  const { add, points } = log('claude')
  const assistant = (id: string, content: object[]) => ({ type: 'assistant', message: { id, role: 'assistant', content } })
  const result = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
  add(assistant('msg1', [{ type: 'tool_use', name: 'ExitPlanMode', id: 'plan' }]))
  for (const row of [assistant('msg1', [{ type: 'tool_use', name: 'Read', id: 'read' }]),
    { type: 'user', isMeta: true, message: { content: 'hook completed' } }, result('read')]) {
    add(row)
    expect(points().map(p => p.callId)).toEqual(['plan'])
  }
  add(end === 'result' ? result('plan') : end === 'assistant' ? assistant('msg2', [{ type: 'text', text: '完成' }])
    : { type: 'user', message: { role: 'user', content: '执行计划' } })
  expect(points()).toEqual([])
})

it.each(['rejected', 'error output', 'turn_aborted', 'task_complete', 'error', 'retry error'])('discards an async request before acceptance on %s', end => {
  const { add, points } = log('codex')
  add({ type: 'session_meta', payload: { id: 'thread', source: 'desktop' } })
  const ack = (call_id: string, output: string) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id, output } })
  add({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'call1', arguments: '{}' } })
  add(ack('other', '{"accepted":true}'))
  expect(points()).toEqual([])
  if (end === 'rejected' || end === 'error output') add(ack('call1', end === 'rejected' ? '{"accepted":false}' : 'Error: cancelled'))
  else add({ type: 'event_msg', payload: end === 'retry error' ? { type: 'error', will_retry: true } : { type: end } })
  add(ack('call1', '{"accepted":true}'))
  expect(points()).toEqual([])
})

it.each(['step', 'TURN_FAILED', 'TURN_TIMEOUT', 'ERROR'])('does not revive failed Antigravity questions on replay of %s', failure => {
  const { add, points } = log('antigravity')
  const ask = (step_index: number) => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index,
    tool_calls: [{ name: 'ask_question', args: { questions: [{ question: '选哪个？' }] } }] })
  add(ask(5)); add(ask(6))
  add(failure === 'step' ? { ...ask(6), status: 'ERROR', error: 'tool failed' } :
    { source: 'SYSTEM', type: failure, status: 'ERROR', step_index: 7 })
  add(ask(6)); add(ask(5))
  expect(points().map(p => p.callId)).toEqual(failure === 'step' ? ['step:5'] : [])
  add(ask(8))
  expect(points().at(-1)?.callId).toBe('step:8')
})

it.each(['AskUserQuestion', 'ExitPlanMode', 'request_user_input_async', 'turn-end'])('the main session keeps %s after spawning a later subagent', async tool => {
  const codex = tool === 'request_user_input_async'
  const agent = codex ? 'codex' : 'claude'
  const id = 'aaaaaaaa-1111-2222-3333-0123456789ab'
  const parent = log(agent, '/project/' + id + '.jsonl')
  const child = log(agent, '/project/' + id + '/subagents/agent-test.jsonl')
  if (codex) {
    parent.add({ type: 'session_meta', timestamp: now - 5, payload: { id, cwd: '/project' } })
    child.add({ type: 'session_meta', timestamp: now - 1, payload: { id: 'child', cwd: '/project',
      source: { subagent: { thread_spawn: { parent_thread_id: id } } } } })
    for (const file of [parent, child]) {
      file.add({ type: 'response_item', payload: { type: 'function_call', call_id: 'ask', name: tool, arguments: '{}' } })
      file.add({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'ask', output: '{"accepted":true}' } })
    }
  } else {
    parent.add({ type: 'user', cwd: '/project', timestamp: now - 5, message: { content: '派生子任务' } })
    child.add({ type: 'assistant', cwd: '/project', timestamp: now - 1, isSidechain: true,
      message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'child-ask' }] } })
    parent.add({ type: 'assistant', cwd: '/project', message: tool === 'turn-end'
      ? { stop_reason: 'end_turn', content: [{ type: 'text', text: '继续整理吗？' }] }
      : { content: [{ type: 'tool_use', name: tool, id: 'ask' }] } })
  }
  const { sessionRequests, stuckPoints } = await import('../../src/renderer/workbench/monitor/stuck.ts')
  const sessions = publishDrafts([parent.draft, child.draft], now).sessions
  expect(sessions[0]).toMatchObject({ id: child.draft.id, surface: 'subagent' })
  for (const candidate of [sessions[0]!, { ...sessions[0]!, surface: 'cli' as const, parentId: parent.draft.id }]) {
    const all = [candidate, sessions[1]!]
    const { waitingMessages, owners } = sessionRequests(all, {}, [])
    expect(stuckPoints(all, waitingMessages, owners, [], {}, {}, now)).toMatchObject([
      { session: { id: parent.draft.id }, kind: tool === 'turn-end' ? 'question' : 'native' },
    ])
  }
})

it('removes an accepted async card if the same call later reports a failed output', () => {
  const { add, points } = log('codex')
  add({ type: 'session_meta', payload: { id: 'thread', source: 'desktop' } })
  const output = (accepted: boolean) => ({ type: 'response_item', payload: { type: 'function_call_output',
    call_id: 'async', output: JSON.stringify({ accepted }) } })
  add({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'async' } })
  add(output(true))
  add({ type: 'event_msg', payload: { type: 'task_complete' } })
  expect(points().map(p => p.callId)).toEqual(['async'])
  add(output(false))
  expect(points()).toEqual([])
})

it.each(['claude', 'antigravity', 'codex'] as const)('matches an unnumbered %s question across tail-only and full log reads', product => {
  const ask = product === 'claude' ? { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion' }] } }
    : product === 'antigravity' ? { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'ask_question' }] }
    : { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input' } }
  const header = product === 'codex' ? JSON.stringify({ type: 'session_meta', payload: { id: 'thread', source: 'desktop' } }) + '\n' : ''
  const prefix = header + '{"type":"irrelevant","text":"旧记录"}\n'
  const text = JSON.stringify({ timestamp: now, ...ask }) + '\n'
  const full = log(product), tail = log(product)
  ingestLines(tail.draft, header, now)
  ingestLines(full.draft, prefix + text, now)
  ingestLines(tail.draft, text, now, { offset: Buffer.byteLength(prefix), initialSize: Buffer.byteLength(prefix + text) })
  expect(tail.points()).toHaveLength(1)
  expect(full.points()[0]?.decisionId).toBe(tail.points()[0]?.decisionId)
})

it('retires an indexed Antigravity question on a statusless ERROR and keeps sibling questions on replay', () => {
  const { add, points } = log('antigravity')
  const ask = (step_index: number) => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index,
    tool_calls: [{ name: 'ask_question', args: {} }] })
  add(ask(2)); add(ask(3))
  add({ type: 'ERROR', step_index: 3 })
  expect(points().map(p => p.callId)).toEqual(['step:2'])
  add(ask(3))
  expect(points().map(p => p.callId)).toEqual(['step:2'])
})

it.each([false, true])('clears unnumbered Antigravity questions on a model error with tool calls, indexed error=%s', indexed => {
  const { add, points } = log('antigravity')
  const ask = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'ask_question' }] }
  add({ ...ask, step_index: 1 })
  add(ask)
  expect(points().map(p => p.callId)).toEqual(['step:1', expect.stringMatching(/^byte:/u)])
  add({ ...ask, status: 'ERROR', ...(indexed && { step_index: 2 }) })
  expect(points().map(p => p.callId)).toEqual(['step:1'])
})

it('a failed Claude result closes plan confirmations and preserves unrelated pending questions', () => {
  const { add, points, draft } = log('claude')
  add({ type: 'assistant', message: { id: 'msg_1', content: [
    { type: 'tool_use', name: 'ExitPlanMode', id: 'plan' }, { type: 'tool_use', name: 'AskUserQuestion', id: 'ask' },
  ] } })
  expect(points().map(p => p.callId)).toEqual(['plan', 'ask'])
  add({ type: 'result', is_error: true, errors: ['failed to complete turn'] })
  expect(points().map(p => p.callId)).toEqual(['ask'])
  expect(draft.failure?.kind).toBe('error')
})

it.each(['claude', 'codex'] as const)('a newer top-level %s subagent cannot suppress or supply the project card', agent => {
  const parent = log(agent, '/project/parent.jsonl'), child = log(agent, '/project/child.jsonl')
  for (const file of [parent, child]) {
    const nested = file === child
    const timestamp = nested ? now - 1 : now - 2
    if (agent === 'claude') {
      file.add({ type: 'assistant', timestamp, isSidechain: nested, cwd: '/project', message: { content: [] } })
      file.add({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'ask' }] } })
    } else {
      file.add({ type: 'session_meta', timestamp, payload: { id: nested ? 'child' : 'parent', cwd: '/project',
        source: null, ...(nested && { subagent_history_start_ordinal: 0 }) } })
      file.add({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'ask' } })
    }
  }
  const sessions = publishDrafts([parent.draft, child.draft], now).sessions
  expect(sessions[0]).toMatchObject({ id: child.draft.id, surface: 'subagent' })
  expect(nativePoints(sessions, {}, now).map(p => p.session?.id)).toEqual([parent.draft.id])
})

it('Codex 后台会话恢复到桌面后升级入口，exec 续跑不降级，跳过父会话和子代理的元数据重放', () => {
  const { add, points, draft } = log('codex')
  const meta = (id: string, source: string) => add({ type: 'session_meta', payload: { id, source } })
  meta('thread', 'exec')
  meta('parent', 'desktop')
  expect(draft.surface).toBe('exec')
  meta('thread', 'desktop')
  meta('thread', 'subagent')
  expect(draft.surface).toBe('desktop')
  add({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'interactive' } })
  expect(points().map(point => point.callId)).toEqual(['interactive'])
  // 监控台替你回复时用 exec resume 续跑，桌面会话不能因此降成后台而丢掉待答卡。
  meta('thread', 'exec')
  expect(draft.surface).toBe('desktop')
  expect(points().map(point => point.callId)).toEqual(['interactive'])
  const child = log('codex')
  child.add({ type: 'session_meta', payload: { id: 'child', source: 'subagent' } })
  child.add({ type: 'session_meta', payload: { id: 'child', source: 'desktop' } })
  expect(child.draft.surface).toBe('subagent')
})


it('同线程按发起选择题的回合入口保留待办，包括跨回合才收到的异步确认', () => {
  const { add, points, draft } = log('codex')
  const meta = (source: string, id = 'worker') => add({ type: 'session_meta', payload: { id, source } })
  const ask = (id: string, async: boolean) => add({ type: 'response_item', payload: {
    type: 'function_call', name: async ? 'request_user_input_async' : 'request_user_input', call_id: id } })
  const ack = (id: string) => add({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: '{"accepted":true}' } })
  meta('cli')
  ask('桌面异步', true)
  meta('exec')
  ack('桌面异步')
  meta('cli', 'other')
  meta('subagent')
  ask('后台同步', false)
  ask('后台异步', true)
  meta('desktop')
  ack('后台异步')
  ask('桌面同步', false)
  expect(draft.surface).toBe('desktop')
  expect(points().map(point => point.callId)).toEqual(['桌面异步', '桌面同步'])
})

it('Antigravity 重放原生题只更新选项，保留首次位置和有效期', () => {
  const { add, points } = log('antigravity')
  const ask = { source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 6, tool_calls: [{ name: 'ask_question' }] }
  add({ ...ask, status: 'RUNNING', timestamp: now - 86_400_001 })
  add({ ...ask, status: 'DONE', timestamp: now })
  expect(points()).toEqual([])
})
