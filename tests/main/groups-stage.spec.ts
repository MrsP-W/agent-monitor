import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { command } from '../command.ts'
import { TaskCheck } from '../../src/main/acceptance.ts'
import { Committee } from '../../src/main/committee.ts'
import { firstMessage } from '../../src/main/committee-build.ts'
import { DraftStore } from '../../src/main/draft-store.ts'
import type { Groups, GroupsOptions } from '../../src/main/groups.ts'
import { ProjectCalls, type ProjectHost } from '../../src/main/project-ipc.ts'
import { Stages, stageState } from '../../src/main/project-stage.ts'
import { Reminders } from '../../src/main/reminders.ts'
import type { DispatchRun, GroupMessage } from '../../src/shared/dispatch.ts'
import type { ProjectSnapshot, StageState } from '../../src/shared/project.ts'
import { cleanups, setup, until } from './groups-fixture.ts'

/** 群这边怎么接阶段：真的群，核对和立项记录用到时也是真的，三家用假命令顶替。 */
const key = 'cg-1'
const events = (...rows: unknown[]) => '事件：' + JSON.stringify(rows)
const end = { type: 'result', subtype: 'success' }
const edit = (id: string) => ({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: {}, agent_id: '子' } } })
const send = (id: string) => ({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'codex-worker . 改' } } } })
const options = (groups: Groups) => Reflect.get(groups, 'options') as { -readonly [K in keyof GroupsOptions]: GroupsOptions[K] }
const logFile = (store: string, id = key) => join(store, createHash('sha256').update(id).digest('hex').slice(0, 24) + '.jsonl')
const said = async (groups: Groups, id = key) => (await groups.chat(id))!.messages
const settled = (groups: Groups, text: string, id = key) => until(async () => { expect((await said(groups, id)).at(-1)!.text).toBe(text); expect((await groups.chat(id))!.claude).toBeUndefined() })
afterEach(() => { vi.restoreAllMocks() })

const run = (more: Partial<DispatchRun> & Pick<DispatchRun, 'id' | 'session'>): DispatchRun =>
  ({ agent: 'codex', role: 'write', state: 'done', dir: '', startedAt: Date.now(), lastAt: Date.now(), endedAt: Date.now(), model: '', steps: [], files: 0, title: '改页面', ...more })
function git(at: { dir: string; home: string }, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=测试', '-c', 'user.email=test@users.noreply.github.com', '-c', 'commit.gpgSign=false', ...args],
    { cwd: at.dir, encoding: 'utf8', env: { HOME: at.home, PATH: process.env.PATH } })
}
async function repo(at: Awaited<ReturnType<typeof setup>>) {
  await writeFile(join(at.dir, '页面'), '第一版')
  await writeFile(join(at.dir, '.gitignore'), '一直干\n答复\n')
  for (const args of [['init', '-q'], ['config', 'user.name', '测试'], ['config', 'user.email', 'test@users.noreply.github.com'], ['add', '.'], ['commit', '-qm', '立项']]) git(at, ...args)
}

it('这一阶段那件事：没进群时没有；进群后给编号、做到哪、小结和他最后说的那句，只看不改和问进度都不算', async () => {
  const at = await setup(), groups = at.open(), first = randomUUID(), { facts, send } = groups.stage
  expect(await facts(key, first, 0)).toEqual({ busy: undefined, asks: 0, things: [], doer: [] })
  expect(await send(key, events('【分工】目标：能下单', '【总结】能下单了。', end), first, 'pass')).toBe('ok')
  await settled(groups, '能下单了。')
  expect(await facts(key, first, 0)).toMatchObject({ busy: undefined, first: { id: first, state: 'done', round: first, summary: '能下单了。' } })
  // 同一个编号再送一次不多出一条。
  expect(await send(key, '再来一次', first, 'start')).toBe('ok')
  expect((await said(groups)).filter(m => m.from === 'me')).toMatchObject([{ id: first, tap: 'pass' }])
  await groups.say(key, events('【汇报】按钮在右边。', end), undefined, [], true, '', undefined, first)
  await settled(groups, '按钮在右边。')
  await groups.say(key, '进度怎么样？')
  expect((await facts(key, first, 0))!.first).toEqual({ id: first, state: 'done', round: first, summary: '能下单了。' })
  await groups.say(key, events('【总结】改好了。', end), undefined, [], false, '', undefined, first)
  await settled(groups, '改好了。')
  const round = (await said(groups)).findLast(m => m.from === 'me')!.id
  expect((await facts(key, first, 0))!.first).toEqual({ id: first, state: 'done', round, summary: '改好了。' })
})

it.each(['编号和批准时间', '只有立项编号'])('旧版记的首条也找得到：%s', async way => {
  const at = await setup(), id = randomUUID(), approved = Date.now() - 1000, first = firstMessage(id, approved), old = way === '只有立项编号' ? id : first
  await mkdir(at.store, { recursive: true })
  await writeFile(logFile(at.store), [{ id: old, at: approved + 1, from: 'me', kind: 'say', text: '做第一阶段' }, { id: '好了', at: approved + 2, from: 'claude', kind: 'summary', text: '做好了。' }].map(m => JSON.stringify(m)).join('\n') + '\n')
  const groups = at.open()
  expect((await groups.stage.facts(key, first, 0))!.first).toEqual({ id: old, state: 'done', round: old, summary: '做好了。' })
  // 重新批准过的，以前那条不算。
  if (old === id) expect((await groups.stage.facts(key, firstMessage(id, approved + 500), 0))!.first).toBeUndefined()
})

it('主项目在干、另开的事在干分得开；只看不改、等他答的题不算在干', async () => {
  const at = await setup(), groups = at.open(), { facts } = groups.stage
  const busy = async () => (await facts(key, undefined, 0))!.busy
  await repo(at)
  await groups.say(key, '一直干', undefined, [], true)
  await until(async () => expect((await groups.chat(key))!.claude).toBeDefined())
  expect(await busy()).toBeUndefined()
  await groups.say(key, '一直干')
  expect(await busy()).toBe('main')
  await groups.halt(key)
  expect(await busy()).toBeUndefined()
  await groups.say(key, '问我')
  await until(async () => expect(await facts(key, undefined, 0)).toMatchObject({ busy: undefined, asks: 1 }))
  const thing = await groups.openThing(key, '一直干') as { key: string }
  await until(async () => expect(await busy()).toBe('thing'))
  await until(async () => expect((await groups.chat(thing.key))!.claude).toBeDefined())
  expect(await busy()).toBe('thing')
  await groups.halt(thing.key)
  expect(await busy()).toBeUndefined()
  // 派出去的活还在跑也算；只看不改派出去查的不算。
  const session = await at.session(), look = (await said(groups)).find(m => m.look)!.id
  at.runs.push(run({ id: '在改', session, state: 'running' }))
  Reflect.set(groups, 'swept', 0)
  expect(await busy()).toBe('main')
  at.runs[0] = run({ id: '在查', session, state: 'running', role: 'read' })
  ;((await Reflect.get(groups, 'index').call(groups)) as Record<string, { runOrigins?: Record<string, string> }>)[key]!.runOrigins = { 在查: look }
  Reflect.set(groups, 'swept', 0)
  expect(await busy()).toBeUndefined()
})

