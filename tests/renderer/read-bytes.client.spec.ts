// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { listedReader, MiddleScan, readWindowLines, textOf, tickReader } from '../../src/renderer/workbench/monitor/tail.ts'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import type { MonitorBridge, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { completeUtf8Length } from '../../src/shared/log-slice.ts'

const line = (value: unknown) => `${JSON.stringify(value)}\n`

/** 与主进程相同的切片规则：读到 max 字节后截到完整字符。 */
function bridgeOf(body: () => Buffer) {
  return vi.fn(async (_path: string, offset: number, max: number) => {
    const raw = body().subarray(offset, Math.min(body().length, offset + max))
    const data = raw.subarray(0, completeUtf8Length(raw))
    return { data, bytes: data.length, size: body().length, version: String(body().length) }
  })
}

it('汉字和表情恰好跨读取块边界时，逐块解码拼起来与整份解码一致，字节偏移不丢不重', async () => {
  const body = Buffer.from(['甲', '😀', '乙'].map(text => line({ text: 'x'.repeat(7) + text })).join(''))
  const whole = body.toString()
  // 窗口至少能装下一个完整字符（4 字节），逐字节变化覆盖每种跨界位置。
  for (let block = 4; block <= 16; block++) {
    const read = bridgeOf(() => body)
    const lines: [string, number][] = []
    const scan = new MiddleScan(0)
    let status
    do {
      status = await scan.read({ read: (path, offset) => read(path, offset, block) }, '/log', body.length, { size: body.length, version: String(body.length) },
        (text, offset) => { lines.push([text, offset]) }, true)
    } while (status === 'limited')
    expect(status).toBe('complete')
    let offset = 0
    expect(lines).toEqual(whole.split('\n').slice(0, -1).map(text => {
      const entry: [string, number] = [text, offset]
      offset += Buffer.byteLength(text) + 1
      return entry
    }))
  }
})

it('清单大小截断点落在 3 字节汉字和 4 字节表情中间时，只交付完整字符，余下字节留给下一段', async () => {
  const body = Buffer.from('{"a":"甲😀乙"}\n')
  for (let size = 1; size <= body.length; size++) {
    const reader = listedReader({ read: bridgeOf(() => body) }, size)
    let offset = 0
    const parts: Buffer[] = []
    while (offset < size) {
      const part = (await reader.read('/log', offset, 4))!
      if (!part.bytes) break
      expect(part.bytes).toBe(part.data.length)
      expect(textOf(part)).not.toContain('�')
      parts.push(Buffer.from(part.data))
      offset += part.bytes
    }
    const joined = Buffer.concat(parts)
    expect(joined.toString()).toBe(body.subarray(0, completeUtf8Length(body.subarray(0, size))).toString())
    expect(body.subarray(0, joined.length).equals(joined)).toBe(true)
  }
})

it('Claude 记录跨多个读取窗口时，拼出的文字和推进字节与整份解码一致', async () => {
  const record = line({ type: 'assistant', message: { content: '中文😀'.repeat(50) } })
  const body = Buffer.from(record + record)
  const read = bridgeOf(() => body)
  const first = (await read('/log', 0, 1_500_000))!
  const lines = await readWindowLines({ read }, '/log', 0, { ...first, data: first.data.subarray(0, completeUtf8Length(first.data.subarray(0, 7))), bytes: completeUtf8Length(first.data.subarray(0, 7)) }, 'claude')
  // 第二个窗口读到了两条完整记录，一起交付。
  expect(lines?.complete).toBe(body.toString())
  expect(lines?.advance).toBe(body.length)
  expect(Buffer.from(lines!.data).equals(body)).toBe(true)
})

it('同一轮里同一路径被已读区间覆盖的请求不再读底层，换一轮或文件变化后重新读取', async () => {
  let body = Buffer.from(line({ text: '你好' }).repeat(20))
  const read = bridgeOf(() => body)
  const tick = tickReader({ read })
  const whole = await tick.read('/log', 0, 1000)
  expect(await tick.read('/log', 0, 1000)).toBe(whole)
  const middle = await tick.read('/log', 10, 20)
  const tail = await tick.read('/log', 100, 1000)
  expect(read).toHaveBeenCalledOnce()
  // 切片与直接读取的结果逐项相同，包括截到完整字符。
  expect(middle).toEqual(await read('/log', 10, 20))
  expect(tail).toEqual(await read('/log', 100, 1000))
  read.mockClear()
  await tick.read('/other', 0, 10)
  expect(read).toHaveBeenCalledOnce()
  // 下一轮重新创建，文件增长或改写后拿到的是新字节。
  body = Buffer.from(line({ text: '改写' }).repeat(30))
  const next = await tickReader({ read }).read('/log', 0, 1000)
  expect(Buffer.from(next!.data).toString()).toBe(body.subarray(0, 1000).toString().replace(/�$/u, ''))
  expect(next!.size).toBe(body.length)
})

