/** Growing rollouts and mutations at individual host reads. Window-boundary cases use ASCII padding. */
import { activityExplainSnapshot } from '../../src/renderer/workbench/monitor/explain-text.ts'
import { expect, it, vi } from 'vitest'
import { nextStep, nextStepResult } from '../fixtures/claude-next-step.ts'
import execTurns from '../fixtures/codex-exec-turns.jsonl?raw'
import { CodexConversation } from '../../src/renderer/workbench/monitor/codex-conversation.ts'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { MONITOR_MESSAGE_CAP, MONITOR_READ_MAX, type MonitorBridge } from '../../src/renderer/workbench/monitor/model.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { nativePoints, sessionRequests, stuckPoints } from '../../src/renderer/workbench/monitor/stuck.ts'
import { splitInjected } from '../../src/renderer/workbench/monitor/fold.ts'
import { groupStream } from '../../src/renderer/workbench/monitor/stream.ts'
import { MiddleScan } from '../../src/renderer/workbench/monitor/tail.ts'
import { waitingQuestion } from '../../src/renderer/workbench/monitor/autoloop-messages.ts'
import { createDraft, ingestLines } from '../../src/renderer/workbench/monitor/parse.ts'

const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n'
const head = (id: string) => row('session_meta', { id })
const event = (message: string, item_id?: string) => row('event_msg', { type: 'agent_message', message, item_id })
const response = (content: string, id?: string) => row('response_item', { type: 'message', role: 'assistant', content, id })
const prompt = (message: string) => row('event_msg', { type: 'user_message', message })
const item = (payload: object) => row('response_item', payload)
const padding = (bytes: number) => '{}'.padEnd(bytes - 1) + '\n'

function transcript(initial: string, product: 'codex' | 'claude' | 'antigravity' | 'antigravity-cli' = 'codex') {
  let body = Buffer.from(initial)
  let version = 1
  let afterRead: ((offset: number, max: number) => void) | undefined
  const path = '/rollout'
  const log = () => ({ path, product, identity: path, size: body.length, stamp: String(version) })
  const bridge: MonitorBridge = {
    files: async () => [log()], readText: async () => null, usage: async () => null, subscribe: () => () => {},
    read: async (_path, offset, max) => {
      const bytes = body.subarray(offset, offset + max)
      const slice = { data: bytes, bytes: bytes.length, size: body.length, version: String(version) }
      afterRead?.(offset, max)
      return slice
    },
  }
  const cursor = createConversationCursor(path, log())
  return {
    cursor, log, bridge, poll: (observed = log()) => pollConversation(bridge, cursor, observed),
    append(text: string) { body = Buffer.concat([body, Buffer.from(text)]); version++ },
    rewrite(text: string) { body = Buffer.from(text); version++ },
    after(read: (offset: number, max: number) => boolean, change: () => void) {
      afterRead = (offset, max) => {
        if (read(offset, max)) { afterRead = undefined; change() }
      }
    },
  }
}

async function rollingLog(initial: string) {
  const source = transcript(head('old') + initial)
  await source.poll()
  for (const text of ['first', 'second']) {
    const recent = event(text)
    source.append(padding(MONITOR_READ_MAX - recent.length) + recent)
    await source.poll()
  }
  expect(source.cursor.offset).toBeGreaterThan(2 * MONITOR_READ_MAX)
  return source
}

it('reads two questions and two replies at their first event times from a Codex 0.174 exec rollout', async () => {
  const source = transcript(execTurns)
  const view = await source.poll()
  const summary = (await pollMonitor(source.bridge, new Map(), Date.parse('2020-01-01T12:00:57.844Z'))).sessions[0]
  const question = '示例绘本里的天空是什么颜色？'
  expect(view.messages.map(({ role, text, at }) => [role, text, at])).toEqual([
    ['user', question, 1577880003686], ['assistant', '蓝色', 1577880004765],
    ['user', '那朵云呢？', 1577880019942], ['assistant', '白色', 1577880021649],
  ])
  expect(summary).toMatchObject({ prompt: question, replyCount: 2 })
})

it('keeps repeated turns distinct across appends and retains the first copy in either representation order', async () => {
  const source = transcript(head('exec'))
  const draft = createDraft(source.log())
  await source.poll()
  for (const turn of ['first', 'second']) {
    for (const role of ['user', 'assistant']) {
      const content = '同一  正文\n下一行'
      const completed = { type: 'item_completed', turn_id: turn,
        item: { type: role === 'user' ? 'UserMessage' : 'AgentMessage', id: 'item-' + role, content } }
      const response = { type: 'message', role, id: 'msg-' + role, content,
        internal_chat_message_metadata_passthrough: { turn_id: turn } }
      const firstResponse = (turn === 'first') === (role === 'user')
      const first = firstResponse ? row('response_item', response) : row('event_msg', completed)
      const duplicateText = ' 同一\t正文 下一行 '
      const copy = firstResponse ? row('event_msg', { ...completed, item: { ...completed.item, content: duplicateText }, completed_at_ms: 2000 })
        : row('response_item', { ...response, content: duplicateText, completed_at_ms: 2000 })
      source.append(first)
      ingestLines(draft, first, 3000)
      const before = await source.poll()
      source.append(copy)
      ingestLines(draft, copy, 3000)
      const last = before.messages.at(-1)!
      expect((await source.poll()).messages).toEqual([...before.messages.slice(0, -1), { ...last, at: 2000 }])
    }
  }
  expect(source.cursor.messages.map(m => [m.role, m.text])).toEqual(['user', 'assistant', 'user', 'assistant'].map(role => [role, '同一  正文\n下一行']))
  expect(new Set(source.cursor.messages.map(m => m.id)).size).toBe(4)
  expect(draft.replyCount).toBe(2)
})

it('preserves distinct legacy item IDs when neither copy carries a turn ID', async () => {
  const rows = head('legacy') + response('same', 'a') + row('event_msg', {
    type: 'item_completed', item: { type: 'AgentMessage', id: 'b', content: 'same' },
  })
  const source = transcript(rows)
  const draft = createDraft(source.log())
  ingestLines(draft, rows, 100)
  expect((await source.poll()).messages.map(m => m.text)).toEqual(['same', 'same'])
  expect(draft.replyCount).toBe(2)
})

it('counts same-text replies by turn and item identity in the body and summary', async () => {
  const old = response('same')
  const source = await rollingLog(old)
  const draft = createDraft(source.log())
  ingestLines(draft, old, 1)
  const records = prompt('next turn') + event('same', 'b') + response('same', 'b')
    + row('event_msg', { type: 'item_completed', item: { type: 'AgentMessage', id: 'c', content: 'same' } })
    + response('same', 'c') + row('turn_context', { turn_id: 'new-turn' }) + event('same')
  source.append(records + padding(MONITOR_READ_MAX - records.length))
  ingestLines(draft, records, 1)
  const view = await source.poll()
  const replies = view.messages.filter(message => message.text === 'same')
  expect(replies).toHaveLength(4)
  expect(new Set(replies.map(message => message.id)).size).toBe(4)
  expect(draft.replyCount).toBe(4)
  expect(view.limited).toBe(false)
  expect((await source.poll()).messages).toBe(view.messages)
})

it('correlates an exec result arriving during a real trim with its off-screen call', async () => {
  const source = await rollingLog(item({ type: 'custom_tool_call', name: 'exec', call_id: 'cmd', input: 'run' }))
  source.append(item({ type: 'custom_tool_call_output', call_id: 'cmd', output: [{ type: 'input_text', text: 'Script failed' }] }))
  const view = await source.poll()
  expect(view.limited).toBe(true)
  expect(view.messages.some(message => message.kind === 'call')).toBe(false)
  expect(view.messages.at(-1)).toMatchObject({ callId: 'cmd', kind: 'result', toolName: 'exec', status: 'error' })
  expect(source.cursor.calls.size).toBe(0)
})

it('bounds visible rows and occurrence matching across consecutive window-sized batches', async () => {
  const source = await rollingLog(prompt('start'))
  for (let i = 0; i < 4; i++) {
    const batch = Array.from({ length: 250 }, (_, j) => event('same', String(i * 250 + j))).join('')
    source.append(batch + padding(MONITOR_READ_MAX - batch.length))
    await source.poll()
  }
  const before = source.cursor.messages
  expect(before).toHaveLength(MONITOR_MESSAGE_CAP)
  expect(source.cursor.codexLines.size).toBe(MONITOR_MESSAGE_CAP)
  expect(source.cursor.codex).toMatchObject({ occurrences: { entries: { length: MONITOR_MESSAGE_CAP } } })
  const upgrade = response('edited copy', '999')
  source.append(upgrade + padding(MONITOR_READ_MAX - upgrade.length))
  const after = await source.poll()
  expect(after.messages).toHaveLength(MONITOR_MESSAGE_CAP)
  expect(after.messages.at(-1)).toMatchObject({ id: before.at(-1)?.id, text: 'edited copy' })
})

it('retries an equal-size rewrite between the tail and the Codex header without publishing mixed records', async () => {
  const source = await rollingLog(event('history'))
  source.append(event('old reply'))
  const size = source.log().size
  const header = head('new'), reply = event('new reply')
  source.after((offset, max) => max === MONITOR_READ_MAX && offset === size - MONITOR_READ_MAX,
    () => source.rewrite(header + padding(size - header.length - reply.length) + reply))
  const history = source.cursor.messages
  const failed = await source.poll()
  expect(failed.error).toBe(true)
  expect(failed.messages).toBe(history)
  const retried = await source.poll()
  expect(retried.error).toBeUndefined()
  expect(source.cursor.codex?.sessionId).toBe('new')
  expect(retried.messages).toEqual([expect.objectContaining({ id: expect.stringMatching(/^\/rollout:assistant:byte:/u), text: 'new reply' })])
})

it('retains the previous view and retries when the file shrinks after the tail alignment probe', async () => {
  const source = await rollingLog(event('history'))
  source.append(event('old reply'))
  const history = source.cursor.messages
  source.after((_offset, max) => max === 1, () => source.rewrite(head('new') + event('replacement')))
  const failed = await source.poll()
  expect(failed.error).toBe(true)
  expect(failed.messages).toBe(history)
  expect(source.cursor.completed).toBeUndefined()
  const retried = await source.poll()
  expect(retried.messages.map(message => message.text)).toEqual(['replacement'])
  expect(source.cursor.offset).toBe(source.log().size)
})

it('清单仍是旧版本时对话保留原末尾，新清单核实追加后再显示', async () => {
  const source = await rollingLog(event('history'))
  source.append(event('first append'))
  const observed = source.log()
  source.after(offset => offset === source.cursor.offset, () => {
    const late = event('concurrent append')
    source.append(late + padding(MONITOR_READ_MAX - late.length))
  })
  expect((await source.poll(observed)).messages.at(-1)?.text).toBe('first append')
  expect(source.cursor.completed).toBeUndefined()
  expect((await source.poll(observed)).messages.at(-1)?.text).toBe('first append')
  expect(source.cursor.offset).toBeLessThanOrEqual(observed.size)
  const next = await source.poll(source.log())
  expect(next.messages.at(-1)?.text).toBe('concurrent append')
  expect(next.limited).toBe(!next.messages.some(message => message.text === 'history'))
})

