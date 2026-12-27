import { expect, it } from 'vitest'
import { failurePreview, groupStream, timelineStream, NO_ARRIVAL, runningToolStep, streamArrival, streamId, streamIdentities, toolSummary, toolsAt } from '../../src/renderer/workbench/monitor/stream.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import type { MonitorMessage } from '../../src/renderer/workbench/monitor/model.ts'

const call = (id: string, command: string): MonitorMessage => ({ id, role: 'tool', kind: 'call', callId: id, toolName: 'exec_command', text: JSON.stringify({ cmd: command }), at: 1 })
const result = (id: string, text: string, status?: 'done' | 'error'): MonitorMessage => ({ id: `result-${id}`, role: 'tool', kind: 'result', callId: id, text, at: 2, ...(status ? { status } : {}) })

it('pairs parallel results by call ID and leaves unmatched results separate', () => {
  const rows = groupStream([call('a', 'npm test'), call('b', 'npm lint'), result('b', 'lint ok', 'done'), result('a', 'Process exited with code 1\nOutput:\nassertion failed', 'error'), result('unknown', 'orphan')])
  expect(rows).toHaveLength(1)
  const group = rows[0]!
  if (group.kind !== 'tools') throw new Error('expected tools')
  expect(group.items.map(item => [item.call?.callId, item.result?.text])).toEqual([['a', 'Process exited with code 1\nOutput:\nassertion failed'], ['b', 'lint ok'], [undefined, 'orphan']])
  expect(toolSummary(group.items[0]?.call).text).toBe('npm test')
  expect(failurePreview(group.items[0]!.result!.text)).toBe('exit 1 · assertion failed')
})

it.each([[null, 'Write', '写入文件'], ['null', 'Edit', '编辑文件'], ['', 'Read', '读取文件']])(
  'shows a file operation without a recorded filename (%s, %s)', (file_path, toolName, text) => {
    expect(toolSummary({ ...call('file', ''), toolName: String(toolName), text: JSON.stringify({ file_path }) })).toEqual({ text, path: false })
  },
)

it('keeps user turns and late tool returns in their original group', () => {
  const human: MonitorMessage = { id: 'u', role: 'user', text: '查看代码', at: 1 }
  const assistant: MonitorMessage = { id: 'answer', role: 'assistant', text: '完成', at: 2 }
  const rows = groupStream([human, call('a', 'npm test'), assistant, result('a', 'ok', 'done')])
  expect(rows.map(row => row.kind)).toEqual(['message', 'tools', 'message'])
  expect(rows[1]?.kind === 'tools' && rows[1].items[0]?.result?.text).toBe('ok')
})


it('summarizes wrapper failures without promoting stdout examples', () => {
  expect(failurePreview('Script failed with exit code 3\n实际失败')).toBe('exit 3 · 实际失败')
  expect(failurePreview('示例 Script failed with exit code 3')).toBe('示例 Script failed with exit code 3')
})


it('uses T3 search label parsing for nested Grep input', () => {
  const search: MonitorMessage = { id: 'grep', role: 'tool', kind: 'call', toolName: 'Grep', text: JSON.stringify({ rawInput: { pattern: 'render', path: '/demo/src' } }), at: 1 }
  expect(toolSummary(search).text).toBe('render · src')
  const url = 'http://localhost/v1/state'
  expect(toolSummary({ ...search, text: JSON.stringify({ rawInput: { pattern: 'render', path: url } }) }).text).toBe('render · ' + url)
})


it('does not guess when a call identifier is ambiguous', () => {
  const rows = groupStream([call('same', 'first'), call('same', 'second'), result('same', 'result')])
  const group = rows[0]!
  if (group.kind !== 'tools') throw new Error('expected tools')
  expect(group.items.map(item => item.result?.text)).toEqual([undefined, undefined, 'result'])
})


it('uses later log records for ties and missing times', () => {
  const messages: MonitorMessage[] = [
    { id: 'old', role: 'user', text: '旧', at: 10 },
    { id: 'same-a', role: 'user', text: '同一时刻一', at: 20 },
    { id: 'same-b', role: 'assistant', text: '同一时刻二', at: 20 },
    { id: 'missing-a', role: 'user', text: '无时间一', at: null },
    { id: 'new', role: 'assistant', text: '新', at: 30 },
    { id: 'missing-b', role: 'assistant', text: '无时间二', at: null },
  ]
  expect(timelineStream(messages).map(entry => entry.kind === 'message' ? entry.message.id : entry.id)).toEqual(['old', 'same-a', 'same-b', 'missing-a', 'new', 'missing-b'])
})


