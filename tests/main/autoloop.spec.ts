import { randomUUID } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AutoloopMonitor } from '../../src/main/autoloop.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

const unavailableDigest = '0'.repeat(64)
const digestOf = (monitor: AutoloopMonitor, id: unknown) => monitor.current().cards.find(card => card.id === id)?.digest ?? unavailableDigest

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'monitor-autoloop-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const directory = join(home, '.agent-autoloop')
  await mkdir(directory)
  const configPath = join(directory, 'config.json')
  const configure = (value: unknown) => writeFile(configPath, JSON.stringify(value))
  const changed = vi.fn()
  const fresh = vi.fn()
  const monitor = new AutoloopMonitor({ configPath, onChange: changed, onNew: fresh })
  onTestFinished(() => monitor.stop())
  return { home, configure, monitor, changed, fresh }
}

const ask = { version: 1, state: 'open', id: 1, kind: 'ask', title: '继续吗', text: '请选择', options: ['继续', '暂停'], recommend: 0 }
const notice = { version: 1, state: 'open', id: 2, kind: 'notice', title: '已完成', text: '', options: ['已处理'] }

async function hub(hostname = '127.0.0.1') {
  const f = await fixture()
  const owner = randomUUID()
  const state = { cards: [ask, notice] }
  const posts: { url: string; body: unknown }[] = []
  const reply = {
    get: (res: ServerResponse) => res.end(JSON.stringify(state)),
    post: (res: ServerResponse) => res.end('{"changed":true}'),
  }
  const seen = vi.fn()
  const server = createServer(async (req, res) => {
    seen(req.method, req.url)
    if (req.headers.authorization !== 'Bearer ' + owner) { res.writeHead(401).end(); return }
    if (req.method === 'GET' && req.url === '/v1/state') { reply.get(res); return }
    if (req.method !== 'POST' || !req.url?.match(/^\/v1\/cards\/[1-9]\d*\/answer$/u)) { res.writeHead(404).end(); return }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    posts.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) })
    reply.post(res)
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, hostname, resolve))
  const close = () => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
  onTestFinished(close)
  const address = server.address()
  if (!address || typeof address === 'string' || address.port === 3350) throw new Error('假服务需要独立的临时端口')
  const origin = 'http://' + (hostname === '::1' ? '[::1]' : hostname) + ':' + address.port
  await f.configure({ url: origin, owner })
  return { ...f, owner, origin, state, reply, posts, seen, close }
}

it('缺配置、无 owner、非回环地址和无效配置都静默离线', async () => {
  const { configure, monitor, changed, fresh } = await fixture()
  const serviceId = 'previous'
  const offline = async (unconfigured = false) => {
    await monitor.poll()
    expect(monitor.current()).toEqual({ ...(unconfigured && { unconfigured }), serviceId: null, running: false, cards: [] })
    expect(await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))).toEqual({ ok: false, reason: 'offline' })
  }
  await offline(true)
  for (const data of [null, {}, { url: 'http://localhost' }, { url: 'http://localhost', owner: '  ' },
    ...['http://example.invalid', 'http://localhost.example.invalid', 'http://127.1', 'http://0.0.0.0',
      'http://[::2]', 'https://localhost', 'http://user@localhost', 'http://localhost:12345/?url=invalid']
      .map(url => ({ url, owner: randomUUID() }))]) {
    await configure(data)
    await offline()
  }
  expect(changed).toHaveBeenCalledExactlyOnceWith({ serviceId: null, running: false, cards: [] })
  expect(fresh).not.toHaveBeenCalled()
})

it('定了要退出以后，正在等的那几秒到了也不再提交', async () => {
  const f = await hub()
  await f.monitor.refresh()
  const { serviceId } = f.monitor.current(), digest = digestOf(f.monitor, 1)
  const late = f.monitor.answer(1, 0, undefined, serviceId, 1, digest)
  f.monitor.stop()
  expect(await late).toMatchObject({ ok: false })
  expect(await f.monitor.answer(1, 0, undefined, serviceId, 1, digest)).toMatchObject({ ok: false, reason: 'offline' })
  expect(f.posts).toEqual([])
})

