import { homedir } from 'node:os'
import { matchesCodexHome, pinCodexHomeAsync, type CodexHomeGrant } from './codex-home-grant.ts'
import { subagentLogs } from './claude-subagents.ts'
import { listCodexDirectory } from './codex-session-tree.ts'
import { watch } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { inspectLog, monitorPathAllowed, sameRevision, scanCancelled, type ListedLog, type DiscoveredGenerationLog } from './generation-access.ts'
import { readGenerationSlice } from './generation-slice.ts'

export function codexHomeCandidates(home: string, env: NodeJS.ProcessEnv, configText: string | undefined): string[] {
  return candidateRoots(home, env, configuredHome(configText))
}

function configuredHome(configText?: string) {
  return /^\s*CODEX_HOME\s*=\s*"?([^"\n#]+)"?\s*$/mu.exec(configText ?? '')?.[1]?.trim()
}

function candidateRoots(home: string, env: NodeJS.ProcessEnv, configured?: string) {
  const xdg = env.XDG_CONFIG_HOME
  return [
    env.CODEX_HOME,
    configured,
    xdg !== undefined && xdg !== '' ? join(xdg, 'codex') : undefined,
    join(home, '.codex'),
    join(home, '.config', 'codex'),
  ].filter((dir): dir is string => dir !== undefined && dir !== '')
}

export function resolveCodexHome(home: string, env: NodeJS.ProcessEnv, configText: string | undefined): string {
  return codexHomeCandidates(home, env, configText)[0] ?? join(home, '.codex')
}

function dayStamp(date: Date): { year: string; month: string; day: string } {
  return {
    year: String(date.getFullYear()),
    month: String(date.getMonth() + 1).padStart(2, '0'),
    day: String(date.getDate()).padStart(2, '0'),
  }
}

export type SourceHealth = 'ok' | 'missing' | 'error'
export type SourceName = 'codex' | 'antigravity' | 'claude'
export type ScanProblems = Record<SourceName, boolean>
export function scanFailure(error: unknown, problems: ScanProblems | undefined, source: SourceName): void {
  if (error === scanCancelled) throw error
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (problems && code !== 'ENOENT' && code !== 'ENOTDIR') problems[source] = true
}

export const SCAN_CONCURRENCY = 12
export interface ConfigCache {
  entry?: { stamp: string; configured: Promise<string | undefined> }
}

export async function logRoots(env: NodeJS.ProcessEnv, home: string, problems?: ScanProblems, extraHomes?: readonly CodexHomeGrant[],
  autoHomes = new Map<string, CodexHomeGrant>(), cache: ConfigCache = {}, checkAccess?: () => void) {
  checkAccess?.()
  const path = join(home, '.codex', 'config.toml')
  let configured: string | undefined
  try {
    const info = await stat(path, { bigint: true })
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(':')
    if (cache.entry?.stamp !== stamp) cache.entry = { stamp, configured: readFile(path, 'utf8').then(configuredHome) }
    configured = await cache.entry.configured
  } catch (error) {
    delete cache.entry
    scanFailure(error, problems, 'codex')
  }
  const candidates = candidateRoots(home, env, configured)
  const grants = new Map<string, CodexHomeGrant>()
  if (extraHomes) {
    for (const grant of extraHomes) grants.set(join(grant.path, 'sessions'), grant)
  } else {
    for (const path of candidates.slice(1)) {
      try {
        const grant = autoHomes.get(path) ?? await pinCodexHomeAsync(path, checkAccess)
        checkAccess?.()
        autoHomes.set(path, grant)
        grants.set(join(path, 'sessions'), grant)
      } catch { checkAccess?.() }
    }
  }
  const primary = join(candidates[0]!, 'sessions')
  const paths = {
    codex: [...new Set([primary, ...grants.keys()])],
    antigravity: [join(home, '.gemini', 'antigravity', 'brain')],
    'antigravity-cli': [join(home, '.gemini', 'antigravity-cli', 'brain')],
    claude: [join(home, '.claude', 'projects')],
  }
  async function resolve(path: string, product: ListedLog['product']) {
    checkAccess?.()
    const grant = product === 'codex' ? grants.get(path) : undefined
    if (grant) return await matchesCodexHome(grant, checkAccess) ? { root: grant.sessions, configRoot: grant.path, grant } : undefined
    const root = await realpath(path)
    checkAccess?.()
    return { root, configRoot: await realpath(dirname(path)) }
  }
  return { paths, resolve }
}

