/** Selected transcript parsing keeps tool activity separate from human and assistant messages. */
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import type { MonitorBridge, MonitorLog } from '../../src/renderer/workbench/monitor/model.ts'
import { splitInjected } from '../../src/renderer/workbench/monitor/fold.ts'
import { MONITOR_READ_MAX } from '../../src/renderer/workbench/monitor/model.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'

const line = (value: unknown) => `${JSON.stringify(value)}\n`

function paddedRecord(fields: object, bytes: number) {
  const row = (padding: string) => line({ ...fields, padding })
  return Buffer.from(row('x'.repeat(bytes - Buffer.byteLength(row('')))))
}

function claudeRecord(type: 'user' | 'assistant', text: string, bytes: number) {
  return paddedRecord({ type, uuid: text, timestamp: 100, message: { content: [{ type: 'text', text }] } }, bytes)
}

// Each reader sees the same append immediately after its first host read, including during cold tail discovery.
function readersAcrossAppend(bytes: Buffer, initialSize: number) {
  function source() {
    let size = initialSize
    const file = (): MonitorLog => ({ product: 'claude', path: '/growing', identity: 'a', size, stamp: String(size) })
    const bridge: MonitorBridge = {
      files: async () => [file()],
      read: async (_path, offset, max) => {
        const part = bytes.subarray(offset, Math.min(size, offset + max))
        const result = { data: part, bytes: part.length, version: String(size), size }
        size = bytes.length
        return result
      },
      readText: async () => null, usage: async () => null, subscribe: () => () => {},
    }
    return { bridge, file }
  }
  const summaries = source()
  const conversations = source()
  const cursors = new Map<string, LogCursor>()
  const reader = createConversationCursor('claude:/growing', conversations.file())
  return async () => ({
    summary: (await pollMonitor(summaries.bridge, cursors, 100)).sessions[0],
    conversation: await pollConversation(conversations.bridge, reader, conversations.file()),
  })
}

it('resumes an unfinished first record at byte zero when appended replies cross multiple windows', async () => {
  const poll = readersAcrossAppend(Buffer.concat([
    claudeRecord('user', 'prompt', 1_000_000),
    claudeRecord('assistant', 'middle reply', 100_000),
    claudeRecord('assistant', 'last reply', 1_490_000),
  ]), 950_000)
  const first = await poll()
  expect(first.summary).toBeUndefined()
  expect(first.conversation.messages).toEqual([])
  await poll()
  const final = await poll()
  expect.soft(final.summary).toMatchObject({ prompt: 'prompt', replyCount: 2 })
  expect.soft(final.conversation.messages.map(m => m.text)).toEqual(['prompt', 'middle reply', 'last reply'])
  expect((await poll()).conversation.messages).toBe(final.conversation.messages)
})

it.each([1, 2, 3])('keeps a window-sized reply after trimming %i bytes during concurrent tail growth', async (trim) => {
  const poll = readersAcrossAppend(Buffer.concat([
    claudeRecord('user', 'history', 500_000 + trim),
    claudeRecord('assistant', 'boundary reply', MONITOR_READ_MAX + 1 - trim),
    claudeRecord('assistant', 'later reply', 200),
  ]), 2_000_000)
  await poll()
  let final = await poll()
  // 上一轮清单在大记录末尾前一个字节处截止，核实剩余字节后再续读下一条。
  if (final.summary?.replyCount !== 2 || final.conversation.messages.length < 2) final = await poll()
  expect.soft(final.summary?.replyCount).toBe(2)
  expect(final.conversation.messages.map(m => m.text)).toEqual(['boundary reply', 'later reply'])
})

async function fileBridge(home: string, files: MonitorBridge['files'] = async () => []): Promise<MonitorBridge> {
  const modulePath = pathToFileURL(resolve('src/main/generation-monitor.ts')).href
  const host: {
    readGenerationSlice(path: string, offset: number, max: number, roots: readonly string[]): ReturnType<MonitorBridge['read']>
  } = await import(/* @vite-ignore */ modulePath)
  return {
    files, read: (file, offset, max) => host.readGenerationSlice(file, offset, max, [home]),
    usage: async () => null, readText: async () => null, subscribe: () => () => {},
  }
}

