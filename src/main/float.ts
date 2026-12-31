import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { BrowserWindow, dialog, ipcMain, Menu, screen, systemPreferences } from 'electron'
import type { FloatApp, FloatHelper, FloatLetter, FloatWork } from '../shared/float.ts'
import { claudeBusy, type FloatJob, floatRuns, FloatWorkReader, readHead } from './float-work.ts'

/** 玻璃条的大小；窗口比它大一圈，信封和影子画在外圈。 */
const BAR = { width: 76, height: 236, radius: 27 }
const PAD = { x: 64, y: 28 }
const SIZE = { width: BAR.width + PAD.x * 2, height: BAR.height + PAD.y * 2 }
const EDGE = 16
const POLL_MS = 1000
/** 出现、收起、挪动各用多久；和界面的 theme/motion.css 同一套，tests/styles/motion.client.spec.ts 核对。 */
const MOTION = { react: 140, appear: 220, move: 320 }
/** 窗口本身不能用样式过渡，一步步给：先快后慢，和界面的曲线相近。返回的函数用来中途停下；系统要求减少动态效果时一步到位。 */
function ease(ms: number, step: (part: number) => void) {
  if (systemPreferences.getAnimationSettings().prefersReducedMotion) { step(1); return () => {} }
  const from = performance.now()
  const timer = setInterval(() => {
    // 播到一半才打开「减少动态效果」的，也当场到位。
    const part = systemPreferences.getAnimationSettings().prefersReducedMotion ? 1 : Math.min(1, (performance.now() - from) / ms)
    if (part === 1) clearInterval(timer)
    step(1 - (1 - part) ** 4)
  }, 8)
  return () => clearInterval(timer)
}
const apps: Record<FloatApp, { name: string; id: string }> = {
  codex: { name: 'ChatGPT（Codex）', id: 'com.openai.codex' }, claude: { name: 'Claude', id: 'com.anthropic.claudefordesktop' }, antigravity: { name: 'Antigravity', id: 'com.google.antigravity' },
}
const helperNames: Record<FloatHelper, string> = { codex: 'Codex', antigravity: 'Antigravity' }
const isApp = (item: unknown): item is FloatApp => typeof item === 'string' && Object.hasOwn(apps, item)

type Point = { x: number; y: number }
type Area = Point & { width: number; height: number }

/** 玻璃条整条留在屏幕里；坐标是窗口左上角。 */
export function clampFloat(at: Point, area: Area): Point {
  const fit = (value: number, pad: number, bar: number, start: number, length: number) =>
    Math.round(Math.max(start, Math.min(value + pad, start + length - bar)) - pad)
  return { x: fit(at.x, PAD.x, BAR.width, area.x, area.width), y: fit(at.y, PAD.y, BAR.height, area.y, area.height) }
}
export const startOfFloat = (area: Area): Point => clampFloat(
  { x: area.x + area.width - BAR.width - EDGE - PAD.x, y: area.y + (area.height - SIZE.height) / 2 }, area)
export const roomBeside = (at: Point, area: Area) => {
  const left = at.x >= area.x, right = at.x + SIZE.width <= area.x + area.width
  return left || right ? { left, right } : { left: true, right: false }
}

/** 已经做了多久，菜单里用。 */
export const jobMinutes = (startedAt: number, now: number) => {
  const minutes = Math.floor(Math.max(0, now - startedAt) / 60_000)
  return minutes < 1 ? '刚开始' : minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
}

/** 菜单里一件活写成一行，点了打开监控台；不能点的行系统会画成灰字，看不清。& 在系统菜单里要写两个才显示。 */
export const jobRows = (jobs: FloatJob[], now: number, click: () => void) => jobs.map(job => {
  const { title, project, tree, startedAt } = job
  const twin = jobs.some(other => other !== job && other.title === title && other.project === project)
  // 同一个项目里两件同名的，再写上工作树才分得清。
  return { label: [title, project, twin && tree, jobMinutes(startedAt, now)].filter(Boolean).join(' · ').replaceAll('&', '&&'), click }
})

