import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatCli } from './chat-cli.ts'
import { PolledCommand, runCommand } from './polled-command.ts'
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
    return await runCommand(binary.path, args, cwd, { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      BROWSER: '/usr/bin/false', PATH: cwd + ':' + env.PATH }, controller)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export class AgyUsageReader {
  private visible = false
  private justShown = false
  // 失败也要替换结果，交回本轮 CodexBar 读数。
  private readonly polled = new PolledCommand<LocalUsage | undefined>((now, controller) => this.query(now, controller), () => undefined)

  constructor(private readonly cli: ChatCli, private readonly enabled: () => boolean) {}

  setVisible(visible: boolean): void {
    if (visible !== this.visible) this.justShown = visible
    this.visible = visible
  }

  read(now: number): Promise<LocalUsage | undefined> {
    const gap = this.justShown ? 60_001 : 300_000
    this.justShown = false
    return this.enabled() ? this.polled.read(now, gap) : Promise.resolve(undefined)
  }

  private async query(now: number, controller: AbortController): Promise<LocalUsage | undefined> {
    const text = await runAgy(this.cli, ['usage', '--json'], controller)
    if (text) return parseAgyUsage(text, now)
  }

  cancel() { return this.polled.cancel() }
}
