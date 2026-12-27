// node --expose-gc --import tsx scripts/perf-probe/memory.mjs
// 两个独立的 V8 堆通过结构化克隆传分片。只在测量边界回收，计时不包含造数据、回收和拆分归因。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { isMainThread, parentPort, Worker } from 'node:worker_threads'
import { createListingDecoder, createListingEncoder } from '../../src/main/listing-delta.ts'

const count = 1300, recent = 8
const now = new Date(2026, 0, 2, 20).getTime()
const MB = bytes => Math.round(bytes / 1e5) / 10
const ms = value => Math.round(value)
const cpuMs = start => {
  const { user, system } = process.cpuUsage(start)
  return ms((user + system) / 1000)
}

async function prepare(home) {
  const codex = join(home, '.codex/sessions/2026/01/01')
  const claude = join(home, '.claude/projects/demo')
  for (const dir of [codex, claude]) await mkdir(dir, { recursive: true })
  const words = ['会话', '列表', '边界', '读取', '输入', '计算', '返回', '结果', '测试', '检查', '记录', '位置', '工具', '文件', '模块', '实例']
  let seed = 11
  function sentence() {
    let text = ''
    for (let i = 0; i < 10; i++) {
      seed = Math.imul(1664525, seed) + 1013904223 | 0
      text += words[seed >>> 28]
    }
    return text + '。'
  }
  let total = 0, lines = 0
  for (let i = 0; i < count; i++) {
    const age = count - i
    const timestamp = new Date(now - (age <= recent ? age * 10_000 : 3600_000 + age * 40_000)).toISOString()
    const cwd = '/demo/projects/workspace-' + i % 32
    const complete = i % 23 !== 0
    const rows = []
    const add = (type, payload) => rows.push(JSON.stringify({ type, timestamp, payload }))
    const say = (type, id, content, fields) => rows.push(JSON.stringify({ type, cwd, timestamp, uuid: id,
      message: { role: type, id, content: [content], ...fields } }))
    const isCodex = i % 2 === 0
    const rounds = [10, 10, 10, 10, 36, 36, 36, 100, 100, 310][Math.floor(i / 2) % 10]
    const prompt = '核对项目里的文件并说明变更 ' + i
    if (isCodex) {
      add('session_meta', { id: 'session-' + i, cwd, source: 'cli' })
      add('event_msg', { type: 'user_message', message: prompt })
    } else say('user', 'prompt-' + i, { type: 'text', text: prompt })
    for (let j = 0; j < rounds; j++) {
      const id = 'call-' + i + '-' + j + '-' + (seed >>> 0).toString(36)
      const path = cwd + '/src/module-' + j % 35 + '.ts'
      const output = id + '\n' + 'export const value = 1234567890\n'.repeat(100 + j % 10 * 70)
      const text = id + ' 读取结果\n' + Array.from({ length: 5 + j % 5 * 6 }, sentence).join('')
      if (isCodex) {
        add('response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd: 'cat ' + path }) })
        add('response_item', { type: 'function_call_output', call_id: id, output })
        add('event_msg', { type: 'agent_message', message: text })
        add('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 200 * (j + 1) } } })
      } else {
        say('assistant', 'a-' + id, { type: 'tool_use', id, name: 'Read', input: { file_path: path } })
        say('user', 'u-' + id, { type: 'tool_result', tool_use_id: id, content: output })
        say('assistant', 'b-' + id, { type: 'text', text }, { usage: { input_tokens: 120, output_tokens: 80 },
          stop_reason: complete && j === rounds - 1 ? 'end_turn' : 'tool_use' })
      }
    }
    if (isCodex && complete) add('event_msg', { type: 'task_complete' })
    const body = rows.join('\n') + '\n'
    total += Buffer.byteLength(body)
    lines += rows.length
    assert.ok(total < 2e9)
    await writeFile(join(isCodex ? codex : claude, 'rollout-' + i + '.jsonl'), body)
  }
  console.log({ 会话: count, 行数: lines, 日志MB: MB(total) })
}

function sample() {
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return { 堆: MB(heapUsed), 缓冲区: MB(arrayBuffers), 合计: MB(heapUsed + arrayBuffers) }
}
async function stable() {
  await turn()
  global.gc()
  await turn()
  global.gc()
  return sample()
}
function track() {
  let peak = sample()
  const check = () => {
    const current = sample()
    if (current.合计 > peak.合计) peak = current
  }
  const timer = setInterval(check, 5)
  return { check, highest() { check(); return peak }, stop() { clearInterval(timer); check(); return peak } }
}

// 完成测量后逐组断开引用，共享数据归到最后释放它的一组。
async function breakdown(before, groups) {
  const result = {}
  for (const [name, drop] of Object.entries(groups)) {
    drop()
    const after = await stable()
    result[name] = Math.round((before.合计 - after.合计) * 10) / 10
    before = after
  }
  return result
}

async function renderer() {
  const { pollMonitor } = await import('../../src/renderer/workbench/monitor/poll.ts')
  const { tickReader } = await import('../../src/renderer/workbench/monitor/tail.ts')
  const { createConversationCursor, pollConversation } = await import('../../src/renderer/workbench/monitor/conversation.ts')
  const { chatSessions, recentSessions, shownSessions } = await import('../../src/renderer/workbench/monitor/stuck.ts')
  const decoder = createListingDecoder()
  const cursors = new Map(), cache = {}
  const ready = await stable()
  const request = (...args) => new Promise(resolve => {
    parentPort.once('message', resolve)
    parentPort.postMessage(args)
  })
  const listing = decoder.apply(await request('ready'))
  const peak = track()
  let bytes = 0
  const host = { async read(...args) {
    const part = await request('read', ...args)
    assert.ok(part)
    bytes += part.bytes
    peak.check()
    return part
  } }
  // 固定同轮跟读的会话，扫描后再用实际界面规则核对。
  const paths = new Set(listing.files.filter(f => Number(/rollout-(\d+)/u.exec(f.path)[1]) >= count - recent).map(f => f.path))
  let reader = tickReader(host, path => paths.has(path))
  const snapshot = await pollMonitor({ ...reader, files: async () => listing.files, health: async () => listing.health,
    readText: async () => null }, cursors, now, undefined, cache)
  assert.equal(snapshot.sessions.length, count)
  assert.equal(snapshot.failedSessionIds.length, 0)
  assert.equal(cache.last.continueReading, false)
  assert.ok(snapshot.usage.codex.tokens > 0 && snapshot.usage.claude.todayTokens > 0)
  for (const cursor of cursors.values()) assert.equal(cursor.offset, cursor.observed.size)
  const open = new Map()
  const shown = shownSessions(chatSessions(snapshot.sessions, 'all'), now, 'all')
  for (const { id } of new Set([...shown, ...recentSessions(snapshot.sessions)])) {
    const c = cursors.get(id.slice(id.indexOf(':') + 1))
    assert.ok(paths.has(c.observed.path))
    const cursor = createConversationCursor(id, c.observed)
    const view = await pollConversation(reader, cursor, c.observed, c.windowHistory, c.draft.agSteps, c.claudeWindow)
    assert.ok(!view.error && view.messages.length)
    open.set(id, cursor)
  }
  assert.equal(open.size, recent)
  const conversations = open.size
  const highest = peak.stop()
  await request('done')
  const withReader = await stable()
  reader = undefined
  const retained = await stable()
  const each = fn => { for (const cursor of cursors.values()) fn(cursor, cursor.draft) }
  const groups = await breakdown(retained, {
    已打开对话: () => open.clear(),
    窗口历史副本: () => each(c => { c.windowHistory = c.claudeWindow = undefined }),
    消息去重: () => each((c, d) => { d.codexReplies = d.replyIds = undefined }),
    来源目录与调用位置: () => each((c, d) => { d.sources = undefined }),
    用量明细: () => each((c, d) => { d.claudeUsage = undefined }),
    工具步骤与预览: () => each((c, d) => {
      for (const obj of [d, d.published.session]) for (const key of ['steps', 'files', 'reads', 'codexCalls']) obj[key] = undefined
    }),
  })
  assert.equal(cache.last.snapshot, snapshot)
  parentPort.postMessage(['result', { 初始MB: ready, 峰值MB: highest, 稳定MB: retained, 分类MB: groups,
    本轮分片和解码MB: Math.round((withReader.合计 - retained.合计) * 10) / 10, 跟读会话: conversations, 传入MB: MB(bytes) }])
}

async function main(home) {
  const { GenerationMonitor } = await import('../../src/main/generation-monitor.ts')
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  const encoder = createListingEncoder()
  const worker = new Worker(new URL(import.meta.url))
  let peak
  try {
    const next = () => new Promise((resolve, reject) => {
      worker.once('error', reject)
      worker.once('message', message => { worker.off('error', reject); resolve(message) })
    })
    assert.equal((await next())[0], 'ready')
    const ready = await stable()
    peak = track()
    const cpu = process.cpuUsage(), start = performance.now()
    const files = await monitor.windowFiles()
    const time = { 首份清单毫秒: ms(performance.now() - start), 清单处理器毫秒: cpuMs(cpu) }
    const listingPeak = peak.highest()
    assert.equal(files.length, count)
    worker.postMessage(encoder.encode(files, monitor.health))
    for (;;) {
      const [action, ...args] = await next()
      if (action === 'done') break
      assert.equal(action, 'read')
      const part = await monitor.readWindow(...args)
      peak.check()
      worker.postMessage(part)
    }
    const highest = peak.stop()
    Object.assign(time, { 首扫毫秒: ms(performance.now() - start), 两侧处理器毫秒: cpuMs(cpu) })
    const result = next()
    worker.postMessage(null)
    const withBaseline = await stable()
    monitor.releaseInitialRecords(() => false)
    const retained = await stable()
    const groups = await breakdown(retained, {
      清单核验: () => { for (const log of monitor.discovered.values()) { log.verification = log.digest = undefined } },
      目录与日志: () => monitor.close(),
    })
    const [, view] = await result
    console.log({ ...time, 两侧峰值之和MB: Math.round((highest.合计 + view.峰值MB.合计) * 10) / 10 })
    console.log('主进程', { 初始MB: ready, 清单峰值MB: listingPeak, 峰值MB: highest, 稳定MB: retained,
      分类MB: { 首扫行摘要与卡片: Math.round((withBaseline.合计 - retained.合计) * 10) / 10, ...groups } })
    console.log('界面', view)
  } finally {
    peak?.stop()
    monitor.close()
    await worker.terminate()
  }
}

assert.ok(global.gc, '请加 --expose-gc')
if (isMainThread) {
  const home = await realpath(await mkdtemp(join(process.cwd(), 'scripts/perf-probe/.memory-')))
  try { await prepare(home); await main(home) }
  finally { await rm(home, { recursive: true, force: true }) }
} else await renderer()
