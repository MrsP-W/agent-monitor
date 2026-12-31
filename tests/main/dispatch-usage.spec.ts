import { rmSync, symlinkSync } from 'node:fs'
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DispatchUsageReader, withDispatchUsage } from '../../src/main/dispatch-usage.ts'
import { pinCodexHome, type CodexHomeGrant } from '../../src/main/codex-home-grant.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import type { MonitorUsageSource } from '../../src/renderer/workbench/monitor/model.ts'
import { usageAsOf, usageToday } from '../../src/renderer/workbench/UsageRail.tsx'

const fsSeen: { push?: (path: string) => number } = vi.hoisted(() => ({}))
vi.mock('node:fs/promises', async load => {
  const actual = await load<typeof import('node:fs/promises')>()
  return { ...actual, lstat: (path: string, options: { bigint: true }) => { fsSeen.push?.(path); return actual.lstat(path, options) } }
})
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
const report = (tokens: number | undefined, days: [string, number, number][], more: object = {}) => JSON.stringify([{ provider: 'codex', currencyCode: 'USD', historyCoverageIsEstablished: true,
  ...(tokens !== undefined && { last30DaysTokens: tokens, last30DaysCostUSD: tokens / 100 }), daily: days.map(([date, totalTokens, totalCost]) => ({ date, totalTokens, totalCost })), ...more }])
/** 默认目录和派活目录各自的用量；默认那份和快照一样。 */
const usual = report(1000, [['2026-12-24', 300, 3], ['2026-12-25', 7, 1]])
const cost = report(600, [['2026-12-23', 100, 1], ['2026-12-24', 200, 2], ['2026-12-25', 300, 3]])
/** 按数的是哪个目录交回对应的那份。 */
const answer = 'case "$CODEX_HOME" in */.codex) cat "$HOME/usual.json";; *) cat "$HOME/cost.json";; esac'

async function setup(text = snapshot(), sessions = true, enabled = true) {
  const codex = { enabled }, env: NodeJS.ProcessEnv = {}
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
  await writeFile(join(home, 'usual.json'), usual)
  const install = async (body = answer, path = command) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '#!/bin/sh\necho "$CODEX_HOME $*" >> "$HOME/calls"\n' + body + '\n', { mode: 0o700 })
  }
  const calls = () => readFile(join(home, 'calls'), 'utf8').then(value => value.trim().split('\n'), () => [])
  const root = join(home, 'agent-tools/codex-home')
  const grants: CodexHomeGrant[] = sessions ? [pinCodexHome(root)] : []
  const reader = open(new DispatchUsageReader(home, () => grants, () => codex.enabled, system, env))
  return { codex, env, home, root, grants, reader, install, calls, observe, sample: (at = now, visible = true) => reader.read(at, visible), plain: () => open().read(now, true) }
}

it('把派活那份加进今日、每日、30 天和费用，额度、其他助手和断更检查不变', async () => {
  const { home, install, calls, observe, sample, plain } = await setup()
  await install()
  const before = await plain()
  const value = await sample()
  expect(value.codex).toEqual({ ...before.codex, tokens: 1600, tokenObservedAt: now, cost: { ...before.codex!.cost, amount: 16 }, daily: [
    { dayKey: '2026-12-23', tokens: 100, costUSD: 1 },
    { dayKey: '2026-12-24', tokens: 500, costUSD: 5 },
    { dayKey: '2026-12-25', tokens: 307, costUSD: 4 },
  ] })
  expect(usageToday(value.codex, now)).toEqual({ tokens: 307, partial: false, costUSD: 4 })
  expect(value.claude).toEqual(before.claude)
  expect(value.widgetUpdatedAt).toBe(before.widgetUpdatedAt)
  expect(observe.mock.calls[1]![0]).toEqual(observe.mock.calls[0]![0])
  expect(await calls()).toEqual([
    `${home}/agent-tools/codex-home cost --provider codex --json --json-only --provider-native-only --days 30 --refresh`,
    `${home}/.codex cost --provider codex --json --json-only --days 30 --refresh`,
  ])
})

