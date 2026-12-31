import type { BigIntStats } from 'node:fs'
import { access, constants, lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { matchesCodexHome, type CodexHomeGrant } from './codex-home-grant.ts'
import { codexSessionBinding } from './codex-session-binding.ts'
import { listCodexDirectory, statFrom } from './codex-session-tree.ts'
import { logRoots } from './generation-directory.ts'
import type { LocalDailyUsage, LocalUsage } from './ipc.ts'
import { dayKeyOf, parseDailyUsage } from './monitor-usage.ts'
import { PolledCommand, runCommand } from './polled-command.ts'

/** 近 30 天的用量。`incomplete` 表示有的日子缺用量或金额，或这份已经旧了。 */
interface Usage { tokens: number; costUSD?: number; daily: LocalDailyUsage[]; incomplete?: true }
/** 默认目录和派活目录同一批数出来的合计。`at` 是开始数的时候，`day` 是那天。 */
interface CodexTotal extends Usage { at: number; day: string }

const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const plus = (one: number | undefined, other: number | undefined) => one === undefined ? other : one + (other ?? 0)

/** 命令没数完时交回的是旧数，或者没有合计，这时返回空。分支会话找不到来源时算不出它用了多少，其余的已经数完：照收，标明不完整。 */
function parse(text: string, now: number): Usage | undefined {
  const root: unknown = JSON.parse(text)
  const row = Array.isArray(root) ? root.find(item => item?.provider === 'codex') : undefined
  if (!row || !Array.isArray(row.daily) || row.currencyCode !== 'USD') throw new Error('CodexBar 的用量格式不认识')
  const unmetered = row.coverage?.unmetered > 0
  if ((row.historyCoverageIsEstablished === false && !unmetered) || !Number.isSafeInteger(row.last30DaysTokens) || row.last30DaysTokens < 0) return
  const daily = parseDailyUsage(row.daily.map((day: Record<string, unknown> | null) => ({ dayKey: day?.date, totalTokens: day?.totalTokens, costUSD: day?.totalCost })), now)
  // 有哪天缺用量或金额（同一天几条对不上的也算），合计就少了一块。
  const partial = unmetered || !amount(row.last30DaysCostUSD) || row.daily.some((day: Record<string, unknown> | null) => !amount(day?.totalCost) || !amount(day?.totalTokens))
    || daily.some(day => day.tokens === undefined || day.costUSD === undefined)
  return { ...(partial && { incomplete: true }), tokens: row.last30DaysTokens, ...(amount(row.last30DaysCostUSD) && { costUSD: row.last30DaysCostUSD }), daily }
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
 * 会话目录当时的样子：有哪些对话，和每层目录什么时候改过。只列文件名，不打开文件。
 * 对话按文件名里的编号认：拷贝、搬动、归档和 Codex 压缩旧记录都不改它。有认不出的，`known` 为假。
 * 目录里多了、少了、换了文件，改动时间都会变，数完再看一次就知道中途有没有搬动。
 * @param check - 每碰一个目录或文件以前核对一次，授权撤掉了就抛错。
 * @param grant - 不写时是当前主目录，会话和归档都看；归档从打开的目录往下看，不跟随链接。额外目录只授权了 sessions，从核对过的位置逐级列，也不跟随链接；有归档时不看里面，当作认不出。
 */
async function survey(home: string, now: number, check: () => void, grant?: CodexHomeGrant) {
  const ids = new Set<string>()
  let known = true, places = ''
  const place = (path: string, info: BigIntStats) => { places += [path, info.dev, info.ino, info.mtimeNs].join(':') + '\n' }
  const add = (name: string, info: BigIntStats) => {
    if (!/^[^.].*\.jsonl(?:\.zst)?$/iu.test(name) || stale(name, Number(info.mtimeMs), now)) return
    const found = name.toLowerCase().match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gu)
    if (!found) known = false
    found?.forEach(id => ids.add(id))
  }
  const visit = async (path: string, info: BigIntStats) => {
    place(path, info)
    check()
    for (const name of await (grant ? listCodexDirectory(grant, relative(grant.sessions, path), check) : readdir(path))) {
      check()
      const at = join(path, name), item = await lstat(at, { bigint: true })
      if (item.isDirectory()) await visit(at, item)
      else if (item.isFile()) add(name, item)
    }
  }
  check()
  const archive = join(home, 'archived_sessions'), archived = await lstat(archive).catch(missing)
  // 归档是链接时不跟过去，和项目用量一样；额外目录的归档没有授权，有就当作认不出。
  if (archived && (grant || !archived.isDirectory())) return { ids, known: false, places }
  const sessions = grant?.sessions ?? join(home, 'sessions')
  check()
  const info = await stat(sessions, { bigint: true }).catch(missing)
  if (info) await visit(sessions, info)
  if (archived) {
    check()
    const root = await open(archive, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      place(archive, await root.stat({ bigint: true }))
      check()
      for (const name of await codexSessionBinding().lookup(root.fd, '', true)) {
        check()
        // 归档里只该有文件；打不开的（链接、文件夹）说不清是什么，当作认不出。
        const item = await statFrom(root.fd, name).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') throw error })
        if (item) add(name, item)
        else known = false
      }
    } finally { await root.close() }
  }
  return { ids, known, places }
}

/** 三十天没动过的会话不在统计范围里。有的打包工具会把改动时间写成 1970 年，比文件名里的开始日期还早就不能信；文件名里没有日期的也说不准，都照样算在内。 */
function stale(name: string, changedAt: number, now: number) {
  const began = Date.parse(/^rollout-(\d{4}-\d{2}-\d{2})T/u.exec(name)?.[1] ?? '')
  return now - changedAt > 31 * 86_400_000 && changedAt > began - 86_400_000
}

/** 没有这个目录时当作空的，其他错误照常抛出。 */
function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

/**
 * 派活和审查用的 Codex 有自己的主目录，CodexBar 的快照只数默认目录。
 * 用 CodexBar 自带的命令把两边放在同一批里数，再相加：不和快照相加，它是更早时候统计的，中间搬动过记录就会多算。
 * 只数设置里列着、而且还是当初那个的目录。
 */
export class DispatchUsageReader {
  private polled = this.open()

  constructor(private readonly home: string, private readonly grants: () => readonly CodexHomeGrant[],
    private readonly enabled = () => true, private readonly applications = '/Applications', private readonly env = process.env) {}

  /** 读失败或等太久时沿用上一批。 */
  private open() {
    return new PolledCommand<CodexTotal | null | undefined>((now, controller) => this.query(now, controller), previous => previous)
  }

  /**
   * null 表示没有派活目录，快照就是全部；空表示给不出合计，或两边有同一个对话，只能用快照那份。
   * @param refresh - 窗口看不见时不重跑，沿用上一批。
   */
  async read(now: number, refresh: boolean): Promise<CodexTotal | null | undefined> {
    // 关着时不显示；交回空，再打开时先显示的那份就带着 ≥。
    if (!this.enabled()) return
    const { polled } = this
    const value = refresh ? await polled.read(now, 300_000) : polled.last
    // 等的时候目录授权变了，这份就不能用了。
    if (polled !== this.polled) return
    if (!value) return value
    // 隔了一天，今天用了多少和 30 天从哪天算起都变了。
    if (value.day !== dayKeyOf(new Date(now))) return
    return Math.abs(now - value.at) > 600_000 ? { ...value, incomplete: true } : value
  }

  /** 第一批还在数，先显示的是快照那份。 */
  get counting() { return this.enabled() && this.polled.first }

  /** 目录授权变了：停下正在跑的，忘掉读过的，旧请求也写不回来。 */
  reset() {
    void this.polled.cancel()
    this.polled = this.open()
  }

  private async query(now: number, controller: AbortController): Promise<CodexTotal | null | undefined> {
    const started = Date.now(), day = dayKeyOf(new Date(now))
    const home = await realpath(this.home), usualHome = join(home, '.codex'), extraHome = join(home, 'agent-tools/codex-home')
    const granted = () => this.grants().find(item => item.path === extraHome), grant = granted()
    if (!grant) return null
    // 中途撤掉授权或关掉 Codex，后面的目录和命令都不再碰。
    const check = () => { if (controller.signal.aborted || !this.enabled() || !granted()) throw new Error('这一批已经作废') }
    // Codex 主目录设在别处时，快照数的是哪一份说不准，~/.codex 也不一定还能看：只用快照。
    const primary = dirname((await logRoots(this.env, home, undefined, [], undefined, undefined, check)).paths.codex[0]!)
    if (primary !== usualHome && await realpath(primary).catch(missing) !== await realpath(usualHome).catch(() => null)) return
    // 换成了别的目录时不读，也不沿用旧数；设置页会请用户重新选。
    if (!await matchesCodexHome(grant, check)) return
    const look = async () => {
      const extra = await survey(extraHome, now, check, grant), usual = await survey(usualHome, now, check)
      return { apart: extra.known && usual.known && ![...extra.ids].some(id => usual.ids.has(id)), places: extra.places + usual.places }
    }
    const before = await look()
    // 已经看到重复：命令成不成都不能再用上一批。
    if (!before.apart) return
    const command = await this.command(home)
    // 不加 --refresh 时，隔一阵没跑过的第一次会交回旧的合计，少掉中间几天。没数完就接着数，通常再跑一次就好。
    const count = async (codexHome: string, args: string[]) => {
      for (let times = 0; times < 3; times++) {
        check()
        const text = await runCommand(command, ['cost', '--provider', 'codex', '--json', '--json-only', ...args, '--days', '30', '--refresh'],
          home, { HOME: home, PATH: '/usr/bin:/bin', CODEX_HOME: codexHome }, controller)
        if (!text) break
        const usage = parse(text, now)
        if (usage) return usage
      }
      throw new Error('没读到 Codex 用量')
    }
    // 两条命令共用 CodexBar 的缓存，要一先一后。别的工具的用量 CodexBar 算在默认那份里，这里不再数一遍。
    const extra = await count(extraHome, ['--provider-native-only'])
    const usual = await count(usualHome, [])
    const after = await look()
    if (!after.apart || !await matchesCodexHome(grant, check)) return
    // 正好新开、搬动或压缩了对话，说不清数进去没有：沿用上一批，下次再数。
    if (after.places !== before.places) throw new Error('数的时候会话目录有变动')
    if (dayKeyOf(new Date(now + Date.now() - started)) !== day) throw new Error('数的时候跨了一天')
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

/** 把快照里 Codex 的用量换成两边的合计；没有合计时用快照的，标明不完整。额度仍用快照的。过了午夜的那份由左栏显示时按当天重算。 */
export function withDispatchUsage(codex: LocalUsage, total: CodexTotal | null | undefined): LocalUsage {
  if (total === null || codex.observedAt === undefined) return codex
  if (!total) return { ...codex, incomplete: true }
  const { cost: _cost, incomplete: _incomplete, ...rest } = codex
  return { ...rest, tokens: total.tokens, tokenScope: 'last30days', tokenObservedAt: total.at, daily: total.daily, ...(total.incomplete && { incomplete: true }),
    ...(total.costUSD !== undefined && { cost: { amount: total.costUSD, currency: 'USD', kind: 'estimate', scope: 'last30days' } }) }
}
