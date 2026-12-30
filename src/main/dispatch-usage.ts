import { access, constants, realpath } from 'node:fs/promises'
import { matchesCodexHome, type CodexHomeGrant } from './codex-home-grant.ts'
import { join } from 'node:path'
import type { LocalDailyUsage, LocalUsage } from './ipc.ts'
import { dayKeyOf, parseDailyUsage } from './monitor-usage.ts'
import { PolledCommand, runCommand } from './polled-command.ts'

/** `day` 是统计到哪天；`incomplete` 表示有的日子缺用量或金额，或这次没读到、沿用上次的。 */
interface DispatchUsage { day: string; tokens: number; costUSD?: number; daily: LocalDailyUsage[]; incomplete?: true }

const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

function parse(text: string, now: number): DispatchUsage {
  const root: unknown = JSON.parse(text)
  const row = Array.isArray(root) ? root.find(item => item?.provider === 'codex') : undefined
  if (!row || !Number.isSafeInteger(row.last30DaysTokens) || row.last30DaysTokens < 0 || !Array.isArray(row.daily) || row.currencyCode !== 'USD') {
    throw new Error('CodexBar 的用量格式不认识')
  }
  const unpriced = !amount(row.last30DaysCostUSD) || row.daily.some((day: Record<string, unknown> | null) => !amount(day?.totalCost) || !amount(day?.totalTokens))
  return { day: dayKeyOf(new Date(now)), ...(unpriced && { incomplete: true }), tokens: row.last30DaysTokens, ...(amount(row.last30DaysCostUSD) && { costUSD: row.last30DaysCostUSD }),
    daily: parseDailyUsage(row.daily.map((day: Record<string, unknown> | null) =>
      ({ dayKey: day?.date, totalTokens: day?.totalTokens, costUSD: day?.totalCost })), now) }
}

const outdated = (previous: DispatchUsage | null | undefined) => previous ? { ...previous, incomplete: true as const } : undefined

/**
 * 派活和审查用的 Codex 有自己的主目录，CodexBar 的快照只数默认目录。
 * 用 CodexBar 自带的命令按同一口径数这一份。只数设置里列着、而且还是当初那个的目录。
 */
export class DispatchUsageReader {
  private polled = this.open()

  constructor(private readonly home: string, private readonly grants: () => readonly CodexHomeGrant[],
    private readonly enabled = () => true, private readonly applications = '/Applications') {}

  /** null 表示没有另外的派活记录要加；读失败或等太久时沿用上次的结果，并标明不完整。 */
  private open() {
    return new PolledCommand<DispatchUsage | null | undefined>((now, controller) => this.query(now, controller), outdated, outdated)
  }

  /** @param refresh - 窗口看不见时不重跑，沿用上次的结果。 */
  async read(now: number, refresh: boolean): Promise<DispatchUsage | null | undefined> {
    if (!this.enabled()) return null
    const { polled } = this
    if (!refresh) return polled.last
    const value = await polled.read(now, 300_000)
    // 等的时候授权变了，这份就不能用了。
    if (polled === this.polled) return value
  }

  /** 目录授权变了：停下正在跑的，忘掉读过的，旧请求也写不回来。 */
  reset() {
    void this.polled.cancel()
    this.polled = this.open()
  }