export interface FloatHost {
  home: string
  /** 记位置的文件。 */
  place: string
  savePlace: (at: { x: number; y: number }) => void
  /** 锁屏、休眠时不看记录、不放动画。 */
  awake: () => boolean
  /** 点 Claude 角上的红点：打开等着处理的事，和红点上的数是同一份。 */
  openWaiting: (window: BrowserWindow) => void
  openMonitor: () => void
  /** 设置里开着、应用也没在退出。 */
  wanted: () => boolean
  hide: () => void
  /** 画面没打开，浮标用不了。 */
  failed: (error: unknown) => void
  trouble: (...parts: unknown[]) => void
}

export class FloatBar {
  private window: BrowserWindow | undefined
  private timer: NodeJS.Timeout | undefined
  private waiting = 0
  private grabbed: Point | undefined
  private polling = false
  private crashedAt = -Infinity
  /** 整轮看完才换，免得把看到一半的数送出去。 */
  private work: FloatWork = { codex: [], antigravity: [] }
  private jobs: FloatJob[] = []
  private claude = false
  private readonly reader: FloatWorkReader
  /** 正在滑回屏幕里，或者正在淡入；拖动和收起时停下。 */
  private stopSlide = () => {}
  private stopFade = () => {}
  /** 正在淡出的那个：还没淡完又打开，就接着用它，不另开一个。 */
  private closing: { window: BrowserWindow; stop: () => void } | undefined
  /** 换了屏幕或分辨率：从现在的地方滑回屏幕里，不跳过去。 */
  private readonly place = () => {
    this.stopSlide()
    if (!this.window || this.grabbed) return
    const from = this.position(), to = clampFloat(from, this.areaAt(from))
    if (!this.host.awake() || (from.x === to.x && from.y === to.y)) { this.moveTo(from); return }
    this.stopSlide = ease(MOTION.move, part => {
      if (part === 1) this.moveTo(to)
      else this.window?.setPosition(Math.round(from.x + (to.x - from.x) * part), Math.round(from.y + (to.y - from.y) * part))
    })
  }
  constructor(private readonly host: FloatHost) { this.reader = new FloatWorkReader(floatRuns(host.home)) }

  get shown() { return this.window !== undefined }

