import { access, constants, readdir, realpath, stat } from 'node:fs/promises'
import { matchesCodexHome, type CodexHomeGrant } from './codex-home-grant.ts'
import { join } from 'node:path'
import type { LocalDailyUsage, LocalUsage } from './ipc.ts'
import { dayKeyOf, parseDailyUsage } from './monitor-usage.ts'
import { PolledCommand, runCommand } from './polled-command.ts'

/** 近 30 天的用量。`incomplete` 表示有的日子缺用量或金额，或这份已经旧了。 */
interface Usage { tokens: number; costUSD?: number; daily: LocalDailyUsage[]; incomplete?: true }
/** 默认目录和派活目录同一批数出来的合计。`at` 是开始数的时候，`day` 是那天。 */
interface CodexTotal extends Usage { at: number; day: string }

const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const plus = (one: number | undefined, other: number | undefined) => one === undefined ? other : one + (other ?? 0)

/** 命令没数完时交回的是旧数，或者没有合计，这时返回空。 */
function parse(text: string, now: number): Usage | undefined {
  const root: unknown = JSON.parse(text)
  const row = Array.isArray(root) ? root.find(item => item?.provider === 'codex') : undefined
  if (!row || !Array.isArray(row.daily) || row.currencyCode !== 'USD') throw new Error('CodexBar 的用量格式不认识')
  if (row.historyCoverageIsEstablished === false || !Number.isSafeInteger(row.last30DaysTokens) || row.last30DaysTokens < 0) return
  const unpriced = !amount(row.last30DaysCostUSD) || row.daily.some((day: Record<string, unknown> | null) => !amount(day?.totalCost) || !amount(day?.totalTokens))
  return { ...(unpriced && { incomplete: true }), tokens: row.last30DaysTokens, ...(amount(row.last30DaysCostUSD) && { costUSD: row.last30DaysCostUSD }),
    daily: parseDailyUsage(row.daily.map((day: Record<string, unknown> | null) =>
      ({ dayKey: day?.date, totalTokens: day?.totalTokens, costUSD: day?.totalCost })), now) }
}

function add(one: Usage, other: Usage): Usage {
  const days = new Map(one.daily.map(day => [day.dayKey, day]))
  for (const day of other.daily) {
    const base = days.get(day.dayKey), tokens = plus(base?.tokens, day.tokens), costUSD = plus(base?.costUSD, day.costUSD)
    days.set(day.dayKey, { dayKey: day.dayKey, ...(tokens !== undefined && { tokens }), ...(costUSD !== undefined && { costUSD }) })
  }
  const costUSD = plus(one.costUSD, other.costUSD)
  return { ...((one.incomplete || other.incomplete) && { incomplete: true }), tokens: one.tokens + other.tokens, ...(costUSD !== undefined && { costUSD }),
    daily: [...days.values()].sort((a, b) => a.dayKey < b.dayKey ? -1 : 1) }
}

/**
 * 目录里有哪些对话，按文件名里的编号认：拷贝、搬动、归档和 Codex 压缩旧记录都不改它。只列文件名，不打开。
 * 三十天没动过的不在统计范围里，不列。有认不出编号的，交回空。
 */
async function sessionIds(home: string, now: number): Promise<string[] | undefined> {
  const ids: string[] = []
  for (const root of ['sessions', 'archived_sessions']) {
    const files = await readdir(join(home, root), { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const file of files) {
      if (!file.isFile() || !/^[^.].*\.jsonl(?:\.zst)?$/u.test(file.name)) continue
      // 刚好被压缩或搬走的查不到时间，照样算上。
      const at = await stat(join(file.parentPath, file.name)).then(info => info.mtimeMs, () => now)
      if (now - at > 31 * 86_400_000) continue
      const found = file.name.toLowerCase().match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gu)
      if (!found) return
      ids.push(...found)
    }
  }
  return ids
}

/**
 * 派活和审查用的 Codex 有自己的主目录，CodexBar 的快照只数默认目录。
 * 用 CodexBar 自带的命令把两边放在同一批里数，再相加：不和快照相加，它是更早时候统计的，中间搬动过记录就会多算。
 * 只数设置里列着、而且还是当初那个的目录。
 */
export class DispatchUsageReader {
  private polled = this.open()

  constructor(private readonly home: string, private readonly grants: () => readonly CodexHomeGrant[],
    private readonly enabled = () => true, private readonly applications = '/Applications') {}

