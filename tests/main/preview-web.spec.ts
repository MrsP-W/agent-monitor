import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { request } from 'node:http'
import { findPage, ownedListeners } from '../../src/main/preview-web.ts'
import { loopbackHtml } from '../../src/main/autoloop.ts'

vi.mock('node:http', () => ({ request: vi.fn(), createServer: vi.fn() }))

const sent: URL[] = []
beforeEach(() => {
  sent.length = 0
  vi.mocked(request).mockImplementation((url, options, receive) => {
    sent.push(url as URL)
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200, destroy() {}, headers: { 'content-type': (url as URL).port === '3000' ? 'text/html' : 'application/json' },
    })
    const outgoing = Object.assign(new EventEmitter(), {
      end() {
        receive!(response as any)
        outgoing.emit('close')
      },
    })
    return outgoing as any
  })
})

it.each(['', 'http://localhost:3000/', 'http://[::]:3000/'])('通配监听探测使用 localhost 主机名并固定到回环，日志为 %s', async output => {
  const listeners = ownedListeners(44, 'p45\ng44\nn*:3000')
  expect(await findPage(listeners, output, new AbortController().signal)).toBe('http://localhost:3000/')
  expect(sent.map(url => url.host)).toEqual(['localhost:3000'])
  const options = vi.mocked(request).mock.lastCall![1]!
  const resolved = vi.fn()
  options.lookup!('localhost', { all: true }, resolved)
  expect(resolved).toHaveBeenCalledWith(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
})
it('共享端口不发探测，独占端口从多个服务中选择网页', async () => {
  const listeners = ownedListeners(44, 'p44\ng44\nn*:3000\nn[::1]:4000\nn127.0.0.1:5000\np60\ng60\nn[::1]:5000')
  const page = await findPage(listeners, 'http://localhost:5000/ http://localhost:4000/ http://localhost:3000/shop', new AbortController().signal)
  expect(page).toBe('http://localhost:3000/shop')
  expect(sent.map(url => url.port).sort()).toEqual(['3000', '4000'])
})
it('页面探测拒绝非本机地址', async () => {
  for (const url of ['http://0.0.0.0:3000/', 'http://[::]:3000/', 'http://localhost.example.org:3000/', 'http://192.168.1.1:3000/']) {
    expect(await loopbackHtml(url, new AbortController().signal)).toBe(false)
  }
  expect(sent).toHaveLength(0)
})
