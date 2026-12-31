import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { matchesCodexHome, sameCodexHome, type CodexHomeGrant } from './codex-home-grant.ts'
import type { MonitorTray } from './monitor-tray.ts'
import { samePrintDispatches } from '../shared/chat-decision.ts'
import { inspectLog, logIdentity, readChanges, sameRevision, scanCancelled,
  type DiscoveredGenerationLog, type GrantedGenerationLog, type ListedLog } from './generation-access.ts'
import { LogDirectory, logRoots, POLL_MS, PRINT_FLUSH_MS, RECONCILE_MS, SCAN_CONCURRENCY, scanFailure, watchRoot,
  type ConfigCache, type ScanProblems, type SourceHealth, type SourceName, type WatchRoot } from './generation-directory.ts'
import { InitialCardReader, INITIAL_RETRY_MS } from './generation-baseline.ts'
import { contentGeneration, needsAudit, needsVerification, READ_BLOCK_BYTES, versionChanged } from './generation-verification.ts'
import { readGenerationSlice } from './generation-slice.ts'

export { logIdentity, monitorPathAllowed, sameLogAccess, type ListedLog, type DiscoveredGenerationLog, type GrantedGenerationLog } from './generation-access.ts'
export { codexHomeCandidates, discoveredGenerationLogs, PRINT_FLUSH_MS, resolveCodexHome, type SourceHealth } from './generation-directory.ts'
export { readGenerationSlice } from './generation-slice.ts'
export type { GenerationProcess, GenerationProcesses as GenerationProcessCounts } from '../shared/generation-process.ts'
export { classifyGenerationProcesses, generationProcesses, isGenerationGuiBundle } from './generation-processes.ts'

// 新日志可能在同轮创建并写完，启动时也要复查最近几份。
const INITIAL_RECENT_FILES = 3

function listedFiles(files: ReadonlyMap<string, GrantedGenerationLog>) {
  return Array.from(files, ([path, file]) => ({
    path, product: file.product, identity: logIdentity(file), size: file.size, stamp: file.stamp,
    ...(file.printDispatchTimes !== undefined && { printDispatchTimes: file.printDispatchTimes }),
    ...(file.cursorRevision && { cursorRevision: file.cursorRevision }),
  }))
}

function sessionPaths(sessionIds: unknown) {
  const active = new Set<string>()
  if (Array.isArray(sessionIds)) for (const id of sessionIds) {
    if (typeof id !== 'string') continue
    const separator = id.indexOf(':')
    const path = id.slice(separator + 1)
    if (separator > 0) active.add(path)
  }
  return active
}

export class GenerationMonitor {
  private readonly directories = new Map<string, LogDirectory>()
  windowListing: {
    logs: ReadonlyMap<string, GrantedGenerationLog>
    ids: string[]
    health: Record<SourceName, SourceHealth>
    failed: ReadonlySet<string>
  } | undefined
  private readonly cards = new InitialCardReader(() => this.discovered, () => this.notifyVersionChange())
  private readonly dirtyWindowLogs = new Set<string>()
  private windowLogs = new Map<string, GrantedGenerationLog>()
  private unverified = new Map<string, GrantedGenerationLog>()
  private readonly activeUntil = new Map<string, number>()
  private pending: { result: ReturnType<GenerationMonitor['scan']>; active: Set<string>; forceFull: boolean } | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private backgroundPoll: ReturnType<typeof setTimeout> | undefined
  private readonly auditDeadlines = new Map<string, number>()
  private auditTimer: ReturnType<typeof setTimeout> | undefined
  private nextAudit = Infinity
  private auditing = false
  private notifiedVersion = false
  private closed = false
  private homesRevision = 0
  private changed = false
  discovered = new Map<string, GrantedGenerationLog>()
  failedInspections = new Set<string>()
  health: Record<SourceName, SourceHealth> | null = null

