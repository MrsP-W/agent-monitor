import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Previews } from '../../src/main/preview.ts'
import { sameLeader, stopGroup } from '../../src/main/preview-process.ts'
import { findPage, groupListeners, staticSite } from '../../src/main/preview-web.ts'

// 外层沙箱不许 ps 和监听端口，进程、信号、输出和文件均走真实系统调用。
vi.mock('../../src/main/preview-process.ts', async original => ({
  ...await original<typeof import('../../src/main/preview-process.ts')>(),
  rememberGroup: vi.fn(async () => undefined),
}))
vi.mock('../../src/main/preview-web.ts', () => ({ findPage: vi.fn(), groupListeners: vi.fn(), staticSite: vi.fn() }))

let home: string, dir: string, previews: Previews
const openPath = vi.fn(async () => '')
const showItemInFolder = vi.fn()
const frames: { url: string }[] = []
const resize = vi.fn(() => ({ toPNG: () => Buffer.from('小图') }))
const capturePage = vi.fn(async () => ({ isEmpty: () => false, toPNG() {
  const png = Buffer.alloc(24)
  png.writeUInt32BE(2000, 16)
  png.writeUInt32BE(1000, 20)
  return png
} }))
beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(groupListeners).mockResolvedValue(new Map([[5231, new Set(['localhost'])]]))
  frames.length = 0
  home = await realpath(await mkdtemp(join(tmpdir(), 'preview-jobs-')))
  dir = join(home, '项目')
  await mkdir(dir)
  previews = new Previews({ home, imageFromPng: () => ({ resize } as any), store: join(home, '进程'), openPath, showItemInFolder,
    directory: async key => key === '未知' ? null : dir,
    environment: async () => ({ HOME: home, PATH: home + ':' + dirname(process.execPath) + ':/usr/bin:/bin' }),
    window: () => ({ isDestroyed: () => false, getContentSize: () => [1000, 500],
      webContents: { mainFrame: { frames }, capturePage, getZoomFactor: () => 1 } }) as any,
  })
})
afterEach(async () => {
  vi.useRealTimers()
  await previews.shutdown()
  await rm(home, { recursive: true, force: true })
})