it('advances both readers on a 5 MiB rollout while every host read races another append', async () => {
  const long = 'x'.repeat(228_339)
  const source = transcript(head('hot') + prompt('start') + (row('padding', { long })).repeat(24) + event(long))
  const cursors = new Map<string, LogCursor>()
  let calls = 0
  let growing = true
  const bridge: MonitorBridge = {
    ...source.bridge,
    read: async (...args) => {
      const slice = await source.bridge.read(...args)
      calls++
      if (growing) source.append(event('append ' + calls))
      return slice
    },
  }
  for (let tick = 0; tick < 6; tick++) {
    const before = calls
    const old = source.cursor.offset
    const summary = await pollMonitor(bridge, cursors, 100)
    const body = await pollConversation(bridge, source.cursor, source.log())
    expect(summary.health?.codex.status).not.toBe('error')
    expect(body.error).toBeUndefined()
    expect(source.cursor.offset).toBeGreaterThan(old)
    expect(calls - before).toBeLessThanOrEqual(8)
  }
  expect(source.cursor.messages.some(message => message.text === long)).toBe(true)
  growing = false
  const last = 'append ' + calls
  await pollMonitor(bridge, cursors, 100)
  const body = await pollConversation(bridge, source.cursor, source.log())
  expect(body.messages.at(-1)?.text).toBe(last)
  expect(source.cursor.offset).toBe(source.log().size)
  expect(cursors.get('/rollout')?.offset).toBe(source.log().size)
  const beforeIdle = calls
  await pollMonitor(bridge, cursors, 100)
  expect((await pollConversation(bridge, source.cursor, source.log())).messages).toBe(body.messages)
  expect(calls).toBe(beforeIdle)
})

it('recovers a cross-window rollout header on a growing first read in both views', async () => {
  const header = row('session_meta', { id: 'large-meta', cwd: '/large-meta', detail: 'x'.repeat(1_600_000) })
  const source = transcript(header + response('first'))
  const read = vi.fn<MonitorBridge['read']>()
  const bridge = { ...source.bridge, read }
  const growOnFirstRead = () => {
    read.mockImplementationOnce(async (...args) => {
      const slice = await source.bridge.read(...args)
      source.append(padding(16))
      return slice && { ...slice, size: source.log().size, version: source.log().stamp, grew: true }
    }).mockImplementation(source.bridge.read)
  }
  source.append(response('second'))
  growOnFirstRead()
  const summary = await pollMonitor(bridge, new Map(), 100)
  expect(summary.sessions[0]).toMatchObject({ cwd: '/large-meta', replyCount: 2 })
  growOnFirstRead()
  const body = await pollConversation(bridge, source.cursor, source.log())
  expect(body.error).toBeUndefined()
  expect(body.messages.map(m => m.text)).toEqual(['first', 'second'])
  expect(source.cursor.codex?.sessionId).toBe('large-meta')
  expect(body.messages.every(m => m.id.startsWith('/rollout:assistant:byte:'))).toBe(true)
  expect(read.mock.calls.filter(([, offset]) => offset === MONITOR_READ_MAX)).toHaveLength(2)
})

it('keeps an incomplete oversized metadata line at offset zero until it closes', async () => {
  const header = row('session_meta', { id: 'late-meta', detail: 'x'.repeat(1_600_000) })
  const prefix = header.slice(0, -100)
  const source = transcript(prefix)
  await source.poll()
  expect(source.cursor.initialSize).toBe(prefix.length)
  expect(source.cursor.offset).toBe(0)
  expect(source.cursor.codex?.sessionId).toBeUndefined()
  source.append(header.slice(-100) + response('available'))
  await source.poll()
  const body = await source.poll()
  expect(source.cursor.codex?.sessionId).toBe('late-meta')
  expect(body.messages).toEqual([expect.objectContaining({ id: expect.stringMatching(/^\/rollout:assistant:byte:/u), text: 'available' })])
})

it('stops both readers at zero when the first record exceeds the bounded header probe', async () => {
  const source = transcript('{"type":"session_meta","payload":{"id":"' + 'x'.repeat(2 * MONITOR_READ_MAX))
  const cursors = new Map<string, LogCursor>()
  const read = vi.fn(source.bridge.read)
  const bridge = { ...source.bridge, read }
  await pollMonitor(bridge, cursors, 100)
  expect(cursors.get('/rollout')?.offset).toBe(0)
  expect((await pollConversation(bridge, source.cursor, source.log())).error).toBe(true)
  expect(source.cursor.offset).toBe(0)
  expect(read).toHaveBeenCalledTimes(8)
})

it('discards every part of a failed cold parse before retrying an equal-size replacement', async () => {
  const source = transcript(head('old') + padding(MONITOR_READ_MAX) + response('reply'))
  const adapter = vi.spyOn(CodexConversation.prototype, 'append')
    .mockImplementationOnce(() => { throw new Error('body parse failed') })
  try {
    expect((await source.poll()).error).toBe(true)
    expect(source.cursor.codex?.sessionId).toBeUndefined()
    expect(source.cursor.offset).toBe(0)
    expect(source.cursor.line).toBe(0)
    const prefix = head('new') + padding(MONITOR_READ_MAX)
    source.rewrite(prefix + response('reply'))
    const retried = await source.poll()
    expect(retried.error).toBeUndefined()
    expect(source.cursor.codex?.sessionId).toBe('new')
    expect(retried.messages).toEqual([expect.objectContaining({ id: `/rollout:assistant:byte:${Buffer.byteLength(prefix)}:0`, text: 'reply' })])
  } finally { adapter.mockRestore() }
})

it('matches message IDs across a late turn marker and ignores injected users between anonymous layers', async () => {
  const source = transcript(head('dedup'))
  const draft = createDraft(source.log())
  await source.poll()
  const append = async (rows: string) => {
    source.append(rows)
    ingestLines(draft, rows, 100)
    return (await source.poll()).messages
  }
  const injections = ['<permissions instructions></permissions instructions>', '<environment_context></environment_context>',
    '<skills_instructions></skills_instructions>', '<turn_aborted></turn_aborted>',
    '<scheduled-task>', '<system-reminder>', '# AGENTS.md instructions', '<skill>', '<codex_apps_example>', '<user_instructions>']
  await append(response('legacy') + injections.map(text => item({ type: 'message', role: 'user', content: text })).join('') + event('legacy'))
  expect(source.cursor.messages.map(m => m.text)).toEqual(['legacy'])
  const seen = await append(response('same', 'known'))
  const messages = await append(row('event_msg', {
    type: 'item_completed', turn_id: 'real', item: { type: 'AgentMessage', id: 'known', content: 'same' },
  }) + event('same') + prompt('a real input') + row('turn_context', { turn_id: 'real' }) + response('distinct', 'new'))
  expect(messages.filter(m => m.role === 'assistant').map(m => m.text)).toEqual(['legacy', 'same', 'distinct'])
  expect(messages.find(m => m.text === 'same')?.id).toBe(seen.at(-1)?.id)
  expect(draft.replyCount).toBe(3)
  await append(prompt('same explicit turn') + event('distinct'))
  expect(draft.replyCount).toBe(3)
})

it.each(['claude', 'codex', 'antigravity'] as const)('%s 对话跳过纯系统块，保留续接摘要和 Codex 未闭合的环境标签', async product => {
  const continued = 'This session is being continued from a previous conversation.\n上次的摘要'
  const inputs = [
    ...['environment_context', 'user_instructions', 'task-notification', 'local-command-stdout', 'command-name', 'ide_opened_file']
      .map(tag => `<${tag}>不要明文显示</${tag}>`),
    '<system-reminder>请使用 <task-notification> 标签</system-reminder>',
    '<task-notification>\n<task-id>t1</task-id>\n<summary>跑完 `pnpm test`</summary>',
    '<environment_context>\n<cwd>/repo</cwd>',
    continued, '修一下书单页',
  ]
  const source = transcript(product === 'codex' ? head('隐藏') : '', product)
  for (const text of inputs) source.append(product === 'codex' ? prompt(text) : JSON.stringify(product === 'claude'
    ? { type: 'user', message: { content: text } } : { type: 'USER_INPUT', source: 'USER', content: text }) + '\n')
  const visible = product === 'codex' ? ['<environment_context>\n<cwd>/repo</cwd>'] : []
  expect((await source.poll()).messages.map(m => [m.role, m.text])).toEqual([...visible, continued, '修一下书单页'].map(text => ['user', text]))
})

it.each(['skills_instructions', 'permissions instructions', 'scheduled-task', 'turn_aborted', 'skill',
  'external_codex_apps_open_page', 'codex_apps_example'])('Codex 的 %s 提示后保留正文，跨层去重且不拆开同一条助手回复', async tag => {
  const block = `<${tag}>仅供系统使用</${tag}>`
  const text = block + '\n修一下书单页'
  const source = transcript(head('展示') + response('已收到') + prompt(text))
  const first = await source.poll()
  expect(first.messages.map(m => m.text)).toEqual(['已收到', text])
  source.append(item({ type: 'message', role: 'user', content: text }) + event('已收到'))
  const view = await source.poll()
  expect(view.messages).toEqual(first.messages)
  expect(splitInjected(view.messages[1]!.text)).toEqual({ kind: 'system', injected: block, body: '修一下书单页' })
})

it('preserves history and new replies in the batch that crosses the first observed EOF', async () => {
  const header = head('first')
  const source = transcript(header + padding(MONITOR_READ_MAX - header.length) + response('history'))
  const bridge: MonitorBridge = {
    ...source.bridge, read: async (...args) => {
      const chunk = await source.bridge.read(...args)
      source.append(response('new'))
      return chunk && { ...chunk, sizeBeforeGrowth: chunk.size, size: source.log().size, version: source.log().stamp, grew: true }
    },
  }
  await pollConversation(bridge, source.cursor, source.log())
  const view = await source.poll()
  expect(view.messages.map(m => m.text)).toEqual(['history', 'new'])
})

it('长日志冷启动跳过不同行数时，同一条未编号的提问仍有相同标识', async () => {
  const prefix = head('large') + prompt('上下文') + padding(MONITOR_READ_MAX)
  const message = '待你处理：请选择'
  const source = transcript(prefix + event(message))
  const scan = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!.decisionMessage!
  const visible = (await source.poll()).messages.at(-1)!
  expect(visible).toMatchObject({ id: `/rollout:assistant:byte:${Buffer.byteLength(prefix)}:0`, text: message })
  expect(scan).toEqual(visible)
})

it('preserves the Antigravity working directory recorded only at the head of a long transcript', async () => {
  const now = Date.now()
  const sample = transcript(JSON.stringify({ timestamp: now, metadata: { cwd: '/projects/archive' } }) + '\n' +
    padding(MONITOR_READ_MAX + 100) + JSON.stringify({ timestamp: now, type: 'USER_INPUT', source: 'USER', content: '继续阅读' }) + '\n')
  const bridge = { ...sample.bridge, files: async () => [{ ...sample.log(), product: 'antigravity-cli' as const }] }
  const snapshot = await pollMonitor(bridge, new Map(), now)
  expect(snapshot.sessions[0]?.cwd).toBe('/projects/archive')
})

it.each(['codex', 'antigravity'] as const)('%s 冷启动从中段继承题目目录，会话随后换目录', async product => {
  const context = (cwd: string) => product === 'codex' ? row('turn_context', {cwd}) : JSON.stringify({metadata: {cwd}}) + '\n'
  const question = product === 'codex' ? event('需要继续吗？') : JSON.stringify({
    source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', timestamp: 90, content: '需要继续吗？',
  }) + '\n'
  const prefix = (product === 'codex' ? head('demo') : '') + context('/work/start') + padding(MONITOR_READ_MAX)
  const source = transcript(prefix + context('/work/a') + padding(MONITOR_READ_MAX) + question + context('/work/b'), product)
  const session = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]
  expect(session).toMatchObject({cwd: '/work/b', decisionMessage: {sourceCwd: '/work/a'}})
  expect((await source.poll()).messages.at(-1)).toMatchObject({sourceCwd: '/work/a', text: '需要继续吗？'})
})