it('5 秒轮询只推变化，首次读取静默，每张新增的待办卡只通知一次', async () => {
  const { monitor, state, changed, fresh, owner, seen } = await hub()
  state.cards = Array.from({ length: 55 }, (_, index) => ({ ...ask, id: index + 1 }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    monitor.start()
    await monitor['polling']
    expect(changed).toHaveBeenCalledTimes(1)
    expect(monitor.current().cards.map(card => card.id)).toEqual(Array.from({ length: 55 }, (_, index) => 55 - index))
    expect(fresh).not.toHaveBeenCalled()
    state.cards.reverse()
    await vi.advanceTimersByTimeAsync(4999)
    expect(seen).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await monitor['polling']
    expect(seen).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledTimes(1)
    state.cards = [{ ...notice, id: 56, title: owner }, { ...ask, id: 57, text: owner, options: [owner] },
      { ...notice, state: 'closed' }]
    await vi.advanceTimersByTimeAsync(5000)
    await monitor['polling']
    expect(seen).toHaveBeenCalledTimes(3)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(fresh.mock.lastCall?.[0].map((card: typeof ask) => card.id)).toEqual([57, 56])
    expect(JSON.stringify([monitor.current(), fresh.mock.calls, changed.mock.calls]).includes(owner)).toBe(false)
    const previous = state.cards
    state.cards = []
    await monitor.poll()
    state.cards = previous
    await monitor.poll()
    expect(fresh).toHaveBeenCalledTimes(1)
  } finally { monitor.stop(); vi.useRealTimers() }
})

it.each(['127.0.0.1', 'localhost', '::1'])('仅向配置的 %s 服务提交选项和文字', async hostname => {
  const f = await hub(hostname === 'localhost' ? '127.0.0.1' : hostname)
  if (hostname === 'localhost') await f.configure({ url: f.origin.replace('127.0.0.1', 'localhost'), owner: f.owner })
  const { serviceId } = await f.monitor.refresh()
  expect(await f.monitor.answer(1, 0, '  请继续  ', serviceId, 1, digestOf(f.monitor, 1))).toEqual({ ok: true })
  const words = '😀'.repeat(4000)
  expect(await f.monitor.answer(1, undefined, words, serviceId, 1, digestOf(f.monitor, 1))).toEqual({ ok: true })
  expect(await f.monitor.answer(2, undefined, undefined, serviceId, 1, digestOf(f.monitor, 2))).toEqual({ ok: true })
  expect(await f.monitor.answer(2, undefined, '收到了', serviceId, 1, digestOf(f.monitor, 2))).toEqual({ ok: true })
  expect(f.posts).toEqual([
    { url: '/v1/cards/1/answer', body: { choice: 0, text: '请继续' } }, { url: '/v1/cards/1/answer', body: { text: words } },
    { url: '/v1/cards/2/answer', body: {} }, { url: '/v1/cards/2/answer', body: { text: '收到了' } },
  ])
})

it('先校验 id、选项类型及文字长度，再读取中转配置', async () => {
  const { monitor } = await fixture()
  const serviceId = 'previous'
  for (const [id, choice, text] of [['1', 0], [0, 0], [1.5, 0], [Number.MAX_SAFE_INTEGER + 1, 0],
    [1, null], [1, '0'], [1, -1], [1, 0.5],
    [1, 0, null], [1, 0, 123], [2, undefined, '😀'.repeat(4001)]]) {
    expect(await monitor.answer(id, choice, text, serviceId, 1, digestOf(monitor, id))).toEqual({ ok: false, reason: 'invalid' })
  }
})

it('超出选项范围、通知卡带选项、提问卡无回答都不会提交', async () => {
  const { monitor, posts } = await hub()
  const { serviceId } = await monitor.refresh()
  for (const [id, choice, text] of [[1, 2], [2, 0], [1, undefined, '  ']]) {
    expect(await monitor.answer(id, choice, text, serviceId, 1, digestOf(monitor, id))).toEqual({ ok: false, reason: 'invalid' })
  }
  expect(posts).toEqual([])
})

it('区分重复回答、服务拒绝、传输失败与离线，错误原文先脱敏再截短', async () => {
  const { monitor, reply, posts, owner, close } = await hub()
  const { serviceId } = await monitor.refresh()
  reply.post = res => res.end('{"changed":false,"state":"decided"}')
  expect(await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))).toEqual({ ok: false, reason: 'answered' })
  expect(await monitor.answer(3, 0, undefined, serviceId, 1, digestOf(monitor, 3))).toEqual({ ok: false, reason: 'stale' })
  expect(posts).toHaveLength(1)
  const prefix = '错'.repeat(197)
  reply.post = res => res.writeHead(400).end(JSON.stringify({ error: prefix + owner }))
  const rejected = await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))
  expect(JSON.stringify(rejected).includes(owner)).toBe(false)
  expect(rejected).toEqual({ ok: false, reason: 'rejected', message: prefix + '***' })
  reply.post = res => res.destroy()
  expect(await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))).toEqual({ ok: false, reason: 'unknown' })
  await close()
  await monitor.poll()
  expect(await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))).toEqual({ ok: false, reason: 'offline' })
  expect(monitor.current()).toEqual({ serviceId: null, running: false, cards: [] })
})

it('HTTP 重定向不会把 owner 转给另一个端口', async () => {
  const target = await hub()
  const { monitor, reply } = await hub()
  const { serviceId } = await monitor.refresh()
  reply.post = res => res.writeHead(307, { location: target.origin + '/v1/cards/1/answer' }).end()
  expect(await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))).toEqual({ ok: false, reason: 'rejected' })
  reply.get = res => res.writeHead(302, { location: target.origin + '/v1/state' }).end()
  await monitor.poll()
  await monitor.poll()
  expect(monitor.current().running).toBe(false)
  expect(target.seen).not.toHaveBeenCalled()
})

