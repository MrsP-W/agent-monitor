import { spawn } from 'node:child_process'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { kill } from 'node:process'
import { outputLimit, type ChatCli } from './chat-cli.ts'
import type { LocalQuota, LocalUsage } from './ipc.ts'

function parseAgyUsage(text: string, observedAt: number): LocalUsage | undefined {
  const result = JSON.parse(text)
  const groups = result?.command?.data?.groups
  if (result?.status !== 'SUCCESS' || result.command?.name !== 'usage' || !Array.isArray(groups)) return
  const quotas: LocalQuota[] = []
  for (const row of groups) {
    const group = row?.name === 'Gemini Models' ? 'Gemini' : row?.name === 'Claude and GPT models' ? 'Claude/GPT' : undefined
    if (!group || !Array.isArray(row.buckets)) continue
    for (const bucket of row.buckets) {
      const windowMinutes = bucket?.window === '5h' ? 300 : bucket?.window === 'weekly' ? 10080 : undefined
      const left = bucket?.remaining_fraction
      if (!windowMinutes || !Number.isFinite(left) || left < 0 || left > 1) continue
      // 尚未消耗的窗口可能没有重置时间。沿用主进程快照的来源标记，和日志读数区分。
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
      quotas.push({ group, windowMinutes, usedPercent: 100 - left * 100, observedAt, source: 'codexbar',
        ...(Number.isFinite(reset) && { resetsAt: reset }) })
    }
  }
  if (quotas.length) return { state: 'ok', observedAt, groupedQuotas: true, quotas }
}

function run(path: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, controller: AbortController): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const { signal } = controller
    const child = spawn(path, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const output: Buffer[] = []
    let bytes = 0
    // 命令退出后也要结束仍持有输出管道的子进程，否则收不到 close。
    const stop = () => {
      if (!child.pid) return
      try { kill(-child.pid, 'SIGKILL') } catch { /* 进程组已退出。 */ }
    }
    const timer = setTimeout(() => controller.abort(), 60_000)
    signal.addEventListener('abort', stop)
    const collect = (chunk: Buffer, stdout: boolean) => {
      bytes += chunk.length
      if (bytes > outputLimit) controller.abort()
      else if (stdout) output.push(chunk)
    }
    child.stdout.on('data', chunk => collect(chunk, true))
    child.stderr.on('data', chunk => collect(chunk, false))
    child.once('error', reject)
    child.once('exit', stop)
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      resolve(code === 0 && !signal.aborted ? Buffer.concat(output).toString('utf8') : undefined)
    })
  })
}

/** 在空文件夹里跑一条只读的 agy 命令；不会弹登录，也不会顺手更新自己。没装或没跑成时为空。 */
export async function runAgy(cli: ChatCli, args: string[], controller: AbortController): Promise<string | undefined> {
  const { signal } = controller
  const binary = await cli.discover('agy')
  if (!binary || signal.aborted) return
  // agy 可能是 #!/usr/bin/env node 脚本，补齐登录 Shell 的 PATH 以便从访达启动时也能找到 node。
  await cli.refreshShellEnvironment()
  if (signal.aborted) return
  const cwd = await mkdtemp(join(tmpdir(), 'agent-monitor-agy-'))
  try {
    // 同时拦住遵循 BROWSER 的登录流程和 macOS 上直接调用 open 的流程。
    await symlink('/usr/bin/false', join(cwd, 'open'))
    if (signal.aborted) return
    const env = cli.environment('agy', cli.home, binary)
    return await run(binary.path, args, cwd, { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      BROWSER: '/usr/bin/false', PATH: cwd + ':' + env.PATH }, controller)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export class AgyUsageReader {
  private visible = false
  private justShown = false
  private lastAttempt = -Infinity
  private latest: Promise<LocalUsage | undefined> = Promise.resolve(undefined)
  private settled: LocalUsage | undefined
  private controller: AbortController | undefined

  constructor(private readonly cli: ChatCli, private readonly enabled: () => boolean) {}

  setVisible(visible: boolean): void {
    if (visible !== this.visible) this.justShown = visible
    this.visible = visible
  }

  read(now: number): Promise<LocalUsage | undefined> {
    const elapsed = now - this.lastAttempt
    const due = elapsed >= 300_000 || (this.justShown && elapsed > 60_000)
    this.justShown = false
    if (!this.enabled()) return Promise.resolve(undefined)
    // 在途和节流期间复用上一次查询；失败也要替换结果，交回本轮 CodexBar 读数。
    if (this.controller || !due) return this.briefly()
    this.lastAttempt = now
    this.controller = new AbortController()
    this.latest = this.query(now, this.controller)
      .catch(() => undefined)
      .then(value => { this.settled = value; return value })
      .finally(() => { this.controller = undefined })
    return this.briefly()
  }

  /** 最多等 5 秒：命令卡住时先交回上一次的结果，不拖慢 Codex 和 Claude 的额度刷新。 */
  private briefly(): Promise<LocalUsage | undefined> {
    let timer: NodeJS.Timeout | undefined
    const wait = new Promise<LocalUsage | undefined>(resolve => { timer = setTimeout(() => resolve(this.settled), 5_000) })
    return Promise.race([this.latest, wait]).finally(() => clearTimeout(timer))
  }

  private async query(now: number, controller: AbortController): Promise<LocalUsage | undefined> {
    const text = await runAgy(this.cli, ['usage', '--json'], controller)
    if (text) return parseAgyUsage(text, now)
  }

  cancel() {
    this.controller?.abort()
    return this.latest
  }
}
