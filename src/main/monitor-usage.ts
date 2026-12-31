import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import type { AgyUsageReader } from './agy-usage.ts'
import { readApiCredits } from './api-credits.ts'
import { withDispatchUsage, type DispatchUsageReader } from './dispatch-usage.ts'
import type { LogUsageRequest } from './log-usage.ts'
import type { ProjectUsage } from '../shared/project-usage.ts'
import type { LocalDailyUsage, LocalQuota, LocalUsage, LocalUsageSnapshot } from './ipc.ts'
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const object = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
const date = (v: unknown): number => typeof v === 'string' ? Date.parse(v) : NaN
export const dayKeyOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

/** Days kept in a provider's daily series, ending on the local day of the read. */
export const DAILY_USAGE_DAYS = 30

const isDayKey = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
/** 30 天里最早的那天。 */
const firstDay = (now: number) => { const day = new Date(now); return dayKeyOf(new Date(day.getFullYear(), day.getMonth(), day.getDate() - (DAILY_USAGE_DAYS - 1))) }

/**
 * Read CodexBar's per-day rows into an ascending series of at most thirty local days ending today.
 * Rows for one day are merged field by field: a tokens-only row and a cost-only row make one day.
 * A field given two different values for a day is unknown for that day; a day whose fields all disagree keeps its
 * key, so totals built from it can be marked incomplete. Malformed and future days are left out.
 */
export function parseDailyUsage(input: unknown, now: number): LocalDailyUsage[] {
  if (!Array.isArray(input)) return []
  const today = new Date(now)
  const first = firstDay(now)
  const last = dayKeyOf(today)
  /** null marks a field whose rows disagree. */
  const days = new Map<string, { tokens?: number | null; costUSD?: number | null }>()
  const merge = (seen: number | null | undefined, value: number) => seen === undefined || seen === value ? value : null
  for (const entry of input) {
    const row = object(entry); const dayKey = row?.dayKey
    if (!row || !isDayKey(dayKey) || dayKey < first || dayKey > last) continue
    const [year = 0, month = 0, day = 0] = dayKey.split('-').map(Number)
    if (dayKeyOf(new Date(year, month - 1, day)) !== dayKey) continue
    const tokens = row.totalTokens; const cost = row.costUSD
    const item = days.get(dayKey) ?? {}
    if (finite(tokens) && Number.isSafeInteger(tokens) && tokens >= 0) item.tokens = merge(item.tokens, tokens)
    if (finite(cost) && cost >= 0) item.costUSD = merge(item.costUSD, cost)
    days.set(dayKey, item)
  }
  return [...days].sort(([a], [b]) => a < b ? -1 : 1).flatMap(([dayKey, { tokens, costUSD }]) => {
    const known = { ...(typeof tokens === 'number' ? { tokens } : {}), ...(typeof costUSD === 'number' ? { costUSD } : {}) }
    return Object.keys(known).length || tokens === null || costUSD === null ? [{ dayKey, ...known }] : []
  })
}

