import { access, constants, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { LocalDailyUsage, LocalUsage } from './ipc.ts'
import { dayKeyOf, parseDailyUsage } from './monitor-usage.ts'
import { PolledCommand, runCommand } from './polled-command.ts'

/** `day` 是统计到哪天；`incomplete` 表示有的模型没算出金额，或这次没读到、沿用上次的。 */
interface DispatchUsage { day: string; tokens: number; costUSD?: number; daily: LocalDailyUsage[]; incomplete?: true }

const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

function parse(text: string, now: number): DispatchUsage {
  const root: unknown = JSON.parse(text)
  const row = Array.isArray(root) ? root.find(item => item?.provider === 'codex') : undefined
  if (!row || !Number.isSafeInteger(row.last30DaysTokens) || row.last30DaysTokens < 0 || !Array.isArray(row.daily) || row.currencyCode !== 'USD') {
    throw new Error('CodexBar 的用量格式不认识')
  }
  const unpriced = !amount(row.last30DaysCostUSD) || row.daily.some((day: Record<string, unknown> | null) => !amount(day?.totalCost))
  return { day: dayKeyOf(new Date(now)), ...(unpriced && { incomplete: true }), tokens: row.last30DaysTokens, ...(amount(row.last30DaysCostUSD) && { costUSD: row.last30DaysCostUSD }),
    daily: parseDailyUsage(row.daily.map((day: Record<string, unknown> | null) =>
      ({ dayKey: day?.date, totalTokens: day?.totalTokens, costUSD: day?.totalCost })), now) }
}

/**
 * 派活和审查用的 Codex 有自己的主目录，CodexBar 的快照只数默认目录。
 * 用 CodexBar 自带的命令按同一口径数这一份。
 */
export class DispatchUsageReader {
  /** null 表示这台电脑没有另外的派活记录；读失败时沿用上次的结果，并标明不完整。 */
  private readonly polled = new PolledCommand<DispatchUsage | null | undefined>(
    (now, controller) => this.query(now, controller), previous => previous ? { ...previous, incomplete: true } : undefined)

  constructor(private readonly home: string, private readonly enabled = () => true, private readonly applications = '/Applications') {}

  /** @param refresh - 窗口看不见时不重跑，沿用上次的结果。 */
  read(now: number, refresh: boolean): Promise<DispatchUsage | null | undefined> {
    if (!this.enabled()) return Promise.resolve(null)
    return refresh ? this.polled.read(now, 300_000) : Promise.resolve(this.polled.last)
  }

  private async query(now: number, controller: AbortController): Promise<DispatchUsage | null> {
    const home = await realpath(this.home)
    const root = join(home, 'agent-tools/codex-home')
    const real = (path: string) => realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    const [own, usual] = await Promise.all([real(join(root, 'sessions')), real(join(home, '.codex/sessions'))])
    // 两个目录无论谁链到谁，只要是同一份记录就不再数一遍。
    if (own !== join(root, 'sessions') || own === usual) return null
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

/** 把派活那份加进 CodexBar 的 Codex 用量；快照里没有的合计不拿派活的数顶替。没读到或不是同一天的不加，只标明不完整。 */
export function addDispatchUsage(codex: LocalUsage, extra: DispatchUsage | null | undefined): LocalUsage {
  const at = codex.tokenObservedAt ?? codex.observedAt
  if (extra === null || at === undefined) return codex
  // 两份都是到当天为止的 30 天合计，差一天就不是同一段时间。
  if (!extra || extra.day !== dayKeyOf(new Date(at))) return { ...codex, incomplete: true }
  const { tokens, cost, daily } = codex
  const days = new Map(daily?.map(day => [day.dayKey, day]))
  for (const day of extra.daily) {
    const base = days.get(day.dayKey)
    days.set(day.dayKey, base ? { ...base,
      ...(base.tokens !== undefined && { tokens: base.tokens + (day.tokens ?? 0) }),
      ...(base.costUSD !== undefined && { costUSD: base.costUSD + (day.costUSD ?? 0) }) } : day)
  }
  // 快照有用量却没给每日记录时，每日柱图里只有派活那份。
  const incomplete = extra.incomplete || (!daily && tokens !== 0)
  return { ...codex, ...(incomplete && { incomplete: true }),
    ...(tokens !== undefined && { tokens: tokens + extra.tokens }),
    ...(days.size > 0 && { daily: [...days.values()].sort((a, b) => a.dayKey < b.dayKey ? -1 : 1) }),
    ...(cost?.scope === 'last30days' && extra.costUSD !== undefined && { cost: { ...cost, amount: cost.amount + extra.costUSD } }) }
}