  show() {
    if (this.window) return
    if (this.closing) {
      const { window, stop } = this.closing
      stop()
      this.closing = undefined
      this.window = window
      // 画面还是原来那个，它记着鼠标在不在条上，这里照实际位置定，不然鼠标没动过就点不到。
      window.setIgnoreMouseEvents(!this.under(), { forward: true })
      this.fadeIn(window)
      this.begin()
      this.place()
      return
    }
    const area = this.savedArea()
    const window = new BrowserWindow({ ...SIZE, ...area, type: 'panel', title: '桌面浮标', frame: false, transparent: true, backgroundColor: '#00000000',
      hasShadow: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
      focusable: false, acceptFirstMouse: true, show: false,
      webPreferences: { preload: join(__dirname, 'float-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
    this.window = window
    window.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true })
    window.setIgnoreMouseEvents(true, { forward: true })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.webContents.on('did-finish-load', () => this.send([]))
    window.webContents.on('render-process-gone', () => {
      if (this.window !== window) return
      const again = Date.now() - this.crashedAt < 60_000
      this.crashedAt = Date.now()
      // 刚重开又停，再开也一样：收起来，菜单栏接着写数。
      if (again) return this.host.failed(new Error('浮标的画面连着停了两次'))
      this.close()
      this.host.trouble('浮标的画面停了，已重开')
      setTimeout(() => {
        if (this.host.wanted()) try { this.show() } catch (error) { this.host.failed(error) }
      }, 2000)
    })
    window.webContents.on('preload-error', (_event, _path, error) => { if (this.window === window) this.host.failed(error) })
    window.once('ready-to-show', () => {
      if (this.window !== window) return
      try {
        const { attach } = createRequire(join(__dirname, 'main.cjs'))('./float-glass.node') as { attach(handle: Buffer, ...frame: number[]): boolean }
        if (!attach(window.getNativeWindowHandle(), PAD.x, PAD.y, BAR.width, BAR.height, BAR.radius)) throw new Error('没有垫上')
      } catch (error) { this.host.trouble('浮标的玻璃没做成', error) }
      window.setOpacity(0)
      window.showInactive()
      // 第一次显示时系统会把整个窗口挤进屏幕；外圈是透明的，允许伸出去，浮标才能贴边。
      this.moveTo(area)
      if (this.host.awake()) this.fadeIn(window)
      else window.setOpacity(1)
    })
    const on = (channel: string, listener: (...args: unknown[]) => void) => ipcMain.on(channel, (event, ...args: unknown[]) => {
      if (event.sender === window.webContents && this.window === window) listener(...args)
    })
    for (const channel of ['float:over', 'float:drag', 'float:press', 'float:menu']) ipcMain.removeAllListeners(channel)
    on('float:over', inside => window.setIgnoreMouseEvents(inside !== true, { forward: true }))
    on('float:drag', phase => this.drag(phase))
    on('float:press', item => this.press(item))
    on('float:menu', item => this.menu(isApp(item) ? item : undefined))
    void window.loadFile(join(__dirname, 'float.html')).catch(error => { if (this.window === window) this.host.failed(error) })
    this.begin()
  }
  private begin() {
    screen.on('display-metrics-changed', this.place)
    screen.on('display-removed', this.place)
    this.reader.pause()
    this.watch()
  }
  private fadeIn(window: BrowserWindow) {
    const from = window.getOpacity()
    this.stopFade = ease(MOTION.appear, part => { if (!window.isDestroyed()) window.setOpacity(from + (1 - from) * part) })
  }

  /** 锁屏、休眠时不看记录，解锁后再接着。 */
  private watch() {
    clearInterval(this.timer)
    if (!this.window || !this.host.awake()) return
    void this.poll()
    this.timer = setInterval(() => void this.poll(), POLL_MS)
  }

  /** fade：用户自己收起的淡出；出错、退出时立刻关。 */
  close(fade = false) {
    if (!fade && this.closing) {
      this.closing.stop()
      if (!this.closing.window.isDestroyed()) this.closing.window.destroy()
      this.closing = undefined
    }
    const window = this.window
    if (!window) return
    this.stopSlide()
    this.stopFade()
    this.window = undefined
    this.grabbed = undefined
    clearInterval(this.timer)
    screen.off('display-metrics-changed', this.place)
    screen.off('display-removed', this.place)
    if (window.isDestroyed()) return
    if (!fade || !window.isVisible()) { window.destroy(); return }
    window.setIgnoreMouseEvents(true)
    const from = window.getOpacity()
    const closing = this.closing = { window, stop: () => {} }
    closing.stop = ease(MOTION.react, part => {
      if (part < 1) { if (!window.isDestroyed()) window.setOpacity(from * (1 - part)); return }
      if (this.closing === closing) this.closing = undefined
      if (!window.isDestroyed()) window.destroy()
    })
  }

  setWaiting(count: number) {
    if (count === this.waiting) return
    this.waiting = count
    this.send([])
  }

  /** 锁屏、休眠：没飞完的收掉、图标停住，回来时只对上现在的数。 */
  sleep() {
    // 滑到一半、淡到一半的，当场到位。
    this.stopSlide()
    this.stopFade()
    if (this.closing) this.close()
    else if (this.window && !this.window.isDestroyed()) { this.moveTo(this.position()); if (this.window.isVisible()) this.window.setOpacity(1) }
    this.reader.pause()
    clearInterval(this.timer)
    this.send([])
  }
  /** 解锁、唤醒：图标接着呼吸。 */
  wake() {
    this.send([])
    this.watch()
  }

  private async poll() {
    if (this.polling) return
    this.polling = true
    try {
      const [letters, claude] = await Promise.all([this.reader.poll(), claudeBusy(this.host.home)]), before = JSON.stringify([this.work, this.claude])
      this.work = this.reader.work
      this.jobs = this.reader.jobs
      this.claude = claude
      if (letters.length || JSON.stringify([this.work, this.claude]) !== before) this.send(this.host.awake() ? letters : [])
    } catch (error) { this.host.trouble('浮标读派活记录失败', error) }
    finally { this.polling = false }
  }

  private send(letters: FloatLetter[]) {
    const window = this.window
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
    const at = this.position()
    window.webContents.send('float:view', { work: this.work, claude: this.claude, waiting: this.waiting, letters, room: roomBeside(at, this.areaAt(at)), ...(!this.host.awake() && { stop: true }) })
  }

  /** 鼠标现在是不是在玻璃条上。 */
  private under() {
    const cursor = screen.getCursorScreenPoint(), at = this.position(), x = cursor.x - at.x - PAD.x, y = cursor.y - at.y - PAD.y
    return x >= 0 && x < BAR.width && y >= 0 && y < BAR.height
  }
  private position(): Point {
    const [x = 0, y = 0] = this.window!.getPosition()
    return { x, y }
  }
  private areaAt(at: Point) {
    return screen.getDisplayNearestPoint({ x: Math.round(at.x + SIZE.width / 2), y: Math.round(at.y + SIZE.height / 2) }).workArea
  }
  private savedArea(): Point {
    try {
      const { x, y } = JSON.parse(readHead(join(realpathSync(dirname(this.host.place)), basename(this.host.place)))) as Record<string, unknown>
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const at = { x: x as number, y: y as number }
        return clampFloat(at, this.areaAt(at))
      }
    } catch { /* 没存过或读不出来，用默认位置。 */ }
    return startOfFloat(screen.getPrimaryDisplay().workArea)
  }
  private moveTo(at: Point) {
    const next = clampFloat(at, this.areaAt(at))
    this.window!.setPosition(next.x, next.y)
    this.send([])
    return next
  }

  private drag(phase: unknown) {
    const cursor = screen.getCursorScreenPoint()
    if (phase === 'start') {
      this.stopSlide()
      const at = this.position()
      this.grabbed = { x: cursor.x - at.x, y: cursor.y - at.y }
    } else if (phase === 'drop') {
      this.grabbed = undefined
      this.place()
    } else if (this.grabbed && (phase === 'move' || phase === 'end')) {
      const next = this.moveTo({ x: cursor.x - this.grabbed.x, y: cursor.y - this.grabbed.y })
      if (phase !== 'end') return
      this.grabbed = undefined
      // 当场写完：马上隐藏再叫回、马上退出都不会丢。
      try { this.host.savePlace(next) } catch (error) { this.host.trouble('浮标位置没存上', error) }
    }
  }

  private press(item: unknown) {
    if (item === 'waiting') return this.host.openWaiting(this.window!)
    if (!isApp(item)) return
    const { name, id } = apps[item]
    execFile('/usr/bin/open', ['-b', id], { timeout: 10_000 }, error => {
      if (error) void dialog.showMessageBox({ type: 'info', message: `没打开 ${name}`, detail: `这台电脑上可能没装 ${name} 的应用，装好后再点一次。`, buttons: ['好'] })
    })
  }

  private menu(item: FloatApp | undefined) {
    const jobs = this.jobs.filter(job => job.helper === item), rows: Electron.MenuItemConstructorOptions[] = []
    if (item === 'claude') {
      if (this.waiting) rows.push({ label: `处理等你的 ${this.waiting} 件事`, click: () => { if (this.window) this.host.openWaiting(this.window) } })
    } else if (item) rows.push({ label: jobs.length ? `${helperNames[item]} 正在做 ${jobs.length} 件` : `${helperNames[item]} 手上没有活`, enabled: false },
      ...jobRows(jobs, Date.now(), this.host.openMonitor))
    if (rows.length) rows.push({ type: 'separator' })
    this.popup(Menu.buildFromTemplate([...rows, { label: '打开监控台', click: this.host.openMonitor }, { label: '隐藏浮标', click: this.host.hide }]))
  }
  private popup(menu: Menu) { if (this.window) menu.popup({ window: this.window }) }
}
