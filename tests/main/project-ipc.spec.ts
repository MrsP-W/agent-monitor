import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { draftId } from '../../src/main/draft-store.ts'
import { Limits } from '../../src/main/limits.ts'
import { commandsView, type ProjectCommands } from '../../src/main/project-commands.ts'
import { ProjectCalls, type ProjectHost } from '../../src/main/project-ipc.ts'
import { groupId, ProjectStore } from '../../src/main/project-store.ts'
import { projectActions, type ProjectAnswer, type ProjectSnapshot } from '../../src/shared/project.ts'
import { goodArgs } from './project-args.ts'

const key = 'dir:/项目/甲', other = 'dir:/项目/普通群', digest = 'a'.repeat(64), ok = { state: 'ok' }, again = { state: 'failed', why: '没做成，再点一次试试。' }
const step = (run: string) => ({ run, say: '说明：' + run })
const commands: ProjectCommands = { version: 1, check: step('pnpm test'), release: step('./up.sh'), verify: step('./see.sh') }
let root: string, store: ProjectStore, host: ReturnType<typeof fake>, calls: ProjectCalls

/** 每个模块都用只记下被叫过的假的；项目设置用真的存取。 */
function fake() {
  const answer = async (): Promise<ProjectAnswer> => ({ state: 'ok' })
  return {
    store,
    stages: { read: vi.fn(async () => ({ state: 'doing' as const, step: 0, passed: [] })), review: vi.fn(async () => null), recheck: vi.fn(answer), reviewLine: vi.fn(answer), pass: vi.fn(answer), close: vi.fn(answer),
      start: vi.fn(answer), setStep: vi.fn(answer), repick: vi.fn(answer), lookFile: vi.fn(async (): Promise<string | null> => '/项目/甲/结果.md'), tick: vi.fn(async () => {}) },
    releases: { commands: vi.fn<ProjectHost['releases']['commands']>(async () => ({ state: 'ok', commands })), read: vi.fn<ProjectHost['releases']['read']>(async () => ({ pending: 1, history: [] })), plan: vi.fn<ProjectHost['releases']['plan']>(async () => null),
      run: vi.fn(answer), stop: vi.fn(async () => true), look: vi.fn(answer), mark: vi.fn(answer) },
    watch: { view: vi.fn(async () => ({ on: false, gaps: [] })), set: vi.fn(async () => ({ state: 'ok' as const })), now: vi.fn(async () => true),
      question: vi.fn<ProjectHost['watch']['question']>(async () => ({ id: '0'.repeat(8), text: '网站打不开，查一下原因。' })), opened: vi.fn(async () => true) },
    limits: { view: vi.fn(async () => ({ used: 5 })), set: vi.fn(answer), more: vi.fn(answer) },
    drafts: { read: vi.fn<ProjectHost['drafts']['read']>(async () => ({ drafts: [], letters: [], broken: [] })), save: vi.fn(async () => true), clear: vi.fn(async () => {}) },
    backup: { list: vi.fn(async () => ({ items: [] })), newest: vi.fn<ProjectHost['backup']['newest']>(async () => ({ id: '那一份', at: 9 })), request: vi.fn<ProjectHost['backup']['request']>(async () => ({ state: 'ok' })),
      byHand: vi.fn<ProjectHost['backup']['byHand']>(async () => ({ state: 'ok' })), restored: vi.fn(async () => undefined), seenRestored: vi.fn(async () => true), elsewhere: vi.fn(async (): Promise<string[]> => []), upgradeSaved: true },
    project: vi.fn(async (which: string): Promise<{ dir: string } | undefined> => [key, other].includes(which) ? { dir: root } : undefined),
    founded: vi.fn((which: string) => which === key),
    acceptanceBroken: vi.fn(async () => false), rulesBroken: vi.fn(async () => false), councilBroken: vi.fn<ProjectHost['councilBroken']>(async () => []), mergeCheck: vi.fn<ProjectHost['mergeCheck']>(() => undefined), stopMergeCheck: vi.fn(() => true),
    mergeCommands: vi.fn((): ProjectCommands | undefined => undefined), raised: vi.fn(), investigate: vi.fn<ProjectHost['investigate']>(async () => ({ state: 'ok', key: 'thing:查' })), arrived: vi.fn(async (_id: string) => true), going: vi.fn(async (_thing: string) => true),
    decided: vi.fn(async (_key: string, _question: string, _choice: string) => {}), busy: vi.fn(async (): Promise<string[]> => []), openFile: vi.fn(async () => true), openSite: vi.fn(async () => true),
    restart: vi.fn(), changed: vi.fn(), now: () => 100,
  } satisfies ProjectHost
}
const project = (action: keyof typeof projectActions, ...args: unknown[]) => calls.call(projectActions[action], args)
/** 除了存取和查群，还有没有别的模块被叫过。 */
const touched = () => [host.stages, host.releases, host.watch, host.limits, host.drafts, host.backup].flatMap(part => Object.entries(part).filter(([, call]) => typeof call === 'function' && vi.mocked(call).mock.calls.length).map(([name]) => name))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'project-ipc-'))
  store = new ProjectStore(root)
  host = fake()
  calls = new ProjectCalls(host)
})
afterEach(() => rm(root, { recursive: true, force: true }))