it.each([
  ['同线程桌面恢复', { id: 'worker', originator: 'Codex Desktop' }, 'desktop'],
  ['同线程终端恢复', { session_id: 'worker', source: 'cli' }, 'desktop'],
  ['父线程重放', { id: 'parent', source: 'cli' }, 'exec'],
  ['子代理重放', { id: 'worker', parent_thread_id: 'parent' }, 'exec'],
] as const)('跳读与逐段追加对中间区段的入口判定一致：%s', async (_, resume, expected) => {
  const meta = (payload: object) => row('session_meta', payload)
  const exec = meta({ id: 'worker', source: 'exec' })
  const source = transcript(exec)
  const cursors = new Map<string, LogCursor>()
  const scan = async (logs = cursors) => (await pollMonitor(source.bridge, logs, 100)).sessions[0]!
  await scan()
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  for (const part of [padding(MONITOR_READ_MAX - exec.length), padding(MONITOR_READ_MAX - 10),
    meta(resume), padding(MONITOR_READ_MAX - ask.length), ask]) {
    source.append(part)
    await scan()
  }
  for (const session of [await scan(), await scan(new Map())]) {
    expect(session.surface).toBe(expected)
    expect(session.attention?.callId).toBe(expected === 'desktop' ? 'ask' : undefined)
  }
  source.append(exec + row('event_msg', { type: 'task_started' }) + ask)
  for (const session of [await scan(), await scan(new Map())]) {
    expect(session.surface).toBe(expected)
    expect(session.attention).toBeUndefined()
  }
})

it.each([
  ['头部后台', true, undefined, 'exec'],
  ['尾部后台', false, { id: 'worker', source: 'exec' }, 'exec'],
  ['异线程交互', true, { id: 'other', source: 'cli' }, 'exec'],
  ['同线程交互', true, { id: 'worker', source: 'cli' }, 'desktop'],
  ['没有会话头', false, undefined, 'desktop'],
] as const)('中间区段超过扫描体积上限时按已确认入口处理：%s', async (_, hasHead, resume, surface) => {
  const exec = row('session_meta', { id: 'worker', source: 'exec' })
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const size = 21 * 1024 * 1024
  const source = transcript('')
  const read = vi.fn(async (_: string, offset: number, max: number) => {
    const head = hasHead ? exec : ''
    const tail = (resume ? row('session_meta', resume) : '') + ask
    const text = offset === 0 ? head + padding(max - head.length)
      : offset === size - MONITOR_READ_MAX ? tail + padding(max - tail.length)
      : max === 1 ? '\n' : padding(max)
    return { data: Buffer.from(text), bytes: text.length, size, version: '1' }
  })
  const snapshot = await pollMonitor({ ...source.bridge, files: async () => [{ ...source.log(), size }], read }, new Map(), 100)
  expect(snapshot.sessions[0]?.surface).toBe(surface)
  expect(snapshot.sessions[0]?.attention?.callId).toBe(surface === 'desktop' ? 'ask' : undefined)
  expect(read.mock.calls.length).toBeLessThan(32)
})

it.each([
  ['头部上下文之后', 300_000],
  ['首个读取窗口之外', MONITOR_READ_MAX + 100],
] as const)('首次跳读时也识别%s的同线程恢复记录', async (_, beforeResume) => {
  const meta = (source: string) => row('session_meta', { id: 'worker', source })
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(meta('exec') + padding(beforeResume) + meta('cli') + padding(MONITOR_READ_MAX) + ask)
  const snapshot = await pollMonitor(source.bridge, new Map(), 100)
  expect(snapshot.sessions[0]?.attention?.callId).toBe('ask')
})

it('中间区段扫描耗时超过上限时，保留已确认的后台入口', async () => {
  const exec = row('session_meta', { id: 'worker', source: 'exec' })
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(exec + padding(MONITOR_READ_MAX - exec.length) + padding(MONITOR_READ_MAX).repeat(3) + ask)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const read = vi.fn<MonitorBridge['read']>(async (...args) => {
    if (args[1] === MONITOR_READ_MAX) clock.mockReturnValue(5000)
    return source.bridge.read(...args)
  })
  try {
    const snapshot = await pollMonitor({ ...source.bridge, read }, new Map(), 100)
    expect(snapshot.sessions[0]?.attention).toBeUndefined()
    expect(read.mock.calls.map(([, offset]) => offset)).not.toContain(2 * MONITOR_READ_MAX)
  } finally { clock.mockRestore() }
})


it('超长非元数据首行之后的选择题在无入口记录时仍可显示', async () => {
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(padding(MONITOR_READ_MAX + 10) + ask)
  const session = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]
  expect(session?.attention?.callId).toBe('ask')
  expect(session?.awaitingCodexMeta).toBeUndefined()
})

it('只确认尾部边界时可打开最近对话、查看选择题并继续滚动读取', async () => {
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask', arguments: '{}' })
  const source = transcript(prompt('跳过的旧请求') + padding(MONITOR_READ_MAX + 10) + prompt('最近的请求') + response('最近的回复') + ask)
  const view = await source.poll()
  expect(view.error).toBeUndefined()
  expect(view.limited).toBe(true)
  expect(view.messages).toMatchObject([
    { role: 'user', text: '最近的请求' }, { role: 'assistant', text: '最近的回复' },
    { role: 'tool', kind: 'call', toolName: 'request_user_input', callId: 'ask' },
  ])
  expect((await source.poll()).messages).toBe(view.messages)
  for (const text of ['first', 'second', 'third']) {
    const recent = response(text)
    source.append(padding(MONITOR_READ_MAX - recent.length) + recent)
    expect((await source.poll()).messages.at(-1)?.text).toBe(text)
  }
  source.append(response('滚动后的回复'))
  const trimmed = await source.poll()
  expect(trimmed.error).toBeUndefined()
  expect(trimmed.messages.map(m => m.text)).toEqual(['third', '滚动后的回复'])
})

it('尾部视图后续读到会话头时，保留的问题仍与总览指向同一条记录', async () => {
  const source = transcript(padding(MONITOR_READ_MAX + 10) + response('现在发布吗？'))
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(source.bridge, cursors, 100)
  const before = await source.poll()
  expect(before.messages[0]?.id).toMatch(/^\/rollout:assistant:byte:/u)
  source.append(head('late'))
  const summary = await pollMonitor(source.bridge, cursors, 100)
  const after = await source.poll()
  expect(after.messages).toHaveLength(1)
  expect(after.messages[0]?.id).toBe(summary.sessions[0]?.decisionMessage?.id)
  expect(after.messages[0]?.id).toBe(before.messages[0]?.id)
})

it('中间区段读取一直未返回，扫描到时结束并保留后台入口', async () => {
  const exec = row('session_meta', { id: 'worker', source: 'exec' })
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(exec + padding(MONITOR_READ_MAX - exec.length) + padding(MONITOR_READ_MAX).repeat(2) + ask)
  const pending = Promise.withResolvers<null>()
  const read: MonitorBridge['read'] = (...args) => args[1] === MONITOR_READ_MAX ? pending.promise : source.bridge.read(...args)
  vi.useFakeTimers()
  try {
    const scan = pollMonitor({ ...source.bridge, read }, new Map(), 100)
    await vi.advanceTimersByTimeAsync(1000)
    expect((await scan).sessions[0]?.attention).toBeUndefined()
  } finally { pending.resolve(null); vi.useRealTimers() }
})

it('顺序读取越过头部窗口但没有新增有效记录时，清掉待确认的发布缓存', async () => {
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(ask)
  const cursors = new Map<string, LogCursor>()
  const first = (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  expect(first.awaitingCodexMeta).toBe(true)
  source.append(' '.repeat(MONITOR_READ_MAX) + '\n')
  const bridge = { ...source.bridge, files: async () => [{ ...source.log(), stamp: '1' }] }
  const next = (await pollMonitor(bridge, cursors, 101)).sessions[0]!
  expect(next.awaitingCodexMeta).toBeUndefined()
  expect(next.attention?.callId).toBe('ask')
})

it.each(['改写', '读取失败', '读取空块', '追加', '读取中追加'] as const)('中段读取到期时先核验版本与追加，%s 后重试', async change => {
  const exec = row('session_meta', { id: 'worker', source: 'exec' })
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(exec + padding(MONITOR_READ_MAX - exec.length) + padding(MONITOR_READ_MAX) + ask)
  const cursors = new Map<string, LogCursor>()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const append = change.includes('追加')
  let mutate = true
  const read: MonitorBridge['read'] = async (...args) => {
    if (args[1] !== MONITOR_READ_MAX || !mutate) return source.bridge.read(...args)
    clock.mockReturnValue(500)
    if (change === '读取失败') return null
    if (change === '读取空块') return { ...(await source.bridge.read(...args))!, bytes: 0 }
    if (append) source.append(event('追加的记录'))
    const part = (await source.bridge.read(...args))!
    return { ...part, ...(change === '改写' && { version: '重写' }), ...(change === '读取中追加' && { grew: true as const }) }
  }
  try {
    const scan = () => pollMonitor({ ...source.bridge, read }, cursors, 100)
    const first = await scan()
    if (append) {
      expect(first.sessions[0]?.attention?.callId).toBe('ask')
      expect(first.sessions[0]?.awaitingCodexMeta).toBe(true)
      expect(first.health?.codex.status).not.toBe('error')
    } else {
      expect(first.sessions).toEqual([])
      expect(first.health?.codex.status).toBe('error')
    }
    mutate = false
    const stable = await scan()
    expect(stable.sessions[0]?.surface).toBe('exec')
    expect(stable.sessions[0]?.awaitingCodexMeta).toBeUndefined()
    expect(stable.sessions[0]?.attention).toBeUndefined()
    if (append) {
      const caughtUp = await scan()
      expect(caughtUp.sessions[0]?.replyCount).toBe(1)
    }
  } finally { clock.mockRestore() }
})

it('持续追加期间仍发布已核验的头尾，入口稳定后重新判定', async () => {
  const meta = (source: string) => row('session_meta', { id: 'thread', source })
  const first = meta('exec')
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(first + padding(MONITOR_READ_MAX - first.length) + meta('cli') + padding(MONITOR_READ_MAX) + ask)
  const cursors = new Map<string, LogCursor>()
  let growing = true
  const read: MonitorBridge['read'] = (...args) => {
    if (growing && args[1] === MONITOR_READ_MAX) source.append(event('继续写入'))
    return source.bridge.read(...args)
  }
  const scan = async () => (await pollMonitor({ ...source.bridge, read }, cursors, 100)).sessions[0]
  for (let i = 0; i < 2; i++) expect(await scan()).toMatchObject({ awaitingCodexMeta: true, attention: { callId: 'ask' } })
  growing = false
  const verified = await scan()
  expect(verified?.awaitingCodexMeta).toBeUndefined()
  expect(verified).toMatchObject({ surface: 'desktop', attention: { callId: 'ask' } })
})

it('短日志一直无会话头时按首次观测时间等十秒，空闲轮询也更新同一张选择题', async () => {
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(ask)
  const read = vi.fn(source.bridge.read)
  const bridge = { ...source.bridge, read }
  const cursors = new Map<string, LogCursor>()
  const at = 1_000_000
  const scan = async (delta: number) => (await pollMonitor(bridge, cursors, at + delta)).sessions[0]!
  const first = await scan(0)
  expect(first.awaitingCodexMeta).toBe(true)
  source.append(event('补充记录'))
  expect((await scan(5000)).awaitingCodexMeta).toBe(true)
  read.mockClear()
  expect((await scan(9999)).awaitingCodexMeta).toBe(true)
  const ready = await scan(10000)
  expect(ready.awaitingCodexMeta).toBeUndefined()
  expect(ready.attention?.callId).toBe('ask')
  expect(read).not.toHaveBeenCalled()
})


it('冷启动扫描不会停在较早的交互入口，尾部选择题按中段最后一个同线程入口判断', async () => {
  const meta = (source: string, id = 'worker') => row('session_meta', { id, source })
  const cli = meta('cli')
  const ask = item({ type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const source = transcript(cli + padding(MONITOR_READ_MAX - cli.length) + meta('desktop') + meta('exec')
    + meta('cli', 'other') + meta('subagent') + padding(MONITOR_READ_MAX) + ask)
  const snapshot = await pollMonitor(source.bridge, new Map(), 100)
  expect(snapshot.sessions[0]?.surface).toBe('desktop')
  expect(snapshot.sessions[0]?.attention).toBeUndefined()
})

it.each(['codex', 'claude', 'antigravity', 'antigravity-cli'] as const)('%s 跳过中段的用户新回合时，首问仍保留，末尾提问与增量读取一致', async product => {
  const dispatch = 'Agent 自动化中台按规则「日报」把这件活派给你。'
  const question = '现在发布吗？'
  const record = (value: object) => JSON.stringify({ timestamp: 100, ...value }) + '\n'
  const user = (text: string, index: number) => {
    if (product === 'codex') return row('event_msg', { type: 'user_message', message: text, turn_id: String(index) })
    if (product === 'claude') return record({ type: 'user', message: { content: [{ type: 'text', text }] } })
    return record({ type: 'USER_INPUT', source: 'USER', step_index: index, content: text })
  }
  const end = (text: string, index: number) => {
    if (product === 'codex') return event(text) + row('event_msg', { type: 'task_complete' })
    if (product === 'claude') return record({ type: 'assistant', uuid: String(index), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
    return record({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: index, content: text })
  }
  const source = transcript((product === 'codex' ? head('thread') : '') + user(dispatch, 1) + end('已完成。', 2), product)
  const cursors = new Map<string, LogCursor>()
  const poll = async (logs = cursors) => (await pollMonitor(source.bridge, logs, 100)).sessions[0]!
  expect((await poll()).hubDispatched).toBe(true)
  const block = padding(1_000_000)
  for (const part of [block, block, user('我来继续检查', 3), ...Array<string>(product === 'codex' ? 18 : 2).fill(block), end(question, 4)]) {
    source.append(part)
    await poll()
  }
  for (const session of [await poll(), await poll(new Map())]) {
    expect(session.prompt).toBe(dispatch)
    expect(session.decisionMessage?.text).toBe(question)
    expect(waitingQuestion(session, session.decisionMessage!)).toBe(true)
  }
  source.append(user(dispatch, 5) + end(question, 6))
  for (const session of [await poll(), await poll(new Map())]) {
    expect(session.hubDispatched).toBe(true)
    expect(waitingQuestion(session, session.decisionMessage!)).toBe(false)
  }
})

const dispatched = 'Agent 自动化中台按规则「日报」把这件活派给你。'
it.each(['头部', '中段', '尾部'])('Claude 下一步位于%s时，跳读与增量保留同一卡号和有效期', async location => {
  const record = (value: object) => JSON.stringify({ timestamp: 100, ...value }) + '\n'
  const prefix = record({ type: 'user', message: { content: '请整理目录。' } })
  const source = transcript(prefix, 'claude')
  const cursors = new Map<string, LogCursor>()
  const poll = async (logs = cursors) => (await pollMonitor(source.bridge, logs, 200)).sessions
  await poll()
  if (location !== '头部') {
    source.append(padding(350_000))
    await poll()
  }
  const offset = source.log().size
  source.append(record({ type: 'assistant', message: { content: [{ type: 'text', text: '已整理' }, nextStep('目录', { ask: '选目录' })] } }))
  await poll()
  // 填满一个窗口会把题目推到跳读区，少填一行则把整题留在尾窗。
  source.append(padding(location === '尾部' ? MONITOR_READ_MAX - 1000 : MONITOR_READ_MAX))
  for (const sessions of [await poll(), await poll(new Map())]) expect(sessions[0]?.attention).toBeUndefined()
  source.append(record({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '目录', content: '已显示' }] } })
    + record({ timestamp: 200, type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '继续吗？' }] } }))
  for (const sessions of [await poll(), await poll(new Map())]) {
    const { waitingMessages, owners } = sessionRequests(sessions, {}, [])
    const points = (now: number) => stuckPoints(sessions, waitingMessages, owners, [], {}, {}, now)
    expect(points(200)).toMatchObject([{ kind: 'native', text: '选目录', decisionId: `approval:/rollout:question:byte:${offset}:1` }])
    expect(points(100 + 86_400_001)).toEqual([])
  }
  source.append(record({ type: 'user', message: { content: '用归档目录' } }))
  for (const sessions of [await poll(), await poll(new Map())]) expect(sessions[0]?.attention).toBeUndefined()
})

