import { execFileSync } from 'node:child_process'
import { access, chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as automations from '../../src/main/automations.ts'
import { ReadOnlyProcess } from '../../src/main/committee-run.ts'
import type { Groups, GroupsOptions } from '../../src/main/groups.ts'
import { Limits, type Allowed, type Doing, type Task, type Used } from '../../src/main/limits.ts'
import { GroupLogUsage, type GroupUsage, type GroupUsageRequest } from '../../src/main/log-usage.ts'
import { ProjectStore } from '../../src/main/project-store.ts'
import { releaseDenied } from '../../src/main/release-guard.ts'
import { Reminders } from '../../src/main/reminders.ts'
import { maxFixes, type AutoDraft } from '../../src/shared/dispatch.ts'
import { command } from '../command.ts'
import { setup, until } from './groups-fixture.ts'

const key = 'cg-1'
const noon = new Date(2026, 11, 18, 12).getTime(), midnight = new Date(2026, 11, 19).getTime()
const uuid = (n: number) => `99999999-0000-4000-8000-00000000000${n}`
beforeEach(() => { vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
const usagePath = (groups: Groups, id = key) => groups['usagePath'](id)

/** 用量由测试说了算：spent 是今天各用了多少，算在最近那件事上；broken 是读不到。 */
async function metered(more: Partial<GroupsOptions> = {}) {
  const at = await setup(), clock = { now: noon }, spent: Record<string, number> = {}, broken = new Set<string>()
  const usage = vi.fn(async ({ key: id, parts }: GroupUsageRequest): Promise<GroupUsage | undefined> => {
    if (broken.has(id)) return undefined
    const today = { claude: spent[id] ?? 0 }, part = parts.at(-1)?.id, tasks = part ? { [part]: today } : {}
    return { sources: new Map([['日志:' + id, { today, tasks }]]), today: { ...today }, tasks: new Map(Object.entries(tasks).map(([task, tokens]) => [task, { ...tokens }])), last: new Map(), lastAt: 0 }
  })
  const projectChanged = vi.fn()
  const open = (extra: Partial<GroupsOptions> = {}) => at.open(() => clock.now, undefined, undefined, undefined, undefined, { usage, projectChanged, ...more, ...extra })
  const groups = open()
  /** 说一句，等它做完。 */
  const say = async (text: string, id?: string) => {
    expect(await groups.say(key, text, undefined, [], false, undefined, id)).toBe('ok')
    await until(() => expect(groups.count).toBe(0))
  }
  return { ...at, clock, spent, broken, usage, projectChanged, groups, open, say }
}

it('用量：从没用过的是 0，不用去算；没接上、派活记录读不到的是读不到，不是 0', async () => {
  const at = await metered()
  expect(await at.groups.used(key)).toEqual({ at: noon, day: 0 })
  expect(at.usage).not.toHaveBeenCalled()
  expect(await at.groups.used('没有这个群')).toBeNull()
  expect(await at.open({ usage: undefined }).used(key)).toBeNull()
  at.state.mockResolvedValue(null as never)
  expect(await at.groups.used(key)).toBeNull()
})

it('用量：一轮算完给大家用，写的是开始算的时间；今天算过的不重算，问到哪件事就给哪件的', async () => {
  const at = await metered(), id = '99999999-0000-4000-8000-000000000001'
  await at.say('你好', id)
  at.spent[key] = 70
  // 关掉以前存下的旧数不能直接拿来用，要重新算。
  await writeFile(usagePath(at.groups), JSON.stringify({ day: '2026-12-18', sources: { ['日志:' + key]: { today: { claude: 5 }, tasks: {} } } }))
  const groups = at.open(), gate = Promise.withResolvers<void>(), real = at.usage.getMockImplementation()!
  at.usage.mockClear()
  at.usage.mockImplementationOnce(async request => { await gate.promise; return real(request) })
  const asked = [groups.used(key), groups.used(key, id), groups.used(key, '别的')]
  await until(() => expect(at.usage).toHaveBeenCalled())
  at.clock.now += 5_000
  gate.resolve()
  expect(await Promise.all(asked)).toEqual([
    { at: noon, day: 70, tasks: [70] }, { at: noon, day: 70, task: 70, tasks: [70] }, { at: noon, day: 70, tasks: [70] }])
  at.clock.now += 60_000
  expect(await groups.used(key)).toMatchObject({ at: noon, day: 70 })
  expect(at.usage).toHaveBeenCalledTimes(1)
})

it('用量：今天算成过就先用那一份，不等正在重算的；上一轮没算成的要等', async () => {
  const at = await metered(), real = at.usage.getMockImplementation()!
  await at.say('你好')
  at.spent[key] = 70
  const groups = at.open()
  expect(await groups.used(key)).toMatchObject({ day: 70 })
  /** 再算一轮，卡在半路。 */
  const stuck = async () => {
    const gate = Promise.withResolvers<void>()
    at.usage.mockImplementationOnce(async request => { await gate.promise; return real(request) })
    at.clock.now += 31_000
    groups['refreshUsage']((await groups['list']())[0]!, [])
    return gate
  }
  let gate = await stuck()
  at.spent[key] = 90
  expect(await groups.used(key)).toMatchObject({ at: noon, day: 70 })
  at.broken.add(key)
  gate.resolve()
  await groups['totals'].get(key)!.done
  gate = await stuck()
  const asked = groups.used(key), done = vi.fn()
  void asked.then(done)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(done).not.toHaveBeenCalled()
  at.broken.clear()
  gate.resolve()
  expect(await asked).toMatchObject({ day: 90 })
})

it('用量：每一轮都算不成、后面又总有一轮排着，等完一轮就算读不到，他那句马上有结果', async () => {
  const at = await metered()
  await at.say('你好')
  const limits: Limits = new Limits({ store: new ProjectStore(join(at.home, 'data')), now: () => at.clock.now, usage: (group, task) => groups.used(group, task), changed() {} })
  const groups = at.open({ limits }), [group] = await groups['list']()
  await limits.set(key, { day: 50 })
  // 每轮读到一半就过了半分钟，又排上一轮，最后没读成。
  at.usage.mockImplementation(async () => {
    at.clock.now += 31_000
    groups['refreshUsage'](group!, [])
    await new Promise(resolve => setTimeout(resolve, 20))
    return undefined
  })
  const soon = <T>(work: Promise<T>) => Promise.race([work, new Promise(resolve => setTimeout(resolve, 3000, '没等到'))])
  expect(await soon(groups.used(key))).toBeNull()
  expect(await soon(groups.say(key, '改首页'))).toBe('limit')
  at.usage.mockImplementation(async () => undefined)
})

it('用量：正用着的那段日志清掉了，又有一个不相干的文件夹读不开，照旧用存下的数；从没算到过的才算读不到', async () => {
  const at = await setup(), reader = new GroupLogUsage(), root = dirname(at.project)
  let now = noon
  const open = () => at.open(() => now, undefined, undefined, undefined, undefined, { usage: async request => reader.read(request) }), groups = open()
  await groups.say(key, '你好')
  await until(() => expect(groups.count).toBe(0))
  const log = join(at.project, await at.session() + '.jsonl'), other = join(root, '别的项目')
  await mkdir(at.project, { recursive: true })
  await writeFile(log, JSON.stringify({ type: 'assistant', timestamp: new Date(now).toISOString(), message: { id: '答', usage: { input_tokens: 40, output_tokens: 2 } } }) + '\n')
  const used = async () => {
    now += 31_000
    groups['refreshUsage']((await groups['list']())[0]!, [])
    await groups['totals'].get(key)!.done
    return groups.used(key)
  }
  expect(await used()).toMatchObject({ day: 42 })
  await mkdir(other, { mode: 0 })
  try {
    await rm(log)
    expect(await used()).toMatchObject({ day: 42 })
    await writeFile(usagePath(groups), JSON.stringify({ day: '2026-12-18', sources: {} }))
    expect(await used()).toBeNull()
  } finally { await chmod(other, 0o700) }
})

it('用量：退出时还没读完的不等了，正等着它的那句马上有结果，不说成被上限挡住', async () => {
  const at = await metered()
  await at.say('你好')
  const limits: Limits = new Limits({ store: new ProjectStore(join(at.home, 'data')), now: () => at.clock.now, usage: (group, task) => groups.used(group, task), changed() {} })
  const groups = at.open({ limits })
  await limits.set(key, { day: 50 })
  at.usage.mockClear()
  at.usage.mockImplementation(() => new Promise(() => {}))
  committed(at.dir)
  const said = groups.say(key, '开始做第二阶段', undefined, [], false, '', uuid(1), 'new', 'pass'), used = groups.used(key)
  const opened = groups.openThing(key, '另开一件')
  await until(() => expect(at.usage).toHaveBeenCalled())
  const start = Date.now()
  await groups.shutdown()
  expect(await Promise.all([said, used, opened])).toEqual(['failed', null, { state: 'failed' }])
  expect(Date.now() - start).toBeLessThan(3000)
  expect(groups['usageWaits'].size).toBe(0)
})

it('自动开工复查途中他说一句，正问用量时退出：算没送到，不说成到上限', async () => {
  const at = await automated({ kind: 'check', time: '09:00', command: 'pnpm test' })
  let checks = 0
  vi.spyOn(automations, 'runCheck').mockImplementation(async (...args) => {
    if (!checks++) return { state: 'fix', text: '红了' }
    // 第二次是复查，一直没查完。
    return new Promise(resolve => args[4].addEventListener('abort', () => resolve({ state: 'failed', text: '' })))
  })
  await at.run()
  await until(async () => expect(await at.last()).toMatchObject({ state: 'checking', fixes: 1 }))
  const { thing } = (await at.last())!, asked = Promise.withResolvers<void>(), left = Promise.withResolvers<void>()
  at.allow.mockImplementation(async () => { asked.resolve(); await left.promise; return { state: 'blocked', kind: 'unread', why: '现在读不到用量，先不开始新的活。' } })
  const said = at.groups.say(thing!, '我来改')
  await asked.promise
  const leaving = at.groups.shutdown()
  left.resolve()
  expect(await said).toBe('failed')
  await leaving
})

it('总负责正要派活、在问用量时退出：回已经停下，不说读不到用量、请总指挥定了', async () => {
  const at = await limited()
  await at.say('一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const asked = Promise.withResolvers<void>(), left = Promise.withResolvers<void>()
  at.allow.mockImplementation(async () => { asked.resolve(); await left.promise; return { state: 'blocked', kind: 'unread', why: '现在读不到用量，先不开始新的活。' } })
  const answer = vi.spyOn(at.groups as unknown as { answerTool(...args: unknown[]): void }, 'answerTool')
  void step(at, at.groups, 'Agent', {}).catch(() => {})
  await asked.promise
  const leaving = at.groups.shutdown()
  left.resolve()
  await until(() => expect(answer).toHaveBeenCalled())
  expect(answer.mock.calls.map(([, , reply]) => reply)).toEqual([{ deny: '已经停下。' }])
  await leaving
})

it.each(['问用量', '准备起派活脚本', '登记谁动手'])('直接派给 Codex 的，正%s时退出：群里写明这次没派出去，重开后看得到', async when => {
  const at = await limited(), sent = join(at.home, '派过')
  await mkdir(join(at.home, 'bin'))
  command(join(at.home, 'bin/codex-worker'), '#!/bin/sh\ntouch "' + sent + '"\n')
  at.available.mockResolvedValue({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  const asked = Promise.withResolvers<void>(), left = Promise.withResolvers<void>(), hang = async () => { asked.resolve(); await left.promise }
  if (when === '问用量') at.allow.mockImplementation(async (_group, _task, what) => { if (what !== 'direct') return { state: 'ok' }; await hang(); return { state: 'blocked', kind: 'unread', why: '' } })
  else if (when === '准备起派活脚本') at.groups['options'].cli.refreshShellEnvironment = async () => { await hang(); return {} }
  else {
    // 只有要改文件的才登记。
    at.repo()
    const host = at.groups['direct']['host'], { writing } = host
    host.writing = async (...args) => { await writing(...args); await hang() }
  }
  const said = at.groups.say(key, '@Codex 查定价', undefined, [], when !== '登记谁动手', undefined, uuid(1))
  await asked.promise
  const leaving = at.groups.shutdown()
  left.resolve()
  expect(await said).toBe('ok')
  await leaving
  await expect(access(sent)).rejects.toThrow()
  expect((await at.open().chat(key))!.messages.at(-1)).toMatchObject({ kind: 'status', text: '监控台退出了，这次没派出去。要的话再发一次。', missed: 'codex', origin: uuid(1) })
})

it('用量：算不出来就是读不到，不拿上次的数顶；半分钟内不重算，过后再问会重新算', async () => {
  const at = await metered()
  await at.say('你好')
  at.spent[key] = 70
  const groups = at.open()
  expect(await groups.used(key)).toMatchObject({ day: 70 })
  at.broken.add(key)
  at.clock.now += 31_000
  groups['refreshUsage']((await groups['list']())[0]!, [])
  await groups['totals'].get(key)!.done
  at.usage.mockClear()
  expect(await groups.used(key)).toBeNull()
  expect(await groups.used(key)).toBeNull()
  expect(at.usage).not.toHaveBeenCalled()
  at.clock.now += 31_000
  expect(await groups.used(key)).toBeNull()
  expect(at.usage).toHaveBeenCalledTimes(1)
  at.broken.clear()
  at.clock.now += 31_000
  expect(await groups.used(key)).toMatchObject({ at: at.clock.now, day: 70 })
})

it.each(['对话日志', '项目文件夹', '总文件夹'])('用量：%s读不开，算没读到，不说成没用过；能读了又算得出；别的项目的读不开不碍事', async what => {
  const at = await setup(), reader = new GroupLogUsage(), root = dirname(at.project)
  let now = noon
  const groups = at.open(() => now, undefined, undefined, undefined, undefined, { usage: async request => reader.read(request) })
  await groups.say(key, '你好')
  await until(() => expect(groups.count).toBe(0))
  const { session } = JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))[key], log = join(at.project, session + '.jsonl')
  await mkdir(at.project, { recursive: true })
  await mkdir(join(root, '别的项目'), { mode: 0 })
  await writeFile(log, JSON.stringify({ type: 'assistant', timestamp: new Date(now).toISOString(), message: { id: '答', usage: { input_tokens: 40, output_tokens: 2 } } }) + '\n')
  const used = async () => {
    now += 31_000
    groups['refreshUsage']((await groups['list']())[0]!, [])
    await groups['totals'].get(key)!.done
    return groups.used(key)
  }
  expect(await used()).toMatchObject({ day: 42 })
  const locked = { 对话日志: log, 项目文件夹: at.project, 总文件夹: root }[what]!, { mode } = await stat(locked)
  await chmod(locked, 0)
  try { expect(await used()).toBeNull() } finally { await chmod(locked, mode) }
  expect(await used()).toMatchObject({ day: 42 })
  await chmod(join(root, '别的项目'), 0o700)
})

it('用量：跨过零点当场重算，零点前开始算的不当成今天的；前几天的合计记下来，只留七天', async () => {
  const at = await metered()
  await at.say('你好')
  at.spent[key] = 90
  at.clock.now = midnight - 1_000
  const old = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['2026-12-0' + (i + 1), i + 1]))
  await writeFile(usagePath(at.groups), JSON.stringify({ day: '2026-12-18', sources: {}, days: old }))
  const groups = at.open(), real = at.usage.getMockImplementation()!
  at.usage.mockImplementationOnce(async request => { const value = await real(request); at.clock.now = midnight + 1_000; at.spent[key] = 3; return value })
  expect(await groups.used(key)).toEqual({ at: midnight + 1_000, day: 3, days: [90, 8, 7, 6, 5, 4, 3], tasks: [3] })
  expect(JSON.parse(await readFile(usagePath(groups), 'utf8'))).toMatchObject({ day: '2026-12-19', days: { '2026-12-18': 90 } })
  // 装回旧版会丢掉前几天的，别的照样读得了。
  await writeFile(usagePath(groups), JSON.stringify({ day: '2026-12-19', sources: { 没了: { today: { codex: 4 }, tasks: {} } } }))
  expect(await at.open().used(key)).toMatchObject({ day: 7 })
})

it('用量：数变了、变得读不到了才叫页面重取，一直读不到不会反复叫', async () => {
  const at = await metered()
  await at.say('你好')
  await until(() => expect(at.usage).toHaveBeenCalled())
  const groups = at.open(), again = async () => { at.clock.now += 31_000; groups['refreshUsage']((await groups['list']())[0]!, []); await groups['totals'].get(key)!.done }
  at.spent[key] = 70
  await groups.used(key)
  at.projectChanged.mockClear()
  await again()
  expect(at.projectChanged).not.toHaveBeenCalled()
  at.spent[key] = 80
  await again()
  expect(at.projectChanged.mock.calls).toEqual([[key]])
  at.broken.add(key)
  await again()
  await again()
  await again()
  expect(at.projectChanged).toHaveBeenCalledTimes(2)
})

it('用量：另开的事都算进项目，合回了的也算；有一件读不到，合计就是读不到', async () => {
  const at = await metered(), thing = 'thing:12345678-0000-4000-8000-000000000001'
  await at.say('你好')
  await at.groups.shutdown()
  const path = join(at.store, 'groups.json'), index = JSON.parse(await readFile(path, 'utf8'))
  index[thing] = { dir: at.dir, thing: { parent: key, title: '以前的', state: 'merged', openedAt: noon, closedAt: noon, root: at.dir, copy: at.dir, branch: 'monitor/1', head: '1', base: 'main' } }
  await writeFile(path, JSON.stringify(index))
  const groups = at.open()
  await writeFile(usagePath(groups, thing), JSON.stringify({ day: '2026-12-18', sources: { 清掉了: { today: { codex: 5, claude: 1 }, tasks: {} } } }))
  at.spent[key] = 10
  expect(await groups.used(key)).toMatchObject({ day: 16 })
  expect(at.usage.mock.calls.map(([request]) => request.key)).toContain(thing)
  at.broken.add(thing)
  expect(await at.open().used(key)).toBeNull()
})

const why = '今天的用量到线了，先不开始新的活。'
const over = { type: 'result', subtype: 'success' }
const events = (...rows: unknown[]) => '事件：' + JSON.stringify(rows)

function committed(dir: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
  git('init', '-q', '-b', 'main'); git('config', 'user.name', '测试'); git('config', 'user.email', 'test@example.com')
  git('commit', '-q', '--allow-empty', '-m', '初始')
}
/** stopped 里的几样到线了；asks 是每次来问的。 */
async function limited(more: Partial<GroupsOptions> = {}) {
  const at = await setup(), stopped = new Set<Doing>(), asks: [string, Task | undefined, Doing][] = []
  const projectChanged = vi.fn(), usage = async (): Promise<GroupUsage> => ({ sources: new Map(), today: {}, tasks: new Map(), last: new Map(), lastAt: 0 })
  const allow = vi.fn(async (group: string, task: Task | undefined, what: Doing): Promise<Allowed> => {
    asks.push([group, task, what])
    if (what === 'check') await groups.used(group, task?.id)
    return stopped.has(what) ? { state: 'blocked' as const, kind: 'day' as const, why } : { state: 'ok' as const }
  })
  const open = () => at.open(Date.now, undefined, undefined, undefined, undefined, { limits: { allow }, usage, projectChanged, ...more })
  const groups: Groups = open()
  const say = (text: string, id?: string, task?: string, ask?: string) => groups.say(key, text, ask, [], false, undefined, id, task)
  const idle = () => until(() => expect(groups.count).toBe(0))
  /** 建成一个有提交的仓库，才能另开一件事、核对改动。 */
  const repo = () => committed(at.dir)
  const things = async () => Object.keys(JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))).filter(id => id.startsWith('thing:'))
  const copies = () => readdir(join(at.home, '.agent-monitor/copies')).catch(() => [])
  return { ...at, stopped, asks, allow, projectChanged, groups, open, say, idle, repo, things, copies }
}
it('另开的那件还开着没有：在建、开着都算；不要了就不算，并请项目那一页重取', async () => {
  // 用量算好了也会请那一页重取，这里不接用量，免得混在一起。
  const at = await limited({ usage: undefined })
  at.repo()
  const opening = at.groups.openThing(key, '查一下', [], true)
  await until(async () => expect(await at.things()).toHaveLength(1))
  const [id] = await at.things() as [string]
  expect(await at.groups.going(id)).toBe(true)
  await opening
  await until(async () => expect((await at.groups.groups())!.groups.find(group => group.key === id)!.thing!.state).toBe('open'))
  await at.idle()
  expect(await at.groups.going(id)).toBe(true)
  at.projectChanged.mockClear()
  const first = await at.groups.dropThing(id)
  if (first !== true) expect(await at.groups.dropThing(id, (first as { mark: string }).mark)).toBe(true)
  expect(at.projectChanged.mock.calls).toEqual([[key]])
  expect([await at.groups.going(id), await at.groups.going('thing:没有'), await at.groups.going(key)]).toEqual([false, false, false])
})