  /** 读失败或等太久时沿用上一批。 */
  private open() {
    return new PolledCommand<CodexTotal | null | undefined>((now, controller) => this.query(now, controller), previous => previous)
  }

  /**
   * null 表示没有派活目录，快照就是全部；空表示给不出合计，或两边有同一个对话，只能用快照那份。
   * @param refresh - 窗口看不见时不重跑，沿用上一批。
   */
  async read(now: number, refresh: boolean): Promise<CodexTotal | null | undefined> {
    if (!this.enabled()) return null
    const { polled } = this
    const value = refresh ? await polled.read(now, 300_000) : polled.last
    // 等的时候目录授权变了，这份就不能用了。
    if (polled !== this.polled) return
    if (!value) return value
    // 隔了一天，今天用了多少和 30 天从哪天算起都变了。
    if (value.day !== dayKeyOf(new Date(now))) return
    return now - value.at > 600_000 ? { ...value, incomplete: true } : value
  }

  /** 目录授权变了：停下正在跑的，忘掉读过的，旧请求也写不回来。 */
  reset() {
    void this.polled.cancel()
    this.polled = this.open()
  }

  private async query(now: number, controller: AbortController): Promise<CodexTotal | null | undefined> {
    const started = performance.now(), day = dayKeyOf(new Date(now))
    const home = await realpath(this.home), usualHome = join(home, '.codex'), extraHome = join(home, 'agent-tools/codex-home')
    const grant = this.grants().find(item => item.path === extraHome)
    if (!grant) return null
    // 换成了别的目录时不读，也不沿用旧数；设置页会请用户重新选。
    if (!await matchesCodexHome(grant)) return
    const command = await this.command(home)
    // 不加 --refresh 时，隔一阵没跑过的第一次会交回旧的合计，少掉中间几天。没数完就接着数，通常再跑一次就好。
    const count = async (codexHome: string, args: string[]) => {
      for (let times = 0; times < 3; times++) {
        const text = await runCommand(command, ['cost', '--provider', 'codex', '--json', '--json-only', ...args, '--days', '30', '--refresh'],
          home, { HOME: home, PATH: '/usr/bin:/bin', CODEX_HOME: codexHome }, controller)
        if (!text) break
        const usage = parse(text, now)
        if (usage) return usage
      }
      throw new Error('没读到 Codex 用量')
    }
    // 数之前和数之后各看一次两边有哪些对话，正在数时搬动的也认得出。
    const before = [await sessionIds(extraHome, now), await sessionIds(usualHome, now)]
    // 两条命令共用 CodexBar 的缓存，要一先一后。别的工具的用量 CodexBar 算在默认那份里，这里不再数一遍。
    const extra = await count(extraHome, ['--provider-native-only'])
    const usual = await count(usualHome, [])
    const after = [await sessionIds(extraHome, now), await sessionIds(usualHome, now)]
    if (!await matchesCodexHome(grant)) return
    if (dayKeyOf(new Date(now + performance.now() - started)) !== day) throw new Error('数的时候跨了一天')
    const [extraIds, usualIds] = [0, 1].map(side => before[side] && after[side] && [...before[side], ...after[side]])
    if (!extraIds || !usualIds) return
    const known = new Set(usualIds)
    if (extraIds.some(id => known.has(id))) return
    return { ...add(usual, extra), at: now, day }
  }

  private async command(home: string) {
    for (const applications of [this.applications, join(home, 'Applications')]) {
      const command = join(applications, 'CodexBar.app/Contents/Helpers/CodexBarCLI')
      if (await access(command, constants.X_OK).then(() => true, () => false)) return command
    }
    throw new Error('没装 CodexBar 命令')
  }

  cancel() { return this.polled.cancel() }
}

/** 把快照里 Codex 的用量换成两边的合计；没有合计时只标明不完整。额度仍用快照的。 */
export function withDispatchUsage(codex: LocalUsage, total: CodexTotal | null | undefined): LocalUsage {
  if (total === null || codex.observedAt === undefined) return codex
  if (!total) return { ...codex, incomplete: true }
  const { cost: _cost, ...rest } = codex
  return { ...rest, tokens: total.tokens, tokenScope: 'last30days', tokenObservedAt: total.at, daily: total.daily, ...(total.incomplete && { incomplete: true }),
    ...(total.costUSD !== undefined && { cost: { amount: total.costUSD, currency: 'USD', kind: 'estimate', scope: 'last30days' } }) }
}