interface DirectoryWatcher {
  on(event: 'error' | 'close', listener: () => void): void
  close(): void
}
export type WatchRoot = (root: string, change: (event: string, name: string | null) => void) => DirectoryWatcher
export const watchRoot: WatchRoot = (root, change) => watch(root, { persistent: false, recursive: true }, change)

// 定期复核可发现丢失的监听事件和经符号链接别名写入的变化。
export const RECONCILE_MS = 60_000
export const POLL_MS = 1500
const PRINT_HEAD_BYTES = 32 * 1024
export const PRINT_FLUSH_MS = 10_000
const PRINT_TAIL_BYTES = 16 * 1024
const PRINT_LOG_NAME = /^cli-\d{8}_\d{6}\.log$/u
type PrintDispatch = { session: string; at: number }
function printDispatch(name: string, text: string): PrintDispatch | undefined {
  const row = /^I(\d\d)(\d\d) (\d\d:\d\d:\d\d\.\d+)[ \t]+\d+ session\.go:\d+\] Print mode: conversation=([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}), sending message\r?$/imu.exec(text)
  if (!row) return
  // 文件名记启动年份，跨年运行的发送记录可能在次年。
  const year = Number(name.slice(4, 8)) + Number(row[1]! < name.slice(8, 10))
  const at = Date.parse(`${year}-${row[1]}-${row[2]}T${row[3]}`)
  if (Number.isFinite(at)) return { session: row[4]!.toLowerCase(), at }
}

/**
 * 同一秒启动的两个后台任务会写同一个日志文件，后写的盖掉先写的发送记录，只有退出时的结束行还在。
 * 按启动时刻补记一次，只认领随后 10 秒内的第一条提问，之后用户接手问的不算。
 */
function printExits(name: string, text: string): PrintDispatch[] {
  const started = Date.parse(`${name.slice(4, 8)}-${name.slice(8, 10)}-${name.slice(10, 12)}T${name.slice(13, 15)}:${name.slice(15, 17)}:${name.slice(17, 19)}`)
  if (!Number.isFinite(started)) return []
  return [...text.matchAll(/\] Stream goroutine exited for ([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}),/giu)]
    .map(row => ({ session: row[1]!.toLowerCase(), at: started }))
}

export class LogDirectory {
  private readonly printLogs = new Map<string, { stamp: string; checkAt: number; mtime: number; print: boolean; waiting: boolean; sent?: string }>()
  private readonly dispatches = new Map<string, readonly number[]>()
  private hasTranscripts = false
  pendingPrintUntil = 0
  private readonly names = new Map<string, Promise<string[]>>()
  private readonly metadata = new Map<string, ReturnType<typeof inspectLog>>()
  private readonly historicalDays = new Set<string>()
  private readonly deniedUntil = new Map<string, number>()
  private closed = false
  readonly checkOpen = () => { if (this.closed) throw scanCancelled }
  private readonly inactiveRollouts = new Set<string>()
  private watcher: DirectoryWatcher | undefined
  private registrationPending = false
  private retryAt = 0
  private reconcileAt = 0
  private revision = 0
  private snapshot: { files: Map<string, DiscoveredGenerationLog>; failed: string[]; expires: number } | undefined

  constructor(readonly path: string, readonly canonical: string, readonly identity: string, readonly grant?: CodexHomeGrant) {}

  private invalidate(): void {
    this.revision++
    this.snapshot = undefined
  }

  private clear(): void {
    this.invalidate()
    this.names.clear()
    this.metadata.clear()
    this.historicalDays.clear()
    this.inactiveRollouts.clear()
  }