it.each(['claude', 'codex', 'antigravity-cli'] as const)('%s 从日志读取以系统提示开头的提问，保留折叠原文和真实正文', async product => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-mixed-prompt-'))
  try {
    const path = join(home, 'fixture.jsonl')
    const block = '<system-reminder>系统提示</system-reminder>'
    const question = '修一下书单页'
    const text = block + '\n' + question
    const rows = product === 'claude' ? [{ type: 'user', message: { content: [{ type: 'text', text }] } }]
      : product === 'antigravity-cli' ? [{ type: 'USER_INPUT', source: 'USER', content: text }]
      : [{ type: 'session_meta', payload: { id: 'mixed' } },
        { type: 'event_msg', payload: { type: 'user_message', message: text } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }]
    await writeFile(path, rows.map(line).join(''))
    const cursor = createConversationCursor('mixed', { path, identity: path, product })
    const conversation = await pollConversation(await fileBridge(home), cursor)
    expect(conversation.messages).toEqual([expect.objectContaining({ role: 'user', text })])
    expect(splitInjected(conversation.messages[0]!.text)).toEqual({ kind: 'system', body: question, injected: block })
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('Claude 日志保留正文中的命令标签示例，夹带提示的后台消息仍按原类型过滤', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-literal-tags-'))
  try {
    const path = join(home, 'fixture.jsonl')
    const sample = '请解释 `<command-name>部署</command-name>` 的写法'
    const fenced = '请解释代码示例\n```xml\n<command-name>部署</command-name>\n```'
    const hidden = '<agent-message from="other">后台消息\n<system-reminder>提示</system-reminder>\n</agent-message>'
    await writeFile(path, [hidden, sample, fenced].map(content => line({ type: 'user', message: { content } })).join(''))
    const cursor = createConversationCursor('literal', { path, identity: path, product: 'claude' })
    const conversation = await pollConversation(await fileBridge(home), cursor)
    expect(conversation.messages.map(message => message.text)).toEqual([sample, fenced])
  } finally { await rm(home, { recursive: true, force: true }) }
})

it.each(['ascii', 'utf8'])('reads the same long Claude record in both views after a split %s write', async (split) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-claude-append-'))
  try {
    const path = join(home, 'fixture.jsonl')
    const now = 1_780_000_000_000
    const row = (content: string) => line({ type: 'user', timestamp: now, message: { content } })
    const suffix = '完整记录'
    const prompt = 'x'.repeat(930_132 - Buffer.byteLength(row(suffix))) + suffix
    const bytes = Buffer.from(row(prompt))
    const cut = split === 'ascii' ? bytes.length - 3 : bytes.indexOf(Buffer.from('录')) + 1
    const log = async (): Promise<MonitorLog> => {
      const { size } = await stat(path)
      return { path, product: 'claude', identity: path, size, stamp: String(size) }
    }
    const bridge = await fileBridge(home, async () => [await log()])
    const summaries = new Map<string, LogCursor>()
    await writeFile(path, bytes.subarray(0, cut))
    const reader = createConversationCursor(`claude:${path}`, await log())
    expect((await pollMonitor(bridge, summaries, now)).sessions).toHaveLength(0)
    expect((await pollConversation(bridge, reader, await log())).messages).toHaveLength(0)
    expect.soft(summaries.get(path)?.offset).toBe(0)
    expect.soft(reader.offset).toBe(0)
    await appendFile(path, bytes.subarray(cut))
    const summary = await pollMonitor(bridge, summaries, now)
    expect.soft(summary.sessions[0]?.prompt).toBe(prompt.slice(0, 80_000))
    const conversation = await pollConversation(bridge, reader, await log())
    expect(conversation.messages).toHaveLength(1)
    expect(conversation.messages[0]?.text).toBe(prompt)
  } finally { await rm(home, { recursive: true, force: true }) }
})