  private readonly config: ConfigCache = {}
  unreadableLogs: (ListedLog & { size: number; identity: string })[] = []
  private readonly autoHomes = new Map<string, CodexHomeGrant>()
  private unavailableHomes = new Set<string>()
  /** 设置里会写「有目录需要重新选择」的那些：授权对不上的，和外接盘拔掉等暂时读不到的。 */
  private awayHomes = new Set<string>()

  constructor(private readonly onChange?: (revoked?: readonly string[]) => void, private readonly env = process.env, private readonly home = homedir(),
    private readonly subscribe: WatchRoot = watchRoot, private extraHomes?: readonly CodexHomeGrant[],
    private readonly visible = () => true, private readonly baseline?: Pick<MonitorTray, 'needsBaseline' | 'awaitingBaseline' | 'observeLogs' | 'observeFailed'>) {}

  setExtraHomes(homes: readonly CodexHomeGrant[]): void {
    this.homesRevision++
    for (const old of this.extraHomes ?? this.autoHomes.values()) {
      if (homes.some(home => home.volume === old.volume && sameCodexHome(home, old))) continue
      const root = join(old.path, 'sessions')
      this.directories.get(root)?.close()
      this.directories.delete(root)
      this.unavailableHomes.delete(old.path)
      this.awayHomes.delete(old.path)
      for (const cache of [this.discovered, this.unverified, this.windowLogs]) for (const [path, log] of cache) {
        if (log.grant?.path !== old.path) continue
        cache.delete(path)
        this.auditDeadlines.delete(path)
        this.activeUntil.delete(path)
      }
      this.unreadableLogs = this.unreadableLogs.filter(log => !log.path.startsWith(root + sep))
      for (const id of this.failedInspections) if (id.startsWith('codex:' + root + sep)) this.failedInspections.delete(id)
    }
    this.extraHomes = homes
    this.armAudit()
  }

  initialRecordChanged = (id: string, offset: number, card: string) => {
    const path = id.slice(id.indexOf(':') + 1)
    const file = this.windowLogs.get(path)
    const records = file?.initialRecords
    if (!file || !records?.changed.has(offset)) return false
    return this.cards.changed(file, records.cards, card)
  }

  releaseInitialRecords(pending: (sessionId: string) => boolean) {
    for (const cache of [this.discovered, this.unverified, this.windowLogs]) for (const [path, log] of cache) {
      if (log.initialRecords && !pending(log.product + ':' + path)) delete log.initialRecords
    }
  }

  private readonly wake = (reason: 'change' | 'registration', path?: string) => {
    if (this.closed) return
    if (path) {
      if (this.windowLogs.has(path)) this.dirtyWindowLogs.add(path)
      else for (const listed of this.windowLogs.keys()) if (listed.startsWith(path + sep)) this.dirtyWindowLogs.add(listed)
    }
    this.changed ||= reason === 'change'
    if (this.timer) return
    this.timer = setTimeout(() => this.flushChanges(false), this.visible() ? 250 : POLL_MS)
  }

  private flushChanges(heartbeat: boolean) {
    clearTimeout(this.timer)
    this.timer = undefined
    let notify = heartbeat || this.changed
    this.changed = false
    for (const directory of this.directories.values()) if (directory.reconcileRegistration()) notify = true
    if (notify) {
      clearTimeout(this.backgroundPoll)
      this.onChange?.()
    }
  }

  private notifyVersionChange() {
    if (this.closed || this.notifiedVersion) return
    this.notifiedVersion = true
    this.onChange?.()
  }

  private syncAudits() {
    for (const path of this.auditDeadlines.keys()) {
      const file = this.discovered.get(path) ?? this.unverified.get(path)
      if (!file || !needsAudit(file)) this.auditDeadlines.delete(path)
    }
    for (const [path, file] of this.discovered) {
      if (needsAudit(file)) this.auditDeadlines.set(path, file.verification.auditAt)
    }
    const now = Date.now()
    for (const [path, file] of this.unverified) {
      if (!needsAudit(file)) continue
      const scheduled = this.auditDeadlines.get(path) ?? 0
      const retry = scheduled > now ? scheduled : now + POLL_MS
      this.auditDeadlines.set(path, Math.max(file.verification.auditAt, retry, file.retry?.at ?? 0))
    }
    this.armAudit()
  }