const human = (message: string, turn_id: string) => row('event_msg', { type: 'user_message', message, turn_id })
const claudeRow = (value: object, timestamp = 100) => JSON.stringify({ timestamp, ...value }) + '\n'
const claudeAsk = (id: string, at = 100) => claudeRow({ type: 'assistant', message: { content: [nextStep(id, { ask: '选目录' })] } }, at)
const claudeUser = (text: string) => claudeRow({ type: 'user', message: { content: text } })
const claudeResult = (id: string, failed: boolean) => claudeRow(nextStepResult(id, failed))

it.each(['完整', '未写完'])('冷启动跨窗无换行的用户回答，%s', async mode => {
  const prefix = claudeUser('开始') + claudeAsk('旧题') + claudeResult('旧题', false)
  const answer = claudeUser('x'.repeat(2 * 1024 * 1024)).trimEnd()
  const source = transcript(prefix + (mode === '完整' ? answer : answer.slice(0, -1)), 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, cursors, 200)
  let result = await scan()
  expect.soft(nativePoints(result.sessions, {}, 200).map(p => p.callId)).toEqual([])
  if (mode === '未写完') {
    expect.soft(cursors.get('/rollout')!.offset).toBe(Buffer.byteLength(prefix))
    source.append('}')
    result = await scan()
  }
  expect.soft(result.sessions[0]?.attention).toBeUndefined()
  expect(cursors.get('/rollout')!.offset).toBe(source.log().size)
  source.append('\n' + claudeAsk('新题') + claudeResult('新题', false))
  expect(nativePoints((await scan()).sessions, {}, 200).map(p => p.callId)).toEqual(['新题'])
})

it('续读无换行长回答失败时暂缓旧题，下轮从原记录重试', async () => {
  const prefix = claudeUser('开始') + claudeAsk('旧题') + claudeResult('旧题', false)
  const source = transcript(prefix + claudeUser('x'.repeat(2 * 1024 * 1024)).trimEnd(), 'claude')
  const read = source.bridge.read
  let fail = true
  const bridge = { ...source.bridge, read: async (...args: Parameters<typeof read>) => {
    if (fail && args[1] === Buffer.byteLength(prefix) + MONITOR_READ_MAX) return null
    return read(...args)
  } }
  const cursors = new Map<string, LogCursor>()
  const scan = () => pollMonitor(bridge, cursors, 200)
  const waiting = await scan()
  expect(waiting.failedSessionIds).toContain('claude:/rollout')
  expect.soft(nativePoints(waiting.sessions, {}, 200).map(p => p.callId)).toEqual([])
  fail = false
  const done = await scan()
  expect(done.failedSessionIds).toEqual([])
  expect(done.sessions[0]?.attention).toBeUndefined()
})

it('中段结束处的未换行碎片留下缺口', async () => {
  const source = transcript('{}\n{"unfinished":')
  const scanner = new MiddleScan(0)
  const size = source.log().size
  const result = await scanner.read(source.bridge, '/rollout', size, { size, version: '1' }, () => {})
  expect([result, scanner.lastMissingOffset]).toEqual(['incomplete', 3])
})

it('中段从非零偏移跨片读取时，中英文和表情后的行号按原始字节定位', async () => {
  const prefix = '头\n'
  const body = '英文A\n\n第二行🙂\nend\n'
  const source = transcript(prefix + body)
  const start = Buffer.byteLength(prefix)
  const firstEnd = start + Buffer.byteLength('英文A\n\n第')
  const reader = { read: (path: string, offset: number, max: number) =>
    source.bridge.read(path, offset, offset < firstEnd ? firstEnd - offset : max) }
  const received: [string, number][] = []
  const visit = (line: string, at: number) => { received.push([line, at]) }
  const scan = new MiddleScan(start)
  const size = source.log().size
  const tail = { size, version: '1' }
  expect(await scan.read(reader, '/rollout', size, tail, visit, true)).toBe('limited')
  expect(await scan.read(reader, '/rollout', size, tail, visit, true)).toBe('complete')
  expect(received).toEqual([['英文A', 4], ['', 12], ['第二行🙂', 13], ['end', 27]])
})

it.each([false, true])('增量核对 2 MiB 记录后按实际会话归属列卡，子会话=%s', async sidechain => {
  const source = transcript(claudeUser('开始'), 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = (logs = cursors) => pollMonitor(source.bridge, logs, 200)
  await scan()
  source.append(claudeRow({ type: 'system', isSidechain: sidechain, text: 'x'.repeat(2 * 1024 * 1024) })
    + claudeAsk('新题') + claudeResult('新题', false))
  for (const logs of [cursors, new Map<string, LogCursor>()]) {
    let result = await scan(logs)
    for (let i = 0; i < 6 && logs.get('/rollout')!.offset < source.log().size; i++) result = await scan(logs)
    expect.soft(result.sessions[0]?.surface).toBe(sidechain ? 'subagent' : 'cli')
    expect.soft(result.pendingQuestionSessionIds).toEqual([])
    expect(nativePoints(result.sessions, {}, 200).map(p => p.callId)).toEqual(sidechain ? [] : ['新题'])
  }
})

it('纯图片用户回合之后的工具组与上一条可见消息脱离', async () => {
  const source = transcript(claudeUser('旧回合'), 'claude')
  const old = (await source.poll()).messages[0]!
  source.append(claudeRow({ type: 'user', message: { content: [{ type: 'image', source: { type: 'base64', data: 'AA==' } }] } }))
  await source.poll()
  source.append(claudeRow({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: '读取' }] } }))
  const rows = groupStream((await source.poll()).messages)
  expect(rows.map(r => r.kind === 'tools' ? r.ownerId : r.message.id)).toEqual([old.id, undefined])
})