/** Parse CodexBar's public widget snapshot; stale/reset values remain marked, never current. */
export function parseWidgetSnapshot(input: unknown, now: number): LocalUsageSnapshot {
  const root = object(input); const entries = root?.entries
  const result: LocalUsageSnapshot = {}
  if (!Array.isArray(entries)) return result
  const generated = date(root?.generatedAt)
  if (Number.isFinite(generated) && generated <= now) result.widgetUpdatedAt = generated
  for (const entry of entries) {
    const e = object(entry); const provider = e?.provider
    if (!e || (provider !== 'codex' && provider !== 'antigravity' && provider !== 'claude')) continue
    const observedAt = date(e.updatedAt ?? root?.generatedAt)
    if (!Number.isFinite(observedAt) || observedAt > now) continue
    result.widgetUpdatedAt = Math.max(result.widgetUpdatedAt ?? observedAt, observedAt)
    const quotas: LocalQuota[] = []
    const rows = Array.isArray(e.usageRows) ? e.usageRows.map(object).filter(row => row !== undefined) : []
    const groupOf = (row: Record<string, unknown>) => {
      if (provider !== 'antigravity') return
      const title = String(row.title ?? '')
      const id = String(row.id ?? '')
      if (/^Gemini\b/iu.test(title) || id.startsWith('antigravity-quota-summary-gemini-')) return 'Gemini'
      if (/^Claude\/GPT\b/iu.test(title) || id.startsWith('antigravity-quota-summary-3p-')) return 'Claude/GPT'
    }
    const grouped = rows.some(row => groupOf(row) !== undefined)
    const windows = grouped || rows.some(row => object(row.window)) ? rows : [e.primary, e.secondary].map(window => ({ window } as Record<string, unknown>))
    for (const row of windows) {
      const window = object(row.window)
      const used = window?.usedPercent
      if (!finite(used) || used < 0 || used > 100) continue
      const reset = date(window?.resetsAt); const minutes = window?.windowMinutes
      const label = typeof row.title === 'string' ? row.title.slice(0, 48) : undefined
      const group = groupOf(row)
      quotas.push({ usedPercent: used, observedAt, source: 'codexbar', ...(group && { group }), ...(label && { label }),
        ...(finite(minutes) && minutes > 0 ? { windowMinutes: minutes } : {}), ...(Number.isFinite(reset) ? { resetsAt: reset } : {}) })
    }
    const item: LocalUsage = { state: 'ok', observedAt, ...(grouped && { groupedQuotas: true }), ...(quotas.length > 0 && { quotas }) }
    if (provider === 'codex' && finite(e.creditsRemaining) && e.creditsRemaining >= 0) {
      item.creditsRemaining = e.creditsRemaining
      item.creditsObservedAt = observedAt
    }
    const usage=object(e.tokenUsage);const usageAt=date(usage?.updatedAt)
    if(Number.isFinite(usageAt) && usageAt<=now) {
      const tokens=usage?.last30DaysTokens;const cost=usage?.last30DaysCostUSD
      if(finite(tokens) && Number.isSafeInteger(tokens) && tokens>=0) {item.tokens=tokens;item.tokenScope='last30days';item.tokenObservedAt=usageAt}
      if(finite(cost) && cost>=0) {item.cost={ amount:cost,currency:'USD',kind:'estimate',scope:'last30days' };item.tokenObservedAt=usageAt}
    }
    if (!item.cost && Array.isArray(e.dailyUsage)) {
      const day = dayKeyOf(new Date(observedAt))
      const amounts = e.dailyUsage.map(object).flatMap(row =>
        row?.dayKey === day && finite(row.costUSD) && row.costUSD >= 0 ? [row.costUSD] : [])
      const [amount] = amounts
      if (amounts.length === 1 && amount !== undefined) {
        item.cost = { amount, currency: 'USD', kind: 'estimate', scope: 'today', dayKey: day }
      }
    }
    const daily = parseDailyUsage(e.dailyUsage, now)
    if (daily.length) item.daily = daily
    // 统计过后换了一天或换了时区，合计里还带着移出 30 天的日子：按每日记录重新加。不看统计的时刻，换了时区它可能又落在今天。
    if (Array.isArray(e.dailyUsage) && e.dailyUsage.map(row => object(row)?.dayKey).some(key => isDayKey(key) && key < firstDay(now))) {
      const sum = (key: 'tokens' | 'costUSD') => daily.reduce((all, day) => all + (day[key] ?? 0), 0)
      if (item.tokens !== undefined && item.tokens > sum('tokens')) { item.tokens = sum('tokens'); item.incomplete = true }
      if (item.cost?.scope === 'last30days' && item.cost.amount > sum('costUSD') + 1e-6) { item.cost.amount = sum('costUSD'); item.incomplete = true }
    }
    result[provider] = item
  }
  return result
}

type ReadWidget = { snapshot?: LocalUsageSnapshot; readAt: number }
type WidgetFile = ReadWidget | 'error'

/** A snapshot read that can be abandoned: `text` settles when the reader exits, `kill` ends it now. */
export type SnapshotRead = { text: Promise<string>; kill(): void }