  private armAudit() {
    if (this.closed || this.auditing) return
    let next = Infinity
    for (const at of this.auditDeadlines.values()) next = Math.min(next, at)
    if (next === this.nextAudit) return
    clearTimeout(this.auditTimer)
    this.auditTimer = undefined
    this.nextAudit = next
    if (next === Infinity) return
    this.auditTimer = setTimeout(() => {
      this.auditTimer = undefined
      this.nextAudit = Infinity
      this.auditing = true
      void this.auditLogs().catch(() => {
        if (this.closed) return
        const now = Date.now()
        for (const [path, at] of this.auditDeadlines) if (at <= now) this.auditDeadlines.set(path, now + POLL_MS)
      }).finally(() => { this.auditing = false; this.armAudit() })
    }, Math.max(0, next - Date.now()))
  }

  private async auditLogs() {
    const paths = new Set<string>()
    for (const [path, at] of this.auditDeadlines) if (at <= Date.now()) paths.add(path)
    const before = new Map(this.discovered)
    // 在途扫描也可能先发布改写。以等待之前的版本为准，同时检查窗口仍持有的清单。
    await this.pending?.result
    if (this.closed || !paths.size) return
    await this.verifiedFiles(new Date(), paths)
    const changed = (listing: ReadonlyMap<string, GrantedGenerationLog>) => {
      if (listing.size !== this.discovered.size) return true
      for (const [path, file] of listing) if (versionChanged(file, this.discovered.get(path))) return true
      return false
    }
    if (changed(before) || (this.windowListing && changed(this.windowLogs))) this.notifyVersionChange()
  }

  private checkHomes(homes: readonly CodexHomeGrant[] | undefined, current = () => true) {
    const revision = this.homesRevision
    return () => { if (this.closed || !current() || homes !== this.extraHomes || revision !== this.homesRevision) throw scanCancelled }
  }

  // 桌面跳转也要检查所有已授权目录里的冷会话。
  async resumeCatalog(product: 'codex' | 'claude', targetRoot?: string) {
    try {
      const { files, complete } = await this.collectCatalog(product, targetRoot)
      return complete ? files : undefined
    }
    catch (error) { if (error !== scanCancelled) throw error }
  }

  /**
   * 项目用量要读的全部日志，个别文件不可读时照样给出其余的。归档只看当前主目录，其他目录只授权了 sessions。
   * @param current - 不再需要时返回假，还没看的目录和文件就不看了。
   */
  async usageLogs(products: readonly ('codex' | 'claude')[], current?: () => boolean) {
    const homes = this.extraHomes
    const checkAccess = this.checkHomes(homes, current)
    const catalogs = await Promise.all(products.map(product => this.collectCatalog(product, undefined, current)))
    const grants = new Set<CodexHomeGrant>()
    const logs = products.flatMap((agent, i) => [...catalogs[i]!.files].map(([path, file]) => {
      if (file.grant) grants.add(file.grant)
      return { id: agent + ':' + path, agent, path: file.path, home: file.configRoot, dev: String(file.dev), ino: String(file.ino),
        mtime: file.mtime, created: file.created, ...(file.grant && { grant: file.grant }) }
    }))
    const primaryHome = async () => {
      if (!products.includes('codex')) return
      const roots = await logRoots(this.env, this.home, undefined, homes, this.autoHomes, this.config, checkAccess)
      try {
        const primary = await realpath(dirname(roots.paths.codex[0]!))
        const info = await stat(primary, { bigint: true })
        return { home: primary, dev: String(info.dev), ino: String(info.ino) }
      } catch { /* 主目录不存在，没有归档。 */ }
    }
    const archive = await primaryHome()
    checkAccess()
    return { logs, archive, incomplete: catalogs.some(catalog => !catalog.complete || catalog.revoked),
      /** 交付前再核对一次授权，扫描期间目录被换掉或主目录改了就不交付。 */
      verify: async () => {
        for (const grant of grants) if (!await matchesCodexHome(grant, checkAccess)) return false
        const primary = await primaryHome()
        checkAccess()
        return primary?.home === archive?.home && primary?.dev === archive?.dev && primary?.ino === archive?.ino
      } }
  }