/** 每个动作一组能过的参数。少写一个动作，第一条测试就过不了。 */
const good = goodArgs(key)
const perGroup = (Object.keys(good) as (keyof typeof good)[]).filter(action => good[action][0] === key && !['saveDraft', 'clearLetter', 'stopCheck'].includes(action))
const foundedOnly = ['review', 'recheck', 'reviewLine', 'pass', 'close', 'start', 'setStep', 'repick', 'openLook', 'plan', 'release', 'stopRelease', 'lookRelease', 'markRelease', 'openSite', 'setSite', 'watchNow', 'investigate']

it('不认识的动作、不是项目群的、参数不对的，都不往下做，交回没做成的样子', async () => {
  expect(Object.keys(good).toSorted()).toEqual(Object.keys(projectActions).toSorted())
  expect(await calls.call('project-', [key])).toBeNull()
  expect(await calls.call('toString', [])).toBeNull()
  for (const action of Object.keys(good) as (keyof typeof good)[]) {
    const fail = calls.refused(projectActions[action])
    // 界面靠这几种样子显示结果，没有一种是空着的。
    expect(fail === null || fail === false || typeof fail === 'object', action).toBe(true)
    const wrong = [[...good[action], '多一个'], [...good[action], undefined, undefined, undefined, undefined], ...good[action].map((_, i) => good[action].with(i, i === 0 ? 7 : action === 'saveDraft' || action === 'saveNote' ? '字' : { 不: '认识' })), ...(good[action].length ? [[]] : [])]
    for (const args of wrong) expect(await project(action, ...args), `${action} ${JSON.stringify(args)}`).toEqual(fail)
  }
  for (const action of perGroup) expect(await project(action, 'thing:另开的事', ...good[action].slice(1)), action).toEqual(calls.refused(projectActions[action]))
  expect(await project('release', key, digest, ['money', 'money'])).toEqual(again)
  expect(await project('agreeCommands', key, digest, [])).toEqual(again)
  expect(await project('setLimits', key, { day: 1, week: 2 })).toEqual(again)
  for (const place of ['', 'say:' + key, 'changes:', '别处:1', '../idea']) expect(await project('saveNote', place, {}), place).toBe(false)
  expect(touched()).toEqual([])
  expect([host.investigate, host.decided, host.busy, host.openFile, host.openSite, host.restart, host.stopMergeCheck].flatMap(call => call.mock.calls)).toEqual([])
})

