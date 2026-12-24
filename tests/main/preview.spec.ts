import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { dependenciesReady, detectPreview, packageManager, previewDetail, previewEnvironment } from '../../src/main/preview-project.ts'
import { captureRect } from '../../src/main/preview.ts'
import { ownedListeners, previewUrls, staticFile, staticSite } from '../../src/main/preview-web.ts'
import { loopbackHtml } from '../../src/main/autoloop.ts'
import { previewFrames, previewHeaders, previewRequest, secureSession } from '../../src/main/preview-frame.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'
import inventory from '../../scripts/preview-ipc.json'

let home: string, dir: string
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'preview-')))
  dir = join(home, '项目')
  await mkdir(dir)
})
afterEach(async () => { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

it('只认明确的入口和唯一子项目，不运行脚本', async () => {
  await writeFile(join(dir, 'other.py'), '')
  expect(await detectPreview(dir)).toBeNull()
  await rm(join(dir, 'other.py'))
  await writeFile(join(dir, 'main.py'), '')
  expect(await detectPreview(home)).toMatchObject({ dir, kind: 'script', command: { binary: 'python3' } })
  const second = join(home, '另一个')
  await mkdir(second)
  await writeFile(join(second, 'index.html'), '')
  expect(await detectPreview(home)).toBeNull()
  expect(await detectPreview(second)).toEqual({ dir: second, root: second, kind: 'web' })
  const pkg = (scripts: object) => writeFile(join(dir, 'package.json'), JSON.stringify({ scripts, packageManager: 'yarn@4' }))
  await pkg({ build: 'vite build' })
  expect(await detectPreview(dir)).toBeNull()
  await pkg({ dev: 'vite', start: 'exit 1' })
  expect(await detectPreview(dir)).toMatchObject({ kind: 'web', command: { binary: 'yarn', args: ['run', 'dev'] } })
  await pkg({ start: 'electron .' })
  expect((await detectPreview(dir))?.kind).toBe('app')
  await pkg({ generate: 'node generate.js' })
  expect((await detectPreview(dir))?.kind).toBe('script')
})
it.each([['pnpm-lock.yaml', 'pnpm'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm']])('按 %s 选工具', (lock, binary) => {
  expect(packageManager(undefined, new Set([lock]))).toBe(binary)
  expect(packageManager('npm@11', new Set([lock]))).toBe('npm')
})
it('子进程只带登录环境，错误只保留脱敏尾段', () => {
  const env = previewEnvironment({ PATH: '/bin', OPENAI_API_KEY: 'secret', AGENT_MONITOR_HOME: 'here', ANTHROPIC_AUTH_TOKEN: 'secret' })
  expect(env.PATH).toBe('/bin')
  expect(JSON.stringify(env)).not.toMatch(/secret|here/u)
  const detail = previewDetail('错'.repeat(5000) + home + '/src sk-test123 Bearer secret OPENAI_API_KEY=private', home)
  expect(detail.length).toBe(4000)
  expect(detail).toContain('~/src')
  expect(detail).not.toMatch(/test123|secret|private/u)
})
it('子项目使用群目录提升的依赖，不越过群目录', async () => {
  const sub = join(dir, 'web')
  await mkdir(sub)
  await writeFile(join(sub, 'package.json'), JSON.stringify({ scripts: { dev: 'next dev' }, dependencies: { next: '*' } }))
  await mkdir(join(home, 'node_modules'))
  const project = (await detectPreview(dir))!
  expect(project).toMatchObject({ dir: sub, root: dir })
  expect(await dependenciesReady(project)).toBe(false)
  await mkdir(join(dir, 'node_modules'))
  expect(await dependenciesReady(project)).toBe(true)
  await writeFile(join(sub, 'main.js'), '')
  await writeFile(join(sub, 'package.json'), JSON.stringify({ main: 'main.js', devDependencies: { electron: '*' } }))
  expect((await detectPreview(dir))?.command?.binary).toBe(join(dir, 'node_modules/.bin/electron'))
})
it.each(['*', '0.0.0.0', '[::]', '127.0.0.1', '[::1]'])('监听 %s 时保留 localhost 和页面路径，无输出也先试 localhost', host => {
  const listeners = ownedListeners(33, 'p34\ng33\nf5\nn' + host + ':3000')
  const path = 'http://localhost:3000/app/?a=1#details'
  expect(previewUrls('http://127.0.0.1:3000/ ' + path, listeners)).toEqual([path, 'http://localhost:3000/'])
  const urls = previewUrls('', listeners)
  expect(urls[0]).toBe('http://localhost:3000/')
  for (const url of urls) expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(url).hostname)
})
it('只认本组独占端口，跨地址、不同顺序、未知组和多进程监听都核对', () => {
  const listeners = ownedListeners(33, [
    'p55', 'g55', 'n[::1]:3010', 'p33', 'g33', 'n*:3000', 'n127.0.0.1:3010', 'n[::]:3020', 'n*:3030',
    'p34', 'g33', 'n[::1]:3000', 'n192.168.1.1:3040', 'p88', 'n*:3030', 'p99', 'g99', 'n192.168.1.2:3020',
  ].join('\n'))
  expect([...listeners.keys()]).toEqual([3000, 3040])
  const urls = previewUrls('http://localhost:3010/ http://localhost:3020/ http://0.0.0.0:3000/shop', listeners)
  expect(urls).toEqual(['http://localhost:3000/shop', 'http://localhost:3000/'])
  expect(previewUrls('http://127.0.0.1:3000/path', listeners)[0]).toBe('http://127.0.0.1:3000/path')
})
it('静态文件拒绝隐藏路径、目录穿越、文件和目录链接', async () => {
  await writeFile(join(dir, 'index.html'), '内容')
  await writeFile(join(dir, '.env'), '秘密')
  await writeFile(join(home, 'outside'), '外面')
  await symlink(home, join(dir, 'link'))
  await symlink(join(home, 'outside'), join(dir, 'file'))
  for (const url of ['/../outside', '/%2e%2e%2Foutside', '/link/outside', '/file', '/.env', '/%2Eenv', '/%00']) {
    await expect(staticFile(dir, url)).rejects.toThrow()
  }
  const { handle, type } = await staticFile(dir, '/?version=1')
  expect(type).toBe('text/html')
  expect(await handle.readFile('utf8')).toBe('内容')
  await handle.close()
})
it('真实静态服务只读并返回网页', async context => {
  await writeFile(join(dir, 'index.html'), '内容')
  const site = await staticSite(dir).catch(error => {
    if (error.code === 'EPERM') context.skip('沙箱禁止监听回环端口')
    throw error
  })
  try {
    expect(await loopbackHtml(site.url, new AbortController().signal)).toBe(true)
    expect((await fetch(site.url, { method: 'POST' })).status).toBe(403)
  } finally { await site.close() }
})
const renderer = 'file:///renderer.html', origin = 'http://localhost:3232'
const main = { url: renderer }, child = { parent: main, url: origin + '/start' }
function allow(url: string, resourceType = 'image', frame: unknown = child, initiatorOrigin?: string) {
  return previewRequest({ frame, resourceType, url, initiatorOrigin } as any, main as any, renderer,
    (value, port) => value === origin && (port === undefined || [3232, 4040].includes(port)))
}
it.each([
  ['https://cdn.test/a.js', 'script', true],
  ['http://api.test/', 'xhr', true],
  ['https://api.test/', 'xhr', true],
  ['ws://api.test/', 'webSocket', true],
  ['wss://api.test/', 'webSocket', true],
  ['https://api.test/', 'other', true],
  ['https://api.test/', 'ping', true],
  ['http://172.32.0.1/', 'xhr', true],
  ['http://[2001:db8::1]/', 'xhr', true],
  ['https://localhost.example.org:3350/', 'xhr', true],
  ['ws://localhost:3232/', 'webSocket', true],
  ['wss://[::1]:4040/', 'webSocket', true],
  ['http://127.0.0.1:4040/', 'xhr', true],
  ['http://127.0.0.1:3350/', 'xhr', false],
  ['http://localhost/', 'image', false],
  ['https://localhost/', 'xhr', false],
  ['http://localhost:4040/', 'subFrame', false],
  ['https://else.test/', 'subFrame', false],
  [origin + '/page', 'subFrame', true],
  [origin, 'mainFrame', false],
  ['file:///local', 'other', false],
] as const)('预览请求 %s（%s）放行=%s', (url, type, expected) => {
  expect(allow(url, type)).toBe(expected)
})
it.each([
  'localhost', 'LOCALHOST.', 'dev.localhost', 'a.b.localhost.', '127.0.0.1', '127.1', '127.0.0.2', '2130706433',
  '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.1.1', '100.64.1.2',
  '[::]', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:c0a8:1]', '[fe80::1]', '[febf::2]', '[fc00::1]', '[fdff::1]',
])('本机和内网 %s 只放行当前预览进程组的端口', host => {
  expect(allow('https://' + host + ':4040/api', 'xhr')).toBe(true)
  expect(allow('http://' + host + ':3350/api', 'xhr')).toBe(false)
  expect(allow('ws://' + host + ':3350/socket', 'webSocket')).toBe(false)
})
it('同一请求跳转到别的本机端口时逐跳拦截', () => {
  const request = { id: 1, frame: child, resourceType: 'xhr', initiatorOrigin: origin }
  const check = (url: string) => previewRequest({ ...request, url } as any, main as any, renderer,
    (value, port) => value === origin && (port === undefined || port === 3232))
  expect(check('https://external.test/start')).toBe(true)
  expect(check('https://other.test/redirect')).toBe(true)
  expect(check('http://127.0.0.1:3350/')).toBe(false)
})
it('只放行受信主窗口的直属预览，主框架、其他来源、孙框架都拦截', () => {
  expect(allow(origin, 'subFrame', { parent: main, url: 'about:blank' }, 'file://')).toBe(true)
  expect(allow(origin, 'xhr', main)).toBe(false)
  expect(allow('https://api.test/', 'xhr', main)).toBe(false)
  expect(allow(origin, 'xhr', { parent: child, url: origin })).toBe(false)
  expect(allow(origin, 'xhr', { parent: main, url: 'http://127.0.0.1:3232' })).toBe(false)
  expect(allow(origin, 'xhr', child, 'file://')).toBe(false)
  expect(allow(origin, 'xhr', { parent: { url: 'file:///other.html' }, url: origin })).toBe(false)
})
it('只清嵌入限制，网页拿不到权限、设备和下载，监控台自己仍能复制', () => {
  expect(previewHeaders({ 'x-FRAME-options': ['DENY'], 'Content-Security-Policy': ["default-src 'self'; FRAME-ANCESTORS 'none'; script-src 'none'"], Other: ['保持'] }))
    .toEqual({ 'Content-Security-Policy': ["default-src 'self'; script-src 'none'"], Other: ['保持'] })
  const session = { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
    on: vi.fn(), webRequest: { onHeadersReceived: vi.fn() } }
  secureSession(session as any, () => true)
  const headers = vi.fn()
  session.webRequest.onHeadersReceived.mock.calls[0]![0]({ resourceType: 'subFrame' }, headers)
  expect(headers).toHaveBeenCalledWith({ responseHeaders: {
    'Content-Security-Policy': ['sandbox allow-scripts allow-same-origin allow-forms allow-modals'],
  } })
  const reply = vi.fn(), preventDefault = vi.fn()
  session.setPermissionRequestHandler.mock.calls[0]![0]({}, 'media', reply, { isMainFrame: true })
  expect(reply).toHaveBeenCalledWith(false)
  const check = session.setPermissionCheckHandler.mock.calls[0]![0]
  expect([true, false].map(isMainFrame => check(null, 'clipboard-sanitized-write', '', { isMainFrame }))).toEqual([true, false])
  expect(check(null, 'clipboard-read', '', { isMainFrame: true })).toBe(false)
  expect(session.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false)
  session.on.mock.calls[0]![1]({ preventDefault })
  expect(preventDefault).toHaveBeenCalled()
})
it('截图只接受完整落在内容区里的有限坐标', () => {
  const rect = { x: 0, y: 0, width: 50, height: 50 }
  expect(captureRect(rect, 100, 100, 2)?.width).toBe(100)
  for (const change of [{ x: NaN }, { y: -1 }, { width: 51 }, { height: Infinity }, { width: 0 }]) {
    expect(captureRect({ ...rect, ...change }, 100, 100, 2)).toBeNull()
  }
})
it('真实打包的预加载桥拒绝所有来自子框架的预览调用，不接受路径或命令', async () => {
  const copy = join(home, '副本')
  await mkdir(copy)
  await mkdir(join(home, 'groups'))
  await writeFile(join(dir, 'index.html'), '')
  await writeFile(join(copy, 'main.py'), '')
  await writeFile(join(home, 'groups/groups.json'), JSON.stringify({
    group: { dir, models: {}, added: '项目' },
    thing: { dir: copy, thing: { parent: 'group', copy, title: '副本', state: 'open', openedAt: 1 } },
    closed: { dir: copy, thing: { parent: 'group', copy, title: '副本', state: 'merged', openedAt: 1 } },
  }))
  const host = await standaloneFixture(home)
  try {
    const bridge = host.bridge.dispatch!.previews!
    const handler = host.handlers.get('monitor:' + inventory.request)!
    const event = { ...host.event, senderFrame: { url: host.event.senderFrame.url, parent: host.event.senderFrame } }
    for (const action of inventory.actions) expect(await handler(event, action, 'group')).toBeNull()
    expect(await handler(host.event, 'preview-start', 'group', 'npm run foo')).toBeNull()
    expect(await bridge.read('dir:' + dir)).toBeNull()
    expect(await bridge.read('group')).toEqual({ kind: 'web', state: 'idle' })
    expect(await bridge.read('thing')).toEqual({ kind: 'script', state: 'idle' })
    expect(await bridge.read('closed')).toBeNull()
    const change = vi.fn(), off = bridge.onChange(change)
    host.window.webContents.send('monitor:changed', undefined, 'group')
    off()
    host.window.webContents.send('monitor:changed', undefined, 'group')
    expect(change).toHaveBeenCalledExactlyOnceWith('group')
  } finally { host.dispose() }
})
it('每次载入只注入正在运行的直属预览，禁止跨站和顶层跳转', () => {
  const renderer = 'file:///renderer.html'
  const contents = Object.assign(new EventEmitter(), { mainFrame: { url: renderer } })
  const child = { parent: contents.mainFrame, url: 'http://127.0.0.1:8080/', executeJavaScript: vi.fn(async () => {}) }
  const lookup = vi.fn(() => child)
  previewFrames(contents as any, renderer, origin => origin === 'http://127.0.0.1:8080', lookup as any)
  contents.emit('did-frame-finish-load', {}, true, 1, 1)
  for (let i = 0; i < 2; i++) contents.emit('did-frame-finish-load', {}, false, 2, 3)
  expect(lookup).toHaveBeenCalledWith(2, 3)
  const preventDefault = vi.fn()
  contents.emit('will-frame-navigate', { isMainFrame: true, initiator: child, url: renderer, preventDefault })
  contents.emit('will-frame-navigate', { isMainFrame: false, frame: child, url: 'https://external.test', preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(2)
  child.url = 'https://external.test/'
  contents.emit('did-frame-finish-load', {}, false, 2, 3)
  expect(child.executeJavaScript).toHaveBeenCalledTimes(2)
})