it.each(['重开时读得慢', '重开时读不到', '中间一轮没读到', '另一个项目一直读不到'])('用量到线提醒过一次，%s，读到以后不再弹一遍；加了用量再到线马上又弹', async how => {
  const at = await setup(), store = new ProjectStore(join(at.home, '项目记录')), shown: string[] = [], dir = join(at.home, 'other'), other = 'dir:' + dir
  let day = 120, now = noon, reading: Promise<Used | null> | undefined
  /** 重开一次监控台：什么都从存好的重新读。 */
  const open = () => {
    const limits = new Limits({ store, now: () => now, usage: async id => id === other ? null : reading ?? { at: now, day }, changed() {} })
    const groups = at.open(() => now, undefined, undefined, undefined, undefined, { snapshot: async id => ({ limits: await limits.view(id), broken: [], letters: [] }) })
    const reminders = new Reminders({ store, now: () => now, on: () => true, front: () => false, show: notice => { shown.push(notice.body) } })
    return { limits, async tick() { now += 60_000; const { rows, whole, unsure } = (await groups.waiting())!; await reminders.tick(rows, whole, unsure) } }
  }
  if (how === '另一个项目一直读不到') { await mkdir(dir); at.source.push({ key: other, name: 'other', chats: [{ dir, hidden: false }] }) }
  let app = open()
  for (const id of [key, other]) await app.limits.set(id, { day: 100 })
  await app.tick()
  expect(shown).toEqual(['用量到线了，等你选怎么办'])
  const slow = Promise.withResolvers<Used>()
  if (how.startsWith('重开')) app = open()
  if (how !== '另一个项目一直读不到') reading = how === '重开时读得慢' ? slow.promise : Promise.resolve(null)
  await app.tick()
  reading = undefined
  slow.resolve({ at: now, day })
  await app.tick()
  await app.tick()
  expect(shown).toHaveLength(1)
  // 真的不到线了才算处理了：他加了用量，后来又到线，是新的一次。
  await app.limits.more(key, (await app.limits.view(key)).hit!, 50)
  await app.tick()
  day = 400
  await app.tick()
  expect(shown).toHaveLength(2)
})

