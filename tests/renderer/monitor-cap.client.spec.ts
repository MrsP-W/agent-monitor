/** 一个会话的记录多到放不下时留哪些：先丢最旧的工具记录，提问和回复留着。 */
import { expect, it } from 'vitest'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { MONITOR_MESSAGE_CAP, type MonitorLog, type MonitorMessage } from '../../src/renderer/workbench/monitor/model.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { tickReader } from '../../src/renderer/workbench/monitor/tail.ts'
import { timelineStream } from '../../src/renderer/workbench/monitor/stream.ts'

type Product = MonitorLog['product']
const line = (value: unknown) => JSON.stringify(value) + '\n'
const claude = (type: string, content: unknown[]) => line({ type, cwd: '/demo', timestamp: 1000, message: { content } })
const codex = (payload: object) => line({ type: 'response_item', payload })
/** 三家各自怎么记提问、回复和一次工具来回。Antigravity 的调用和结果写在同一条里。 */
const written: Partial<Record<Product, { head: string; ask(text: string): string; reply(text: string): string; tool(n: number): string }>> = {
  claude: { head: '', ask: text => claude('user', [{ type: 'text', text }]), reply: text => claude('assistant', [{ type: 'text', text }]),
    tool: n => claude('assistant', [{ type: 'tool_use', id: 'c' + n, name: 'Bash', input: { command: 'run ' + n } }]) + claude('user', [{ type: 'tool_result', tool_use_id: 'c' + n, content: '结果' + n }]) },
  codex: { head: line({ type: 'session_meta', payload: { id: 'demo' } }), ask: text => line({ type: 'event_msg', payload: { type: 'user_message', message: text } }),
    reply: text => line({ type: 'event_msg', payload: { type: 'agent_message', message: text } }),
    tool: n => codex({ type: 'custom_tool_call', name: 'exec', call_id: 'c' + n, input: 'run ' + n }) + codex({ type: 'custom_tool_call_output', call_id: 'c' + n, output: '结果' + n }) },
  antigravity: { head: '', ask: text => line({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: text }), reply: text => line({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: text }),
    tool: n => line({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ id: 'c' + n, name: 'run', args: { n }, result: '结果' + n }] }) },
}

/** 分几次追加读完，返回最后留下的。 */
async function read(product: Product, parts: readonly string[]) {
  let body = Buffer.alloc(0)
  const cursor = createConversationCursor('demo', { identity: '/log', path: '/log', product })
  let view: Awaited<ReturnType<typeof pollConversation>> | undefined
  for (const part of parts) {
    body = Buffer.concat([body, Buffer.from(part)])
    view = await pollConversation({ read: async (_path, offset, max) => {
      const data = body.subarray(offset, offset + max)
      return { data, bytes: data.length, size: body.length, version: String(body.length) }
    } }, cursor)
    expect(view.error).toBeUndefined()
  }
  return view!
}
const spoken = (messages: readonly MonitorMessage[]) => messages.filter(message => message.role !== 'tool').map(message => message.text)
const tools = (messages: readonly MonitorMessage[]) => messages.filter(message => message.role === 'tool')
const range = (count: number) => Array.from({ length: count }, (_, n) => n)

it.each(['claude', 'codex', 'antigravity'] as const)('%s 一轮里连着动手几百次，提问和回复还在，丢的是最旧的工具记录', async product => {
  const { head, ask, reply, tool } = written[product]!
  const rows = [head + ask('帮我整理报表'), reply('先看一遍再动手'), ...range(260).map(tool)]
  const once = await read(product, [rows.join('')])
  expect(spoken(once.messages)).toEqual(['帮我整理报表', '先看一遍再动手'])
  expect(once.messages).toHaveLength(MONITOR_MESSAGE_CAP)
  expect(once.limited).toBe(true)
  expect(tools(once.messages).map(message => message.callId)).toEqual(range(199).flatMap(n => ['c' + (n + 61), 'c' + (n + 61)]))
  // 一边写一边读，留下的和一次读完的一样。
  const growing = await read(product, rows)
  expect(growing.messages).toEqual(once.messages)
  expect(growing.limited).toBe(true)
  // 又说了一句，照样都在。
  const more = await read(product, [...rows, reply('整理好了')])
  expect(spoken(more.messages)).toEqual(['帮我整理报表', '先看一遍再动手', '整理好了'])
  expect(more.messages).toHaveLength(MONITOR_MESSAGE_CAP)
})