it.each(['中段', '尾部'])('下一步匹配的失败回执在%s终结调用，重放也不复活', async location => {
  const source = transcript(claudeUser('帮我挑选'), 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = async (logs = cursors) => (await pollMonitor(source.bridge, logs, 200)).sessions[0]!
  await scan()
  for (const part of [padding(320_000), claudeAsk('选择'), claudeResult('其他', true) + claudeResult('选择', false)]) {
    source.append(part)
    await scan()
  }
  expect((await scan()).attention?.callId).toBe('选择')
  for (const part of location === '尾部' ? [padding(MONITOR_READ_MAX), claudeResult('选择', true)]
    : [claudeResult('选择', true), padding(MONITOR_READ_MAX)]) {
    source.append(part)
    await scan()
  }
  expect.soft((await scan()).attention).toBeUndefined()
  expect.soft((await scan(new Map())).attention).toBeUndefined()
  source.append(claudeAsk('选择', 200))
  expect.soft((await scan()).attention).toBeUndefined()
  expect((await scan(new Map())).attention).toBeUndefined()
})

it('下一步按调用编号保留中段首份卡号和时间，旧副本不替换新题', async () => {
  const prefix = claudeUser('新任务') + padding(350_000)
  const source = transcript(prefix, 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = async (logs = cursors) => (await pollMonitor(source.bridge, logs, 300)).sessions[0]!
  await scan()
  for (const part of [claudeAsk('一'), padding(MONITOR_READ_MAX), claudeAsk('一', 200) + claudeResult('一', false)]) {
    source.append(part)
    await scan()
  }
  for (const logs of [cursors, new Map()]) expect.soft((await scan(logs)).attention).toMatchObject({
    id: `approval:/rollout:question:byte:${Buffer.byteLength(prefix)}:0`, at: 100,
  })
  source.append(claudeAsk('二', 250) + claudeResult('二', false) + claudeAsk('一', 300))
  for (const logs of [cursors, new Map()]) expect.soft((await scan(logs)).attention?.callId).toBe('二')
  source.append(claudeUser('第二个') + claudeAsk('二', 300) + claudeResult('二', false))
  expect((await scan()).attention).toBeUndefined()
})

it('下一步在中段核实子会话标记前暂缓上报，尾部用户输入不能解除核验', async () => {
  const block = padding(100_000)
  const source = transcript(claudeUser('开工') + block.repeat(10) + claudeRow({ type: 'system', isSidechain: true })
    + block.repeat(180) + claudeUser('继续') + claudeAsk('子题') + claudeResult('子题', false), 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, cursors, 200)
  let result = await scan()
  expect.soft(result.pendingQuestionSessionIds).toContain('claude:/rollout')
  result = await scan()
  expect.soft(result.sessions[0]?.surface).toBe('subagent')
  for (let i = 0; i < 20 && result.pendingQuestionSessionIds?.length; i++) result = await scan()
  expect(result.pendingQuestionSessionIds).toEqual([])
  expect(result.sessions[0]?.surface).toBe('subagent')
  expect(result.sessions[0]?.attention).toBeUndefined()
})

it.each(['原生题', '末问'])('中段分批复核期间隐藏尾窗%s，核对后使用首份卡号', async kind => {
  const prefix = claudeUser('开始') + padding(320_000)
  const ask = claudeAsk('目录')
  const end = claudeRow({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '继续吗？' }] } })
  const history = kind === '原生题' ? ask : ''
  const tail = kind === '原生题' ? ask + claudeResult('目录', false) : end
  const source = transcript(prefix + history + padding(100_000).repeat(185) + tail, 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, cursors, 200)
  let snapshot = await scan()
  const points = () => {
    const { waitingMessages, owners } = sessionRequests(snapshot.sessions, {}, [])
    return stuckPoints(snapshot.sessions, waitingMessages, owners, [], {}, {}, 200)
  }
  expect(snapshot.sessions[0]?.claudeTurnUnconfirmed).toBe(true)
  expect.soft(nativePoints(snapshot.sessions, {}, 200).map(p => p.decisionId)).toEqual([])
  expect.soft(points().map(p => p.decisionId)).toEqual([])
  for (let i = 0; i < 20 && cursors.get('/rollout')?.middle; i++) snapshot = await scan()
  expect(snapshot.sessions[0]?.claudeTurnUnconfirmed).toBeUndefined()
  expect(points()).toMatchObject(kind === '原生题' ? [{ decisionId: `approval:/rollout:question:byte:${Buffer.byteLength(prefix)}:0` }]
    : [{ kind: 'question', text: '继续吗？' }])
})

it.each(['一次扫描', '分批扫描'])('跳过的超长记录使之前的下一步失效，保留之后的新题，%s', async mode => {
  const prefix = claudeUser('开工') + padding(320_000) + claudeAsk('旧题') + claudeResult('旧题', false)
  const answered = claudeUser('已决定').trimEnd().padEnd(4 * 1024 * 1024 + 20) + '\n'
  const end = claudeRow({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '还继续吗？' }] } })
  const extra = mode === '分批扫描' ? padding(100_000).repeat(170) : ''
  for (const fresh of [false, true]) {
    const ask = fresh ? claudeAsk('新题') : ''
    const source = transcript(prefix + extra + answered + ask + padding(MONITOR_READ_MAX) + claudeResult(fresh ? '新题' : '旧题', false) + end, 'claude')
    const cursors = new Map<string, LogCursor>()
    const scan = () => pollMonitor(source.bridge, cursors, 200)
    let snapshot = await scan()
    for (let i = 0; i < 24 && cursors.get('/rollout')?.middle; i++) snapshot = await scan()
    expect.soft(snapshot.sessions[0]?.attention?.callId).toBe(fresh ? '新题' : undefined)
    expect.soft(snapshot.sessions[0]?.decisionMessage?.text).toBe(fresh ? undefined : '还继续吗？')
  }
})

it('增量读取跳过超长记录也清除旧卡，并独立核对会话归属', async () => {
  const source = transcript(claudeUser('开始') + claudeAsk('旧题') + claudeResult('旧题', false), 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, cursors, 200)
  expect((await scan()).sessions[0]?.attention?.callId).toBe('旧题')
  source.append(claudeRow({ type: 'user', isSidechain: true, message: { content: 'x'.repeat(4 * 1024 * 1024) } }))
  let result = await scan()
  expect.soft(result.sessions[0]?.attention).toBeUndefined()
  source.append(claudeUser('下一轮') + claudeAsk('新题') + claudeResult('新题', false))
  for (let i = 0; i < 5 && cursors.get('/rollout')!.offset < source.log().size; i++) result = await scan()
  expect(result.sessions[0]?.attention?.callId).toBe('新题')
  expect.soft(result.pendingQuestionSessionIds).toEqual(['claude:/rollout'])
  expect(nativePoints(result.sessions, {}, 200).map(p => p.callId)).toEqual([])
})

it.each(['主会话', '子会话', '用户在缺口之前', '标记在缺口内'])('缺口后分别核对用户回合和主会话归属，%s', async mode => {
  const gap = padding(4 * 1024 * 1024 + 20)
  const marker = claudeRow({ type: 'system', isSidechain: mode === '子会话' })
  const source = transcript(claudeUser('开工') + padding(320_000) + marker
    + (mode === '标记在缺口内' ? claudeRow({ type: 'system', isSidechain: true, data: 'x'.repeat(4 * 1024 * 1024) }) : gap) + claudeUser(dispatched)
    + (mode === '用户在缺口之前' ? gap : '') + claudeAsk('新题') + padding(MONITOR_READ_MAX) + claudeResult('新题', false), 'claude')
  const cursors = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, cursors, 200)
  let result = await scan()
  for (let i = 0; i < 10 && result.pendingQuestionSessionIds?.length; i++) result = await scan()
  expect(result.sessions[0]?.hubDispatched).toBe(mode === '用户在缺口之前' ? undefined : true)
  if (mode === '用户在缺口之前') {
    expect(result.pendingQuestionSessionIds).toEqual(['claude:/rollout'])
    source.append(claudeUser('再选一次') + claudeAsk('追加') + claudeResult('追加', false))
    result = await scan()
  }
  expect(result.pendingQuestionSessionIds).toEqual(mode === '子会话' ? [] : ['claude:/rollout'])
  expect(nativePoints(result.sessions, {}, 200)).toEqual([])
  expect(result.sessions[0]?.attention?.callId).toBe(mode === '子会话' ? undefined : mode === '用户在缺口之前' ? '追加' : '新题')
  expect(result.sessions[0]?.surface).toBe(mode === '子会话' ? 'subagent' : 'cli')
})

it.each([
  ['同回合的补充消息', human(dispatched, 'first'), human('补充说明', 'first'), true],
  ['助手注入的说明', human(dispatched, 'first'), item({ type: 'message', role: 'user', content: '补充说明',
    internal_chat_message_metadata_passthrough: { turn_id: 'second', content_item_metadata: [{ provenance: { type: 'harness' } }] } }), true],
  ['选择题回执', human(dispatched, 'first'), human('<send_user_message_question_reply>[]</send_user_message_question_reply>', 'second'), true],
  ['纯图片输入', human(dispatched, 'first'), item({ type: 'message', role: 'user', content: [{ type: 'input_image' }] }), false],
  ['完成事件中的新派活', human('手动检查', 'first'), row('event_msg', { type: 'item_completed', turn_id: 'second', item: { type: 'UserMessage', content: dispatched } }), true],
  ['上一条匿名输入收到回复后的新派活', prompt('手动检查'), event('检查好了。') + prompt(dispatched), true],
] as const)('头部上下文之外的%s按增量规则判定派活', async (_, first, middle, expected) => {
  const source = transcript(head('thread') + first)
  const cursors = new Map<string, LogCursor>()
  const scan = async (logs = cursors) => (await pollMonitor(source.bridge, logs, 100)).sessions[0]!
  const initial = await scan()
  for (const part of [padding(300_000), middle, padding(MONITOR_READ_MAX), event('现在发布吗？') + row('event_msg', { type: 'task_complete' })]) {
    source.append(part)
    await scan()
  }
  for (const session of [await scan(), await scan(new Map())]) {
    expect(session.prompt).toBe(initial.prompt)
    expect(!!session.hubDispatched).toBe(expected)
    expect(waitingQuestion(session, session.decisionMessage!)).toBe(!expected)
  }
})

it('中段会话头扫描遇到追加时重试，滚动裁剪仍核对该会话头', async () => {
  const header = row('session_meta', { session_id: 'middle', source: 'cli' })
  const block = padding(MONITOR_READ_MAX)
  const source = transcript(block + header + block + response('原问题？'))
  const read: MonitorBridge['read'] = (...args) => {
    if (args[1] === MONITOR_READ_MAX) source.append(event('后续回答'))
    return source.bridge.read(...args)
  }
  const first = await pollConversation({ ...source.bridge, read }, source.cursor, source.log())
  expect(first.error).toBeUndefined()
  expect(source.cursor.codex?.sessionId).toBeUndefined()
  expect(first.messages.at(-1)?.id).toMatch(/^\/rollout:assistant:byte:/u)
  expect(source.cursor.restart).toBe(true)
  await source.poll()
  expect(source.cursor.codex?.sessionId).toBe('middle')
  for (const text of ['甲', '乙', '丙', '丁']) {
    source.append(padding(MONITOR_READ_MAX - Buffer.byteLength(event(text))) + event(text))
    const view = await source.poll()
    expect(view.error).toBeUndefined()
    expect(view.messages.at(-1)).toMatchObject({ id: expect.stringMatching(/^\/rollout:assistant:byte:/u), text })
  }
  source.append(event('裁剪后的消息'))
  const trimmed = await source.poll()
  expect(trimmed.error).toBeUndefined()
  expect(trimmed.messages.map(message => message.text)).toEqual(['丁', '裁剪后的消息'])
})

it('跳过超限中段后，尾部同文本的另一层用户输入仍能建立派活回合', async () => {
  const block = padding(1_000_000)
  const source = transcript(head('thread') + prompt(dispatched) + block.repeat(20)
    + item({ type: 'message', role: 'user', content: dispatched }) + event('现在发布吗？'))
  const snapshot = await pollMonitor(source.bridge, new Map(), Date.now())
  expect(snapshot.sessions[0]?.hubDispatched).toBe(true)
})

const longBlock = padding(100_000)
const questionText = '现在发布吗？'
const timedQuestion = (layer: string, at: number) => JSON.stringify({ type: layer, timestamp: at,
  payload: layer === 'response_item' ? { type: 'message', role: 'assistant', content: questionText, id: 'ask' }
    : { type: 'agent_message', message: questionText, item_id: 'ask' } }) + '\n'

it('5.18.3 中段核对前后，同一条错误沿用文件身份与原始字节位置', async () => {
  const prefix = head('thread') + longBlock.repeat(20) + prompt('中段用户') + longBlock.repeat(180)
  const source = transcript(prefix + row('event_msg', { type: 'error' }))
  const logs = new Map<string, LogCursor>()
  const scan = async () => (await pollMonitor(source.bridge, logs, 100)).sessions[0]!
  const before = await scan()
  expect(before.codexEntryUnconfirmed).toBe(true)
  for (let i = 0; i < 20 && logs.get('/rollout')?.middle; i++) await scan()
  const after = await scan()
  expect(after.codexEntryUnconfirmed).toBeUndefined()
  expect(after.attention?.id).toBe(before.attention?.id)
  expect(after.attention?.id).toContain(String(Buffer.byteLength(prefix)))
  const replaced = { ...source.bridge, files: async () => [{ ...source.log(), identity: 'replacement' }] }
  expect((await pollMonitor(replaced, logs, 100)).sessions[0]?.attention?.id).not.toBe(after.attention?.id)
})