  prepare(now: number, wake: ((reason: 'change' | 'registration', path?: string) => void) | undefined, subscribe: WatchRoot, watchPrintLogs: boolean): void {
    if (now >= this.reconcileAt) {
      this.clear()
      this.reconcileAt = now + RECONCILE_MS
    } else if (!this.watcher) {
      // 没有监听时仍需检查已列出的会话，冷历史留到下次整目录复核。
      this.invalidate()
      for (const path of this.names.keys()) if (!this.historicalDays.has(path)) this.names.delete(path)
      for (const path of this.metadata.keys()) if (!this.inactiveRollouts.has(path)) this.metadata.delete(path)
    }
    if (!wake || this.watcher || now < this.retryAt) return
    try {
      // 转录和命令行日志是兄弟目录。监听共同父目录也能收到首次创建 log/ 的事件。
      const transcriptDir = basename(this.canonical)
      const watcher = subscribe(watchPrintLogs ? dirname(this.canonical) : this.canonical, (event, name) => {
        if (this.closed) return
        if (watchPrintLogs && name) {
          if (name === 'log' || name.startsWith('log' + sep)) {
            const entry = basename(name)
            if (name !== 'log' && !PRINT_LOG_NAME.test(entry)) return
            const cached = this.printLogs.get(entry)
            if (event === 'change' && cached?.checkAt === Infinity) return
            if (cached && cached.checkAt !== Infinity) cached.checkAt = 0
            wake('change', this.path)
            return
          }
          if (name === transcriptDir) name = null
          else if (name.startsWith(transcriptDir + sep)) name = name.slice(transcriptDir.length + 1)
          else return
        }
        if (!name) this.clear()
        else {
          this.invalidate()
          const path = join(this.path, name)
          // 重命名可能同时改变多层目录的成员。
          if (event !== 'change' || !this.metadata.has(path)) {
            for (const dir of this.names.keys()) {
              if (dir === path || dir.startsWith(path + sep) || path.startsWith(dir + sep)) this.names.delete(dir)
            }
            for (const file of this.metadata.keys()) if (file.startsWith(path + sep)) this.metadata.delete(file)
          }
          this.metadata.delete(path)
        }
        wake('change', name ? join(this.path, name) : this.path)
      })
      this.watcher = watcher
      this.registrationPending = true
      wake('registration')
      const lost = () => {
        if (this.watcher !== watcher) return
        this.watcher = undefined
        this.registrationPending = false
        this.retryAt = Date.now() + POLL_MS
        this.invalidate()
        watcher.close()
      }
      watcher.on('error', lost)
      watcher.on('close', lost)
    } catch {
      this.retryAt = now + POLL_MS
    }
  }

  reconcileRegistration(): boolean {
    if (!this.registrationPending) return false
    this.registrationPending = false
    this.clear()
    return true
  }

  close(): void {
    this.closed = true
    this.deniedUntil.clear()
    const watcher = this.watcher
    this.watcher = undefined
    watcher?.close()
    this.clear()
  }

  private async entries(dir: string, checkAccess: () => void): Promise<string[]> {
    checkAccess()
    let pending = this.names.get(dir)
    if (!pending) {
      pending = this.grant ? listCodexDirectory(this.grant, relative(this.path, dir), checkAccess) : readdir(dir)
      this.names.set(dir, pending)
    }
    try {
      const entries = await pending
      checkAccess()
      return entries
    } catch (error) {
      if (error === scanCancelled && this.names.get(dir) === pending) this.names.delete(dir)
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return []
      throw error
    }
  }