it('阶段、上线、巡检只给委员会立的项目，别的群照样能用检查、上限和备份', async () => {
  for (const action of perGroup) {
    const args = [other, ...good[action].slice(1)], got = await project(action, ...args)
    if (foundedOnly.includes(action)) expect(got, action).toEqual(calls.refused(projectActions[action]))
  }
  expect(touched().toSorted()).toEqual(['more', 'read', 'restored', 'seenRestored', 'set', 'view'])
  expect(host.stages.read).not.toHaveBeenCalled()
  expect(await project('read', other)).toEqual({ limits: { used: 5 }, broken: [], letters: [] })
})

it('哪一步出了错都有回话', async () => {
  const boom = () => { throw new Error('坏了') }
  for (const part of [host.stages, host.releases, host.watch, host.limits, host.backup, host.drafts]) for (const call of Object.values(part)) if (typeof call === 'function') vi.mocked(call as () => unknown).mockImplementation(boom)
  for (const action of Object.keys(good) as (keyof typeof good)[]) await expect(project(action, ...good[action]), action).resolves.toBeDefined()
  host.project.mockRejectedValue(new Error('群的登记读不出来'))
  expect(await project('pass', key, digest)).toEqual(again)
  expect(await project('read', key)).toBeNull()
})

it('读一个项目：各样拼到一起，少一样不影响别的', async () => {
  await store.update(key, 'settings', settings => { settings.site = { url: 'https://example.com', on: true, at: 1 } })
  host.mergeCheck.mockReturnValue({ key: 'thing:1', startedAt: 3 })
  host.drafts.read.mockResolvedValue({ drafts: [], broken: [], letters: [
    { id: '1', root: key, key: 'thing:1', at: 1, text: '没送到的', task: '事', look: true, files: [{ id: 'f', name: '图.png' }], named: '没送到' }, { id: '2', root: key, key, at: 2, text: '说不准的', apart: true, unsure: true }, { id: '3', root: other, key: other, at: 3, text: '别的群的' }] })
  expect(await project('read', key)).toEqual({
    stage: { state: 'doing', step: 0, passed: [] }, commands: commandsView(commands), release: { pending: 1, history: [] }, patrol: { on: false, gaps: [] }, limits: { used: 5 },
    checking: { key: 'thing:1', startedAt: 3 }, broken: [], letters: [{ id: '1', key: 'thing:1', text: '没送到的', files: ['图.png'], task: '事', look: true, named: '没送到' }, { id: '2', key, text: '说不准的', apart: true, unsure: true }] })
  host.stages.read.mockRejectedValue(new Error('坏了'))
  host.limits.view.mockRejectedValue(new Error('坏了'))
  host.drafts.read.mockRejectedValue(new Error('坏了'))
  // 用量读不到不能写成 0。
  expect(await project('read', key)).toMatchObject({ release: { pending: 1 }, limits: { used: null }, letters: [], missed: true })
})

it('打开清单时说明是重新打开的，页面自己刷新的不算，原样交给上线那边', async () => {
  for (const again of [[true], [false], []]) await project('plan', key, 'release', ...again)
  expect(host.releases.plan.mock.calls).toEqual([[key, 'release', true], [key, 'release', false], [key, 'release', undefined]])
})

it('项目文件夹不在、这次没读成的：快照和看结果都写明是文件夹的事，过几秒请界面自己再读；接上就好；别的原因照旧', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const dir = join(root, '外接硬盘')
    host.project.mockResolvedValue({ dir })
    host.stages.read.mockRejectedValue(new Error('没读成'))
    host.stages.review.mockRejectedValue(new Error('没读成'))
    expect(await project('review', key)).toBe('away')
    expect(host.changed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(5_000)
    expect(host.changed.mock.calls).toEqual([[key]])
    expect(await project('read', key)).toMatchObject({ missed: true, away: true })
    await mkdir(dir)
    expect(await project('review', key)).toBeNull()
    const got = await project('read', key)
    expect(got).toMatchObject({ missed: true })
    expect(got).not.toHaveProperty('away')
  } finally { vi.useRealTimers() }
})

