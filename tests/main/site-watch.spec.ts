import { expect, it, vi } from 'vitest'
import { judge, settle, type Answer } from '../../src/main/site-watch.ts'
import type { Patrol } from '../../src/main/project-store.ts'

vi.mock('electron', () => ({ net: {} }))

const url = 'https://books.example.com/a', min = 60_000, t0 = new Date(2026, 0, 5, 10, 0).getTime()

it.each<[string, Answer, 'ok' | 'down' | 'unknown', string?]>([
  ['正常', { status: 200 }, 'ok'], ['没有内容', { status: 204 }, 'ok'], ['没变过', { status: 304 }, 'ok'], ['要登录', { status: 401 }, 'ok'],
  ['跳到同一个网站', { status: 302, to: 'https://books.example.com/login' }, 'ok'],
  // 不跟着跳转，真正的网站挂了也看不出来：打得开照写，另外告诉他该填哪个。
  ['只多了 www', { status: 301, to: 'https://www.books.example.com/a' }, 'ok', '会转到 https://www.books.example.com 开头的网址，填那个才看得准'],
  ['换了端口', { status: 302, to: 'https://books.example.com:8443/a' }, 'ok', '会转到 https://books.example.com:8443 开头的网址，填那个才看得准'],
  ['不再加密', { status: 302, to: 'http://books.example.com/a' }, 'ok', '会转到 http://books.example.com 开头的网址，填那个才看得准'],
  ['跳到别的网站', { status: 302, to: 'https://parked.example.net/' }, 'ok', '转到了另一个网址'],
  ['不让看', { status: 403 }, 'down', '网站不让访问（403）'], ['没有这一页', { status: 404 }, 'down', '网站上没有这个页面（404）'],
  ['自己出错', { status: 500 }, 'down', '网站自己出错了（500）'], ['忙不过来', { status: 503 }, 'down', '网站自己出错了（503）'],
  ['不回应', 'silent', 'down', '等了 15 秒没有回应'],
  ['找不到地址', { error: 'net::ERR_NAME_NOT_RESOLVED' }, 'down', '找不到这个网址'],
  ['证书不对', { error: 'net::ERR_CERT_DATE_INVALID' }, 'down', '网站的安全证书有问题'], ['加密连不上', { error: 'net::ERR_SSL_PROTOCOL_ERROR' }, 'down', '网站的安全证书有问题'],
  ['连上就断', { error: 'net::ERR_EMPTY_RESPONSE' }, 'down', '连不上网站'], ['拒绝连接', { error: 'net::ERR_CONNECTION_REFUSED' }, 'down', '连不上网站'],
  // 这几种说的是这台电脑，不是网站。
  ['断网', { error: 'net::ERR_INTERNET_DISCONNECTED' }, 'unknown'], ['刚换了网络', { error: 'net::ERR_NETWORK_CHANGED' }, 'unknown'], ['查到一半休眠', { error: 'net::ERR_NETWORK_IO_SUSPENDED' }, 'unknown'],
  ['代理软件没开', { error: 'net::ERR_PROXY_CONNECTION_FAILED' }, 'unknown', '这台电脑的代理连不上'], ['代理的证书不对', { error: 'net::ERR_PROXY_CERTIFICATE_INVALID' }, 'unknown', '这台电脑的代理连不上'],
  ['规定要走的代理用不了', { error: 'net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED' }, 'unknown', '这台电脑的代理连不上'],
  ['代理要登录', { status: 407 }, 'unknown', '这台电脑的代理要先登录'],
  // 代理好好的、网站挂了，也是这两种报错：算没查成就永远不会提醒。
  ['代理没连上网站', { error: 'net::ERR_TUNNEL_CONNECTION_FAILED' }, 'down', '经过这台电脑的代理连不上网站'], ['另一种代理没连上网站', { error: 'net::ERR_SOCKS_CONNECTION_FAILED' }, 'down', '经过这台电脑的代理连不上网站'],
  // 没碰到网站，不能算打得开。
  ['只能加密访问', { status: 307, to: 'https://books.example.com/a', own: true }, 'unknown', '网址要改成 https:// 开头才能查'],
])('%s', (_name, answer, state, why) => {
  expect(judge(answer, url)).toEqual({ state, ...(why && { why }) })
})

it('http 转到 https 的，说清楚填哪个；登录页这种还在原处的不用说', () => {
  expect(judge({ status: 301, to: 'https://books.example.com/a?from=1' }, 'http://books.example.com/a')).toEqual({ state: 'ok', why: '会转到 https://books.example.com 开头的网址，填那个才看得准' })
  expect(judge({ status: 302, to: 'http://books.example.com/login' }, 'http://books.example.com:80/a')).toEqual({ state: 'ok' })
})

const fresh = (): Patrol => ({ version: 1, gaps: [], log: [] })
const ok = { state: 'ok' } as const, down = { state: 'down', why: '连不上网站' } as const, unknown = { state: 'unknown' } as const