/**
 * Read CodexBar's snapshot in a child process. macOS may hold the open until the owner answers its access prompt;
 * a read inside this process would then keep a thread-pool thread, and the app could never exit.
 * @param command - program and leading arguments; the file path is appended.
 */
export function spawnSnapshotRead(file: string, command: readonly string[] = ['/bin/cat'],
  home = homedir(), applications = '/Applications'): SnapshotRead {
  let child: ReturnType<typeof execFile> | undefined
  const text = new Promise<string>((resolve, reject) => {
    // 检查与 open 都可能等待系统授权。exec 保证结束的是同一个子进程。
    const script = `file=$1
systemApp=$2
userApp=$3
shift 3
test ! -L "$file" || exit 65
if ! test -e "$file"; then
  if test -d "$systemApp" || test -d "$userApp"; then exec /usr/bin/stat -f '' "$file"; fi
  /usr/bin/stat -f '' "$file" || exit 66
fi
test -f "$file" || exit 65
exec "$@" "$file"`
    const args = ['-c', script, 'sh', file, join(applications, 'CodexBar.app'), join(home, 'Applications/CodexBar.app'), ...command]
    child = execFile('/bin/sh', args, { encoding: 'utf8', maxBuffer: 8_000_000, env: { LC_ALL: 'C' } }, (error, stdout, stderr) => {
      if (!error) resolve(stdout)
      else if (error.code === 65) reject(new Error('额度快照必须是普通文件'))
      else reject(Object.assign(new Error('额度快照读取失败'), /No such file or directory/u.test(String(stderr)) ? { code: 'ENOENT', missingApp: error.code === 66 } : {}))
    })
  })
  return { text, kill: () => { child?.kill('SIGKILL') } }
}

function parseWidgetFile(text: string, now?: number): WidgetFile {
  const readAt = Date.now()
  try {
    const snapshot = object(JSON.parse(text))
    return snapshot && Array.isArray(snapshot.entries) ? { snapshot: parseWidgetSnapshot(snapshot, now ?? readAt), readAt } : 'error'
  } catch { return 'error' }
}

/** 一次项目用量统计的范围。verify 在交付前复核目录授权。 */
export interface ProjectSource extends Omit<LogUsageRequest, 'now'> { antigravity: boolean; incomplete: boolean; verify(): Promise<boolean> }

/** One host owns the worker and its cache of decoded Antigravity databases. */
export class MonitorUsageReader {
  private readonly workers: { local?: Worker; logs?: Worker } = {}
  private readonly queues: { local?: Promise<unknown>; logs?: Promise<unknown> } = {}
  private projectRevision = 0
  private pendingProjects: Promise<ProjectUsage | null> | undefined
  private pending: Promise<LocalUsage> | undefined
  private lastLocal: LocalUsage = { state: 'missing' }
  private widgetRead: Promise<WidgetFile | 'pending'> | undefined
  private lateWidget: ReadWidget | undefined
  private closed = false
  private reading: SnapshotRead | undefined
  private readonly expectedExits = new WeakSet<Worker>()

  /**
   * @param readSnapshot - starts one snapshot read. At most one is alive at a time, and `close()` ends it.
   */
  constructor(private readonly workerFile: string | URL, private readonly home = homedir(),
    private readonly readSnapshot: (file: string) => SnapshotRead = file => spawnSnapshotRead(file, undefined, home),
    private readonly onWidgetRead?: (snapshot: LocalUsageSnapshot, readAt: number) => void,
    private readonly agy?: AgyUsageReader,
    private readonly onTrouble?: (...parts: unknown[]) => void,
    private readonly dispatch?: DispatchUsageReader) {}

  private report(...parts: unknown[]) {
    try { this.onTrouble?.(...parts) } catch { /* 不影响用量读取。 */ }
  }