it('命令手里有旧结果时，第一次就读到最新的', async () => {
  const { install, sample } = await setup()
  await install(`case "$*" in *--refresh*) ${answer};; *) sed s/600/1/ "$HOME/cost.json";; esac`)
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
  expect(await calls()).toHaveLength(2)
})

it('移除授权后马上忘掉旧数，正在跑的也不写回来', async () => {
  const { grants, install, calls, reader, sample } = await setup()
  await install()
  expect((await sample()).codex?.tokens).toBe(1600)
  await install('sleep 30')
  const running = sample(now + 300_000)
  await vi.waitFor(async () => expect(await calls()).toHaveLength(3))
  grants.length = 0
  reader.resetProjects()
  expect((await running).codex?.tokens).toBe(1000)
  expect((await sample(now + 300_001)).codex).toMatchObject({ tokens: 1000 })
  expect((await sample(now + 300_001)).codex?.incomplete).toBeUndefined()
  // 停下以后，后面那条命令也不再起。
  expect(await calls()).toHaveLength(3)
})

it('第一批还没数完时说一声，数完就不说了；以后再数不算', async () => {
  const { install, sample } = await setup()
  await install('sleep 2.8; ' + answer)
  expect(await sample()).toMatchObject({ counting: true, codex: { tokens: 1000, incomplete: true } })
  await vi.waitFor(async () => expect((await sample(now + 1)).codex?.tokens).toBe(1600), { timeout: 8_000, interval: 200 })
  expect((await sample(now + 2)).counting).toBeUndefined()
  await install('sleep 2.8; ' + answer)
  expect((await sample(now + 300_000)).counting).toBeUndefined()
}, 20_000)

it('等别的读数时派活那份刚数完：这次就用上，也不再说还在数', async () => {
  const { sample, reader } = await setup()
  const total = { tokens: 1600, daily: [], incomplete: false, at: now, day: '2026-12-25' }
  const read = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(total)
  Object.assign(reader, { dispatch: { read, counting: false, cancel: async () => undefined } })
  const value = await sample()
  expect([value.codex?.tokens, value.codex?.incomplete, value.counting]).toEqual([1600, undefined, undefined])
  expect(read.mock.calls).toEqual([[now, true], [now, false]])
})

it('等别的读数时过了午夜：按新的一天算，移出 30 天的不再算进「至少」', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 25, 23, 59, 59) })
  try {
    const old = JSON.parse(snapshot(Date.now() - 30_000, { last30DaysTokens: 1000, last30DaysCostUSD: 10 }))
    old.entries[0].dailyUsage = [{ dayKey: '2026-11-26', totalTokens: 900, costUSD: 9 }, { dayKey: '2026-12-25', totalTokens: 100, costUSD: 1 }]
    const { reader } = await setup(JSON.stringify(old))
    vi.spyOn(reader as unknown as { scan(): Promise<object> }, 'scan').mockImplementation(async () => {
      await new Promise(done => setTimeout(done, 50))
      vi.setSystemTime(new Date(2026, 11, 26, 0, 0, 1))
      return { state: 'ok' }
    })
    expect(usageAsOf((await reader.read()).codex, Date.now())).toMatchObject({ tokens: 100, incomplete: true, cost: { amount: 1 } })
  } finally { vi.useRealTimers() }
})

it('关掉的是别家时，数好的那份留着，不重数', async () => {
  const { install, calls, reader, sample } = await setup()
  await install()
  await sample()
  reader.resetProjects(false)
  expect((await sample(now + 1)).codex?.tokens).toBe(1600)
  expect(await calls()).toHaveLength(2)
})

it('命令太慢时先给上一批，跑完再换成新的', async () => {
  const { home, install, sample } = await setup()
  await install()
  await sample()
  await install('sleep 2.8; ' + answer)
  await writeFile(join(home, 'cost.json'), cost.replace('600', '900'))
  const { codex } = await sample(now + 300_000)
  expect(codex).toMatchObject({ tokens: 1600, tokenObservedAt: now })
  expect(codex!.incomplete).toBeUndefined()
  await vi.waitFor(async () => expect((await sample(now + 300_001)).codex).toMatchObject({ tokens: 1900 }), 5000)
}, 15_000)