it.each(['没登录，重开没接回', '意外退出，没送到的话又存不进'])('断在半路、已经说清要他再开口的，阶段显示停着，不一直写正在做：%s', async how => {
  const at = await setup(), first = randomUUID()
  let groups = at.open()
  expect(await groups.stage.send(key, '一直干', first, 'pass')).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  if (how.startsWith('没登录')) {
    await groups.shutdown()
    at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
    groups = at.open()
    await groups.resume()
  } else {
    await writeFile(join(at.dir, '暂停记录'), '')
    vi.spyOn(DraftStore.prototype, 'unsent').mockRejectedValue(new Error('ENOSPC'))
    expect(await groups.say(key, '改大一点', undefined, [], false, undefined, undefined, first)).toBe('ok')
    groups['live'].get(key)!.child.kill('SIGKILL')
  }
  await until(async () => expect((await said(groups)).at(-1)!.kind).toBe('failed'))
  expect((await at.entry()).interrupted).toMatchObject({ told: true })
  const facts = (await groups.stage.facts(key, first, 0))!
  expect(facts).toMatchObject({ busy: undefined, first: { state: 'blocked' } })
  expect(stageState({ progress: { since: 0 }, final: false, broken: false, sending: false, checking: false, offline: false, facts } as never)).toEqual({ state: 'halted' })
  // 核对和合回仍当它没完。
  expect(groups['engaged'](key, groups['entries'] && (await groups['entries'])[key]!, [])).toBe(true)
})

it('启动时 Claude 关着：没做的接回等打开以后补做一次；关着时「等你」的件数是 0，打开又报回来', async () => {
  const at = await setup(), before = at.open()
  await before.say(key, '问我')
  await until(async () => expect((await said(before)).at(-1)!.kind).toBe('ask'))
  await before.say(key, '一直干', undefined, [], false, undefined, undefined, 'new')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  await before.shutdown()
  at.disabled.push('claude')
  const groups = at.open()
  await groups.resume()
  await groups.publishAsks()
  expect(at.onAsks.mock.lastCall![0]).toEqual([])
  expect(await at.texts()).toHaveLength(2)
  at.disabled.pop()
  groups.opened()
  await until(async () => expect((await at.texts()).at(-1)).toContain('你上一轮被打断了'))
  await until(() => expect(at.onAsks.mock.lastCall![0]).toHaveLength(1))
  // 中途关掉、再叫一次也是 0；打开只重报件数，不再接一遍。
  at.disabled.push('claude')
  await groups.publishAsks()
  expect(at.onAsks.mock.lastCall![0]).toEqual([])
  at.disabled.pop()
  groups.opened()
  await until(() => expect(at.onAsks.mock.lastCall![0]).toHaveLength(1))
  expect(await at.texts()).toHaveLength(3)
})

it('问还有哪些项目在干时当场再查一遍派出去的活，Claude 关着也一样', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, '你好')
  await until(() => expect(groups.count).toBe(0))
  at.disabled.push('claude')
  expect(await groups.working()).toEqual([])
  at.runs.push(run({ id: '在改', session: await at.session(), state: 'running' }))
  expect(await groups.working()).toEqual(['网店'])
  Object.assign(at.runs[0]!, { state: 'done' })
  expect(await groups.working()).toEqual([])
})

it('有题没答的一件「不要了」，菜单栏的件数马上减', async () => {
  const at = await setup(), groups = at.open()
  await repo(at)
  const thing = await groups.openThing(key, '问我') as { key: string }
  await until(async () => { await groups.groups(); await groups.publishAsks(); expect(at.onAsks.mock.lastCall![0]).toHaveLength(1) })
  expect(await groups.dropThing(thing.key)).toBe(true)
  expect(at.onAsks.mock.lastCall![0]).toEqual([])
})

it('没合回的事只有一份名单：只看不改的、自动开工的都不列', async () => {
  const at = await setup(), groups = at.open()
  await repo(at)
  const open = async (text: string, look = false) => (await groups.openThing(key, text, [], look) as { key: string }).key
  const red = await open('改成红色'), seen = await open('看看颜色', true), auto = await open('每天检查')
  for (const id of [seen, auto]) await until(async () => expect((await said(groups, id)).length).toBeGreaterThan(1))
  ;((await Reflect.get(groups, 'index').call(groups)) as Record<string, { thing: { auto?: string } }>)[auto]!.thing.auto = '规则'
  expect((await groups.stage.facts(key, undefined, 0))!.things).toEqual([{ key: red, title: '改成红色' }])
  expect((await groups.project(key))!.things).toEqual(['改成红色'])
  expect(await groups.dropThing(red)).toBe(true)
  expect((await groups.stage.facts(key, undefined, 0))!.things).toEqual([])
})

