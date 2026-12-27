import { appendFile, mkdir, mkdtemp, open, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { pinCodexHome } from '../../src/main/codex-home-grant.ts'
import { GenerationMonitor } from '../../src/main/generation-monitor.ts'

const utf8 = (slice: { data: Uint8Array } | null | undefined) => slice ? Buffer.from(slice.data).toString() : undefined

const initialSize = 5 * 1024 * 1024
const edge = 64 * 1024
const middle = Math.floor(initialSize / 2)
let home: string
let path: string
let monitor: GenerationMonitor
const changed = vi.fn()

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-growth-')))
  const dir = join(home, '.claude/projects/demo')
  await mkdir(dir, { recursive: true })
  path = join(dir, 'session.jsonl')
  await writeFile(path, Buffer.alloc(initialSize, 'a'))
  // 监听器不投递文件事件，补验只能由主进程的定时器触发。
  monitor = new GenerationMonitor(changed, {}, home, () => ({ close() {}, on() {} }))
})

afterEach(async () => {
  monitor.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
  changed.mockReset()
  await rm(home, { recursive: true, force: true })
})

function useTrayBaseline() {
  monitor.close()
  monitor = new GenerationMonitor(undefined, {}, home, undefined, [], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
}

async function edit(offset: number, value = 'b') {
  const file = await open(path, 'r+')
  try { await file.write(Buffer.from(value), 0, Buffer.byteLength(value), offset) }
  finally { await file.close() }
}

async function countReads(afterRead?: () => Promise<void>) {
  const file = await open(path)
  const prototype = Object.getPrototypeOf(file)
  await file.close()
  let total = 0
  const original = prototype.read
  vi.spyOn(prototype, 'read').mockImplementation(async function (this: unknown, ...args) {
    const result = await original.apply(this, args)
    total += result.bytesRead
    await afterRead?.()
    return result
  })
  return () => total
}

async function finishAudit(remaining = 10_000) {
  await vi.advanceTimersByTimeAsync(remaining - 1)
  const notified = Promise.withResolvers<void>()
  changed.mockImplementationOnce(() => notified.resolve())
  await vi.advanceTimersByTimeAsync(1)
  await notified.promise
}

it('大日志连续追加只读取新增字节和首尾两段，到期只补验一次全文', async () => {
  const bytes = await countReads()
  const [first] = await monitor.windowFiles()
  expect(bytes()).toBe(initialSize)
  const chunk = Buffer.alloc(4096, 'x')
  const count = 16
  for (let i = 0; i < count; i++) {
    await appendFile(path, chunk)
    expect((await monitor.files())[0]).toMatchObject({ identity: first!.identity, size: initialSize + (i + 1) * chunk.length })
  }
  const added = chunk.length * count
  const burst = bytes()
  expect(burst).toBeLessThanOrEqual(initialSize + added + count * 2 * edge)
  await vi.advanceTimersByTimeAsync(10_000)
  await monitor.files()
  expect(bytes() - burst).toBe(initialSize + added)
  expect(monitor.discovered.get(path)?.digest).toEqual(createHash('sha256').update(Buffer.alloc(initialSize, 'a')).update(Buffer.alloc(added, 'x')).digest())
  console.info(`连续追加 ${added} 字节，含首次核验读取 ${burst} 字节，倍率 ${burst / added}；期末补验另读 ${bytes() - burst} 字节`)
  const settled = bytes()
  await vi.advanceTimersByTimeAsync(20_000)
  await monitor.files()
  expect(bytes()).toBe(settled)
})

it.each(['扫描', '窗口'])('%s首先看到中段改写后增长，停止写入也在十秒到期时重置旧游标', async entry => {
  const [first] = await monitor.windowFiles()
  await edit(middle)
  await appendFile(path, 'x')
  if (entry === '扫描') {
    expect((await monitor.windowFiles())[0]?.cursorRevision).toBeUndefined()
  } else {
    const bytes = await countReads()
    expect(utf8(await monitor.readWindow(path, 0, 1))).toBe('a')
    expect(utf8(await monitor.readWindow(path, 1, 1))).toBe('a')
    expect(bytes()).toBe(2 * edge + 2)
  }
  await finishAudit()
  expect(monitor.discovered.get(path)?.cursorRevision).toBe(1)
  expect(await monitor.readWindow(path, middle, 1)).toBeNull()
  expect((await monitor.windowFiles())[0]).toMatchObject({ identity: first!.identity, cursorRevision: 1 })
  expect(utf8(await monitor.readWindow(path, middle, 1))).toBe('b')
})

it.each(['开头', '旧末尾'])('大日志%s附近改写并追加，下次扫描立即重置游标', async position => {
  const [first] = await monitor.windowFiles()
  await appendFile(path, Buffer.alloc(edge + 7, 'x'))
  await monitor.windowFiles()
  await edit(position === '开头' ? 42 : initialSize + 7)
  await appendFile(path, 'y')
  expect((await monitor.files())[0]).toMatchObject({ identity: first!.identity, cursorRevision: 1 })
  expect(await monitor.readWindow(path, 0, 1)).toBeNull()
})

it('窗口在期限届满时先复核中段，与随后的发现扫描共用一次全文读取', async () => {
  await monitor.windowFiles()
  await edit(middle)
  await appendFile(path, 'x')
  const bytes = await countReads()
  vi.setSystemTime(Date.now() + 10_000)
  expect(await monitor.readWindow(path, middle, 1)).toBeNull()
  expect((await monitor.files())[0]?.cursorRevision).toBe(1)
  expect(bytes()).toBeLessThanOrEqual(initialSize + 1 + 2 * edge)
})

it('窗口发现旧接缝改写后立即拒绝分片并推送刷新', async () => {
  await monitor.windowFiles()
  await appendFile(path, Buffer.alloc(edge + 10, 'x'))
  await monitor.files()
  changed.mockClear()
  await edit(initialSize - 1)
  await appendFile(path, 'y')
  expect(await monitor.readWindow(path, 0, 10)).toBeNull()
  expect(changed).toHaveBeenCalledOnce()
  expect(monitor.discovered.get(path)?.cursorRevision).toBe(1)
})

it('恰好四 MiB时立即识别中段改写，跨过阈值后只检查首尾和新增字节', async () => {
  const limit = 4 * 1024 * 1024
  await writeFile(path, Buffer.alloc(limit - 1, 'a'))
  await monitor.files()
  await edit(middle)
  await appendFile(path, 'x')
  expect((await monitor.files())[0]?.cursorRevision).toBe(1)
  const bytes = await countReads()
  await appendFile(path, 'y')
  expect((await monitor.files())[0]?.cursorRevision).toBe(1)
  expect(bytes()).toBe(2 * edge + 1)
})

it('旧截止时间仍在排队时，再次增长的补验按最近一次全文核验计时', async () => {
  await monitor.files()
  await appendFile(path, 'x')
  await monitor.files()
  await vi.advanceTimersByTimeAsync(3000)
  await edit(0)
  await monitor.files()
  await edit(middle)
  await appendFile(path, 'y')
  await monitor.windowFiles()
  await vi.advanceTimersByTimeAsync(7000)
  expect(monitor.discovered.get(path)?.cursorRevision).toBeUndefined()
  await finishAudit(3000)
  expect(monitor.discovered.get(path)?.cursorRevision).toBe(1)
})

it('托盘首轮基线暂缓时全文核对中段新卡，跨追加的半行保留原偏移', async () => {
  useTrayBaseline()
  const bytes = await countReads()
  await edit(middle, '\n旧卡\n')
  await appendFile(path, '\n半行')
  await monitor.windowFiles()
  const start = initialSize + 1
  const id = 'claude:' + path
  expect(bytes()).toBe(initialSize + Buffer.byteLength('\n半行'))
  await edit(middle + 1, '新卡')
  await appendFile(path, '\n新行')
  await monitor.windowFiles()
  expect(await monitor.initialRecordChanged(id, middle + 1, '')).toBe(true)
  expect(await monitor.initialRecordChanged(id, start, '')).toBe(false)
  const next = start + Buffer.byteLength('半行\n')
  expect(await monitor.initialRecordChanged(id, next, '')).toBe(true)
  await appendFile(path, '后半\n')
  await monitor.windowFiles()
  expect(await monitor.initialRecordChanged(id, next, '')).toBe(true)
  const initialPrefix = initialSize + Buffer.byteLength('\n半行')
  expect(bytes()).toBe(2 * initialPrefix + 2 * (initialSize + Buffer.byteLength('\n半行\n新行')) + Buffer.byteLength('后半\n'))
})

it('核验期间继续追加时只再核对首尾，仍按清单边界发布摘要', async () => {
  await monitor.files()
  await appendFile(path, 'x')
  let appended = false
  const bytes = await countReads(async () => {
    if (appended) return
    appended = true
    await appendFile(path, 'y')
  })
  expect((await monitor.files())[0]?.size).toBe(initialSize + 1)
  expect(monitor.discovered.get(path)?.digest).toEqual(createHash('sha256').update(Buffer.alloc(initialSize, 'a')).update('x').digest())
  expect(bytes()).toBe(4 * edge + 1)
})

it.each(['定时补验', '提醒前核验'])('%s用同一遍全文识别已交付又改回的分片，重置游标并通知窗口', async mode => {
  const [first] = await monitor.windowFiles()
  const offset = 256 * 1024 - 7
  await edit(offset, '临时')
  await appendFile(path, '追加')
  expect(utf8(await monitor.readWindow(path, offset - 1, 32))).toContain('临时')
  expect(utf8(await monitor.readWindow(path, offset, 6))).toBe('临时')
  await edit(offset, 'aaaaaa')
  expect(utf8(await monitor.readWindow(path, offset, 6))).toBe('aaaaaa')
  await monitor.windowFiles()
  await vi.advanceTimersByTimeAsync(250)
  changed.mockClear()
  const bytes = await countReads()
  if (mode === '定时补验') {
    await vi.advanceTimersByTimeAsync(9750)
    await monitor.files()
  } else {
    expect(await monitor.verifyWindowIssue('claude:' + path, () => true, true)).toBe(false)
  }
  expect(changed).toHaveBeenCalled()
  expect(bytes()).toBe(initialSize + Buffer.byteLength('追加'))
  expect(await monitor.readWindow(path, offset, 6)).toBeNull()
  expect((await monitor.windowFiles())[0]).toMatchObject({ identity: first!.identity, cursorRevision: 1 })
  expect(utf8(await monitor.readWindow(path, offset, 6))).toBe('aaaaaa')
})

it('补验等待在途扫描时，其他会话的改写和移除也推送刷新', async () => {
  const other = join(path, '..', 'other.jsonl')
  const removed = join(path, '..', 'removed.jsonl')
  await writeFile(other, 'a')
  await writeFile(removed, 'x')
  await monitor.files()
  await appendFile(path, 'x')
  await monitor.files()
  await vi.advanceTimersByTimeAsync(9999)
  changed.mockClear()
  await writeFile(other, 'b')
  await rm(removed)
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  await countReads(async () => { started.resolve(); await resume.promise })
  const scan = monitor.files(new Date(), ['claude:' + other, 'claude:' + removed])
  await started.promise
  await vi.advanceTimersByTimeAsync(1)
  resume.resolve()
  await scan
  await monitor.files()
  expect(monitor.discovered.get(other)?.rewrites?.count).toBe(1)
  expect(monitor.discovered.has(removed)).toBe(false)
  expect(changed).toHaveBeenCalled()
})

it('提醒前只全文核验本次发送的会话，通过后重复复核不再读盘且清除补验排期', async () => {
  const other = join(path, '..', '另一会话.jsonl')
  await writeFile(other, Buffer.alloc(initialSize, 'a'))
  await monitor.windowFiles()
  await appendFile(path, 'x')
  await appendFile(other, 'y')
  await monitor.windowFiles()
  await vi.advanceTimersByTimeAsync(250)
  const bytes = await countReads()
  const ids = [path, other].map(name => 'claude:' + name)
  expect(await monitor.deferChangedIssues(new Set(), new Set(ids), () => true)).toBe(false)
  expect(bytes()).toBe(0)
  expect(await monitor.verifyWindowIssue(ids[0]!, () => true, true)).toBe(true)
  expect(await monitor.verifyWindowIssue(ids[0]!, () => true, true)).toBe(true)
  expect(bytes()).toBe(initialSize + 1)
  expect(vi.getTimerCount()).toBe(1)
  expect(await monitor.verifyWindowIssue(ids[1]!, () => true, true)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('定时补验扫描抛错后按轮询间隔重试，改写仍会推送到窗口', async () => {
  monitor.close()
  const env: NodeJS.ProcessEnv = {}
  const attempted = Promise.withResolvers<void>()
  let fail = false
  Object.defineProperty(env, 'CODEX_HOME', { get() {
    if (fail) {
      fail = false
      attempted.resolve()
      throw new Error('模拟目录扫描失败')
    }
  } })
  monitor = new GenerationMonitor(changed, env, home, () => ({ close() {}, on() {} }))
  await monitor.windowFiles()
  await edit(middle)
  await appendFile(path, 'x')
  await monitor.windowFiles()
  fail = true
  await vi.advanceTimersByTimeAsync(10_000)
  await attempted.promise
  await vi.advanceTimersByTimeAsync(1499)
  expect(monitor.discovered.get(path)?.cursorRevision).toBeUndefined()
  const notified = Promise.withResolvers<void>()
  changed.mockImplementationOnce(() => notified.resolve())
  await vi.advanceTimersByTimeAsync(1)
  await notified.promise
  expect(monitor.discovered.get(path)?.cursorRevision).toBe(1)
})

it('补验开始前后台已换代，仍按窗口持有的其他会话旧清单推送刷新', async () => {
  const other = join(path, '..', 'other.jsonl')
  await writeFile(other, 'a')
  await monitor.windowFiles()
  await appendFile(path, 'x')
  await monitor.windowFiles()
  await writeFile(other, 'b')
  await monitor.files(new Date(), ['claude:' + other])
  expect(await monitor.readWindow(other, 0, 1)).toBeNull()
  await finishAudit()
  await monitor.windowFiles()
  expect(utf8(await monitor.readWindow(other, 0, 1))).toBe('b')
})

it('撤销额外目录授权时同时取消最后一份日志的补验定时器', async () => {
  monitor.close()
  const root = join(home, '额外目录')
  const dir = join(root, 'sessions/2026/12/06')
  await mkdir(dir, { recursive: true })
  const extra = join(dir, 'rollout-review.jsonl')
  await rename(path, extra)
  monitor = new GenerationMonitor(changed, {}, home, () => ({ close() {}, on() {} }), [pinCodexHome(root)])
  await monitor.windowFiles()
  await appendFile(extra, 'x')
  await monitor.windowFiles(new Date(), ['codex:' + extra])
  await vi.advanceTimersByTimeAsync(250)
  expect(vi.getTimerCount()).toBe(1)
  monitor.setExtraHomes([])
  expect(vi.getTimerCount()).toBe(0)
  expect(await monitor.readWindow(extra, 0, 1)).toBeNull()
})

it('其他入口的扫描顺带完成另一份大日志的到期补验并查出改写时，也推送窗口刷新', async () => {
  const other = join(path, '..', 'other.jsonl')
  await writeFile(other, Buffer.alloc(initialSize, 'a'))
  await monitor.files()
  // 另一份在首尾之外改写并追加后停写，增长时只核对首尾，留待补验。
  const file = await open(other, 'r+')
  try { await file.write(Buffer.from('b'), 0, 1, middle) } finally { await file.close() }
  await appendFile(other, 'x')
  await appendFile(path, 'x')
  await monitor.files(new Date(), ['claude:' + path, 'claude:' + other])
  expect(monitor.discovered.get(other)?.cursorRevision).toBeUndefined()
  await vi.advanceTimersByTimeAsync(9999)
  changed.mockClear()
  // 补验定时器触发前，只为 path 发起的扫描先到期补验了 other。
  vi.setSystemTime(Date.now() + 1)
  await monitor.files(new Date(), ['claude:' + path])
  expect(monitor.discovered.get(other)?.cursorRevision).toBe(1)
  expect(changed).toHaveBeenCalled()
})

it('窗口仍持有补验前的清单时，补验通过后再读分片不重新登记也不再整份重读', async () => {
  await appendFile(path, 'x')
  await monitor.windowFiles()
  await appendFile(path, 'y')
  await monitor.windowFiles()
  await appendFile(path, 'z')
  await monitor.windowFiles()
  // 补验通过且版本、游标都没变，窗口不刷新，继续持有补验前的清单对象。
  await vi.advanceTimersByTimeAsync(10_000)
  // 补验是真实读盘，等它读完再断言。
  await vi.waitFor(() => expect(monitor.discovered.get(path)?.verification?.pending).toBe(false))
  const bytes = await countReads()
  expect(utf8(await monitor.readWindow(path, 0, 10))).toBe('a'.repeat(10))
  expect(monitor.discovered.get(path)?.verification?.slices.size).toBe(0)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(bytes()).toBeLessThan(edge * 4)
})

it('更大的日志按读盘预算推迟整份复核：30 MiB 满 10 秒不重读，到 20 秒才补验一次', async () => {
  const size = 30 * 1024 * 1024
  await writeFile(path, Buffer.alloc(size, 'a'))
  await monitor.files()
  const bytes = await countReads()
  await appendFile(path, 'x')
  await monitor.files()
  const appended = bytes()
  expect(appended).toBeLessThanOrEqual(2 * edge + 1)
  await vi.advanceTimersByTimeAsync(10_000)
  await monitor.files()
  expect(bytes()).toBe(appended)
  await vi.advanceTimersByTimeAsync(10_000)
  await vi.waitFor(() => expect(monitor.discovered.get(path)?.verification?.pending).toBe(false))
  expect(bytes() - appended).toBe(size + 1)
})

it('持续增长不会把整份复核一再往后推：期限按上次全文核验时的体积定下', async () => {
  const size = 30 * 1024 * 1024
  await writeFile(path, Buffer.alloc(size, 'a'))
  await monitor.files()
  const chunk = Buffer.alloc(3 * 1024 * 1024, 'x')
  for (let i = 0; i < 3; i++) {
    await appendFile(path, chunk)
    await monitor.files()
    await vi.advanceTimersByTimeAsync(5000)
  }
  // 此时已过 15 秒、体积 39 MiB。若按当前体积算，期限会推到 26 秒以后。
  const bytes = await countReads()
  await vi.advanceTimersByTimeAsync(5000)
  await vi.waitFor(() => expect(monitor.discovered.get(path)?.verification?.pending).toBe(false))
  expect(bytes()).toBe(size + 3 * chunk.length)
})

it('三份大日志并行首扫只读一遍，旧题横跨分片且末行无换行仍按字节位置区分', async () => {
  useTrayBaseline()
  const paths = [path, path + '.b.jsonl', path + '.c.jsonl']
  const at = Date.now()
  const row = (text: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: text }] } },
  ] } })
  const prefix = ' '.repeat(initialSize - 1) + '\n'
  const padding = ' '.repeat(256 * 1024 - row('旧题').indexOf('旧') - 1)
  const original = prefix + padding + row('旧题')
  await Promise.all(paths.map(file => writeFile(file, original)))
  const bytes = await countReads()
  const parse = vi.spyOn(JSON, 'parse')
  const listing = await monitor.windowFiles()
  const parsedQuestions = parse.mock.calls.filter(([line]) => line.includes('旧题')).length
  parse.mockRestore()
  expect(listing).toHaveLength(3)
  expect(parsedQuestions).toBe(0)
  expect(bytes()).toBe(3 * Buffer.byteLength(original))
  for (const file of paths) expect(monitor.discovered.get(file)!.initialRecords!.cards.keys).toBeUndefined()
  await vi.advanceTimersByTimeAsync(250)
  await vi.waitFor(() => {
    for (const file of paths) expect(monitor.discovered.get(file)!.initialRecords!.cards.keys).toBeDefined()
  }, { timeout: 5000 })
  expect(bytes()).toBe(6 * Buffer.byteLength(original))
  const keys = paths.map(file => [...monitor.discovered.get(file)!.initialRecords!.cards.keys!])
  expect(keys[0]).toHaveLength(1)
  expect(keys[1]).toEqual(keys[0])
  expect(keys[2]).toEqual(keys[0])
  expect(JSON.parse(keys[0]![0]!)[0]).toBe('question:byte:' + initialSize + ':0')
  await writeFile(path, prefix + padding + row('新题'))
  await monitor.windowFiles()
  expect(await monitor.initialRecordChanged('claude:' + path, initialSize, keys[0]![0]!)).toBe(false)
  expect(await monitor.initialRecordChanged('claude:' + path, initialSize, '新题')).toBe(true)
})

