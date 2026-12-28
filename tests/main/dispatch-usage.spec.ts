import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { addDispatchUsage, DispatchUsageReader } from '../../src/main/dispatch-usage.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import { usageToday } from '../../src/renderer/workbench/UsageRail.tsx'

const now = new Date(2026, 11, 25, 17).getTime()
const quota = { primary: { usedPercent: 20, windowMinutes: 10080 }, creditsRemaining: 18 }
const snapshot = (at = now - 30_000, tokenUsage: object | undefined = { last30DaysTokens: 1000, last30DaysCostUSD: 10 }) => {
  const updatedAt = new Date(at).toISOString()
  return JSON.stringify({ generatedAt: updatedAt, entries: [
    { provider: 'codex', updatedAt, ...quota, ...(tokenUsage && { tokenUsage: { updatedAt, ...tokenUsage } }),
      dailyUsage: [{ dayKey: '2026-12-24', totalTokens: 300, costUSD: 3 }, ...(at > now - 3_600_000 ? [{ dayKey: '2026-12-25', totalTokens: 7, costUSD: 1 }] : [])] },
    { provider: 'claude', updatedAt, tokenUsage: { updatedAt, last30DaysTokens: 50 } },
  ] })
}
const cost = JSON.stringify([{ provider: 'codex', currencyCode: 'USD', last30DaysTokens: 600, last30DaysCostUSD: 6, daily: [
  { date: '2026-12-23', totalTokens: 100, totalCost: 1 },
  { date: '2026-12-24', totalTokens: 200, totalCost: 2 },
  { date: '2026-12-25', totalTokens: 300, totalCost: 3 },
] }])

async function setup(text = snapshot(), sessions = true, enabled = true) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-dispatch-')))
  const system = join(home, '系统')
  const command = join(system, 'CodexBar.app/Contents/Helpers/CodexBarCLI')
  const observe = vi.fn()
  const open = (dispatch?: DispatchUsageReader) => {
    const reader = new MonitorUsageReader('', home, () => ({ text: Promise.resolve(text), kill() {} }), observe, undefined, undefined, dispatch)
    // 只换掉本机日志扫描，这里不测它。
    vi.spyOn(reader as unknown as { scan(): Promise<object> }, 'scan').mockResolvedValue({ state: 'ok' })
    onTestFinished(() => reader.close())
    return reader
  }
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  if (sessions) await mkdir(join(home, 'agent-tools/codex-home/sessions'), { recursive: true })
  await writeFile(join(home, 'cost.json'), cost)
  const install = async (body = 'cat "$HOME/cost.json"', path = command) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '#!/bin/sh\necho "$CODEX_HOME $*" >> "$HOME/calls"\n' + body + '\n', { mode: 0o700 })
  }
  const calls = () => readFile(join(home, 'calls'), 'utf8').then(value => value.trim().split('\n'), () => [])
  const reader = open(new DispatchUsageReader(home, () => enabled, system))
  return { home, install, calls, observe, sample: (at = now, visible = true) => reader.read(at, visible), plain: () => open().read(now, true) }
}

it('把派活那份加进今日、每日、30 天和费用，额度、其他助手和断更检查不变', async () => {
  const { home, install, calls, observe, sample, plain } = await setup()
  await install()
  const before = await plain()
  const value = await sample()
  expect(value.codex).toEqual({ ...before.codex, tokens: 1600, cost: { ...before.codex!.cost, amount: 16 }, daily: [
    { dayKey: '2026-12-23', tokens: 100, costUSD: 1 },
    { dayKey: '2026-12-24', tokens: 500, costUSD: 5 },
    { dayKey: '2026-12-25', tokens: 307, costUSD: 4 },
  ] })
  expect(usageToday(value.codex, now)).toEqual({ tokens: 307, partial: false, costUSD: 4 })
  expect(value.claude).toEqual(before.claude)
  expect(value.widgetUpdatedAt).toBe(before.widgetUpdatedAt)
  expect(observe.mock.calls[1]![0]).toEqual(observe.mock.calls[0]![0])
  expect(await calls()).toEqual([`${home}/agent-tools/codex-home cost --provider codex --json --json-only --provider-native-only --days 30 --refresh`])
})

it('命令手里有旧结果时，第一次就读到最新的', async () => {
  const { install, sample } = await setup()
  await install(`case "$*" in *--refresh*) cat "$HOME/cost.json";; *) sed s/600/1/ "$HOME/cost.json";; esac`)
  expect((await sample()).codex?.tokens).toBe(1600)
})

it('没有派活目录，或它链到别处时，原样显示也不跑命令', async () => {
  const { home, install, calls, sample, plain } = await setup(undefined, false)
  await install()
  const before = await plain()
  expect((await sample()).codex).toEqual(before.codex)
  await mkdir(join(home, '.codex/sessions'), { recursive: true })
  await mkdir(join(home, 'agent-tools/codex-home'), { recursive: true })
  await symlink(join(home, '.codex/sessions'), join(home, 'agent-tools/codex-home/sessions'))
  expect((await sample(now + 300_000)).codex).toEqual(before.codex)
  expect(await calls()).toEqual([])
})

