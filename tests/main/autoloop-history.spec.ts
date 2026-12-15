import { request } from 'node:http'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AutoloopMonitor } from '../../src/main/autoloop.ts'

let ids: number[] = []
let ended: number[] = []
let created = 1000
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})
vi.mock('node:http', () => ({
  request: vi.fn((_url: string, _options: unknown, respond: (stream: EventEmitter) => void) => {
    const outgoing = new EventEmitter()
    return Object.assign(outgoing, { end() {
      const incoming = Object.assign(new EventEmitter(), { statusCode: 200 })
      respond(incoming)
      incoming.emit('data', Buffer.from(JSON.stringify({ cards: ids.map(id => ({
        id, createdAt: new Date(created + id).toISOString(), version: 1, kind: 'notice', state: 'open', title: '待确认', text: '',
      })), recentCards: ended.map(id => ({
        id, version: 2, kind: 'notice', state: 'closed', title: '已结束', text: '', choice: null, answer: null, by: '本人', result: '已处理',
      })) })))
      incoming.emit('end')
      outgoing.emit('close')
    } })
  }),
}))

async function startMonitor() {
  created = 1000
  ended = []
  const dir = await mkdtemp(join(tmpdir(), 'monitor-history-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'config.json')
  await writeFile(configPath, JSON.stringify({ url: 'http://localhost:12345', owner: 'test' }))
  const onNew = vi.fn()
  const monitor = new AutoloopMonitor({ configPath, onChange() {}, onNew })
  onTestFinished(() => monitor.stop())
  return { monitor, onNew, configPath }
}

it('异步读取配置，旧库 1 至 800 号结束后，同址新库依次出现的 1、2、545 号各提醒一次', async () => {
  const { monitor, onNew, configPath } = await startMonitor()
  ids = Array.from({ length: 800 }, (_, i) => i + 1)
  await monitor.poll()
  expect(readFile).toHaveBeenCalledWith(configPath, 'utf8')
  expect(onNew).not.toHaveBeenCalled()
  expect(monitor.current().cards).toHaveLength(800)
  ids = []
  ended = Array.from({ length: 20 }, (_, i) => 800 - i)
  await monitor.poll()
  expect(monitor['known']!.size).toBe(256)
  expect(monitor['known']!.has(1)).toBe(false)
  expect(onNew).not.toHaveBeenCalled()
  const original = monitor.current().serviceId
  created += 10_000
  ended = []
  ids = [1]
  await monitor.poll()
  ids = [1, 2]
  await monitor.poll()
  expect(monitor.current().serviceId).toBe(original)
  ids = [1, 2, 545]
  await monitor.poll()
  expect(monitor.current().serviceId).not.toBe(original)
  await monitor.poll()
  expect(onNew.mock.calls.map(([cards]) => cards.map((card: { id: number }) => card.id))).toEqual([[1], [2], [545]])
})

it('按最后在线次序留下 256 张结束卡，低号近期卡不会先于旧高号淘汰', async () => {
  const { monitor } = await startMonitor()
  ids = Array.from({ length: 800 }, (_, i) => i + 1)
  await monitor.poll()
  ids = [1]
  await monitor.poll()
  ids = []
  await monitor.poll()
  expect(monitor['known']!.size).toBe(256)
  expect(monitor['known']!.has(1)).toBe(true)
  expect(monitor['known']!.has(545)).toBe(false)
})

it('中台未配置时启动、刷新和答复均不发请求，每三十秒只查配置是否存在', async () => {
  const { configPath } = await startMonitor()
  await rm(configPath)
  const monitor = new AutoloopMonitor({ configPath, onChange() {}, onNew() {} })
  vi.mocked(request).mockClear()
  vi.useFakeTimers()
  try {
    const polls = vi.spyOn(monitor, 'poll')
    vi.mocked(readFile).mockClear()
    monitor.start()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(polls).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(polls).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(1)
    expect((await monitor.refresh()).unconfigured).toBe(true)
    await monitor.answer(1, 0, undefined, 'previous', 1, '0'.repeat(64))
    expect(request).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  } finally { monitor.stop(); vi.useRealTimers() }
})

it('已配置但离线时每五秒重试，恢复后照常收到待办', async () => {
  const { monitor } = await startMonitor()
  vi.mocked(request).mockClear()
  vi.mocked(request).mockImplementationOnce(() => { throw new Error('模拟中台离线') })
  vi.useFakeTimers()
  try {
    monitor.start()
    await monitor['polling']
    expect(monitor.current()).toEqual({ serviceId: null, running: false, cards: [] })
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(4999)
    expect(request).toHaveBeenCalledTimes(1)
    ids = [1]
    await vi.advanceTimersByTimeAsync(1)
    await monitor['polling']
    expect(request).toHaveBeenCalledTimes(2)
    expect(monitor.current()).toMatchObject({ running: true, cards: [{ id: 1 }] })
  } finally { monitor.stop(); vi.useRealTimers() }
})

it.each(['启动后才创建配置', '运行中配置短暂消失'])('%s 后恢复每五秒轮询', async scenario => {
  const { monitor, configPath } = await startMonitor()
  const config = await readFile(configPath)
  const atStartup = scenario === '启动后才创建配置'
  if (atStartup) await rm(configPath)
  vi.mocked(request).mockClear()
  vi.useFakeTimers()
  try {
    monitor.start()
    await monitor['polling']
    if (!atStartup) {
      expect(monitor.current().running).toBe(true)
      await rm(configPath)
      await vi.advanceTimersByTimeAsync(5000)
    }
    expect(monitor.current().unconfigured).toBe(true)
    vi.mocked(request).mockClear()
    await writeFile(configPath, config)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(request).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await monitor['polling']
    expect(monitor.current().running).toBe(true)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    await monitor['polling']
    expect(request).toHaveBeenCalledTimes(2)
  } finally { monitor.stop(); vi.useRealTimers() }
})
