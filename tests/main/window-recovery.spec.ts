import { EventEmitter } from 'node:events'
import { appendFile, mkdir, mkdtemp, realpath, rm, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { MonitorTray } from '../../src/main/monitor-tray.ts'
import type { MonitorProductApi } from '../../src/main/ipc.ts'

const utf8 = (slice: { data: Uint8Array } | null | undefined) => slice ? Buffer.from(slice.data).toString() : undefined

let tray: MonitorTray
const state = vi.hoisted(() => ({
  home: '/fixture', attachTray: vi.fn(), handle: vi.fn(), loaded: vi.fn(async (_path: string) => {}), notifications: [] as EventEmitter[],
  chats: 0, groups: 0, resume: vi.fn(async () => {}), save: vi.fn(async () => {}), stopAutomations: vi.fn(), stopChat: vi.fn(async () => {}),
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setPath: vi.fn(), getPath: (name: string) => '/fixture/' + name, requestSingleInstanceLock: () => true, whenReady: async () => {}, quit: vi.fn(),
    getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: false, status: 'not-registered' as const }), setLoginItemSettings: vi.fn(),
  })
  return {
    app, dialog: { showMessageBoxSync: vi.fn() }, BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: '' }, isDestroyed: () => false, send: vi.fn(), setWindowOpenHandler() {},
        forcefullyCrashRenderer: vi.fn(() => this.webContents.emit('render-process-gone', {}, { reason: 'killed' })),
      })
      isDestroyed = () => false
      isVisible = () => true
      isFocused = () => true
      isFullScreen = () => false
      isMinimized = () => false
      show = vi.fn()
      focus = vi.fn()
      loadFile = state.loaded
    },
    nativeImage: { createFromPath: () => ({ resize: () => ({ setTemplateImage() {} }) }) },
    Menu: { buildFromTemplate: () => ({}) },
    Tray: class extends EventEmitter { setTitle() {} setToolTip() {} destroy() {} },
    Notification: class extends EventEmitter {
      constructor(readonly options: { body: string }) { super() }
      static isSupported() { return true }
      show() { state.notifications.push(this) }
    },
    ipcMain: { handle: state.handle },
    ipcRenderer: Object.assign(new EventEmitter(), { invoke: vi.fn() }),
    contextBridge: { exposeInMainWorld: vi.fn() },
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => 'active' }),
    session: { defaultSession: { webRequest: { onBeforeRequest() {} } } },
  }
})
vi.mock('../../src/main/monitor-tray.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/monitor-tray.ts')>()
  return { ...actual, registerMonitorSettings: () => ({ disabled: [], options: { quota: true, done: false }, extraCodexHomes: [], loadCodexHomes() {}, refreshCodexHomes() {} }),
    MonitorTray: class extends actual.MonitorTray {
      constructor(...args: ConstructorParameters<typeof actual.MonitorTray>) {
        super(...args); tray = this; state.attachTray(...args)
      }
    } }
})
vi.mock('../../src/main/generation-monitor.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/main/generation-monitor.ts')>()
  return { ...actual, GenerationMonitor: class extends actual.GenerationMonitor {
    constructor(...args: ConstructorParameters<typeof actual.GenerationMonitor>) {
      super(args[0], {}, state.home, () => { throw new Error('测试使用轮询') }, args[4], args[5], args[6])
    }
  } }
})
vi.mock('../../src/main/chat-cli.ts', () => ({ ChatCli: class { async discover() {} } }))
vi.mock('../../src/main/chat.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/chat.ts')>(),
  ChatMonitor: class { get count() { return state.chats }; shutdown = state.stopChat },
}))
vi.mock('../../src/main/groups.ts', () => ({
  Groups: class { async judge() { return false }; get count() { return state.groups }; resume = state.resume; shutdown = state.save; stopAutomations = state.stopAutomations },
}))
vi.mock('../../src/main/committee.ts', () => ({ Committee: class { count = 0; forGroup() { return undefined }; async initialize() {} async shutdown() {} } }))
vi.mock('../../src/main/autoloop.ts', () => ({ AutoloopMonitor: class { start() {} stop() {} } }))
vi.mock('../../src/main/monitor-usage.ts', () => ({ MonitorUsageReader: class { async close() {} }, spawnSnapshotRead: async () => '' }))
vi.mock('../../src/main/model-settings.ts', () => ({ createModelSettings: () => ({}) }))