it('冷日志首尾相同且未交付分片，补验前中段改写后追加仍能区分新旧题', async () => {
  useTrayBaseline()
  const other = path + '.copy.jsonl'
  const cold = new Date(Date.now() - 48 * 3600_000)
  const pad = ' '.repeat(edge - 1) + '\n'
  const log = (question: string) => pad + JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question }] } },
  ] } }) + '\n' + pad
  for (const file of [path, other]) {
    await writeFile(file, log(file === path ? '甲' : '乙'))
    await utimes(file, cold, cold)
  }
  expect(await monitor.windowFiles()).toHaveLength(2)
  for (const file of [path, other]) {
    expect(monitor.discovered.get(file)?.verification?.slices.size).toBe(0)
    await writeFile(file, log('乙') + '{}\n')
  }
  await monitor.windowFiles()
  expect(await monitor.initialRecordChanged('claude:' + path, edge, '')).toBe(true)
  expect(monitor.discovered.get(path)?.initialRecords?.cards.keys).toEqual(new Set())
  expect(await monitor.initialRecordChanged('claude:' + other, edge, '')).toBe(false)
  expect(monitor.discovered.get(path)?.cursorRevision).toBe(1)
  expect(monitor.discovered.get(other)?.cursorRevision).toBeUndefined()
})

