/** Bundled standalone main and sandboxed preload connected through an in-process Electron test double. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { vi } from 'vitest'
import type { MonitorProductApi } from '../../src/main/ipc.ts'
import type { CodexHomeGrant } from '../../src/main/codex-home-grant.ts'
import { CodexBarRecovery } from '../../src/main/codexbar-recovery.ts'

const require = createRequire(import.meta.url)
const esbuild: { buildSync(options: Record<string, unknown>): void } = require('esbuild')
const desktop = resolve(import.meta.dirname, '../../src/main')
type Bridge = NonNullable<MonitorProductApi['generationMonitor']>

export async function writeWidgetQuota(home: string, observedAt: number) {
  const dir = join(home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'widget-snapshot.json'), JSON.stringify({
    entries: [{ provider: 'codex', updatedAt: new Date(observedAt).toISOString(), primary: { usedPercent: 50 } }],
  }))
}

export async function standaloneFixture(home: string, watch?: (path: string, options: object, change: (event: string, name: string) => void) => EventEmitter & { close(): void },
  fsOverrides?: Partial<typeof import('node:fs')>,
  fixtureOptions?: {
    loginItem?: Partial<{ openAtLogin: boolean; wasOpenedAtLogin: boolean; status: 'not-registered' | 'enabled' | 'requires-approval' | 'not-found' }>
    trayError?: boolean
    floatError?: boolean
    consoleError?: (...args: unknown[]) => void
  }) {
  // 同一目录再次启动时模块可能已被加载。原地覆盖会让 Linux 上的进程崩溃，先删再复制换成新文件。
  const addon = join(home, 'codex-session-tree.node')
  await rm(addon, { force: true })
  await copyFile(resolve(desktop, '../../build/codex-session-tree.node'), addon)
  for (const [source, filename] of [
    [join(desktop, 'monitor-usage-worker.ts'), 'monitor-usage-worker.cjs'],
    [join(desktop, 'main.ts'), 'main.cjs'],
    [join(desktop, 'preload.ts'), 'preload.cjs'],
  ] as const) {
    esbuild.buildSync({ entryPoints: [source], outfile: join(home, filename), bundle: true, minify: true, format: 'cjs', platform: 'node', external: ['electron', './codexbar-recovery.ts'] })
  }

  const pageWindow = new EventTarget()
  const pageDocument = Object.assign(new EventTarget(), { documentElement: { dataset: {} as Record<string, string> }, hidden: false })
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => 'active' })
  const renderer = new EventEmitter()
  const title = vi.fn()
  const notify = vi.fn()
  let loginItem = {
    openAtLogin: false,
    wasOpenedAtLogin: false,
    status: 'not-registered' as 'not-registered' | 'enabled' | 'requires-approval' | 'not-found',
    ...fixtureOptions?.loginItem,
  }
  const getLoginItemSettings = vi.fn(() => ({ ...loginItem }))
  const setLoginItemSettings = vi.fn((next: { openAtLogin?: boolean }) => {
    if (typeof next.openAtLogin === 'boolean') {
      loginItem = { ...loginItem, openAtLogin: next.openAtLogin, status: next.openAtLogin ? 'enabled' : 'not-registered' }
    }
  })
  const openedApps: string[] = [], missingApps = new Set<string>(), showMessageBox = vi.fn(async (_options: { message: string }) => ({ response: 0 }))
  const codexBarRun = vi.fn(async (_file: string, _args: string[], _options: { timeout: number }) => {})
  const notifications: EventEmitter[] = []
  const tray = new EventEmitter()
  const app = new EventEmitter()
  const quit = vi.fn()
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { url: '' }, isDestroyed: () => false, setWindowOpenHandler() {}, getType: () => 'window',
    send: (name: string, ...values: unknown[]) => renderer.emit(name, {}, ...values),
  })
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const handlers = new Map<string, (event: object, ...args: unknown[]) => unknown>()
  const invoke = vi.fn(async (name: string, ...args: unknown[]) => handlers.get(name)!(event, ...args))
  const ready = Promise.withResolvers<void>()
  let installations!: MonitorProductApi['installations']
  let bridge!: Bridge
  let window!: Window
  class Window extends EventEmitter {
    readonly webContents = contents
    hidden: boolean
    focused = true
    minimized = false
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) { super(); this.hidden = options.show === false; window = this }
    close() {
      let prevented = false
      this.emit('close', { preventDefault() { prevented = true } })
      if (!prevented) { this.emit('closed'); app.emit('window-all-closed') }
    }
    hide() { if (!this.hidden) { this.hidden = true; this.emit('hide') } }
    show() { if (this.hidden) { this.hidden = false; this.emit('show') } }
    focus = vi.fn()
    isFocused() { return this.focused }
    isFullScreen() { return false }
    isVisible() { return !this.hidden }
    isMinimized() { return this.minimized }
    isDestroyed() { return false }
    async loadFile(path: string) { contents.mainFrame.url = pathToFileURL(path).href; ready.resolve() }
  }
  /** 桌面浮标是另一个窗口，只记它收到的和画没画出来。 */
  const floatPage = Object.assign(new EventEmitter(), { isDestroyed: () => false, setWindowOpenHandler() {}, send: vi.fn() })
  const float = { open: false, send: floatPage.send, handlers: new EventEmitter(),
    emit: (channel: string, ...args: unknown[]) => float.handlers.emit(channel, { sender: floatPage }, ...args) }
  class FloatWindow extends EventEmitter {
    readonly webContents = floatPage
    constructor() { super(); float.open = true }
    setPosition() {}
    /** 这里从没显示过，收起时当场关；淡入淡出在 tests/main/float.spec.ts。 */
    isVisible() { return false }
    getPosition() { return [0, 0] }
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    isDestroyed() { return !float.open }
    destroy() { float.open = false }
    async loadFile() { if (fixtureOptions?.floatError) throw new Error('浮标页面打不开') }
  }
  const openExternal = vi.fn(async (_href: string) => {})
  const openPath = vi.fn(async (_path: string) => '')
  const getPathForFile = vi.fn((_file: File) => '')
  const chooseRoot = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }))
  const explainFetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
  let filter!: (details: object, reply: (decision: { cancel: boolean }) => void) => void
  const blocked = (details: object) => {
    let cancel: boolean | undefined
    filter(details, decision => { cancel = decision.cancel })
    return cancel
  }
  const workArea = { x: 0, y: 25, width: 1500, height: 900 }
  const electron = {
    net: { fetch: explainFetch, isOnline: () => true, request: () => { throw new Error('测试里不访问网站') } },
    dialog: { showOpenDialog: chooseRoot, showMessageBox },
    shell: { openExternal, openPath },
    webUtils: { getPathForFile },
    ipcMain: Object.assign(float.handlers, { handle: handlers.set.bind(handlers) }),
    screen: Object.assign(new EventEmitter(), { getPrimaryDisplay: () => ({ workArea }), getDisplayNearestPoint: () => ({ workArea }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) }),
    ipcRenderer: Object.assign(renderer, { invoke }),
    contextBridge: { exposeInMainWorld: (_name: string, value: MonitorProductApi & { generationMonitor: Bridge }) => { bridge = value.generationMonitor; installations = value.installations } },
    app: Object.assign(app, {
      commandLine: { appendSwitch() {} }, relaunch() {},
      setName() {}, setPath() {}, getPath: () => home, getVersion: () => '12.34.56', quit, whenReady: async () => {}, requestSingleInstanceLock: () => true,
      getLoginItemSettings, setLoginItemSettings,
    }),
    BrowserWindow: function (options: Electron.BrowserWindowConstructorOptions) { return options.type === 'panel' ? new FloatWindow() : new Window(options) }, powerMonitor,
    session: { defaultSession: { webRequest: { onBeforeRequest(handler: typeof filter) { filter = handler } } } },
    Menu: { buildFromTemplate: vi.fn((items: unknown[]) => Object.defineProperty(items, 'popup', { value() {}, configurable: true }) as unknown) },
    nativeImage: { createFromPath: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 200, height: 100 }),
      toDataURL: () => 'data:image/png;base64,AA==',
      resize: () => ({ setTemplateImage() {}, toDataURL: () => 'data:image/png;base64,AA==' }),
    }) },
    Tray: class {
      constructor() { if (fixtureOptions?.trayError) throw new Error('tray unavailable') }
      on = tray.on.bind(tray)
      setTitle = title
      setToolTip() {}
      popUpContextMenu() {}
      destroy() {}
    },
    Notification: class extends EventEmitter {
      static isSupported() { return true }
      constructor(private readonly options: { title: string; body: string }) { super() }
      show() { notifications.push(this); notify(this.options) }
    },
  }
  const createSandboxEnv = () => ({
    sandboxProcess: Object.assign(new EventEmitter(), { env: {}, argv: [], platform: process.platform, getuid: process.getuid }),
    sandboxConsole: Object.assign(Object.create(console), { error: fixtureOptions?.consoleError ?? console.error.bind(console) }) as Console,
  })
  const load = (filename: string, sharedEnv?: ReturnType<typeof createSandboxEnv>) => {
    const req = (id: string) => {
      if (id === './codexbar-recovery.ts') return { CodexBarRecovery: class extends CodexBarRecovery {
        constructor(notify: ConstructorParameters<typeof CodexBarRecovery>[0], enabled: () => boolean) {
          super(notify, enabled, codexBarRun, () => Date.now())
        }
      } }
      if (id === 'electron') return electron
      if (id === 'node:fs' && (watch || fsOverrides)) return { ...require(id), ...(watch && {watch}), ...fsOverrides }
      if (id === 'node:fs/promises') {
        const fs = require(id)
        const inFixture = (path: string) => /^\/(?:opt\/homebrew\/bin|usr\/local\/bin|Applications)\//u.test(path) ? join(home, '系统', path) : path
        return Object.assign(Object.create(fs), {
          realpath: (path: string) => fs.realpath(inFixture(path)),
          readlink: (path: string) => fs.readlink(inFixture(path)),
          lstat: (path: string) => fs.lstat(inFixture(path)),
          // Electron 读包里的文件，包不存在时抛的错误没有代码。
          readFile: async (path: string, ...options: unknown[]) => {
            const [archive] = /^.*\.asar(?=\/)/u.exec(inFixture(path)) ?? []
            if (archive && !existsSync(archive)) throw new Error('Invalid package ' + archive)
            return fs.readFile(inFixture(path), ...options)
          },
        })
      }
      // 测试里不真的打开别的应用，只记打开了谁。
      if (id === 'node:child_process') {
        // 只接住打开应用这一种，其余照原样走，别的测试换掉的假启动也仍然有效。
        const real = require(id) as typeof import('node:child_process')
        const run = (file: string, args: string[], options: object, done: (error: Error | null) => void) => {
          if (file !== '/usr/bin/open' || args[0] !== '-b') return real.execFile(file, args, options, done as never)
          openedApps.push(args.join(' '))
          done(missingApps.has(args[1]!) ? new Error('没有这个应用') : null)
        }
        Object.defineProperty(run, promisify.custom, { get: () => (real.execFile as unknown as Record<symbol, unknown>)[promisify.custom] })
        return Object.assign(Object.create(real), { execFile: run })
      }
      if (id === 'node:os') return { ...require(id), homedir: () => home }
      return require(id)
    }
    const env = sharedEnv ?? createSandboxEnv()
    runInNewContext(readFileSync(join(home, filename), 'utf8'), {
      require: req, __dirname: home, process: env.sandboxProcess, Buffer, URL, structuredClone, crypto: globalThis.crypto, TextEncoder, TextDecoder, AbortController,
      document: pageDocument, Event, window: pageWindow, Date, performance, setTimeout, clearTimeout, setInterval, clearInterval, console: env.sandboxConsole,
    })
    return env
  }
  const mainEnv = load('main.cjs')
  await ready.promise
  load('preload.cjs')
  return {
    installations, window, app, powerMonitor, chooseRoot, explainFetch, blocked, pageDocument, pageWindow, bridge, invoke, title,
    menu: electron.Menu.buildFromTemplate, getLoginItemSettings, setLoginItemSettings, openExternal, openPath, getPathForFile,
    handlers, event, float, openedApps, missingApps, showMessageBox, notify, codexBarRun, notifications, tray, quit,
    sandboxProcess: mainEnv.sandboxProcess, sandboxConsole: mainEnv.sandboxConsole,
    reloadMain: (reuseEnv = false) => load('main.cjs', reuseEnv ? mainEnv : undefined),
    dispose: () => { window.emit('closed'); app.emit('before-quit', { preventDefault() {} }); app.emit('quit') },
  }
}