it('一直读不到用量：点过「这次继续」以后又被挡住，是新的一次，马上再弹', async () => {
  const at = await setup(), store = new ProjectStore(join(at.home, '项目记录')), shown: string[] = []
  let now = noon
  const limits = new Limits({ store, now: () => now, usage: async () => null, changed() {} })
  const groups = at.open(() => now, undefined, undefined, undefined, undefined, { snapshot: async id => ({ limits: await limits.view(id), broken: [], letters: [] }) })
  const reminders = new Reminders({ store, now: () => now, on: () => true, front: () => false, show: notice => { shown.push(notice.body) } })
  const tick = async () => { now += 60_000; const { rows, whole, unsure } = (await groups.waiting())!; await reminders.tick(rows, whole, unsure) }
  await limits.set(key, { day: 100 })
  expect(await limits.allow(key, { id: '甲' }, 'say')).toMatchObject({ state: 'blocked', kind: 'unread' })
  await tick()
  await tick()
  expect(shown).toEqual(['读不到用量，等你选怎么办'])
  expect(await limits.more(key, (await limits.view(key)).hit!, 1)).toEqual({ state: 'ok' })
  await tick()
  expect(await limits.allow(key, { id: '甲' }, 'say')).toEqual({ state: 'ok' })
  expect(await limits.allow(key, { id: '乙' }, 'say')).toMatchObject({ state: 'blocked', kind: 'unread' })
  await tick()
  expect(shown).toHaveLength(2)
})