it.each([false, true])('5.18.3 已打开的对话采用核对后的首份消息位置，核对期间追加=%s', async append => {
  const prefix = longBlock.repeat(20) + head('middle') + prompt('首问')
  const first = timedQuestion('response_item', 100)
  const source = transcript(prefix + first + longBlock.repeat(180) + timedQuestion('event_msg', 200)
    + row('event_msg', { type: 'task_complete' }))
  const logs = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, logs, 1000)
  await scan()
  const initial = await source.poll()
  expect(initial.messages.at(-1)?.text).toBe(questionText)
  if (append) source.append(longBlock.repeat(2))
  for (let i = 0; i < 20 && logs.get('/rollout')?.middle; i++) await scan()
  const history = logs.get('/rollout')!.windowHistory!
  expect(history.header?.metadata.id).toBe('middle')
  const session = (await scan()).sessions[0]!
  expect(session.decisionMessage?.at).toBe(100)
  const cursor = append ? createConversationCursor('/rollout', source.log()) : source.cursor
  const view = await pollConversation(source.bridge, cursor, source.log(), history)
  expect(cursor.codex?.sessionId).toBe('middle')
  expect(view.messages.at(-1)).toEqual(session.decisionMessage)
  expect(view.messages.at(-1)?.id).toContain(String(Buffer.byteLength(prefix)))
})

it('5.18.3 滚动裁剪复核中段头超限时保留原视图并继续接受追加', async () => {
  const source = transcript(longBlock.repeat(20) + head('middle') + longBlock.repeat(20) + event('冷启动'))
  await source.poll()
  for (const text of ['甲', '乙', '丙']) {
    source.append(padding(MONITOR_READ_MAX - Buffer.byteLength(event(text))) + event(text))
    await source.poll()
  }
  const before = source.cursor.messages
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    source.after(offset => offset === MONITOR_READ_MAX, () => clock.mockReturnValue(500))
    source.append(event('裁剪时追加'))
    const view = await source.poll()
    expect(source.cursor.restart).toBe(false)
    expect(view.error).toBeUndefined()
    expect(view.messages).toEqual([...before, expect.objectContaining({ text: '裁剪时追加' })])
    expect(source.cursor.codex?.sessionId).toBe('middle')
  } finally { clock.mockRestore() }
})

it('5.18.3 Claude 中段超时后从断点核对到末次真实用户回合', async () => {
  const user = (content: string) => JSON.stringify({ type: 'user', timestamp: 100, message: { content } }) + '\n'
  const first = user(dispatched)
  const source = transcript(first + longBlock.repeat(20) + user('我来接手') + longBlock.repeat(20)
    + JSON.stringify({ type: 'assistant', timestamp: 100, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: questionText }] } }) + '\n', 'claude')
  const logs = new Map<string, LogCursor>()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    source.after((offset, max) => offset > 0 && offset < 300_000 && max > 1, () => clock.mockReturnValue(500))
    const scan = async () => (await pollMonitor(source.bridge, logs, 100)).sessions[0]!
    expect((await scan()).claudeTurnUnconfirmed).toBe(true)
    for (let i = 0; i < 6; i++) await scan()
    const ready = await scan()
    expect(ready.claudeTurnUnconfirmed).toBeUndefined()
    expect(ready.hubDispatched).toBeUndefined()
    expect(waitingQuestion(ready, ready.decisionMessage!)).toBe(true)
  } finally { clock.mockRestore() }
})

it('5.18.3 跨边界末问只用首份记录建立卡片，两个载体的时标可以不同', async () => {
  const prefix = head('thread') + prompt('手动') + longBlock.repeat(20)
  const first = timedQuestion('response_item', 100)
  const tail = timedQuestion('event_msg', 200) + row('event_msg', { type: 'task_complete' })
  const source = transcript(prefix + first + longBlock.repeat(180) + tail)
  const logs = new Map<string, LogCursor>()
  const keys = new Set<string>()
  for (let i = 0; i < 20; i++) {
    const { sessions } = await pollMonitor(source.bridge, logs, 1000)
    const requests = sessionRequests(sessions, {}, [])
    const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, 1000)
    for (const point of points) keys.add(point.key)
    if (!logs.get('/rollout')?.middle) {
      expect(points).toHaveLength(1)
      expect(points[0]?.at).toBe(100)
      break
    }
  }
  expect([...keys]).toHaveLength(1)
  expect([...keys][0]).toContain(String(Buffer.byteLength(prefix)))
})

it('5.18.3 核对完成后继续追加，只从已核对位置补读新窗口前的跨层记录', async () => {
  const prefix = longBlock.repeat(20) + head('middle') + longBlock.repeat(180)
  const source = transcript(prefix + timedQuestion('response_item', 100) + longBlock.repeat(10))
  const logs = new Map<string, LogCursor>()
  const scan = () => pollMonitor(source.bridge, logs, 1000)
  await scan()
  for (let i = 0; i < 20 && logs.get('/rollout')?.middle; i++) await scan()
  const history = logs.get('/rollout')!.windowHistory!
  expect(history.header?.metadata.id).toBe('middle')
  expect(history.start).toBeLessThan(Buffer.byteLength(prefix))
  source.append(longBlock.repeat(10) + timedQuestion('event_msg', 200) + row('event_msg', { type: 'task_complete' }))
  const decision = (await scan()).sessions[0]!.decisionMessage!
  const read = vi.fn(source.bridge.read)
  const view = await pollConversation({ read }, source.cursor, source.log(), history)
  expect(view.messages.at(-1)).toEqual(decision)
  expect(decision).toMatchObject({ at: 100, id: `/rollout:assistant:byte:${Buffer.byteLength(prefix)}:0` })
  expect(read.mock.calls.every(([, at]) => at >= history.start)).toBe(true)
})

it.each(['antigravity', 'antigravity-cli'] as const)('%s 同一步骤跨窗重放沿用首次位置并更新正文', async product => {
  const prefix = longBlock.repeat(17)
  const step = (status: string, content: string) => JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 7,
    status, content, timestamp: status === 'DONE' ? 200 : 100 }) + '\n'
  const source = transcript(prefix + step('RUNNING', '正在检查') + longBlock.repeat(19) + step('DONE', questionText), product)
  const scan = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!
  const expected = { id: '/rollout:assistant:byte:' + Buffer.byteLength(prefix) + ':0', text: questionText, at: 100 }
  expect.soft(scan.decisionMessage).toMatchObject(expected)
  expect((await source.poll()).messages).toEqual([expect.objectContaining(expected)])
})

it.each([true, false])('Codex 跨层补齐有效时间，首份是 response=%s', async firstResponse => {
  const source = transcript(head('thread') + (firstResponse ? response(questionText, 'ask') : event(questionText, 'ask')))
  const logs = new Map<string, LogCursor>()
  const now = Date.now(), old = now - 48 * 3600_000
  await source.poll()
  await pollMonitor(source.bridge, logs, now)
  source.append(timedQuestion(firstResponse ? 'event_msg' : 'response_item', old) + row('event_msg', { type: 'task_complete' }))
  const { sessions } = await pollMonitor(source.bridge, logs, now)
  const view = await source.poll()
  expect.soft(sessions[0]?.decisionMessage?.at).toBe(old)
  expect.soft(view.messages).toEqual([expect.objectContaining({ at: old, id: '/rollout:assistant:byte:' + head('thread').length + ':0' })])
  const requests = sessionRequests(sessions, {}, [])
  expect(stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, now)).toHaveLength(0)
})

it.each(['读取时增长', '首次版本不匹配'] as const)('恢复中段会话头时%s仍能恢复已核对历史', async mode => {
  const source = transcript(longBlock.repeat(17) + head('middle') + longBlock.repeat(180) + event(questionText))
  const logs = new Map<string, LogCursor>()
  for (let i = 0; i < 24 && !logs.get('/rollout')?.windowHistory; i++) await pollMonitor(source.bridge, logs, 100)
  const history = logs.get('/rollout')!.windowHistory!
  let once = true
  const read: MonitorBridge['read'] = async (...args) => {
    const part = (await source.bridge.read(...args))!
    if (!once || args[1] !== history.start) return part
    once = false
    if (mode === '首次版本不匹配') return { ...part, version: '转瞬变动' }
    source.append(event('追加'))
    return { ...part, sizeBeforeGrowth: part.size, size: source.log().size, version: source.log().stamp, grew: true }
  }
  await pollConversation({ read }, source.cursor, source.log(), history)
  await pollConversation({ read }, source.cursor, source.log(), history)
  expect(source.cursor.codex?.sessionId).toBe('middle')
  expect(source.cursor.history).toBe(history)
})

it('中段用户首份在尾窗遇到另一层副本时以首份位置显示一次', async () => {
  const prefix = head('thread') + longBlock.repeat(17)
  const source = transcript(prefix + item({ type: 'message', role: 'user', content: '开始检查' }) + longBlock.repeat(17)
    + prompt('开始检查') + event('检查完成'))
  const logs = new Map<string, LogCursor>()
  await pollMonitor(source.bridge, logs, 100)
  for (const history of [undefined, logs.get('/rollout')!.windowHistory]) {
    const cursor = createConversationCursor('/rollout', source.log())
    const view = await pollConversation(source.bridge, cursor, source.log(), history)
    expect(view.messages.map(m => [m.role, m.text])).toEqual([['user', '开始检查'], ['assistant', '检查完成']])
    expect(view.messages[0]?.id).toBe('/rollout:user:byte:' + Buffer.byteLength(prefix) + ':0')
  }
})

it('超过 4 MiB 的中段记录跨批丢弃并继续定位换行后的记录，保持待确认', async () => {
  const { MiddleScan } = await import('../../src/renderer/workbench/monitor/tail.ts')
  const large = '长'.repeat(1_500_000) + '\n'
  const source = transcript(large + '{}\n')
  const scan = new MiddleScan(0)
  const seen: [number, number][] = []
  const end = source.log().size
  let status: string = 'limited'
  for (let i = 0; i < 8 && status === 'limited'; i++) {
    status = await scan.read(source.bridge, '/rollout', end, { size: end, version: '1' }, (line, offset) => { seen.push([line.length, offset]) }, true)
    if (i === 2) expect(scan).toMatchObject({ fragments: [] })
  }
  expect.soft(seen).toEqual([[2, Buffer.byteLength(large)]])
  expect(status).toBe('incomplete')
  const log = transcript(head('thread') + longBlock.repeat(17) + large + longBlock.repeat(16) + event(questionText))
  const logs = new Map<string, LogCursor>()
  for (let i = 0; i < 8; i++) await pollMonitor(log.bridge, logs, 100)
  expect((await pollMonitor(log.bridge, logs, 100)).sessions[0]?.codexEntryUnconfirmed).toBe(true)
})

it('Claude 从 SDK 启动，中段出现编辑器入口后尾部快捷回复续跑仍提醒', async () => {
  const sdk = claudeRow({ type: 'user', entrypoint: 'sdk-cli', message: { content: '继续' } })
  const ide = claudeRow({ type: 'assistant', entrypoint: 'claude-vscode' })
  const end = claudeRow({ type: 'assistant', entrypoint: 'sdk-cli', message: { stop_reason: 'end_turn',
    content: [{ type: 'text', text: '是否发布？' }] } })
  const source = transcript(sdk + padding(320_000) + ide + padding(100_000).repeat(185) + sdk + end, 'claude')
  const cursors = new Map<string, LogCursor>()
  let snapshot = await pollMonitor(source.bridge, cursors, 200)
  expect(snapshot.pendingQuestionSessionIds).toEqual(['claude:/rollout'])
  for (let i = 0; i < 24 && cursors.get('/rollout')?.middle; i++) {
    snapshot = await pollMonitor(source.bridge, cursors, 200)
    if (cursors.get('/rollout')?.middle) {
      expect(snapshot.pendingQuestionSessionIds).toEqual(['claude:/rollout'])
      if (cursors.get('/rollout')?.middle?.history.claudeInteractive) expect(snapshot.sessions[0]?.nonInteractive).toBeUndefined()
    }
  }
  expect(snapshot.pendingQuestionSessionIds).toEqual([])
  const requests = sessionRequests(snapshot.sessions, {}, [])
  expect(stuckPoints(snapshot.sessions, requests.waitingMessages, requests.owners, [], {}, {}, 200)).toMatchObject([{ text: '是否发布？' }])
})