it.each(['claude', 'codex'] as const)('keeps new %s replies when rolling after reading 3,100,000 bytes from zero', async (product) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-conversation-window-'))
  try {
    const path = join(home, 'fixture.jsonl')
    const file = async (): Promise<MonitorLog> => {
      const { size } = await stat(path)
      return { path, product, identity: path, size, stamp: String(size) }
    }
    const bridge = await fileBridge(home, async () => [await file()])
    const summaries = new Map<string, LogCursor>()
    const reader = createConversationCursor(product + ':' + path, { identity: path, path, product })
    const poll = async () => ({
      summary: (await pollMonitor(bridge, summaries, 100)).sessions[0],
      conversation: await pollConversation(bridge, reader, await file()),
    })
    const record = (role: 'user' | 'assistant', text: string, bytes: number) => product === 'claude'
      ? claudeRecord(role, text, bytes)
      : paddedRecord({ type: 'event_msg', payload: { type: role === 'user' ? 'user_message' : 'agent_message', message: text } }, bytes)
    const first = product === 'claude' ? record('user', 'prompt', 1_000_000)
      : paddedRecord({ type: 'session_meta', payload: { id: 'rollout' } }, 1_000_000)
    await writeFile(path, first.subarray(0, 950_000))
    await poll()
    expect(reader.offset).toBe(0)
    await appendFile(path, Buffer.concat([
      first.subarray(950_000), record('user', 'history one', 1_050_000), record('user', 'history two', 1_050_000),
    ]))
    for (let i = 0; i < 3; i++) await poll()
    expect(reader.offset).toBe(3_100_000)
    await appendFile(path, Buffer.concat([
      record('assistant', 'first new reply', 100_000), record('assistant', 'second new reply', 1_500_000),
    ]))
    const next = await poll()
    expect(next.conversation.messages.at(-1)?.text).toBe('first new reply')
    const result = await poll()
    expect(result.summary?.replyCount).toBe(2)
    expect(result.conversation.limited).toBe(false)
    const replies = result.conversation.messages.filter(m => m.role === 'assistant')
    expect(replies.map(m => m.text)).toEqual(['first new reply', 'second new reply'])
    expect((await poll()).conversation.messages).toBe(result.conversation.messages)
    if (product === 'codex') {
      expect(replies.map(m => m.id)).toEqual([path + ':assistant:byte:3100000:0', path + ':assistant:byte:3200000:0'])
      await appendFile(path, line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'first new reply' } }))
      const upgraded = await poll()
      expect(upgraded.conversation.messages.filter(m => m.text === 'first new reply').map(m => m.id)).toEqual([path + ':assistant:byte:3100000:0'])
    }
  } finally { await rm(home, { recursive: true, force: true }) }
})