  /** 命令行运行日志记录发送时的入口和会话号，只把发起时间随会话清单交给窗口。 */
  private async refreshPrintDispatches(now: number, checkAccess: () => void, beforeNotice: boolean) {
    const dir = join(dirname(this.canonical), 'log')
    if (await realpath(dir).catch(() => null) !== dir) return
    const entries = await readdir(dir).catch(() => undefined)
    if (!entries) return
    const names = entries.filter(name => PRINT_LOG_NAME.test(name))
    const existing = new Set(names)
    for (const name of this.printLogs.keys()) if (!existing.has(name)) this.printLogs.delete(name)
    const lookup = async (name: string) => {
      const cached = this.printLogs.get(name)
      if (cached && (cached.checkAt === Infinity || (!beforeNotice && now < cached.checkAt))) return
      const path = join(dir, name)
      const file = await inspectLog(path, dir, dir, undefined, checkAccess).catch(() => null)
      if (!file || file.path !== path) return
      let checkAt = file.mtime < now - RECONCILE_MS ? now + RECONCILE_MS : now
      let { stamp } = file
      let { print = false, waiting = true, sent } = cached ?? {}
      if (file.stamp !== cached?.stamp) {
        const head = await readGenerationSlice(path, 0, PRINT_HEAD_BYTES, [dir], file, undefined, undefined, checkAccess)
          .catch(() => null)
        if (!head) return
        const text = Buffer.from(head.data).toString()
        const dispatch = printDispatch(name, text)
        print ||= text.includes('] Print mode: starting ')
        sent = dispatch?.session ?? sent
        const tail = !print ? undefined : file.size <= PRINT_HEAD_BYTES ? text
          : await readGenerationSlice(path, Math.max(0, file.size - PRINT_TAIL_BYTES), PRINT_TAIL_BYTES, [dir], file, undefined, undefined, checkAccess)
            .then(slice => slice ? Buffer.from(slice.data).toString() : undefined, () => undefined)
        // 结尾没读到时不记版本，下一轮重读。
        if (print && tail === undefined) stamp = ''
        const exits = tail === undefined ? [] : printExits(name, tail).filter(exit => exit.session !== sent)
        for (const found of dispatch ? [dispatch, ...exits] : exits) {
          const times = this.dispatches.get(found.session) ?? []
          if (!times.includes(found.at)) {
            this.dispatches.set(found.session, [...times, found.at].sort((a, b) => a - b))
            this.invalidate()
          }
        }
        waiting = !dispatch && file.size < PRINT_HEAD_BYTES
      }
      // 后台任务的日志要跟到退出，才看得到结束行。一天没动过的不再看。
      if (stamp && !waiting && (!print || file.mtime < now - 86_400_000)) checkAt = Infinity
      this.printLogs.set(name, { stamp, checkAt, mtime: file.mtime, print, waiting, ...(sent && { sent }) })
    }
    for (let i = 0; i < names.length; i += SCAN_CONCURRENCY) {
      checkAccess()
      await Promise.all(names.slice(i, i + SCAN_CONCURRENCY).map(lookup))
    }
    this.pendingPrintUntil = 0
    for (const log of this.printLogs.values()) {
      if (log.waiting) this.pendingPrintUntil = Math.max(this.pendingPrintUntil, log.mtime + PRINT_FLUSH_MS)
    }
  }