/** Claude 动手前来问一步，返回监控台怎么答的。 */
let steps = 0
async function step(at: { dir: string }, groups: Groups, tool_name: string, tool_input: object, more: object = {}, id = key) {
  const request_id = '第' + ++steps + '步', live = groups['live'].get(id)!
  live.child.stdout.emit('data', JSON.stringify({ type: 'control_request', request_id, request: { subtype: 'hook_callback', callback_id: 'look', input: { hook_event_name: 'PreToolUse', tool_name, tool_input, ...more } } }) + '\n')
  let answer: any
  await until(async () => {
    answer = (await readFile(join(live.dir, '答复'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(row => row.request_id === request_id)
    expect(answer).toBeDefined()
  })
  const { permissionDecision: decision, permissionDecisionReason: reason } = answer.response.hookSpecificOutput ?? {}
  return [decision, reason]
}

it('到线：新的话收不下，不起进程、不进群记录；答题、问进度照常；放开后用原编号能送到', async () => {
  const at = await limited()
  at.stopped.add('say')
  expect(await at.say('改首页', uuid(1))).toBe('limit')
  await expect(at.calls()).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await at.said(at.groups)).toEqual([])
  expect(at.asks).toEqual([[key, { id: uuid(1), title: '改首页', fresh: true }, 'say']])
  at.stopped.clear()
  expect(await at.say('问我', uuid(1))).toBe('ok')
  await at.idle()
  at.stopped.add('say')
  const ask = (await at.groups.chat(key))!.messages.find(message => message.kind === 'ask')!
  expect(await at.say('进度怎么样？')).toBe('ok')
  expect(await at.say('甲', undefined, undefined, ask.id)).toBe('ok')
  await at.idle()
  // 接着说已有的一件，报那件的编号。
  at.asks.length = 0
  expect(await at.say('再改改', undefined, uuid(1))).toBe('limit')
  expect(at.asks).toEqual([[key, { id: uuid(1), title: expect.any(String) }, 'say']])
})

it('到线：没点题号、看得出是在答题的也照常', async () => {
  const at = await limited()
  await at.say('问我')
  await at.idle()
  at.stopped.add('say')
  expect(await at.say('甲')).toBe('ok')
  expect(at.asks).toHaveLength(1)
})

it('到线：在做的不受影响，被挡住的话也不停下正在做的核对', async () => {
  const at = await limited(), stop = vi.fn(async () => {})
  await at.say('一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  at.groups['checks'].set(key, { check: { stop } as never, done: Promise.resolve() })
  at.stopped.add('say')
  expect(await at.say('再加一样')).toBe('limit')
  expect(stop).not.toHaveBeenCalled()
  expect((await at.groups.chat(key))!.claude).toBeDefined()
  at.stopped.clear()
  expect(await at.say('再加一样')).toBe('ok')
  expect(stop).toHaveBeenCalledOnce()
  at.groups['checks'].clear()
})

it('到线：另开一件事、去查一下都不开，不留副本和登记，附件还能用', async () => {
  const at = await limited()
  at.repo()
  at.stopped.add('open').add('investigate')
  const file = await at.groups.attach(key, { name: '说明', bytes: Buffer.from('字') })
  if (typeof file === 'string') throw new Error(file)
  expect(await at.groups.openThing(key, '改首页', [file.id], false, undefined, uuid(1))).toEqual({ state: 'limit' })
  expect(await at.groups.openThing(key, '查一下', [], true, undefined, uuid(2), 'investigate')).toEqual({ state: 'limit' })
  expect(at.asks).toEqual([[key, { id: uuid(1), title: '改首页', fresh: true }, 'open'], [key, { id: uuid(2), title: '查一下', fresh: true }, 'investigate']])
  expect([await at.things(), await at.copies()]).toEqual([[], []])
  at.stopped.clear()
  const opened = await at.groups.openThing(key, '改首页', [file.id], false, undefined, uuid(1))
  if (opened.state !== 'ok') throw new Error(opened.state)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  // 在那件事里说话，问的也是项目自己的。
  await at.idle()
  at.asks.length = 0
  await at.groups.say(opened.key, '再改改')
  expect(at.asks).toMatchObject([[key, { title: '再改改', fresh: true }, 'say']])
})

async function automated(rule: AutoDraft) {
  const at = await limited()
  at.repo()
  at.quotas.mockResolvedValue([{ agent: 'claude', state: 'ok', left: 90, window: '5h' }] as never)
  const [{ id }] = (await at.groups.saveRule(key, rule))! as [{ id: string }]
  const last = async () => (await at.groups.rules(key))![0]!.last
  return { ...at, run: () => at.groups.runRule(key, id), last }
}

it('到线：自动开工记没开工，说明是被用量上限挡住，不留副本；旧版认得这份记录', async () => {
  const at = await automated({ kind: 'say', time: '09:00', text: '做一遍' })
  at.stopped.add('auto')
  await at.run()
  await until(async () => expect(await at.last()).toMatchObject({ state: 'skipped', why: 'quota', text: '被用量上限挡住了，没开工。' }))
  expect(at.asks).toEqual([[key, { title: '做一遍', fresh: true }, 'auto']])
  expect([await at.things(), await at.copies()]).toEqual([[], []])
  await until(async () => expect((await at.said(at.groups)).at(-1)).toEqual(['claude', 'status', '自动开工：被用量上限挡住了，没开工。']))
  // 旧版只认这四个原因，多一个就把整份规则当成坏的。
  const [saved] = JSON.parse(await readFile(join(at.store, 'automations.json'), 'utf8'))
  expect(['active', 'quota', 'unread', 'full']).toContain(saved.rule.last.why)
})

it('自动开工的检查把密钥打了出来：发给 Claude 的话、存的记录、贴进群的都遮过', async () => {
  const at = await automated({ kind: 'check', time: '09:00', command: 'pnpm test' }), secrets = ['sk-ant-abcdefghijkl0123456789', 'hunter2-very-secret-pw']
  const text = `少了一个文件\nANTHROPIC_API_KEY=${secrets[0]}\npassword=${secrets[1]}\n最后一行`
  vi.spyOn(automations, 'runCheck').mockResolvedValue({ state: 'fix', text })
  await at.run()
  await until(async () => expect((await at.last())?.fixes).toBe(maxFixes))
  await until(async () => expect((await at.last())?.state).toBe('stuck'))
  const [thing] = await at.things(), files = await readdir(at.store, { recursive: true, withFileTypes: true })
  const saved = (await Promise.all(files.filter(item => item.isFile()).map(item => readFile(join(item.parentPath, item.name), 'utf8')))).join('\n')
  const sent = JSON.stringify([await at.calls(), await at.texts()]), said = JSON.stringify((await at.groups.chat(thing as string))!.messages)
  for (const all of [saved, sent, said]) {
    expect(all).toContain('少了一个文件')
    for (const secret of secrets) expect(all).not.toContain(secret)
  }
})

it('到线：自动开工查出没过也不去修，检查输出留着', async () => {
  const at = await automated({ kind: 'check', time: '09:00', command: 'pnpm test' })
  vi.spyOn(automations, 'runCheck').mockImplementation(async () => { at.stopped.add('auto'); return { state: 'fix', text: '红了' } })
  await at.run()
  await until(async () => expect(await at.last()).toMatchObject({ state: 'skipped', why: 'quota', text: '被用量上限挡住了，没开工。\n红了' }))
  await expect(at.calls()).rejects.toMatchObject({ code: 'ENOENT' })
  expect(at.asks.map(([, , what]) => what)).toEqual(['auto', 'auto'])
})

it('到线：检查没过又什么都没输出，只记一句，后面不留空行', async () => {
  const at = await automated({ kind: 'check', time: '09:00', command: 'pnpm test' })
  vi.spyOn(automations, 'runCheck').mockImplementation(async () => { at.stopped.add('auto'); return { state: 'fix', text: '' } })
  await at.run()
  await until(async () => expect(await at.last()).toMatchObject({ state: 'skipped', why: 'quota', text: '被用量上限挡住了，没开工。' }))
})

it('到线：Claude 用不了时不直接派给别家，写明这次没派出去', async () => {
  const at = await limited(), sent = join(at.home, '派过')
  await mkdir(join(at.home, 'bin'))
  command(join(at.home, 'bin/codex-worker'), '#!/bin/sh\ntouch "' + sent + '"\n')
  at.available.mockResolvedValue({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  at.stopped.add('direct')
  expect(await at.groups.say(key, '@Codex 查定价', undefined, [], true, undefined, uuid(1))).toBe('ok')
  expect((await at.groups.chat(key))!.messages.at(-1)).toMatchObject({ kind: 'status', text: '被用量上限挡住了，这次没派出去。', missed: 'codex', origin: uuid(1) })
  expect(at.asks.at(-1)).toEqual([key, { id: uuid(1), title: expect.any(String) }, 'direct'])
  await expect(access(sent)).rejects.toThrow()
  at.stopped.clear()
  await at.groups.say(key, '@Codex 查定价', undefined, [], true)
  await until(() => access(sent))
  // 等它退出、结果写进群，再收拾临时文件夹。
  await until(async () => expect((await at.said(at.groups)).at(-1)![2]).toContain('没有留下派活记录'))
})

it('到线：做完了不自动核对，那几条留在没核对，只说一遍；在核对的不受影响', async () => {
  const at = await limited(), ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue('{}')
  at.repo()
  at.stopped.add('check')
  await writeFile(join(at.dir, '页面'), '旧')
  const hook = { type: 'control_request', request_id: '写', request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} } } }
  await at.say(events('【标准】\n- 有金额\n- 能退款', hook), uuid(1))
  await until(async () => expect(await readFile(join(at.dir, '答复'), 'utf8')).toContain('写'))
  await writeFile(join(at.dir, '页面'), '金额')
  at.groups['live'].get(key)!.child.stdout.emit('data', [{ type: 'assistant', message: { content: [{ type: 'text', text: '【总结】好了' }] } }, over].map(row => JSON.stringify(row)).join('\n') + '\n')
  const notices = async () => (await at.groups.chat(key))!.messages.filter(message => message.text === '被用量上限挡住了，还没核对。先在说话框上面选怎么办，加了用量就接着核对。')
  await until(async () => expect(await notices()).toMatchObject([{ accept: uuid(1), kind: 'status' }]))
  const items = async () => (await at.groups.chat(key))!.tasks[0]!.acceptance!.items.map(item => item.state)
  expect(await items()).toEqual(['open', 'open'])
  for (let i = 0; i < 3; i++) { at.groups['swept'] = 0; await at.groups['sweep']() }
  expect(await notices()).toHaveLength(1)
  expect(ask).not.toHaveBeenCalled()
  const asked = () => at.asks.filter(([, , what]) => what === 'check'), before = asked()
  // 每算成一轮用量会再问一次。
  for (const one of before) expect(one).toEqual([key, { id: uuid(1), title: expect.any(String) }, 'check'])
  // 重开一次也记得是被挡住的，自己再问一次；还挡着就不再说一遍，他放开了就接着核对，不用他再说一句。
  const again = at.open()
  await again.chat(key)
  for (let i = 0; i < 3; i++) { again['swept'] = 0; await again['sweep']() }
  await until(() => expect(asked().length).toBeGreaterThan(before.length))
  for (let i = 0; i < 3; i++) { again['swept'] = 0; await again['sweep']() }
  expect(ask).not.toHaveBeenCalled()
  expect((await again.chat(key))!.messages.filter(message => message.text.includes('还没核对'))).toHaveLength(1)
  at.stopped.clear()
  await again.raised(key)
  await until(() => expect(ask).toHaveBeenCalled())
  await until(async () => expect((await again.chat(key))!.tasks[0]!.acceptance!.checkedAt).toBeDefined())
  ask.mockClear()
  await again.raised(key)
  for (let i = 0; i < 3; i++) { again['swept'] = 0; await again['sweep']() }
  expect(ask).not.toHaveBeenCalled()
})

/** 接上真的上限和假的用量，改完一件、等着核对。told 是核对没做时说的那几句。 */
async function unchecked(max = 50) {
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue('{}'), at = await metered()
  committed(at.dir)
  const limits: Limits = new Limits({ store: new ProjectStore(join(at.home, 'data')), now: () => at.clock.now, usage: (group, task) => groups.used(group, task), changed() {} })
  const groups = at.open({ limits })
  await limits.set(key, { day: max })
  await writeFile(join(at.dir, '页面'), '旧')
  const hook = { type: 'control_request', request_id: '写', request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} } } }
  expect(await groups.say(key, events('【标准】\n- 有金额', hook), undefined, [], false, undefined, uuid(1))).toBe('ok')
  await until(async () => expect(await readFile(join(at.dir, '答复'), 'utf8')).toContain('写'))
  await writeFile(join(at.dir, '页面'), '金额')
  const again = async () => { at.clock.now += 31_000; groups['refreshUsage']((await groups['list']())[0]!, []); await groups['totals'].get(key)!.done }
  const finish = () => groups['live'].get(key)!.child.stdout.emit('data', [{ type: 'assistant', message: { content: [{ type: 'text', text: '【总结】好了' }] } }, over].map(row => JSON.stringify(row)).join('\n') + '\n')
  const look = async () => { for (let i = 0; i < 3; i++) { groups['swept'] = 0; await groups['sweep'](); await new Promise(resolve => setTimeout(resolve, 50)) } }
  const told = async () => (await groups.chat(key))!.messages.filter(message => message.accept === uuid(1) && message.text.includes('还没核对')).map(message => message.text)
  return { ...at, ask, limits, groups, again, finish, look, told }
}
const unreadText = '现在读不到用量，还没核对。读到了就接着核对。', limitText = '被用量上限挡住了，还没核对。先在说话框上面选怎么办，加了用量就接着核对。'