it.each(['claude', 'codex', 'antigravity'] as const)('%s 说的话本身就放不下时，最近的工具记录仍留着一些', async product => {
  const { head, ask, reply, tool } = written[product]!
  const rows = [head, ...range(250).flatMap(n => [ask('问' + n), reply('答' + n), tool(n)])]
  const view = await read(product, [rows.join('')])
  expect(view.messages).toHaveLength(MONITOR_MESSAGE_CAP)
  expect(tools(view.messages)).toHaveLength(100)
  expect(tools(view.messages).at(-1)!.callId).toBe('c249')
  expect(spoken(view.messages)[0]).toBe('问100')
  expect((await read(product, rows)).messages).toEqual(view.messages)
})

it('只发图片开的那一轮，前面的工具记录丢掉后，剩下的仍不算到上一轮的回复名下', async () => {
  const { ask, reply, tool } = written.claude!
  const image = claude('user', [{ type: 'image', source: { type: 'base64', data: '' } }])
  const { messages } = await read('claude', [ask('先做第一件') + reply('第一件做完了') + image + range(260).map(tool).join('')])
  const groups = timelineStream(messages).filter(entry => entry.kind === 'tools')
  expect(spoken(messages)).toEqual(['先做第一件', '第一件做完了'])
  expect(groups.map(group => group.ownerId)).toEqual([undefined])
  expect(tools(messages).every(message => message.sourceCwd === '/demo')).toBe(true)
})

/** 一份磁盘上的记录，读的字节数另记。 */
function stored(product: Product, text: string) {
  let body = Buffer.from(text)
  const count = { bytes: 0 }
  const log = (): MonitorLog => ({ identity: '/log', path: '/log', product, size: body.length, stamp: String(body.length) })
  return {
    log, count, append: (more: string) => { body = Buffer.concat([body, Buffer.from(more)]) },
    bridge: { files: async () => [log()], readText: async () => null, read: async (_path: string, offset: number, max: number) => {
      const data = body.subarray(offset, offset + max)
      count.bytes += data.length
      return { data, bytes: data.length, size: body.length, version: String(body.length) }
    } },
  }
}
/** 照应用里的先后：每一轮先读概要，对话接着用这一轮的结果。 */
function follow(file: ReturnType<typeof stored>) {
  const cursors = new Map<string, LogCursor>()
  const cursor = createConversationCursor('demo', file.log())
  return { summary: () => pollMonitor(file.bridge, cursors, 2000), tick: async () => {
    const bridge = { ...file.bridge, ...tickReader(file.bridge) }
    await pollMonitor(bridge, cursors, 2000)
    const { draft, windowHistory, claudeWindow } = cursors.get('/log')!
    const view = await pollConversation(bridge, cursor, file.log(), windowHistory, draft.agSteps, claudeWindow)
    expect(view.error).toBeUndefined()
    return view
  } }
}
/** 一次工具来回，结果有这么多字。 */
const bulky = (product: Product, n: number, size: number) => written[product]!.tool(n).replace('结果' + n, '果'.repeat(size))

it.each(['claude', 'codex', 'antigravity'] as const)('%s 最后一句话之后有 2 MB 工具记录，第一次读入仍留着提问和回复', async product => {
  const { head, ask, reply } = written[product]!
  const text = [head, ask('早先的问'), reply('早先的答'), bulky(product, 90, 200_000), ask('帮我整理报表'), reply('先看一遍再动手'), ...range(4).map(n => bulky(product, n, 170_000))].join('')
  expect((await read(product, [text])).messages.filter(message => message.role !== 'tool').map(({ role, text }) => [role, text]))
    .toEqual([['user', '帮我整理报表'], ['assistant', '先看一遍再动手']])
  const file = stored(product, text)
  const reader = follow(file)
  const first = await reader.tick()
  // 除了概要本来要读的，只多读这两句话。
  const { bytes } = file.count
  file.count.bytes = 0
  await follow(file).summary()
  expect(bytes - file.count.bytes).toBeLessThanOrEqual(2 * 64_000)
  expect(spoken(first.messages)).toEqual(['帮我整理报表', '先看一遍再动手'])
  expect(first.limited).toBe(true)
  // 接着又动手、又说话，仍是那两句在前，不重复。
  file.append(bulky(product, 5, 10) + reply('整理好了'))
  expect(spoken((await reader.tick()).messages)).toEqual(['帮我整理报表', '先看一遍再动手', '整理好了'])
})

