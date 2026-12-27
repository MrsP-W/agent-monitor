// node --expose-gc scripts/perf-probe/first-listing.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import timers, { setImmediate as turn } from 'node:timers/promises'
import ts from 'typescript'

const base = '266c5b7b'
registerHooks({ load(url, context, next) {
  const file = new URL(url)
  if (!file.pathname.endsWith('.ts')) return next(url, context)
  const source = file.search === '?' + base
    ? execFileSync('git', ['show', base + ':src/main/generation-monitor.ts'], { encoding: 'utf8' })
    : readFileSync(file, 'utf8')
  return { format: 'module', shortCircuit: true, source: ts.transpile(source, { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }) }
} })
const original = await import('../../src/main/generation-monitor.ts?' + base)
const current = await import('../../src/main/generation-monitor.ts')
const count = 1900, total = 2_000_000_000
const home = await realpath(await mkdtemp(join(import.meta.dirname, '.listing-')))
const dir = join(home, '.claude/projects/test')
const path = i => join(dir, i + '.jsonl')

async function prepare() {
  await mkdir(dir, { recursive: true })
  const cold = new Date(Date.now() - 48 * 3600_000)
  const row = JSON.stringify({ type: 'assistant', timestamp: Date.now(), message: { role: 'assistant',
    content: [{ type: 'text', text: 'x'.repeat(800) }] } }).padEnd(1023) + '\n'
  const size = Math.floor(total / count)
  const log = Buffer.from(row.repeat(Math.floor(size / row.length)) + '{}'.padEnd(size % row.length - 1) + '\n\n')
  for (let start = 0; start < count; start += 20) {
    await Promise.all(Array.from({ length: 20 }, async (_, n) => {
      const i = start + n
      await writeFile(path(i), log.subarray(0, size + Number(i < total % count)))
      if (i < count * 0.9) await utimes(path(i), cold, cold)
    }))
  }
}

async function measure({ GenerationMonitor }, background) {
  const monitor = new GenerationMonitor(undefined, {}, home, () => ({ close() {}, on() {} }), [], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  const handle = await open(path(0))
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const read = prototype.read, schedule = globalThis.setTimeout, delay = timers.setTimeout
  let bytes = 0, longest = 0
  prototype.read = async function (...args) {
    const result = await read.apply(this, args)
    bytes += result.bytesRead
    return result
  }
  // 正常限速跑完要四分钟。只压缩后台等待，保留真实读盘、解析和逐批让出。
  if (background) {
    timers.setTimeout = () => turn()
    syncBuiltinESMExports()
    globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 250 ? 0 : ms, ...args)
  }
  global.gc()
  const cpu = process.cpuUsage()
  const start = performance.now()
  let last = start
  const sample = () => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }
  const interval = setInterval(sample, 1)
  try {
    const files = await monitor.windowFiles()
    const elapsed = performance.now() - start, used = process.cpuUsage(cpu)
    sample()
    assert.equal(files.length, count)
    assert.equal(files.reduce((n, f) => n + f.size, 0), total)
    const result = { 首份清单毫秒: elapsed, 处理器毫秒: (used.user + used.system) / 1000, 首扫字节: bytes, 首扫最长间隔毫秒: longest }
    if (background) {
      const cards = Array.from(monitor.discovered.values(), file => file.initialRecords.cards)
      const listed = bytes
      longest = 0
      while (!cards.every(card => card.keys)) {
        assert.ok(performance.now() - start < 40_000, '后台未按时完成')
        await delay(10)
      }
      sample()
      assert.ok(bytes - listed <= total * 2)
      Object.assign(result, { 后台字节: bytes - listed, 后台最长间隔毫秒: longest })
    }
    return result
  } finally {
    clearInterval(interval)
    monitor.close()
    prototype.read = read
    globalThis.setTimeout = schedule
    timers.setTimeout = delay
    syncBuiltinESMExports()
  }
}

try {
  await prepare()
  console.log('7.2.0', await measure(original, false))
  console.log('工作树', await measure(current, true))
} finally {
  await rm(home, { recursive: true, force: true })
}