it('偶尔失败一次不算；隔一分钟还不行才算一次，从第一次失败算起，一直不好也只报一次', () => {
  const patrol = fresh()
  expect(settle(patrol, ok, t0)).toBeUndefined()
  expect(settle(patrol, down, t0 + 10 * min)).toBeUndefined()
  expect(patrol.outage).toBeUndefined()
  expect(settle(patrol, ok, t0 + 11 * min)).toBeUndefined()
  expect(settle(patrol, down, t0 + 21 * min)).toBeUndefined()
  // 不到一分钟，他自己又点了一次：不算第二次，原定的那次照旧。
  expect(settle(patrol, down, t0 + 21 * min + 20_000)).toBeUndefined()
  expect(patrol.last!.at).toBe(t0 + 21 * min)
  expect(settle(patrol, down, t0 + 22 * min)).toEqual({ kind: 'down', why: '连不上网站' })
  const { id } = patrol.outage!
  expect(patrol.outage).toEqual({ id: expect.stringMatching(/^[\w-]{36}$/u), since: t0 + 21 * min, told: t0 + 22 * min })
  for (let i = 1; i <= 100; i++) expect(settle(patrol, down, t0 + (22 + i * 10) * min)).toBeUndefined()
  expect(patrol.outage!.id).toBe(id)
  expect(patrol.log).toEqual([{ at: t0, state: 'ok' }, { at: t0 + 21 * min, state: 'down', why: '连不上网站' }])
})

it('好了就了结，再坏是新的一次', () => {
  const patrol = fresh()
  settle(patrol, down, t0); settle(patrol, down, t0 + min)
  const first = patrol.outage!.id
  expect(settle(patrol, ok, t0 + 11 * min)).toEqual({ kind: 'up', since: t0, until: t0 + 11 * min, gaps: [] })
  expect(patrol.outage).toBeUndefined()
  settle(patrol, down, t0 + 21 * min); settle(patrol, down, t0 + 22 * min)
  expect(patrol.outage!.id).not.toBe(first)
})

it('离上次检查超过 25 分钟记一段没查，不当作正常也不当作打不开', () => {
  const patrol = fresh()
  settle(patrol, ok, t0); settle(patrol, ok, t0 + 25 * min)
  expect(patrol.gaps).toEqual([])
  settle(patrol, ok, t0 + 51 * min)
  expect(patrol.gaps).toEqual([{ from: t0 + 25 * min, to: t0 + 51 * min }])
  // 隔了这么久才失败的，前一次失败不能算数。
  settle(patrol, down, t0 + 61 * min)
  expect(settle(patrol, down, t0 + 100 * min)).toBeUndefined()
  expect(patrol.outage).toBeUndefined()
})

it('断网期间写没查成；连上以后，从断网前最后一次看成的时候起算没查', () => {
  const patrol = fresh()
  settle(patrol, ok, t0)
  for (const at of [10, 20, 30, 40]) expect(settle(patrol, unknown, t0 + at * min)).toBeUndefined()
  expect(patrol.last).toMatchObject({ at: t0 + 40 * min, state: 'unknown' })
  settle(patrol, ok, t0 + 50 * min)
  expect(patrol.gaps).toEqual([{ from: t0, to: t0 + 50 * min }])
})

it('刚失败一次就断网或休眠，回来再失败也只算第一次', () => {
  const offline = fresh()
  settle(offline, down, t0); settle(offline, unknown, t0 + min)
  expect(settle(offline, down, t0 + 11 * min)).toBeUndefined()
  const slept = fresh()
  settle(slept, down, t0)
  expect(settle(slept, down, t0 + 5 * min, true)).toBeUndefined()
  expect(settle(slept, down, t0 + 6 * min)).toMatchObject({ kind: 'down' })
  expect(slept.outage!.since).toBe(t0 + 5 * min)
})

it('打不开的时候休眠过，恢复时把没查的那段说出来', () => {
  const patrol = fresh()
  settle(patrol, down, t0); settle(patrol, down, t0 + min)
  settle(patrol, down, t0 + 60 * min, true)
  expect(patrol.outage!.since).toBe(t0)
  expect(settle(patrol, ok, t0 + 70 * min)).toEqual({ kind: 'up', since: t0, until: t0 + 70 * min, gaps: [{ from: t0 + min, to: t0 + 60 * min }] })
})

it('电脑的时间往回调过：这次当第一次看，说不通的几段不留，正在报的那次改从现在算起', () => {
  const patrol = fresh()
  settle(patrol, down, t0); settle(patrol, down, t0 + min); settle(patrol, down, t0 + 60 * min)
  const { id } = patrol.outage!, back = t0 - 120 * min
  expect(settle(patrol, down, back)).toBeUndefined()
  expect(patrol).toMatchObject({ last: { at: back, state: 'down' }, outage: { id, since: back }, gaps: [] })
  expect(settle(patrol, ok, back + 10 * min)).toEqual({ kind: 'up', since: back, until: back + 10 * min, gaps: [] })
  settle(patrol, down, back + 20 * min)
  expect(settle(patrol, down, back + 5 * min)).toBeUndefined()
  expect(settle(patrol, down, back + 6 * min)).toMatchObject({ kind: 'down' })
  expect(patrol.outage!.since).toBe(back + 5 * min)
})