it('没读全的，过几秒请界面重新取，越等越久，最长一分钟；等着时别处读全了也照样请一次，都读全了不再请', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    /** 界面和总看板各读一次，再等这么久，看请界面取了几次。 */
    const after = async (ms: number) => {
      host.changed.mockClear()
      await project('read', key); await project('read', key)
      vi.advanceTimersByTime(ms - 1)
      expect(host.changed).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(host.changed.mock.calls).toEqual([[key]])
    }
    host.limits.view.mockRejectedValue(new Error('坏了'))
    for (const seconds of [5, 10, 20, 40, 60, 60]) await after(seconds * 1000)
    host.changed.mockClear()
    await project('read', key)
    host.limits.view.mockResolvedValue({ used: 5 })
    expect(await project('read', key)).not.toHaveProperty('missed')
    vi.advanceTimersByTime(60_000)
    expect(host.changed.mock.calls).toEqual([[key]])
    await project('read', key)
    vi.advanceTimersByTime(600_000)
    expect(host.changed).toHaveBeenCalledOnce()
    // 又读不全，从头算起。
    host.limits.view.mockRejectedValue(new Error('坏了'))
    await after(5000)
  } finally { vi.useRealTimers() }
})

it('停下检查：排着队的那件事也能停，不认得的什么都不做', async () => {
  host.stopMergeCheck.mockImplementation(((which: string) => which === 'thing:排着队') as never)
  expect(await project('stopCheck', 'thing:排着队')).toBe(true)
  expect(await project('stopCheck', 'thing:没有')).toBe(false)
})

it('用量一直读不出来，别的几样照样马上给', async () => {
  const slow = new Limits({ store, now: () => 1, usage: () => new Promise(() => {}), changed() {} })
  host.limits.view.mockImplementation(key => slow.view(key))
  expect(await project('read', key)).toMatchObject({ stage: { state: 'doing' }, release: { pending: 1 }, limits: { used: null } })
})

it('改了用量上限，到线时没开始的核对马上接着做；没改成的不动', async () => {
  for (const [action, call, ...args] of [['setLimits', host.limits.set, { day: 5 }], ['limitMore', host.limits.more, { digest }, 50]] as const) {
    host.stages.tick.mockClear()
    call.mockResolvedValueOnce({ state: 'changed' })
    expect(await project(action, key, ...args)).toEqual({ state: 'changed' })
    expect(host.stages.tick).not.toHaveBeenCalled()
    expect(await project(action, key, ...args)).toEqual(ok)
    expect(host.stages.tick.mock.calls).toEqual([[key]])
  }
})

it('坏了的记录说清是哪份，写上能从哪份备份取回；别的群的草稿不在这里说', async () => {
  const dir = join(root, 'projects', groupId(key))
  await mkdir(dir, { recursive: true })
  for (const name of ['settings', 'checks', 'patrol']) await writeFile(join(dir, name + '.json'), '{')
  await writeFile(join(root, 'reminders.json'), '{')
  host.releases.read.mockResolvedValue({ state: 'broken', id: 'releases', what: '上线记录', effect: '现在不能上线。' })
  host.acceptanceBroken.mockResolvedValue(true)
  host.rulesBroken.mockResolvedValue(true)
  host.councilBroken.mockResolvedValue([{ state: 'broken', id: 'committee/一/case.json', what: '立项书', effect: '看不到它。' }])
  const lost = (id: string) => ({ state: 'broken' as const, id, what: '没发的草稿', effect: '先不存。' })
  host.drafts.read.mockResolvedValue({ drafts: [], letters: [], broken: [lost(draftId(`say:${key}`)), lost(draftId(`say:${other}`)), lost('drafts/sending/1.json')] })
  host.backup.newest.mockImplementation(async id => id === 'releases' ? undefined : { id: '那一份', at: 9 })
  const got = await project('read', key) as { broken: { id: string; what: string; back?: object }[]; commands?: object; release?: object }
  expect(got.broken.map(item => item.id)).toEqual([`projects/${groupId(key)}/settings.json`, 'releases', `projects/${groupId(key)}/checks.json`, `projects/${groupId(key)}/patrol.json`, 'reminders.json',
    `groups/${groupId(key)}.acceptance.json`, 'groups/automations.json', 'committee/一/case.json', draftId(`say:${key}`), 'drafts/sending/1.json'])
  expect(got.broken.map(item => !!item.back)).toEqual([true, false, true, true, true, true, true, true, true, true])
  // 设置读不出来时不知道他点过头没有，不拿出来请他再点；上线记录坏了也不能当成没上线过。
  expect(got).not.toHaveProperty('commands')
  expect(got).not.toHaveProperty('release')
  await project('read', key)
  // 找一次要把备份读一遍，同一份只找一次。
  expect(host.backup.newest).toHaveBeenCalledTimes(10)
  // 整份坏了的认不出是立项来的群，也要说。
  host.founded.mockReturnValue(false)
  expect((await project('read', key) as typeof got).broken.map(item => item.id)).toContain('committee/一/case.json')
})