it('第一批还没数完时，先显示快照那份并标明不完整', async () => {
  const { install, sample } = await setup()
  await install('sleep 5.5; ' + answer)
  expect((await sample()).codex).toMatchObject({ tokens: 1000, incomplete: true })
}, 15_000)

it.each([
  ['没装 CodexBar 命令', undefined],
  ['命令出错', 'exit 1'],
  ['格式不认识', 'echo "[]"'],
  ['不是美元', `sed s/USD/EUR/ "$HOME/cost.json"`],
  ['只读到派活那份', `case "$CODEX_HOME" in */.codex) exit 1;; esac; ${answer}`],
])('%s时照旧显示原来的数，只标明不完整', async (_, body) => {
  const { install, sample, plain } = await setup()
  if (body) await install(body)
  const before = await plain()
  const { codex } = await sample()
  expect(codex).toEqual({ ...before.codex, incomplete: true })
  expect(usageToday(codex, now)).toEqual({ tokens: 7, partial: false, incomplete: true, costUSD: 1 })
})

it('后来失败时沿用上一批，超过十分钟标明不完整，隔天就只用快照', async () => {
  const { install, sample } = await setup()
  await install()
  const first = (await sample()).codex
  expect(first?.tokens).toBe(1600)
  await install('exit 1')
  expect((await sample(now + 300_000)).codex).toEqual(first)
  expect((await sample(now + 600_001)).codex).toEqual({ ...first, incomplete: true })
  // 快照也停在昨天，显示时改用还在 30 天内的每日记录加总。
  expect(usageAsOf((await sample(now + 86_400_000)).codex, now + 86_400_000)).toMatchObject({ tokens: 307, cost: { amount: 4 }, incomplete: true })
})