it.each(['claude', 'codex'] as const)('retains visible history and correlates %s tool results until a rolling window overlaps', async (product) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-rolling-tool-'))
  try {
    const path = join(home, 'fixture.jsonl')
    const bridge = await fileBridge(home)
    const cursor = createConversationCursor(product, { identity: path, path, product })
    const poll = () => pollConversation(bridge, cursor)
    const isCodex = product === 'codex'
    const toolName = isCodex ? 'exec' : 'Bash'
    const reply = (text: string) => isCodex
      ? { type: 'event_msg', payload: { type: 'agent_message', message: text } }
      : { type: 'assistant', message: { content: [{ type: 'text', text }] } }
    const call = isCodex
      ? { type: 'response_item', payload: { type: 'custom_tool_call', name: toolName, call_id: 'c1', input: 'run' } }
      : { type: 'assistant', message: { content: [{ type: 'tool_use', name: toolName, id: 'c1' }] } }
    const result = isCodex
      ? { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Script failed' }] } }
      : { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: 'failed' }] } }
    await writeFile(path, (isCodex ? line({ type: 'session_meta', payload: { id: 'rollout' } }) : '') + line(reply('history')))
    await poll()
    await appendFile(path, paddedRecord({ type: 'padding' }, MONITOR_READ_MAX))
    await poll()
    await appendFile(path, paddedRecord(call, MONITOR_READ_MAX))
    const before = await poll()
    expect(before.messages.map(m => m.kind ?? m.text)).toEqual(['history', 'call'])

    // The raw tail starts two bytes before the cursor, inside the previous record.
    const bytes = paddedRecord(result, MONITOR_READ_MAX)
    await appendFile(path, bytes.subarray(0, -2))
    const partial = await poll()
    expect.soft(partial.messages).toBe(before.messages)
    await appendFile(path, bytes.subarray(-2))
    const complete = await poll()
    expect.soft(complete.messages.map(m => m.kind ?? m.text)).toEqual(['history', 'call', 'result'])
    expect.soft(complete.messages.at(-1)).toMatchObject({ callId: 'c1', toolName, status: 'error' })

    await appendFile(path, line(reply('recent')))
    await poll()
    await appendFile(path, line(reply('latest')))
    const trimmed = await poll()
    expect(trimmed.messages.map(m => m.text)).toEqual(['recent', 'latest'])
    expect(trimmed.limited).toBe(true)
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('retains the Codex conversation when a window is appended after the incremental read returns zero bytes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-rolling-append-'))
  try {
    const path = join(home, 'fixture.jsonl')
    const bridge = await fileBridge(home)
    const cursor = createConversationCursor('rollout', { identity: path, path, product: 'codex' })
    const reply = (message: string) => ({ type: 'event_msg', payload: { type: 'agent_message', message } })
    await writeFile(path, line({ type: 'session_meta', payload: { id: 'rollout' } }) + line(reply('history')))
    await pollConversation(bridge, cursor)
    for (const message of ['first', 'second']) {
      await appendFile(path, paddedRecord(reply(message), MONITOR_READ_MAX))
      await pollConversation(bridge, cursor)
    }
    const history = cursor.messages
    expect(history.map(m => m.text)).toEqual(['history', 'first', 'second'])
    const concurrent = await pollConversation({
      ...bridge,
      read: async (file, offset, max) => {
        const slice = await bridge.read(file, offset, max)
        if (slice?.bytes === 0 && offset === slice.size) await appendFile(path, paddedRecord(reply('new'), MONITOR_READ_MAX))
        return slice
      },
    }, cursor)
    expect(concurrent.messages).toBe(history)
    const next = await pollConversation(bridge, cursor)
    expect(next.messages.map(m => m.text)).toEqual(['history', 'first', 'second', 'new'])
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('reads only visible messages for all three transcript formats', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-conversation-'))
  const path = join(home, 'fixture.jsonl')
  const bridge = await fileBridge(home)
  const cases: { product: MonitorLog['product']; lines: unknown[]; expected: string[] }[] = [
    { product: 'codex', lines: [
      { type: 'session_meta', payload: { id: 'demo' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '请检查' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请检查' }] } },
      { type: 'response_item', payload: { type: 'reasoning', summary: [{ text: '不可显示的思考' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '已完成' }] } },
    ], expected: ['请检查', '已完成'] },
    { product: 'claude', lines: [
      { type: 'user', message: { content: '请验证' } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '不可显示的思考' }, { type: 'tool_use', name: 'Read' }, { type: 'text', text: '验证完成' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: '不可显示的工具回执' }] } },
    ], expected: ['请验证', '验证完成'] },
    { product: 'antigravity', lines: [
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', step_index: 1, tool_calls: [], content: [{ text: '请整理' }, { type: 'thinking', text: '不可显示的思考' }] },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 2, content: '整理完成', thinking: '不可显示的思考', tool_calls: [{ name: 'write' }] },
      { source: 'USER', type: 'SYSTEM', content: '不可显示的系统说明' },
      { source: 'MODEL', type: 'USER_INPUT', step_index: 3, content: [{ text: '补充说明' }] },
    ], expected: ['请整理', '整理完成', '补充说明'] },
  ]
  for (const item of cases) {
    await writeFile(path, item.lines.map(line).join(''))
    const cursor = createConversationCursor(`${item.product}:${path}`, { identity: path, path, product: item.product })
    const result = await pollConversation(bridge, cursor)
    expect(result.messages.filter(message => message.role !== 'tool').map(message => message.text)).toEqual(item.expected)
    expect((await pollConversation(bridge, cursor)).messages).toBe(result.messages)
  }
})