it('动过手的：从那一刻起派出去写的、总负责自己动手的，合回来的事整件算，没合回的不算', async () => {
  const at = await setup(), groups = at.open(), { facts, book } = groups.stage
  await repo(at)
  await groups.say(key, '【汇报】甲')
  await until(async () => expect((await said(groups)).length).toBeGreaterThan(1))
  const session = await at.session(), old = (await said(groups))[0]!, since = (await said(groups)).at(-1)!.at + 1, early = { startedAt: old.at, endedAt: old.at, lastAt: old.at }
  await until(() => expect(Date.now()).toBeGreaterThan(since))
  await groups.say(key, '【汇报】乙', undefined, [], false, '', undefined, 'new')
  await until(async () => expect((await said(groups)).filter(m => m.from === 'claude')).toHaveLength(2))
  at.runs.push(run({ id: '早先', session, agent: 'codex', ...early }), run({ id: '只读', session, agent: 'codex', role: 'read' }), run({ id: '后来', session, agent: 'antigravity' }))
  Reflect.set(groups, 'swept', 0)
  expect((await facts(key, undefined, since))!.doer).toEqual(['antigravity'])
  // 阶段自己那份标准里记的不算：那是上一次核对时写的。
  const own = await book(key)
  own.get('stage:0').doer.push('codex')
  own.get(old.id).doer.push('claude')
  expect((await facts(key, undefined, since))!.doer).toEqual(['antigravity'])
  expect((await facts(key, undefined, 0))!.doer.toSorted()).toEqual(['antigravity', 'claude', 'codex'])
  at.runs.splice(0)
  Reflect.set(groups, 'swept', 0)
  const thing = (await groups.openThing(key, '改成红色') as { key: string }).key
  await until(async () => expect((await said(groups, thing)).length).toBeGreaterThan(1))
  ;(await book(thing)).get((await said(groups, thing))[0]!.id).doer.push('codex')
  expect((await facts(key, undefined, since))!.doer).toEqual([])
  const state = ((await Reflect.get(groups, 'index').call(groups)) as Record<string, { thing: { state: string; closedAt?: number } }>)[thing]!.thing
  Object.assign(state, { state: 'merged', closedAt: Date.now() })
  expect((await facts(key, undefined, since))!.doer).toEqual(['codex'])
  expect((await facts(key, undefined, Date.now() + 1000))!.doer).toEqual([])
})

it('不是项目群、另开的事、关掉 Claude Code 时没有', async () => {
  const at = await setup(), groups = at.open(), { facts } = groups.stage
  await repo(at)
  const thing = (await groups.openThing(key, '改成红色') as { key: string }).key
  expect([await facts('没有', undefined, 0), await facts(thing, undefined, 0)]).toEqual([undefined, undefined])
  at.disabled.push('claude')
  expect(await facts(key, undefined, 0)).toBeUndefined()
})

it('阶段首件第一次动手不被要求先列标准，动手的照样记下；别的事照旧要列', async () => {
  const at = await setup(), caseId = randomUUID(), first = firstMessage(caseId, Date.now())
  const answers = async () => (await readFile(join(at.dir, '答复'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => line.includes('请先发【标准】'))
  const groups = at.open()
  await groups.stage.send(key, events(edit('一'), '【总结】做好了。', end), first, 'start')
  await until(async () => expect(await answers()).toEqual([false]))
  const id = (await said(groups)).find(m => m.from === 'me')!.id
  expect((await groups.stage.book(key)).get(id)).toMatchObject({ doer: ['claude'], items: [] })
  await settled(groups, '做好了。')
  await groups.say(key, events(edit('二'), '【总结】改好了。', end), undefined, [], false, '', undefined, 'new')
  await until(async () => expect(await answers()).toEqual([false, true]))
  await settled(groups, '改好了。')
  // 第一阶段那条是立项时发的，没有记点了哪个按钮，靠群里的岗位分工认出是哪份立项书。
  const old = randomUUID(), started = firstMessage(old, Date.now())
  await Reflect.get(groups, 'post').call(groups, key, { id: 'committee:' + old, from: 'claude', kind: 'note', text: '岗位分工' })
  await groups.say(key, events(edit('三'), '【总结】也好了。', end), undefined, [], false, '', started, 'new')
  await until(async () => expect(await answers()).toEqual([false, true, false]))
})

it('群规矩：阶段标准另外核对，正式上线也要先问，写上线步骤推分支名、退回强制推、不写项目文件夹的完整位置', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, '你好')
  await until(async () => expect(await at.calls()).not.toHaveLength(0))
  const rules = (await at.calls())[0]!.args.join('\n')
  expect(rules).toContain('立项书的阶段标准由监控台另外核对，不重复写；这件事另有要求的照常列。')
  expect(rules).not.toContain('立项书的阶段标准已列好')
  expect(rules).toMatch(/删数据、停服、花钱、对外发消息、改产品方向、新建或轮换密钥、修改权限、正式上线，这几类事动手前必须先发【等你拍板】/u)
  for (const words of ['上线 git push origin 分支名，退回 git push --force origin 分支名', '不写项目文件夹的完整位置，写成 ~/…、$HOME/… 也不行', '第一次上线前就把退回写好', '不用 git pull', '不用 --mirror 和 --prune', '环境变量 RELEASE_COMMIT', '连着问好几遍，每一遍都要能单独跑通']) expect(rules).toContain(words)
})

function watched(groups: Groups) {
  const stages = { tick: vi.fn(async (_key: string) => {}), interrupt: vi.fn(async (_key: string) => {}), halt: vi.fn(async (_key: string) => {}) }
  options(groups).stages = stages
  return stages
}

it('群里有动静就让阶段看一眼：他说话、一轮开始和收尾、提问、总结、收起另开的事；另开的事也算在项目头上', async () => {
  const at = await setup(), groups = at.open(), { tick } = watched(groups)
  await repo(at)
  await groups.say(key, events('【总结】好了。', end))
  await settled(groups, '好了。')
  await until(() => expect(new Set(tick.mock.calls.flat())).toEqual(new Set([key])))
  // 收尾以后还要叫一次：那时才看得到已经没人在干。
  const busy = vi.fn()
  tick.mockImplementation(async id => { busy((await groups.stage.facts(id, undefined, 0))!.busy) })
  await groups.say(key, events('【总结】又好了。', end))
  await settled(groups, '又好了。')
  await until(() => expect(busy).toHaveBeenLastCalledWith(undefined))
  expect(busy).toHaveBeenCalledWith('main')
  await until(() => expect(Reflect.get(groups, 'starting').size).toBe(0))
  tick.mockReset()
  await Reflect.get(groups, 'post').call(groups, key, { from: 'claude', kind: 'ask', text: '用哪个？', options: ['甲'] })
  await until(() => expect(tick).toHaveBeenCalledTimes(1))
  // 监控台自己记的一句不算动静。
  await groups.note(key, '网站恢复了')
  await groups.stage.decided(key, '第 1 阶段', '通过')
  expect(tick).toHaveBeenCalledTimes(1)
  const thing = (await groups.openThing(key, events('【总结】改好了。', end)) as { key: string }).key
  await settled(groups, '改好了。', thing)
  await until(() => expect(Reflect.get(groups, 'starting').size).toBe(0))
  tick.mockClear()
  expect(await groups.dropThing(thing)).toBe(true)
  await until(() => expect(tick).toHaveBeenCalled())
  expect(new Set(tick.mock.calls.flat())).toEqual(new Set([key]))
})