it('半途不结束的回答请求会超时，同一张卡在途时只允许提交一次', async () => {
  const { monitor, reply, posts } = await hub()
  const { serviceId } = await monitor.refresh()
  const started = Promise.withResolvers<void>()
  reply.post = res => { res.write('{"changed":'); started.resolve(); return res }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const answer = monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))
    await started.promise
    expect(await monitor.answer(1, 0, undefined, serviceId, 1, digestOf(monitor, 1))).toEqual({ ok: false, reason: 'invalid' })
    await vi.advanceTimersByTimeAsync(4000)
    expect(await answer).toEqual({ ok: false, reason: 'unknown' })
    expect(posts).toHaveLength(1)

    await monitor.poll()
    const partial = Promise.withResolvers<ServerResponse>()
    reply.get = res => { res.write('{'); partial.resolve(res); return res }
    const poll = monitor.poll()
    const response = await partial.promise
    await vi.advanceTimersByTimeAsync(2000)
    response.write(' ')
    await vi.advanceTimersByTimeAsync(2000)
    await poll
    expect(monitor.current()).toEqual({ serviceId: null, running: false, cards: [] })
  } finally { monitor.stop(); vi.useRealTimers() }
})

it('主窗口隐藏时点击新卡通知，先显示和聚焦窗口，再通过 preload 收到对应卡号', async () => {
  const { home, state } = await hub()
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const bridge = host.bridge.autoloop!
  await vi.waitFor(async () => expect((await bridge.get())?.cards).toHaveLength(2))
  expect(host.notify).not.toHaveBeenCalled()
  const serviceId = (await bridge.get())!.serviceId!
  host.window.close()
  expect(host.window.hidden).toBe(true)
  const focused = vi.fn((id: number) => {
    expect(host.window.hidden).toBe(false)
    expect(host.window.focus).toHaveBeenCalled()
    return id
  })
  const received = vi.fn()
  const unsubscribe = bridge.subscribe(received)
  const stopFocus = bridge.onFocus(focused)
  state.cards.push({ ...notice, id: 3 }, { ...ask, id: 4 })
  // 探查一张已关闭的卡，立刻触发一次正常轮询。
  expect(await bridge.answer(5, undefined, '确认', serviceId, 1, unavailableDigest)).toEqual({ ok: false, reason: 'stale' })
  expect(received).toHaveBeenCalledOnce()
  expect(host.notifications).toHaveLength(2)
  host.notifications[1]!.emit('click')
  expect(focused).toHaveBeenLastCalledWith(3)
  unsubscribe()
  stopFocus()
  host.notifications[0]!.emit('click')
  expect(focused).toHaveBeenCalledOnce()
  expect(await bridge.answer(4, 1, '稍后', serviceId, 1, (await bridge.get())!.cards.find(card => card.id === 4)!.digest)).toEqual({ ok: true })
})

it('旧确认跨服务、跨版本或卡已关闭时返回 stale，两个服务均未收到 POST', async () => {
  const first = await hub()
  const second = await hub()
  const initial = await first.monitor.refresh()
  await first.configure({ url: second.origin, owner: second.owner })
  const replacement = await first.monitor.refresh()
  expect(replacement.serviceId).not.toBe(initial.serviceId)
  expect(await first.monitor.answer(1, 0, undefined, initial.serviceId, 1, initial.cards.find(card => card.id === 1)!.digest)).toEqual({ ok: false, reason: 'stale' })
  second.state.cards = [{ ...ask, version: 2 }]
  expect(await first.monitor.answer(1, 0, undefined, replacement.serviceId, 1, replacement.cards.find(card => card.id === 1)!.digest)).toEqual({ ok: false, reason: 'stale' })
  second.state.cards = []
  expect(await first.monitor.answer(1, 0, undefined, replacement.serviceId, 2, replacement.cards.find(card => card.id === 1)!.digest)).toEqual({ ok: false, reason: 'stale' })
  expect(first.posts).toEqual([])
  expect(second.posts).toEqual([])
})

it('同地址同号同版本且缺少创建时间时，内容摘要变化拦住旧回答', async () => {
  const { monitor, state, posts } = await hub()
  const before = await monitor.refresh()
  const confirmed = before.cards.find(card => card.id === 1)!
  expect(confirmed.createdAt).toBeNull()
  state.cards = [{ ...ask, text: '另一环境的提问' }]
  expect(await monitor.answer(1, 0, undefined, before.serviceId, 1, confirmed.digest)).toEqual({ ok: false, reason: 'stale' })
  expect(posts).toEqual([])
})