  private readWidget(now?: number): Promise<WidgetFile> {
    const read = this.readSnapshot(join(this.home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar/widget-snapshot.json'))
    this.reading = read
    return read.text.then(text => parseWidgetFile(text, now),
      (error: NodeJS.ErrnoException & { missingApp?: boolean }): WidgetFile => error.code === 'ENOENT'
        ? { readAt: Date.now(), ...(error.missingApp && { snapshot: { widgetState: 'not-installed' } }) } : 'error')
      .finally(() => { if (this.reading === read) this.reading = undefined })
  }

  private sampleWidget(now?: number): Promise<WidgetFile | 'pending'> {
    if (this.closed) return Promise.resolve('error')
    if (this.lateWidget !== undefined) {
      const file = this.lateWidget
      this.lateWidget = undefined
      return Promise.resolve(file)
    }
    return this.widgetRead ??= new Promise((resolve) => {
      let timedOut = false
      const deadline = setTimeout(() => {
        timedOut = true
        resolve('pending')
      }, 3_000)
      void this.readWidget(now).then((file) => {
        clearTimeout(deadline)
        this.widgetRead = undefined
        resolve(file)
        if (!this.closed && file !== 'error') {
          if (timedOut && file.snapshot) this.lateWidget = file
          this.onWidgetRead?.(file.snapshot ?? {}, file.readAt)
        }
      })
    })
  }

  /** 同一个线程一次只处理一个请求，后面的排队。 */
  private request<T>(name: 'local' | 'logs', message: object, timeoutMs: number): Promise<T | undefined> {
    const run = (this.queues[name] ?? Promise.resolve()).then(() => this.send<T>(name, message, timeoutMs))
    this.queues[name] = run
    return run
  }

  private send<T>(name: 'local' | 'logs', message: object, timeoutMs: number): Promise<T | undefined> {
    if (this.closed) return Promise.resolve(undefined)
    let worker = this.workers[name]
    if (!worker) {
      // 日志由原生模块按目录句柄打开，Node 不登记这些文件号，关掉登记免得每次关闭都报警。
      try { worker = new Worker(this.workerFile, { trackUnmanagedFds: name !== 'logs' }) }
      catch (error) {
        this.report('用量工作线程启动失败', name, error)
        return Promise.resolve(undefined)
      }
      this.workers[name] = worker
      const created = worker
      let errored = false
      const reset = () => { if (this.workers[name] === created) delete this.workers[name] }
      created.on('error', error => {
        errored = true
        reset()
        if (!this.closed && !this.expectedExits.has(created)) this.report('用量工作线程出错', name, error)
      })
      created.once('exit', code => {
        reset()
        if (!errored && !this.closed && !this.expectedExits.has(created) && code !== 0) {
          this.report('用量工作线程退出', name, code)
        }
      })
    }
    const instance = worker
    return new Promise(resolve => {
      instance.ref()
      const finish = (value: T | undefined) => {
        clearTimeout(timeout)
        instance.off('message', finish).off('error', failed).off('exit', exited)
        instance.unref()
        resolve(value)
      }
      const failed = () => finish(undefined)
      const exited = (code: number) => {
        if (code === 0 && !this.closed && !this.expectedExits.has(instance)) {
          this.report('用量工作线程提前退出', name, code)
        }
        finish(undefined)
      }
      const timeout = setTimeout(() => {
        delete this.workers[name]
        this.expectedExits.add(instance)
        this.report('用量工作线程超时', name, timeoutMs)
        void instance.terminate()
        failed()
      }, timeoutMs)
      instance.once('message', finish).once('error', failed).once('exit', exited)
      instance.postMessage(message)
    })
  }

  private scan(now: number): Promise<LocalUsage> {
    return this.pending ??= this.request<LocalUsage>('local', { home: this.home, now }, 15_000)
      .then(value => {
        if (value?.state === 'error' && value.observedAt === undefined) this.report('用量工作线程内部出错', 'local')
        return value ?? { state: 'error' as const }
      }).finally(() => { this.pending = undefined })
  }

  /**
   * 目录授权变了，或开关了一家：丢掉正在进行的统计和读过的缓存，等着的请求按现在的设置重算。
   * @param codex - 和 Codex 有关时，左栏里派活的那份也重新数。
   */
  resetProjects(codex = true): void {
    if (codex) this.dispatch?.reset()
    this.projectRevision++
    const worker = this.workers.logs
    delete this.workers.logs
    if (worker) {
      this.expectedExits.add(worker)
      void worker.terminate()
    }
  }

  /** 按会话统计用量，供「项目用量」使用。首次要读一周的日志，放在单独的线程里，不耽误额度采样。 */
  projects(load: (current: () => boolean) => Promise<ProjectSource | undefined>): Promise<ProjectUsage | null> {
    return this.pendingProjects ??= (async () => {
      while (!this.closed) {
        const revision = this.projectRevision
        const now = Date.now(), current = () => !this.closed && revision === this.projectRevision
        const usage = await this.scanProjects(load, now, current).catch(error => {
          if (current()) this.report('项目用量统计失败', error)
          return null
        })
        if (revision === this.projectRevision) return usage
      }
      return null
    })().finally(() => { this.pendingProjects = undefined })
  }

  private async scanProjects(load: (current: () => boolean) => Promise<ProjectSource | undefined>, now: number, current: () => boolean): Promise<ProjectUsage | null> {
    const source = await load(current)
    if (!source || !current()) return null
    const result = await this.request<Partial<Pick<ProjectUsage, 'sessions' | 'days' | 'partial'>> & { state?: string }>('logs',
      { home: this.home, now, antigravity: source.antigravity, logs: { logs: source.logs, archive: source.archive, copies: source.copies, now } }, 120_000)
    if (result?.state === 'error') this.report('用量工作线程内部出错', 'logs')
    if (!result?.sessions || !result.days || !await source.verify()) return null
    return { at: now, sessions: result.sessions, days: result.days, partial: source.incomplete || !!result.partial }
  }

  /** 后台仍刷新额度，本地用量沿用上次扫描结果。 */
  async read(now?: number, scanLocal = true): Promise<LocalUsageSnapshot & { widgetReadAt?: number }> {
    const at = now ?? Date.now()
    const localSample = scanLocal ? this.scan(at).then(value => this.lastLocal = value) : this.lastLocal
    const [early, local, agy, apiCredits] = await Promise.all([
      this.sampleWidget(now),
      localSample,
      this.closed ? undefined : this.agy?.read(at),
      this.closed ? undefined : readApiCredits(this.home, at),
      this.closed ? undefined : this.dispatch?.read(at, scanLocal),
    ])
    // 都齐了再取一次派活的合计：等别的读数时可能刚数完、刚撤掉授权，也可能过了午夜。
    const dispatch = this.closed ? undefined : await this.dispatch?.read(now ?? Date.now(), false)
    // 快照也一样：等超时以后、别的还没好时刚读到的，这次就用上。
    const file = early === 'pending' && this.lateWidget !== undefined ? await this.sampleWidget() : early
    const result: LocalUsageSnapshot & { widgetReadAt?: number } = file === 'error'
      ? { codex: { state: 'error' }, claude: { state: 'error' }, antigravity: { state: 'error' } }
      : file === 'pending' ? { widgetState: 'pending' } : { ...file.snapshot, widgetReadAt: file.readAt }
    if (this.dispatch && result.codex) result.codex = withDispatchUsage(result.codex, dispatch)
    // 只替换额度，保留快照里的用量、费用和每日记录。断更检查仍使用原始快照。
    const widget = agy ? { ...result.antigravity, ...agy } : result.antigravity
    const state = local.state === 'error' || widget?.state === 'error' ? 'error' : widget?.state ?? local.state
    result.antigravity = { ...local, ...widget, ...(state && { state }), ...(widget?.tokens !== undefined && { partial: false }) }
    if (apiCredits !== undefined) result.apiCredits = apiCredits
    if (this.dispatch?.counting) result.counting = true
    return result
  }

  /** Release the worker and its decoded rows on host shutdown, and end a snapshot read still waiting on the system. */
  async close(): Promise<void> {
    this.closed = true
    const read = this.reading
    read?.kill()
    if (this.workers.local) this.expectedExits.add(this.workers.local)
    if (this.workers.logs) this.expectedExits.add(this.workers.logs)
    await Promise.all([this.agy?.cancel(), this.dispatch?.cancel(), read?.text.catch(() => {}), this.workers.local?.terminate(), this.workers.logs?.terminate()])
    delete this.workers.local
    delete this.workers.logs
  }
}