it('同意步骤：只存他看到的那一份里选的几段，别的段不动；内容变了就不算', async () => {
  const seen = commandsView(commands).digest
  expect(await project('agreeCommands', key, digest, ['check'])).toEqual({ state: 'changed' })
  // 那一份里没有退回，不能记成同意了。
  expect(await project('agreeCommands', key, seen, ['check', 'rollback'])).toEqual({ state: 'changed' })
  expect(await store.read(key, 'settings')).toEqual({ state: 'missing' })
  expect(host.decided).not.toHaveBeenCalled()

  expect(await project('agreeCommands', key, seen, ['check'])).toEqual(ok)
  expect(await store.read(key, 'settings')).toMatchObject({ value: { commands: { check: { run: 'pnpm test', at: 100 } } } })
  expect(host.decided.mock.calls).toEqual([[key, '项目写的步骤：检查', '可以，用这一份']])
  // 存进去以后摘要跟着变，拿旧的那份再点一次不算。
  expect(await project('agreeCommands', key, seen, ['release'])).toEqual({ state: 'changed' })
  const agreed = await store.read(key, 'settings')
  expect(await project('agreeCommands', key, commandsView(commands, agreed.state === 'ok' ? agreed.value.commands : undefined).digest, ['release', 'verify'])).toEqual(ok)
  expect(await store.read(key, 'settings')).toMatchObject({ value: { commands: { check: { run: 'pnpm test' }, release: { run: './up.sh' }, verify: { run: './see.sh' } } } })
})

it.each([[undefined, '交付'], ['https://example.com', '上线']] as const)('同意步骤的那条决定，网址是 %s 时写「%s」', async (url, go) => {
  if (url) await store.update(key, 'settings', settings => { settings.site = { url, on: false, at: 1 } })
  expect(await project('agreeCommands', key, commandsView(commands).digest, ['release', 'verify'])).toEqual(ok)
  expect(host.decided.mock.calls).toEqual([[key, `项目写的步骤：${go}、核实`, '可以，用这一份']])
})

it('合回时请他看的步骤还不在项目里，照样能同意；没立项的群只有这一种', async () => {
  const merged: ProjectCommands = { version: 1, check: step('pnpm check') }
  host.mergeCommands.mockReturnValue(merged)
  for (const group of [key, other]) {
    expect(await project('agreeCommands', group, commandsView(merged).digest, ['check'])).toEqual(ok)
    expect(await store.read(group, 'settings')).toMatchObject({ value: { commands: { check: { run: 'pnpm check' } } } })
  }
  expect(host.releases.commands).toHaveBeenCalledTimes(1)
  host.mergeCommands.mockReturnValue(undefined)
  expect(await project('agreeCommands', other, commandsView(merged).digest, ['check'])).toEqual({ state: 'changed' })
})

