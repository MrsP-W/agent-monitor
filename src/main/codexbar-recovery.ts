import { execFile, type ExecException } from 'node:child_process'
import { promisify } from 'node:util'
import { attentionSources } from '../shared/native-decision.ts'
import { usageStale } from '../shared/usage-alerts.ts'
import type { LocalUsageSnapshot } from './ipc.ts'

type OpenFailure = 'missing' | 'open-failed'
export type CodexBarProblem = 'running' | OpenFailure | 'unrecovered'
type Notify = (problem: CodexBarProblem, observedAt: number) => boolean
type Run = (file: string, args: string[], options: { timeout: number }) => Promise<unknown>
type Attempt = { startedAt: number } & (
  | { state: 'launching' }
  | { state: 'launched'; launchedAt: number }
  | { state: 'failed'; reason: OpenFailure; pendingNotice: boolean }
)
type Outage = { busy: boolean; notified: boolean; count: number; attempt?: Attempt }

const commandOptions = { timeout: 10_000 }
const bundleId = 'com.steipete.codexbar'

function openFailure(error: unknown): OpenFailure {
  const failure = error as ExecException & { stderr?: string }
  // open 的普通非零退出和超时都不能说明应用未安装。
  if (failure?.code !== 1 || failure.killed || typeof failure.stderr !== 'string') return 'open-failed'
  const diagnostic = failure.stderr.trim()
  const missing = diagnostic === `LSCopyApplicationURLsForBundleIdentifier() failed while trying to determine the application with bundle identifier ${bundleId}.`
    || /\bkLSApplicationNotFoundErr\b|NSOSStatusErrorDomain Code=-10814\b/u.test(diagnostic)
    || /^Unable to find application (?:named|with bundle identifier) ['"]?com\.steipete\.codexbar['"]?\.?$/iu.test(diagnostic)
  return missing ? 'missing' : 'open-failed'
}

export class CodexBarRecovery {
  private latestQuotaAt: number | undefined
  private outage: Outage | undefined
  private disposed = false

  constructor(private readonly notify: Notify, private readonly enabled: () => boolean,
    private readonly run: Run = promisify(execFile), private readonly now: () => number = Date.now) {}

  private async processRunning(): Promise<boolean | undefined> {
    const uid = process.getuid?.()
    const args = uid === undefined ? [] : ['-u', String(uid)]
    try {
      await this.run('/usr/bin/pgrep', [...args, '-x', 'CodexBar'], commandOptions)
      return true
    } catch (error) {
      // pgrep 只有正常退出且退出码为 1 才表示没有匹配进程。
      const failure = error as ExecException
      return failure?.code === 1 && !failure.killed ? false : undefined
    }
  }

  dispose(): void {
    this.disposed = true
    this.outage = undefined
  }

  async observe(snapshot: LocalUsageSnapshot, readAt: number): Promise<void> {
    // 快照暂时读不到（待读或读取出错）时不判断，避免拿重开前的旧时间误报“没恢复”。
    if (this.disposed || snapshot.widgetState === 'pending' || snapshot.codex?.state === 'error' && snapshot.claude?.state === 'error') return
    if (snapshot.widgetState === 'not-installed') {
      this.latestQuotaAt = undefined
      this.outage = undefined
      return
    }
    for (const agent of attentionSources) {
      for (const quota of snapshot[agent]?.quotas ?? []) {
        this.latestQuotaAt = Math.max(this.latestQuotaAt ?? quota.observedAt, quota.observedAt)
      }
    }
    const observedAt = this.latestQuotaAt
    if (observedAt === undefined || !usageStale(observedAt, readAt)) {
      this.outage = undefined
      return
    }
    if (!this.enabled()) return
    const outage: Outage = this.outage ??= { busy: false, notified: false, count: 0 }
    const attempt = outage.attempt
    if (outage.busy || attempt?.state === 'launching') return
    const announce = (problem: CodexBarProblem) => {
      if (!outage.notified && this.enabled()) outage.notified = this.notify(problem, observedAt)
    }
    if (attempt?.state === 'launched' && readAt - attempt.launchedAt >= 3 * 60_000) announce('unrecovered')
    const canLaunch = !attempt || (outage.count < 2 && this.now() - attempt.startedAt >= 10 * 60_000
      && !(attempt.state === 'failed' && attempt.reason === 'missing'))
    const deferred = attempt?.state === 'failed' && attempt.pendingNotice && !outage.notified
    if (!canLaunch && !deferred) return
    outage.busy = true
    try {
      const running = await this.processRunning()
      if (this.disposed || this.outage !== outage || !this.enabled() || running === undefined) return
      if (running) {
        if (attempt?.state === 'failed') attempt.pendingNotice = false
        if (!attempt) announce('running')
        return
      }
      if (!canLaunch) {
        if (deferred) announce(attempt.reason)
        return
      }
      const startedAt = this.now()
      outage.count++
      outage.attempt = { state: 'launching', startedAt }
      try {
        await this.run('/usr/bin/open', ['-g', '-b', bundleId], commandOptions)
      } catch (error) {
        if (this.disposed || this.outage !== outage) return
        const reason = openFailure(error)
        outage.attempt = { state: 'failed', startedAt, reason, pendingNotice: true }
        announce(reason)
        return
      }
      if (this.disposed || this.outage !== outage) return
      outage.attempt = { state: 'launched', startedAt, launchedAt: this.now() }
    } finally {
      outage.busy = false
    }
  }
}