it('做完时恰好读不到用量：说清读到了就接着核对；一直读不到不反复说，读到了自己接着核对', async () => {
  const at = await unchecked()
  at.broken.add(key)
  await at.again()
  at.finish()
  await until(async () => expect(await at.told()).toEqual([unreadText]))
  await at.look()
  await at.again()
  await at.look()
  expect(await at.told()).toEqual([unreadText])
  expect(at.ask).not.toHaveBeenCalled()
  at.broken.clear()
  await at.again()
  await at.look()
  await until(() => expect(at.ask).toHaveBeenCalled())
  expect(await at.told()).toEqual([unreadText])
})

it('做完时今天的上限到线了：每算成一轮再问一次，只说一遍；过了零点不用他点，自己接着核对', async () => {
  const at = await unchecked()
  at.spent[key] = 90
  await at.again()
  at.finish()
  await until(async () => expect(await at.told()).toEqual([limitText]))
  await at.again()
  await at.look()
  expect(await at.told()).toEqual([limitText])
  expect(at.ask).not.toHaveBeenCalled()
  at.clock.now = midnight + 1_000
  at.spent[key] = 3
  await at.look()
  await until(() => expect(at.ask).toHaveBeenCalled())
})

it('核对前问用量还没回来，他就加了用量：按新的上限再问，不照旧结果记成没核对', async () => {
  const at = await unchecked(), gate = Promise.withResolvers<void>(), real = at.limits.allow.bind(at.limits)
  at.spent[key] = 90
  await at.again()
  const allow = vi.spyOn(at.limits, 'allow').mockImplementationOnce(async (...args) => { const answer = await real(...args); await gate.promise; return answer })
  at.finish()
  await until(() => expect(allow).toHaveBeenCalled())
  expect(await at.limits.set(key, { day: 500 })).toEqual({ state: 'ok' })
  await at.groups.raised(key)
  gate.resolve()
  await until(() => expect(at.ask).toHaveBeenCalled())
  expect(await at.told()).toEqual([])
})