it('tails a large session, retains UTF-8 fragments and resets on truncation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-conversation-large-'))
  await mkdir(home, { recursive: true })
  const path = join(home, 'large.jsonl')
  const bridge = await fileBridge(home)
  const meta = line({ type: 'session_meta', payload: { id: 'demo' } })
  const filler = line({ type: 'unknown', filler: 'x'.repeat(990) })
  const history = Array.from({ length: 410 }, (_, index) => line({ type: 'event_msg', payload: { type: 'user_message', message: `合成 ${index}` } })).join('')
  await writeFile(path, meta + filler.repeat(6100) + history)
  const cursor = createConversationCursor(`codex:${path}`, { identity: path, path, product: 'codex' })
  const first = await pollConversation(bridge, cursor)
  expect(first.limited).toBe(true)
  expect(first.messages).toHaveLength(400)
  const encoded = Buffer.from(line({ type: 'event_msg', payload: { type: 'agent_message', message: '中文增量' } }))
  const split = encoded.indexOf(Buffer.from('中')) + 1
  await appendFile(path, encoded.subarray(0, split))
  expect((await pollConversation(bridge, cursor)).messages.at(-1)?.text).not.toBe('中文增量')
  await appendFile(path, encoded.subarray(split))
  expect((await pollConversation(bridge, cursor)).messages.at(-1)?.text).toBe('中文增量')
  expect((await pollConversation(bridge, cursor)).messages.filter(item => item.text === '中文增量')).toHaveLength(1)
  await writeFile(path, '')
  expect((await pollConversation(bridge, cursor)).messages).toEqual([])
})


it('streams recorded tool calls and replies without duplicating or exposing system text', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-stream-'))
  const path = join(home, 'stream.jsonl')
  const bridge = await fileBridge(home)
  const examples = [
    { product: 'codex' as const, initial: [
      { type: 'session_meta', payload: { id: 'demo' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '请修改\n  const x = 1' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"npm test","password":"FAKE_SECRET_VALUE"}' } },
    ], appended: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 1\n失败' } }, name: 'exec_command', status: 'error' },
    { product: 'claude' as const, initial: [
      { type: 'user', message: { content: '请修改\n  const x = 1' } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '私有推理' }, { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } }] } },
    ], appended: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: '失败' }] } }, name: 'Bash', status: 'error' },
    { product: 'antigravity' as const, initial: [
      { source: 'USER', type: 'USER_INPUT', step_index: 1, content: '请修改\n  const x = 1' },
      { source: 'MODEL', type: 'tool', step_index: 2, tool_calls: [{ name: 'run_command', args: { command: 'npm test' } }] },
    ], appended: { source: 'MODEL', type: 'tool', step_index: 2, status: 'ERROR', tool_calls: [{ id: 'ag-call', name: 'run_command', args: { command: 'npm test' }, result: '测试失败' }] }, name: 'run_command', status: 'error' },
  ]
  for (const item of examples) {
    await writeFile(path, item.initial.map(line).join(''))
    const cursor = createConversationCursor(item.product, { identity: path, path, product: item.product })
    const before = await pollConversation(bridge, cursor)
    expect(before.messages.some(message => message.text.includes('  const x = 1'))).toBe(true)
    expect(before.messages.find(message => message.toolName === item.name)?.text).toContain('npm test')
    expect(JSON.stringify(before.messages)).not.toContain('FAKE_SECRET_VALUE')
    expect(before.messages.find(message => message.toolName === item.name)?.status).toBeUndefined()
    await appendFile(path, line(item.appended))
    const after = await pollConversation(bridge, cursor)
    expect(after.messages[0]).toBe(before.messages[0])
    expect(after.messages.findLast(message => message.toolName === item.name)?.status).toBe(item.status)
    if (item.product === 'antigravity') expect(after.messages.find(message => message.kind === 'result')?.text).toBe('测试失败')
    expect((await pollConversation(bridge, cursor)).messages).toEqual(after.messages)
    expect(JSON.stringify(after.messages)).not.toContain('私有推理')
  }
})