  private async collectCatalog(product: 'codex' | 'claude', targetRoot?: string, current?: () => boolean) {
    const problems: ScanProblems = { codex: false, claude: false, antigravity: false }
    const homes = this.extraHomes
    const checkAccess = this.checkHomes(homes, current)
    const roots = await logRoots(this.env, this.home, problems, homes, this.autoHomes, this.config, checkAccess)
    const files = new Map<string, GrantedGenerationLog & { historical: boolean }>()
    const seen = new Set<string>()
    let complete = true
    // 授权失效的目录整个读不到。用量要说明没算全；续跑只看读得到的目录，不受影响。
    let revoked = false
    for (const path of roots.paths[product]) {
      try {
        checkAccess()
        const location = await roots.resolve(path, product)
        checkAccess()
        if (!location) { revoked = true; continue }
        const { root, configRoot, grant } = location
        if (seen.has(root)) continue
        seen.add(root)
        const dir = new LogDirectory(path, root, root, grant)
        const inactive = new Map<string, DiscoveredGenerationLog>()
        const failed = new Set<string>()
        const active = await dir.scan(product, new Date(), problems, new Set(), failed, checkAccess, !targetRoot || configRoot === targetRoot ? inactive : undefined)
        checkAccess()
        if (grant && !await matchesCodexHome(grant, checkAccess)) { revoked = true; continue }
        if (failed.size) complete = false
        for (const [listed, file] of inactive) files.set(listed, { ...file, product, configRoot, checkAccess, ...(grant && { grant }), historical: true })
        for (const [listed, file] of active) files.set(listed, { ...file, product, configRoot, checkAccess, ...(grant && { grant }), historical: false })
      } catch (error) { scanFailure(error, problems, product) }
    }
    checkAccess()
    return { files, complete: complete && !problems[product], revoked }
  }

  async files(now = new Date(), sessionIds: unknown = []) {
    return listedFiles((await this.verifiedFiles(now, sessionPaths(sessionIds))).discovered)
  }

  async windowFiles(now = new Date(), sessionIds: unknown = [], background = false, currentPage = () => true) {
    // 日志变化与后台保底采样共用一次推送，下一次窗口取清单时重新计时。
    if (!currentPage()) return []
    clearTimeout(this.backgroundPoll)
    if (background) this.backgroundPoll = setTimeout(() => this.flushChanges(true), 10_000)
    const verified = await this.verifiedFiles(now, sessionPaths(sessionIds), currentPage)
    if (!currentPage()) return []
    if (!verified.health) return []
    this.dirtyWindowLogs.clear()
    this.windowLogs = new Map([...verified.discovered].filter(([path, file]) => this.sameGeneration(path, file)))
    const files = listedFiles(this.windowLogs)
    this.windowListing = { logs: this.windowLogs, ids: files.map(file => file.product + ':' + file.path),
      health: verified.health, failed: verified.failedInspections }
    this.baseline?.observeLogs(files)
    this.baseline?.observeLogs(verified.unreadable)
    this.baseline?.observeFailed(verified.failedInspections)
    return files
  }

  invalidateWindow() {
    this.windowLogs = new Map()
    this.windowListing = undefined
    this.dirtyWindowLogs.clear()
    clearTimeout(this.backgroundPoll)
  }

  private windowLogCurrent(path: string, file: GrantedGenerationLog) {
    const latest = this.discovered.get(path)
    return this.sameGeneration(path, file) && latest?.stamp === file.stamp &&
      !this.dirtyWindowLogs.has(path) && !file.grewPastListing && !latest.grewPastListing
  }