  async scan(product: ListedLog['product'], now: Date, problems: ScanProblems, active: ReadonlySet<string>, failedInspections: Set<string>,
    checkHomes: () => void, inactive?: Map<string, DiscoveredGenerationLog>, beforeNotice = false) {
    const checkAccess = () => { this.checkOpen(); checkHomes() }
    const time = now.getTime()
    const inspect = (path: string) => {
      if ((this.deniedUntil.get(path) ?? 0) > time) return Promise.resolve(null)
      this.deniedUntil.delete(path)
      const pending = inspectLog(path, this.canonical, this.path, this.grant, checkAccess).catch(error => {
        try { checkAccess() } catch (cancelled) {
          if (this.metadata.get(path) === pending) this.metadata.delete(path)
          throw cancelled
        }
        if (this.grant && ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) this.deniedUntil.set(path, time + POLL_MS)
        return null
      })
      return pending
    }
    checkAccess()
    for (const path of active) {
      checkAccess()
      const cached = this.metadata.get(path)
      if (!cached) continue
      const current = inspect(path)
      this.metadata.set(path, current)
      const [before, after] = await Promise.all([cached, current])
      if (!before || !after || !sameRevision(before, after)) this.invalidate()
    }
    checkAccess()
    // 首轮先列出转录。之后即使命中转录快照，也核对新日志和仍在补写的文件头。
    if (this.hasTranscripts) await this.refreshPrintDispatches(time, checkAccess, beforeNotice)
    checkAccess()
    if (this.snapshot && time < this.snapshot.expires) {
      for (const id of this.snapshot.failed) failedInspections.add(id)
      return this.snapshot.files
    }
    let cacheable = true
    for (const [path, until] of this.deniedUntil) if (time >= until) this.deniedUntil.delete(path)
    const revision = this.revision
    let expires = Infinity
    const files = new Map<string, DiscoveredGenerationLog>()
    const source = product === 'antigravity-cli' ? 'antigravity' : product
    const names = async (dir: string) => {
      try { return await this.entries(dir, checkAccess) }
      catch (error) { checkAccess(); scanFailure(error, problems, source); return [] }
    }
    const inspections: (() => Promise<void>)[] = []
    const add = (dir: string, name: string, since = -Infinity, printDispatchTimes?: readonly number[]) => inspections.push(async () => {
      const path = join(dir, name)
      let pending = this.metadata.get(path)
      if (!pending) {
        // 同一目录只缓存通过路径检查的条目。失效后重新检查，实际文件仍由 inspectLog 核实。
        if (!monitorPathAllowed(path, [this.path])) return
        pending = inspect(path)
        this.metadata.set(path, pending)
      }
      const file = await pending
      checkAccess()
      if (!file) {
        failedInspections.add(product + ':' + path)
        const until = this.deniedUntil.get(path)
        if (until) expires = Math.min(expires, until)
        else cacheable = false
        this.metadata.delete(path)
      } else if (file.mtime >= since) {
        this.inactiveRollouts.delete(path)
        files.set(path, printDispatchTimes === undefined ? file : { ...file, printDispatchTimes })
        if (since !== -Infinity) {
          this.historicalDays.delete(dir)
          expires = Math.min(expires, file.mtime + 86_400_001)
        }
      } else { this.inactiveRollouts.add(path); inactive?.set(path, file) }
    })
    const top = await names(this.path)
    if (product === 'codex') {
      const midnight = new Date(now)
      expires = midnight.setHours(24, 0, 0, 0)
      const dayPath = (date: Date) => {
        const { year, month, day } = dayStamp(date)
        return join(this.path, year, month, day)
      }
      const yesterday = new Date(now)
      yesterday.setDate(yesterday.getDate() - 1)
      const recent = new Set([dayPath(now), dayPath(yesterday)])
      for (const year of top.filter(name => /^20\d\d$/u.test(name))) {
        checkAccess()
        const yearDir = join(this.path, year)
        for (const month of (await names(yearDir)).filter(name => /^(0[1-9]|1[0-2])$/u.test(name))) {
          checkAccess()
          const monthDir = join(yearDir, month)
          for (const day of (await names(monthDir)).filter(name => /^(0[1-9]|[12]\d|3[01])$/u.test(name))) {
            checkAccess()
            const dir = join(monthDir, day)
            if (recent.has(dir)) this.historicalDays.delete(dir)
            else this.historicalDays.add(dir)
            const since = recent.has(dir) ? -Infinity : now.getTime() - 86_400_000
            for (const name of await names(dir)) if (/^rollout-.*\.jsonl$/u.test(name)) add(dir, name, since)
          }
        }
      }
    } else if (product === 'claude') {
      for (const project of top) {
        checkAccess()
        const dir = join(this.path, project)
        for (const name of await names(dir)) {
          if (name.endsWith('.jsonl')) add(dir, name)
          if (!/^[0-9a-f-]{36}$/iu.test(name)) continue
          for (const agent of await subagentLogs(join(dir, name), names)) add(agent.dir, agent.name)
        }
      }
    } else {
      for (const session of top) {
        checkAccess()
        const dir = join(this.path, session, '.system_generated', 'logs')
        const entries = await names(dir)
        const name = ['transcript_full.jsonl', 'transcript.jsonl'].find(candidate => entries.includes(candidate))
        if (name) add(dir, name, -Infinity, this.dispatches.get(session.toLowerCase()))
      }
    }
    for (let i = 0; i < inspections.length; i += SCAN_CONCURRENCY) {
      checkAccess()
      await Promise.all(inspections.slice(i, i + SCAN_CONCURRENCY).map(inspect => inspect()))
    }
    checkAccess()
    if (product.startsWith('antigravity')) this.hasTranscripts = files.size > 0
    if (problems[source]) this.clear()
    else if (cacheable && revision === this.revision) this.snapshot = { files, failed: [...failedInspections], expires }
    return files
  }
}

export async function discoveredGenerationLogs(logs: readonly ListedLog[], env = process.env, home = homedir(), extraHomes?: readonly CodexHomeGrant[]) {
  const roots = await logRoots(env, home, undefined, extraHomes)
  const files = new Map<string, DiscoveredGenerationLog>()
  for (const log of logs) {
    const root = roots.paths[log.product].find(candidate => monitorPathAllowed(log.path, [candidate]))
    if (!root) continue
    try {
      const location = await roots.resolve(root, log.product)
      if (!location) continue
      const file = await inspectLog(log.path, location.root, root, location.grant)
      if (file) files.set(log.path, { ...file, ...(location.grant && { grant: location.grant }) })
    } catch { continue }
  }
  return files
}