async function launch() {
  vi.useFakeTimers()
  vi.resetModules()
  state.notifications.length = 0
  state.loaded.mockClear()
  state.chats = state.groups = 0
  state.resume.mockClear()
  state.save.mockClear()
  state.stopAutomations.mockClear()
  state.stopChat.mockClear()
  await import('../../src/main/main.ts')
  const { app, dialog } = await import('electron')
  vi.mocked(app.quit).mockClear()
  vi.mocked(dialog.showMessageBoxSync).mockClear()
  const win = state.loaded.mock.contexts[0] as Electron.BrowserWindow
  Object.assign(win.webContents.mainFrame, { url: pathToFileURL(state.loaded.mock.calls[0]![0]).href })
  const gone = (reason = 'crashed') => win.webContents.emit('render-process-gone', {}, { reason })
  return { win, app, gone }
}
async function connectPreload(win: Electron.BrowserWindow) {
  const { ipcRenderer, contextBridge } = await import('electron')
  ipcRenderer.removeAllListeners()
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  vi.mocked(ipcRenderer.invoke).mockImplementation(async (channel, ...args) =>
    state.handle.mock.calls.findLast(([name]) => name === channel)![1](event, ...args))
  vi.mocked(win.webContents.send).mockImplementation((channel, value) => { ipcRenderer.emit(channel, {}, value) })
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { documentElement: { dataset: {} } }))
  await import('../../src/main/preload.ts')
  const api = vi.mocked(contextBridge.exposeInMainWorld).mock.lastCall![1] as MonitorProductApi
  return api.generationMonitor!
}
afterEach(async () => {
  const { app, powerMonitor } = await import('electron')
  app.removeAllListeners()
  powerMonitor.removeAllListeners()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('启动主进程时沿用原有设置目录', async () => {
  const { app } = await launch()
  expect(app.setPath).toHaveBeenCalledWith('userData', '/fixture/appData/Agent 监控台 v5')
})

it('启动就恢复群聊，只有群在干活时退出不询问，等中断记录落盘后退出', async () => {
  const { app } = await launch(), { dialog } = await import('electron')
  expect(state.resume).toHaveBeenCalledOnce()
  state.groups = 3
  const saved = Promise.withResolvers<void>()
  state.save.mockReturnValueOnce(saved.promise)
  const event = { preventDefault: vi.fn() }
  app.emit('before-quit', event)
  expect(dialog.showMessageBoxSync).not.toHaveBeenCalled()
  expect(state.save).toHaveBeenCalledOnce()
  expect(event.preventDefault).toHaveBeenCalledOnce()
  expect(app.quit).not.toHaveBeenCalled()
  // 还在等中断记录时不算退出，定时开工照常
  expect(state.stopAutomations).not.toHaveBeenCalled()
  saved.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(app.quit).toHaveBeenCalledOnce()
  app.emit('before-quit', event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  // 真正退出时停掉定时开工，免得它的计时器让进程退不掉
  expect(state.stopAutomations).toHaveBeenCalledOnce()
})

it('群和快捷回复同时在跑时只问快捷回复，取消退出不打断群', async () => {
  const { app } = await launch(), { dialog } = await import('electron')
  state.groups = 3
  state.chats = 1
  vi.mocked(dialog.showMessageBoxSync).mockReturnValueOnce(1).mockReturnValueOnce(0)
  const event = { preventDefault: vi.fn() }
  app.emit('before-quit', event)
  expect(dialog.showMessageBoxSync).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('1 条快捷回复指令') }))
  expect(state.stopChat).not.toHaveBeenCalled()
  expect(state.save).not.toHaveBeenCalled()
  expect(state.stopAutomations).not.toHaveBeenCalled()
  app.emit('before-quit', event)
  await vi.advanceTimersByTimeAsync(0)
  expect(state.stopChat).toHaveBeenCalledOnce()
  expect(state.save).toHaveBeenCalledOnce()
  expect(app.quit).toHaveBeenCalledOnce()
  app.emit('before-quit', event)
})

