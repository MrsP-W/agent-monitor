import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { connect, seconds } from './cdp.mjs'
import { installHashProbe } from './hashsrc.mjs'

// 主进程的普通文件句柄和授权 Codex 描述符都经过 Node 的底层 read。
function installCounters() {
  if (globalThis.__monitorPerfProbe) throw new Error('主进程采样已在运行')
  const { ipcMain, webContents } = process.getBuiltinModule('module').createRequire(process.execPath)('electron')
  const binding = process.binding('fs')
  const stats = { read: 0, readBytes: 0, send: {}, invoke: {} }
  const restore = []
  function wrap(object, key, create) {
    const original = object[key]
    const replacement = create(original)
    object[key] = replacement
    restore.push(() => { if (object[key] === replacement) object[key] = original })
  }
  const size = value => Buffer.byteLength(JSON.stringify(value) ?? '')
  function payloadBytes(value) {
    try { return size(value) } catch { return 0 }
  }
  const stop = () => {
    for (const undo of restore.reverse()) undo()
    delete globalThis.__monitorPerfProbe
  }
  try {
    wrap(binding, 'read', original => function (...args) {
      stats.read++
      const request = args[5]
      if (typeof request?.oncomplete === 'function') {
        const complete = request.oncomplete
        request.oncomplete = function (error, bytes, ...rest) {
          if (!error) stats.readBytes += bytes
          return complete.call(this, error, bytes, ...rest)
        }
      }
      const result = original.apply(this, args)
      if (typeof result === 'number') stats.readBytes += result
      if (result?.then) return result.then(bytes => { stats.readBytes += bytes; return bytes })
      return result
    })
    for (const contents of webContents.getAllWebContents()) {
      wrap(contents, 'send', original => function (channel, ...args) {
        const entry = stats.send[channel] ??= { n: 0, bytes: 0 }
        entry.n++
        entry.bytes += payloadBytes(args)
        return original.call(this, channel, ...args)
      })
    }
    for (const [channel, original] of ipcMain._invokeHandlers) {
      const handler = async function (event, ...args) {
        const entry = stats.invoke[channel] ??= { n: 0, requestBytes: 0, responseBytes: 0, ms: 0 }
        entry.n++
        entry.requestBytes += payloadBytes(args)
        const start = performance.now()
        try {
          const result = await original.call(this, event, ...args)
          entry.responseBytes += payloadBytes(result)
          return result
        } finally { entry.ms += performance.now() - start }
      }
      ipcMain._invokeHandlers.set(channel, handler)
      restore.push(() => { if (ipcMain._invokeHandlers.get(channel) === handler) ipcMain._invokeHandlers.set(channel, original) })
    }
    globalThis.__monitorPerfProbe = { stats, stop }
  } catch (error) {
    stop()
    throw error
  }
}

function startGrowth(roots) {
  const ready = Promise.withResolvers()
  const report = Promise.withResolvers()
  const script = fileURLToPath(new URL('./grow.sh', import.meta.url))
  const child = execFile(script, ['--sync', ...roots], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
    if (error) { ready.reject(error); report.reject(error) }
    else {
      try { report.resolve(JSON.parse(stdout)) }
      catch (error) { report.reject(error) }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', value => { if (value.includes('就绪')) ready.resolve() })
  // 目录读取失败可能先于首轮快照就绪。
  report.promise.catch(() => {})
  return { ready: ready.promise, report: report.promise,
    start: () => child.stdin.write('开始\n'),
    finish() { if (!child.stdin.writableEnded) child.stdin.end('结束\n') },
  }
}

const duration = seconds(process.argv[2])
const output = process.argv[3] ?? await mkdtemp(`perf-results-${new Date().toISOString().replaceAll(':', '-')}-`)
await mkdir(output, { recursive: true })
const files = new Map()
let main, renderer, growth
let countersInstalled = false, hashesInstalled = false, written = false
try {
  for (const name of ['result.json', 'main.cpuprofile', 'renderer.cpuprofile']) {
    try { files.set(name, await open(join(output, name), 'wx')) }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error(`结果文件已存在，请使用新目录：${join(output, name)}`)
      throw error
    }
  }
  main = await connect(process.env.MAIN_PORT ?? 9339, 'node')
  renderer = await connect(process.env.RENDERER_PORT ?? 9338, 'page')
  const processes = [main, renderer]
  await Promise.all(processes.map(async client => {
    await client.send('Profiler.enable')
    await client.send('Profiler.setSamplingInterval', { interval: 500 })
  }))
  await renderer.send('Performance.enable')
  growth = startGrowth(process.argv.slice(4))
  await growth.ready
  await main.evaluate(`(${installCounters})()`)
  countersInstalled = true
  await main.evaluate(`(${installHashProbe})()`)
  hashesInstalled = true

  // 两个边界都在同一轮事件循环发信号，各进程记录收到信号的实际时刻。
  const start = Date.now()
  growth.start()
  const [counterStart, before] = await Promise.all([
    main.evaluate(`(() => {
      const stats = globalThis.__monitorPerfProbe.stats
      Object.assign(stats, { read: 0, readBytes: 0, send: {}, invoke: {} })
      const hashes = globalThis.__monitorHashProbe.bytes
      for (const key of Object.keys(hashes)) hashes[key] = 0
      return Date.now()
    })()`),
    renderer.send('Performance.getMetrics'),
    ...processes.map(client => client.send('Profiler.start')),
  ])
  await delay(duration * 1000)
  const end = Date.now()
  growth.finish()
  const [probe, mainCPU, rendererCPU, after] = await Promise.all([
    main.evaluate('({ end: Date.now(), ...globalThis.__monitorPerfProbe.stats, hashBytes: globalThis.__monitorHashProbe.bytes, heap: process.memoryUsage() })'),
    main.send('Profiler.stop'), renderer.send('Profiler.stop'), renderer.send('Performance.getMetrics'),
  ])
  const rendererMetricsDelta = Object.fromEntries(after.metrics.map(({ name, value }) =>
    [name, value - (before.metrics.find(metric => metric.name === name)?.value ?? 0)]))
  const result = { duration, sampling: { start, end, counterStart, counterEnd: probe.end }, probe, rendererMetricsDelta, growth: await growth.report }
  for (const [name, data] of [['result.json', result], ['main.cpuprofile', mainCPU.profile], ['renderer.cpuprofile', rendererCPU.profile]]) {
    await files.get(name).writeFile(JSON.stringify(data, null, name === 'result.json' ? 2 : undefined))
  }
  written = true
  console.log(`采样完成，结果已写入 ${output}`)
} finally {
  growth?.finish()
  try {
    if (hashesInstalled) await main.evaluate('globalThis.__monitorHashProbe.stop()')
  } finally {
    try { if (countersInstalled) await main.evaluate('globalThis.__monitorPerfProbe.stop()') }
    finally {
      renderer?.close()
      main?.close()
      for (const [name, file] of files) {
        await file.close()
        if (!written) await rm(join(output, name))
      }
    }
  }
}
