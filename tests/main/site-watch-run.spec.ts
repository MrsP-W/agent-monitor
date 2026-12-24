import { EventEmitter } from 'node:events'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectStore, type ProjectRecords } from '../../src/main/project-store.ts'
import { SiteWatch } from '../../src/main/site-watch.ts'

const net = vi.hoisted(() => ({ isOnline: vi.fn(() => true), request: vi.fn() }))
vi.mock('electron', () => ({ net }))

const key = 'dir:/books', min = 60_000, day0 = new Date(2026, 0, 5, 10, 0).getTime()
let watch: SiteWatch, said: string[], reminded: string[], changed: number, keys: string[]
const build = (store: Pick<ProjectStore, 'read' | 'update'>) => {
  said = []; reminded = []; changed = 0; keys = [key]
  return new SiteWatch({ store, keys: () => keys, remind: (_key, text) => reminded.push(text), post: (_key, text) => said.push(text), changed: () => { changed++ },
    recoveredText: (since, until) => `${new Date(since).getHours()} 点到 ${new Date(until).getHours()} 点打不开，现在能打开了。` })
}
const details = (url: string, more: object = {}) => ({ url, method: 'GET', ...more }) as Electron.OnBeforeRequestListenerDetails
beforeEach(() => { net.isOnline.mockReset().mockReturnValue(true); net.request.mockReset() })
afterEach(() => { watch.stop(); vi.useRealTimers() })