it('后台读完第一块后下一块被等长改写，整份旧卡结果作废且不再读第二遍', async () => {
  useTrayBaseline()
  const block = 256 * 1024
  const row = JSON.stringify({ type: 'assistant', timestamp: Date.now(), message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: '甲' }] } },
  ] } })
  const original = ' '.repeat(block - 1) + '\n' + row
  await writeFile(path, original)
  await monitor.windowFiles()
  const cards = monitor.discovered.get(path)!.initialRecords!.cards
  let edited = false
  const bytes = await countReads(async () => {
    if (edited) return
    edited = true
    await edit(block + row.indexOf('甲'), '乙')
  })
  await vi.advanceTimersByTimeAsync(250)
  await cards.reading
  expect(cards.keys).toEqual(new Set())
  expect(bytes()).toBe(Buffer.byteLength(original))
})

it('旧卡读取失败后版本一变即可重读，不等满一分钟', async () => {
  useTrayBaseline()
  await writeFile(path, '{}\n')
  await monitor.windowFiles()
  const cards = monitor.discovered.get(path)!.initialRecords!.cards
  let fail = true
  const bytes = await countReads(async () => {
    if (fail) throw new Error('模拟旧卡读取失败')
  })
  await vi.advanceTimersByTimeAsync(250)
  await cards.reading
  expect(cards.keys).toBeUndefined()
  fail = false
  await vi.advanceTimersByTimeAsync(1500)
  expect(bytes()).toBe(3)
  await appendFile(path, '{}\n')
  await monitor.windowFiles()
  await vi.advanceTimersByTimeAsync(250)
  await cards.reading
  expect(cards.keys).toEqual(new Set())
  expect(bytes()).toBe(3 + 6 + 3)
})

