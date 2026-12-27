import { expect, it, vi } from 'vitest'
import * as codex from '../../src/renderer/workbench/vendor/agent-timeline/codex.mjs'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { MONITOR_READ_MAX, type MonitorBridge } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { searchMonitor } from '../../src/renderer/workbench/monitor/search.ts'

const now = 1_780_000_000_000
const line = (type: string, payload: object) => JSON.stringify({ timestamp: now, type, payload }) + '\n'
const header = line('session_meta', { id: 'bench' })
const reply = (text: string) => line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })

it('reuses all 100 idle sessions and the 400-message window of a 5 MiB rollout, then adapts one appended row', async () => {
  const rows = [header]
  for (let bytes = header.length, i = 0; bytes < 5 * 1024 * 1024; i++) {
    const row = reply('result ' + i)
    rows.push(row)
    bytes += row.length
  }
  const bodies = Array.from({ length: 100 }, (_, i) => Buffer.from(i === 0 ? rows.join('') : header + reply('result ' + i)))
  const list = () => bodies.map((body, i) => ({ path: String(i), product: 'codex' as const, identity: String(i), size: body.length, stamp: String(body.length) }))
  const read = vi.fn(async (path: string, offset: number, max: number) => {
    const body = bodies[Number(path)]!
    const part = body.subarray(offset, offset + max)
    return { data: part, bytes: part.length, version: String(body.length), size: body.length }
  })
  const bridge: MonitorBridge = {
    files: async () => list(), read, usage: async () => null, readText: vi.fn(async () => null), subscribe: () => () => {},
  }
  const logs = new Map<string, LogCursor>()
  const reader = createConversationCursor('codex:0', list()[0]!)
  const poll = async (at: number) => ({
    summary: await pollMonitor(bridge, logs, at),
    body: await pollConversation(bridge, reader, logs.get('0')!.observed),
  })

  // 先完成冷启动的中段核验，随后才测量空闲轮次和追加轮次的读取量。
  let first = await poll(now)
  for (let i = 0; i < 24 && logs.get('0')?.middle; i++) first = await poll(now)
  expect(logs.get('0')?.middle?.scan.position, '中段扫描应在 24 轮内完成，实际值为最后读取偏移').toBeUndefined()
  expect(first.summary.sessions).toHaveLength(100)
  expect(first.body.messages).toHaveLength(400)
  read.mockClear()
  const adapter = vi.spyOn(codex, 'parseCodex')
  try {
    const idle = await poll(now + 1500)
    expect(read).not.toHaveBeenCalled()
    expect(bridge.readText).not.toHaveBeenCalled()
    expect(adapter).not.toHaveBeenCalled()
    expect(idle.summary.sessions.every((session, i) => session === first.summary.sessions[i])).toBe(true)
    expect(idle.body.messages).toBe(first.body.messages)

    const offset = bodies[0]!.length
    bodies[0] = Buffer.concat([bodies[0]!, Buffer.from(reply('appended'))])
    const updated = await poll(now + 3000)
    expect(read.mock.calls.map(([path, offset]) => [path, offset])).toEqual([['0', offset], ['0', offset]])
    expect(adapter.mock.calls.map(([rows]) => rows.length)).toEqual([1])
    expect(updated.summary.sessions.filter((session, i) => session === first.summary.sessions[i])).toHaveLength(99)
    expect(updated.body.messages.at(-1)?.text).toBe('appended')
    expect(updated.body.messages.slice(0, -1).every((message, i) => message === first.body.messages[i + 1])).toBe(true)
  } finally { adapter.mockRestore() }
})

it('invalidates the affected session at file freshness, activity expiry and parent resolution', () => {
  const child = createDraft({ identity: '/child', path: '/child', product: 'codex' })
  const parent = createDraft({ identity: '/parent', path: '/parent', product: 'codex' })
  ingestLines(child, line('session_meta', { id: 'child', parent_thread_id: 'parent' })
    + line('event_msg', { type: 'patch_apply_end', changes: { 'a.ts': { type: 'add' } } }), now)
  const get = (at: number) => publishDrafts([child, parent], at).sessions[0]!
  const fresh = get(now)
  expect(get(now + 19_999)).toBe(fresh)
  expect(fresh.files[0]?.fresh).toBe(true)
  const stale = get(now + 20_000)
  expect(stale.files[0]?.fresh).toBe(false)
  expect(stale.steps).toBe(fresh.steps)
  expect(stale.status).toBe('running')
  expect(get(now + 179_999)).toBe(stale)
  const done = get(now + 180_000)
  expect(done.status).toBe('done')
  ingestLines(parent, line('session_meta', { id: 'parent' }), now)
  expect(get(now + 180_001).parentId).toBe(parent.id)
  expect(done.parentId).toBeUndefined()
  const claude = createDraft({ identity: '/c', path: '/c', product: 'claude' })
  ingestLines(claude, JSON.stringify({ type: 'user', timestamp: now, message: { content: 'question' } }), now)
  expect(publishDrafts([claude], now + 179_999).sessions[0]?.status).toBe('running')
  expect(publishDrafts([claude], now + 180_000).sessions[0]?.status).toBe('unknown')
})