it('页面崩溃按次数退避，停报只通知一次，点通知重新首扫', async () => {
  const { win, app, gone } = await launch()
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    gone()
    gone()
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(state.loaded).toHaveBeenCalledTimes(index + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.loaded).toHaveBeenCalledTimes(index + 2)
  }
  gone()
  gone()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(state.notifications).toHaveLength(1)
  expect(state.loaded).toHaveBeenCalledTimes(4)
  state.notifications[0]!.emit('click')
  expect(win.show).toHaveBeenCalledOnce()
  expect(state.loaded).toHaveBeenCalledTimes(5)
  gone()
  app.emit('before-quit', {})
  await vi.advanceTimersByTimeAsync(5000)
  expect(state.loaded).toHaveBeenCalledTimes(5)
})

it('稳定运行一分钟后重算次数，关闭窗口取消等待中的恢复', async () => {
  const { win, gone } = await launch()
  gone('clean-exit')
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.loaded).toHaveBeenCalledTimes(1)
  gone()
  await vi.advanceTimersByTimeAsync(1000)
  win.webContents.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(60_000)
  gone()
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.loaded).toHaveBeenCalledTimes(3)
  gone()
  win.emit('closed')
  await vi.advanceTimersByTimeAsync(5000)
  expect(state.loaded).toHaveBeenCalledTimes(3)
})

it('崩溃页面的加载失败晚于新页面返回时，不再重载已恢复的窗口', async () => {
  const first = Promise.withResolvers<void>()
  state.loaded.mockImplementationOnce(() => first.promise)
  const { gone } = await launch()
  gone()
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.loaded).toHaveBeenCalledTimes(2)
  first.reject(new Error('旧页面已退出'))
  await vi.advanceTimersByTimeAsync(5000)
  expect(state.loaded).toHaveBeenCalledTimes(2)
})

it('无响应等三十秒，可被恢复、真崩溃或退出取消，重复报告不延长等待', async () => {
  const { win, gone, app } = await launch()
  const crash = win.webContents.forcefullyCrashRenderer
  win.webContents.emit('unresponsive')
  await vi.advanceTimersByTimeAsync(29_999)
  win.webContents.emit('responsive')
  await vi.advanceTimersByTimeAsync(2000)
  expect(crash).not.toHaveBeenCalled()
  expect(state.loaded).toHaveBeenCalledOnce()
  win.webContents.emit('unresponsive')
  await vi.advanceTimersByTimeAsync(29_999)
  win.webContents.emit('unresponsive')
  expect(crash).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(crash).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.loaded).toHaveBeenCalledTimes(2)
  win.webContents.emit('unresponsive')
  gone()
  await vi.advanceTimersByTimeAsync(2000)
  expect(state.loaded).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(crash).toHaveBeenCalledOnce()
  win.webContents.emit('unresponsive')
  app.emit('before-quit', {})
  await vi.advanceTimersByTimeAsync(30_000)
  expect(crash).toHaveBeenCalledOnce()
})