it('五分钟内不重跑，窗口看不见时一次也不跑', async () => {
  const { install, calls, sample } = await setup()
  await install()
  expect((await sample(now, false)).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect(await calls()).toEqual([])
  await sample()
  await sample(now + 299_999)
  expect((await sample(now + 900_000, false)).codex).toMatchObject({ tokens: 1600, incomplete: true })
  expect(await calls()).toHaveLength(2)
  const { codex } = await sample(now + 900_000)
  expect(codex).toMatchObject({ tokens: 1600 })
  expect(codex!.incomplete).toBeUndefined()
  expect(await calls()).toHaveLength(4)
})

it('数的时候跨过午夜，两份不是同一天的，这批不用', async () => {
  const { install, sample } = await setup()
  await install('sleep 0.2; ' + answer)
  expect((await sample(new Date(2026, 11, 26).getTime() - 100)).codex).toMatchObject({ tokens: 1000, incomplete: true })
})

it('命令没数完时交回的旧数不用，接着数到完；一直数不完就不用这批', async () => {
  const { home, install, calls, sample } = await setup()
  await writeFile(join(home, 'old.json'), report(5000, [], { historyCoverageIsEstablished: false }))
  await writeFile(join(home, 'none.json'), report(undefined, [], { historyCoverageIsEstablished: false }))
  const early = (times: number) => `case "$CODEX_HOME" in */.codex) echo >> "$HOME/tries"; case $(wc -l < "$HOME/tries") in ${times > 2 ? '*1|*2|*3' : '*1'}) cat "$HOME/old.json";; ${times > 1 && times < 3 ? '*2) cat "$HOME/none.json";;' : ''} *) cat "$HOME/usual.json";; esac;; *) cat "$HOME/cost.json";; esac`
  await install(early(2))
  const { codex } = await sample()
  expect(codex).toMatchObject({ tokens: 1600 })
  expect(codex!.incomplete).toBeUndefined()
  expect(await calls()).toHaveLength(4)
  await rm(join(home, 'tries'))
  await install(early(3))
  expect((await sample(now + 300_000)).codex).toEqual(codex)
  expect(await calls()).toHaveLength(8)
})

it('快照没给 30 天用量，或停在昨天时，用两边数出来的整份', async () => {
  for (const text of [snapshot(undefined, { last30DaysCostUSD: 10 }), snapshot(now - 86_400_000)]) {
    const { install, sample } = await setup(text)
    await install()
    const { codex } = await sample()
    expect(codex).toMatchObject({ tokens: 1600, tokenScope: 'last30days', cost: { amount: 16, scope: 'last30days' } })
    expect(codex!.incomplete).toBeUndefined()
    expect(usageToday(codex, now)).toEqual({ tokens: 307, partial: false, costUSD: 4 })
  }
})

it('自己没直接用过 Codex 时，也显示派活的每日用量', async () => {
  const { home, install, sample } = await setup()
  await install()
  await writeFile(join(home, 'usual.json'), report(0, []))
  const { codex } = await sample()
  expect(codex).toMatchObject({ tokens: 600, cost: { amount: 6 } })
  expect(codex!.incomplete).toBeUndefined()
})

it('有的日子没算出金额或用量时标明不完整，另一份的那天照样加', async () => {
  for (const [file, from, to, today] of [
    ['cost.json', '"totalTokens":300,"totalCost":3', '"totalTokens":300', { tokens: 307, costUSD: 1 }],
    ['usual.json', '"totalTokens":7,"totalCost":1', '"totalCost":1', { tokens: 300, costUSD: 4 }],
  ] as const) {
    const { home, install, sample } = await setup()
    await install()
    await writeFile(join(home, file), (file === 'cost.json' ? cost : usual).replace(from, to))
    const { codex } = await sample()
    expect(codex).toMatchObject({ tokens: 1600, incomplete: true })
    expect(usageToday(codex, now)).toMatchObject(today)
  }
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
  expect(await read.mock.results[0]!.value).toMatchObject({ tokens: 1600 })
  grants.length = 0
  reader.resetProjects()
  finish({ state: 'ok' })
  expect((await value).codex).toMatchObject({ tokens: 1000, incomplete: true })
  expect((await reader.read(now, true)).codex?.incomplete).toBeUndefined()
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

const session = (n: number, more = '') => `rollout-2026-12-24T10-00-00-00000000-0000-4000-8000-00000000000${n}${more}.jsonl`
/** 派活目录里有对话 1，默认目录里有对话 2。 */
async function twoHomes() {
  const app = await setup()
  await app.install()
  const usualHome = join(app.home, '.codex'), extraDay = join(app.root, 'sessions/2026/12/24'), usualDay = join(usualHome, 'sessions/2026/12/24'), archived = join(usualHome, 'archived_sessions')
  for (const dir of [extraDay, usualDay, archived]) await mkdir(dir, { recursive: true })
  await writeFile(join(extraDay, session(1)), '')
  await writeFile(join(usualDay, session(2)), '')
  return { ...app, usualHome, extraDay, usualDay, archived }
}
type Homes = Awaited<ReturnType<typeof twoHomes>>
const both = { tokens: 1600, cost: { amount: 16 } }, one = { tokens: 1000, cost: { amount: 10 }, daily: [{ tokens: 300 }, { tokens: 7 }], incomplete: true }
const old = new Date(now - 32 * 86_400_000)

it.each<[string, (homes: Homes) => Promise<unknown>]>([
  ['各有各的对话', async () => {}],
  ['CodexBar 不数的文件和里层链接', async ({ extraDay, usualDay }) => {
    for (const name of ['.DS_Store', '.' + session(1), session(1) + '.bak', '说明.txt']) await writeFile(join(usualDay, name), '')
    await symlink(extraDay, join(usualDay, '链接'))
    await symlink(join(extraDay, session(1)), join(usualDay, session(1)))
  }],
  ['重复的那个三十天没动过，不在统计范围里', async ({ extraDay, usualDay }) => {
    for (const dir of [extraDay, usualDay]) {
      const file = join(dir, session(3).replace('2026-12-24', '2026-11-20'))
      await writeFile(file, '')
      await utimes(file, old, old)
    }
  }],
  ['没有直接用过 Codex', ({ usualHome }) => rm(usualHome, { recursive: true })],
  ['记录放在别的盘，用链接指过去', async ({ home, usualHome }) => {
    await rename(join(usualHome, 'sessions'), join(home, '别的盘'))
    await symlink(join(home, '别的盘'), join(usualHome, 'sessions'))
  }],
])('没有同一个对话时照常相加：%s', async (_, change) => {
  const homes = await twoHomes()
  await change(homes)
  const { codex } = await homes.sample()
  expect(codex).toMatchObject(both)
  expect(codex!.incomplete).toBeUndefined()
})

it.each<[string, (homes: Homes) => Promise<unknown>]>([
  ['拷了一份', ({ extraDay, usualDay }) => copyFile(join(extraDay, session(1)), join(usualDay, session(1)))],
  ['拷过去时改动时间写成了 1970 年', async ({ usualDay }) => { await writeFile(join(usualDay, session(1)), ''); await utimes(join(usualDay, session(1)), 0, 0) }],
  ['拷过去改了扩展名大小写', ({ usualDay }) => writeFile(join(usualDay, session(1).replace('.jsonl', '.JSONL')), '')],
  ['从默认拷到派活', ({ extraDay }) => writeFile(join(extraDay, session(2)), '')],
  ['拷过去改了文件名', ({ usualDay }) => writeFile(join(usualDay, session(1, ' (1)')), '')],
  ['文件名里又加了一个编号', ({ usualDay }) => writeFile(join(usualDay, session(1, '-00000000-0000-4000-8000-000000000009')), '')],
  ['编号大小写不同', async ({ root, usualHome }) => {
    const name = 'rollout-0000000A-0000-4000-8000-000000000001.jsonl'
    await writeFile(join(usualHome, 'sessions', name), '')
    await writeFile(join(root, 'sessions', name.toLowerCase()), '')
  }],
  ['默认那份后来被 Codex 压缩', ({ usualDay }) => writeFile(join(usualDay, session(1) + '.zst'), '')],
  ['派活那份后来被 Codex 压缩', async ({ extraDay, usualDay }) => { await rename(join(extraDay, session(1)), join(extraDay, session(1) + '.zst')); await writeFile(join(usualDay, session(1)), '') }],
  ['拷进归档', ({ archived }) => writeFile(join(archived, session(1)), '')],
  ['硬链接', ({ extraDay, usualDay }) => link(join(extraDay, session(1)), join(usualDay, session(1)))],
  ['整个文件夹拷进里层', async ({ usualHome }) => {
    await mkdir(join(usualHome, 'sessions/旧的/2026'), { recursive: true })
    await writeFile(join(usualHome, 'sessions/旧的/2026', session(1)), '')
  }],
  ['默认的会话目录链到派活', async ({ root, usualHome }) => { await rm(join(usualHome, 'sessions'), { recursive: true }); await symlink(join(root, 'sessions'), join(usualHome, 'sessions')) }],
  ['默认的归档链到派活', async ({ root, archived }) => { await rm(archived, { recursive: true }); await symlink(join(root, 'sessions'), archived) }],
  ['整个默认目录链到派活', async ({ root, usualHome }) => { await rm(usualHome, { recursive: true }); await symlink(root, usualHome) }],
  ['文件名里没有编号，认不出是哪个对话', ({ usualDay }) => writeFile(join(usualDay, '备份.jsonl'), '')],
])('两边有同一个对话，或分不清时，只显示默认那份并标明不完整；分开以后接着加：%s', async (_, change) => {
  const homes = await twoHomes()
  await change(homes)
  expect((await homes.sample()).codex).toMatchObject(one)
  await rm(homes.usualHome, { recursive: true })
  const { codex } = await homes.sample(now + 300_000)
  expect(codex).toMatchObject(both)
  expect(codex!.incomplete).toBeUndefined()
})

it('派活目录有归档时不看里面，只显示默认那份并标明不完整', async () => {
  for (const make of [(archive: string) => mkdir(archive), (archive: string) => symlink('/别处', archive)]) {
    const { root, calls, sample } = await twoHomes()
    await make(join(root, 'archived_sessions'))
    expect((await sample()).codex).toMatchObject(one)
    expect(await calls()).toEqual([])
  }
})

it('默认目录的归档是链接时不跟过去看，只用快照并标明不完整', async () => {
  const { home, archived, calls, sample } = await twoHomes()
  await rm(archived, { recursive: true })
  const outside = join(home, '没授权的')
  await mkdir(outside)
  await writeFile(join(outside, session(7)), '')
  await symlink(outside, archived)
  const seen: string[] = []
  fsSeen.push = path => seen.push(path)
  onTestFinished(() => { delete fsSeen.push })
  expect((await sample()).codex).toMatchObject(one)
  expect(seen.filter(path => path.includes(session(7)))).toEqual([])
  expect(await calls()).toEqual([])
})

it('正在看会话时归档被换成链接：不跟过去看，这批不用', async () => {
  const { home, usualDay, archived, calls, sample } = await twoHomes()
  const outside = join(home, '没授权的')
  await mkdir(outside)
  await writeFile(join(outside, session(7)), '')
  const seen: string[] = []
  fsSeen.push = path => {
    if (path.startsWith(usualDay) && !seen.some(one => one.startsWith(usualDay))) { rmSync(archived, { recursive: true }); symlinkSync(outside, archived) }
    return seen.push(path)
  }
  onTestFinished(() => { delete fsSeen.push })
  expect((await sample()).codex).toMatchObject(one)
  expect(seen.filter(path => path.startsWith(archived + '/') || path.startsWith(outside))).toEqual([])
  expect(await calls()).toEqual([])
})

it('归档里有打不开的，说不清是什么：只用快照并标明不完整', async () => {
  const { home, archived, calls, sample } = await twoHomes()
  await symlink(join(home, '没授权的.jsonl'), join(archived, session(7)))
  expect((await sample()).codex).toMatchObject(one)
  expect(await calls()).toEqual([])
})

it('快照等超时了、别的还没好时刚读到：这次就用上', async () => {
  const { reader } = await setup()
  Object.assign(reader, { dispatch: undefined, sampleWidget: vi.fn().mockResolvedValueOnce('pending').mockResolvedValue({ snapshot: { codex: { tokens: 7 } }, readAt: now }), lateWidget: {} })
  expect((await reader.read(now)).codex).toEqual({ tokens: 7 })
})

it('过了午夜、新的一份还没来：显示时按每日记录重新加，有没有派活目录、合计数没数过都一样', () => {
  const at = new Date(2026, 11, 25, 23, 59, 50).getTime(), day = (dayKey: string, tokens: number, costUSD: number) => ({ dayKey, tokens, costUSD })
  const codex = { observedAt: at, tokenObservedAt: at, tokens: 1000, tokenScope: 'last30days', cost: { amount: 10, currency: 'USD', kind: 'estimate', scope: 'last30days' }, daily: [day('2026-11-26', 900, 9), day('2026-12-25', 100, 1)] } as const satisfies MonitorUsageSource
  const total = { at, day: '2026-12-25', tokens: 1600, costUSD: 16, daily: [day('2026-11-26', 1400, 14), day('2026-12-25', 200, 2)] }
  const shown = (dispatch: Parameters<typeof withDispatchUsage>[1], now: number) => {
    const { tokens, cost, incomplete } = usageAsOf(withDispatchUsage({ ...codex, daily: [...codex.daily] }, dispatch), now)
    return [tokens, cost?.amount, incomplete]
  }
  for (const [dispatch, before, after] of [[null, [1000, 10, undefined], 100], [undefined, [1000, 10, true], 100], [total, [1600, 16, undefined], 200]] as const) {
    expect(shown(dispatch, at + 5_000)).toEqual(before)
    expect(shown(dispatch, at + 20_000)).toEqual([after, after / 100, true])
    // 一天都不剩时是 0，不留着过期的合计。
    expect(shown(dispatch, at + 30 * 86_400_000)).toEqual([0, 0, true])
  }
})

it('已经看到重复时，命令出错也不再用上一批', async () => {
  const { root, usualHome, install, sample } = await twoHomes()
  expect((await sample()).codex).toMatchObject(both)
  await rm(usualHome, { recursive: true })
  await symlink(root, usualHome)
  await install('exit 1')
  for (const at of [now + 300_000, now + 900_000]) expect((await sample(at)).codex).toMatchObject(one)
})

it.each(['撤掉授权', '关掉 Codex'])('数到一半%s，后面的命令不再起，这批也不用', async how => {
  const homes = await twoHomes()
  await homes.install('sleep 0.3; ' + answer)
  const running = homes.sample()
  await vi.waitFor(async () => expect(await homes.calls()).toHaveLength(1))
  if (how === '撤掉授权') homes.grants.length = 0
  else homes.codex.enabled = false
  expect((await running).codex).toMatchObject(one)
  expect(await homes.calls()).toHaveLength(1)
})

it('有一层列不出来时，这批不用', async () => {
  const { usualDay, sample } = await twoHomes()
  onTestFinished(() => chmod(usualDay, 0o700))
  await chmod(usualDay, 0)
  expect((await sample()).codex).toMatchObject(one)
})

it.each([
  ['从派活搬到默认', '', `mv "$X/1.jsonl" "$U/1.jsonl"`],
  ['从默认搬到派活', '', `mv "$U/2.jsonl" "$X/2.jsonl"`],
  ['派活新开一个又搬到默认', 'touch "$X/3.jsonl"', 'mv "$X/3.jsonl" "$U/3.jsonl"'],
  ['拷到默认又删掉', 'cp "$X/1.jsonl" "$U/1.jsonl"', 'rm "$U/1.jsonl"'],
  ['换掉一层文件夹', '', 'mv "$X" "$X-旧" && mkdir "$X" && cp "$X-旧/"* "$X" && rm -r "$X-旧"'],
])('正在数的时候%s：这批不用，下一批接着加', async (_, first, then) => {
  const homes = await twoHomes()
  const move = `X="$HOME/agent-tools/codex-home/sessions/2026/12/24"; U="$HOME/.codex/sessions/2026/12/24"
case "$CODEX_HOME" in */.codex) ${then || ':'};; *) ${first || ':'};; esac`
  await homes.install([1, 2, 3].reduce((text, n) => text.replaceAll(`${n}.jsonl`, session(n)), move) + '\n' + answer)
  expect((await homes.sample()).codex).toMatchObject(one)
  await homes.install()
  const { codex } = await homes.sample(now + 300_000)
  expect(codex).toMatchObject(both)
  expect(codex!.incomplete).toBeUndefined()
})

it('数到一半默认目录改指到派活目录：上一批也不再用', async () => {
  const { root, usualHome, install, sample } = await twoHomes()
  expect((await sample()).codex).toMatchObject(both)
  await install(`[ -L "${usualHome}" ] || { rm -r "${usualHome}"; ln -s "${root}" "${usualHome}"; }; ` + answer)
  expect((await sample(now + 300_000)).codex).toMatchObject(one)
})

it('正在数的时候新开了对话：沿用上一批，不标不完整', async () => {
  const { extraDay, install, sample } = await twoHomes()
  const { codex } = await sample()
  await install(`touch "${extraDay}/${session(4)}"; ` + answer)
  await writeFile(join(extraDay, session(5)), '')
  expect((await sample(now + 300_000)).codex).toEqual(codex)
  expect((await sample(now + 600_000)).codex).toMatchObject({ ...both, tokenObservedAt: now + 600_000 })
})

it('数完以后再搬动、拷贝，或快照更新了，都沿用这一批，不和快照混着加', async () => {
  const { extraDay, usualDay, sample } = await twoHomes()
  const { codex } = await sample()
  await rename(join(usualDay, session(2)), join(extraDay, session(2)))
  await writeFile(join(usualDay, session(1)), '')
  expect((await sample(now + 1000)).codex).toEqual(codex)
  expect((await sample(now + 2000, false)).codex).toEqual(codex)
  expect((await sample(now + 300_000)).codex).toMatchObject(one)
})

it('同一天几条记录的金额对不上：能确定的照样加，标明不完整', async () => {
  const { home, install, sample } = await setup()
  await install()
  await writeFile(join(home, 'usual.json'), report(1000, [['2026-12-24', 300, 3], ['2026-12-25', 7, 1], ['2026-12-25', 7, 2]]))
  const { codex } = await sample()
  expect(usageToday(codex, now)).toEqual({ tokens: 307, partial: false, incomplete: true, costUSD: 3 })
})

it('撤掉授权后，正在列的目录剩下的文件一个也不再看', async () => {
  const { extraDay, usualHome, grants, reader } = await twoHomes()
  for (const n of [3, 4, 5]) await writeFile(join(extraDay, session(n)), '')
  const { dispatch } = reader as unknown as { dispatch: DispatchUsageReader }
  const seen: string[] = []
  const list = [...grants]
  // 每次核对授权都会来问一次；看到第二个文件时撤掉。
  let asked = 0
  grants.find = ((test: (item: CodexHomeGrant) => boolean) => { asked++; if (seen.length === 2) return undefined; return list.find(item => test(item)) }) as typeof grants.find
  fsSeen.push = (path: string) => { if (path.startsWith(extraDay) || path.startsWith(usualHome)) seen.push(path); return seen.length }
  onTestFinished(() => { delete (fsSeen as { push?: unknown }).push })
  await dispatch.read(now, true)
  expect(asked).toBeGreaterThan(2)
  expect(seen).toHaveLength(2)
})

it('Codex 主目录设在别处时，不管默认目录在不在、授没授权，都只用快照并标明不完整', async () => {
  const { home, env, usualHome, grants, calls, sample } = await twoHomes()
  env.CODEX_HOME = join(home, '别处')
  await mkdir(join(env.CODEX_HOME, 'sessions'), { recursive: true })
  expect((await sample()).codex).toMatchObject(one)
  grants.push(pinCodexHome(usualHome))
  expect((await sample(now + 300_000)).codex).toMatchObject(one)
  await rm(usualHome, { recursive: true })
  expect((await sample(now + 600_000)).codex).toMatchObject(one)
  await rm(env.CODEX_HOME, { recursive: true })
  expect((await sample(now + 900_000)).codex).toMatchObject(one)
  expect(await calls()).toEqual([])
  // 指的就是默认目录时照常数。
  await symlink(usualHome, env.CODEX_HOME)
  await mkdir(join(usualHome, 'sessions'), { recursive: true })
  expect((await sample(now + 1_200_000)).codex).toMatchObject(both)
})

it('有分支会话找不到来源、算不出用量时，其余的照样加，标明不完整', async () => {
  const { home, install, calls, sample } = await setup()
  await install()
  await writeFile(join(home, 'cost.json'), report(600, [['2026-12-25', 600, 6]], { historyCoverageIsEstablished: false, coverage: { unmetered: 1 } }))
  expect((await sample()).codex).toMatchObject({ tokens: 1600, cost: { amount: 16 }, incomplete: true })
  expect(await calls()).toHaveLength(2)
})

it('系统时间往回调以后马上重数，不等它追上来', async () => {
  const { home, install, sample } = await setup(snapshot(now - 9_000_000))
  await install()
  await sample()
  await writeFile(join(home, 'cost.json'), cost.replace('600', '900'))
  expect((await sample(now - 7_200_000, false)).codex).toMatchObject({ tokens: 1600, incomplete: true })
  expect((await sample(now - 7_200_000)).codex).toMatchObject({ tokens: 1900 })
})

it('关掉 Codex 时交回的那份标明不完整，再打开就接着加', async () => {
  const { codex, install, sample } = await setup()
  await install()
  await sample()
  codex.enabled = false
  expect((await sample(now + 30_000)).codex).toMatchObject({ tokens: 1000, incomplete: true })
  codex.enabled = true
  expect((await sample(now + 60_000)).codex).toMatchObject({ tokens: 1600 })
})

it('快照的合计是旧的、派活那份已经数好时，用数好的，不留着「至少」', () => {
  const at = new Date(2026, 11, 26, 9).getTime()
  const codex = { state: 'ok' as const, observedAt: at, tokens: 100, tokenScope: 'last30days' as const, tokenObservedAt: at, incomplete: true as const }
  const total = { tokens: 1_600, costUSD: 16, daily: [{ dayKey: '2026-12-26', tokens: 1_600, costUSD: 16 }], at, day: '2026-12-26' }
  expect(withDispatchUsage(codex, total)).toEqual({ state: 'ok', observedAt: at, tokens: 1_600, tokenScope: 'last30days', tokenObservedAt: at, daily: total.daily,
    cost: { amount: 16, currency: 'USD', kind: 'estimate', scope: 'last30days' } })
})