it('设置读不出来时，同意步骤要说没存上，坏了的那份不动', async () => {
  await mkdir(join(root, 'projects', groupId(key)), { recursive: true })
  await writeFile(join(root, 'projects', groupId(key), 'settings.json'), '{')
  expect(await project('agreeCommands', key, commandsView(commands).digest, ['check'])).toEqual({ state: 'failed', why: '同意过的步骤、网址和用量上限读不出来，没有存上。' })
  expect(host.decided).not.toHaveBeenCalled()
})

it('同意上线、退回：真的开始了才记一条决定，没记上也不说成没开始', async () => {
  host.releases.run.mockResolvedValueOnce({ state: 'changed' })
  expect(await project('release', key, digest, [])).toEqual({ state: 'changed' })
  expect(host.decided).not.toHaveBeenCalled()

  expect(await project('release', key, digest, ['money', 'message'])).toEqual(ok)
  expect(host.releases.run).toHaveBeenLastCalledWith(key, digest, ['money', 'message'])
  await store.update(key, 'settings', settings => { settings.site = { url: 'https://example.com', on: false, at: 1 } })
  await project('release', key, digest, [])
  host.releases.read.mockResolvedValue({ pending: 0, history: [], now: { id: '1', kind: 'rollback', version: 1, state: 'running', startedAt: 1 } })
  await project('release', key, digest, [])
  expect(host.decided.mock.calls.map(call => call.slice(1))).toEqual([['交付前看一眼', '同意，交付'], ['上线前看一眼', '同意，上线'], ['退回前看一眼', '同意，退回']])
  host.decided.mockRejectedValue(new Error('群记录写不进'))
  expect(await project('release', key, digest, [])).toEqual(ok)
})

it('网址：先查写得对不对，清掉就是空的；打开的只能是他填过的那个', async () => {
  for (const [typed, why] of [['example.com', '这不像一个网址。要以 https:// 或 http:// 开头。'], ['file:///etc/hosts', '这不像一个网址。要以 https:// 或 http:// 开头。'], ['https://a:b@example.com', '网址里不能带账号和密码。']]) {
    expect(await project('setSite', key, typed, false)).toEqual({ state: 'failed', why })
  }
  expect(host.watch.set).not.toHaveBeenCalled()
  expect(await project('setSite', key, ' https://example.com ', true)).toEqual(ok)
  expect(await project('setSite', key, '  ', false)).toEqual(ok)
  expect(host.watch.set.mock.calls).toEqual([[key, 'https://example.com', true], [key, '', false]])
  expect(await project('openSite', key)).toBe(false)
  await store.update(key, 'settings', settings => { settings.site = { url: 'https://example.com', on: false, at: 1 } })
  expect(await project('openSite', key)).toBe(true)
  expect(host.openSite.mock.calls).toEqual([['https://example.com']])
})

it('去查一下：连点两下只开一件；已经开过的直接给那一件；没开成说清为什么', async () => {
  const opened = Promise.withResolvers<{ state: 'ok'; key: string }>()
  host.investigate.mockReturnValueOnce(opened.promise)
  const both = [project('investigate', key), project('investigate', key)]
  opened.resolve({ state: 'ok', key: 'thing:查' })
  expect(await Promise.all(both)).toEqual([{ state: 'ok', thing: 'thing:查' }, { state: 'ok', thing: 'thing:查' }])
  expect(host.investigate.mock.calls).toEqual([[key, '网站打不开，查一下原因。', '00000000']])
  await vi.waitFor(() => expect(host.watch.opened.mock.calls).toEqual([[key, '00000000', 'thing:查']]))

  host.watch.question.mockResolvedValueOnce({ id: '1', text: '', thing: 'thing:上一件' })
  expect(await project('investigate', key)).toEqual({ state: 'ok', thing: 'thing:上一件' })
  host.watch.question.mockResolvedValueOnce(undefined)
  expect(await project('investigate', key)).toEqual({ state: 'failed', why: '网站已经能打开了。' })
  expect(host.investigate).toHaveBeenCalledTimes(1)
  for (const state of ['full', 'no-repo', 'folder-missing', 'limit', 'failed'] as const) {
    host.investigate.mockResolvedValueOnce({ state })
    expect(await project('investigate', key)).toMatchObject({ state: 'failed', why: expect.stringMatching(/.+。$/u) })
  }
  expect(host.watch.opened).toHaveBeenCalledTimes(1)

  // 副本还在建就先答他；第一句最后没进群，不记成已经在查，他还能再点。
  const arrived = Promise.withResolvers<boolean>()
  host.arrived.mockReturnValueOnce(arrived.promise); host.changed.mockClear()
  expect(await project('investigate', key)).toEqual({ state: 'ok', thing: 'thing:查' })
  expect(host.changed).not.toHaveBeenCalled()
  arrived.resolve(false)
  await vi.waitFor(() => expect(host.changed.mock.calls).toEqual([[key]]))
  expect(host.watch.opened).toHaveBeenCalledTimes(1)
})