it.each([false, true])('退避和停报后点击卡片，按新页面的订阅投递最后一次定位，中台=%s', async hub => {
  const { win, gone } = await launch()
  const bridge = await connectPreload(win)
  const received = vi.fn()
  const listen = hub ? bridge.autoloop!.onFocus : bridge.onAttentionFocus
  const listenOther = hub ? bridge.onAttentionFocus : bridge.autoloop!.onFocus
  const push = hub ? 'monitor:autoloop-focus' : 'monitor:focus'
  const click = state.attachTray.mock.lastCall![hub ? 4 : 2]
  const target = hub ? 7 : { sessionId: 'claude:/p', issueId: 'approval:p' }
  const initial = listen(received)
  gone()
  initial()
  click(target)
  const stale = listen(received)
  expect(win.webContents.send).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  stale()
  listenOther(vi.fn())
  expect(win.webContents.send).not.toHaveBeenCalled()
  const stop = listen(received)
  expect(received).toHaveBeenCalledExactlyOnceWith(target)
  expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(push, target)
  for (const delay of [2000, 4000]) { gone(); await vi.advanceTimersByTimeAsync(delay) }
  gone()
  expect(state.notifications).toHaveLength(1)
  click(hub ? 5 : { sessionId: 'claude:/old' })
  click(target)
  expect(state.loaded).toHaveBeenCalledTimes(5)
  expect(win.webContents.send).toHaveBeenCalledTimes(1)
  stop()
  listen(received)
  listen(vi.fn())
  expect(received).toHaveBeenCalledTimes(2)
  expect(received).toHaveBeenLastCalledWith(target)
  expect(win.webContents.send).toHaveBeenCalledTimes(2)
  expect(win.webContents.send).toHaveBeenLastCalledWith(push, target)
})

it('每次加载后持续无响应，三次自动重载用尽只发一次停报通知', async () => {
  const { win, gone } = await launch()
  for (const delay of [1000, 2000, 4000]) {
    win.webContents.emit('did-finish-load')
    win.webContents.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(30_000 + delay)
  }
  expect(state.loaded).toHaveBeenCalledTimes(4)
  win.webContents.emit('did-finish-load')
  win.webContents.emit('unresponsive')
  await vi.advanceTimersByTimeAsync(30_000)
  gone()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(state.loaded).toHaveBeenCalledTimes(4)
  expect(state.notifications).toHaveLength(1)
  state.notifications[0]!.emit('click')
  expect(state.loaded).toHaveBeenCalledTimes(5)
})

it('短暂无响应打断稳定计时，从恢复响应起重新等满六十秒', async () => {
  const { win, gone } = await launch()
  gone()
  await vi.advanceTimersByTimeAsync(1000)
  win.webContents.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(59_000)
  win.webContents.emit('unresponsive')
  await vi.advanceTimersByTimeAsync(2000)
  win.webContents.emit('responsive')
  await vi.advanceTimersByTimeAsync(59_999)
  gone()
  await vi.advanceTimersByTimeAsync(1999)
  expect(state.loaded).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(state.loaded).toHaveBeenCalledTimes(3)
})

it('重载后已扫来源只报新增题，待核对会话沿用首次位置，未扫来源首轮静默', async () => {
  const { gone, app } = await launch()
  const file = { path: '/a', product: 'claude' as const, size: 100, identity: 'log-a' }
  const deferred = { ...file, path: '/b', identity: 'log-b' }
  const codex = { ...file, product: 'codex' as const, identity: 'log-c' }
  const question = (f: typeof file | typeof codex, offset: number) => ({
    source: f.product, kind: 'approval' as const, nativeKind: 'question' as const, project: '', at: Date.now(),
    sessionId: f.product + ':' + f.path, issueId: 'approval:' + f.identity + ':question:byte:' + offset + ':0',
    question: f.identity + '/' + offset,
  })
  const old = question(file, 50)
  const ids = [old.sessionId, question(deferred, 50).sessionId, question(codex, 50).sessionId]
  const healthy = { claude: 'ok', codex: 'ok', antigravity: 'missing' } as const
  tray.observeLogs([file, deferred])
  tray.update([old], { ...healthy, codex: 'unchecked' }, ids.slice(0, 2), [], new Set(), new Set([ids[1]!]))
  expect(state.notifications).toHaveLength(0)
  gone()
  await vi.advanceTimersByTimeAsync(1000)
  tray.observeLogs([file, deferred, codex].map(f => ({ ...f, size: 200 })))
  const next = [old, question(file, 150), question(deferred, 50), question(deferred, 150), question(codex, 50)]
  tray.update(next, healthy, ids)
  tray.update(next, healthy, ids)
  expect(state.notifications).toMatchObject([{ options: { body: 'log-a/150' } }, { options: { body: 'log-b/150' } }])
  app.emit('before-quit', {})
})

