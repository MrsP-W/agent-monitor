import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setInterval as ticks } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { PreviewBridge, PreviewFailure, PreviewSnapshot } from '../shared/preview.ts'
import { openable } from './openable.ts'
import { dependenciesReady, detectPreview, outputFiles, outputStamp, previewDetail, previewEnvironment, previewFailure, type PreviewProject } from './preview-project.ts'
import { reapPreviews, rememberGroup, stopGroup } from './preview-process.ts'
import { findPage, groupListeners, staticSite } from './preview-web.ts'

interface Options {
  directory(key: string): Promise<string | null>
  environment(): Promise<NodeJS.ProcessEnv>
  window(): Electron.BrowserWindow | undefined
  imageFromPng(bytes: Buffer): Electron.NativeImage
  openPath(file: string): Promise<string>
  showItemInFolder(file: string): void
  home: string
  store: string
}

type Rect = Parameters<PreviewBridge['capture']>[1]
export function captureRect(rect: Rect, width: number, height: number, zoom: number) {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height, zoom].every(Number.isFinite) ||
    rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || zoom <= 0 ||
    (rect.x + rect.width) * zoom > width || (rect.y + rect.height) * zoom > height) return null
  const x = Math.floor(rect.x * zoom), y = Math.floor(rect.y * zoom)
  return { x, y, width: Math.ceil((rect.x + rect.width) * zoom) - x, height: Math.ceil((rect.y + rect.height) * zoom) - y }
}

interface Job {
  controller: AbortController
  done: Promise<void>
  project?: PreviewProject
  snapshot?: PreviewSnapshot
  ports: Set<number>
}
interface Finished { dir: string; snapshot: PreviewSnapshot; files: Map<string, string> }

export class Previews implements PreviewBridge {
  private readonly jobs = new Map<string, Job>()
  private readonly finished = new Map<string, Finished>()
  private readonly listeners = new Set<(key: string) => void>()
  private queue = Promise.resolve()
  private recovering = false
  private closed = false
  constructor(private readonly options: Options) {}