it('派出去的活换了状态才让阶段看一眼，每次检查都一样时不叫', async () => {
  const at = await setup(), groups = at.open(), { tick } = watched(groups)
  await groups.say(key, events('【总结】好了。', end))
  await settled(groups, '好了。')
  const sweep = async () => { Reflect.set(groups, 'swept', 0); await Reflect.get(groups, 'sweep').call(groups) }
  await sweep()
  await until(() => expect(Reflect.get(groups, 'starting').size).toBe(0))
  at.runs.push(run({ id: '在查', session: await at.session(), role: 'review', state: 'running' }))
  tick.mockClear()
  await sweep()
  await until(() => expect(tick).toHaveBeenCalledTimes(1))
  await sweep()
  await sweep()
  expect(tick).toHaveBeenCalledTimes(1)
})

it('他又说了话就停下阶段核对，只看不改和问进度不停；点「都停下」也停', async () => {
  const at = await setup(), groups = at.open(), { interrupt, halt } = watched(groups)
  await groups.say(key, '看看颜色', undefined, [], true)
  await groups.say(key, '进度怎么样？')
  expect(interrupt).not.toHaveBeenCalled()
  await groups.say(key, '改成红色')
  expect(interrupt.mock.calls).toEqual([[key]])
  expect(halt).not.toHaveBeenCalled()
  await groups.halt(key)
  expect(halt.mock.calls).toEqual([[key]])
})

it('重开接回以后，每个项目群叫一次', async () => {
  const at = await setup(), groups = at.open(), { tick } = watched(groups)
  await groups.resume()
  await until(() => expect(tick.mock.calls).toEqual([[key]]))
})

/** 假的核对：每条都说做到了。 */
const checker = `#!/usr/bin/env node
const fs = require('node:fs'), task = process.argv.at(-1), home = process.env.HOME
const items = [...task.matchAll(/"id":"([a-f0-9-]+)"/g)].map(match => ({ id: match[1], state: 'met', text: '看得到。', proof: { path: '页面', start: 1, end: 1 } }))
fs.appendFileSync(home + '/问过', 'x')
const dir = fs.mkdtempSync(home + '/记录 ')
for (const name of ['report.md', 'answer.md']) fs.writeFileSync(dir + '/' + name, JSON.stringify({ items }))
console.log('记录目录：' + dir)
`
/** 立项记录、群、阶段都是真的，照 main.ts 的接法连起来。 */
async function staged(progress: object = {}) {
  const at = await setup([]), key = 'dir:' + at.dir, id = randomUUID(), approved = Date.now() - 60_000, first = firstMessage(id, approved), store = join(at.home, '立项'), saved = join(store, id, 'case.json')
  at.source.push({ key, name: 'shop', chats: [{ dir: at.dir, hidden: false }] })
  await repo(at)
  for (const path of [join(at.home, 'bin'), join(store, id)]) await mkdir(path, { recursive: true })
  for (const name of ['codex-worker', 'agy-ask']) command(join(at.home, 'bin', name), checker)
  const milestones = ['样子', '找书'].map((title, i) => ({ id: randomUUID(), title, see: title, pass: [title + '看得到'], day: i + 1 }))
  const bots = [{ kind: 'lead', agent: 'claude' }, { kind: 'backend', agent: 'codex' }, { kind: 'review', agent: 'antigravity' }].map(bot => ({ ...bot, name: bot.kind, duty: '', model: '', effort: '', write: true }))
  await writeFile(saved, JSON.stringify({ id, idea: '整理资料', at: approved, stage: 'started', answers: [], questions: [], missing: [], seats: [], replies: {}, picks: {}, reports: {}, files: [], build: { done: 5 },
    proposal: { version: 1, title: '资料册', verdict: 'do', reason: '', cost: 0, goal: '', risk: '', days: { smooth: 3, steady: 5 }, milestones, bots, spares: [], done: [{ text: '资料找得到' }], skip: [], deliver: [], disputes: [], opinions: [], absent: [], changes: [], risks: [] },
    approved: { at: approved, name: 'shop', dir: at.dir, step: 0, key, progress: { version: 1, passed: [], started: { 0: first }, ...progress } } }))
  const open = async () => {
    const groups = at.open(), on = options(groups)
    const committee = new Committee({ ...on, store, notify: vi.fn(), changed: vi.fn(), quotas: async () => [], folders: async () => [], groups, roles: { supported: async () => true, read: async () => null } } as unknown as ConstructorParameters<typeof Committee>[0])
    await committee.initialize()
    const stages = new Stages({ committee, groups: groups.stage, home: at.home, changed: vi.fn() })
    on.forGroup = one => committee.forGroup(one)
    on.stages = { tick: one => stages.tick(one), interrupt: one => stages.interrupt(one), halt: one => stages.halt(one) }
    const close = async () => { await stages.shutdown(); await groups.shutdown(); await committee.shutdown() }
    cleanups.push(close)
    const become = (state: StageState) => vi.waitFor(async () => { const view = await stages.read(key); expect(view?.state).toBe(state); return view! }, { timeout: 8000, interval: 30 })
    return { groups, committee, stages, close, become }
  }
  return { ...at, key, first, saved, open, asked: async () => (await readFile(join(at.home, '问过'), 'utf8').catch(() => '')).length }
}

it('第一阶段做完自己核对一次，他点了通过，第二阶段接着下达，群里写的是他点了通过', async () => {
  const at = await staged(), { key } = at, { groups, stages, become } = await at.open()
  await become('idle')
  await groups.say(key, events('【总结】样子做好了。', end), undefined, [], false, '', at.first)
  // 没有人去看这一页，也照样自动核对完。
  await until(async () => expect(await at.asked()).toBe(1))
  expect(await become('review')).toMatchObject({ step: 0 })
  const review = (await stages.review(key))!
  expect(review).toMatchObject({ summary: '样子做好了。', acceptance: { items: [{ text: '样子看得到', state: 'met' }] } })
  expect((await groups.stage.book(key)).get('stage:0').items).toHaveLength(1)
  expect(await stages.pass(key, review.digest)).toEqual({ state: 'ok' })
  const started = (await until(async () => { const { approved } = JSON.parse(await readFile(at.saved, 'utf8')); expect(approved.progress.started[1]).toBeDefined(); return approved }) as unknown as { progress: { started: string[] } }).progress.started[1]!
  await until(async () => expect((await said(groups, key)).filter(m => m.from === 'me')).toMatchObject([{ id: expect.any(String) }, { id: started, tap: 'pass', text: expect.stringContaining('第 2 阶段：找书') }]))
  expect((await said(groups, key)).find(m => m.id === started)).not.toHaveProperty('look')
  // 第二阶段的首件不带阶段标准。
  expect((await groups.chat(key))!.tasks.map(task => task.acceptance)).toEqual([undefined, undefined])
})

