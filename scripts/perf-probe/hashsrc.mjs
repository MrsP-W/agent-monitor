import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { connect, seconds } from './cdp.mjs'

// 此函数在被测主进程里执行。按摘要实例归类，小块追加和字符串都按实际输入字节计数。
export function installHashProbe() {
  if (globalThis.__monitorHashProbe) throw new Error('校验字节采样已在运行')
  const crypto = process.getBuiltinModule('crypto')
  const { syncBuiltinESMExports } = process.getBuiltinModule('module')
  const oneShot = crypto.hash
  const create = crypto.createHash
  const prototype = Object.getPrototypeOf(create('sha256'))
  const { update, copy } = prototype
  const sources = new WeakMap()
  const bytes = { contentGeneration: 0, readListedWindow: 0, other: 0 }
  function source() {
    const stack = new Error().stack
    if (stack.includes('contentGeneration')) return 'contentGeneration'
    if (stack.includes('readListedWindow')) return 'readListedWindow'
    return 'other'
  }
  crypto.createHash = function (algorithm, ...args) {
    const hash = create.call(this, algorithm, ...args)
    if (algorithm.toLowerCase() === 'sha256') sources.set(hash, source())
    return hash
  }
  crypto.hash = function (algorithm, data, ...args) {
    const result = oneShot.call(this, algorithm, data, ...args)
    if (algorithm.toLowerCase() === 'sha256') bytes[source()] += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
    return result
  }
  prototype.copy = function (...args) {
    const hash = copy.apply(this, args)
    const origin = sources.get(this)
    if (origin) sources.set(hash, origin)
    // 探针启动之前已经保存的日志前缀也是 SHA-256。
    else if (source() === 'contentGeneration') sources.set(hash, 'contentGeneration')
    return hash
  }
  prototype.update = function (data, encoding) {
    const result = update.call(this, data, encoding)
    const origin = sources.get(this)
    if (origin) bytes[origin] += typeof data === 'string' ? Buffer.byteLength(data, encoding) : data.byteLength
    return result
  }
  syncBuiltinESMExports()
  globalThis.__monitorHashProbe = {
    bytes,
    stop() {
      crypto.hash = oneShot
      crypto.createHash = create
      prototype.copy = copy
      prototype.update = update
      syncBuiltinESMExports()
      delete globalThis.__monitorHashProbe
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const duration = seconds(process.argv[2])
  const main = await connect(process.env.MAIN_PORT ?? 9339, 'node')
  try {
    await main.evaluate(`(${installHashProbe})()`)
    try {
      await delay(duration * 1000)
      console.log(JSON.stringify(await main.evaluate('globalThis.__monitorHashProbe.bytes'), null, 2))
    } finally { await main.evaluate('globalThis.__monitorHashProbe.stop()') }
  } finally { main.close() }
}