it('puts an undated append last and uses the latest result position for a group', () => {
  const undated: MonitorMessage[] = [{ id: 'a', role: 'user', text: 'A', at: null }, { id: 'b', role: 'assistant', text: 'B', at: null }]
  expect(timelineStream(undated).map(entry => entry.kind === 'message' ? entry.message.id : entry.id)).toEqual(['a', 'b'])
  const rows = timelineStream([call('x', 'test'), { id: 'answer', role: 'assistant', text: '中间', at: null }, { ...result('x', '完成'), at: null }])
  expect(rows.map(entry => entry.kind)).toEqual(['message', 'tools'])
})

it('只把文件字段标为路径，绝对命令、相对脚本和网址保留原文', () => {
  for (const [key, value, path] of [
    ['command', '/usr/bin/git', false], ['cmd', './scripts/build.sh', false],
    ['path', 'http://localhost/v1/state', false], ['url', 'https://example.invalid/v1/state', false],
    ['file_path', '/work/src/autoloop.ts', true],
  ] as const) {
    expect(toolSummary({ ...call('a', ''), text: JSON.stringify({ [key]: value }) })).toEqual({ text: value, path })
  }
})

const text = (id: string, at: number): MonitorMessage => ({ id, role: 'assistant', text: id, at })
function arrival(messages: MonitorMessage[], previous?: MonitorMessage[]) {
  return streamArrival(messages, new Set(timelineStream(messages).map(streamId)), previous && streamIdentities(previous))
}

it('counts a new call in a retained group once and fades only new rendered rows', () => {
  const shown = [call('first', 'pwd')]
  const next = call('second', 'pwd')
  const messages = [...shown, next, { ...next, id: 'duplicate' }, result('second', 'ok'), text('reply', 3)]
  expect(arrival(messages, shown)).toEqual({ count: 2, fadeIds: ['reply'] })
  expect(arrival([...messages, { ...next, id: 'replay' }], messages)).toBe(NO_ARRIVAL)
})

it('counts all arriving rows and staggers batches of at most eight', () => {
  const shown = [text('m1', 1), text('m2', 2)]
  const batch = Array.from({ length: 8 }, (_, index) => text('new-' + index, 10 + index))
  expect(arrival([...shown, ...batch], shown)).toEqual({ count: 8, fadeIds: batch.map(item => item.id) })
  expect(arrival([...shown, ...batch, text('ninth', 18)], shown)).toEqual({ count: 9, fadeIds: [] })
})

it('shows opening, replacement and older history directly, including a regrouped sliding window', () => {
  const shown = [text('m1', 1), text('m2', 2)]
  expect(arrival(shown, shown)).toBe(NO_ARRIVAL)
  expect(arrival(shown)).toBe(NO_ARRIVAL)
  expect(arrival(shown, [])).toBe(NO_ARRIVAL)
  expect(arrival([text('x1', 1), text('x2', 2)], shown)).toBe(NO_ARRIVAL)
  expect(arrival([text('older', 0), ...shown], shown)).toBe(NO_ARRIVAL)
  expect(arrival([text('older', 0), ...shown, text('m3', 3)], shown)).toEqual({ count: 1, fadeIds: ['m3'] })
  const calls = [call('old', 'first'), call('retained', 'second'), ...shown]
  expect(arrival(calls.slice(1), calls)).toBe(NO_ARRIVAL)
})

it('counts a new reply ahead of a tool group moved to the newest end by a late result', () => {
  const shown = [call('tool', 'test'), text('previous', 2)]
  const messages = [...shown, text('reply', 3), { ...result('tool', 'ok'), at: 4 }]
  expect(timelineStream(messages).map(streamId)).toEqual(['previous', 'reply', 'tool'])
  expect(arrival(messages, shown)).toEqual({ count: 1, fadeIds: ['reply'] })
})