it('放项目的外接硬盘拔了再插回来：「等你看结果」只提醒一次，结论还在', async () => {
  const at = await staged(), { key } = at, { groups, stages, become } = await at.open(), none = async () => undefined
  const calls = new ProjectCalls({ store: at.projectStore, stages, founded: () => true, changed: () => {}, project: one => groups.project(one), mergeCheck: () => undefined,
    releases: { commands: async () => ({ state: 'missing' }), read: async () => null }, watch: { view: none }, limits: { view: async () => ({ used: 0 }) }, drafts: { read: async () => ({ drafts: [], letters: [], broken: [] }) }, backup: { restored: none },
    acceptanceBroken: async () => false, rulesBroken: async () => false, councilBroken: async () => [] } as unknown as ProjectHost)
  options(groups).snapshot = one => calls.snapshot(one)
  let now = new Date(2026, 11, 24, 12).getTime()
  const shown: string[] = [], reminders = new Reminders({ store: at.projectStore, now: () => now, on: () => true, front: () => false, show: ({ body }) => { shown.push(body) } })
  const remind = async () => { now += 60_000; const waiting = await groups.waiting(); await reminders.tick(waiting?.rows ?? [], waiting?.whole ?? false, waiting?.unsure) }
  await groups.say(key, events('【总结】样子做好了。', end), undefined, [], false, '', at.first)
  await become('review')
  await remind()
  await rename(at.dir, at.dir + '-拔掉了')
  await remind()
  expect(await calls.snapshot(key)).toMatchObject({ missed: true, away: true })
  expect(await calls.call('project-review', [key])).toBe('away')
  await rename(at.dir + '-拔掉了', at.dir)
  await remind()
  expect(shown).toEqual(['这一阶段做完了，等你看结果'])
  expect((await calls.snapshot(key)).stage).toMatchObject({ state: 'review' })
  expect(await at.asked()).toBe(1)
})

it.each(['还没送出去', '交给了 Claude、不知道读到没有'])('首条%s就退出，重开是还没开始，点「开始」只有一条', async when => {
  const next = randomUUID(), at = await staged({ passed: [{ step: 0, at: Date.now() - 1000, digest: '旧', lines: [] }], started: { 1: next } }), { key } = at
  if (when !== '还没送出去') {
    const one = await at.open()
    await one.groups.say(key, events('【总结】样子做好了。', end), undefined, [], false, '', at.first)
    await settled(one.groups, '样子做好了。', key)
    await one.close()
    const path = join(at.store, 'groups.json'), index = JSON.parse(await readFile(path, 'utf8'))
    const message: GroupMessage = { id: next, at: Date.now(), from: 'me', kind: 'say', text: '请做第 2 阶段：找书。', task: 'new', tap: 'pass' }
    index[key].interrupted = { at: Date.now(), runs: [], delivery: { offset: 0, inputs: [{ message, words: message.text }] } }
    await writeFile(path, JSON.stringify(index))
  }
  const { groups, stages, become } = await at.open()
  expect(await become('idle')).toMatchObject({ step: 1 })
  expect(await Promise.all([stages.start(key), stages.start(key)])).toEqual([{ state: 'ok' }, { state: 'ok' }])
  await until(async () => expect((await said(groups, key)).filter(m => m.id === next)).toHaveLength(1))
  expect((await said(groups, key)).filter(m => m.from === 'me' && m.id !== next)).toHaveLength(when === '还没送出去' ? 0 : 1)
})

it('他点的那几下记进决定记录；没有正文的群里不留空行，点了跳到前面最近看得见的那条', async () => {
  const at = await setup(), groups = at.open(), { decided } = groups.stage
  await groups.say(key, events('【总结】样子做好了。', end))
  await settled(groups, '样子做好了。')
  const summary = (await said(groups)).at(-1)!.id
  await decided(key, '第 1 阶段做完了，看结果', '通过')
  await decided(key, '第 2 阶段：找书', '开始')
  expect((await said(groups)).map(m => m.text)).toEqual([expect.any(String), '样子做好了。'])
  expect((await groups.groups())!.groups[0]!.last).toMatchObject({ id: summary })
  await decided(key, '总验收', '通过，结项', '你通过了总验收，项目结项了。')
  const closed = (await said(groups)).at(-1)!
  expect(closed).toMatchObject({ kind: 'status', text: '你通过了总验收，项目结项了。' })
  const { items } = (await groups.decisions())!, one = { project: key, projectName: '网店', kind: 'choice', from: 'claude', at: expect.any(Number) }
  expect(items.toSorted((a, b) => a.question!.localeCompare(b.question!))).toEqual([
    { ...one, id: summary, question: '第 1 阶段做完了，看结果', choice: '通过' }, { ...one, id: summary, question: '第 2 阶段：找书', choice: '开始' },
    { ...one, id: closed.id, question: '总验收', choice: '通过，结项' }].toSorted((a, b) => a.question.localeCompare(b.question)))
  expect((await groups.board())!.items.filter(item => !item.text.trim())).toEqual([])
})

it('阶段核对和总验收核对用掉的算进项目当天，不归到哪一件事；昨天的不算进今天', async () => {
  const at = await setup(), groups = at.open(), now = Date.now(), asked: string[][] = []
  options(groups).dispatch.usageLogs = async ids => { asked.push(ids); return [] }
  options(groups).usage = async () => ({ sources: new Map(), tasks: new Map(), today: {}, last: new Map(), lastAt: 0 })
  const book = await groups.stage.book(key)
  book.get('stage:0').costs.push({ id: randomUUID(), at: now, agent: 'claude', tokens: 7 }, { id: randomUUID(), at: now, agent: 'codex', run: '阶段那次核对' })
  book.get('final').costs.push({ id: randomUUID(), at: now, agent: 'claude', tokens: 20 }, { id: randomUUID(), at: now - 2 * 24 * 60 * 60_000, agent: 'claude', tokens: 100 })
  await groups.say(key, events('【汇报】好了', end))
  await settled(groups, '好了')
  await until(async () => expect((await groups.chat(key))!.today).toEqual({ claude: 27 }))
  expect(asked.at(-1)).toContain('阶段那次核对')
  expect((await groups.chat(key))!.tasks.map(task => task.tokens)).toEqual([undefined])
})