async function project(code: string, name = 'dev', dependencies = {}) {
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { [name]: 'node server.js' }, dependencies }))
  await writeFile(join(home, 'npm'), '#!/usr/bin/env node\n' + code, { mode: 0o700 })
}
async function state(expected: object, key = '群') {
  await vi.waitFor(async () => expect(await previews.read(key)).toMatchObject(expected), { timeout: 15_000 })
}
it('缺少依赖直接说明，拒绝未知群', async () => {
  await project('process.exit(7)', 'dev', { vite: '*' })
  expect(await previews.start('未知')).toBe(false)
  await previews.start('群')
  await state({ state: 'failed', why: 'missing' })
})
it.each([['EADDRINUSE', 'port'], ['boom', 'crash'], ['MODULE_NOT_FOUND', 'missing']])('启动报错 %s', async (reason, why) => {
  await project("console.error('" + reason + " sk-demo123 ' + process.env.HOME); process.exitCode = 1")
  await previews.start('群')
  await state({ state: 'failed', why })
  expect(JSON.stringify(await previews.read('群'))).not.toContain(home)
  expect(JSON.stringify(await previews.read('群'))).not.toContain('demo123')
})
it('一次性脚本保留输出，按序号打开结果，文件被替换后不再打开', async () => {
  await project("require('node:fs').writeFileSync('result.txt','结果'); console.log('完成')", 'run')
  await previews.start('群')
  await state({ state: 'idle', output: { text: '完成', files: ['result.txt'] } })
  expect(await previews.openFile('群', 0)).toBe(true)
  expect(openPath).toHaveBeenCalledWith(join(dir, 'result.txt'))
  await writeFile(join(dir, 'result.txt'), '已替换')
  expect(await previews.openFile('群', 0)).toBe(false)
  expect(await previews.openFile('群', -1)).toBe(false)
})
it('脚本生成的可执行文件、脚本和安装包只在访达里指出来，文档和图片照常打开', async () => {
  const run = ['安装.command', '处理.py', '处理.sh', '安装包.pkg', '镜像.dmg', '没有后缀', '网址.webloc', '小程序.app', '打包.zip', '运行.log', '数据.json'], view = ['报告.PDF', '截图.png']
  await project(`for (const name of ${JSON.stringify([...run, ...view])}) require('node:fs').writeFileSync(name, '#!/bin/sh', { mode: 0o755 })`, 'run')
  await previews.start('群')
  await state({ state: 'idle', output: { files: expect.arrayContaining([...run, ...view]) } })
  const files = (await previews.read('群'))!.output!.files
  for (const name of [...run, ...view]) expect(await previews.openFile('群', files.indexOf(name)), name).toBe(true)
  expect(openPath.mock.calls).toEqual(view.map(name => [join(dir, name)]))
  expect(showItemInFolder.mock.calls).toEqual(run.map(name => [join(dir, name)]))
})
it('重复启动只有一个进程，停止后进程组和允许访问的地址同时消失', async () => {
  await project("require('node:fs').appendFileSync('started',String(process.pid)+'\\n'); setInterval(()=>{},1000)")
  const url = 'http://localhost:5231/'
  vi.mocked(findPage).mockResolvedValue(url)
  const change = vi.fn()
  previews.onChange(change)
  await Promise.all([previews.start('群'), previews.start('群')])
  await state({ state: 'running', url })
  expect(change.mock.calls.length).toBeGreaterThanOrEqual(4)
  const origin = new URL(url).origin
  expect(previews.running(origin)).toBe(true)
  expect(previews.running('http://127.0.0.1:5231')).toBe(false)
  const area = { x: 0, y: 0, width: 640, height: 480 }
  frames.push({ url: 'http://127.0.0.1:5231/' })
  expect(await previews.capture('群', area)).toBeNull()
  frames[0]!.url = url + 'details'
  expect(await previews.capture('群', area)).toEqual(Buffer.from('小图'))
  const reads = vi.mocked(groupListeners).mock.calls.length
  for (let i = 0; i < 50; i++) expect(previews.running(origin, 9000)).toBe(false)
  expect(groupListeners).toHaveBeenCalledTimes(reads)
  vi.mocked(groupListeners).mockResolvedValue(new Map([[5231, new Set(['localhost'])], [9000, new Set(['localhost'])]]))
  await vi.waitFor(() => expect(previews.running(origin, 9000)).toBe(true), { timeout: 3000 })
  vi.mocked(groupListeners).mockResolvedValue(new Map([[5231, new Set(['localhost'])]]))
  await vi.waitFor(() => expect(previews.running(origin, 9000)).toBe(false), { timeout: 3000 })
  expect(previews.running(origin)).toBe(true)
  vi.mocked(groupListeners).mockResolvedValue(new Map())
  await vi.waitFor(() => expect(previews.running(origin)).toBe(false), { timeout: 3000 })
  expect(await previews.capture('群', area)).toBeNull()
  await vi.waitFor(() => readFile(join(dir, 'started')), { timeout: 6000 })
  const pid = Number(await readFile(join(dir, 'started'), 'utf8'))
  expect(pid).toBeGreaterThan(1)
  expect(await previews.stop('群')).toBe(true)
  expect(() => process.kill(-pid, 0)).toThrow()
  expect(previews.running(new URL(url).origin)).toBe(false)
  await state({ state: 'idle' })
})
it('等待页面满 60 秒超时并收掉进程', async () => {
  await project('setInterval(()=>{},1000)')
  vi.mocked(findPage).mockResolvedValue(undefined)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await previews.start('群')
  await vi.waitFor(async () => expect(await previews.read('群')).toMatchObject({ state: 'starting', step: 'open' }))
  await vi.advanceTimersByTimeAsync(60_000)
  vi.useRealTimers()
  await state({ state: 'failed', why: 'timeout' })
})
it('三个位置满后保留正在看的页面，关掉其余最早一份，截图核对窗口再缩小', async () => {
  await writeFile(join(dir, 'index.html'), '内容')
  const close = [vi.fn(), vi.fn(), vi.fn(), vi.fn()]
  for (let i = 0; i < 4; i++) {
    const url = 'http://127.0.0.1:' + (3200 + i) + '/'
    vi.mocked(staticSite).mockResolvedValueOnce({ url, close: close[i]! })
    await previews.start(String(i))
    await state({ state: 'running' }, String(i))
    if (!i) frames.push({ url })
  }
  expect(previews.count).toBe(3)
  expect(previews.running('http://127.0.0.1:3200', 3200)).toBe(true)
  expect(previews.running('http://127.0.0.1:3200', 3202)).toBe(false)
  expect(close[0]).not.toHaveBeenCalled()
  expect(close[1]).toHaveBeenCalledOnce()
  const area = { x: 0, y: 0, width: 640, height: 480 }
  expect(await previews.capture('1', area)).toBeNull()
  expect(await previews.capture('2', area)).toBeNull()
  expect(await previews.capture('0', { ...area, x: NaN })).toBeNull()
  expect(await previews.capture('0', area)).toEqual(Buffer.from('小图'))
  expect(resize).toHaveBeenCalledWith({ width: 1600 })
  expect(capturePage).toHaveBeenCalledOnce()
})
it('孤儿必须匹配组长、进程号和启动时间', () => {
  const record = { pid: 53, stamp: '昨天' }
  expect(sameLeader(record, 53, '昨天')).toBe(true)
  expect(sameLeader(record, 54, '昨天')).toBe(false)
  expect(sameLeader(record, 53, '今天')).toBe(false)
  expect(sameLeader(record, 53, undefined)).toBe(false)
  expect(sameLeader({ pid: 1, stamp: '昨天' }, 1, '昨天')).toBe(false)
})
it('组长先退出，忽略终止信号的孙进程两秒后也被清理', async () => {
  const child = spawn(process.execPath, ['-e', `
    require('node:child_process').spawn(process.execPath, ['-e',
      "process.on('SIGTERM',()=>{}); console.log(process.pid); setInterval(()=>{},1000)"], {stdio:'inherit'})
  `], { detached: true, env: { HOME: home } })
  try {
    const pid = Number((await once(child.stdout!, 'data'))[0])
    await stopGroup(child.pid!)
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  } finally { try { process.kill(-child.pid!, 'SIGKILL') } catch {} }
})
it('停止准备中的预览后不再派生进程，退出后也不能重新打开', async () => {
  await project("require('node:fs').writeFileSync('unexpected','不该运行')")
  const opening = previews.start('群')
  await previews.stop('群')
  await opening
  expect(previews.count).toBe(0)
  await expect(readFile(join(dir, 'unexpected'))).rejects.toMatchObject({ code: 'ENOENT' })
  await previews.shutdown()
  expect(await previews.start('群')).toBe(false)
})
it('桌面应用启动后不用等端口，退出监控台时自动关闭', async () => {
  await project("setInterval(()=>{},1000)", 'start')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'electron .' } }))
  await previews.start('群')
  await state({ state: 'running', kind: 'app' })
  expect(findPage).not.toHaveBeenCalled()
  await previews.shutdown()
  expect(previews.count).toBe(0)
  await state({ state: 'idle', kind: 'app' })
})