it('counts meaningful live step changes without allocating a step map per line', () => {
  const draft = createDraft({ identity: '/ag', path: '/ag', product: 'antigravity' })
  const step = (status: string) => JSON.stringify({ timestamp: now, type: 'tool', step_index: 1, status, tool_calls: [{ name: 'run_command', args: { command: 'ls' } }] }) + '\n'
  ingestLines(draft, step('RUNNING'), now)
  const first = publishDrafts([draft], now).sessions[0]
  const map = vi.spyOn(globalThis, 'Map')
  let maps: number
  try {
    ingestLines(draft, step('RUNNING').repeat(100), now, { offset: 10, initialSize: 10 })
    maps = map.mock.calls.length
  } finally { map.mockRestore() }
  expect(maps).toBe(0)
  expect(draft.liveActivityCount).toBe(0)
  expect(publishDrafts([draft], now + 1).sessions[0]).toBe(first)
  ingestLines(draft, step('DONE'), now, { offset: 10, initialSize: 10 })
  expect(draft.liveActivityCount).toBe(1)
})

it.each([
  { prefix: '\n', aligned: true, historyBytes: MONITOR_READ_MAX },
  { prefix: ' ', aligned: false, historyBytes: MONITOR_READ_MAX },
  { prefix: '\n', aligned: true, historyBytes: 100 },
])('reads the first tail record in summary and conversation when aligned=$aligned after $historyBytes history bytes', async ({ prefix, aligned, historyBytes }) => {
  const ask = line('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'edge', arguments: '{}' })
  const visible = reply('窗口内的下一行')
  const padding = (bytes: number) => line('padding', { text: 'x'.repeat(bytes) })
  const tail = ask + visible + padding(MONITOR_READ_MAX - Buffer.byteLength(ask + visible + padding(0)))
  const body = Buffer.from(header + padding(historyBytes) + prefix + tail)
  const log = { product: 'codex' as const, path: '/aligned', stamp: '1', size: body.length, identity: 'same' }
  const read = vi.fn(async (_path: string, offset: number, max: number) => {
    const part = body.subarray(offset, offset + max)
    return { data: part, bytes: part.length, version: String(body.length), size: body.length }
  })
  const bridge: MonitorBridge = {
    files: async () => [log], read, usage: async () => null, readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  const reader = createConversationCursor('codex:/aligned', log)
  const summary = await pollMonitor(bridge, cursors, now)
  const conversation = await pollConversation(bridge, reader, log)
  expect.soft(summary.sessions[0]?.attentions?.map(item => item.id) ?? []).toEqual(aligned ? [`approval:same:question:byte:${body.length - MONITOR_READ_MAX}:0`] : [])
  expect(conversation.messages.filter(item => item.role === 'tool').map(item => item.callId)).toEqual(aligned ? ['edge'] : [])
  expect(conversation.messages.at(-1)?.text).toBe('窗口内的下一行')
  read.mockClear()
  await pollMonitor(bridge, cursors, now + 1)
  await pollConversation(bridge, reader, log)
  expect(read).not.toHaveBeenCalled()
})

it.each([0, 1])('bounds Codex first-line discovery when its newline ends %i bytes past two read windows', async (extra) => {
  const limit = 2 * MONITOR_READ_MAX
  const meta = (padding: string) => line('session_meta', { id: 'bounded', detail: padding, cwd: '/project' })
  const ask = line('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'tail' })
  const body = Buffer.from(meta('x'.repeat(limit + extra - Buffer.byteLength(meta('')))) + reply('recent') + ask)
  const file = { path: '/bounded', product: 'codex' as const, identity: '1', stamp: '1', size: body.length }
  const read = vi.fn(async (_path: string, offset: number, max: number) => {
    const part = body.subarray(offset, offset + max)
    return { data: part, bytes: part.length, version: String(body.length), size: body.length }
  })
  const bridge: MonitorBridge = {
    files: async () => [file], read, readText: async () => null, usage: async () => null, subscribe: () => () => {},
  }
  const snapshot = await pollMonitor(bridge, new Map(), now)
  expect(snapshot.sessions[0]?.cwd).toBe(extra === 0 ? '/project' : '')
  expect(snapshot.sessions[0]?.attentions?.map(item => item.id)).toEqual([`approval:1:question:byte:${body.length - Buffer.byteLength(ask)}:0`])
  const tailOffset = body.length - MONITOR_READ_MAX
  expect(read.mock.calls.map(([, offset, max]) => [offset, max])).toEqual([
    [0, MONITOR_READ_MAX], [MONITOR_READ_MAX, MONITOR_READ_MAX], [tailOffset - 1, 1], [tailOffset, MONITOR_READ_MAX],
  ])
})

it('counts only changes that survive the 80-step limit after an entire Antigravity record', () => {
  const draft = createDraft({ identity: '/ag', path: '/ag', product: 'antigravity' })
  const calls = Array.from({ length: 81 }, (_, i) => ({ name: 'run_command', args: { command: 'tool-' + i } }))
  const batch = () => JSON.stringify({ timestamp: now, type: 'tool', step_index: 1, tool_calls: calls }) + '\n'
  const append = () => ingestLines(draft, batch(), now, { offset: 1, initialSize: 1 })
  ingestLines(draft, batch(), now)
  expect(draft.steps).toHaveLength(80)
  append()
  expect(draft.liveActivityCount).toBe(0)
  calls[0]!.args.command = 'discarded'
  append()
  expect(draft.liveActivityCount).toBe(0)
  calls[1]!.args.command = 'retained'
  append()
  expect(draft.steps[0]?.label).toBe('retained')
  expect(draft.liveActivityCount).toBe(1)
  append()
  expect(draft.liveActivityCount).toBe(1)
})

it.each([
  { metaPadding: 300_000, totalBytes: 1_500_001 },
  { metaPadding: 1_600_000, totalBytes: 1_800_000 },
])('recovers the child cwd and relative preview from a long Codex header in a $totalBytes-byte log', async ({ metaPadding, totalBytes }) => {
  const meta = line('session_meta', { id: 'child', detail: 'x'.repeat(metaPadding), cwd: '/project/子目录', parent_thread_id: 'parent' })
  const patch = line('event_msg', { type: 'patch_apply_end', changes: { 'src/a.ts': { type: 'add' } } })
  const padding = (n: number) => line('padding', { data: 'x'.repeat(n) })
  const recent = patch + reply('子会话回复')
  const child = Buffer.from(meta + padding(totalBytes - Buffer.byteLength(meta + padding(0) + recent)) + recent)
  const logs = new Map([['/parent', Buffer.from(line('session_meta', { id: 'parent' }))], ['/child', child]])
  const files = [...logs].map(([path, data]) => ({ path, product: 'codex' as const, identity: path, size: data.length, stamp: '1' }))
  const read = vi.fn(async (path: string, offset: number, max: number) => {
    const data = logs.get(path)!
    const part = data.subarray(offset, offset + max)
    return { data: part, bytes: part.length, version: String(data.length), size: data.length }
  })
  const readText = vi.fn(async (_path: string) => '文件正文')
  const bridge: MonitorBridge = { files: async () => files, read, readText, usage: async () => null, subscribe: () => () => {} }
  const cursors = new Map<string, LogCursor>()
  const selected = { sessionId: 'codex:/child', path: 'src/a.ts' }
  const snapshot = await pollMonitor(bridge, cursors, now, selected)
  const session = snapshot.sessions.find(item => item.id === selected.sessionId)
  expect.soft(session?.cwd).toBe('/project/子目录')
  expect.soft(session?.parentId).toBe('codex:/parent')
  expect.soft(readText.mock.calls[0]?.[0]).toBe('/project/子目录/src/a.ts')
  expect.soft(session?.files[0]?.content).toBe('文件正文')
  const log = files[1]!
  const reader = createConversationCursor(selected.sessionId, log)
  const conversation = await pollConversation(bridge, reader, log)
  expect(conversation.messages.map(message => message.text)).toEqual(['子会话回复'])
  expect(read.mock.calls.filter(([path, offset]) => path === '/child' && offset === MONITOR_READ_MAX)).toHaveLength(metaPadding < MONITOR_READ_MAX ? 0 : 2)
  read.mockClear()
  await pollMonitor(bridge, cursors, now + 1)
  await pollConversation(bridge, reader, log)
  expect(read).not.toHaveBeenCalled()
})

it('概要和对话只消费已核验的末尾，尾部改写并增长后读到新项目和新回答', async () => {
  const first = Buffer.from(line('padding', {}))
  const meta = (cwd: string) => Buffer.from(line('session_meta', { id: 'bench', cwd }))
  let listedSize = first.length
  let bytes = Buffer.concat([first, meta('/proj/old'), Buffer.from(reply('旧回答'))])
  const read = vi.fn(async (_path: string, offset: number, max: number) => {
    const part = bytes.subarray(offset, offset + max)
    return { data: part, bytes: part.length, size: bytes.length, version: String(bytes.length) }
  })
  const bridge = {
    files: async () => [{ path: '/log', product: 'codex' as const, identity: 'same', size: listedSize, stamp: String(listedSize) }],
    read, readText: async () => null,
  }
  const cursors = new Map<string, LogCursor>()
  expect((await pollMonitor(bridge, cursors, now)).sessions[0]?.cwd).not.toBe('/proj/old')
  const cursor = createConversationCursor('codex:/log', (await bridge.files())[0]!)
  expect((await pollConversation(bridge, cursor, (await bridge.files())[0]!)).messages).toHaveLength(0)
  expect(cursor.offset).toBe(first.length)
  bytes = Buffer.concat([first, meta('/proj/new'), Buffer.from(reply('追加一段更长的正文'))])
  listedSize = bytes.length
  read.mockClear()
  expect((await pollMonitor(bridge, cursors, now + 1)).sessions[0]?.cwd).toBe('/proj/new')
  expect(read.mock.calls.map(call => call[1])).toEqual([first.length])
  const view = await pollConversation(bridge, cursor, (await bridge.files())[0]!)
  expect(view.messages.map(message => message.text)).toEqual(['追加一段更长的正文'])
})

it('20 MiB 日志每轮在清单和读取之间追加时，中段继续推进并核实末问', async () => {
  const meta = line('session_meta', { id: 'bench', source: 'cli' })
  const pad = '{}'.padEnd(99_999) + '\n'
  const end = line('event_msg', { type: 'agent_message', message: '确认发布吗？' }) + line('event_msg', { type: 'task_complete' })
  let body = Buffer.from(meta + pad.repeat(210) + end)
  let listedSize = 0
  const logs = new Map<string, LogCursor>()
  const bridge = {
    files: async () => {
      listedSize = body.length
      body = Buffer.concat([body, Buffer.from('{}\n')])
      return [{ path: '/log', product: 'codex' as const, size: listedSize, identity: 'log', stamp: String(listedSize) }]
    },
    read: async (_: string, offset: number, max: number) => {
      const part = body.subarray(offset, offset + max)
      return { bytes: part.length, data: part, size: body.length, version: String(body.length) }
    },
    readText: async () => null,
  }
  let snapshot = await pollMonitor(bridge, logs, now)
  expect(snapshot.pendingQuestionSessionIds).toEqual(['codex:/log'])
  for (let round = 0; round < 32 && logs.get('/log')?.middle; round++) {
    const start = logs.get('/log')!.middle!.scan.position
    snapshot = await pollMonitor(bridge, logs, now + round + 1)
    const cursor = logs.get('/log')!
    expect(cursor.offset).toBeLessThanOrEqual(listedSize)
    if (cursor.middle) expect(cursor.middle.scan.position).toBeGreaterThan(start)
  }
  expect(logs.get('/log')?.middle?.scan.position).toBeUndefined()
  expect(snapshot.pendingQuestionSessionIds).toEqual([])
  expect(snapshot.sessions[0]?.decisionMessage?.text).toBe('确认发布吗？')
})

it('结束后收紧去重与来源索引，重新打开保留全文，续写跨层重放沿用原位置和目录', async () => {
  const texts = Array.from({ length: 160 }, (_, i) => '进度' + i + '本轮已检查文件。'.repeat(120) + '\ud800')
  const cwd = '/demo'
  const start = line('session_meta', { id: 'archive', cwd }) + line('event_msg', { type: 'user_message', message: '核对项目' })
  const lines = texts.map((message, i) => line('event_msg', { type: 'agent_message', message, message_id: 'm' + i }))
  const end = line('event_msg', { type: 'task_complete' })
  const usage = line('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 500 } } })
  let body = Buffer.from(start + lines.join('') + usage + end)
  const file = () => ({ path: '/log', product: 'codex' as const, identity: 'a', stamp: String(body.length), size: body.length })
  const read = vi.fn(async (_path: string, offset: number, max: number) => {
    const data = body.subarray(offset, offset + max)
    return { data, bytes: data.length, size: body.length, version: file().stamp }
  })
  const logs = new Map<string, LogCursor>()
  const poll = () => pollMonitor({ files: async () => [file()], read, readText: async () => null }, logs, now)
  const first = await poll()
  const draft = logs.get('/log')!.draft
  // 连同二进制存储一起计数，避免把同样的正文移进缓冲区就算通过。
  const size = JSON.stringify(draft.codexReplies, (_, value) => value instanceof Map ? [...value]
    : ArrayBuffer.isView(value) ? 'x'.repeat(value.byteLength) : value).length
  expect.soft(size).toBeLessThan(32_000)
  const view = await pollConversation({ read }, createConversationCursor('codex:/log', file()), file())
  expect(view.messages.filter(m => m.role === 'assistant').map(m => m.text)).toEqual(texts)
  const hits = searchMonitor(first.sessions, { [first.sessions[0]!.id]: view.messages }, '进度159')
  expect(hits.filter(hit => hit.kind === 'message').map(hit => hit.text)).toEqual([texts[159]])
  expect(first.usage.codex.tokens).toBe(500)
  expect(first.sessions[0]?.replyCount).toBe(160)
  const offset = body.length
  read.mockClear()
  body = Buffer.concat([body, Buffer.from(line('response_item', { type: 'message', role: 'assistant', id: 'm159',
    content: [{ type: 'output_text', text: '确认继续吗？' }] }) + end)])
  const next = await poll()
  expect(next.usage).toEqual(first.usage)
  const updated = next.sessions[0]!
  expect(read.mock.calls.map(call => call[1])).toEqual([offset])
  expect(updated.replyCount).toBe(160)
  expect(updated.decisionMessage).toMatchObject({ text: '确认继续吗？', sourceCwd: cwd,
    id: 'a:assistant:byte:' + Buffer.byteLength(start + lines.slice(0, -1).join('')) + ':0' })
})

it('已结束的 Claude 保留紧凑来源索引，重新发布及续写仍按首次调用核实授权', async () => {
  const row = (i: number, cwd: string) => JSON.stringify({ type: 'assistant', timestamp: now, cwd,
    message: { id: 'msg-' + i, content: [{ type: 'tool_use', name: 'Bash', id: 'tool-' + i, input: { command: 'pwd' } }] } }) + '\n'
  const end = JSON.stringify({ type: 'result', timestamp: now }) + '\n'
  const project = '/demo/' + '路径'.repeat(80)
  let body = Buffer.from(Array.from({ length: 500 }, (_, i) => row(i, project)).join('') + end)
  const logs = new Map<string, LogCursor>()
  const poll = (at: number) => pollMonitor({
    files: async () => [{ path: '/log', product: 'claude', identity: 'a', stamp: String(body.length), size: body.length }],
    readText: async () => null, read: async (_path, offset, max) => {
      const data = body.subarray(offset, offset + max)
      return { data, bytes: data.length, size: body.length, version: String(body.length) }
    },
  }, logs, at)
  const first = await poll(now)
  const sources = logs.get('/log')!.draft.sources
  const size = JSON.stringify(sources, (_, value) => value instanceof Map ? [...value] : value).length
  expect.soft(size).toBeLessThan(65_000)
  expect(first.sessions[0]?.steps.at(-1)?.sourceCwd).toBe(project)
  expect((await poll(now - 1)).sessions[0]?.steps).toEqual(first.sessions[0]?.steps)
  body = Buffer.concat([body, Buffer.from(row(0, '/different') + end)])
  expect((await poll(now)).sessions[0]?.steps.at(-1)?.sourceCwd).toBeUndefined()
})

it('读取消息字段时不反复展开整行和正文对象', () => {
  const draft = createDraft({ path: '/demo', identity: 'a', product: 'codex' })
  const entries = vi.spyOn(Object, 'entries')
  try {
    ingestLines(draft, header + reply('核对输出'), now)
    expect(entries.mock.calls.filter(([row]) => ['message', 'response_item'].includes(row.type))).toHaveLength(0)
  } finally { entries.mockRestore() }
  expect(draft.replyCount).toBe(1)
})