it('核对前问到的结果当场没用上，下次重新问，不拿旧的当数', async () => {
  const at = await unchecked(), gate = Promise.withResolvers<void>(), real = at.limits.allow.bind(at.limits)
  const allow = vi.spyOn(at.limits, 'allow').mockImplementationOnce(async (...args) => { const answer = await real(...args); await gate.promise; return answer })
  at.finish()
  await until(() => expect(allow).toHaveBeenCalled())
  // 还没问到，他又说了第二件，正在干。
  expect(await at.groups.say(key, '一直干', undefined, [], false, undefined, uuid(2), 'new')).toBe('ok')
  gate.resolve()
  await until(() => expect(at.groups['checkAsks'].size).toBe(0))
  at.spent[key] = 90
  await at.again()
  at.finish()
  await until(async () => expect(await at.told()).toEqual([limitText]))
  expect(at.ask).not.toHaveBeenCalled()
})

it('自动核对前问用量，一直读不回来：所有群照常看、照常收汇报和停下', async () => {
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue('{}')
  const asked = vi.fn(), slow = Promise.withResolvers<{ state: 'ok' }>()
  const at = await setup(), dir = join(at.home, 'other'), other = 'dir:' + dir
  committed(at.dir)
  await mkdir(dir)
  at.source.push({ key: other, name: '乙', chats: [{ dir, hidden: false }] })
  const groups = at.open(Date.now, undefined, undefined, undefined, undefined, { limits: { allow: async (_, __, what) => { if (what !== 'check') return { state: 'ok' }; asked(); return slow.promise } } })
  await writeFile(join(at.dir, '页面'), '旧')
  const hook = { type: 'control_request', request_id: '写', request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {} } } }
  await groups.say(key, events('【标准】\n- 有金额', hook))
  await until(async () => expect(await readFile(join(at.dir, '答复'), 'utf8')).toContain('写'))
  await writeFile(join(at.dir, '页面'), '金额')
  groups['live'].get(key)!.child.stdout.emit('data', [{ type: 'assistant', message: { content: [{ type: 'text', text: '【总结】好了' }] } }, over].map(row => JSON.stringify(row)).join('\n') + '\n')
  await until(async () => { await groups.chat(key); expect(asked).toHaveBeenCalled() })
  const soon = <T>(work: Promise<T>) => Promise.race([work, new Promise(resolve => setTimeout(resolve, 3000, '没等到'))])
  for (let i = 0; i < 3; i++) {
    groups['swept'] = 0
    expect(await soon(Promise.all([groups.groups(), groups.chat(key), groups.chat(other), groups.waiting()]))).not.toBe('没等到')
  }
  expect(await soon(groups.say(other, events('【汇报】乙好了', over)))).toBe('ok')
  await until(async () => expect((await groups.chat(other))!.messages.at(-1)!.text).toBe('乙好了'))
  expect(await soon(groups.halt(other))).not.toBe('没等到')
  // 同一轮只问一次，问到了自己接着核对。
  expect(asked).toHaveBeenCalledOnce()
  expect(ask).not.toHaveBeenCalled()
  slow.resolve({ state: 'ok' })
  await until(() => expect(ask).toHaveBeenCalled())
  expect(asked).toHaveBeenCalledOnce()
})