it.each(['拦截外链', '取消重载'])('%s 后原页面恢复取清单，导航期间点击的通知仍能定位', async mode => {
  const { win, app } = await launch()
  const bridge = await connectPreload(win)
  const received = vi.fn()
  const stop = bridge.onAttentionFocus(received)
  try {
    await bridge.files()
    expect(await bridge.health()).not.toBeNull()
    const url = mode === '取消重载' ? win.webContents.mainFrame.url : 'https://example.invalid/'
    win.webContents.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false })
    expect(await bridge.files()).toEqual([])
    expect(await bridge.health()).toBeNull()
    const target = { sessionId: 'claude:/a', issueId: 'approval:a' }
    state.attachTray.mock.lastCall![2](target)
    expect(received).not.toHaveBeenCalled()
    if (mode === '拦截外链') {
      const preventDefault = vi.fn()
      win.webContents.emit('will-navigate', { preventDefault }, url)
      expect(preventDefault).toHaveBeenCalledOnce()
    } else win.webContents.emit('did-stop-loading')
    await bridge.files()
    expect(await bridge.health()).not.toBeNull()
    expect(received).toHaveBeenCalledExactlyOnceWith(target)
  } finally { stop(); app.emit('before-quit', {}) }
})

it.each(['崩溃恢复', '手动重载'])('%s 后旧清单请求晚到，新页面按自己的清单读分片，同一题只通知一次', async mode => {
  state.home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-page-reload-')))
  const dir = join(state.home, '.claude/projects/demo')
  const path = join(dir, 'a.jsonl')
  const other = join(dir, 'b.jsonl')
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, '{}\n')
    await writeFile(other, '{}\n')
    const { win, app, gone } = await launch()
    const bridge = await connectPreload(win)
    await bridge.files()
    await bridge.reportAttention([], { claude: 'ok', codex: 'missing', antigravity: 'missing' }, [])
    const { GenerationMonitor } = await import('../../src/main/generation-monitor.ts')
    const list = GenerationMonitor.prototype.windowFiles
    const resume = Promise.withResolvers<void>()
    const delay = vi.spyOn(GenerationMonitor.prototype, 'windowFiles').mockImplementationOnce(async function (this: InstanceType<typeof GenerationMonitor>, ...args) {
      await resume.promise
      return list.apply(this, args)
    })
    try {
      const files = state.handle.mock.calls.findLast(([name]) => name === 'monitor:files')![1]
      const late = files({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, [])
      if (mode === '手动重载') {
        win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
        expect(await bridge.files()).toEqual([])
        win.webContents.emit('did-navigate', {})
      } else { gone(); await vi.advanceTimersByTimeAsync(1000) }
      const listed = (await bridge.files()).find(log => log.path === path)!
      const question = JSON.stringify({ type: 'assistant', timestamp: Date.now(), message: { content: [
        { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: '现在发布？' }] } },
      ] } }) + '\n'
      await writeFile(path + '.new', question)
      await rename(path + '.new', path)
      await appendFile(other, '[]\n')
      resume.resolve()
      expect((await late).files).toEqual([])
      const poll = async (identity: string) => {
        const slice = await bridge.read(path, 0, 1024)
        const issue = { sessionId: 'claude:' + path, source: 'claude', project: '', kind: 'approval', nativeKind: 'question',
          at: Date.now(), question: '现在发布？', issueId: 'approval:' + identity + ':question:byte:0:0' } as const
        await bridge.reportAttention(utf8(slice) === question ? [issue] : [], { codex: 'missing', claude: 'ok', antigravity: 'missing' },
          slice ? [] : [issue.sessionId])
      }
      await poll(listed.identity)
      expect(utf8(await bridge.read(other, 0, 64))).toBe('{}\n')
      const latest = (await bridge.files()).find(log => log.path === path)!
      expect(latest.identity).not.toBe(listed.identity)
      await poll(latest.identity)
      expect(state.notifications).toMatchObject([{ options: { body: '现在发布？' } }])
    } finally { resume.resolve(); delay.mockRestore(); app.emit('before-quit', {}) }
  } finally { await rm(state.home, { recursive: true, force: true }); state.home = '/fixture' }
})