it('恢复备份时跳过去的那段时间派的活不贴进群，用量照算；那段时间撤掉后照常贴', async () => {
  const at = await setup(), groups = at.open(), asked: string[][] = []
  await groups.say(key, events('【汇报】好了', end))
  await settled(groups, '好了')
  const session = await at.session(), now = Date.now(), from = now - 3 * 60_000, to = now - 60_000
  let skipped = [{ from, to }]
  options(groups).skipped = async () => skipped
  options(groups).dispatch.usageLogs = async ids => { asked.push(ids); return [] }
  options(groups).usage = async () => ({ sources: new Map(), tasks: new Map(), today: {}, last: new Map(), lastAt: 0 })
  at.runs.push(run({ id: '那段时间派的', session, startedAt: from + 1000, endedAt: now, lastAt: now }), run({ id: '那段时间收的', session, startedAt: from - 1000, endedAt: from + 1000, lastAt: from + 1000 }),
    run({ id: '恢复后派的', session, startedAt: to + 1000, endedAt: now, lastAt: now }))
  const sweep = async () => { Reflect.set(groups, 'swept', 0); await Reflect.get(groups, 'sweep').call(groups); return (await said(groups)).flatMap(m => m.run ?? []) }
  expect(await sweep()).toEqual(['恢复后派的'])
  await until(() => expect(asked.at(-1)).toEqual(expect.arrayContaining(['那段时间派的', '那段时间收的'])))
  skipped = []
  expect((await sweep()).toSorted()).toEqual(['恢复后派的', '那段时间派的', '那段时间收的'].toSorted())
})

it.each([['刚恢复过备份，重开不自动叫人核对', true], ['平时重开，照常核对', false]] as const)('他看过标准的那件事：%s', async (_, restored) => {
  const at = await setup(), before = at.open(), check = vi.spyOn(TaskCheck.prototype, 'run').mockResolvedValue(undefined as never)
  await before.say(key, events('【标准】\n- 显示金额', edit('改'), '【总结】好了。', end))
  await settled(before, '好了。')
  await until(() => expect(check).toHaveBeenCalled())
  const book = await before.stage.book(key), last = (await said(before)).at(-1)!.id, task = [...book.tasks.values()][0]!
  task.round = last
  task.seen[task.items[0]!.id] = '看过'
  await book.save()
  await before.shutdown()
  check.mockClear()
  const groups = at.open(), asked = vi.fn(async (_key: string) => restored ? { to: 1, gone: [], extra: [] } : undefined)
  options(groups).restored = asked
  await groups.resume()
  Reflect.set(groups, 'swept', 0)
  await Reflect.get(groups, 'sweep').call(groups)
  expect(asked.mock.calls).toEqual([[key]])
  if (!restored) return until(() => expect(check).toHaveBeenCalledOnce())
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(check).not.toHaveBeenCalled()
})

const calm: ProjectSnapshot = { limits: { used: 0 }, broken: [], letters: [] }
const reviewing: ProjectSnapshot = { ...calm, stage: { state: 'review', step: 0, passed: [] } }

it('项目状态等他的进总看板和菜单栏，说的是同一份；取不到的当没有，群里那盏「等你」的灯只算拍板', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, events('【总结】好了。', end))
  await settled(groups, '好了。')
  await groups.stage.decided(key, '第 1 阶段', '开始')
  const last = (await said(groups)).at(-1)!, row = { id: 'head:cg-1:review:0', project: key, projectName: '网店', kind: 'ask', text: '这一阶段做完了，等你看结果', from: 'claude', at: last.at, source: { type: 'message', id: last.id } }
  let now: ProjectSnapshot | undefined = reviewing, broken = false
  options(groups).snapshot = async one => { expect(one).toBe(key); if (broken) throw Error('读不出来'); return now }
  const asks = async () => (await groups.board())!.items.filter(item => item.kind === 'ask')
  expect(await asks()).toEqual([row])
  await groups.publishAsks()
  await until(() => expect(at.onAsks.mock.lastCall![0]).toEqual([row]))
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
  expect(at.onAsks.mock.lastCall![0]).toEqual([row])
  now = { ...reviewing, patrol: { on: true, site: 'https://example.com', gaps: [], outage: { since: 1, why: '没有回应' } } }
  expect((await asks()).map(item => item.id).toSorted()).toEqual(['head:cg-1:down:now', 'head:cg-1:review:0'])
  broken = true
  expect(await asks()).toEqual([])
  broken = false; now = undefined
  await groups.publishAsks()
  await until(() => expect(at.onAsks.mock.lastCall![0]).toEqual([]))
})

it('菜单栏正在算件数时页面也来算一遍：先算完的照样写上菜单栏，旧的不盖掉新的', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, events('【总结】好了。', end))
  await settled(groups, '好了。')
  await groups.stage.decided(key, '第 1 阶段', '开始')
  const both: ProjectSnapshot = { ...reviewing, patrol: { on: true, site: 'https://example.com', gaps: [], outage: { since: 1, why: '没有回应' } } }
  const gates: ((value: ProjectSnapshot) => void)[] = [], asked = (count: number) => until(() => expect(gates).toHaveLength(count))
  options(groups).snapshot = () => new Promise<ProjectSnapshot>(resolve => { gates.push(resolve) })
  await groups.publishAsks()
  await asked(1)
  const page = groups.board()
  await asked(2)
  gates[0]!(reviewing)
  await until(() => expect(at.onAsks.mock.lastCall![0]).toHaveLength(1))
  gates[1]!(both)
  await page
  await groups.publishAsks()
  await asked(3)
  const later = groups.board()
  await asked(4)
  gates[3]!(both)
  await later
  const told = at.onAsks.mock.calls.length
  gates[2]!(reviewing)
  await until(() => expect(at.onAsks.mock.calls.length).toBeGreaterThan(told))
  expect(at.onAsks.mock.lastCall![0]).toHaveLength(2)
})

it('各群的项目状态同时取，慢的不排队；记一句话不等它', async () => {
  const at = await setup(), dir = join(at.home, 'other'), other = 'dir:' + dir
  await mkdir(dir)
  at.source.push({ key: other, name: 'other', chats: [{ dir, hidden: false }] })
  const groups = at.open()
  for (const one of [key, other]) { await groups.say(one, events('【总结】好了。', end)); await settled(groups, '好了。', one) }
  const gate = Promise.withResolvers<void>(), asked: string[] = []
  options(groups).snapshot = async one => { asked.push(one); await gate.promise; return reviewing }
  const board = groups.board()
  await until(() => expect(asked.toSorted()).toEqual([key, other].toSorted()))
  // 派活检查里也会记话，记话要是等项目状态，两边就互相等死。
  await Reflect.get(groups, 'post').call(groups, key, { from: 'claude', kind: 'ask', text: '用哪个？' })
  gate.resolve()
  expect((await board)!.items.filter(item => item.id.startsWith('head:'))).toHaveLength(2)
})