it('Antigravity 跨过 4 MiB 缺口后，带编号的手动输入恢复无编号末问', async () => {
  const user = (step: number, at: number) => JSON.stringify({ step_index: step, timestamp: at, type: 'USER_INPUT', source: 'USER', content: '继续' }) + '\n'
  const source = transcript(user(0, 1000) + longBlock.repeat(16) + padding(5 * 1024 * 1024)
    + user(1, 15_000) + longBlock.repeat(16), 'antigravity')
  const bridge = { ...source.bridge, files: async () => [{ ...source.log(), printDispatchTimes: [1000] }] }
  const cursors = new Map<string, LogCursor>()
  const scan = async () => (await pollMonitor(bridge, cursors, 20_000)).sessions[0]!
  expect((await scan()).nonInteractive).toBeUndefined()
  source.append(JSON.stringify({ timestamp: 20_000, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '继续吗？' }) + '\n')
  const latest = await scan()
  expect(latest.decisionMessage?.text).toBe('继续吗？')
  expect(waitingQuestion(latest, latest.decisionMessage!)).toBe(true)
})

it('Antigravity 中段超长记录不阻断后续无步骤号的消息，位置无法核实的题暂缓', async () => {
  const msg = (step?: number) => JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: step ? questionText : '后续无编号提问？', step_index: step }) + '\n'
  const source = transcript(longBlock.repeat(16) + padding(5 * 1024 * 1024) + longBlock.repeat(16) + msg(3), 'antigravity')
  const cursors = new Map<string, LogCursor>()
  const scan = async () => (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  expect((await scan())?.decisionMessage).toBeNull()
  source.append(msg())
  expect((await scan()).decisionMessage?.text).toBe('后续无编号提问？')
  expect((await source.poll()).messages.map(m => m.text)).toEqual(['后续无编号提问？'])
})

it('跳过超长 Claude 半行时已到文件尾，仍等换行后才解除通知暂缓', async () => {
  const source = transcript(claudeUser('开始'), 'claude')
  const cursors = new Map<string, LogCursor>()
  const poll = () => pollMonitor(source.bridge, cursors, 200)
  await poll()
  source.append('{"type":"user","content":"' + 'x'.repeat(4 * 1024 * 1024 + 32))
  let snapshot = await poll()
  for (let i = 0; i < 5 && cursors.get('/rollout')!.offset < source.log().size; i++) snapshot = await poll()
  expect(cursors.get('/rollout')!.offset).toBe(source.log().size)
  expect(snapshot.failedSessionIds).toContain('claude:/rollout')
  source.append('"}\n')
  expect((await poll()).failedSessionIds).not.toContain('claude:/rollout')
})

it.each(['继承', '冲突', '首次未知'] as const)('来源审查：Antigravity 重放步骤、正文和原生题共用首次来源（%s）', async mode => {
  const ask = (text: string, dir?: string) => JSON.stringify({step_index: 3, timestamp: 100, type: 'PLANNER_RESPONSE', source: 'MODEL',
    status: 'DONE', cwd: dir, content: text, tool_calls: [{name: 'ask_question', args: {questions: [{question: text}]}}, {name: 'read_file', args: {path: 'a'}}]}) + '\n'
  const source = transcript(ask('继续吗？', mode === '首次未知' ? undefined : '/a') + '{"cwd":"/b"}\n' + ask('继续么？', mode === '继承' ? undefined : '/b'), 'antigravity')
  const s = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!
  const expected = mode === '继承' ? '/a' : ''
  expect(s.attention?.sourceCwd ?? '').toBe(expected)
  const messages = (await source.poll()).messages
  expect(messages.length).toBeGreaterThan(0)
  expect(messages.map(m => m.sourceCwd || '')).toEqual(messages.map(() => expected))
})

