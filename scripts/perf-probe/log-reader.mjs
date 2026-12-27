// node --expose-gc scripts/perf-probe/log-reader.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import ts from 'typescript'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'

registerHooks({ load(url, context, next) {
  if (!url.endsWith('.ts')) return next(url, context)
  return { format: 'module', shortCircuit: true, source: ts.transpile(readFileSync(new URL(url), 'utf8'), { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }) }
} })
const { GenerationMonitor } = await import('../../src/main/generation-monitor.ts')
const { createListingEncoder, createListingDecoder } = await import('../../src/main/listing-delta.ts')
const { pollMonitor } = await import('../../src/renderer/workbench/monitor/poll.ts')
const { tickReader } = await import('../../src/renderer/workbench/monitor/tail.ts')
const { createDraft, ingestRecord } = await import('../../src/renderer/workbench/monitor/parse.ts')

function heap() {
  global.gc()
  return process.memoryUsage().heapUsed
}

function reads(count) {
  const draft = createDraft({ path: '/demo', product: 'claude' })
  for (let i = 0; i < count; i++) {
    const id = String(i)
    const add = (type, block) => ingestRecord(draft, JSON.stringify({ type, timestamp: 100, message: { content: [block] } }), 100, i, true)
    add('assistant', { type: 'tool_use', name: 'Read', id, input: { file_path: '/demo/' + i } })
    add('user', { type: 'tool_result', tool_use_id: id, content: id.padEnd(65536, 'x') })
  }
  assert.equal(draft.reads.length, count)
  return draft
}

// 等编译和预热的临时对象释放，避免把它们的回收算成预览省下的内存。
await turn()
void reads(256)
heap()
await turn()
const before = heap()
const retained = reads(1024)
console.log('预览堆增量（字节）', heap() - before)
for (const [i, row] of retained.reads.entries()) {
  const line = row.content.replace(/\s+/gu, ' ').trim()
  assert.equal(line.length > 96 ? line.slice(0, 96) + '…' : line, String(i).padEnd(96, 'x') + '…')
}

const home = await realpath(await mkdtemp(join(import.meta.dirname, '.reader-')))
const path = join(home, '.claude/projects/test/demo.jsonl')
const monitor = new GenerationMonitor(undefined, {}, home, undefined, [], undefined, {
  needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
})
const now = Date.now()
const row = (type, content, size) => JSON.stringify({ type, timestamp: now, message: { role: type, content } }).padEnd(size - 1) + '\n'
const reply = row('assistant', [{ type: 'text', text: 'x'.repeat(800) }], 974)
const size = 31_944_949
const log = row('user', 'demo', size - reply.length * 32769) + reply.repeat(32769)
assert.equal(log.length, size)
try {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, log)
  const handle = await open(path)
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const original = prototype.read
  let bytes = 0, longest = 0, running = true
  prototype.read = async function (...args) {
    const result = await original.apply(this, args)
    bytes += result.bytesRead
    return result
  }
  // 用事件循环相邻两次让出之间的间隔衡量连续占用，另记包含异步等待读盘的整轮耗时。
  async function measure() {
    let last = performance.now()
    while (running) {
      await turn()
      const next = performance.now()
      longest = Math.max(longest, next - last)
      last = next
    }
  }
  const measuring = measure()
  try {
    const start = performance.now()
    const first = await monitor.windowFiles()
    const listing = performance.now() - start
    const listedBytes = bytes
    const cards = monitor.discovered.get(path).initialRecords.cards
    while (!cards.keys && performance.now() - start < 30_000) await delay(10)
    assert.ok(cards.keys)
    await turn()
    console.log({ 首扫字节: listedBytes, 旧卡另读字节: bytes - listedBytes, 合计: bytes, 首扫毫秒: listing, 含旧卡总毫秒: performance.now() - start, 含旧卡最长连续毫秒: longest })
    monitor.releaseInitialRecords(() => false)
    const encoder = createListingEncoder(), decoder = createListingDecoder()
    const cursors = new Map(), cache = {}
    async function poll(files) {
      const reply = decoder.apply(structuredClone(encoder.encode(files, monitor.health, decoder.revision)))
      const reader = tickReader({ read: async (...args) => structuredClone(await monitor.readWindow(...args)) })
      return pollMonitor({ ...reader, files: async () => reply.files, health: async () => reply.health, readText: async () => null }, cursors, now, undefined, cache)
    }
    await poll(first)
    await turn()
    longest = 0
    let rounds = 0, max = 0
    while (cache.last.continueReading && rounds < 100) {
      const start = performance.now()
      await poll(await monitor.windowFiles())
      max = Math.max(max, performance.now() - start)
      rounds++
    }
    await turn()
    assert.equal(cursors.get(path).middle, undefined)
    assert.equal(cursors.get(path).offset, size)
    console.log({ 续读轮数: rounds, 最长整轮毫秒: max, 续读最长连续毫秒: longest })
  } finally {
    running = false
    await measuring
    prototype.read = original
  }
} finally {
  monitor.close()
  await rm(home, { recursive: true, force: true })
}