/** 独立监控实例复用设置窗口实际保存的目录授权。 */
export async function selectCodexHome(home: string, selected: string): Promise<CodexHomeGrant[]> {
  const host = await standaloneFixture(home)
  try {
    host.chooseRoot.mockResolvedValueOnce({ canceled: false, filePaths: [selected] })
    await host.bridge.settings!.addCodexHome()
    return JSON.parse(await readFile(join(home, 'monitor-codex-homes.json'), 'utf8'))
  } finally { host.dispose() }
}

/** Exercise both separately minified ESM entry points with the desktop module loader. */
export async function desktopUsageFixture(home: string) {
  for (const name of ['monitor-usage', 'monitor-usage-worker']) {
    esbuild.buildSync({ entryPoints: [join(desktop, name + '.ts')], outfile: join(home, name + '.mjs'), bundle: true, minify: true, format: 'esm', platform: 'node' })
  }
  const probe = join(home, 'probe.mjs')
  await writeFile(probe, `import { MonitorUsageReader } from './monitor-usage.mjs'
const reader = new MonitorUsageReader(new URL('./monitor-usage-worker.mjs', import.meta.url), process.cwd())
try { console.log(JSON.stringify(await reader.read())) } finally { await reader.close() }
`)
  const result = await promisify(execFile)(process.execPath, [probe], { cwd: home })
  return JSON.parse(result.stdout)
}