it('去查一下：那件已经合回、不要了，就当没在查，顶上不再指着它，再点开新的一件', async () => {
  const outage = () => ({ since: 1, why: '没有回应', thing: 'thing:上一件' })
  host.watch.view.mockImplementation(async () => ({ on: true, gaps: [], outage: outage() }))
  host.watch.question.mockResolvedValue({ id: '1', text: '查一下', thing: 'thing:上一件' })
  const shown = async () => (await project('read', key) as ProjectSnapshot).patrol!.outage
  expect(await shown()).toEqual(outage())
  // 说不准的不动它：读不出来不等于了结了。
  host.going.mockRejectedValueOnce(new Error('读不出来'))
  expect(await project('read', key)).toMatchObject({ patrol: { outage: outage() }, missed: true })
  expect(await project('investigate', key)).toEqual({ state: 'ok', thing: 'thing:上一件' })
  expect(host.investigate).not.toHaveBeenCalled()
  host.going.mockResolvedValue(false)
  expect(await shown()).toEqual({ since: 1, why: '没有回应' })
  expect(await project('investigate', key)).toEqual({ state: 'ok', thing: 'thing:查' })
  expect(host.investigate.mock.calls).toEqual([[key, '查一下', '1']])
  await vi.waitFor(() => expect(host.watch.opened.mock.calls).toEqual([[key, '1', 'thing:查']]))
  expect(host.going.mock.calls.every(([thing]) => thing === 'thing:上一件')).toBe(true)
})

it('用量到线的卡：只把哪件事和摘要往下交，改完请界面重新取', async () => {
  expect(await project('limitMore', key, { kind: 'task', used: 9, max: 5, task: '事', digest }, 0)).toEqual(ok)
  expect(host.limits.more.mock.calls).toEqual([[key, { task: '事', digest }, 0]])
  expect(await project('limitMore', key, { task: '事' }, 1)).toEqual(again)
  expect(await project('limitMore', key, { digest }, -1)).toEqual(again)
  expect(await project('setLimits', other, {})).toEqual(ok)
  expect(host.changed.mock.calls).toEqual([[key], [other]])
  // 放宽了的，各件事里被挡住没核对的重新排上；点「今天先停」的、没存上的不排。
  expect(host.raised.mock.calls).toEqual([[other]])
  expect(await project('limitMore', key, { digest }, 5)).toEqual(ok)
  host.limits.more.mockResolvedValueOnce({ state: 'changed' })
  expect(await project('limitMore', key, { digest }, 5)).toEqual({ state: 'changed' })
  expect(host.raised.mock.calls).toEqual([[other], [key]])
})