it('recognizes Codex wrapper results only for the matching exec envelope', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-wrapper-'))
  const path = join(home, 'wrapper.jsonl')
  const bridge = await fileBridge(home)
  const wrap = (type: string, payload: object) => line({ type: 'response_item', payload: { type, ...payload } })
  await writeFile(path, line({ type: 'session_meta', payload: { id: 'demo' } })
    + wrap('custom_tool_call', { name: 'exec', call_id: 'bad', input: 'run' })
    + wrap('custom_tool_call_output', { call_id: 'bad', output: [{ type: 'input_text', text: 'Script failed with exit code 1' }] })
    + wrap('custom_tool_call', { name: 'exec', call_id: 'good', input: 'run' })
    + wrap('custom_tool_call_output', { call_id: 'good', output: [{ type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: JSON.stringify({ chunk_id: 'x', wall_time_seconds: 1, exit_code: 0, output: 'ok' }) }] })
    + wrap('function_call', { name: 'exec_command', call_id: 'example', arguments: '{}' })
    + wrap('function_call_output', { call_id: 'example', output: 'example: Script failed with exit code 1' }))
  const messages = (await pollConversation(bridge, createConversationCursor('demo', { identity: path, path, product: 'codex' }))).messages
  expect(messages.find(message => message.kind === 'result' && message.callId === 'bad')?.status).toBe('error')
  expect(messages.find(message => message.kind === 'result' && message.callId === 'good')?.status).toBe('done')
  expect(messages.find(message => message.kind === 'result' && message.callId === 'example')?.status).toBeUndefined()
})