  recover() {
    if (!existsSync(this.options.store)) return
    this.recovering = true
    this.queue = reapPreviews(this.options.store).finally(() => { this.recovering = false })
  }
  get count() { return this.jobs.size + Number(this.recovering) }
  onChange(listener: (key: string) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private changed(key: string) { for (const listener of this.listeners) listener(key) }
  private async project(key: string) {
    const dir = await this.options.directory(key).catch(() => null)
    return dir ? detectPreview(dir) : null
  }
  async read(key: string): Promise<PreviewSnapshot | null> {
    const project = await this.project(key)
    if (!project) return null
    const job = this.jobs.get(key)
    if (job?.project?.dir === project.dir && job.snapshot) return job.snapshot
    const last = this.finished.get(key)
    return last?.dir === project.dir && last.snapshot.kind === project.kind ? last.snapshot : { kind: project.kind, state: 'idle' }
  }
  private origin(job: Job) {
    if (job.controller.signal.aborted || job.snapshot?.state !== 'running' || !job.snapshot.url) return
    const url = new URL(job.snapshot.url)
    if (job.ports.has(Number(url.port || 80))) return url.origin
  }
  running(origin: string, localPort?: number) {
    return [...this.jobs.values()].some(job => this.origin(job) === origin && (localPort === undefined || job.ports.has(localPort)))
  }
  private watching(job: Job) {
    const origin = this.origin(job), win = this.options.window()
    return origin && win && !win.isDestroyed() && win.webContents.mainFrame.frames.some(frame => URL.parse(frame.url)?.origin === origin)
  }
  async capture(key: string, rect: Rect) {
    const job = this.jobs.get(key), win = this.options.window()
    if (!job || !win || !this.watching(job)) return null
    try {
      const [width, height] = win.getContentSize()
      const area = captureRect(rect, width!, height!, win.webContents.getZoomFactor())
      if (!area) return null
      const image = await win.webContents.capturePage(area)
      if (image.isEmpty() || !this.watching(job)) return null
      // Retina 的逻辑尺寸和 PNG 实际像素不同，按 PNG 文件头中的宽高计算。
      const png = image.toPNG()
      const w = png.readUInt32BE(16), h = png.readUInt32BE(20)
      if (Math.max(w, h) <= 1600) return png
      return this.options.imageFromPng(png).resize(w >= h ? { width: 1600 } : { height: 1600 }).toPNG()
    } catch { return null }
  }
  async openFile(key: string, index: number) {
    if (!Number.isSafeInteger(index) || index < 0) return false
    const result = this.finished.get(key), name = result?.snapshot.output?.files[index]
    if (!result || !name || (await this.project(key))?.dir !== result.dir) return false
    const path = join(result.dir, name)
    if (await realpath(path).catch(() => '') !== path || await outputStamp(path) !== result.files.get(name)) return false
    if (!openable(path)) {
      this.options.showItemInFolder(path)
      return true
    }
    return await this.options.openPath(path).catch(() => '失败') === ''
  }

  async start(key: string): Promise<boolean> {
    if (this.closed) return false
    const previous = this.jobs.get(key)
    if (previous) {
      if (!previous.controller.signal.aborted) return true
      await previous.done
      return this.start(key)
    }
    const job: Job = { ports: new Set(), controller: new AbortController(), done: Promise.resolve() }
    this.jobs.set(key, job)
    // 串行分配三个位置，启动和等待页面各自进行。登记后即使还没认完项目，也能停止。
    const detected = this.project(key)
    const admit = this.queue.then(async () => {
      const project = await detected
      if (!project || job.controller.signal.aborted) return false
      const active = [...this.jobs].filter(([, item]) => item.project)
      if (active.length >= 3) {
        const oldest = active.find(([, item]) => !this.watching(item))
        if (!oldest) return false
        await this.stop(oldest[0])
      }
      if (job.controller.signal.aborted) return false
      job.project = project
      this.finished.delete(key)
      return true
    }).catch(() => false)
    this.queue = admit.then(() => {})
    job.done = admit.then(ok => ok && job.project ? this.launch(key, job, job.project) : undefined).finally(() => {
      this.jobs.delete(key)
      this.changed(key)
    })
    if (!await detected) {
      await job.done
      return false
    }
    return !job.controller.signal.aborted
  }

  async stop(key: string) {
    const job = this.jobs.get(key)
    if (!job) return false
    job.controller.abort()
    await job.done
    return true
  }
  async shutdown() {
    this.closed = true
    await Promise.all([...this.jobs.keys()].map(key => this.stop(key)))
    await this.queue
  }

  private async launch(key: string, job: Job, project: PreviewProject) {
    const { dir, kind, command } = project
    const { signal } = job.controller
    let log = '', pid: number | undefined, record: string | undefined
    let site: Awaited<ReturnType<typeof staticSite>> | undefined
    let failure: PreviewFailure | undefined, completed = false
    const files = new Map<string, string>()
    let before = new Map<string, string>()
    const finish = (why?: PreviewFailure) => {
      if (signal.aborted) return
      failure = why
      completed = !why
      job.controller.abort()
    }
    const update = (snapshot: PreviewSnapshot) => {
      if (signal.aborted) return
      job.snapshot = snapshot
      this.changed(key)
    }
    const stopped = new Promise<void>(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
    const timer = kind === 'web' ? setTimeout(() => finish('timeout'), 60_000) : undefined
    try {
      update({ kind, state: 'starting', step: 'check' })
      if (!await dependenciesReady(project)) { finish('missing'); return }
      if (signal.aborted) return
      update({ kind, state: 'starting', step: 'prepare' })
      if (!command) {
        site = await staticSite(dir)
        job.ports.add(Number(new URL(site.url).port))
        update({ kind, state: 'starting', step: 'open' })
        update({ kind, state: 'running', url: site.url })
      } else {
        const env = previewEnvironment(await this.options.environment())
        if (kind === 'script') before = await outputFiles(dir)
        if (signal.aborted) return
        const child = spawn(command.binary, command.args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
        pid = child.pid
        const append = (text: string) => { log = (log + text).slice(-32_768) }
        child.stdout.setEncoding('utf8').on('data', append)
        child.stderr.setEncoding('utf8').on('data', append)
        child.once('error', error => { append(error.message); finish(previewFailure(log)) })
        child.once('exit', code => {
          if (kind !== 'web' && code === 0) finish()
          else finish(previewFailure(log))
        })
        if (!pid) { await stopped; return }
        record = await rememberGroup(this.options.store, pid)
        if (signal.aborted) return
        update({ kind, state: 'starting', step: 'open' })
        if (kind === 'web') {
          for await (const _ of ticks(350, undefined, { signal })) {
            const listeners = await groupListeners(pid, signal)
            const url = await findPage(listeners, stripVTControlCharacters(log), signal)
            if (url) {
              job.ports = new Set(listeners.keys())
              update({ kind, state: 'running', url })
              break
            }
          }
        } else update({ kind, state: 'running' })
      }
      clearTimeout(timer)
      if (kind === 'web' && pid) {
        // 后端可以晚于页面启动或随热更新换端口。每轮整份替换，失去归属的端口也立即撤销。
        for await (const _ of ticks(1000, undefined, { signal })) {
          job.ports = new Set((await groupListeners(pid, signal)).keys())
        }
      } else await stopped
    } catch (error) {
      if (!signal.aborted) { log += '\n' + String(error); finish(previewFailure(log)) }
    } finally {
      clearTimeout(timer)
      if (pid) await stopGroup(pid)
      if (record) await rm(record, { force: true }).catch(() => {})
      await site?.close()
      const detail = previewDetail(log, this.options.home)
      let snapshot: PreviewSnapshot = failure ? { kind, state: 'failed', why: failure, detail } : { kind, state: 'idle' }
      if (completed && kind === 'script') {
        for (const [name, stamp] of await outputFiles(dir)) if (before.get(name) !== stamp) files.set(name, stamp)
        snapshot = { kind, state: 'idle', output: { at: Date.now(), text: detail, files: [...files.keys()] } }
      }
      this.finished.set(key, { dir, snapshot, files })
    }
  }
}