  async verifyWindowIssue(id: string, currentPage: () => boolean, beforeNotice = false) {
    const path = id.slice(id.indexOf(':') + 1)
    const file = this.windowLogs.get(path)
    if (!file || !currentPage()) return false
    const checkAccess = () => {
      if (!currentPage() || !this.sameGeneration(path, file)) throw scanCancelled
      file.checkAccess?.()
    }
    const before = this.discovered.get(path)
    if (beforeNotice && before && (needsAudit(before) || file.product.startsWith('antigravity'))) {
      await this.verifiedFiles(new Date(), new Set([path]), currentPage, true)
      if (versionChanged(before, this.discovered.get(path))) this.notifyVersionChange()
      if (!currentPage() || !this.windowLogCurrent(path, file)) return false
      // 新转录已结束而命令行日志尚未刷盘时，给未判明的文件头一个短暂的补写窗口。
      if (file.product.startsWith('antigravity') && Date.now() < file.mtime + PRINT_FLUSH_MS) {
        const dir = this.directories.get(join(this.home, '.gemini', file.product, 'brain'))
        if (dir && Date.now() < dir.pendingPrintUntil) return false
      }
    }
    const latest = await inspectLog(path, file.root, file.grant ? join(file.grant.path, 'sessions') : file.root, file.grant, checkAccess).catch(() => null)
    if (!currentPage()) return false
    if (latest && sameRevision(file, latest) && this.windowLogCurrent(path, file) &&
      (!beforeNotice || !needsAudit(this.discovered.get(path)!))) return true
    this.activeUntil.set(path, Date.now() + RECONCILE_MS)
    return false
  }

  async deferChangedIssues(failed: Set<string>, ids: ReadonlySet<string>, current: () => boolean) {
    const candidates = [...ids].filter(id => !failed.has(id))
    let stale = false
    for (let i = 0; i < candidates.length && current(); i += SCAN_CONCURRENCY) {
      await Promise.all(candidates.slice(i, i + SCAN_CONCURRENCY).map(async id => {
        if (await this.verifyWindowIssue(id, current)) return
        failed.add(id)
        stale = true
      }))
    }
    return stale
  }

  deferStaleWindowLogs(failed: Set<string>) {
    let stale = false
    for (const [path, file] of this.windowLogs) {
      if (this.windowLogCurrent(path, file)) continue
      this.activeUntil.set(path, Date.now() + RECONCILE_MS)
      failed.add(file.product + ':' + path)
      stale = true
    }
    return stale
  }

  private sameGeneration(path: string, file: GrantedGenerationLog) {
    const current = this.discovered.get(path)
    return !this.closed && !!current && current.checkAccess === file.checkAccess && current.grant === file.grant &&
      current.rewrites === file.rewrites && current.cursorRevision === file.cursorRevision &&
      samePrintDispatches(current.printDispatchTimes, file.printDispatchTimes)
  }

  private async verifyWindowGrowth(path: string, file: GrantedGenerationLog, stamp: string, rewritten: boolean) {
    if (!this.sameGeneration(path, file)) return false
    const latest = this.discovered.get(path)!
    const state = latest.verification!
    if (!rewritten && stamp === latest.stamp && !needsAudit(latest)) return true
    const due = state.auditAt
    if (!rewritten && Date.now() < due) {
      state.pending = true
      this.auditDeadlines.set(path, due)
      this.armAudit()
      return true
    }
    if (rewritten && file.rewrites && !readChanges.get(file.rewrites)?.truncated) {
      readChanges.set(file.rewrites, { truncated: false, rewritten: true })
    }
    await this.pending?.result
    if (this.sameGeneration(path, file)) await this.verifiedFiles(new Date(), new Set([path]))
    if (versionChanged(latest, this.discovered.get(path))) this.notifyVersionChange()
    return this.sameGeneration(path, file) && !rewritten && this.discovered.get(path)!.verification!.fullAt >= due
  }