it.each(['claude', 'codex', 'antigravity'] as const)('%s 前文太长、要分几轮核对的，核对完也留着最后一问一答，核对完以前不拿早先的话顶替', async product => {
  const { head, ask, reply } = written[product]!
  const results = range(40).map(n => bulky(product, n, 170_000))
  const reader = follow(stored(product, [head, ask('早先的问'), reply('早先的答'), ...results.slice(0, 30), ask('帮我整理报表'), reply('先看一遍再动手'), ...results.slice(30)].join('')))
  const seen: string[][] = []
  // 每轮最多读四分之一秒，电脑忙时轮数会多，看到三回为止。
  for (let n = 0; n < 200 && seen.length < 3; n++) {
    const words = spoken((await reader.tick()).messages)
    if (words.length) seen.push(words)
  }
  expect(seen.length).toBeGreaterThan(0)
  for (const words of seen) expect(words).toEqual(['帮我整理报表', '先看一遍再动手'])
})

it.each(['claude', 'codex', 'antigravity'] as const)('%s 一直开着看，后面又来了很多很长的工具记录，最后一问一答仍留着', async product => {
  const { head, ask, reply } = written[product]!
  const view = await read(product, [head + ask('早先的问') + reply('早先的答') + ask('帮我整理报表') + reply('先看一遍再动手'), ...range(14).map(n => bulky(product, n, 170_000))])
  expect(spoken(view.messages)).toEqual(['帮我整理报表', '先看一遍再动手'])
  expect(tools(view.messages).length).toBeLessThan(28)
})

it('Codex 最后那句回复的另一份记在很长的工具记录之后，只列一遍', async () => {
  const { head, ask, reply } = written.codex!
  const text = head + ask('帮我整理报表') + reply('先看一遍再动手') + range(4).map(n => bulky('codex', n, 170_000)).join('')
  const copy = codex({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '先看一遍再动手' }] })
  const file = stored('codex', text)
  const reader = follow(file)
  expect(spoken((await reader.tick()).messages)).toEqual(['帮我整理报表', '先看一遍再动手'])
  file.append(copy)
  const { messages } = await reader.tick()
  expect(spoken(messages).filter(words => words === '先看一遍再动手')).toHaveLength(1)
  expect(new Set(messages.map(message => message.id)).size).toBe(messages.length)
})

it('Claude 提问里贴着大图也取得回来；后来只发图片开的那一轮，步骤不算到取回的回复名下', async () => {
  const { ask, reply } = written.claude!
  const image = { type: 'image', source: { type: 'base64', data: 'A'.repeat(300_000) } }
  const long = range(4).map(n => bulky('claude', n, 170_000)).join('')
  const asked = claude('user', [image, { type: 'text', text: '照这张图改' }])
  const groups = (messages: readonly MonitorMessage[]) => timelineStream(messages).flatMap(entry => entry.kind === 'tools' ? [entry.ownerId] : [])
  const same = await follow(stored('claude', ask('早先的问') + asked + reply('好的') + long)).tick()
  expect(spoken(same.messages)).toEqual(['照这张图改', '好的'])
  expect(groups(same.messages)).toEqual([same.messages[1]!.id])
  const next = await follow(stored('claude', asked + reply('好的') + claude('user', [image]) + long)).tick()
  expect(spoken(next.messages)).toEqual(['照这张图改', '好的'])
  expect(groups(next.messages)).toEqual([undefined])
  // 中间可能换过目录，取回的话不带来源目录。
  expect(next.messages.slice(0, 2).every(message => message.sourceCwd === undefined)).toBe(true)
})