it.each([
  ['没装 CodexBar 命令', undefined],
  ['命令出错', 'exit 1'],
  ['格式不认识', 'echo "[]"'],
  ['不是美元', `sed s/USD/EUR/ "$HOME/cost.json"`],
])('%s时照旧显示原来的数，只标明不完整', async (_, body) => {
  const { install, sample, plain } = await setup()
  if (body) await install(body)
  const before = await plain()
  const { codex } = await sample()
  expect(codex).toEqual({ ...before.codex, incomplete: true })
  expect(usageToday(codex, now)).toEqual({ tokens: 7, partial: false, incomplete: true, costUSD: 1 })
})

it('后来失败时沿用上次读到的数，并标明不完整', async () => {
  const { install, calls, sample } = await setup()
  await install()
  const first = (await sample()).codex
  expect(first?.tokens).toBe(1600)
  await install('exit 1')
  expect((await sample(now + 300_000)).codex).toEqual({ ...first, incomplete: true })
  expect(await calls()).toHaveLength(2)
})

it('五分钟内不重跑，窗口看不见时一次也不跑', async () => {
  const { install, calls, sample } = await setup()
  await install()
  expect((await sample(now, false)).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect(await calls()).toEqual([])
  await sample()
  await sample(now + 299_999)
  expect((await sample(now + 900_000, false)).codex?.tokens).toBe(1600)
  expect(await calls()).toHaveLength(1)
  await sample(now + 900_000)
  expect(await calls()).toHaveLength(2)
})

it('快照还停在昨天时，两份不是同一段时间，不相加', async () => {
  const { install, sample } = await setup(snapshot(now - 86_400_000))
  await install()
  const { codex } = await sample()
  expect(codex?.daily?.map(day => [day.dayKey, day.tokens])).toEqual([['2026-12-24', 300]])
  expect(codex).toMatchObject({ tokens: 1000, cost: { amount: 10 }, incomplete: true })
  expect(usageToday(codex, now).tokens).toBeUndefined()
})

it('跨过午夜后，昨天读到的那份不混进今天的合计', () => {
  const next = new Date(2026, 11, 26, 0, 1).getTime()
  const extra = { day: '2026-12-25', tokens: 600, costUSD: 6, daily: [] }
  expect(addDispatchUsage({ tokens: 1000, tokenObservedAt: next }, extra)).toEqual({ tokens: 1000, tokenObservedAt: next, incomplete: true })
})

it('快照缺 30 天用量时，每日记录和金额照样加，不拿派活的数顶替合计', async () => {
  const { install, sample } = await setup(snapshot(undefined, { last30DaysCostUSD: 10 }))
  await install()
  const { codex } = await sample()
  expect(codex?.tokens).toBeUndefined()
  expect(codex?.cost).toMatchObject({ amount: 16 })
  expect(usageToday(codex, now)).toEqual({ tokens: 307, partial: false, costUSD: 4 })
})

it('自己没直接用过 Codex 时，也显示派活的每日用量', () => {
  const value = addDispatchUsage({ tokens: 0, tokenObservedAt: now }, { day: '2026-12-25', tokens: 9, costUSD: 1, daily: [{ dayKey: '2026-12-25', tokens: 9, costUSD: 1 }] })
  expect(value).toEqual({ tokens: 9, tokenObservedAt: now, daily: [{ dayKey: '2026-12-25', tokens: 9, costUSD: 1 }] })
})

it('有的日子没算出金额时标明不完整', async () => {
  const { install, sample } = await setup()
  await install('sed "s/,.totalCost.:3//" "$HOME/cost.json"')
  expect((await sample()).codex).toMatchObject({ tokens: 1600, incomplete: true })
})

it('默认目录反过来链到派活目录时只算一次', async () => {
  const { home, install, calls, sample, plain } = await setup()
  await install()
  await mkdir(join(home, '.codex'))
  await symlink(join(home, 'agent-tools/codex-home/sessions'), join(home, '.codex/sessions'))
  expect((await sample()).codex).toEqual((await plain()).codex)
  expect(await calls()).toEqual([])
})

it('目录查不了时当作没读到，不当作没有', async () => {
  const { home, install, sample } = await setup(undefined, false)
  await install()
  await writeFile(join(home, 'agent-tools'), '')
  expect((await sample()).codex).toMatchObject({ tokens: 1000, incomplete: true })
})

it('关掉 Codex 后不跑命令', async () => {
  const { install, calls, sample } = await setup(undefined, true, false)
  await install()
  await sample()
  expect(await calls()).toEqual([])
})

it('装在个人应用目录里的 CodexBar 也能用', async () => {
  const { home, install, sample } = await setup()
  await install(undefined, join(home, 'Applications/CodexBar.app/Contents/Helpers/CodexBarCLI'))
  expect((await sample()).codex?.tokens).toBe(1600)
})