  private async query(now: number, controller: AbortController): Promise<DispatchUsage | null | undefined> {
    const home = await realpath(this.home)
    const place = join(home, 'agent-tools/codex-home')
    // 登记时记的是真实位置，这个目录是链接时也要对得上。
    const root = await realpath(place).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return place
      throw error
    })
    const grants = this.grants(), grant = grants.find(item => item.path === root)
    // 登记过的目录后来换成了通往别处的链接：不读，也不当成没有这一份。
    if (!grant) return grants.some(item => item.path === place) ? undefined : null
    // 换成了别的目录时不读，也不沿用旧数；设置页会请用户重新选。
    if (!await matchesCodexHome(grant)) return undefined
    const usual = await realpath(join(home, '.codex/sessions')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    // 默认目录链到这里时是同一份记录，不再数一遍。
    if (grant.sessions === usual) return null
    for (const applications of [this.applications, join(home, 'Applications')]) {
      const command = join(applications, 'CodexBar.app/Contents/Helpers/CodexBarCLI')
      if (!await access(command, constants.X_OK).then(() => true, () => false)) continue
      if (controller.signal.aborted) break
      // 不加 --refresh 时，隔一阵没跑过的第一次会交回旧的合计，少掉中间几天。
      const text = await runCommand(command, ['cost', '--provider', 'codex', '--json', '--json-only', '--provider-native-only', '--days', '30', '--refresh'],
        home, { HOME: home, PATH: '/usr/bin:/bin', CODEX_HOME: grant.path }, controller)
      // 跑命令时目录可能被换掉，换了就不用这次的数。
      if (text) return await matchesCodexHome(grant) ? parse(text, now) : undefined
      break
    }
    throw new Error('没读到派活用量')
  }

  cancel() { return this.polled.cancel() }
}

const windowStart = (now: number) => { const day = new Date(now); return dayKeyOf(new Date(day.getFullYear(), day.getMonth(), day.getDate() - 29)) }

/**
 * 把派活那份加进 CodexBar 的 Codex 用量；快照里没有的合计不拿派活的数顶替。没读到时只标明不完整。
 * 两份都统计到今天，30 天合计才能直接相加；有一份停在前一天时，改用还在 30 天内的每日记录加总，并标明不完整。
 */
export function addDispatchUsage(codex: LocalUsage, extra: DispatchUsage | null | undefined, now: number): LocalUsage {
  const at = codex.tokenObservedAt ?? codex.observedAt
  if (extra === null || at === undefined) return codex
  if (!extra) return { ...codex, incomplete: true }
  const { tokens, cost, daily } = codex
  const days = new Map(daily?.map(day => [day.dayKey, day]))
  const plus = (one: number | undefined, other: number | undefined) => one === undefined ? other : one + (other ?? 0)
  // 有哪天只有用量或只有金额，合计就少了一块。
  const partial = [...daily ?? [], ...extra.daily].some(day => day.tokens === undefined || day.costUSD === undefined)
  for (const day of extra.daily) {
    const base = days.get(day.dayKey)
    const tokens = plus(base?.tokens, day.tokens), costUSD = plus(base?.costUSD, day.costUSD)
    days.set(day.dayKey, { dayKey: day.dayKey, ...(tokens !== undefined && { tokens }), ...(costUSD !== undefined && { costUSD }) })
  }
  const today = dayKeyOf(new Date(now))
  const current = extra.day === today && dayKeyOf(new Date(at)) === today
  const recent = [...days.values()].filter(day => day.dayKey >= windowStart(now) && day.dayKey <= today).sort((a, b) => a.dayKey < b.dayKey ? -1 : 1)
  const sum = (key: 'tokens' | 'costUSD') => recent.reduce((total, day) => total + (day[key] ?? 0), 0)
  // 快照有用量却没给每日记录时，每日柱图里只有派活那份。
  const incomplete = !current || extra.incomplete || partial || (!daily && tokens !== 0)
  return { ...codex, ...(incomplete && { incomplete: true }),
    ...(tokens !== undefined && { tokens: current ? tokens + extra.tokens : sum('tokens') }),
    ...(recent.length > 0 && { daily: recent }),
    ...(cost?.scope === 'last30days' && { cost: { ...cost, amount: current ? cost.amount + (extra.costUSD ?? 0) : sum('costUSD') } }),
    ...(cost?.scope === 'today' && { cost: { ...cost, amount: cost.amount + (extra.daily.find(day => day.dayKey === cost.dayKey)?.costUSD ?? 0) } }) }
}