describe('真的去访问本机的测试网站', () => {
  let server: http.Server, base: string, hits: http.IncomingMessage[], cut: number, root: string, store: ProjectStore
  /** 照实测过的 Electron 行为：发完就先来一个 close；跳转不叫 followRedirect 就不跟；收到响应头就给 response。 */
  class Request extends EventEmitter {
    private readonly request: http.ClientRequest
    constructor(private readonly options: { url: string }) {
      super()
      this.request = http.request(options.url)
      this.request.on('response', reply => {
        reply.on('error', () => {})
        const to = reply.headers.location
        if (reply.statusCode! >= 300 && reply.statusCode! < 400 && to) this.emit('redirect', reply.statusCode, 'GET', new URL(to, options.url).href, {})
        else this.emit('response', { statusCode: reply.statusCode })
      })
      this.request.on('error', (error: NodeJS.ErrnoException) => this.emit('error', new Error(error.code === 'ECONNREFUSED' ? 'net::ERR_CONNECTION_REFUSED' : 'net::ERR_EMPTY_RESPONSE')))
    }
    setHeader(name: string, value: string) { this.request.setHeader(name, value) }
    end() {
      expect(watch.allowsRequest(details(new URL(this.options.url).href))).toBe(true)
      this.request.end(); queueMicrotask(() => this.emit('close'))
    }
    abort() { this.request.destroy() }
  }
  beforeEach(async () => {
    hits = []; cut = 0
    server = http.createServer((request, reply) => {
      hits.push(request)
      reply.on('close', () => { if (!reply.writableFinished) cut++ })
      const path = request.url!.slice(1)
      if (path === 'hang') return
      if (path === 'drop') { reply.writeHead(200, { 'content-length': 9999 }); reply.write('一点'); setTimeout(() => reply.destroy(), 10); return }
      if (path === 'flood') { reply.writeHead(200); reply.write('没完没了'); return }
      if (path === '302') { reply.writeHead(302, { location: '/target' }).end(); return }
      reply.writeHead(Number(path)).end('内容')
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    root = await mkdtemp(join(tmpdir(), 'site-watch-'))
    store = new ProjectStore(root); watch = build(store)
    net.request.mockImplementation((options: { url: string }) => new Request(options))
  })
  afterEach(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); await rm(root, { recursive: true, force: true }) })
  const site = (path: string) => store.update(key, 'settings', value => { value.site = { url: base + path, on: true, at: 1 } })

  it.each([['200', { state: 'ok' }], ['302', { state: 'ok' }], ['401', { state: 'ok' }], ['404', { state: 'down', why: '网站上没有这个页面（404）' }], ['500', { state: 'down', why: '网站自己出错了（500）' }], ['drop', { state: 'ok' }]])('%s', async (path, reach) => {
    await site(path)
    expect(await watch.reach(key)).toEqual(reach)
    expect(await watch.now(key)).toBe(true)
    expect((await watch.view(key)).last).toEqual({ at: expect.any(Number), ...reach })
    // 只问他填的那一个网址，跳转以后的不问；不带登录信息，不拿存着的旧页面充数。
    expect(hits.map(hit => `${hit.method} ${hit.url}`)).toEqual([`GET /${path}`, `GET /${path}`])
    expect(hits.every(hit => hit.headers['cache-control'] === 'no-cache' && !hit.headers.cookie && !hit.headers.authorization)).toBe(true)
    expect(net.request.mock.calls.every(([options]) => options.redirect === 'manual' && options.credentials === 'omit')).toBe(true)
    expect(watch.allowsRequest(details(base + path))).toBe(false)
  })

  it('15 秒没回应就断开，算打不开', async () => {
    await site('hang')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const reach = watch.reach(key)
    await vi.waitFor(() => expect(hits).toHaveLength(1), { interval: 1 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await reach).toEqual({ state: 'down', why: '等了 15 秒没有回应' })
    vi.useRealTimers()
    await vi.waitFor(() => expect(cut).toBe(1))
  })

  it('收到响应头就断开，不把内容收完', async () => {
    await site('flood')
    expect(await watch.reach(key)).toEqual({ state: 'ok' })
    await vi.waitFor(() => expect(cut).toBe(1))
  })

  it('没人应答算打不开；没填网址、没联网时一个请求都不发', async () => {
    expect(await watch.reach(key)).toBeUndefined()
    expect(await watch.now(key)).toBe(false)
    await site('200')
    net.isOnline.mockReturnValue(false)
    expect(await watch.reach(key)).toEqual({ state: 'unknown' })
    expect(await watch.now(key)).toBe(false)
    expect((await watch.view(key)).last).toMatchObject({ state: 'unknown' })
    expect(net.request).not.toHaveBeenCalled()
    net.isOnline.mockReturnValue(true)
    server.closeAllConnections(); await new Promise(done => server.close(done))
    expect(await watch.reach(key)).toEqual({ state: 'down', why: '连不上网站' })
  })
})

describe('按假的时间走', () => {
  let answer: { status: number } | { error: string } | 'hang', asked: string[], aborted: number, records: Partial<ProjectRecords>, broken: string[], full: boolean, slow: number, queues: Partial<Record<string, Promise<unknown>>>
  const store = {
    async read(_key: string, which: 'settings' | 'patrol') {
      if (broken.includes(which)) return { state: 'broken', id: which, what: '', effect: '' }
      return records[which] ? { state: 'ok', value: structuredClone(records[which]) } : { state: 'missing' }
    },
    update(name: string, which: 'settings' | 'patrol', change: (value: unknown) => void) {
      const work = (queues[which] ?? Promise.resolve()).then(() => store.save(name, which, change))
      queues[which] = work.catch(() => {})
      return work
    },
    async save(name: string, which: 'settings' | 'patrol', change: (value: unknown) => void) {
      const now = await store.read(name, which)
      if (now.state === 'broken') return now
      const value = now.value ?? (which === 'patrol' ? { version: 1, gaps: [], log: [] } : { version: 1 })
      change(value)
      if (full) throw new Error('ENOSPC')
      if (slow && which === 'patrol') await new Promise(done => setTimeout(done, slow))
      records = { ...records, [which]: structuredClone(value) }
      return { state: 'ok', value }
    },
  }
  const url = 'https://books.example.com', to = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * min)
  beforeEach(() => {
    vi.useFakeTimers({ now: day0 })
    answer = { status: 200 }; asked = []; aborted = 0; records = {}; broken = []; full = false; slow = 0; queues = {}
    watch = build(store as unknown as ProjectStore)
    net.request.mockImplementation((options: { url: string }) => {
      const request = Object.assign(new EventEmitter(), { setHeader() {}, abort() { aborted++ }, end() {
        asked.push(options.url)
        const now = answer
        if (now !== 'hang') queueMicrotask(() => 'error' in now ? request.emit('error', new Error(now.error)) : request.emit('response', { statusCode: now.status }))
      } })
      return request
    })
  })
  const open = async () => { expect(await watch.set(key, url, true)).toEqual({ state: 'ok' }); await to(0) }

  it('默认不查；点了开始才查，之后每 10 分钟一次', async () => {
    watch.start()
    expect(await watch.view(key)).toEqual({ on: false, gaps: [] })
    await watch.set(key, url, false); await to(60)
    expect(asked).toEqual([])
    expect(await watch.view(key)).toEqual({ site: url, on: false, gaps: [] })
    // 「先不用」：记下问过了。
    await watch.set(key, url, false)
    expect(await watch.view(key)).toEqual({ site: url, on: false, asked: true, gaps: [] })
    await open()
    expect(asked).toEqual([url + '/'])
    expect(await watch.view(key)).toEqual({ site: url, on: true, asked: true, last: { at: day0 + 60 * min, state: 'ok' }, gaps: [] })
    await to(30)
    expect(asked).toHaveLength(4)
  })

  it('偶尔失败一次不提醒；连续两次提醒一次，一直不好不刷屏，重开也不再提醒；好了群里记一笔', async () => {
    await open()
    answer = { status: 500 }; await to(10)
    expect(reminded).toEqual([])
    answer = { status: 200 }; await to(1)
    expect((await watch.view(key)).last!.state).toBe('ok')
    answer = { error: 'net::ERR_NAME_NOT_RESOLVED' }; await to(10)
    expect((await watch.view(key)).outage).toBeUndefined()
    await to(1)
    expect(reminded).toEqual(['网站打不开：找不到这个网址。从这台电脑打不开，也可能是这台电脑的网络有问题。'])
    expect((await watch.view(key)).outage).toEqual({ since: day0 + 21 * min, why: '找不到这个网址' })
    answer = { status: 503 }; await to(12 * 60)
    watch.stop(); watch = build(store as unknown as ProjectStore); watch.start(); await to(30)
    expect(reminded).toEqual([])
    expect((await watch.view(key)).outage).toEqual({ since: day0 + 21 * min, why: '网站自己出错了（503）' })
    answer = { status: 200 }; await to(10)
    expect((await watch.view(key)).outage).toBeUndefined()
    expect(said).toEqual(['10 点到 23 点打不开，现在能打开了。'])
  })

  it('休眠醒来先查一次，记下没查的那段；刚醒网络没连好不误报', async () => {
    watch.start(); await open(); await to(5)
    vi.setSystemTime(day0 + 8 * 60 * min)
    answer = { error: 'net::ERR_NAME_NOT_RESOLVED' }; watch.wake(); await to(0)
    expect(asked).toHaveLength(2)
    expect(reminded).toEqual([])
    expect((await watch.view(key)).gaps).toEqual([{ from: day0, to: day0 + 8 * 60 * min }])
    answer = { status: 200 }; await to(1)
    expect((await watch.view(key)).last!.state).toBe('ok')
    expect((await watch.view(key)).outage).toBeUndefined()
  })

  it('查到一半休眠：醒来丢掉那次，重新查', async () => {
    watch.start(); answer = 'hang'; await open()
    answer = { status: 200 }; watch.wake(); await to(0)
    expect(aborted).toBeGreaterThan(0)
    expect(asked).toHaveLength(2)
    expect((await watch.view(key)).last!.state).toBe('ok')
    await to(9)
    expect(asked).toHaveLength(2)
  })

  it('没联网时写没查成，不访问，也不动正在报的那次', async () => {
    await open(); answer = { status: 500 }; await to(11)
    const before = asked.length
    net.isOnline.mockReturnValue(false); await to(40)
    expect(asked).toHaveLength(before)
    expect(await watch.view(key)).toMatchObject({ last: { state: 'unknown' }, outage: { since: day0 + 10 * min, why: '网站自己出错了（500）' } })
    net.isOnline.mockReturnValue(true); answer = { status: 200 }; await to(10)
    expect(said).toEqual(['10 点到 11 点打不开，现在能打开了。其中 10:11 到 11:01 没查，那段时间说不准。'])
  })

  it.each([['换网址', 'https://new.example.com', true, '网址换了，原来那次打不开不再跟。'], ['清掉网址', '', false, '网址清掉了，原来那次打不开不再跟。'], ['关掉巡检', url, false, '巡检关掉了，原来那次打不开不再跟。']])('%s：正在报的这次当场了结', async (_name, next, on, text) => {
    await open(); answer = { status: 500 }; await to(11)
    expect((await watch.view(key)).outage).toBeDefined()
    // 旧网址正查到一半：结果不能算到新的头上。
    answer = 'hang'; await to(10)
    answer = { status: 200 }
    expect(await watch.set(key, next, on)).toEqual({ state: 'ok' })
    expect(await watch.view(key)).toMatchObject({ on, gaps: [] })
    expect((await watch.view(key)).outage).toBeUndefined()
    expect(await watch.question(key)).toBeUndefined()
    asked = []; await to(60)
    expect(new Set(asked)).toEqual(new Set(on ? [`${next}/`] : []))
    expect(said).toEqual([text]); expect(reminded).toHaveLength(1)
  })

  it('清掉网址后重新填，会再问一次要不要巡检', async () => {
    await open(); await watch.set(key, '', false)
    expect(await watch.view(key)).toEqual({ on: false, gaps: [] })
    await watch.set(key, url, false)
    expect(await watch.view(key)).toEqual({ site: url, on: false, gaps: [] })
  })

  it('「去查一下」带四样；同一次用同一个编号，下一次换新的', async () => {
    await open(); answer = { status: 500 }; await to(11)
    const first = (await watch.question(key, new Date(2026, 0, 4, 18, 30).getTime()))!
    expect(first).toEqual({ id: expect.stringMatching(/^[\w-]{36}$/u), text: `网站打不开，查一下原因\n${url} 从 1月5日 10:10 起打不开，报错是「网站自己出错了（500）」。最近一次上线的是 1月4日 18:30 的版本。只看不改，查清楚告诉我怎么办。` })
    expect((await watch.question(key))!.text).toContain('还没有上线过。')
    expect(await watch.opened(key, first.id, 'thing:1')).toBe(true)
    expect(await watch.question(key)).toMatchObject({ id: first.id, thing: 'thing:1' })
    expect((await watch.view(key)).outage).toMatchObject({ thing: 'thing:1' })
    answer = { status: 200 }; await to(10)
    // 开那件事的时候网站正好恢复了：不记到别的一次上。
    expect(await watch.opened(key, first.id, 'thing:2')).toBe(false)
    expect(await watch.question(key)).toBeUndefined()
    answer = { status: 500 }; await to(11)
    expect((await watch.question(key))!.id).not.toBe(first.id)
  })

  it('连点「现在看一次」只查一次；不到一分钟再点也不算第二次', async () => {
    await open(); asked = []; answer = { status: 500 }
    expect(await Promise.all([watch.now(key), watch.now(key)])).toEqual([true, true])
    expect(asked).toHaveLength(1)
    await to(0.5); await watch.now(key)
    expect(reminded).toEqual([])
    await to(0.5)
    expect(reminded).toHaveLength(1)
  })

  it('只放行正在查的那个网址，页面发起的一律不放行', async () => {
    const odd = 'https://Books.example.com/a|b?q=中'
    answer = 'hang'; await watch.set(key, odd, true); await to(0)
    const sent = 'https://books.example.com/a%7Cb?q=%E4%B8%AD'
    expect(asked).toEqual([sent])
    expect(watch.allowsRequest(details(sent))).toBe(true)
    for (const other of [details('https://books.example.com/'), details(sent + '#x'), details(sent, { method: 'POST' }), details(sent, { webContentsId: 1 }), details(sent, { webContents: {} }), details(sent, { frame: {} }), details(sent, { initiatorOrigin: 'https://books.example.com' })]) expect(watch.allowsRequest(other)).toBe(false)
    await to(1)
    expect(watch.allowsRequest(details(sent))).toBe(false)
  })

  it('记录坏了就停用并说明，不改原文件；没存上也说', async () => {
    broken = ['patrol']
    expect(await watch.set(key, url, true)).toEqual({ state: 'blocked', why: '巡检记录读不出来，先从备份里取回来。' })
    expect(records.settings).toBeUndefined()
    broken = ['settings']
    expect(await watch.set(key, url, false)).toEqual({ state: 'blocked', why: '存着的网址读不出来，先从备份里取回来。' })
    broken = []; await open(); broken = ['patrol']; asked = []
    expect(await watch.view(key)).toEqual({ site: url, on: false, asked: true, gaps: [] })
    await to(60)
    expect(asked).toHaveLength(1)
    broken = []; full = true
    expect(await watch.set(key, url, false)).toEqual({ state: 'failed', why: '没存上，再点一次试试。' })
    // 磁盘满的时候照样按点看，空出来以后接着记。
    await to(20); full = false; asked = []; await to(10)
    expect(asked).toHaveLength(1)
    expect((await watch.view(key)).last!.state).toBe('ok')
  })

  it('项目不在了、监控台退出以后不再访问', async () => {
    await open(); keys = []; asked = []; await to(30)
    expect(asked).toEqual([])
    keys = [key]; watch.start(); await to(0); watch.stop(); asked = []; await to(30); watch.wake(); await to(0)
    expect(await watch.reach(key)).toBeUndefined()
    expect(asked).toEqual([])
  })

  it('没查的几段只列一天之内最近的三段', async () => {
    watch.start(); await open()
    for (let i = 1; i <= 5; i++) { vi.setSystemTime(day0 + i * 60 * min); watch.wake(); await to(0) }
    expect((await watch.view(key)).gaps.map(gap => gap.to)).toEqual([3, 4, 5].map(i => day0 + i * 60 * min))
    vi.setSystemTime(day0 + 48 * 60 * min)
    expect((await watch.view(key)).gaps).toEqual([])
  })

  describe('电脑的时间往回调', () => {
    const back = (minutes: number) => vi.setSystemTime(Date.now() - minutes * min)

    it('开巡检时快了 3 小时，校准以后照样看得出打不开', async () => {
      vi.setSystemTime(day0 + 180 * min); await open(); back(180); asked = []
      answer = { status: 500 }; await to(60)
      expect(reminded).toEqual(['网站打不开：网站自己出错了（500）。从这台电脑打不开，也可能是这台电脑的网络有问题。'])
      expect(await watch.view(key)).toMatchObject({ last: { state: 'down' }, outage: { why: '网站自己出错了（500）' } })
      expect(asked).toHaveLength(6)
      answer = { status: 200 }; await to(10)
      expect(said).toEqual(['10 点到 11 点打不开，现在能打开了。'])
    })

    it.each([['2 小时', 120], ['60 天', 60 * 24 * 60]])('失败一次以后回拨 %s：一分钟后照常再看，认定以后提醒一次，也不会一直访问', async (_name, minutes) => {
      await open(); answer = { status: 500 }; await to(10)
      back(minutes); asked = []; await to(1)
      expect(asked).toHaveLength(1)
      await to(1)
      expect(reminded).toHaveLength(1)
      await to(60)
      expect(asked).toHaveLength(8); expect(reminded).toHaveLength(1)
    })

    it('失败一次以后回拨，再重开监控台：不会一直访问', async () => {
      await open(); answer = { status: 500 }; await to(10); watch.stop()
      back(60 * 24 * 60); watch = build(store as unknown as ProjectStore); asked = []; watch.start(); await to(30)
      expect(asked).toHaveLength(4); expect(reminded).toHaveLength(1)
    })
  })

  describe('结果正在存的时候被打断，该说的照样说', () => {
    /** 停在写盘写到一半的时候。 */
    const writing = async (next: typeof answer) => { answer = next; slow = 50; await to(9); await vi.advanceTimersByTimeAsync(min + 20) }
    const failing = async () => { watch.start(); await open(); answer = { status: 500 }; await to(10); await to(0.9); slow = 50; await vi.advanceTimersByTimeAsync(0.1 * min + 20) }

    it('刚认定打不开就醒来：提醒一次，不多不少', async () => {
      await failing(); expect(reminded).toEqual([])
      watch.wake(); await to(60)
      expect(reminded).toHaveLength(1)
    })

    it('刚认定打不开就退出监控台：提醒一次，重开不再提醒', async () => {
      await failing(); watch.stop(); await to(1)
      expect(reminded).toHaveLength(1)
      watch = build(store as unknown as ProjectStore); watch.start(); await to(60)
      expect(reminded).toEqual([])
      expect((await watch.view(key)).outage).toBeDefined()
    })

    it('刚恢复就醒来：群里照样记一笔', async () => {
      watch.start(); await open(); answer = { status: 500 }; await to(11)
      await writing({ status: 200 }); expect(said).toEqual([])
      watch.wake(); await to(60)
      expect(said).toEqual(['10 点到 10 点打不开，现在能打开了。'])
    })

    it('刚认定打不开就换了网址：旧网址的不再提醒', async () => {
      await failing(); answer = { status: 200 }
      const saved = watch.set(key, 'https://new.example.com', true); await to(60)
      expect(await saved).toEqual({ state: 'ok' })
      expect(reminded).toEqual([])
      expect((await watch.view(key)).outage).toBeUndefined()
    })
  })

  it('代理软件没开：写清原因，不提醒', async () => {
    await open(); answer = { error: 'net::ERR_PROXY_CONNECTION_FAILED' }; await to(60)
    expect(reminded).toEqual([])
    expect((await watch.view(key)).last).toMatchObject({ state: 'unknown', why: '这台电脑的代理连不上' })
  })
})