function claudeLog() {
  const draft = createDraft({ identity: '/session', product: 'claude', path: '/session' })
  let at = 100
  const emit = (type: string, content: unknown, stop_reason?: string) => {
    ingestLines(draft, JSON.stringify({ type, timestamp: ++at, message: { content, stop_reason } }), at)
    return publishDrafts([draft], at).sessions[0]!
  }
  return {
    prompt: () => emit('user', '继续'),
    call: (id: string) => emit('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command: id } }]),
    result: (id: string, error = false) => emit('user', [{ type: 'tool_result', tool_use_id: id, is_error: error }]),
    end: () => emit('assistant', [{ type: 'text', text: '完成' }], 'end_turn'),
  }
}

it('numbers tools by the turn that started them even when an old tool returns late', () => {
  const log = claudeLog()
  log.prompt()
  expect(runningToolStep(log.call('old'))).toBe(1)
  expect(runningToolStep(log.prompt())).toBeUndefined()
  expect(runningToolStep(log.call('first'))).toBe(1)
  const late = log.result('old')
  expect(late.steps[0]!.at).toBeGreaterThan(late.steps[1]!.at)
  expect(runningToolStep(late)).toBe(1)
  expect(runningToolStep(log.call('second'))).toBe(2)
  expect(runningToolStep(log.end())).toBeUndefined()
})

it('keeps a parallel tool visible after its peer fails and hides it when the tool returns or the turn ends', () => {
  const log = claudeLog()
  log.prompt()
  log.call('first')
  log.call('second')
  const failed = log.result('first', true)
  expect(failed.status).toBe('error')
  expect(runningToolStep(failed)).toBe(2)
  const ended = log.end()
  expect(ended.status).toBe('done')
  expect(runningToolStep(ended)).toBeUndefined()
  log.prompt()
  log.call('last')
  expect(runningToolStep(log.result('last'))).toBeUndefined()
  expect(runningToolStep(undefined)).toBeUndefined()
})

it('keeps the tool ordinal after the event window evicts earlier steps of the turn', () => {
  const log = claudeLog()
  log.prompt()
  for (let i = 1; i <= 80; i++) log.call(String(i))
  expect(runningToolStep(log.call('last'))).toBe(81)
  log.prompt()
  expect(runningToolStep(log.call('new'))).toBe(1)
})

it('starts a Codex turn at a new prompt and ignores a replay of that prompt', () => {
  const draft = createDraft({ identity: '/rollout', product: 'codex', path: '/rollout' })
  const emit = (type: string, payload: object) => {
    ingestLines(draft, JSON.stringify({ type, timestamp: 100, payload }), 100)
    return runningToolStep(publishDrafts([draft], 100).sessions[0])
  }
  const tool = (id: string) => emit('response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: '{"cmd":"pwd"}' })
  expect(tool('old')).toBe(1)
  expect(emit('event_msg', { type: 'user_message', message_id: 'prompt', message: '继续' })).toBeUndefined()
  expect(tool('new')).toBe(1)
  expect(emit('response_item', { type: 'message', role: 'user', id: 'prompt', content: '继续' })).toBe(1)
  expect(emit('event_msg', { type: 'turn_aborted' })).toBeUndefined()
})

function codexCommands() {
  const draft = createDraft({ identity: '/rollout', product: 'codex', path: '/rollout' })
  let at = 100
  const emit = (type: string, payload: object, recorded = true) => {
    at++
    ingestLines(draft, JSON.stringify({ type, timestamp: recorded ? at : undefined, payload }), at)
    return publishDrafts([draft], at).sessions[0]!
  }
  return {
    call: (call_id: string, args: string | object = 'pwd', name = 'exec_command') => emit('response_item', {
      type: 'function_call', name, call_id, arguments: JSON.stringify(typeof args === 'string' ? { cmd: args } : args),
    }),
    wrapper: (call_id: string) => emit('response_item', { type: 'custom_tool_call', name: 'exec', call_id, input: 'run()' }),
    end: (fields: object, recorded = true) => emit('event_msg', { type: 'exec_command_end', command: 'pwd', ...fields }, recorded),
    output: (call_id: string, output: unknown) => emit('response_item', { type: 'function_call_output', call_id, output }),
  }
}

it.each(['exec_command_end', 'command_execution', 'CommandExecution'])('updates the same Codex step on %s and a later failing output', type => {
  const log = codexCommands()
  const first = log.call('a').steps[0]!
  const ended = log.end({ type, call_id: 'a', exit_code: 0 })
  expect(ended.steps).toMatchObject([{ id: first.id, status: 'done' }])
  expect(runningToolStep(log.call('b'))).toBe(2)
  const failed = log.output('a', 'Process exited with code 1\n')
  expect(failed.steps).toMatchObject([{ id: first.id, status: 'error' }, { status: 'running' }])
  expect(failed.attentions).toBeUndefined()
})

it.each(['failed', 'error'])('honors Codex end status %s without an exit code and keeps the original failure key', status => {
  const log = codexCommands()
  const first = log.call('a').steps[0]!
  const end = log.end({ call_id: 'a', command: ['/bin/zsh', '-lc', 'pwd'], status })
  expect(end.steps).toMatchObject([{ id: first.id, label: '/bin/zsh -lc pwd', status: 'error' }])
  const failed = log.output('a', 'Process exited with code 1\n')
  expect(failed.attentions).toBeUndefined()
  const late = log.end({ call_id: 'a', command: 'pwd' })
  expect(late.steps).toMatchObject([{ id: first.id, status: 'error' }])
  expect(late.attentions).toBeUndefined()
  log.call('retry')
  expect(log.output('retry', 'Process exited with code 0\n').attentions ?? []).toEqual([])
})

it('keeps a Codex read path and captures stdout from its wrapped end command', () => {
  const log = codexCommands()
  const read = log.call('read', 'cat src/file.ts').steps[0]!
  const session = log.end({ call_id: 'read', command: ['/bin/zsh', '-lc', 'cat src/file.ts'], aggregated_output: 'source text', exit_code: 1 })
  expect(session.steps).toMatchObject([{ id: read.id, action: 'read', label: 'src/file.ts', status: 'error' }])
  expect(session.reads).toMatchObject([{ path: 'src/file.ts', content: 'source text' }])
})

it('attributes out-of-order Codex read outputs to their own calls, including after completion', () => {
  const log = codexCommands()
  log.call('a', 'cat a.txt')
  log.call('b', 'cat b.txt')
  log.end({ call_id: 'b', stdout: 'B' })
  const ended = log.end({ call_id: 'a', stdout: 'A' })
  expect(ended.reads).toMatchObject([{ path: 'b.txt', content: 'B' }, { path: 'a.txt', content: 'A' }])
  const output = 'Process exited with code 0\nOutput:\nA'
  expect(log.output('a', output).reads).toMatchObject([{ path: 'b.txt', content: 'B' }, { path: 'a.txt', content: output }])
  const late = log.output('a', 'full A')
  expect(late.reads).toMatchObject([{ path: 'b.txt', content: 'B' }, { path: 'a.txt', content: 'full A' }])
  log.call('pwd')
  expect(log.output('pwd', '/project').reads).toEqual(late.reads)
  expect(log.output('unknown', 'unlinked output').reads).toMatchObject([{ path: 'b.txt', content: 'unlinked output' }, { path: 'a.txt', content: 'full A' }])
})

it('keeps a newer parallel failure until a later Codex retry succeeds', () => {
  const log = codexCommands()
  log.call('a')
  log.call('b')
  const failed = log.end({ call_id: 'b', exit_code: 1 })
  expect(failed.attentions).toBeUndefined()
  const late = log.end({ call_id: 'a', exit_code: 0 })
  expect(late.steps.map(step => step.status)).toEqual(['done', 'error'])
  expect(late.attentions).toEqual(failed.attentions)
  log.call('retry')
  expect(log.end({ call_id: 'retry', exit_code: 0 }).attentions ?? []).toEqual([])
})

it('preserves the last recorded step time on an undated Codex end event', () => {
  const log = codexCommands()
  log.call('a')
  const recorded = log.end({ call_id: 'a', exit_code: 0 }).steps[0]!
  const undated = log.end({ call_id: 'a', exit_code: 1 }, false)
  expect(undated.steps).toEqual([{ ...recorded, status: 'error' }])
  expect(undated.attentions).toBeUndefined()
})

it.each([[0, 1], [1, 0]])('keeps the wrapper command and updates its step when the exit code changes from %i to %i', (endCode, outputCode) => {
  const log = codexCommands()
  const step = log.wrapper('wrapper').steps[0]!
  const ended = log.end({ call_id: 'wrapper', command: 'cat README.md', stdout: 'readme', exit_code: endCode })
  expect(ended.reads).toMatchObject([{ path: 'README.md', content: 'readme' }])
  expect(ended.steps).toMatchObject([{ id: step.id, action: 'command', label: '执行工具', command: 'cat README.md', status: endCode ? 'error' : 'running' }])
  expect(ended.attentions?.map(item => item.stepId) ?? []).toEqual([])
  const innerSuccess = log.end({ call_id: 'wrapper', command: 'pwd', exit_code: 0 })
  expect(innerSuccess.steps).toEqual(ended.steps)
  expect(innerSuccess.attentions).toEqual(ended.attentions)
  const final = log.output('wrapper', [
    { type: 'input_text', text: 'Script completed' },
    { type: 'input_text', text: JSON.stringify({ chunk_id: 'c', wall_time_seconds: 1, exit_code: outputCode, output: '' }) },
  ])
  expect(final.steps).toMatchObject([{ id: step.id, action: 'command', label: '执行工具', status: outputCode ? 'error' : 'done' }])
  expect(final.attentions?.map(item => item.stepId) ?? []).toEqual([])
  expect(final.reads).toEqual(ended.reads)
  const late = log.end({ call_id: 'wrapper', command: ['/bin/zsh', '-lc', 'cat late.txt'], [endCode ? 'output' : 'aggregated_output']: 'late text', exit_code: endCode })
  expect(late.reads).toMatchObject([{ path: 'README.md', content: 'readme' }, { path: 'late.txt', content: 'late text' }])
  expect(late.steps).toEqual(final.steps)
  expect(late.attentions).toEqual(final.attentions)
})

it('appends an independent Codex step for a missing, unknown or evicted call ID', () => {
  const log = codexCommands()
  const first = log.call('evicted').steps[0]!
  expect(log.end({ exit_code: 0 }).steps).toMatchObject([{ id: first.id, status: 'running' }, { status: 'done' }])
  expect(log.end({ call_id: 'unknown', exit_code: 1 }).steps).toHaveLength(3)
  for (let i = 0; i < 78; i++) log.end({ command: 'echo waiting' })
  const late = log.end({ call_id: 'evicted', command: 'cat late.txt', stdout: 'late content' })
  expect(late.steps).toHaveLength(80)
  expect(late.steps.at(-1)).toMatchObject({ action: 'read', label: 'late.txt', status: 'done' })
  expect(late.steps.some(step => step.id === first.id)).toBe(false)
  expect(late.reads).toMatchObject([{ path: 'late.txt', content: 'late content' }])
})

it('keeps a replayed Antigravity tool in its original turn', () => {
  const draft = createDraft({ identity: '/trajectory', product: 'antigravity', path: '/trajectory' })
  const emit = (row: object) => {
    ingestLines(draft, JSON.stringify({ created_at: 100, ...row }), 100)
    return runningToolStep(publishDrafts([draft], 100).sessions[0])
  }
  const tool = (step_index: number, status: string) => emit({
    step_index, source: 'MODEL', status, tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }],
  })
  expect(tool(1, 'RUNNING')).toBe(1)
  expect(emit({ source: 'USER', type: 'USER_INPUT', step_index: 2, content: '继续' })).toBeUndefined()
  expect(tool(3, 'RUNNING')).toBe(1)
  expect(tool(1, 'DONE')).toBe(1)
  expect(tool(3, 'DONE')).toBeUndefined()
})

// 防什么：标题上写的时间和排序用的时间各算各的，回执没按先后回来时两处对不上。
it('一组工具的时间取里面最晚的一次，和回执先后、最后一项有没有时间无关', () => {
  const at = (value: number | null) => ({ at: value }) as never
  expect(toolsAt([{ call: at(1), result: at(4) }, { call: at(2), result: at(3) }])).toBe(4)
  expect(toolsAt([{ call: at(1), result: at(2) }, { call: at(null) }])).toBe(2)
  expect(toolsAt([{ call: at(null) }])).toBeNull()
})