it('首扫分批复用读盘缓冲区，同一批不能共用，摘要与每份日志一致', async () => {
  const bodies = Array.from({ length: 48 }, (_, i) => String(i).repeat(140_000) + '\n')
  const paths = bodies.map((_, i) => path + i + '.jsonl')
  await Promise.all(paths.map((file, i) => writeFile(file, bodies[i]!)))
  const handle = await open(path)
  const proto = Object.getPrototypeOf(handle)
  await handle.close()
  const read = proto.read
  const buffers = new Set<ArrayBufferLike>()
  vi.spyOn(proto, 'read').mockImplementation(function (this: unknown, buffer: Buffer, ...args) {
    buffers.add(buffer.buffer)
    return read.call(this, buffer, ...args)
  })
  await monitor.windowFiles()
  for (const [i, file] of paths.entries()) {
    expect(monitor.discovered.get(file)?.digest).toEqual(createHash('sha256').update(bodies[i]!).digest())
  }
  expect(buffers.size).toBeLessThanOrEqual(12)
})

it('首扫按顺序收存完整行摘要，插入和删除换行后仍按原字节偏移核对', async () => {
  useTrayBaseline()
  const rows = Array.from({ length: 4100 }, (_, i) => 'line-' + String(i).padStart(5, '0'))
  await writeFile(path, rows.join('\n'))
  await monitor.windowFiles()
  const original = monitor.discovered.get(path)!.initialRecords!.original
  expect(original.size).toBe(rows.length)
  expect(original.blocks).toHaveLength(5)
  expect(original.blocks.join('').length).toBe(rows.length * 44)
  rows[1023] = 'line\n01023'
  rows[2047] = 'line-02047 line-02048'
  rows.splice(2048, 1)
  rows[4098] = 'line-04100'
  await writeFile(path, rows.join('\n'))
  await monitor.windowFiles()
  expect(monitor.discovered.get(path)!.initialRecords!.changed)
    .toEqual(new Set([1023 * 11, 1023 * 11 + 5, 2047 * 11, 4099 * 11]))
})
