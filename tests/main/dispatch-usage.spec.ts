import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { addDispatchUsage, DispatchUsageReader } from '../../src/main/dispatch-usage.ts'
import { pinCodexHome, type CodexHomeGrant } from '../../src/main/codex-home-grant.ts'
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
  const root = join(home, 'agent-tools/codex-home')
  const grants: CodexHomeGrant[] = sessions ? [pinCodexHome(root)] : []
  const reader = open(new DispatchUsageReader(home, () => grants, () => enabled, system))
  return { renew: (at: number) => { text = snapshot(at) }, home, root, grants, reader, install, calls, observe, sample: (at = now, visible = true) => reader.read(at, visible), plain: () => open().read(now, true) }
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

it('设置里没有这个目录时，原样显示也不跑命令', async () => {
  const { install, calls, grants, sample, plain } = await setup()
  await install()
  grants.length = 0
  expect((await sample()).codex).toEqual((await plain()).codex)
  expect(await calls()).toEqual([])
})

it('目录被换成另一个时不读，也不沿用旧数', async () => {
  const { root, install, calls, sample } = await setup()
  await install()
  await sample()
  await rename(root, root + '-旧')
  await mkdir(join(root, 'sessions'), { recursive: true })
  expect((await sample(now + 300_000)).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect(await calls()).toHaveLength(1)
})

it('移除授权后马上忘掉旧数，正在跑的也不写回来', async () => {
  const { grants, install, calls, reader, sample } = await setup()
  await install()
  expect((await sample()).codex?.tokens).toBe(1600)
  await install('sleep 30')
  const running = sample(now + 300_000)
  await vi.waitFor(async () => expect(await calls()).toHaveLength(2))
  grants.length = 0
  reader.resetProjects()
  expect((await running).codex?.tokens).toBe(1000)
  expect((await sample(now + 300_001)).codex).toMatchObject({ tokens: 1000 })
  expect((await sample(now + 300_001)).codex?.incomplete).toBeUndefined()
})

it('命令太慢时先给旧数并标明不完整，跑完再换成新的', async () => {
  const { install, sample } = await setup()
  await install()
  await sample()
  await install('sleep 5.5; sed s/600/900/ "$HOME/cost.json"')
  expect((await sample(now + 300_000)).codex).toMatchObject({ tokens: 1600, incomplete: true })
  await vi.waitFor(async () => expect((await sample(now + 300_001)).codex).toMatchObject({ tokens: 1900 }), 5000)
}, 15_000)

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

it('快照还停在昨天时，30 天合计改用每日记录加总，并标明不完整', async () => {
  const { install, sample } = await setup(snapshot(now - 86_400_000))
  await install()
  const { codex } = await sample()
  expect(codex?.daily?.map(day => [day.dayKey, day.tokens])).toEqual([['2026-12-23', 100], ['2026-12-24', 500], ['2026-12-25', 300]])
  expect(codex).toMatchObject({ tokens: 900, cost: { amount: 9 }, incomplete: true })
  // 今天直接用的还不知道，只写至少有派活这些。
  expect(usageToday(codex, now)).toEqual({ tokens: 300, partial: false, incomplete: true, costUSD: 3 })
})

it('跨过午夜后，移出 30 天的金额不再算进来', () => {
  const next = new Date(2026, 11, 26, 0, 1).getTime()
  const day = (dayKey: string, tokens: number, costUSD: number) => ({ dayKey, tokens, costUSD })
  const codex = { tokens: 1000, tokenObservedAt: now, cost: { amount: 10, currency: 'USD', kind: 'estimate', scope: 'last30days' } as const, daily: [day('2026-11-26', 990, 9), day('2026-12-25', 10, 1)] }
  const extra = { day: '2026-12-25', tokens: 600, costUSD: 6, daily: [day('2026-11-26', 500, 5), day('2026-12-25', 100, 1)] }
  expect(addDispatchUsage(codex, extra, next)).toMatchObject({ tokens: 110, cost: { amount: 2 }, incomplete: true, daily: [day('2026-12-25', 110, 2)] })
  expect(addDispatchUsage(codex, extra, now)).toMatchObject({ tokens: 1600, cost: { amount: 16 } })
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
  const value = addDispatchUsage({ tokens: 0, tokenObservedAt: now }, { day: '2026-12-25', tokens: 9, costUSD: 1, daily: [{ dayKey: '2026-12-25', tokens: 9, costUSD: 1 }] }, now)
  expect(value).toEqual({ tokens: 9, tokenObservedAt: now, daily: [{ dayKey: '2026-12-25', tokens: 9, costUSD: 1 }] })
})

it('有的日子没算出金额时标明不完整', async () => {
  const { install, sample } = await setup()
  await install('sed "s/,.totalCost.:3//" "$HOME/cost.json"')
  expect((await sample()).codex).toMatchObject({ tokens: 1600, incomplete: true })
})

it('快照那天只有金额或只有用量时，缺的那项照样加上派活的数，并标明不完整', () => {
  const extra = { day: '2026-12-25', tokens: 300, costUSD: 3, daily: [{ dayKey: '2026-12-25', tokens: 300, costUSD: 3 }] }
  const merge = (day: { tokens?: number; costUSD?: number }) => addDispatchUsage({ tokens: 10, tokenObservedAt: now, daily: [{ dayKey: '2026-12-25', ...day }] }, extra, now)
  expect(merge({ costUSD: 2 })).toMatchObject({ incomplete: true, daily: [{ tokens: 300, costUSD: 5 }] })
  expect(merge({ tokens: 7 })).toMatchObject({ incomplete: true, daily: [{ tokens: 307, costUSD: 3 }] })
  expect(merge({ tokens: 7, costUSD: 2 }).incomplete).toBeUndefined()
})

it('缺项的那天派活没有记录、派活那份自己缺项，也标明不完整', () => {
  const day = { dayKey: '2026-12-25', tokens: 7, costUSD: 2 }
  const merge = (old: object, extra: object[]) => addDispatchUsage({ tokens: 10, tokenObservedAt: now, daily: [{ ...day, dayKey: '2026-12-24', ...old }, day] },
    { day: '2026-12-25', tokens: 300, costUSD: 3, daily: extra as { dayKey: string }[] }, now).incomplete
  expect(merge({}, [day])).toBeUndefined()
  expect(merge({ costUSD: undefined }, [day])).toBe(true)
  expect(merge({ tokens: undefined }, [])).toBe(true)
  expect(merge({}, [{ dayKey: '2026-12-25', tokens: 300 }])).toBe(true)
})

it('快照只有当日金额时，也加上派活同一天的', () => {
  const cost = { amount: 2, currency: 'USD', kind: 'estimate', scope: 'today', dayKey: '2026-12-25' } as const
  const merge = (dayKey: string) => addDispatchUsage({ observedAt: now, cost, daily: [{ dayKey: '2026-12-25', tokens: 7, costUSD: 2 }] },
    { day: '2026-12-25', tokens: 300, costUSD: 3, daily: [{ dayKey, tokens: 300, costUSD: 3 }] }, now).cost
  expect(merge('2026-12-25')).toEqual({ ...cost, amount: 5 })
  expect(merge('2026-12-24')).toEqual(cost)
})

it('登记过的目录换成指向别处的链接时不读，标明不完整', async () => {
  const { home, root, install, calls, sample } = await setup()
  await install()
  await rename(root, join(home, '原来的'))
  await mkdir(join(home, '别处/sessions'), { recursive: true })
  await symlink(join(home, '别处'), root)
  expect((await sample()).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect(await calls()).toEqual([])
})

it('派活那份先读到、别的读数还没回来时移除授权，也不算进去', async () => {
  const { grants, install, reader } = await setup()
  await install()
  let finish = (_value: object) => {}
  vi.spyOn(reader as unknown as { scan(): Promise<object> }, 'scan').mockReturnValueOnce(new Promise(done => { finish = done }))
  const dispatch = (reader as unknown as { dispatch: DispatchUsageReader }).dispatch, read = vi.spyOn(dispatch, 'read')
  const value = reader.read(now, true)
  expect(await read.mock.results[0]!.value).toMatchObject({ tokens: 600 })
  grants.length = 0
  reader.resetProjects()
  finish({ state: 'ok' })
  expect((await value).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect((await reader.read(now, true)).codex?.incomplete).toBeUndefined()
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
  const { root, install, sample } = await setup()
  await install()
  await rm(root, { recursive: true })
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

it('默认目录改指到派活目录：缓存里那份马上作废，不和快照重复算', async () => {
  const { home, install, calls, sample, renew } = await setup()
  await install()
  expect((await sample()).codex?.tokens).toBe(1600)
  await mkdir(join(home, '.codex'))
  await symlink(join(home, 'agent-tools/codex-home/sessions'), join(home, '.codex/sessions'))
  expect((await sample(now + 1000)).codex).toMatchObject({ tokens: 1000, cost: { amount: 10 } })
  await rm(join(home, '.codex/sessions'))
  // 分开以前的快照还含着派活那份：只写它，标不完整；等有了新快照再加。
  for (const at of [now + 2000, now + 3000]) expect((await sample(at)).codex).toMatchObject({ tokens: 1000, cost: { amount: 10 }, incomplete: true })
  renew(now + 3500)
  expect((await sample(now + 4000)).codex).toMatchObject({ tokens: 1600, cost: { amount: 16 } })
  expect(await calls()).toHaveLength(2)
})

it('正在读派活用量时默认目录改指过来：这次的结果不用', async () => {
  const { install, sample } = await setup()
  await install('mkdir "$HOME/.codex" && ln -s "$CODEX_HOME/sessions" "$HOME/.codex/sessions" && cat "$HOME/cost.json"')
  expect((await sample()).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect((await sample(now + 1000)).codex?.tokens).toBe(1000)
})

it('同一天几条记录对不上，整天没有数：合计标明不完整', async () => {
  const at = new Date(now).toISOString()
  const { install, sample } = await setup(JSON.stringify({ generatedAt: at, entries: [{ provider: 'codex', updatedAt: at, ...quota, tokenUsage: { updatedAt: at, last30DaysTokens: 1000, last30DaysCostUSD: 10 },
    dailyUsage: [{ dayKey: '2026-12-24', totalTokens: 300, costUSD: 3 }, { dayKey: '2026-12-25', totalTokens: 7, costUSD: 2 }, { dayKey: '2026-12-25', totalTokens: 8, costUSD: 4 }] }] }))
  await install()
  expect(usageToday((await sample()).codex, now)).toMatchObject({ costUSD: 3, incomplete: true })
})