it('到线：总负责派活、起子助手、起工作流都拦下，别的步骤照常', async () => {
  const at = await limited()
  await at.say('一直干', uuid(1))
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const deny = ['deny', `${why}已经请总指挥定了。手上的先收尾，不要换个写法再派。`]
  at.asks.length = 0
  expect(await step(at, at.groups, 'Agent', {})).toEqual([undefined, undefined])
  expect(at.asks).toEqual([[key, { id: uuid(1), title: '一直干' }, 'helper']])
  at.stopped.add('delegate').add('helper')
  at.projectChanged.mockClear()
  for (const [tool, input] of [['Agent', {}], ['Workflow', { script: '' }], ['mcp__agent-bridge__dispatch', {}], ['Bash', { command: 'codex-worker . 改首页' }], ['Monitor', { command: 'nohup agy-ask . 看看 &' }]] as const) expect(await step(at, at.groups, tool, input), tool).toEqual(deny)
  // 他没在说话，页面要自己把到线的卡显示出来。
  expect(at.projectChanged.mock.calls.slice(0, 5)).toEqual(Array(5).fill([key]))
  // 被拦下的派活不算动过手，也不先要标准。
  expect((await at.groups.chat(key))!.tasks[0]!.acceptance).toBeUndefined()
  at.asks.length = 0
  for (const [tool, input] of [['Read', {}], ['Bash', { command: 'git log --grep codex-worker' }], ['mcp__agent-bridge__job_status', {}]] as const) expect(await step(at, at.groups, tool, input), tool).toEqual([undefined, undefined])
  expect(at.asks).toEqual([])
})

it('到线：接上真的上限和用量，今天用够了就收不下新的话，加了又能说', async () => {
  const at = await setup(), store = new ProjectStore(join(at.home, 'data')), spent = { claude: 100 }
  const usage = async (): Promise<GroupUsage> => ({ sources: new Map(), today: spent, tasks: new Map(), last: new Map(), lastAt: 0 })
  const limits: Limits = new Limits({ store, now: Date.now, usage: (group, task) => groups.used(group, task) })
  const groups = at.open(Date.now, undefined, undefined, undefined, undefined, { usage, limits })
  expect(await groups.say(key, '你好')).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
  expect(await limits.set(key, { day: 50 })).toEqual({ state: 'ok' })
  expect(await groups.say(key, '再来', undefined, [], false, undefined, uuid(1))).toBe('limit')
  const { hit } = await limits.view(key)
  expect(hit).toMatchObject({ kind: 'day', used: 100, held: '再来' })
  expect(await limits.more(key, hit!, 20)).toEqual({ state: 'ok' })
  expect(await groups.say(key, '再来', undefined, [], false, undefined, uuid(1))).toBe('ok')
})

const releases = { busy: () => false, steps: vi.fn(async () => ['sh 发布.sh']) } as unknown as NonNullable<GroupsOptions['releases']>