it('prefers each Codex message occurrence across appended layers and preserves repeated prompts and prior snapshots', async () => {
  const cursor = createConversationCursor('codex:/layered', { identity: '/layered', path: '/layered', product: 'codex' })
  let text = line({ type: 'session_meta', payload: { id: 'layered' } })
  const append = (type: string, payload: object) => { text += line({ type, payload }) }
  const bridge: MonitorBridge = {
    usage: async () => null, files: async () => [], readText: async () => null, subscribe: () => () => {},
    read: async (_path, offset) => {
      const bytes = Buffer.from(text)
      const part = bytes.subarray(offset)
      return { data: part, bytes: part.length, version: String(bytes.length), size: bytes.length }
    },
  }
  const assistantId = '/layered:assistant:byte:' + Buffer.byteLength(text) + ':0'
  append('event_msg', { type: 'agent_message', message: '间隔' })
  const firstPrompt = '/layered:user:byte:' + Buffer.byteLength(text) + ':0'
  append('event_msg', { type: 'user_message', message: '同一提问' })
  const secondPrompt = '/layered:user:byte:' + Buffer.byteLength(text) + ':0'
  append('event_msg', { type: 'user_message', message: '同一提问' })
  const before = await pollConversation(bridge, cursor)
  append('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: '同一提问' } })
  const middle = await pollConversation(bridge, cursor)
  expect(middle.messages.map(item => item.id)).toEqual([assistantId, secondPrompt, firstPrompt])
  append('response_item', { type: 'message', role: 'user', content: '同一提问' })
  const after = await pollConversation(bridge, cursor)
  expect(after.messages.map(item => item.id)).toEqual([assistantId, secondPrompt, firstPrompt])
  expect(after.messages[0]).toBe(before.messages[0])
  expect(after.messages[1]).toBe(before.messages[2])
  expect(after.messages[2]).toBe(before.messages[1])
  expect(before.messages.map(item => item.id)).toEqual([assistantId, firstPrompt, secondPrompt])
  append('event_msg', { type: 'agent_message', message: '新回复' })
  const latest = await pollConversation(bridge, cursor)
  expect(latest.messages.slice(0, -1).map(item => item.id)).toEqual(after.messages.map(item => item.id))
  expect(latest.messages.at(-1)?.text).toBe('新回复')
})

it('bounds Antigravity and Codex messages and releases completed tool calls', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-conversation-limits-'))
  try {
    const path = join(home, 'window.jsonl')
    const bridge = await fileBridge(home)
    const ag = createConversationCursor('ag', { identity: path, path, product: 'antigravity' })
    const messages = Array.from({ length: 401 }, (_, i) =>
      line({ step_index: i, type: 'MESSAGE', source: 'MODEL', content: String(i) }))
    await writeFile(path, messages.join(''))
    const view = await pollConversation(bridge, ag)
    expect(view.limited).toBe(true)
    expect(view.messages).toHaveLength(400)
    expect(view.messages[0]?.text).toBe('1')
    expect(view.messages.at(-1)?.text).toBe('400')

    const codex = createConversationCursor('codex', { identity: path, path, product: 'codex' })
    const rows = Array.from({ length: 1201 }, (_, i) => {
      const call = { name: 'exec', type: 'custom_tool_call', call_id: String(i), input: 'command' }
      const result = { type: 'custom_tool_call_output', call_id: String(i), output: [{ type: 'input_text', text: 'Script failed' }] }
      return line({ type: 'response_item', payload: call }) + line({ type: 'response_item', payload: result })
    })
    await writeFile(path, line({ type: 'session_meta', payload: { id: 'codex' } }) + rows.join(''))
    const final = await pollConversation(bridge, codex)
    expect(final.error).toBeUndefined()
    expect(final.messages.at(-1)).toMatchObject({ callId: '1200', status: 'error' })
    expect(codex.calls.size).toBe(0)
    expect(codex.codexLines.size).toBe(400)
    expect(final.messages).toHaveLength(400)
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('keeps the last complete window when reopening a truncated transcript fails', async () => {
  const cursor = createConversationCursor('claude:/reopen', { identity: '/reopen', path: '/reopen', product: 'claude' })
  const message = (content: string) => Buffer.from(line({ type: 'user', message: { content } }))
  let body = message('第一次成功读取的正文')
  let refuseHead = false
  const bridge: MonitorBridge = {
    usage: async () => null, files: async () => [], readText: async () => null, subscribe: () => () => {},
    read: async (_path, offset) => {
      if (refuseHead && offset === 0) return null
      const bytes = body.subarray(offset)
      return { data: bytes, bytes: bytes.length, version: String(body.length), size: body.length }
    },
  }
  const original = await pollConversation(bridge, cursor)
  body = message('新正文')
  refuseHead = true
  const failed = await pollConversation(bridge, cursor)
  expect(failed.error).toBe(true)
  expect(failed.messages).toBe(original.messages)
  refuseHead = false
  const recovered = await pollConversation(bridge, cursor)
  expect(recovered.error).toBeUndefined()
  expect(recovered.messages.map(item => item.text)).toEqual(['新正文'])
  expect((await pollConversation(bridge, cursor)).messages).toBe(recovered.messages)
})

it('Codex 扫描和对话使用相同事件时间及稳定消息标识', async () => {
  const file = { path: '/event-clock', product: 'codex' as const, identity: 'clock', size: 0, stamp: 'v1' }
  let text = line({ type: 'session_meta', payload: { id: 'clock' } }) + '非 JSON 日志行\n'
  const cursors = new Map<string, LogCursor>()
  const reader = createConversationCursor('codex:' + file.path, file)
  const bridge: MonitorBridge = { files: async () => [file], usage: async () => null, readText: async () => null, subscribe: () => () => {},
    read: async (_path, offset) => {
      const part = Buffer.from(text).subarray(offset)
      return { data: part, bytes: part.length, size: file.size, version: file.stamp }
    } }
  const message = '待你处理：请选择'
  const events = [
    { internal_chat_message_metadata_passthrough: { create_time: 5 }, completed_at_ms: 4000, completed_at: 3, started_at: 2 },
    { completed_at_ms: 4000, completed_at: 3, started_at: 2 }, { completed_at: 3, started_at: 2 }, { started_at: 2 }, {},
  ]
  for (const [index, times] of events.entries()) {
    text += line({ type: 'event_msg', timestamp: new Date(1000).toISOString(), payload: { type: 'agent_message', message, ...times } })
    file.size = Buffer.byteLength(text)
    file.stamp = String(file.size)
    const scan = (await pollMonitor(bridge, cursors, 10_000)).sessions[0]!.decisionMessage!
    const visible = (await pollConversation(bridge, reader, file)).messages.at(-1)!
    expect(scan).toEqual(visible)
    expect(scan.at).toBe((5 - index) * 1000)
    expect(scan.id).not.toBe('')
  }
})