  async readWindow(path: string, offset: number, max: number) {
    const file = this.windowLogs.get(path)
    if (!file) return null
    const current = () => this.windowLogs.get(path) === file && this.sameGeneration(path, file)
    const checkAccess = () => { if (!current()) throw scanCancelled; file.checkAccess?.() }
    if (!current()) return null
    const slice = await readGenerationSlice(file.path, offset, max, [file.root], file, undefined, file, checkAccess)
    return current() ? slice : null
  }

  private verifiedFiles(now: Date, active: Set<string>, current = () => true, forceFull = false): ReturnType<GenerationMonitor['scan']> {
    const pending = this.pending
    if (pending) {
      if ((!forceFull || pending.forceFull) && [...active].every(path => pending.active.has(path))) return pending.result
      return pending.result.then(result => current() ? this.verifiedFiles(now, active, current, forceFull) : result)
    }
    const result = this.scan(now, active, forceFull).finally(() => { this.pending = undefined })
    this.pending = { active, result, forceFull }
    return result
  }

  private async scan(now: Date, requested: Set<string>, forceFull: boolean) {
    while (!this.closed) {
      const homes = this.extraHomes
      try { return await this.scanRoots(now, requested, forceFull, homes, this.checkHomes(homes)) }
      catch (error) { if (error !== scanCancelled) throw error }
    }
    return { discovered: new Map<string, GrantedGenerationLog>(), health: null, failedInspections: new Set<string>(), unreadable: [] }
  }

