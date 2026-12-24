import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as grants from '../../src/main/codex-home-grant.ts'
import { registerMonitorSettings } from '../../src/main/monitor-tray.ts'

const host = vi.hoisted(() => ({ home: '', select: vi.fn(), handle: vi.fn() }))
vi.mock('electron', () => ({
  app: {
    getPath: () => host.home, getVersion: () => '5.22.4',
    getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: false, status: 'not-registered' }),
    setLoginItemSettings: vi.fn(),
  },
  ipcMain: { handle: host.handle }, dialog: { showOpenDialog: host.select },
}))
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => host.home }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, statSync: vi.fn(fs.statSync), realpathSync: vi.fn(fs.realpathSync), renameSync: vi.fn(fs.renameSync) }
})
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, stat: vi.fn(fs.stat), realpath: vi.fn(fs.realpath) }
})

beforeEach(() => {
  host.home = realpathSync(mkdtempSync(join(tmpdir(), 'grant-settings-')))
  host.handle.mockClear()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  rmSync(host.home, { recursive: true, force: true })
})

const file = () => join(host.home, 'monitor-codex-homes.json')
function oldGrant(name: string) {
  const path = join(host.home, name)
  mkdirSync(join(path, 'sessions'), { recursive: true })
  const { volume, ...old } = grants.pinCodexHome(path)
  return old
}
function settings() {
  const changed = vi.fn(), switched = vi.fn()
  const state = registerMonitorSettings(() => true, () => undefined, changed, switched)
  const invoke = (...args: unknown[]) => host.handle.mock.calls.find(([key]) => key === 'monitor:settings')![1]({}, ...args)
  return { state, changed, switched, invoke }
}

it('开关关掉、打开都说一声，打开后才补得上关着时没做的事', async () => {
  const { state, switched, invoke } = settings()
  await invoke('claude', false)
  expect(state.disabled).toContain('claude')
  await invoke('claude', true)
  expect(switched.mock.calls).toEqual([['claude', false], ['claude', true]])
})

it.each(['已有授权'])('窗口创建前加载%s只读文件，不向目录发起同步或异步查询', mode => {
  const saved = oldGrant('记录')
  if (mode === '已有授权') writeFileSync(file(), JSON.stringify([saved]))
  if (mode === '旧版路径清单') writeFileSync(join(host.home, 'monitor-settings.json'), JSON.stringify({ disabled: [], extraHomes: [saved.path] }))
  const { state } = settings()
  const queries = [statSync, realpathSync, stat, realpath] as const
  for (const query of queries) vi.mocked(query).mockClear()
  state.loadCodexHomes()
  for (const query of queries) expect(query).not.toHaveBeenCalled()
})

it('首个目录超时后保留原授权，继续补写下一个，过期结果不能覆盖清单', async () => {
  const slow = oldGrant('无响应'), fast = oldGrant('可用')
  writeFileSync(file(), JSON.stringify([slow, fast]))
  const { state, changed } = settings()
  state.loadCodexHomes()
  const late = Promise.withResolvers<grants.CodexHomeGrant>()
  vi.spyOn(grants, 'pinCodexHomeAsync').mockImplementation(path =>
    path === slow.path ? late.promise : Promise.resolve({ ...fast, volume: '原卷' }))
  vi.useFakeTimers()
  const pending = state.refreshCodexHomes(() => true)
  expect(state.extraCodexHomes).toEqual([slow, fast])
  expect(changed).not.toHaveBeenCalled()
  await vi.runAllTimersAsync()
  await pending
  late.resolve({ ...slow, volume: '迟到的卷' })
  await late.promise
  const expected = [slow, { ...fast, volume: '原卷' }]
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual(expected)
  expect(state.extraCodexHomes).toEqual(expected)
  expect(changed).toHaveBeenCalledExactlyOnceWith([])
})

it('后台核验期间用户移除的目录不会被补写回来', async () => {
  const old = oldGrant('待移除')
  writeFileSync(file(), JSON.stringify([old]))
  const { state, invoke, changed } = settings()
  state.loadCodexHomes()
  const lookup = Promise.withResolvers<grants.CodexHomeGrant>()
  vi.spyOn(grants, 'pinCodexHomeAsync').mockReturnValue(lookup.promise)
  const pending = state.refreshCodexHomes(() => true)
  await invoke('removeCodexHome', old.path)
  lookup.resolve({ ...old, volume: '原卷' })
  await pending
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual([])
  expect(changed).toHaveBeenCalledExactlyOnceWith([old.path], [])
})

it('授权文件写回失败时，监控继续使用原记录', async () => {
  const old = oldGrant('只读设置')
  writeFileSync(file(), JSON.stringify([old]))
  const { state, changed } = settings()
  state.loadCodexHomes()
  vi.spyOn(grants, 'pinCodexHomeAsync').mockResolvedValue({ ...old, volume: '原卷' })
  vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error('授权文件只读') })
  await state.refreshCodexHomes(() => true)
  expect(state.extraCodexHomes).toEqual([old])
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual([old])
  expect(changed).not.toHaveBeenCalled()
})

it('重选同一路径时即使六段身份全等，也须先撤销不同卷的旧授权', async () => {
  const identity = oldGrant('已换卷')
  const old = { ...identity, volume: '旧卷' }, selected = { ...identity, volume: '新卷' }
  writeFileSync(file(), JSON.stringify([old]))
  const { state, changed, invoke } = settings()
  state.loadCodexHomes()
  vi.spyOn(grants, 'pinCodexHomeAsync').mockResolvedValue(selected)
  host.select.mockResolvedValue({ canceled: false, filePaths: [old.path] })
  await invoke('addCodexHome')
  expect(changed).toHaveBeenCalledExactlyOnceWith([old.path], [old.path])
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual([selected])
})

it('首次启动在窗口创建前同步登记默认额外目录，不另发变更', async () => {
  const path = join(host.home, '.config', 'codex')
  mkdirSync(join(path, 'sessions'), { recursive: true })
  const { state, changed } = settings()
  state.loadCodexHomes()
  // 首次启动在创建托盘和窗口前就同步登记，托盘首轮扫描自然只建静默基线，不需要再发变更。
  expect(state.extraCodexHomes.map(grant => grant.path)).toEqual([path])
  expect(changed).not.toHaveBeenCalled()
})