it('提醒名单：拍板、项目状态、自动开工改好了、副本改完等合回；网站打不开由巡检自己提醒，编号处理前后不变', async () => {
  const at = await setup(), groups = at.open()
  vi.spyOn(TaskCheck.prototype, 'run').mockResolvedValue(undefined as never)
  await repo(at)
  await groups.say(key, events('【等你拍板】用红色还是蓝色？\n背景\n- 红色\n- 蓝色', end))
  await until(async () => expect((await said(groups)).at(-1)!.kind).toBe('ask'))
  const ask = (await said(groups)).at(-1)!
  let now: ProjectSnapshot = { ...reviewing, patrol: { on: true, site: 'https://example.com', gaps: [], outage: { since: 1, why: '没有回应' } } }
  options(groups).snapshot = async () => now
  const open = async (text: string, look = false) => {
    const { key: id } = await groups.openThing(key, text, [], look) as { key: string }
    await until(async () => { expect((await said(groups, id)).length).toBeGreaterThan(1); expect((await groups.chat(id))!.claude).toBeUndefined() })
    return id
  }
  const red = await open(events('【标准】\n- 颜色变了', send('改'), '【总结】改成红色了。还顺手对齐了。', end))
  await open(events('【汇报】没问题', end), true)
  await open(events('【总结】没动手。', end))
  const auto = await open(events('【标准】\n- 查过', send('改二'), '【总结】查完了。', end))
  ;((await Reflect.get(groups, 'index').call(groups)) as Record<string, { thing: { auto?: string } }>)[auto]!.thing.auto = '规则'
  await Reflect.get(groups, 'autoNotice').call(groups, auto, { at: 7, state: 'review', thing: auto })
  const ready = (await said(groups, auto)).at(-1)!.id
  const summary = (await said(groups, red)).findLast(m => m.kind === 'summary')!.id
  const title = async (id: string) => (await Reflect.get(groups, 'displayName').call(groups, id)) + '：等你拍板', merge = `merge:${red}:${summary}`
  const expected = [
    { id: 'ask:' + ask.id, key, title: await title(key), body: '用红色还是蓝色？' },
    { id: 'head:cg-1:review:0', key, title: await title(key), body: '这一阶段做完了，等你看结果' },
    { id: `auto:${auto}:${ready}`, key: auto, title: await title(auto), body: '自动开工改好了，等你看', once: true },
    { id: merge, key: red, title: await title(red), body: '改完了，等你合回：改成红色了。', once: true },
  ]
  const list = async (whole = true) => {
    const found = (await groups.waiting())!
    expect(found.whole).toBe(whole)
    return found.rows.toSorted((a, b) => a.id.localeCompare(b.id))
  }
  expect(await list()).toEqual(expected.toSorted((a, b) => a.id.localeCompare(b.id)))
  // 哪一样读不出来就只少那一样，别的照样提醒；项目自己说没读全的也算。
  const { snapshot } = options(groups), log = logFile(at.store, red), kept = await readFile(log)
  options(groups).snapshot = async one => ({ ...await snapshot!(one)!, missed: true } as ProjectSnapshot)
  expect(await list(false)).toHaveLength(4)
  options(groups).snapshot = async () => { throw Error('读不出来') }
  expect((await list(false)).map(item => item.id)).not.toContain('head:cg-1:review:0')
  options(groups).snapshot = snapshot
  const forget = () => (Reflect.get(groups, 'messages') as Map<string, unknown>).delete(red)
  await rm(log); await mkdir(log); forget()
  expect((await list(false)).map(item => item.id)).not.toContain(merge)
  // 又读得出来了，不用重开。
  await rm(log, { recursive: true }); await writeFile(log, kept)
  expect(await list()).toEqual(expected.toSorted((a, b) => a.id.localeCompare(b.id)))
  // 过一会儿再问，只看不改地问一句，编号都不变，不会从头再提醒一遍。
  await groups.say(red, events('【汇报】在右边。', end), undefined, [], true)
  await settled(groups, '在右边。', red)
  expect(await list()).toEqual(expected.toSorted((a, b) => a.id.localeCompare(b.id)))
  await Reflect.get(groups, 'post').call(groups, key, { from: 'claude', kind: 'ask', text: '长'.repeat(300) })
  expect((await list()).find(item => item.body.startsWith('长'))!.body).toHaveLength(160)
  await groups.say(key, '好', (await said(groups)).at(-1)!.id)
  // 处理了就不在里面；又改了一轮，是新的一件。
  await groups.say(key, '红色', ask.id)
  now = calm
  await groups.say(red, events(send('改三'), '【总结】改成深红了。', end), undefined, [], false)
  await settled(groups, '改成深红了。', red)
  // 假的 Claude 在副本里留了一份回话，照他看过、再点一次「不要了」来收。
  expect(await groups.dropThing(auto, (await groups.dropThing(auto) as { mark: string }).mark)).toBe(true)
  const again = (await said(groups, red)).findLast(m => m.kind === 'summary')!.id
  expect(again).not.toBe(summary)
  expect((await list()).map(item => item.id)).toEqual([`merge:${red}:${again}`])
})

