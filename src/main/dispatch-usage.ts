import { access, constants, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { LocalDailyUsage, LocalUsage } from './ipc.ts'
import { dayKeyOf, parseDailyUsage } from './monitor-usage.ts'
import { PolledCommand, runCommand } from './polled-command.ts'

interface DispatchUsage { tokens: number; costUSD?: number; daily: LocalDailyUsage[] }

const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

function parse(text: string, now: number): DispatchUsage {
  const root: unknown = JSON.parse(text)
  const row = Array.isArray(root) ? root.find(item => item?.provider === 'codex') : undefined
  if (!row || !Number.isSafeInteger(row.last30DaysTokens) || row.last30DaysTokens < 0 || !Array.isArray(row.daily) || row.currencyCode !== 'USD') {
    throw new Error('CodexBar 的用量格式不认识')
  }
  return { tokens: row.last30DaysTokens, ...(amount(row.last30DaysCostUSD) && { costUSD: row.last30DaysCostUSD }),
    daily: parseDailyUsage(row.daily.map((day: Record<string, unknown> | null) =>
      ({ dayKey: day?.date, totalTokens: day?.totalTokens, costUSD: day?.totalCost })), now) }
}

/**
 * 派活和审查用的 Codex 有自己的主目录，CodexBar 的快照只数默认目录。
 * 用 CodexBar 自带的命令按同一口径数这一份。
 */
export class DispatchUsageReader {
  /** null 表示这台电脑没有派活目录；读失败时沿用上次的结果。 */
  private readonly polled = new PolledCommand<DispatchUsage | null | undefined>(
    (now, controller) => this.query(now, controller), previous => previous)

  constructor(private readonly home: string, private readonly applications = '/Applications') {}

  /** @param refresh - 窗口看不见时不重跑，沿用上次的结果。 */
  read(now: number, refresh: boolean) {
    return refresh ? this.polled.read(now, 300_000) : Promise.resolve(this.polled.last)
  }

  private async query(now: number, controller: AbortController): Promise<DispatchUsage | null> {
    const home = await realpath(this.home)
    const root = join(home, 'agent-tools/codex-home')
    // 链到别处的目录不数，免得和默认目录算重。
    if (await realpath(join(root, 'sessions')).catch(() => null) !== join(root, 'sessions')) return null
    for (const applications of [this.applications, join(home, 'Applications')]) {
      const command = join(applications, 'CodexBar.app/Contents/Helpers/CodexBarCLI')
      if (!await access(command, constants.X_OK).then(() => true, () => false)) continue
      if (controller.signal.aborted) break
      // 不加 --refresh 时，隔一阵没跑过的第一次会交回旧的合计，少掉中间几天。
      const text = await runCommand(command, ['cost', '--provider', 'codex', '--json', '--json-only', '--provider-native-only', '--days', '30', '--refresh'],
        home, { HOME: home, PATH: '/usr/bin:/bin', CODEX_HOME: root }, controller)
      if (text) return parse(text, now)
      break
    }
    throw new Error('没读到派活用量')
  }

  cancel() { return this.polled.cancel() }
}

/** 把派活那份加进 CodexBar 的 Codex 用量；只加快照里有的项。没读到时标明不完整。 */
export function addDispatchUsage(codex: LocalUsage, extra: DispatchUsage | null | undefined): LocalUsage {
  if (extra === null || codex.tokenScope !== 'last30days' || codex.tokens === undefined || codex.tokenObservedAt === undefined) return codex
  if (!extra) return { ...codex, partial: true }
  const { tokens, cost, daily } = codex
  // 快照还停在昨天时不补今天，免得把只有派活的数当成今天的全部。
  const last = dayKeyOf(new Date(codex.tokenObservedAt))
  const days = new Map(daily?.map(day => [day.dayKey, day]))
  for (const day of extra.daily) {
    if (day.dayKey > last) continue
    const base = days.get(day.dayKey)
    days.set(day.dayKey, base ? { ...base,
      ...(base.tokens !== undefined && { tokens: base.tokens + (day.tokens ?? 0) }),
      ...(base.costUSD !== undefined && { costUSD: base.costUSD + (day.costUSD ?? 0) }) } : day)
  }
  return { ...codex, tokens: tokens + extra.tokens,
    ...(daily && { daily: [...days.values()].sort((a, b) => a.dayKey < b.dayKey ? -1 : 1) }),
    ...(cost?.scope === 'last30days' && extra.costUSD !== undefined && { cost: { ...cost, amount: cost.amount + extra.costUSD } }) }
}