  private async scanRoots(now: Date, requested: Set<string>, forceFull: boolean, homes: readonly CodexHomeGrant[] | undefined, checkAccess: () => void) {
    const time = now.getTime()
    const active = new Set(requested)
    for (const [path, until] of this.activeUntil) {
      if (time < until) active.add(path)
      else this.activeUntil.delete(path)
    }
    const initial: { path: string; mtime: number; created: number }[] = []
    const problems: ScanProblems = { codex: false, antigravity: false, claude: false }
    const health: Record<SourceName, SourceHealth> = { codex: 'missing', antigravity: 'missing', claude: 'missing' }
    const roots = await logRoots(this.env, this.home, problems, homes, this.autoHomes, this.config, checkAccess)
    const live = new Set<string>()
    const invalid = new Set<string>()
    const away = new Set(homes?.map(grant => grant.path))
    const unverified = new Map<string, GrantedGenerationLog>()
    const discovered = new Map<string, GrantedGenerationLog>()
    let sliceMismatch = false
    // 任何入口的扫描都可能顺带完成其他会话的到期补验，补验查出改写时必须推送窗口刷新。
    let auditRewrite = false
    const checks: { path: string; file: GrantedGenerationLog; previous: GrantedGenerationLog | undefined }[] = []
    const unreadable: typeof this.unreadableLogs = []
    const failedInspections = new Set<string>()
    for (const product of Object.keys(roots.paths) as ListedLog['product'][]) {
      const source = product === 'antigravity-cli' ? 'antigravity' : product
      const seen = new Set<string>()
      for (const path of roots.paths[product]) {
        try {
          checkAccess()
          const location = await roots.resolve(path, product)
          checkAccess()
          if (!location) { invalid.add(dirname(path)); continue }
          const { root: canonical, configRoot, grant } = location
          if (grant) away.delete(grant.path)
          const st = await stat(canonical)
          checkAccess()
          if (!st.isDirectory() || seen.has(canonical)) continue
          seen.add(canonical)
          live.add(path)
          health[source] = 'ok'
          const identity = `${st.dev}:${st.ino}:${st.mode}`
          let dir = this.directories.get(path)
          const initialDirectory = !dir
          if (!dir || dir.identity !== identity || dir.canonical !== canonical ||
              dir.grant?.identity !== grant?.identity || dir.grant?.volume !== grant?.volume) {
            dir?.close()
            dir = new LogDirectory(path, canonical, identity, grant)
            this.directories.set(path, dir)
          }
          dir.prepare(now.getTime(), this.onChange && this.wake, this.subscribe, product.startsWith('antigravity'))
          const failed = new Set<string>()
          const scanned = await dir.scan(product, now, problems, active, failed, checkAccess, undefined, forceFull)
          checkAccess()
          if (grant && !await matchesCodexHome(grant, checkAccess)) { invalid.add(dirname(path)); continue }
          checkAccess()
          for (const id of failed) {
            failedInspections.add(id)
            const path = id.slice(product.length + 1)
            const previous = this.discovered.get(path) ?? this.unverified.get(path)
            if (previous) unverified.set(path, previous)
          }
          for (const [path, file] of scanned) {
            const previous = this.discovered.get(path) ?? this.unverified.get(path)
            if (initialDirectory) {
              if (file.mtime >= time - RECONCILE_MS) initial.push({ path, mtime: file.mtime, created: file.created })
            } else if (previous ? !sameRevision(previous, file) : file.mtime >= time - RECONCILE_MS) {
              this.activeUntil.set(path, time + RECONCILE_MS)
            }
            if (previous && this.discovered.has(path) && previous.path === file.path && previous.configRoot === configRoot &&
              previous.checkAccess === dir.checkOpen && previous.grant?.identity === grant?.identity && samePrintDispatches(previous.printDispatchTimes, file.printDispatchTimes) &&
              !(forceFull && requested.has(path) && needsAudit(previous)) && !needsVerification(file, previous)) discovered.set(path, previous)
            else checks.push({ path, file: { ...file, product, configRoot, checkAccess: dir.checkOpen, ...(dir.grant && { grant: dir.grant }) }, previous })
          }
        } catch (error) { scanFailure(error, problems, source) }
      }
    }
    initial.sort((a, b) => b.mtime - a.mtime)
    for (const [index, file] of initial.entries()) {
      if (index < INITIAL_RECENT_FILES || (file.created > 0 && file.mtime - file.created >= POLL_MS)) {
        this.activeUntil.set(file.path, Math.min(time, file.mtime) + RECONCILE_MS)
      }
    }
    checkAccess()
    const priority = (path: string) => requested.has(path) ? 2 : active.has(path) ? 1 : 0
    checks.sort((a, b) => priority(b.path) - priority(a.path) ||
      Number(this.failedInspections.has(a.file.product + ':' + a.path)) - Number(this.failedInspections.has(b.file.product + ':' + b.path)) ||
      b.file.mtime - a.file.mtime)
    // 同一批的读取互不共用，整批结束后下一批沿用相同位置的缓冲区。
    const buffers: Buffer[] = []
    const verify = async ({ path, file, previous }: (typeof checks)[number], slot: number) => {
      if (previous && (previous.dev !== file.dev || previous.ino !== file.ino)) previous = undefined
      let retryAt = previous?.retry?.stamp === file.stamp ? previous.retry.at : 0
      const id = file.product + ':' + path
      const firstBaseline = !previous?.digest && !!this.baseline?.needsBaseline(id)
      if (time >= retryAt) {
        retryAt = 0
        try {
          checkAccess()
          const buffer = buffers[slot] ??= Buffer.allocUnsafe(READ_BLOCK_BYTES)
          const verified = await contentGeneration(file, previous, firstBaseline, forceFull && requested.has(path), checkAccess, buffer)
          checkAccess()
          if (verified) {
            sliceMismatch ||= verified.sliceMismatch
            const log: GrantedGenerationLog = verified.log
            if (previous?.verification?.pending && (log.rewrites !== previous.rewrites || log.cursorRevision !== previous.cursorRevision)) auditRewrite = true
            log.verifyWindowGrowth = (stamp, rewritten) => this.verifyWindowGrowth(path, log, stamp, rewritten)
            // 窗口持有的清单对象可能早于后来通过的补验，读取时以当前发现结果判断是否仍待核验。
            log.latestVerification = () => this.sameGeneration(path, log) ? this.discovered.get(path) : undefined
            log.recordWindowSlice = (offset, bytes) => {
              if (!this.sameGeneration(path, log)) return
              const state = this.discovered.get(path)!.verification!
              const end = offset + bytes.length
              const digest = createHash('sha256').update(bytes).digest('base64')
              state.slices.set(`${log.stamp}:${offset}:${end}:${digest}`, { offset, end, digest })
              this.auditDeadlines.set(path, state.auditAt)
              this.armAudit()
            }
            discovered.set(path, log)
            // 后台扫描也可能最先读通首轮失败的文件，窗口再取清单时文件可能已被替换。
            if (!previous?.digest && this.baseline?.awaitingBaseline(id)) {
              this.baseline.observeLogs([{ path, product: file.product, size: log.size, identity: logIdentity(log) }])
            }
            return
          }
        } catch (error) {
          if (error === scanCancelled) throw error
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EACCES' || code === 'EPERM') retryAt = time + POLL_MS
        }
        if (firstBaseline) retryAt = time + INITIAL_RETRY_MS
      }
      failedInspections.add(id)
      const observation = previous ?? file
      unverified.set(path, { ...observation, retry: { at: retryAt, stamp: file.stamp } })
      if (!observation.digest) unreadable.push({ path, product: file.product, size: observation.size, identity: logIdentity(observation) })
    }
    for (let i = 0; !this.closed && i < checks.length; i += SCAN_CONCURRENCY) {
      checkAccess()
      await Promise.all(checks.slice(i, i + SCAN_CONCURRENCY).map(verify))
    }
    buffers.length = 0
    checkAccess()
    for (const path of this.activeUntil.keys()) if (!discovered.has(path) && !unverified.has(path)) this.activeUntil.delete(path)
    for (const [path, dir] of this.directories) if (!live.has(path)) { dir.close(); this.directories.delete(path) }
    for (const source of Object.keys(health) as SourceName[]) if (problems[source]) health[source] = 'error'
    this.health = health
    this.unreadableLogs = unreadable
    this.unverified = unverified
    this.discovered = discovered
    this.notifiedVersion = false
    this.failedInspections = failedInspections
    const revoked = [...invalid].filter(path => !this.unavailableHomes.has(path))
    this.unavailableHomes = invalid
    // 断开和接回都说一声，设置里的「有目录需要重新选择」才跟得上。暂时读不到的不算撤销，已有的对话留着。
    const moved = away.size !== this.awayHomes.size || [...away].some(path => !this.awayHomes.has(path))
    this.awayHomes = away
    this.syncAudits()
    if (this.baseline) this.cards.schedule()
    if (sliceMismatch || auditRewrite) this.notifyVersionChange()
    if (revoked.length || moved) this.onChange?.(revoked)
    return { discovered, health, failedInspections, unreadable }
  }

  close(): void {
    this.closed = true
    this.cards.close()
    clearTimeout(this.auditTimer)
    this.auditTimer = undefined
    this.nextAudit = Infinity
    this.auditDeadlines.clear()
    clearTimeout(this.timer)
    clearTimeout(this.backgroundPoll)
    for (const dir of this.directories.values()) dir.close()
    this.directories.clear()
    this.autoHomes.clear()
    delete this.config.entry
    this.unreadableLogs = []
    this.unverified.clear()
    this.invalidateWindow()
    this.discovered.clear()
    this.failedInspections.clear()
    this.activeUntil.clear()
  }
}

export async function collectGenerationLogs(now = new Date(), env = process.env, home = homedir(), extraHomes?: readonly CodexHomeGrant[]) {
  const monitor = new GenerationMonitor(undefined, env, home, undefined, extraHomes)
  try {
    const logs = await monitor.files(now)
    assert(monitor.health)
    return { logs, health: monitor.health }
  }
  finally { monitor.close() }
}

export async function listGenerationLogs(now = new Date(), env = process.env, home = homedir(), extraHomes?: readonly CodexHomeGrant[]): Promise<ListedLog[]> {
  return (await collectGenerationLogs(now, env, home, extraHomes)).logs
}