it.each(['继承', '冲突', '首次未知'] as const)('来源审查：Codex 同编号改标点保留首次来源（%s）', async mode => {
  const source = transcript(row('session_meta', {id: 'thread', ...(mode !== '首次未知' && {cwd: '/a'})}) + event('继续?', 'q') +
    row('turn_context', {cwd: '/b'}) + item({type: 'message', role: 'assistant', id: 'q', content: '继续？', ...(mode !== '继承' && {cwd: '/b'})}))
  const expected = mode === '继承' ? '/a' : ''
  expect((await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!.decisionMessage?.sourceCwd || '').toBe(expected)
  expect((await source.poll()).messages.at(-1)?.sourceCwd || '').toBe(expected)
})

it.each(['claude', 'codex'] as const)('来源审查：%s 原生调用重放保留首卡位置，明确冲突后不能恢复', async product => {
  const ask = (q: string, cwd?: string) => product === 'claude' ? JSON.stringify({type: 'assistant', timestamp: 100, cwd,
    message: {content: [{type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {questions: [{question: q}]}}]}}) + '\n'
    : item({type: 'function_call', call_id: 'q', name: 'request_user_input', cwd, arguments: JSON.stringify({questions: [{question: q}]})})
  const source = transcript((product === 'codex' ? head('thread') : '') + ask('继续?', '/a'), product)
  const cursors = new Map<string, LogCursor>()
  const get = async () => (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!.attention!
  const first = await get()
  source.append((product === 'claude' ? '{"cwd":"/b"}\n' : row('turn_context', {cwd: '/b'})) + ask('继续？'))
  expect(await get()).toMatchObject({id: first.id, sourceCwd: '/a', native: {questions: [{question: '继续？'}]}})
  source.append(ask('继续！', '/b') + ask('继续吗？', '/a'))
  expect((await get()).sourceCwd || '').toBe('')
})

it('来源审查：同线程子代理头不能给主会话题目授权', async () => {
  const source = transcript(row('session_meta', {id: 'main', cwd: '/a'}) + row('session_meta', {id: 'main', parent_thread_id: 'parent', cwd: '/b'}) + event('继续？'))
  expect((await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!.decisionMessage?.sourceCwd).toBe('/a')
  expect((await source.poll()).messages.at(-1)?.sourceCwd).toBe('/a')
})

it.each(['codex', 'antigravity'] as const)('来源审查：%s 增量跳过超长记录清空授权，显示目录保留', async product => {
  const codex = product === 'codex'
  const context = (cwd: string) => codex ? row('turn_context', {cwd}) : JSON.stringify({cwd, timestamp: 100}) + '\n'
  const question = (text: string) => codex ? event(text) : JSON.stringify({type: 'PLANNER_RESPONSE', timestamp: 100, source: 'MODEL', content: text}) + '\n'
  const source = transcript((codex ? head('main') : '') + context('/a'), product)
  const cursors = new Map<string, LogCursor>()
  const read = async () => (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  await read()
  await source.poll()
  source.append(JSON.stringify({cwd: '/b', pad: 'x'.repeat(MONITOR_READ_MAX + 100)}) + '\n' + question('旧目录？'))
  await read()
  await source.poll()
  const session = await read()
  expect(session.cwd).toBe('/a')
  expect(session.decisionMessage!.sourceCwd || '').toBe('')
  expect((await source.poll()).messages.at(-1)!.sourceCwd || '').toBe('')
  source.append(context('/c') + question('新目录？'))
  expect((await read()).decisionMessage?.sourceCwd).toBe('/c')
})

it('来源审查：子会话跳过中段不能导出头部授权，尾部新证据才生效', async () => {
  const source = transcript(row('session_meta', {id: 'child', parent_thread_id: 'root', cwd: '/a'}) +
    padding(MONITOR_READ_MAX) + row('turn_context', {cwd: '/b'}) + padding(MONITOR_READ_MAX) + event('继续？'))
  const cursors = new Map<string, LogCursor>()
  const session = (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  expect(session.cwd).toBe('/a')
  expect(session.decisionMessage!.sourceCwd || '').toBe('')
  expect(cursors.get('/rollout')?.windowHistory).toBeUndefined()
  expect((await source.poll()).messages.at(-1)?.sourceCwd || '').toBe('')
  source.append(row('turn_context', {cwd: '/c'}) + event('恢复？'))
  expect((await pollMonitor(source.bridge, cursors, 100)).sessions[0]!.decisionMessage?.sourceCwd).toBe('/c')
})

it('来源审查：exec_command_end 不补贴首次未知的调用来源', async () => {
  const source = transcript(head('thread') + item({type: 'function_call', name: 'exec_command', call_id: 'x', arguments: '{"cmd":"pwd"}'}) +
    row('turn_context', {cwd: '/b'}) + row('event_msg', {type: 'exec_command_end', call_id: 'x', command: 'pwd', exit_code: 0}))
  expect((await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!.steps.at(-1)!.sourceCwd || '').toBe('')
})

it.each(['claude', 'antigravity'] as const)('来源审查：%s 大日志尾窗里的同项目工具保有可解读的来源', async product => {
  const call = product === 'claude' ? {type: 'assistant', timestamp: 100, message: {content: [{type: 'tool_use', name: 'Other', id: 'tool'}]}}
    : {timestamp: 100, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{id: 'tool', name: 'Other'}]}
  const prefix = '{"cwd":"/a"}\n' + padding(MONITOR_READ_MAX) + '{"cwd":"/b"}\n' + padding(MONITOR_READ_MAX)
  const source = transcript(prefix + JSON.stringify(call) + '\n', product)
  const cursors = new Map<string, LogCursor>()
  const s = (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  const steps = cursors.get('/rollout')!.draft.agSteps
  const view = await source.poll()
  const activity = activityExplainSnapshot(s, view, 100)
  expect(view.messages.at(-1)?.sourceCwd).toBe('/b')
  expect(activity.cwd).toBe('/b')
  if (steps) expect(steps.cwdBeforeTail(15)).toBe('/a')
})

it.each(['claude', 'codex'] as const)('来源审查：%s 回执明确记录另一目录，已有步骤及其活动一起失去来源', async product => {
  const call = product === 'codex' ? row('session_meta', {id: 'thread', cwd: '/a'}) +
    item({type: 'function_call', name: 'exec_command', call_id: 'tool', arguments: '{"cmd":"pwd"}'}) :
    JSON.stringify({type: 'assistant', cwd: '/a', timestamp: 100, message: {content: [{type: 'tool_use', id: 'tool', name: 'Bash', input: {command: 'pwd'}}]}}) + '\n'
  const result = product === 'codex' ? item({type: 'function_call_output', cwd: '/b', call_id: 'tool', output: 'Process exited with code 0'}) :
    JSON.stringify({type: 'user', cwd: '/b', timestamp: 101, message: {content: [{type: 'tool_result', tool_use_id: 'tool', content: '完成'}]}}) + '\n'
  const source = transcript(call, product)
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(source.bridge, cursors, 100)
  await source.poll()
  source.append(result)
  const s = (await pollMonitor(source.bridge, cursors, 102)).sessions[0]!
  expect.soft(s.steps.at(-1)!.sourceCwd || '').toBe('')
  const v = await source.poll()
  expect.soft(v.messages.find(m => m.kind === 'call')!.sourceCwd || '').toBe('')
  expect(activityExplainSnapshot(s, v, 102).cwd).toBe('')
})

it('来源审查：异步题的接收回执不能保留发生冲突的授权', async () => {
  const source = transcript(row('session_meta', {id: 'thread', cwd: '/a'}) +
    item({type: 'function_call', name: 'request_user_input_async', call_id: 'q', arguments: '{}'}) +
    item({type: 'function_call_output', call_id: 'q', cwd: '/b', output: '{"accepted":true}'}))
  expect((await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!.attention!.sourceCwd || '').toBe('')
})

it.each(['claude', 'codex'] as const)('来源审查：%s 中段的首次原生调用在尾窗重放时沿用原授权和位置', async product => {
  const context = (cwd: string) => product === 'codex' ? row('turn_context', {cwd}) : JSON.stringify({cwd}) + '\n'
  const call = (question: string) => product === 'codex'
    ? item({type: 'function_call', name: 'request_user_input', call_id: 'q', arguments: JSON.stringify({questions: [{question}]})})
    : JSON.stringify({type: 'assistant', timestamp: 100, message: {content: [{type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {questions: [{question}]}}]}}) + '\n'
  const prefix = (product === 'codex' ? head('t') : '') + padding(MONITOR_READ_MAX) + context('/a')
  const source = transcript(prefix + call('继续？') + context('/b') + padding(MONITOR_READ_MAX) + call('继续吗？'), product)
  const cursors = new Map<string, LogCursor>()
  const s = (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  expect.soft(s.attention).toMatchObject({id: 'approval:/rollout:question:byte:' + Buffer.byteLength(prefix) + ':0', sourceCwd: '/a'})
  const checkpoint = cursors.get('/rollout')!
  for (const shared of [true, false]) {
    const c = createConversationCursor(s.id, source.log())
    const view = await pollConversation(source.bridge, c, source.log(), shared ? checkpoint.windowHistory : undefined, undefined,
      shared ? checkpoint.claudeWindow : undefined)
    expect.soft(view.messages.find(m => m.callId === 'q')?.sourceCwd).toBe('/a')
  }
})

it('来源审查：Claude 收尾题重放只更新题目，回执和来源仍属于首卡', async () => {
  const ask = (question: string, cwd?: string) => JSON.stringify({type: 'assistant', cwd, timestamp: 100,
    message: {content: [nextStep('q', {ask: question})]}}) + '\n'
  const source = transcript(ask('继续?', '/a') + JSON.stringify(nextStepResult('q')) + '\n', 'claude')
  const cursors = new Map<string, LogCursor>()
  const get = async () => (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!.attention!
  const first = await get()
  source.append('{"cwd":"/b"}\n' + ask('继续吗？'))
  expect.soft(await get()).toMatchObject({id: first.id, sourceCwd: '/a', native: {questions: [{question: '继续吗？'}]}})
  source.append(ask('确认吗？', '/b'))
  expect((await get()).sourceCwd || '').toBe('')
})

it.each([false, true])('来源审查：中段超长记录后由后续证据重新授权，含新目录=%s', async restored => {
  const source = transcript(row('session_meta', {id: 't', cwd: '/a'}) + padding(MONITOR_READ_MAX) +
    padding(5 * 1024 * 1024) + (restored ? row('turn_context', {cwd: '/c'}) : '') + padding(MONITOR_READ_MAX) + event('继续？'))
  const s = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!
  expect.soft(s.decisionMessage?.sourceCwd ?? '').toBe(restored ? '/c' : '')
  expect((await source.poll()).messages.at(-1)?.sourceCwd ?? '').toBe(restored ? '/c' : '')
})

it('来源审查：Antigravity 只更新状态且来源冲突时，原步骤和待答题都撤销授权', async () => {
  const step = {step_index: 7, timestamp: 100, type: 'PLANNER_RESPONSE', source: 'MODEL'}
  const first = {...step, cwd: '/a', status: 'RUNNING', tool_calls: [{id: 'q', name: 'ask_question', args: {questions: [{question: '继续？'}]}}, {id: 'r', name: 'read_file', args: {path: 'a'}}]}
  const source = transcript(JSON.stringify(first) + '\n', 'antigravity')
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(source.bridge, cursors, 100)
  await source.poll()
  source.append(JSON.stringify({...step, cwd: '/b', status: 'DONE'}) + '\n')
  const s = (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  expect.soft(s.attention!.sourceCwd || '').toBe('')
  expect.soft(s.steps.find(row => row.callId === 'r')!.sourceCwd || '').toBe('')
  expect((await source.poll()).messages.find(m => m.callId === 'r')!.sourceCwd || '').toBe('')
})

it.each([true, false])('来源审查：Antigravity 按工具调用编号重放原生题，含步骤编号=%s', async indexed => {
  const ask = (n: number, cwd?: string) => JSON.stringify({source: 'MODEL', type: 'PLANNER_RESPONSE', timestamp: 100, cwd,
    ...(indexed && {step_index: n}), tool_calls: [{id: 'q', name: 'ask_question', args: {questions: [{question: '确认' + n + '？'}]}}]}) + '\n'
  const source = transcript(ask(1, '/a'), 'antigravity')
  const cursors = new Map<string, LogCursor>()
  const read = async () => (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  const first = (await read()).attention!
  source.append('{"cwd":"/b"}\n' + ask(2))
  expect.soft((await read()).attentions).toMatchObject([{id: first.id, sourceCwd: '/a', native: {questions: [{question: '确认2？'}]}}])
  source.append(ask(3, '/b'))
  expect((await read()).attentions?.map(a => a.sourceCwd ?? '')).toEqual([''])
})

it('来源审查：Codex 会话头晚到时，不能从缺口前的暂存记录恢复授权', async () => {
  const source = transcript(row('turn_context', {cwd: '/a'}) + event('尚未收到会话头'))
  await source.poll()
  source.append(padding(MONITOR_READ_MAX + 100) + head('late') + event('继续？'))
  await source.poll()
  const question = (await source.poll()).messages.at(-1)
  expect(question?.text).toBe('继续？')
  expect(question?.sourceCwd ?? '').toBe('')
})

it.each(['limited', 'pending'] as const)('来源审查：Codex 中段为 %s 时，概要和对话的临时尾窗都不继承头部授权', async mode => {
  const meta = row('session_meta', {id: 't', cwd: '/a'})
  const source = transcript(meta + padding(MONITOR_READ_MAX - meta.length) + row('turn_context', {cwd: '/b'}) +
    padding(MONITOR_READ_MAX).repeat(mode === 'limited' ? 13 : 2) + event('继续？'))
  let growing = mode === 'pending'
  const bridge = {...source.bridge, read: async (...args: Parameters<MonitorBridge['read']>) => {
    const part = (await source.bridge.read(...args))!
    return growing && args[1] === MONITOR_READ_MAX && args[2] > 1
      ? {...part, grew: true, sizeBeforeGrowth: part.size, size: part.size + 1} : part
  }}
  const cursors = new Map<string, LogCursor>()
  const poll = async () => (await pollMonitor(bridge, cursors, 100)).sessions[0]!
  const s = await poll()
  expect(cursors.get('/rollout')!.draft.codexEntryScan).toBe(mode)
  expect(s.decisionMessage?.text).toBe('继续？')
  expect(s.decisionMessage?.sourceCwd).toBeUndefined()
  const view = await pollConversation(bridge, source.cursor, source.log())
  expect(view.messages.at(-1)?.text).toBe('继续？')
  expect(view.messages.at(-1)?.sourceCwd).toBeUndefined()
  growing = false
  for (let i = 0; i < 20 && !cursors.get('/rollout')!.windowHistory; i++) await poll()
  expect((await poll()).decisionMessage?.sourceCwd).toBe('/b')
})

it.each([['/work/a/sub', '/work/a/sub'], ['/work/a/./lib/../sub', '/work/a/./lib/../sub'],
  ['/work/also', ''], ['/work/a/../b', '']])('二轮审查：执行事件目录 %s 同步到概要、调用与回执', async (cwd, expected) => {
  const source = transcript(row('session_meta', {id: 't', cwd: '/work/a'}) +
    item({type: 'function_call', name: 'exec_command', call_id: 'x', arguments: '{"cmd":"pwd"}'}))
  const cursors = new Map<string, LogCursor>()
  const read = async () => (await pollMonitor(source.bridge, cursors, 100)).sessions[0]!
  await read()
  await source.poll()
  source.append(row('event_msg', {type: 'exec_command_begin', call_id: 'x', cwd, command: 'pwd'}))
  expect.soft((await read()).steps.at(-1)?.sourceCwd ?? '').toBe(expected)
  source.append(row('event_msg', {type: 'exec_command_end', call_id: 'x', cwd, command: 'pwd', exit_code: 0}) +
    item({type: 'function_call_output', call_id: 'x', output: 'Process exited with code 0'}))
  const s = await read(), v = await source.poll()
  expect.soft(s.steps.at(-1)?.sourceCwd ?? '').toBe(expected)
  const messages = v.messages.filter(m => m.callId === 'x')
  expect(messages.length).toBeGreaterThanOrEqual(2)
  expect.soft(messages.map(m => m.sourceCwd ?? '')).toEqual(messages.map(() => expected))
  expect(activityExplainSnapshot(s, v, 100).cwd).toBe(expected)
})

it('二轮审查：Codex 普通消息顶层目录只适用于这条消息', async () => {
  const source = transcript(row('session_meta', {id: 't', cwd: '/a'}) + JSON.stringify({type: 'event_msg', cwd: '/b',
    payload: {type: 'agent_message', message: '第一条？'}}) + '\n' + event('第二条？'))
  const s = (await pollMonitor(source.bridge, new Map(), 100)).sessions[0]!
  expect.soft(s.decisionMessage?.sourceCwd).toBe('/a')
  expect.soft(s.verifiedCwd).toBe('/a')
  expect((await source.poll()).messages.map(m => m.sourceCwd)).toEqual(['/b', '/a'])
})

it('二轮审查：执行事件细化目录后，命令重放保留子目录，冲突回执撤销授权', async () => {
  const command = item({type: 'function_call', call_id: 'cmd', name: 'exec_command', cwd: '/work/a', arguments: '{"cmd":"pwd"}'})
  const execution = (cwd: string) => JSON.stringify({type: 'event_msg', cwd: '/work/a',
    payload: {type: 'exec_command_end', cwd, call_id: 'cmd', command: 'pwd', exit_code: 0}}) + '\n'
  const source = transcript(row('session_meta', {id: 't', cwd: '/work/a'}) + command + execution('/work/a/sub') + command)
  const cursors = new Map<string, LogCursor>()
  const check = async (cwd: string) => {
    const [s] = (await pollMonitor(source.bridge, cursors, 100)).sessions
    expect(s!.steps.length).toBeGreaterThan(0)
    expect(s!.steps.map(step => step.sourceCwd ?? '')).toEqual(s!.steps.map(() => cwd))
    const messages = (await source.poll()).messages.filter(m => m.callId === 'cmd')
    expect(messages.length).toBeGreaterThan(0)
    expect(messages.map(m => m.sourceCwd ?? '')).toEqual(messages.map(() => cwd))
  }
  await check('/work/a/sub')
  source.append(execution('/work/b') + command)
  await check('')
})

it('重复打开已结束的长对话，历史索引不常驻展开的消息，跨窗口重放仍只列一次', async () => {
  const before = head('thread') + Array.from({ length: 100 }, (_, i) => event('历史'.repeat(300) + i, 'old-' + i)).join('')
  const source = transcript(before + event('末问？', 'ask') + padding(MONITOR_READ_MAX - 200) +
    response('末问？', 'ask') + row('event_msg', { type: 'task_complete' }))
  const logs = new Map<string, LogCursor>()
  await pollMonitor(source.bridge, logs, 100)
  const history = logs.get('/rollout')!.windowHistory!
  const bytes = () => JSON.stringify(history.replies, (_, value) => ArrayBuffer.isView(value) ? 'x'.repeat(value.byteLength) : value).length
  const retained = bytes()
  for (let pass = 0; pass < 2; pass++) {
    const view = await pollConversation(source.bridge, createConversationCursor('/rollout', source.log()), source.log(), history)
    expect(view.messages.map(m => m.text)).toEqual(['末问？'])
    expect(view.messages[0]?.id).toContain('byte:' + Buffer.byteLength(before) + ':')
    expect(bytes()).toBeLessThanOrEqual(retained)
  }
})