it('恢复：还有活在干就不记，免得以后自己发生；记下了才重新打开', async () => {
  vi.useFakeTimers({ toFake: ['setImmediate'] })
  try {
    host.busy.mockResolvedValueOnce(['甲', '快捷回复'])
    expect(await project('restore', '那一份')).toEqual({ state: 'blocked', why: '「甲」「快捷回复」还有活在干，先去停下再恢复。' })
    expect(host.backup.request).not.toHaveBeenCalled()
    host.backup.request.mockResolvedValueOnce({ state: 'failed', why: '这份备份不能用：里面少了文件。' })
    expect(await project('restore', '那一份')).toEqual({ state: 'failed', why: '这份备份不能用：里面少了文件。' })
    vi.runAllTimers()
    expect(host.restart).not.toHaveBeenCalled()
    expect(await project('restore', '那一份', 'groups/groups.json')).toEqual(ok)
    expect(host.backup.request).toHaveBeenLastCalledWith('那一份', 'groups/groups.json')
    // 先把结果交回界面再退出。
    expect(host.restart).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(host.restart).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it('备份：没做成写原因；恢复后哪个群都写不了的一起列出来', async () => {
  expect(await project('backupNow')).toEqual(ok)
  host.backup.byHand.mockResolvedValueOnce({ state: 'failed', why: '磁盘满了', tell: true })
  expect(await project('backupNow')).toEqual({ state: 'failed', why: '没备份成：磁盘满了。以前的都还在。' })
  host.busy.mockResolvedValue(['甲'])
  expect(await project('backups')).toEqual({ items: [], busy: ['甲'] })
  host.backup.elsewhere.mockResolvedValue(['乙：那时还没有这个项目'])
  expect(await project('backups')).toEqual({ items: [], busy: ['甲'], elsewhere: ['乙：那时还没有这个项目'] })
})

it('草稿：说话框的和别处的分开给；存和清的时候不问群在不在；没送到的话只能在自己的群里清', async () => {
  const draft = { root: key, text: '写了一半', files: [] }
  host.drafts.read.mockResolvedValue({ broken: [], letters: [{ id: '1', root: key, key, at: 1, text: '' }], drafts: [{ place: `say:${key}`, value: draft }, { place: 'idea', value: { text: '想法' } }] })
  expect(await project('drafts')).toEqual([draft])
  expect(await project('notes')).toEqual([{ place: 'idea', value: { text: '想法' } }])
  // 没读出来不能说成一句都没有，界面会当成没有草稿，把新写的盖上去。
  for (const call of [host.drafts.read, host.backup.list]) call.mockRejectedValue(new Error('坏了'))
  expect([await project('drafts'), await project('notes'), await project('backups')]).toEqual([null, null, null])
  host.drafts.read.mockResolvedValue({ broken: [], letters: [{ id: '1', root: key, key, at: 1, text: '' }], drafts: [] })
  host.project.mockRejectedValue(new Error('正在退出'))
  expect(await project('saveDraft', key, draft)).toBe(true)
  expect(await project('saveNote', 'changes:thing:1', { line: '意见' })).toBe(true)
  expect(await project('saveNote', 'idea', null)).toBe(true)
  expect(host.drafts.save.mock.calls).toEqual([[`say:${key}`, draft], ['changes:thing:1', { line: '意见' }], ['idea', null]])
  expect(await project('clearLetter', other, '1')).toBe(false)
  expect(await project('clearLetter', key, '2')).toBe(false)
  expect(host.drafts.clear).not.toHaveBeenCalled()
  expect(await project('clearLetter', key, '1')).toBe(true)
  expect(host.drafts.clear.mock.calls).toEqual([['1']])
})

it('升级前的备份没做成，不改旧的立项记录，写清怎么办；别的照常能用', async () => {
  host.backup.upgradeSaved = false
  const held = perGroup.filter(action => ['pass', 'close', 'start', 'setStep', 'repick'].includes(action))
  for (const action of held) expect(await project(action, ...good[action]), action).toEqual({ state: 'failed', why: expect.stringContaining('点一下「现在备份」') })
  expect(touched()).toEqual([])
  expect(await project('read', key)).toMatchObject({ stage: { state: 'doing' } })
  expect(await project('recheck', key)).toEqual(ok)
  host.backup.upgradeSaved = true
  for (const action of held) expect(await project(action, ...good[action]), action).toEqual(ok)
})
