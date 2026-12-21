import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApiCredit, ApiCreditProvider, ApiCreditState } from '../shared/api-credits.ts'
import { expandHomePath } from '../shared/home-paths/index.ts'

const PROVIDERS: readonly ApiCreditProvider[] = ['openai', 'anthropic', 'google']
const STATES = new Set<string>(['ok', 'low', 'stopped', 'unset', 'expired', 'exhausted'])
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/u
const RELATIVE_SUMMARY_PATH = 'agent-tools/api/summary.json'

const plainObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const nonNegativeNumber = (value: unknown): value is number => finiteNumber(value) && value >= 0
const nonNegativeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const localDayKey = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

function validDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY.test(value)) return false
  const [year = 0, month = 0, day = 0] = value.split('-').map(Number)
  return localDayKey(new Date(year, month - 1, day)) === value
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !ISO_PREFIX.test(value)) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseProvider(provider: ApiCreditProvider, raw: unknown, updatedAt: number, today: string): ApiCredit | undefined {
  const entry = plainObject(raw)
  if (!entry) return undefined

  const rawState = entry.state
  if (typeof rawState !== 'string' || !STATES.has(rawState)) return undefined

  const grantUSD = entry.grantUSD
  if (grantUSD !== null && !nonNegativeNumber(grantUSD)) return undefined

  const cycleStart = entry.cycleStart
  if (cycleStart !== null && !validDateKey(cycleStart)) return undefined

  const expires = entry.expires
  if (expires !== null && !validDateKey(expires)) return undefined

  const stopAtUSD = entry.stopAtUSD
  if (stopAtUSD !== null && !nonNegativeNumber(stopAtUSD)) return undefined

  const spentUSD = entry.spentUSD
  const oursUSD = entry.oursUSD
  const hermesUSD = entry.hermesUSD
  if (!nonNegativeNumber(spentUSD) || !nonNegativeNumber(oursUSD) || !nonNegativeNumber(hermesUSD)) return undefined

  const leftUSD = entry.leftUSD
  if (leftUSD !== null && !finiteNumber(leftUSD)) return undefined

  const calls = entry.calls
  if (!nonNegativeInt(calls)) return undefined

  const lastError = entry.lastError
  if (lastError !== undefined && lastError !== null && typeof lastError !== 'string') return undefined

  // 文件可能很久没更新，到期日早于今天时按已过期呈现。
  const state: ApiCreditState = expires !== null && expires < today ? 'expired' : rawState as ApiCreditState

  return {
    provider,
    state,
    ...(grantUSD !== null && { grantUSD }),
    ...(leftUSD !== null && { leftUSD }),
    spentUSD,
    oursUSD,
    hermesUSD,
    ...(expires !== null && { expires }),
    ...(cycleStart !== null && { cycleStart }),
    calls,
    updatedAt,
  }
}

/** 严格解析 ~/agent-tools/api/summary.json 的内容；未知服务商与字段类型不合法的服务商直接丢掉，不外送 lastError。 */
export function parseApiCredits(input: unknown, now = Date.now()): ApiCredit[] | undefined {
  const root = plainObject(input)
  if (!root) return undefined
  const updatedAt = parseTimestamp(root.updatedAt)
  const providers = plainObject(root.providers)
  if (updatedAt === undefined || !providers) return undefined

  const today = localDayKey(new Date(now))
  const items: ApiCredit[] = []
  for (const provider of PROVIDERS) {
    if (!Object.hasOwn(providers, provider)) continue
    const parsed = parseProvider(provider, providers[provider], updatedAt, today)
    if (parsed) items.push(parsed)
  }
  return items
}

/** 解析 API 额度汇总文件路径；未传 home 时通过 home-paths 展开主目录，便于测试替换 HOME。 */
export function apiCreditsSummaryPath(home?: string): string {
  return home === undefined
    ? expandHomePath(`~/${RELATIVE_SUMMARY_PATH}`)
    : join(expandHomePath(home), RELATIVE_SUMMARY_PATH)
}

/** 读取 ~/agent-tools/api/summary.json；文件不存在或不可解析时返回 undefined，不抛错。 */
export async function readApiCredits(home?: string, now = Date.now()): Promise<ApiCredit[] | undefined> {
  let raw: string
  try {
    raw = await readFile(apiCreditsSummaryPath(home), 'utf8')
  } catch {
    return undefined
  }
  try {
    return parseApiCredits(JSON.parse(raw) as unknown, now)
  } catch {
    return undefined
  }
}