it('提醒从头走一遍：拍板、允许这一次、自动开工改好、副本等合回、项目状态各弹一次，旧的「做完了」不再另弹一条', async () => {
  const at = await setup(), groups = at.open(), noon = new Date(2026, 11, 18, 12).getTime()
  vi.spyOn(TaskCheck.prototype, 'run').mockResolvedValue(undefined as never)
  await repo(at)
  const shown: string[] = [], reminders = new Reminders({ store: at.projectStore, now: () => noon, on: () => true, front: () => false, show: ({ body }) => { shown.push(body) } })
  // 和主程序一样：拍板、标了归名单的只由名单弹，别的照旧马上弹。
  at.notify.mockImplementation((_key, _name, message, listed) => { if (message.kind !== 'ask' && !listed) shown.push('旧：' + message.text) })
  /** 每分钟看一遍，多看几遍也不多弹。 */
  const fresh = async () => {
    for (let i = 0; i < 3; i++) { const { rows, whole, unsure } = (await groups.waiting())!; await reminders.tick(rows, whole, unsure) }
    return shown.splice(0)
  }
  const open = async (text: string, look = false) => {
    const { key: id } = await groups.openThing(key, text, [], look) as { key: string }
    await until(async () => { expect((await said(groups, id)).length).toBeGreaterThan(1); expect((await groups.chat(id))!.claude).toBeUndefined() })
    return id
  }
  await groups.say(key, events('【等你拍板】用红色还是蓝色？\n- 红色\n- 蓝色', end))
  await until(async () => expect((await said(groups)).at(-1)!.kind).toBe('ask'))
  expect(await fresh()).toEqual(['用红色还是蓝色？'])
  const asking = await groups.openThing(key, events({ type: 'control_request', request_id: '要允许', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: '检查项目' } } })) as { key: string }
  await until(async () => expect((await said(groups, asking.key)).at(-1)!.permit).toBeDefined())
  const permit = await fresh()
  expect(permit).toHaveLength(1)
  expect(permit[0]).not.toContain('旧：')
  await open(events('【标准】\n- 颜色变了', send('改'), '【总结】改成红色了。', end))
  expect(await fresh()).toEqual(['改完了，等你合回：改成红色了。'])
  // 分过工，总结以后又跟了汇报和闲话，照样是做完了；后面又出错的不算。
  const planned = ['【分工】目标：换颜色\n- Claude：改', '【标准】\n- 颜色变了', send('改')], report = '【汇报】后台检查也跑完了。'
  for (const rest of [[report], ['顺便说一句，深色也看过。'], [report, '就这些。']]) {
    await open(events(...planned, '【总结】改成蓝色了。', ...rest, end))
    expect(await fresh(), rest.join()).toEqual(['改完了，等你合回：改成蓝色了。'])
  }
  await open(events(...planned, '【总结】改成绿色了。', '【分工】目标：换颜色\n- Codex：再改一处', end))
  expect((await fresh()).filter(text => text.startsWith('改完了'))).toEqual([])
  // 只看的、没动过手的没有东西要合回，名单里没有，照旧弹「做完了」。
  await open(events('【总结】看过了，没问题。', end), true)
  expect(await fresh()).toEqual(['旧：看过了，没问题。'])
  await open(events('【总结】不用改。', end))
  expect(await fresh()).toEqual(['旧：不用改。'])
  const auto = await open('一直不说')
  shown.length = 0
  ;((await Reflect.get(groups, 'index').call(groups)) as Record<string, { thing: { auto?: string } }>)[auto]!.thing.auto = '规则'
  const last = { at: 7, state: 'review' as const, thing: auto }, notice = (result: { thing?: string }) => Reflect.get(groups, 'autoNotice').call(groups, result.thing ?? key, result) as Promise<void>
  // 这里一条规则都没有，和途中把规则删了一样：照样提醒，只提醒一次。
  await notice(last)
  expect(await fresh()).toEqual(['自动开工改好了，等你看'])
  // 没开工、没过的照旧马上弹。
  await notice({ at: 8, state: 'skipped', why: 'full' })
  await notice({ at: 9, state: 'failed', text: '没连上' })
  expect(await fresh()).toEqual(['旧：自动开工：群里已经有三件事在干。', '旧：自动开工：\n没连上'])
  options(groups).snapshot = async () => reviewing
  expect(await fresh()).toEqual(['这一阶段做完了，等你看结果'])
})

it.each(['项目状态', '群里的记录'])('一个项目的%s没读成：别的项目处理过又冒出来的马上再弹，它自己读回来不多弹', async what => {
  const at = await setup(), noon = new Date(2026, 11, 18, 12).getTime(), dir = join(at.home, 'other'), other = 'dir:' + dir
  await mkdir(dir)
  at.source.push({ key: other, name: 'other', chats: [{ dir, hidden: false }] })
  const groups = at.open()
  await groups.say(key, events('【等你拍板】用红色还是蓝色？\n- 红色\n- 蓝色', end))
  await until(async () => expect((await said(groups)).at(-1)!.kind).toBe('ask'))
  const log = logFile(at.store), kept = await readFile(log), forget = () => (Reflect.get(groups, 'messages') as Map<string, unknown>).delete(key)
  let away = false, now = calm
  options(groups).snapshot = async id => { if (id === other) return now; if (away && what === '项目状态') throw Error('读不出来'); return what === '项目状态' ? reviewing : calm }
  const shown: string[] = [], reminders = new Reminders({ store: at.projectStore, now: () => noon, on: () => true, front: () => false, show: ({ key }) => { shown.push(key) } })
  const fresh = async () => { const { rows, whole, unsure } = (await groups.waiting())!; await reminders.tick(rows, whole, unsure); return shown.splice(0) }
  expect(await fresh()).toEqual([key])
  away = true
  if (what === '群里的记录') { await rm(log); await mkdir(log); forget() }
  for (const [state, says] of [[reviewing, [other]], [calm, []], [reviewing, [other]]] as const) { now = state; expect(await fresh()).toEqual(says) }
  away = false
  if (what === '群里的记录') { await rm(log, { recursive: true }); await writeFile(log, kept); forget() }
  expect(await fresh()).toEqual([])
})

it.each(['项目状态', '自动开工的记录', '群里的记录', '群的登记', '派活记录', '关掉了 Claude Code'])('提醒名单读不全时说没读全，整个读不了才是空的：%s', async what => {
  const at = await setup(), groups = at.open()
  await groups.say(key, events('【总结】好了。', end))
  await settled(groups, '好了。')
  expect(await groups.waiting()).toEqual({ rows: [], whole: true })
  if (what === '项目状态') options(groups).snapshot = async () => { throw Error('读不出来') }
  if (what === '自动开工的记录') await writeFile(join(at.store, 'automations.json'), '坏了')
  if (what === '群里的记录') { await rm(logFile(at.store)); await mkdir(logFile(at.store)); (Reflect.get(groups, 'messages') as Map<string, unknown>).clear() }
  if (what === '群的登记') vi.spyOn(groups as unknown as { index(): Promise<never> }, 'index').mockRejectedValue(Error('坏了'))
  if (what === '派活记录') options(groups).dispatch.available = async () => false
  if (what === '关掉了 Claude Code') at.disabled.push('claude')
  expect(await groups.waiting()).toEqual(what === '自动开工的记录' ? { rows: [], whole: true } : what === '项目状态' ? { rows: [], whole: false, unsure: ['head:cg-1:'] } : what === '群里的记录' ? { rows: [], whole: false, unsure: ['ask:'] } : null)
})