it('绕道上线：登记过的步骤拒绝，发布的写法变成「允许这一次」，子助手里的也一样；别的命令照旧', async () => {
  const at = await limited({ releases })
  await at.say('一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  for (const agent of [{}, { agent_id: '子助手' }]) for (const tool of ['Bash', 'Monitor']) {
    expect(await step(at, at.groups, tool, { command: 'cd . && sh 发布.sh' }, agent)).toEqual(['deny', releaseDenied])
    expect(await step(at, at.groups, tool, { command: 'npm publish' }, agent)).toEqual(['ask', undefined])
    expect(await step(at, at.groups, tool, { command: 'npm test' }, agent)).toEqual([undefined, undefined])
  }
  expect(releases.steps).toHaveBeenCalledWith(key)
  // 改文件又带发布的，先要标准的规矩还在，点头以后也要他允许。
  expect((await step(at, at.groups, 'Monitor', { command: 'codex-worker . 改; npm publish' }))[1]).toContain('请先发【标准】')
  expect(await step(at, at.groups, 'Bash', { command: 'codex-worker . 改; npm publish' })).toEqual(['ask', undefined])
  // 步骤读不出来时不放过去。
  vi.mocked(releases.steps).mockRejectedValueOnce(new Error('读不了'))
  expect((await step(at, at.groups, 'Bash', { command: 'sh 发布.sh' }))[0]).toBe('deny')
  // 真的来要「允许这一次」时，照原来的题问他。
  for (const tool of ['Bash', 'Monitor']) {
    at.groups['live'].get(key)!.child.stdout.emit('data', JSON.stringify({ type: 'control_request', request_id: '要允许' + tool, request: { subtype: 'can_use_tool', tool_name: tool, input: { command: 'npm publish' } } }) + '\n')
    await until(async () => expect((await at.groups.chat(key))!.messages.at(-1)).toMatchObject({ kind: 'ask', text: expect.stringContaining('运行一条命令'), permit: { tool, detail: '命令：npm publish' } }))
  }
})

it('绕道上线：只看不改时原来就拒绝的照旧拒绝，自动开工里直接拒绝', async () => {
  const at = await limited({ releases })
  await at.groups.say(key, '一直干', undefined, [], true)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  expect((await step(at, at.groups, 'Bash', { command: 'codex-worker . 改; npm publish' }))[0]).toBe('deny')
  expect(await step(at, at.groups, 'Bash', { command: 'sh 发布.sh' })).toEqual(['deny', releaseDenied])
  await at.groups.halt(key)
  at.repo()
  at.quotas.mockResolvedValue([{ agent: 'claude', state: 'ok', left: 90, window: '5h' }] as never)
  const [{ id }] = (await at.groups.saveRule(key, { kind: 'say', time: '09:00', text: '一直干' }))! as [{ id: string }]
  await at.groups.runRule(key, id)
  await until(async () => expect(await at.texts()).toHaveLength(2))
  const [thing] = await at.things()
  for (const agent of [{}, { agent_id: '子助手' }]) {
    for (const tool of ['Bash', 'Monitor']) {
      expect((await step(at, at.groups, tool, { command: 'npm publish' }, agent, thing))[1]).toContain('自动开工不能上线或发布')
      expect(await step(at, at.groups, tool, { command: 'sh 发布.sh' }, agent, thing)).toEqual(['deny', releaseDenied])
    }
    expect((await step(at, at.groups, 'Bash', { command: 'npm test' }, agent, thing))[0]).toBe('allow')
  }
  // 自动开工本来就不许派活，不用再问上限。
  expect(at.asks.map(([, , what]) => what)).not.toContain('delegate')
})

it('绕道上线、用量上限都只管立项项目的群，别的群不拦', async () => {
  const at = await limited({ releases })
  await at.say('一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  at.stopped.add('helper')
  delete (await at.groups['index']())[key]!.models
  for (const [tool, input] of [['Bash', { command: 'sh 发布.sh' }], ['Bash', { command: 'npm publish' }], ['Agent', {}]] as const) expect(await step(at, at.groups, tool, input)).toEqual([undefined, undefined])
  expect((await at.groups.chat(key))).toBeNull()
})

it('登记动手前的询问时写明：监控台没答好就不许做；另外两种通知不带', async () => {
  const at = await limited(), hook = { hookCallbackIds: ['look'] }
  await at.say('你好')
  await until(async () => expect(JSON.parse(await readFile(join(at.home, 'inputs.jsonl.hooks'), 'utf8'))).toEqual({ PreToolUse: [{ ...hook, onFailure: 'block' }], SubagentStart: [hook], UserPromptSubmit: [hook] }))
})

it.each([
  ['动手前来问', { subtype: 'hook_callback', callback_id: 'look', input: { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '页面' } } }, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '没能核对这一步，请再试一次。' } }],
  ['问能不能允许这一次', { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: '检查项目' } }, { behavior: 'deny', message: '没能核对这一步，请再试一次。' }],
  ['帮手开工', { subtype: 'hook_callback', callback_id: 'look', input: { hook_event_name: 'SubagentStart', agent_id: '帮手' } }, {}],
] as const)('处理时出了错也有回话，不让那一步干等；同一批里后面的照常处理：%s', async (_name, request, response) => {
  const at = await limited()
  await at.say('一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const live = at.groups['live'].get(key)!, look = { subtype: 'hook_callback', callback_id: 'look', input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} } }
  vi.spyOn(at.groups as unknown as { track(): void }, 'track').mockImplementationOnce(() => { throw new Error('坏了') })
  live.child.stdout.emit('data', [{ type: 'control_request', request_id: '出错', request }, { type: 'control_request', request_id: '后一个', request: look }].map(row => JSON.stringify(row)).join('\n') + '\n')
  const answers = async () => (await readFile(join(live.dir, '答复'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  await until(async () => expect(await answers()).toEqual([{ subtype: 'success', request_id: '出错', response }, { subtype: 'success', request_id: '后一个', response: {} }]))
})

it('副本里核对写到哪时出了错，也有回话', async () => {
  const at = await limited()
  at.repo()
  await at.groups.openThing(key, '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const [thing] = await at.things()
  vi.spyOn(at.groups as unknown as { copyWrite(): Promise<never> }, 'copyWrite').mockRejectedValue(new Error('坏了'))
  at.stopped.clear()
  const [decision, reason] = await step(at, at.groups, 'Edit', { file_path: '页面' }, { agent_id: '子助手' }, thing)
  expect(decision).toBe('deny')
  expect(reason).toMatch(/请再试一次/u)
})

it('自动开工正干着，说一句「只看不改」：马上送进去，它还没读到就停手', async () => {
  const at = await limited()
  at.repo()
  at.quotas.mockResolvedValue([{ agent: 'claude', state: 'ok', left: 90, window: '5h' }] as never)
  const [{ id }] = (await at.groups.saveRule(key, { kind: 'say', time: '09:00', text: '一直干' }))! as [{ id: string }]
  await at.groups.runRule(key, id)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const thing = (await at.things())[0]!, { dir } = at.groups['live'].get(thing)!, edit = async () => (await step(at, at.groups, 'Edit', { file_path: join(dir, '页面') }, {}, thing))[0]
  await until(async () => expect(await edit()).toBe('allow'))
  await writeFile(join(dir, '没读到'), '')
  expect(await at.groups.say(thing, '一直干', undefined, [], true)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  expect(await edit()).toBe('deny')
})