it('读取期间文件增长的分片不复用', async () => {
  const read = vi.fn(async () => ({ data: Buffer.from('{}\n'), bytes: 3, size: 6, version: '1', grew: true as const, sizeBeforeGrowth: 3 }))
  const tick = tickReader({ read })
  await tick.read('/log', 0, 3)
  await tick.read('/log', 0, 3)
  expect(read).toHaveBeenCalledTimes(2)
})

it('一轮刷新里概要和对话详情读同一份日志时，同一段字节只向主进程要一次', async () => {
  vi.useFakeTimers()
  const path = '/claude.jsonl'
  const id = 'claude:' + path
  const body = Buffer.from(line({ type: 'user', timestamp: Date.now(), message: { content: '开始' } }) +
    line({ type: 'assistant', timestamp: Date.now(), message: { content: [{ type: 'text', text: '中文回复😀' }] } }))
  const read = bridgeOf(() => body)
  let wake = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    usage: async () => null, processes: async () => null,
    health: async () => ({ codex: 'ok', antigravity: 'ok', claude: 'ok' }),
    files: async () => [{ path, product: 'claude', identity: 'a', stamp: String(body.length), size: body.length }],
    read, readText: async () => null, subscribe: (listener: () => void) => { wake = listener; return () => {} },
  } satisfies Partial<MonitorBridge> })
  let latest: MonitorSnapshot | undefined
  const stop = startMonitor(snapshot => { latest = snapshot })
  try {
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: [id] }))
    await vi.advanceTimersByTimeAsync(0)
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(latest?.conversations?.[id]?.messages.map(message => message.text)).toContain('中文回复😀')
    const requests = read.mock.calls.map(([file, offset]) => `${file}@${offset}`)
    expect(requests.length).toBeGreaterThan(0)
    expect(new Set(requests).size).toBe(requests.length)
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('同一区间切出的不同视图只解码一次，不合法参数照常交给主进程', async () => {
  const decode = vi.spyOn(TextDecoder.prototype, 'decode')
  const data = Buffer.from(line({ text: '中文' }).repeat(3))
  const first = textOf({ data: data.subarray(5) })
  expect(textOf({ data: data.subarray(5) })).toBe(first)
  expect(decode).toHaveBeenCalledOnce()
  decode.mockRestore()
  const read = vi.fn(async () => null)
  const tick = tickReader({ read: bridgeOf(() => data) })
  await tick.read('/log', 0, 1000)
  const fallback = tickReader({ read })
  await fallback.read('/log', 0, 0)
  expect(read).toHaveBeenCalledOnce()
  expect(await tick.read('/log', 0, 1000)).toBe(await tick.read('/log', 0, 2000))
})

it('换到下一份日志就释放上一份分片，只为本轮打开的对话保留复用', async () => {
  const read = bridgeOf(() => Buffer.alloc(64_000))
  const tick = tickReader({ read }, path => path === '/打开')
  const first = (path: string) => tick.read(path, 0, 64_000)
  const opened = await first('/打开')
  for (let i = 0; i < 29; i++) await first('/日志' + i)
  const last = await first('/日志29')
  expect(await first('/日志29')).toBe(last)
  expect(await first('/打开')).toBe(opened)
  read.mockClear()
  for (let i = 0; i < 29; i++) await first('/日志' + i)
  expect(read).toHaveBeenCalledTimes(29)
})

it('长行跳过已知的最短字节数，混合字符和无效字节仍按原始偏移定位', async () => {
  const prefix = 'x'.repeat(100_000)
  const bytes = new Uint8Array(Buffer.concat([Buffer.from(prefix + '\n' + prefix + '中文😀'), Buffer.from([255, 10, 10])]))
  const offsets: number[] = []
  const index = vi.spyOn(bytes, 'indexOf')
  const slice = { data: bytes, bytes: bytes.length, version: '1', size: bytes.length }
  await new MiddleScan(0).read({ read: async () => slice }, '/log', bytes.length, slice,
    (_, at) => { offsets.push(at) })
  expect(offsets).toEqual([0, prefix.length + 1, bytes.length - 1])
  for (const [, from] of index.mock.calls) expect(from).toBeGreaterThanOrEqual(prefix.length)
})
