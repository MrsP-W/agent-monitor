import { execFile, execFileSync, spawn } from 'node:child_process'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it as test, vi } from 'vitest'
import { leaderStamp } from '../../src/main/preview-process.ts'
import { agreeSteps, commandKinds, parseCommands } from '../../src/main/project-commands.ts'
import { doubtful, riskKinds } from '../../src/shared/project.ts'
import { groupId } from '../../src/main/project-store.ts'
import { RecordBackup } from '../../src/main/record-backup.ts'
import { Releases } from '../../src/main/release.ts'
import { command } from '../command.ts'
import { artifact, defaults, git, KEY, setup, SITE, type Site } from './release-fixture.ts'

/** 步骤用 macOS 自带的 zsh 跑，云端的 Linux 上没有。 */
const it = test.skipIf(process.platform !== 'darwin')

let at: Site
beforeEach(async () => { at = await setup() })
// 重开以后的收拾在后面慢慢做，测试结束时可能还在删。
afterEach(async () => { vi.unstubAllEnvs(); await rm(at.base, { recursive: true, force: true, maxRetries: 10 }) })
const ms = (sha: string) => Number(git(at.dir, 'show', '-s', '--format=%ct', sha)) * 1000
const folder = (...names: string[]) => join(at.root, 'projects', groupId(KEY), ...names)
/** 还没遮过的输出放在哪。 */
const raw = (...names: string[]) => join(at.root, 'release-running', groupId(KEY), ...names)
/** 副本和没遮过的输出都收掉了。 */
const swept = async () => { for (const dir of [at.releases.copies(KEY), raw()]) expect(await readdir(dir).catch(() => [])).toEqual([]) }
/** 数据文件夹里全部内容连在一起，用来搜漏出来的东西。 */
const everything = () => execFileSync('/usr/bin/grep', ['-rhas', '', at.root], { encoding: 'utf8' })

it('看清单、上线、核实、再改一版、上线、退回，走完一遍', async () => {
  const one = await at.plan()
  expect(one).toMatchObject({ kind: 'release', version: ms(at.first), changes: ['第一版页面'], back: 'none', site: SITE, tell: '页脚写着新日期', check: { state: 'passed' }, cannot: ['已经挂出去的书'], left: { files: [], things: [] },
    steps: [{ say: '把页面传上去', run: 'sh 上线.sh' }, { say: '看线上是不是这一版', run: 'sh 核实.sh' }] })
  expect(one.from).toBeUndefined()
  expect(one.files.map(item => item.path)).toContain('页面.txt')
  let view = await at.go()
  expect(at.live()).toBe('第一版')
  expect(view).toMatchObject({ live: { version: ms(at.first), proof: 'version' }, pending: 0, now: { kind: 'release', state: 'live', proof: 'version' }, history: [{ end: 'ok', version: ms(at.first) }] })
  expect(view.previous).toBeUndefined()

  await at.file('页面.txt', '第二版')
  await at.file('新页.txt', '新的')
  const second = at.commit('加了找书页')
  expect((await at.view()).pending).toBe(1)
  expect(await at.plan()).toMatchObject({ version: ms(second), from: ms(at.first), changes: ['加了找书页'], files: [{ path: '新页.txt', kind: 'added' }, { path: '页面.txt', kind: 'edited' }], back: 'own' })
  view = await at.go()
  expect(at.live()).toBe('第二版')
  expect(view).toMatchObject({ live: { version: ms(second) }, previous: ms(at.first), pending: 0 })

  const back = await at.plan('rollback')
  expect(back).toMatchObject({ kind: 'rollback', version: ms(at.first), from: ms(second), changes: ['线上会没有：加了找书页'], files: [{ path: '新页.txt', kind: 'deleted' }, { path: '页面.txt', kind: 'edited' }], back: 'own', tell: '页脚写着新日期',
    steps: [{ run: 'sh 退回.sh' }, { run: 'sh 核实.sh' }], left: { files: [], things: [] } })
  expect(back).not.toHaveProperty('check')
  expect(back).not.toHaveProperty('half')
  view = await at.go('rollback')
  expect(at.live()).toBe('第一版')
  expect(at.live('版本')).toBe(at.first)
  expect(at.times()).toEqual(['上线', '上线', '退回'])
  expect(view).toMatchObject({ live: { version: ms(at.first), proof: 'version' }, undone: { version: ms(second) }, pending: 1, now: { kind: 'rollback', state: 'live' }, history: [{ kind: 'rollback', end: 'ok' }, { kind: 'release', end: 'ok' }, { kind: 'release', end: 'ok' }] })
  expect(view.previous).toBeUndefined()
  // 项目里的文件不动，只改线上。
  expect(await at.text('页面.txt')).toBe('第二版')
  expect(git(at.dir, 'status', '--porcelain')).toBe('')
  // 副本都收掉了，项目里也没留下登记。
  expect(git(at.dir, 'worktree', 'list').split('\n')).toHaveLength(1)
  await swept()
})

it('退回以后没改过不催；再打开清单先说这一版退回过；改过并提交，才重新请他看', async () => {
  await at.go()
  await at.file('页面.txt', '第二版')
  at.commit('第二版')
  await at.go()
  const { undone } = await at.go('rollback')
  expect(undone).not.toHaveProperty('changed')
  expect((await at.plan()).undone).toBe(undone!.at)
  await at.file('页面.txt', '第三版')
  expect((await at.view()).undone).not.toHaveProperty('changed')
  at.commit('修好了')
  expect((await at.view()).undone).toMatchObject({ changed: true })
  expect(await at.plan()).not.toHaveProperty('undone')
})

it.each<[string, () => Promise<unknown>]>([
  ['改命令', async () => { await at.write({ release: { run: 'sh 上线.sh --all', say: '把页面传上去' } }); at.commit('换了步骤'); await at.agree() }],
  ['改提交', async () => { await at.file('页面.txt', '偷换的'); at.commit('又改了') }],
  ['改要带的文件', () => at.file('设置.env', '换过的')],
  ['改网址', () => at.site('https://other.example.com')],
  ['改风险说明', async () => { await at.write({ carry: ['设置.env'], risks: { money: '其实要花钱' } }); at.commit('改说明') }],
  ['检查变成没通过', async () => { at.result.state = 'failed' }],
  ['多出没提交的文件', () => at.file('草稿.txt', '还没提交')],
  ['多出没合回的事', async () => { at.project.things = ['找书页'] }],
  ['换了分支', async () => { git(at.dir, 'checkout', '-q', '-b', '另一条') }],
  ['阶段有没做到的', async () => { at.unmet.mockResolvedValue({ step: 1, unmet: 2 }) }],
])('看完清单以后%s，同意作废，线上没动', async (name, change) => {
  await at.write({ carry: ['设置.env'] })
  await at.file('设置.env', '原来的')
  at.commit('带上设置')
  await at.agree()
  const { digest } = await at.plan()
  await change()
  // 检查结果跟着提交走：换一个新的上线对象，等于监控台重开后重新查。
  if (name === '检查变成没通过') Object.assign(at.releases, { checks: new Map() })
  await vi.waitFor(async () => { expect(await at.releases.run(KEY, digest, riskKinds)).toEqual({ state: 'changed' }) }, { timeout: 20_000 })
  expect(await at.records()).toEqual([])
  expect(at.times()).toEqual([])
  expect((await at.plan()).digest).not.toBe(digest)
})

it('同一份内容的风险、怎么认出新版不一样，也不是同一份清单', async () => {
  const digests = new Set([(await at.plan()).digest])
  for (const change of [{ risks: {} }, { tell: '换了说法' }, { rollback: { run: 'sh 退回.sh', say: '换回上一版', cannot: [] } }]) {
    await at.write(change)
    git(at.dir, 'commit', '-qam', '第一版页面', '--amend')
    digests.add((await at.plan()).digest)
  }
  expect(digests.size).toBe(4)
})

it('连点两下只上一次；用过的同意不能再用', async () => {
  const { digest } = await at.plan()
  const answers = await Promise.all([at.releases.run(KEY, digest, riskKinds), at.releases.run(KEY, digest, riskKinds)])
  expect(answers[0]).toEqual({ state: 'ok' })
  expect(answers[1]).toMatchObject({ state: 'blocked', why: expect.stringContaining('等它做完') })
  await at.settled()
  expect(await at.releases.run(KEY, digest, riskKinds)).toEqual({ state: 'changed' })
  expect((await at.plan()).digest).not.toBe(digest)
  expect(at.times()).toEqual(['上线'])
  expect(await at.records()).toHaveLength(1)
})

it('没成功以后内容一样，也要重新看、重新点：上次那份同意用不了', async () => {
  await at.mark('坏', '1')
  const { digest } = await at.plan()
  await at.releases.run(KEY, digest, riskKinds)
  await at.settled()
  expect((await at.plan()).digest).not.toBe(digest)
  expect(await at.releases.run(KEY, digest, riskKinds)).toEqual({ state: 'changed' })
  expect(at.times()).toEqual(['上线'])
})

it('没给他看过的清单不认，换个群也不认', async () => {
  const { digest } = await at.plan()
  expect(await new Releases(at.host).run(KEY, digest, riskKinds)).toEqual({ state: 'changed' })
  expect(await at.releases.run('别的群', digest, riskKinds)).toEqual({ state: 'changed' })
  expect(await at.releases.plan('别的群', 'release')).toBeNull()
  expect(await at.releases.plan(KEY, 'rollback')).toBeNull()
  expect(at.times()).toEqual([])
})

it.each(riskKinds)('六样里少了「%s」，后台就拒绝', async risk => {
  const { digest } = await at.plan()
  expect(await at.releases.run(KEY, digest, riskKinds.filter(one => one !== risk))).toMatchObject({ state: 'blocked', why: expect.stringContaining('六样') })
  expect(await at.records()).toEqual([])
})

it('检查没过、没跑起来、没有检查、没有上线步骤、步骤没看过，都上不了，各有各的原因', async () => {
  const whys = new Set<string>()
  const refused = async (state?: string) => {
    const plan = await at.plan(), answer = await at.releases.run(KEY, plan.digest, riskKinds)
    expect(answer.state).toBe('blocked')
    if (state) expect(plan.check!.state).toBe(state)
    whys.add((answer as { why: string }).why)
    return plan
  }
  Object.assign(at.result, { state: 'failed', tail: '第 3 条没过' })
  expect((await refused('failed')).check!.tail).toBe('第 3 条没过')
  at.result.state = 'passed'
  await at.write({ check: { run: 'sh 查.sh -x', say: '换过' } })
  at.commit('换了检查')
  await refused('unseen')
  const { check: _check, ...none } = JSON.parse(await at.text('项目命令.json'))
  await at.file('项目命令.json', JSON.stringify(none))
  at.commit('去掉检查')
  await refused('none')
  const { release: _release, ...less } = none
  await at.file('项目命令.json', JSON.stringify(less))
  at.commit('去掉上线')
  expect((await refused()).blocked).toContain('还没有写上线的步骤')
  await at.file('项目命令.json', '{')
  at.commit('写坏了')
  const broken = await refused()
  expect(broken.blocked).toContain('项目命令.json')
  // 写坏了的不是没写过：不能再说「还没有自动检查」。
  expect(broken).not.toHaveProperty('check')
  expect(whys.size).toBe(5)
  expect(await at.records()).toEqual([])
})

it.each([['failed', 'failed'], ['timeout', 'unrun'], ['stopped', 'unrun']] as const)('检查结果是 %s：页面自己刷新时一直给这一次的，重新打开清单才再查；通过了的不再查', async (state, shown) => {
  Object.assign(at.result, { state, tail: '少装了依赖' })
  const first = await at.plan('release', at.releases, true)
  expect(first.check).toMatchObject({ state: shown, tail: '少装了依赖' })
  at.result.state = 'passed'
  // 群里有动静，页面会一直重取；点了同意也不能悄悄重查。
  for (let i = 0; i < 3; i++) expect(await at.releases.plan(KEY, 'release')).toEqual(first)
  expect(await at.releases.run(KEY, first.digest, riskKinds)).toMatchObject({ state: 'blocked', why: expect.stringContaining('自动检查') })
  expect(at.check).toHaveBeenCalledTimes(1)
  expect((await at.plan('release', at.releases, true)).check).toMatchObject({ state: 'passed' })
  expect(at.check).toHaveBeenCalledTimes(2)
  expect((await at.plan('release', at.releases, true)).check).toMatchObject({ state: 'passed' })
  expect(at.check).toHaveBeenCalledTimes(2)
})

it('检查还在跑、或者结果还没给他看过时重新打开清单：不从头查', async () => {
  const hold = Promise.withResolvers<void>(), run = at.check.getMockImplementation()!
  at.check.mockImplementation(async (...args) => { await hold.promise; return run(...args) })
  at.result.state = 'failed'
  for (let i = 0; i < 2; i++) expect((await at.releases.plan(KEY, 'release', true))!.check).toEqual({ state: 'running' })
  const done = Promise.withResolvers<void>()
  at.host.changed = () => done.resolve()
  hold.resolve()
  await done.promise
  expect((await at.releases.plan(KEY, 'release', true))!.check).toMatchObject({ state: 'failed' })
  expect(at.check).toHaveBeenCalledTimes(1)
})

it('检查记录坏了，写明是哪份记录，不当成通过', async () => {
  at.check.mockResolvedValueOnce({ state: 'broken', what: '检查记录', effect: '修好以前不能上线。' })
  const plan = await at.plan()
  expect(plan.check).toMatchObject({ state: 'unrun', tail: '检查记录读不出来。修好以前不能上线。' })
  expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked', why: expect.stringContaining('没跑起来') })
  expect(at.times()).toEqual([])
})

it('群开在项目的子文件夹里：检查和步骤都在那个子文件夹里做', async () => {
  const inner = join(at.dir, '里面'), files = (await readdir(at.dir)).filter(name => name !== '.git')
  await mkdir(inner)
  for (const name of files) await rename(join(at.dir, name), join(inner, name))
  await at.file('里面/页面.txt', '里面这一版')
  at.commit('放进里面')
  at.project.dir = inner
  expect((await at.go()).now).toMatchObject({ state: 'live' })
  expect(at.check).toHaveBeenLastCalledWith({ key: KEY, dir: inner }, git(at.dir, 'rev-parse', 'HEAD'), 'sh 查.sh')
  expect(at.live()).toBe('里面这一版')
})

it.each(['没成功', '你停下了', '不清楚'])('%s：都能从清单退回上一版，清单写明没有上完', async how => {
  await at.go()
  await at.file('页面.txt', '第二版')
  const second = at.commit('第二版')
  if (how === '没成功') {
    await at.mark('坏', '1')
    expect(await at.go()).toMatchObject({ now: { state: 'failed', tail: expect.stringContaining('连接断开') } })
    await vi.waitFor(async () => { expect((await at.view()).now!.reachable).toBe(true) })
    expect((await at.view()).now).not.toHaveProperty('cause')
    await at.unmark('坏')
  } else if (how === '你停下了') {
    await at.mark('等')
    await at.start()
    await at.running(2)
    expect(await at.releases.stop(KEY)).toBe(true)
    expect(await at.settled()).toMatchObject({ now: { state: 'failed', cause: 'stopped' }, history: [{ end: 'stopped' }, { end: 'ok' }] })
    expect(await at.releases.stop(KEY)).toBe(false)
    await at.unmark('等')
  } else {
    await at.store.update(KEY, 'releases', value => { value.releases.push({ ...value.releases[0]!, id: 'cut', sha: second, version: ms(second), state: 'running', proof: undefined, endedAt: undefined } as never) })
    await at.releases.recover()
    expect(await at.view()).toMatchObject({ now: { state: 'unclear' }, history: [{ end: 'unclear' }, { end: 'ok' }] })
  }
  // 说不准时，写的是上一次核实过的那版。
  expect(await at.view()).toMatchObject({ live: { version: ms(at.first) }, previous: ms(at.first), pending: 1 })
  expect(await at.plan('rollback')).toMatchObject({ half: true, version: ms(at.first), from: ms(second), changes: ['线上会没有：第二版'] })
  // 那次一样都没传上去，线上本来就是要退到的这一版：核实步骤认得出版本，照样算核实过。
  expect(await at.go('rollback')).toMatchObject({ now: { kind: 'rollback', state: 'live', proof: 'version' }, undone: { version: ms(second) } })
  expect(at.live('版本')).toBe(at.first)
  expect((await at.view()).history).toHaveLength(3)
})

it('不清楚的三种「我看过」：是新版、没变、不对劲；说过一次就定了', async () => {
  await at.go()
  await at.file('页面.txt', '第二版')
  const second = at.commit('第二版')
  const cut = (id: string) => at.store.update(KEY, 'releases', value => { value.releases = [value.releases[0]!, { ...value.releases[0]!, id, sha: second, version: ms(second), state: 'unclear', proof: undefined, endedAt: undefined } as never] })
  await cut('a')
  expect(await at.releases.mark(KEY, 'a', 'unchanged')).toEqual({ state: 'ok' })
  expect(await at.view()).toMatchObject({ live: { version: ms(at.first) }, now: { state: 'kept' }, history: [{ id: 'a', end: 'kept' }, { end: 'ok' }] })
  expect(await at.releases.mark(KEY, 'a', 'live')).toEqual({ state: 'changed' })
  await cut('b')
  expect(await at.releases.mark(KEY, 'b', 'live')).toEqual({ state: 'ok' })
  expect(await at.view()).toMatchObject({ live: { version: ms(second), proof: 'seen' }, previous: ms(at.first), now: { state: 'live', proof: 'seen' } })
  await cut('c')
  at.reach.mockResolvedValue({ state: 'down' })
  expect(await at.releases.mark(KEY, 'c', 'bad')).toEqual({ state: 'ok' })
  await vi.waitFor(async () => { expect(await at.view()).toMatchObject({ live: { version: ms(at.first) }, now: { state: 'failed', cause: 'bad', reachable: false }, history: [{ end: 'bad' }, { end: 'ok' }] }) })
  // 以前的那几次不能再改口。
  expect(await at.releases.mark(KEY, (await at.records())[0]!.id, 'bad')).toEqual({ state: 'changed' })
})

it('后来补写了核实步骤、他还没点同意：再核对一次说清是没看过，不说项目没有写', async () => {
  const { verify, ...rest } = JSON.parse(await at.text('项目命令.json'))
  await at.file('项目命令.json', JSON.stringify(rest))
  at.commit('去掉核实')
  await at.store.update(KEY, 'settings', value => { delete value.commands!.verify })
  const { now } = await at.go()
  await at.file('项目命令.json', JSON.stringify({ ...rest, verify }))
  at.commit('补上核实')
  expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'blocked', why: '核实的步骤写好了，你还没看过。先打开清单看一眼步骤，点同意。' })
})

it('没有核实步骤：只说网站能打开，等他看；说没变，线上按原来那版写', async () => {
  const { verify: _verify, ...rest } = JSON.parse(await at.text('项目命令.json'))
  await at.file('项目命令.json', JSON.stringify(rest))
  at.commit('去掉核实')
  await at.store.update(KEY, 'settings', value => { delete value.commands!.verify })
  let view = await at.go()
  expect(at.reach).toHaveBeenCalledWith(KEY)
  expect(view).toMatchObject({ live: { proof: 'reachable' }, now: { state: 'live', proof: 'reachable', tell: '页脚写着新日期' } })
  expect(await at.releases.look(KEY, view.now!.id)).toMatchObject({ state: 'blocked', why: '项目没有写怎么核实是哪一版，请你自己看一眼。' })
  expect(await at.releases.mark(KEY, view.now!.id, 'unchanged')).toEqual({ state: 'ok' })
  view = await at.view()
  expect(view.live).toBeUndefined()
  expect(view.history).toMatchObject([{ end: 'kept' }])

  at.reach.mockResolvedValue({ state: 'down', why: '没有回应' })
  expect(await at.go()).toMatchObject({ now: { state: 'failed', tail: '步骤跑完了，但网站打不开：没有回应。' } })
  at.reach.mockResolvedValue({ state: 'unknown' })
  expect(await at.go()).toMatchObject({ now: { state: 'unclear' } })
  // 没填网址的叫「交付」，步骤跑完了也要他自己看过才算。
  await at.site(undefined)
  at.reach.mockClear()
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'reachable' } })
  expect(at.reach).not.toHaveBeenCalled()
  expect(await at.plan()).not.toHaveProperty('site')
})

it('核实没通过就是没成功；再核对一次，认得出是新版、还是原来那版', async () => {
  await at.go()
  await at.file('核实.sh', 'while [ -e "$ONLINE/慢" ]; do sleep 0.05; done\necho 对不上\nexit 1\n')
  const second = at.commit('核实写错了')
  const view = await at.go(), id = view.now!.id
  expect(view).toMatchObject({ now: { state: 'failed', tail: '对不上' }, live: { version: ms(at.first) } })
  const look = async () => {
    await at.mark('慢')
    expect(await at.releases.look(KEY, id)).toEqual({ state: 'ok' })
    expect((await at.view()).now!.state).toBe('verifying')
    // 核对时还算没核实，也不能同时开始别的。
    expect(await at.releases.look(KEY, id)).toMatchObject({ state: 'blocked' })
    expect((await at.plan()).blocked).toContain('正在核对')
    await at.unmark('慢')
    await vi.waitFor(async () => { expect((await at.view()).now!.state).not.toBe('verifying') }, { timeout: 20_000 })
    return at.view()
  }
  // 两版都认不出：还是没成功，不改口。
  await writeFile(join(at.online, '版本'), '都不是')
  expect(await look()).toMatchObject({ now: { state: 'failed', tail: '对不上' } })
  // 线上还是原来那版：这次没上去。
  await writeFile(join(at.online, '版本'), at.first)
  expect(await look()).toMatchObject({ live: { version: ms(at.first) }, now: { state: 'kept' }, history: [{ end: 'kept' }, { end: 'ok' }] })
  await at.store.update(KEY, 'releases', value => { value.releases[1] = { ...value.releases[1]!, sha: at.first, version: ms(second), state: 'unclear' } as never })
  expect(await look()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(at.times()).toEqual(['上线', '上线'])
})

it('没提交的改动不带上线，清单里列出名字', async () => {
  await at.file('页面.txt', '没提交的')
  await at.file('草稿.txt', '新的')
  at.project.things = ['找书页']
  expect((await at.plan()).left).toEqual({ files: ['草稿.txt', '页面.txt'], things: ['找书页'] })
  await at.go()
  expect(at.live()).toBe('第一版')
  expect(await at.text('页面.txt')).toBe('没提交的')
})

it('这一版里有子模块的：副本里是空文件夹，清单「不会带上的」写出名字，写明步骤里取了才会带上', async () => {
  const theme = join(at.base, '主题')
  git(at.base, 'init', '-q', '主题')
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', '主题'], { cwd: theme })
  git(at.dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', theme, '外观/主题')
  // 设了连子模块一起换的，也不能因此建不成副本。
  git(at.dir, 'config', 'submodule.recurse', 'true')
  await at.file('上线.sh', 'ls -A 外观/主题 > "$ONLINE/看到的"\necho "$RELEASE_COMMIT" > "$ONLINE/版本"\n')
  at.commit('加主题')
  await at.file('草稿.txt', '新的')
  expect((await at.plan()).left.files).toEqual(['外观/主题（另一个仓库的内容，步骤里取了才会带上）', '草稿.txt'].sort())
  expect(await at.go()).toMatchObject({ now: { state: 'live' } })
  expect(at.live('看到的')).toBe('')
})

it('要带的文件：只列名字和变没变，内容照点头时的带上；指到外面、找不到、版本里已经有的都不行', async () => {
  await at.write({ carry: ['设置.env'] })
  at.commit('带上设置')
  expect((await at.plan()).blocked).toContain('设置.env')
  await at.file('设置.env', '密码是 hunter2-very-secret')
  let plan = await at.plan()
  expect(plan.carry).toEqual([{ name: '设置.env', changed: true }])
  expect(JSON.stringify(plan)).not.toContain('hunter2')
  await at.go()
  expect(at.live('设置.env')).toBe('密码是 hunter2-very-secret')
  expect((await at.plan()).carry).toEqual([{ name: '设置.env', changed: false }])
  await at.file('设置.env', '换了')
  expect((await at.plan()).carry).toEqual([{ name: '设置.env', changed: true }])
  await rm(join(at.dir, '设置.env'))
  await writeFile(join(at.base, '外面'), '别人的')
  await symlink(join(at.base, '外面'), join(at.dir, '设置.env'))
  plan = await at.plan()
  expect(plan.blocked).toContain('外面')
  expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked' })
  await at.write({ carry: ['页面.txt'] })
  at.commit('带页面')
  expect((await at.plan()).blocked).toContain('已经有了')
  expect(everything()).not.toContain('hunter2')
})

it('带上的文件在点头以后、复制之前被换掉：不开始，线上没动', async () => {
  await at.write({ carry: ['设置.env'] })
  await at.file('设置.env', '原来的')
  at.commit('带上设置')
  const { dependencies } = at.host
  at.host.dependencies = async (...args) => { await dependencies(...args); await at.file('设置.env', '换过的') }
  expect(await at.go()).toMatchObject({ now: { state: 'failed', tail: expect.stringMatching(/线上没有动过.*又变了/u) } })
  expect(at.times()).toEqual([])
})

it('依赖带进副本；步骤在副本里跑，看得到是哪一版，没有人能输入', async () => {
  await mkdir(join(at.dir, 'node_modules'))
  await writeFile(join(at.dir, 'node_modules/库'), '依赖')
  await at.file('上线.sh', 'cat node_modules/库; pwd > "$ONLINE/位置"; read -r x && exit 9; git rev-parse HEAD > "$ONLINE/页面.txt"; echo "$RELEASE_COMMIT" > "$ONLINE/版本"\n')
  const sha = at.commit('换步骤')
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(at.live()).toBe(sha)
  expect(at.live('位置')).toContain('release-copy')
  expect(at.live('位置')!.startsWith(at.releases.copies(KEY))).toBe(true)
})

it('没写退回步骤：把上一版重新上线一遍，清单写明', async () => {
  await at.go()
  const { rollback: _rollback, ...rest } = JSON.parse(await at.text('项目命令.json'))
  await at.file('项目命令.json', JSON.stringify(rest))
  await at.file('页面.txt', '第二版')
  at.commit('去掉退回')
  expect((await at.plan()).back).toBe('again')
  await at.go()
  expect(await at.plan('rollback')).toMatchObject({ back: 'again', steps: [{ run: 'sh 上线.sh' }, { run: 'sh 核实.sh' }] })
  expect(await at.go('rollback')).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(at.live()).toBe('第一版')
  expect(at.live('版本')).toBe(at.first)
})

it('项目里的步骤写坏了，还能照上次点过头的退回，带上次带的文件；退回步骤改过没看的不行', async () => {
  await at.write({ carry: ['设置.env'] })
  await at.file('设置.env', '设置')
  at.commit('带上设置')
  await at.go()
  await at.file('页面.txt', '第二版')
  at.commit('第二版')
  await at.go()
  await at.write({ rollback: { run: 'rm -rf /不存在', say: '偷换的', cannot: [] } })
  at.commit('改了退回')
  const { digest } = await at.plan('rollback')
  expect(await at.releases.run(KEY, digest, riskKinds)).toMatchObject({ state: 'blocked', why: expect.stringContaining('还没看过') })
  await at.file('项目命令.json', '{')
  at.commit('写坏了')
  await at.unmark('设置.env')
  expect(await at.plan('rollback')).toMatchObject({ steps: [{ run: 'sh 退回.sh' }, { run: 'sh 核实.sh' }], carry: [{ name: '设置.env', changed: false }] })
  expect(await at.go('rollback')).toMatchObject({ now: { state: 'live' } })
  expect(at.live()).toBe('第一版')
  expect(at.live('设置.env')).toBe('设置')
})

/** 步骤由 zsh 执行：$RELEASE_COMMIT:refs 里的 :r 会被它当成取文件名的写法，要写成 ${RELEASE_COMMIT}。远端还没有这个分支时，也要写全 refs/heads/。 */
const send = { run: 'git push origin "${RELEASE_COMMIT}:refs/heads/main"', say: '推上去' }, back = { run: 'git push --force origin "${RELEASE_COMMIT}:refs/heads/main"', say: '把旧的推回去', cannot: [] }
/** 照托管平台的样子：推到这个远端的 main，就算上线。返回远端现在是哪一版。 */
function pushed() {
  const remote = join(at.base, '远端.git')
  git(at.base, 'init', '-q', '--bare', remote)
  git(at.dir, 'remote', 'add', 'origin', remote)
  return () => { try { return git(remote, 'rev-parse', 'main') } catch { return } }
}
const verify = { run: '[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$RELEASE_COMMIT" ]', say: '看远端是哪一版' }

it('推代码上线：准备副本时项目又提交了，推上去的还是点头那一版；退回能推回旧的那一版', async () => {
  const online = pushed()
  await at.write({ release: send, verify, rollback: back })
  const agreed = at.commit('推送上线'), { dependencies } = at.host
  await at.agree()
  at.host.dependencies = async (...args) => { await dependencies(...args); if (at.host.dependencies !== dependencies) { at.host.dependencies = dependencies; await at.file('页面.txt', '没点过头的'); at.commit('又提交了') } }
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(online()).toBe(agreed)
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(online()).toBe(git(at.dir, 'rev-parse', 'main'))
  expect(await at.go('rollback')).toMatchObject({ now: { kind: 'rollback', state: 'live', proof: 'version' } })
  expect(online()).toBe(agreed)
})

/** 步骤推的是分支名，退回时加强制。远端的 main 在哪一版，线上就是哪一版。 */
const plainly = { release: { run: 'git push origin main', say: '推上去' }, verify, rollback: { ...back, run: 'git push --force origin main' } }
/** 副本建好、步骤还没跑的时候，项目里做一件事。 */
const meanwhile = (act: () => unknown) => {
  const { dependencies } = at.host
  at.host.dependencies = async (...args) => { at.host.dependencies = dependencies; await dependencies(...args); await act() }
}
const change = async (text: string) => { await at.file('页面.txt', text); return at.commit(text) }
/** 上一版、再上一版、退回；每次准备副本时，项目里都又多一次没点过头的提交。 */
async function walk(online: () => string | undefined, branch = 'main') {
  const shipped = async (kind: 'release' | 'rollback', sha: string) => {
    let extra = ''
    meanwhile(async () => { extra = await change('没点过头的' + kind + sha) })
    expect(await at.go(kind)).toMatchObject({ now: { kind, state: 'live', proof: 'version' } })
    expect(online(), kind).toBe(sha)
    // 项目自己不受影响：分支往前走了，别的没动，也没有多出登记。
    expect(git(at.dir, 'rev-parse', branch)).toBe(extra)
    expect(git(at.dir, 'status', '--porcelain')).toBe('')
    expect(git(at.dir, 'worktree', 'list').split('\n')).toHaveLength(1)
  }
  const first = git(at.dir, 'rev-parse', 'HEAD')
  await shipped('release', first)
  await shipped('release', git(at.dir, 'rev-parse', 'HEAD'))
  await shipped('rollback', first)
}

it.each<[string, { release: string; rollback: string }, Record<string, string>?, { carry?: string[] }?]>([
  ['推分支名', { release: 'git push origin main', rollback: 'git push --force origin main' }],
  ['只写 git push', { release: 'git push', rollback: 'git push -f' }],
  ['推 HEAD', { release: 'git push origin HEAD', rollback: 'git push -f origin HEAD' }],
  ['先下载别的东西再推', { release: 'git clone -q "$ONLINE/主题" 主题 && git push origin main', rollback: 'git clone -q "$ONLINE/主题" 主题 && git push -f origin main' }],
  ['在副本最外层又 git init', { release: 'git init -q && git push origin main', rollback: 'git init -q && git push -f origin main' }],
  ['脚本里用 dirname 叫另一个', { release: 'sh 工具/外.sh', rollback: 'sh 工具/外.sh -f' }, { '工具/外.sh': 'sh "$(dirname "$0")/里.sh" $1', '工具/里.sh': 'git push $1 origin main' }],
  ['脚本里用 pwd 叫另一个', { release: 'sh 工具/外.sh', rollback: 'sh 工具/外.sh -f' }, { '工具/外.sh': 'sh "$(pwd)/工具/里.sh" $1', '工具/里.sh': 'git push $1 origin main' }],
  ['写在另外带上的脚本里', { release: 'sh 推.env', rollback: 'sh 推.env -f' }, { '推.env': 'git push $1 origin main' }, { carry: ['推.env'] }],
  ['node 脚本里推', { release: 'node 推.mjs', rollback: 'node 推.mjs -f' }, { '推.mjs': "import { execFileSync } from 'node:child_process'\nexecFileSync('git', ['push', ...process.argv.slice(2), 'origin', 'main'], { stdio: 'inherit' })\n" }],
  ['make 里推', { release: 'make 推', rollback: 'make 退' }, { Makefile: '推:\n\tgit push origin main\n退:\n\tgit push -f origin main\n' }],
])('%s：准备副本时项目又提交了，推上去的还是点头那版；退回真的退回去', async (name, { release, rollback }, files = {}, more = {}) => {
  const online = pushed()
  git(at.dir, 'config', 'branch.main.remote', 'origin')
  git(at.dir, 'config', 'branch.main.merge', 'refs/heads/main')
  if (name.startsWith('先下载')) { git(at.online, 'init', '-q', '主题'); execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', '主题'], { cwd: join(at.online, '主题') }) }
  await mkdir(join(at.dir, '工具'))
  for (const [path, text] of Object.entries(files)) await at.file(path, text)
  await at.write({ release: { run: release, say: '推上去' }, verify, rollback: { ...back, run: rollback }, ...more })
  at.commit('推送上线')
  await at.agree()
  await walk(online)
})

it('退回没写强制、上线前又没查出来的：远端不收，如实写没成功，线上还是原来那版', async () => {
  const online = pushed()
  // node 里面推的查不出来。
  await at.file('推.mjs', "import { execFileSync } from 'node:child_process'\nexecFileSync('git', ['push', 'origin', 'main'], { stdio: 'inherit' })\n")
  await at.write({ release: { run: 'node 推.mjs', say: '推上去' }, verify, rollback: { ...back, run: 'node 推.mjs' } })
  at.commit('推送上线')
  await at.agree()
  await at.go()
  const later = await change('第二版')
  await at.go()
  expect(await at.go('rollback')).toMatchObject({ now: { kind: 'rollback', state: 'failed', tail: expect.stringContaining('rejected') } })
  expect(online()).toBe(later)
})

it('推别的本地分支：副本里没有，如实报错，不会推上去没点过头的', async () => {
  const online = pushed()
  await at.write({ ...plainly, release: { run: 'git push -f origin 另一条:main', say: '推上去' } })
  at.commit('推送上线')
  await at.agree()
  git(at.dir, 'branch', '另一条')
  expect(await at.go()).toMatchObject({ now: { state: 'failed' } })
  expect(online()).toBeUndefined()
})

const remote = () => join(at.base, '远端.git')
const record = (ref = 'refs/remotes/origin/main') => { try { return git(at.dir, 'rev-parse', '--verify', '-q', ref) } catch { return } }

it('--force-with-lease 连做几次都推得动：推完的记录带回了项目，项目里也看得出已经推过', async () => {
  const online = pushed(), run = 'git push --force-with-lease origin main'
  await at.write({ ...plainly, release: { run, say: '推上去' }, rollback: { ...back, run } })
  const first = at.commit('推送上线')
  await at.agree()
  git(at.dir, 'push', '-q', 'origin', 'main')
  for (const text of ['第二版', '第三版']) {
    const sha = await change(text)
    expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
    expect(online()).toBe(sha)
    expect(record()).toBe(sha)
  }
  expect(await at.go('rollback')).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(record()).toBe(online())
  expect(online()).not.toBe(first)
})

it('只带回这次变了的：项目自己中途更新过的不盖回旧的，设了取时清理也不删项目里别的记录；新标签和副本里才有的提交一起带回', async () => {
  pushed()
  await at.write({ ...plainly, release: { run: 'sh 推.sh', say: '推上去' } })
  await at.file('推.sh', 'set -e\ngit push origin main:main main:别的\ngit -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m 产物\ngit push origin HEAD:refs/heads/产物\ngit -c user.name=a -c user.email=a@example.com tag -a -m 说明 上线过\ngit tag -f 线上\ngit tag 撞名 || true\n')
  await at.file('页面.txt', '推之前的')
  const old = at.commit('推送上线')
  git(at.dir, 'tag', '线上')
  await at.agree()
  git(at.dir, 'push', '-q', 'origin', 'main', 'main:别的', 'main:留着')
  git(at.dir, 'remote', 'set-head', 'origin', 'main')
  const sha = await change('第二版')
  // 远端已经没有、项目里还留着的那条，清理一次就会不见。
  git(remote(), 'branch', '-D', '留着')
  for (const name of ['fetch.prune', 'fetch.pruneTags']) git(at.dir, 'config', name, 'true')
  let own = ''
  meanwhile(async () => { own = await change('项目自己的'); git(at.dir, 'update-ref', 'refs/remotes/origin/别的', own); git(at.dir, 'tag', '撞名') })
  const files = () => readdir(join(at.dir, '.git'))
  await rm(join(at.dir, '.git/FETCH_HEAD'), { force: true })
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(record()).toBe(sha)
  expect(record('refs/remotes/origin/别的')).toBe(own)
  expect(record('refs/remotes/origin/留着')).toBe(old)
  expect(git(at.dir, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/main')
  expect(git(at.dir, 'show', '-s', '--format=%s', 'refs/remotes/origin/产物')).toBe('产物')
  expect(git(at.dir, 'cat-file', '-t', '上线过')).toBe('tag')
  expect(record('refs/tags/线上^{commit}')).toBe(record('refs/remotes/origin/产物'))
  expect(record('refs/tags/撞名')).toBe(own)
  expect(await files()).not.toContain('FETCH_HEAD')
  expect(git(at.dir, 'branch', '--format=%(refname:short)')).toBe('main')
})

it('再核对用的副本没有东西要带回', async () => {
  pushed()
  await at.write({ ...plainly, release: { run: 'git push origin main && exit 3', say: '推上去' }, verify: { run: 'git tag 核对时打的; ' + verify.run, say: '看远端' } })
  at.commit('推送上线')
  await at.agree()
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'failed' })
  expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(git(at.dir, 'tag')).toBe('')
})

/** 把副本里看到的写到线上那个文件夹，方便对照。 */
const show = async (...lines: string[]) => {
  await at.file('看.sh', `exec > "$ONLINE/看到的" 2>&1\n${lines.join('\n')}\necho "$RELEASE_COMMIT" > "$ONLINE/版本"\n`)
  await at.write({ release: { run: 'sh 看.sh', say: '看一眼' } })
}
const seen = () => at.live('看到的')!

it('按文件夹换的账号、邮箱，副本里也对；项目自己的设置、钩子、大文件位置都在，不该带的没带，设置文件只有自己能读', async () => {
  const config = join(at.home, '.gitconfig')
  vi.stubEnv('GIT_CONFIG_GLOBAL', config)
  await writeFile(join(at.home, '工作.inc'), '[user]\n\temail = work@example.com\n[http]\n\textraHeader = X-B: 2\n[url "https://me:abc12345@example.com/"]\n\tinsteadOf = "公司:"\n')
  await writeFile(config, `[user]\n\tname = 平常的\n\temail = home@example.com\n[http]\n\textraHeader = X-A: 1\n[includeIf "gitdir:${at.dir}/"]\n\tpath = ${join(at.home, '工作.inc')}\n[init]\n\tdefaultBranch = 别的名字\n`)
  git(at.dir, 'config', '--unset', 'user.name')
  git(at.dir, 'config', '--unset', 'user.email')
  git(at.dir, 'config', 'branch.main.description', '第一行 "引号" \\ 反斜杠\n第二行 # 不是注释 ')
  git(at.dir, 'config', '--add', 'remote.origin.fetch', '+refs/heads/a:refs/remotes/origin/a')
  git(at.dir, 'config', '--add', 'remote.origin.fetch', '+refs/heads/b:refs/remotes/origin/b')
  git(at.dir, 'config', 'remote.origin.mirror', 'true')
  git(at.dir, 'config', 'include.path', '另外的.inc')
  await writeFile(join(at.dir, '.git/另外的.inc'), '[core]\n\tabbrev = 9\n[单独]\n'.replace('[单独]\n', '[alone "点.在 里面"]\n\tyes\n'))
  await mkdir(join(at.dir, '.git/lfs'))
  await writeFile(join(at.dir, '.git/info/exclude'), '本机的.txt\n')
  await show('git config user.name', 'git config user.email', 'git config --get-all http.extraHeader', 'git config --get-all remote.origin.fetch', 'git config core.abbrev', 'git config --bool "alone.点.在 里面.yes"', 'git config lfs.storage', 'git config core.hooksPath', 'git config branch.main.description',
    'git config remote.origin.mirror', 'git config --get-regexp "^includeif.*另外的"', 'touch 本机的.txt', 'git status --porcelain', 'git symbolic-ref --short HEAD', 'stat -f %Lp .git/config .git/监控台补的设置',
    // 步骤里换成机器人的名字去提交，是常见写法。
    'git config user.email bot@example.com', 'git config user.email')
  const sha = at.commit('看设置')
  await at.agree()
  expect(git(at.dir, 'log', '-1', '--format=%ae %an')).toBe('work@example.com 平常的')
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(at.live('版本')).toBe(sha)
  expect(seen().split('\n')).toEqual(['平常的', 'work@example.com', 'X-A: 1', 'X-B: 2', '+refs/heads/a:refs/remotes/origin/a', '+refs/heads/b:refs/remotes/origin/b', '9', 'true', join(at.dir, '.git/lfs'), join(at.dir, '.git/hooks'), '第一行 "引号" \\ 反斜杠', '第二行 # 不是注释 ', 'main', '600', '600', 'bot@example.com'])
})

it('全局设置里先换后写的，最后写的算数，副本里也一样', async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(at.home, '.gitconfig'))
  await writeFile(join(at.home, '工作.inc'), '[user]\n\temail = work@example.com\n')
  await writeFile(join(at.home, '.gitconfig'), `[includeIf "gitdir:${at.dir}/"]\n\tpath = ${join(at.home, '工作.inc')}\n[user]\n\temail = home@example.com\n`)
  git(at.dir, 'config', '--unset', 'user.email')
  await show('git config user.email')
  at.commit('看邮箱')
  await at.agree()
  await at.go()
  expect(seen()).toBe('home@example.com')
})

it('使用者自己装的推送前检查照跑，不让推的就推不上去；监控台自己建副本、带记录时不跑钩子', async () => {
  const online = pushed(), hooks = join(at.dir, '.git/hooks')
  await at.write(plainly)
  at.commit('推送上线')
  await at.agree()
  const marked = join(at.base, '跑过的')
  await mkdir(hooks, { recursive: true })
  for (const name of ['post-checkout', 'reference-transaction', 'post-index-change']) command(join(hooks, name), `#!/bin/sh\necho ${name} "$GIT_DIR" >> '${marked}'\n`)
  command(join(hooks, 'pre-push'), '#!/bin/sh\necho 没审过，不让推\nexit 1\n')
  expect(await at.go()).toMatchObject({ now: { state: 'failed', tail: expect.stringContaining('没审过') } })
  expect(online()).toBeUndefined()
  await expect(readFile(marked, 'utf8')).rejects.toThrow()
  await rm(join(hooks, 'pre-push'))
  expect(await at.go()).toMatchObject({ now: { state: 'live' } })
  expect(record()).toBe(online())
  // 步骤推完，副本自己记下远端到了哪一版，跑的是步骤那一次；带回项目时没有再跑。
  expect(await readFile(marked, 'utf8')).not.toContain(at.dir)
})

it('远端地址里写着密码：步骤打印出来的也遮住，做完什么都不留', async () => {
  const words = ['abc12345xyz', 'tok98765qwe']
  git(at.dir, 'remote', 'add', 'origin', `https://me:${words[0]}@example.com/a.git`)
  git(at.dir, 'remote', 'add', 'other', `https://${words[1]}@example.com/a.git`)
  await at.write({ release: { run: 'echo 上线 >> "$ONLINE/次数"; git remote -v; git config --list; cat .git/config; [ -e "$ONLINE/等" ] && while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done; exit 3', say: '看一眼' } })
  at.commit('看远端')
  await at.agree()
  const { now } = await at.go(), clean = (text: string) => { for (const word of words) expect(text).not.toContain(word) }
  expect(now).toMatchObject({ state: 'failed', tail: expect.stringContaining('example.com/a.git') })
  clean(JSON.stringify(now))
  clean(everything())
  await at.unmark('次数')
  await at.mark('等')
  await killed('running')
  await at.releases.recover()
  await at.mark('放行')
  await at.settled()
  clean(everything())
})

it.each<[string, () => Promise<string | undefined>]>([
  ['项目本身就是一份工作树', async () => {
    const other = join(at.base, '另一份 工作树')
    git(at.dir, 'worktree', 'add', '-q', '-b', '工作', other)
    git(at.dir, 'config', 'extensions.worktreeConfig', 'true')
    git(other, 'config', '--worktree', 'user.name', '这一份的')
    at.project.dir = other
    return '工作'
  }],
  ['分支名带斜杠', async () => { git(at.dir, 'checkout', '-q', '-b', '功能/新页'); return '功能/新页' }],
  ['有个标签和分支同名', async () => { git(at.dir, 'tag', 'main'); return 'main' }],
  ['不在任何分支上', async () => { git(at.dir, 'checkout', '-q', '--detach'); return undefined }],
])('%s：推的是点头那版，退回退得回去，项目没留下东西', async (_name, prepare) => {
  const online = pushed(), run = 'git push -f origin HEAD:refs/heads/main; git symbolic-ref -q HEAD > "$ONLINE/看到的" || true'
  await at.write({ ...plainly, release: { run, say: '推上去' }, rollback: { ...back, run } })
  const first = at.commit('推送上线')
  await at.agree()
  const branch = await prepare(), dir = at.project.dir, list = git(dir, 'worktree', 'list')
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(online()).toBe(first)
  expect(seen()).toBe(branch === undefined ? '' : 'refs/heads/' + branch)
  await writeFile(join(dir, '页面.txt'), '第二版')
  git(dir, 'commit', '-qam', '第二版')
  const second = git(dir, 'rev-parse', 'HEAD')
  meanwhile(async () => { await writeFile(join(dir, '页面.txt'), '没点过头的'); git(dir, 'commit', '-qam', '没点过头的') })
  await at.go()
  expect(online()).toBe(second)
  await at.go('rollback')
  expect(online()).toBe(first)
  expect(git(dir, 'worktree', 'list').split('\n')).toHaveLength(list.split('\n').length)
  expect(git(dir, 'status', '--porcelain')).toBe('')
  expect(git(dir, 'branch', '--show-current')).toBe(branch ?? '')
  await swept()
})

it('在子文件夹里、路径里有空格和中文：照样推得对、退得回', async () => {
  const online = pushed(), inner = join(at.dir, '里面 的'), files = (await readdir(at.dir)).filter(name => name !== '.git')
  await mkdir(inner)
  for (const name of files) await rename(join(at.dir, name), join(inner, name))
  await writeFile(join(inner, '项目命令.json'), JSON.stringify({ ...defaults, ...plainly }))
  const first = at.commit('放进里面')
  at.project.dir = inner
  await at.store.update(KEY, 'settings', value => { const read = parseCommands(git(at.dir, 'show', 'HEAD:里面 的/项目命令.json')); if (read.state === 'ok') value.commands = agreeSteps(read.commands, commandKinds, 1) })
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  await writeFile(join(inner, '页面.txt'), '第二版')
  const later = at.commit('第二版')
  await at.go()
  expect(online()).toBe(later)
  await at.go('rollback')
  expect(online()).toBe(first)
})

it.each(['浅的', 'sha256 的'])('项目是%s：照样推得对、退得回，记录带得回来', async kind => {
  const source = join(at.base, '来源')
  await change('又一版')
  await rename(join(at.dir, '.git'), source)
  if (kind === '浅的') {
    git(at.base, 'clone', '-q', '--bare', '--depth', '1', 'file://' + source, join(at.dir, '.git'))
    git(at.dir, 'config', 'core.bare', 'false')
    git(at.dir, 'remote', 'remove', 'origin')
    git(at.dir, 'reset', '-q', '--hard')
  } else git(at.dir, 'init', '-q', '-b', 'main', '--object-format=sha256')
  git(at.dir, 'config', 'user.name', '测试')
  git(at.dir, 'config', 'user.email', 'test@example.com')
  // 远端是全的，项目只取了最近一次，和从托管平台浅取下来的一样。
  if (kind === '浅的') git(at.base, 'clone', '-q', '--bare', source, remote())
  else git(at.base, 'init', '-q', '--bare', '--object-format=sha256', remote())
  git(at.dir, 'remote', 'add', 'origin', remote())
  await at.write(plainly)
  const first = at.commit('推送上线')
  if (kind === '浅的') expect(git(at.dir, 'rev-parse', '--is-shallow-repository')).toBe('true')
  else expect(first).toHaveLength(64)
  await at.agree()
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  const later = await change('第二版')
  await at.go()
  expect(git(remote(), 'rev-parse', 'main')).toBe(later)
  await at.go('rollback')
  expect(git(remote(), 'rev-parse', 'main')).toBe(first)
  expect(record()).toBe(first)
})

it('推到一半强制退出再打开：推过的记录先带回项目，副本再收掉', async () => {
  const online = pushed()
  await at.write({ ...plainly, release: { run: 'git push origin main; echo 上线 >> "$ONLINE/次数"; while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done', say: '推上去' } })
  const sha = at.commit('推送上线')
  await at.agree()
  await killed('running')
  expect(record()).toBeUndefined()
  await at.releases.recover()
  await at.mark('放行')
  await at.settled()
  expect(online()).toBe(sha)
  expect(record()).toBe(sha)
  await swept()
  expect(git(at.dir, 'worktree', 'list').split('\n')).toHaveLength(1)
  expect(git(at.dir, 'status', '--porcelain')).toBe('')
})

it('推代码的步骤推不回旧的一版，或者会删掉远端别的分支：不能上线，写明让总负责改；写在脚本里、另外带上的脚本里也一样', async () => {
  const online = pushed()
  const refused = async (title: string, words: string) => {
    at.commit(title)
    await at.agree()
    const plan = await at.plan()
    expect(plan.blocked, title).toContain(words)
    expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked', why: plan.blocked })
    expect(online()).toBeUndefined()
  }
  const fine = async (title: string) => { at.commit(title); await at.agree(); expect((await at.plan()).blocked, title).toBeUndefined() }
  // 上线写分支名、不写强制都可以，只要退回写了。
  await at.write(plainly)
  await fine('推分支')
  await at.write({ release: { run: 'sh 推.sh', say: '推上去' }, rollback: back })
  await at.file('推.sh', 'set -e\ngit push origin main\n')
  await fine('写进脚本')
  await at.write({ release: send, rollback: { ...back, run: 'git push -f origin main' } })
  await fine('退回推分支')
  // 出事时才发现退不了就晚了，所以上线前连退回步骤一起查。
  await at.write({ release: send, rollback: { ...back, run: send.run } })
  await refused('退回推不动', '推不回')
  await at.write({ release: send, rollback: { ...back, run: 'sh 推.sh' } })
  await refused('退回的脚本推不动', '推不回')
  await at.write({ release: send, rollback: { ...back, run: 'sh 推.env' }, carry: ['推.env'] })
  await at.file('推.env', 'git push origin main')
  await refused('带上的脚本推不动', '推不回')
  await at.write({ release: send, rollback: { ...back, run: 'git add -f dist && git commit -m 产物 && git push origin HEAD:refs/heads/main' } })
  await refused('先提交产物再推', '推不回')
  await at.write({ release: send, rollback: { ...back, run: 'git push --force origin $RELEASE_COMMIT:refs/heads/main' } })
  await refused('没写花括号', '直接推分支名')
  await at.write({ release: { run: 'git push --mirror origin', say: '推上去' }, rollback: back })
  await refused('镜像', '别的分支删掉')
  await at.write({ release: { run: 'git pull && git push origin main', say: '推上去' }, rollback: back })
  await refused('先取远端', '远端现在的内容')
  await at.write({ release: send, rollback: { ...back, run: 'git pull && git push -f origin main' } })
  await refused('退回先取远端', '远端现在的内容')
  const { rollback: _rollback, ...none } = { ...JSON.parse(await at.text('项目命令.json')), release: send }
  await at.file('项目命令.json', JSON.stringify(none))
  await refused('没写退回', '推不回')
})

/** 平常停在 now 这个分支，线上看的是远端的 live 分支。两边先都有第一版。 */
async function apart(now: string, live: string) {
  pushed()
  if (now !== 'main') git(at.dir, 'checkout', '-q', '-b', now)
  git(at.dir, 'push', '-q', 'origin', ...new Set([live, now].map(name => `${now}:refs/heads/${name}`)))
  return () => git(remote(), 'rev-parse', live)
}
it.each<[string, string, string, string, string?]>([
  ['换到发布分支再合并', 'main', 'production', 'git checkout production && git merge main && git push origin production'],
  ['同上，退回另写了强制', 'main', 'production', 'git checkout production && git merge main && git push origin production', 'git checkout production && git merge main && git push -f origin production'],
  ['照远端重建发布分支再合并', 'main', 'production', 'git checkout -B production origin/production && git merge main && git push origin production'],
  ['退回时重置到远端的发布分支', 'main', 'production', 'git push origin main:production', 'git fetch origin && git reset --hard origin/production && git push -f origin HEAD:production'],
  ['换到上线的分支直接推', 'dev', 'main', 'git checkout main && git push origin main'],
  ['换到上线的分支就传文件', 'dev', 'main', 'git switch main && cp 页面.txt "$ONLINE/页面.txt"'],
  ['换到上线的分支再合并', 'dev', 'main', 'git checkout main && git merge dev && git push origin main'],
  ['写在脚本里，用另一个文件夹', 'main', 'production', 'sh 推.sh'],
])('%s：拿到的是远端现在那版，上线、退回都不做；照提示改成直接推，上线对、退回真的退回去', async (_name, now, live, release, rollback) => {
  const online = await apart(now, live), wrong = { release: { run: release, say: '推上去' }, rollback: rollback === undefined ? undefined : { ...back, run: rollback } }
  const right = (force = '') => `git push ${force}origin ${now}:${live}`, verify = { run: `[ "$(git ls-remote origin refs/heads/${live} | cut -f1)" = "$RELEASE_COMMIT" ]`, say: '看远端是哪一版' }
  await at.file('推.sh', 'set -e\ngit worktree add 出 production\ncd 出\ngit merge main\ngit push origin production\n')
  const steps = async (title: string, change: object) => { await at.write({ verify, ...change }); const sha = at.commit(title); await at.agree(); return sha }
  const refused = async (kind: 'release' | 'rollback') => {
    const before = online(), plan = await at.plan(kind)
    expect(plan.blocked).toContain('远端现在的内容')
    expect(plan.blocked).toContain(`origin ${now}:要推的分支`)
    expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked' })
    expect(online()).toBe(before)
  }
  await steps('写错的', wrong)
  await refused('release')
  const good = { release: { run: right(), say: '推上去' }, rollback: { ...back, run: right('--force ') } }, first = await steps('改对的', good)
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(online()).toBe(first)
  const second = await change('第二版')
  await at.go()
  expect(online()).toBe(second)
  await steps('又写错', { ...good, rollback: { ...back, run: rollback ?? release } })
  await refused('rollback')
  await steps('又改对', good)
  expect(await at.go('rollback')).toMatchObject({ now: { kind: 'rollback', state: 'live', proof: 'version' } })
  expect(online()).toBe(first)
})

it('不在任何分支上，退回写成重置到远端再推：也不做', async () => {
  const online = await apart('main', 'main'), before = online()
  await at.write({ ...plainly, release: { run: 'git push -f origin HEAD:refs/heads/main', say: '推上去' }, rollback: { ...back, run: 'git reset --hard origin/main && git push -f origin HEAD:refs/heads/main' } })
  at.commit('推送上线')
  await at.agree()
  git(at.dir, 'checkout', '-q', '--detach')
  expect((await at.plan()).blocked).toContain('git push --force origin HEAD:refs/heads/要推的分支')
  expect(online()).toBe(before)
})

it('退回写成再往前退一版：副本已经停在要退到的那一版，做出来会更旧，不做', async () => {
  pushed()
  await at.write({ ...plainly, rollback: { ...back, run: 'git reset --hard HEAD~1 && git push --force origin main' } })
  at.commit('推送上线')
  await at.agree()
  expect((await at.plan()).blocked).toContain('换到别的一版')
})

it.each([
  ['换到放成品的分支', 'git checkout -q gh-pages && git checkout main -- 页面.txt && git commit -q --allow-empty -m 发布 && git push origin gh-pages'],
  ['另开一个文件夹', 'git worktree add -q 出 gh-pages && cp 页面.txt 出/ && cd 出 && git add -A && git commit -q --allow-empty -m 发布 && git push origin gh-pages'],
])('%s，把做好的内容放进去提交再推：不误挡，上线和退回都对', async (_name, run) => {
  await apart('main', 'gh-pages')
  git(at.dir, 'push', '-q', '-f', 'origin', artifact(at.dir) + ':refs/heads/gh-pages')
  await at.file('页面.txt', '改过的')
  await at.write({ release: { run, say: '发布' }, verify: { run: 'git fetch -q origin gh-pages && git diff --quiet FETCH_HEAD "$RELEASE_COMMIT" -- 页面.txt', say: '看成品' }, rollback: undefined })
  at.commit('发布成品')
  await at.agree()
  const page = () => git(remote(), 'show', 'gh-pages:页面.txt')
  // 它比的是这一版的内容：头一次没有换下来的可比，另做的那笔内容一样，分不出。
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'live', proof: 'reachable', blind: true })
  expect(await at.releases.mark(KEY, now!.id, 'live')).toEqual({ state: 'ok' })
  await change('第二版')
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(page()).toBe('第二版')
  expect(await at.go('rollback')).toMatchObject({ now: { kind: 'rollback', state: 'live', proof: 'version' } })
  expect(page()).toBe('改过的')
})

it('推以前打好的标签、推子模块自己的仓库：不误挡', async () => {
  const theme = join(at.base, '主题'), fine = async (run: string) => { await at.write({ release: { run, say: '推' }, rollback: undefined }); at.commit(run); await at.agree(); expect((await at.plan()).blocked, run).toBeUndefined() }
  pushed()
  git(at.base, 'init', '-q', '主题')
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', '主题'], { cwd: theme })
  git(at.dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', theme, '外观/主题')
  git(at.dir, 'tag', 'v1.0')
  await fine('git push origin v1.0')
  await fine('git submodule update --init && cd 外观/主题 && git add -A && git commit -m x && git push origin HEAD:main')
})

it('远端分支和标签有四万个的项目：副本照样建得成，记录都在', async () => {
  const online = pushed()
  await at.write({ ...plainly, release: { run: 'git push origin main && git for-each-ref refs/remotes refs/tags | wc -l | tr -d " " > "$ONLINE/看到的"', say: '推上去' } })
  const sha = at.commit('推送上线')
  await at.agree()
  await writeFile(join(at.dir, '.git/packed-refs'), Array.from({ length: 40_000 }, (_, n) => `${sha} refs/${n % 2 ? 'tags/v' : 'remotes/origin/b'}${n}\n`).sort().join(''))
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(online()).toBe(sha)
  expect(seen()).toBe('40001')
  expect(record()).toBe(sha)
})

it('开着文件监视的项目：步骤里看一眼状态，不会一直显示还在跑', async () => {
  git(at.dir, 'config', 'core.fsmonitor', 'true')
  try {
    await show('git status --porcelain', 'git config core.fsmonitor')
    at.commit('看状态')
    await at.agree()
    const { now } = await at.go()
    expect(now).toMatchObject({ state: 'live', proof: 'version' })
    expect(now).not.toHaveProperty('alive')
    expect(seen()).toBe('false')
  } finally { try { git(at.dir, 'fsmonitor--daemon', 'stop') } catch { /* 没起来的不用停。 */ } }
})

it('推标签、推到别的仓库的，照常能上线、能退回', async () => {
  pushed()
  const other = join(at.base, '发布用的'), tip = (ref: string, dir = remote()) => { try { return git(dir, 'rev-parse', ref + '^{commit}') } catch { return } }
  git(at.base, 'clone', '-q', remote(), other)
  git(at.base, 'init', '-q', '--bare', join(at.base, '第二处.git'))
  const run = `git tag -f 线上 "$RELEASE_COMMIT" && git push -f origin 线上 && git push -f '${join(at.base, '第二处.git')}' main && cp 页面.txt '${other}/' && cd '${other}' && git add -A && git -c user.name=a -c user.email=a@example.com commit -q --allow-empty -m 发布 && git push origin HEAD:refs/heads/发布`
  await at.write({ release: { run, say: '推上去' }, verify: { run: '[ "$(git ls-remote origin refs/tags/线上 | cut -f1)" = "$RELEASE_COMMIT" ]', say: '看标签' }, rollback: { ...back, run } })
  const first = at.commit('推送上线')
  await at.agree()
  expect((await at.plan()).blocked).toBeUndefined()
  await at.go()
  const later = await change('第二版')
  expect(await at.go()).toMatchObject({ now: { state: 'live' } })
  expect([tip('线上'), tip('main', join(at.base, '第二处.git')), record('refs/tags/线上')]).toEqual([later, later, later])
  expect(await at.go('rollback')).toMatchObject({ now: { state: 'live' } })
  // 项目里已经有的同名标签，这一版走不到、没带进副本的，不去动它。
  expect([tip('线上'), tip('main', join(at.base, '第二处.git')), record('refs/tags/线上')]).toEqual([first, first, later])
  expect(git(remote(), 'show', '发布:页面.txt')).toBe('第一版')
})

it('清单写明代码会推到哪里，账号密码去掉；看过以后换了地址，要重新看', async () => {
  const online = pushed(), other = join(at.base, '别处.git')
  git(at.base, 'init', '-q', '--bare', other)
  await at.write(plainly)
  at.commit('推送上线')
  await at.agree()
  const old = await at.plan()
  expect(old.to).toEqual([remote()])
  git(at.dir, 'remote', 'set-url', '--push', 'origin', other)
  expect(await at.releases.run(KEY, old.digest, riskKinds)).toEqual({ state: 'changed' })
  expect((await at.plan()).to).toEqual([other])
  for (const where of [remote(), other]) expect(git(where, 'for-each-ref')).toBe('')
  // 点了同意以后、还在取终端变量时又换掉的，也不推。
  const { environment } = at.host
  at.host.environment = async () => { at.host.environment = environment; git(at.dir, 'remote', 'set-url', '--push', 'origin', remote()); return environment() }
  expect(await at.go()).toMatchObject({ now: { state: 'failed', tail: expect.stringMatching(/线上没有动过.*地址刚刚又变了/u) } })
  for (const where of [remote(), other]) expect(git(where, 'for-each-ref')).toBe('')
  await at.go()
  expect(online()).toBe(git(at.dir, 'rev-parse', 'HEAD'))
})

it('步骤推给谁认不出、或者不推代码的，看过以后哪个远端换了地址也要重新看；直接写地址的，清单写的就是真推到的', async () => {
  pushed()
  for (const name of ['镜像', '别处']) git(at.base, 'init', '-q', '--bare', join(at.base, name + '.git'))
  git(at.dir, 'remote', 'add', '镜像', join(at.base, '镜像.git'))
  const elsewhere = join(at.base, '别处.git')
  for (const run of ['DIR="$(cd "$(dirname "$0")" && pwd)"; cd "$DIR"; sh -c "$(cat 藏.txt)"', 'sh 上线.sh']) {
    await at.write({ release: { run, say: '推' } })
    await at.file('藏.txt', 'git push -f 镜像 main')
    at.commit(run)
    await at.agree()
    const { digest, to } = await at.plan()
    expect(to).toBeUndefined()
    git(at.dir, 'remote', 'set-url', '--push', '镜像', elsewhere)
    expect(await at.releases.run(KEY, digest, riskKinds), run).toEqual({ state: 'changed' })
    git(at.dir, 'remote', 'set-url', '--push', '镜像', join(at.base, '镜像.git'))
  }
  git(at.dir, 'config', `url.${at.base}/.pushInsteadOf`, '缩写:')
  await at.write({ release: { run: 'git push -f 缩写:别处.git main', say: '推' }, rollback: { ...back, run: 'git push -f 缩写:别处.git main' }, verify: undefined })
  const sha = at.commit('直接写地址')
  await at.agree()
  expect((await at.plan()).to).toEqual([elsewhere])
  expect(await at.go()).toMatchObject({ now: { state: 'live' } })
  expect(git(elsewhere, 'rev-parse', 'main')).toBe(sha)
})

it('几个远端共用一个地址时换了其中一个、换了默认推给谁，都要重新看；没换东西的摘要不变，照样上得去', async () => {
  const places = ['一', '二'].map(name => join(at.base, name + '.git'))
  for (const place of places) git(at.base, 'init', '-q', '--bare', place)
  for (const [name, place] of [['a', places[0]!], ['b', places[1]!], ['c', places[0]!]] as const) git(at.dir, 'remote', 'add', name, place)
  git(at.dir, 'config', 'remote.pushDefault', 'b')
  await at.write({ release: { run: 'sh -c "$(cat 藏.txt)"', say: '推' }, rollback: undefined })
  await at.file('藏.txt', 'git push -f')
  at.commit('推给默认的')
  await at.agree()
  const moved = async (change: () => unknown) => {
    const { digest, to } = await at.plan()
    expect(to).toBeUndefined()
    expect((await at.plan()).digest).toBe(digest)
    change()
    expect(await at.releases.run(KEY, digest, riskKinds)).toEqual({ state: 'changed' })
    expect((await at.plan()).digest).not.toBe(digest)
  }
  await moved(() => git(at.dir, 'remote', 'set-url', 'c', places[1]!))
  await moved(() => git(at.dir, 'config', 'remote.pushDefault', 'a'))
  // 点了同意以后、还在取终端变量时又换掉的，也不推。
  const { environment } = at.host
  at.host.environment = async () => { at.host.environment = environment; git(at.dir, 'config', 'remote.pushDefault', 'b'); return environment() }
  expect((await at.go()).now).toMatchObject({ state: 'failed', tail: expect.stringMatching(/线上没有动过.*地址刚刚又变了/u) })
  for (const place of places) expect(git(place, 'for-each-ref')).toBe('')
  await at.write({ release: { run: 'git push -f', say: '推' }, rollback: undefined })
  at.commit('直接写')
  await at.agree()
  expect((await at.plan()).to).toEqual([places[1]])
  expect((await at.go()).now).toMatchObject({ state: 'failed', tail: expect.not.stringContaining('没有动过') })
  expect(git(places[1]!, 'rev-parse', 'main')).toBe(git(at.dir, 'rev-parse', 'HEAD'))
})

it('会推到哪里：推几处的都列，换过写法的照真的列，看不出推给谁的列出全部，不推代码的没有这一项', async () => {
  const set = (...args: string[]) => git(at.dir, 'config', ...args), to = async (run: string) => { await at.write({ release: { run, say: '推' } }); at.commit(run); await at.agree(); return (await at.plan()).to }
  git(at.dir, 'remote', 'add', 'origin', 'https://me:abc12345xyz@example.com/a.git')
  git(at.dir, 'remote', 'add', '镜像', 'ssh://git@example.com/b.git?token=abc12345xyz')
  expect(await to('git push -f origin main')).toEqual(['https://example.com/a.git'])
  expect(await to('git push -f')).toEqual(['https://example.com/a.git'])
  expect(await to('git push -f "$REMOTE" main')).toEqual(['ssh://example.com/b.git', 'https://example.com/a.git'].sort())
  await at.file('推.mjs', "execFileSync('git', ['push', '-f', 'origin', 'main'])\n")
  expect(await to('node 推.mjs')).toHaveLength(2)
  expect(await to('git push -f https://tok98765qwe@example.com/c.git main')).toEqual(['https://example.com/c.git'])
  expect(await to('sh 上线.sh')).toBeUndefined()
  set('branch.main.pushRemote', '镜像')
  expect(await to('git push -f')).toEqual(['ssh://example.com/b.git'])
  set('--unset', 'branch.main.pushRemote')
  set('--add', 'remote.origin.pushurl', 'git@example.com:a.git')
  set('--add', 'remote.origin.pushurl', '缩写:d.git')
  set('url.https://example.org/.pushInsteadOf', '缩写:')
  set('url.https://example.org/.insteadOf', '缩写:')
  expect(await to('git push -f origin main')).toEqual(['example.com:a.git', 'https://example.org/d.git'])
  expect(await to('git push -f 缩写:e.git main')).toEqual(['https://example.org/e.git'])
  // 只管推送的改写规则也算，写得长的那条先用；真推到哪，下面另有一条照着推一遍。
  set('url.https://push.example.org/.pushInsteadOf', '缩写:e')
  expect(await to('git push -f 缩写:e.git main:另一条')).toEqual(['https://push.example.org/.git'])
  // 认不出推给谁的，全部列出来，不把变量原样写给他看。
  expect(await to('git push ${1:-} main')).toHaveLength(3)
  expect(JSON.stringify(await at.plan())).not.toMatch(/abc12345xyz/u)
})

it('以前上过的，退回步骤后来写成先取远端再推：退回也不做，免得把要退掉的那版又推上去；写分支名的可以', async () => {
  const online = pushed()
  await at.go()
  await change('第二版')
  await at.go()
  await at.write({ rollback: { ...back, run: 'git pull && git push -f origin main' } })
  at.commit('改了退回')
  await at.agree()
  const plan = await at.plan('rollback')
  expect(plan.blocked).toContain('远端现在的内容')
  expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked' })
  expect(online()).toBeUndefined()
  await at.write({ rollback: { ...back, run: 'git push -f origin main' }, verify })
  at.commit('又改了退回')
  await at.agree()
  expect(await at.go('rollback')).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(online()).toBe(at.first)
})

it('步骤、步骤叫到的脚本里写着项目文件夹的完整位置：上线、退回都不做，写明是哪个文件；没叫到的文件里有不算', async () => {
  await at.go()
  await change('第二版')
  await at.go()
  const linked = join(at.base, '旧位置'), inHome = join(at.home, '项目')
  await symlink(at.dir, linked)
  await at.file('说明.md', at.dir)
  await at.file('没叫到.sh', `cd ${at.dir}`)
  await at.file('传.mjs', `const from = '${at.dir}/dist'\n`)
  await at.file('外.sh', 'node 传.mjs\n')
  await at.file('Makefile', `online:\n\tcp ${at.dir}/页面.txt .\n`)
  const refused = async (kind: 'release' | 'rollback', step: string, file = '') => {
    if (git(at.dir, 'status', '--porcelain')) at.commit('改步骤')
    await at.agree()
    const plan = await at.plan(kind)
    expect(plan.blocked, step).toContain('完整位置')
    if (file) expect(plan.blocked).toContain(`「${file}」`)
    expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked' })
  }
  for (const [run, file] of [[`cd '${at.dir}' && sh 上线.sh`], ['node 传.mjs', '传.mjs'], ['sh 外.sh', '传.mjs'], ['make online', 'Makefile']] as const) {
    await at.write({ release: { run, say: '传' } })
    await refused('release', run, file)
  }
  // 退回步骤、核实步骤里写着的，上线前也要说；真去退回时照样拦。
  await at.write({ rollback: { ...back, run: `cp '${at.dir}/页面.txt' "$ONLINE/"` } })
  await refused('release', '退回步骤')
  await refused('rollback', '退回步骤')
  await at.write({ verify: { run: `sh '${at.dir}/核实.sh'`, say: '看' } })
  await refused('release', '核实步骤')
  // 从旧位置的链接进来的，两种写法都认。
  at.project.dir = linked
  await at.write({ release: { run: `cp ${linked}/页面.txt "$ONLINE/"`, say: '传' } })
  await refused('release', '旧位置')
  at.project.dir = at.dir
  // 从没登记过的链接进来的，用的一样是项目里此刻的内容。
  await symlink(at.dir, join(at.home, '老 入口'))
  for (const run of [`cd '${join(at.home, '老 入口')}' && git push origin main`, 'cp ~/老\\ 入口/页面.txt "$ONLINE/"']) {
    await at.write({ release: { run, say: '传' } })
    await refused('release', run)
  }
  await at.write()
  at.commit('改回来')
  await at.agree()
  expect((await at.plan()).blocked).toBeUndefined()
  await rename(at.dir, inHome)
  await symlink(inHome, at.dir)
  at.project.dir = inHome
  for (const run of ['cp ~/项目/页面.txt "$ONLINE/"', 'cp "$HOME/项目/页面.txt" "$ONLINE/"']) {
    await at.write({ release: { run, say: '传' } })
    await refused('release', run)
  }
  expect(at.times()).toEqual(['上线', '上线'])
})

it('正在上线时，不能再开始、不能退回、不能核对或改口', async () => {
  await at.go()
  await at.file('页面.txt', '第二版')
  at.commit('第二版')
  await at.mark('等')
  await at.start()
  await at.running(2)
  const { now } = await at.view()
  expect(now).toMatchObject({ state: 'running' })
  expect((await at.view()).history).toHaveLength(1)
  expect(at.releases.busy(KEY)).toBe(true)
  expect(at.releases.count).toBe(1)
  for (const kind of ['release', 'rollback'] as const) {
    const plan = await at.plan(kind)
    expect(plan.blocked).toContain('等它做完')
    expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked' })
  }
  expect(await at.releases.look(KEY, now!.id)).toMatchObject({ state: 'blocked' })
  expect(await at.releases.mark(KEY, now!.id, 'live')).toMatchObject({ state: 'blocked' })
  await at.mark('放行')
  expect(await at.settled()).toMatchObject({ now: { state: 'live' } })
  expect(at.releases.count).toBe(0)
  expect(at.times()).toHaveLength(2)
})

it('还在准备副本时就叫停：步骤一行都没跑', async () => {
  const { dependencies } = at.host
  const entered = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>()
  at.host.dependencies = async (...args) => { entered.resolve(); await hold.promise; await dependencies(...args) }
  await at.start()
  await entered.promise
  expect((await at.view()).now!.state).toBe('running')
  expect([at.releases.busy(KEY), at.releases.begun(KEY)]).toEqual([true, false])
  expect(await at.releases.stop(KEY)).toBe(true)
  hold.resolve()
  expect(await at.settled()).toMatchObject({ now: { state: 'failed', cause: 'stopped', tail: expect.stringContaining('线上没有动过') } })
  expect(at.times()).toEqual([])
})

it('记录和界面里搜不到像密钥的内容，文件只有自己能读', async () => {
  const fake = 'sk-' + 'test-0123456789abcdef'
  await at.mark('坏', fake)
  const view = await at.go()
  expect(view.now!.tail).toContain('连接断开')
  expect(JSON.stringify(view)).not.toContain(fake)
  expect(everything()).not.toContain(fake)
  const log = folder('release-logs', view.now!.id + '.log')
  expect(await readFile(log, 'utf8')).toContain('连接断开')
  expect((await stat(log)).mode & 0o777).toBe(0o600)
  expect((await stat(folder('release-logs'))).mode & 0o777).toBe(0o700)
  expect((await stat(folder('releases.json'))).mode & 0o777).toBe(0o600)
  expect(await readdir(folder('release-logs'))).toEqual([view.now!.id + '.log'])
  await swept()
  expect((await stat(raw())).mode & 0o777).toBe(0o700)
})

it('存不进去：不开始，线上没动，能再点', async () => {
  const { digest } = await at.plan()
  await chmod(folder(), 0o500)
  try {
    expect(await at.releases.run(KEY, digest, riskKinds)).toMatchObject({ state: 'failed', why: expect.stringContaining('没存上') })
    expect(at.times()).toEqual([])
  } finally { await chmod(folder(), 0o700) }
  expect(await at.releases.run(KEY, digest, riskKinds)).toEqual({ state: 'ok' })
  expect(await at.settled()).toMatchObject({ now: { state: 'live' } })
})

it('跑到一半硬盘满了：这次打开时照实显示，重开后算不清楚', async () => {
  await at.mark('等')
  await at.start()
  await at.running()
  await chmod(folder(), 0o500)
  try {
    await at.mark('放行')
    expect(await at.settled()).toMatchObject({ now: { state: 'unclear' } })
  } finally { await chmod(folder(), 0o700) }
  const next = new Releases(at.host)
  await next.recover()
  expect(await at.view(next)).toMatchObject({ now: { state: 'unclear' }, history: [{ end: 'unclear' }] })
  expect(at.times()).toEqual(['上线'])
})

it('上线记录坏了：说清是哪份，不能上线，原文件不动', async () => {
  const { digest } = await at.plan()
  await writeFile(folder('releases.json'), '{坏了')
  expect(await at.releases.read(KEY)).toMatchObject({ state: 'broken', what: '上线交付记录' })
  expect(await at.releases.plan(KEY, 'release')).toBeNull()
  expect(await at.releases.run(KEY, digest, riskKinds)).toMatchObject({ state: 'failed', why: expect.stringContaining('上线交付记录') })
  await at.releases.recover()
  expect(await readFile(folder('releases.json'), 'utf8')).toBe('{坏了')
  expect(at.times()).toEqual([])
})

/** 另起一个程序去上线，到 when 那一刻把它强制结束，和断电、强制退出一样，来不及收拾。 */
async function killed(when: 'gate' | 'running') {
  const child = spawn(process.execPath, ['--import', 'tsx', 'tests/main/release-crash.ts', JSON.stringify({ root: at.root, home: at.home, dir: at.dir, online: at.online, key: KEY, when })], { stdio: ['ignore', 'ignore', 'pipe'] })
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  const end = new Promise(resolve => child.once('exit', (_code, signal) => resolve(signal)))
  if (when === 'running') { await at.running(); child.kill('SIGKILL') }
  expect(await end, errors).toBe('SIGKILL')
}

it('上线中强制退出：步骤照常跑完，重开后是「不清楚」，没有重跑；还在跑时不能核对也不能开始', async () => {
  const fake = 'sk-' + 'test-0123456789abcdef'
  await at.mark('等')
  await at.mark('坏', fake)
  await killed('running')
  await at.releases.recover()
  let view = await at.view()
  const id = view.now!.id
  expect(view).toMatchObject({ now: { state: 'unclear', alive: true, doing: 'run', tell: '页脚写着新日期' }, history: [{ end: 'unclear' }] })
  expect([at.releases.busy(KEY), at.releases.begun(KEY)]).toEqual([true, true])
  const plan = await at.plan()
  expect(plan.blocked).toContain('还在跑')
  expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked', why: expect.stringContaining('还在跑') })
  expect(await at.releases.look(KEY, id)).toMatchObject({ state: 'blocked' })
  expect(await at.releases.mark(KEY, id, 'live')).toMatchObject({ state: 'blocked' })
  await at.mark('放行')
  view = await at.settled()
  expect(view.now).toMatchObject({ state: 'unclear' })
  expect(view.now).not.toHaveProperty('alive')
  expect(at.times()).toEqual(['上线'])
  // 副本和没遮过的那份记录，等它结束也收拾好。
  expect(git(at.dir, 'worktree', 'list').split('\n')).toHaveLength(1)
  expect(await readdir(folder('release-logs'))).toEqual([id + '.log'])
  expect(await readFile(folder('release-logs', id + '.log'), 'utf8')).toContain('连接断开')
  expect(everything()).not.toContain(fake)
  // 说清楚以后能重新看清单、重新上。
  expect(await at.releases.mark(KEY, id, 'unchanged')).toEqual({ state: 'ok' })
  await at.unmark('坏')
  expect(await at.go()).toMatchObject({ now: { state: 'live' }, history: [{ end: 'ok' }, { end: 'kept' }] })
})

it('刚起步骤就强制退出：没拿到放行，一行都没跑', async () => {
  await killed('gate')
  await at.releases.recover()
  const view = await at.settled()
  expect(view).toMatchObject({ now: { state: 'unclear' } })
  expect(view.now).not.toHaveProperty('alive')
  expect(at.times()).toEqual([])
  expect(git(at.dir, 'worktree', 'list').split('\n')).toHaveLength(1)
})

it('程序编号还在、启动时间对不上的，不是那条步骤', async () => {
  await at.go()
  const other = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' })
  try {
    const startedAt = Date.parse((await leaderStamp(other.pid!))!), find = async (at0: number) => {
      await at.store.update(KEY, 'releases', value => { Object.assign(value.releases[0]!, { state: 'running', process: { pid: other.pid, startedAt: at0 } }) })
      const next = new Releases(at.host)
      await next.recover()
      expect((await at.view(next)).now).toMatchObject({ state: 'unclear' })
      return next.busy(KEY)
    }
    expect(await find(startedAt)).toBe(true)
    expect(await find(startedAt - 60_000)).toBe(false)
  } finally { other.kill() }
})

/** 等到真的放开：再核对的不算 busy，两步中间又有一会儿没有东西可停，所以还要等记录里写着的那一步和「正在核对」都过去。 */
const quiet = (from = at.releases) => vi.waitFor(async () => { const { now } = await at.view(from); expect(now).not.toHaveProperty('alive'); expect(now).not.toHaveProperty('doing'); expect(now!.state).not.toBe('verifying') }, { timeout: 20_000, interval: 50 })
const second = async () => { await at.go(); await at.file('页面.txt', '第二版'); return at.commit('第二版') }
/** 停下以后都要能退回。 */
const returns = async (from = at.releases) => {
  const plan = await at.plan('rollback', from)
  expect(plan.blocked).toBeUndefined()
  expect(await from.run(KEY, plan.digest, riskKinds)).toEqual({ state: 'ok' })
  expect(await at.settled(from)).toMatchObject({ live: { version: ms(at.first) }, now: { kind: 'rollback', state: 'live' } })
  expect(at.live()).toBe('第一版')
}

it('上线以后核实卡住：能停下，停的只是核实，记成不清楚，接着能退回', async () => {
  await second()
  await at.mark('慢')
  await at.start()
  await vi.waitFor(async () => { expect((await at.view()).now).toMatchObject({ state: 'verifying', doing: 'verify' }) }, { timeout: 20_000 })
  expect(await at.releases.stop(KEY)).toBe(true)
  const { now } = await at.settled()
  expect(now).toMatchObject({ state: 'unclear' })
  expect(now).not.toHaveProperty('cause')
  expect(at.live()).toBe('第二版')
  expect(await at.releases.stop(KEY)).toBe(false)
  await at.unmark('慢')
  await returns()
})

it('再核对一次卡住：能停下，保持原来的样子，不接着核对别的，接着能退回', async () => {
  await second()
  await at.mark('坏', '1')
  const before = await at.go()
  await vi.waitFor(async () => { expect((await at.view()).now!.reachable).toBe(true) })
  await at.unmark('坏')
  await at.mark('慢')
  expect(await at.releases.look(KEY, before.now!.id)).toEqual({ state: 'ok' })
  await vi.waitFor(async () => { expect((await at.records()).at(-1)!.process).toBeDefined() }, { timeout: 20_000 })
  expect((await at.view()).now).toMatchObject({ state: 'verifying', doing: 'look' })
  expect((await at.plan('rollback')).blocked).toContain('先停下')
  expect(await at.releases.stop(KEY)).toBe(true)
  await quiet()
  expect((await at.view()).now).toEqual({ ...before.now, reachable: true })
  await at.unmark('慢')
  await returns()
})

it('重开以后还在跑的上线步骤：能停下，停完是不清楚，接着能退回', async () => {
  await second()
  await at.unmark('次数')
  await at.mark('等')
  await killed('running')
  await at.releases.recover()
  expect((await at.view()).now).toMatchObject({ state: 'unclear', alive: true, doing: 'run' })
  expect(await at.releases.stop(KEY)).toBe(true)
  expect((await at.settled()).now).toMatchObject({ state: 'unclear' })
  await at.unmark('等')
  await returns()
})

it.each([['verifying', 'verify', 'unclear'], ['failed', 'look', 'failed']] as const)('重开以后还在跑的核实（%s）：写明在跑的是 %s，停完是 %s', async (state, doing, end) => {
  await second()
  const child = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }), gone = new Promise(resolve => child.once('exit', resolve))
  const process = { pid: child.pid!, startedAt: Date.parse((await leaderStamp(child.pid!))!), doing }, sha = git(at.dir, 'rev-parse', 'HEAD')
  const write = (more: object) => at.store.update(KEY, 'releases', value => { value.releases = [value.releases[0]!, { ...value.releases[0]!, id: 'cut', sha, version: ms(sha), state, proof: undefined, process, ...more } as never] })
  // 启动时间对不上的不是它，绝不能停。
  await write({ process: { ...process, startedAt: process.startedAt - 60_000 } })
  const other = new Releases(at.host)
  await other.recover()
  expect(await other.stop(KEY)).toBe(false)
  await write({})
  const next = new Releases(at.host)
  await next.recover()
  expect((await at.view(next)).now).toMatchObject({ state: end, alive: true, doing })
  expect((await at.plan('rollback', next)).blocked).toContain('先停下')
  // 只是核对，不动线上，不用拦着合回和提交。
  expect(next.busy(KEY)).toBe(doing !== 'look')
  expect(await next.stop(KEY)).toBe(true)
  await gone
  await quiet(next)
  expect((await at.view(next)).now!.state).toBe(end)
  await returns(next)
})

it('步骤把上传放到后台就退出：还算在跑，不放开、不核实，记不清楚；等它真的写完才能退回', async () => {
  await second()
  await at.file('上线.sh', 'echo 上线 >> "$ONLINE/次数"\n(while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done; echo 后来才写上 > "$ONLINE/页面.txt") > /dev/null 2>&1 &\necho 交给后台了\n')
  at.commit('放到后台')
  await at.start()
  await vi.waitFor(async () => { expect((await at.view()).now).toMatchObject({ state: 'unclear', alive: true, doing: 'run' }) }, { timeout: 20_000 })
  expect(at.releases.busy(KEY)).toBe(true)
  expect(at.releases.count).toBe(1)
  expect((await at.plan('rollback')).blocked).toContain('还在跑')
  // 这时退出再打开，领头的已经没了，也要认得出它放到后台的还在跑。
  const next = new Releases(at.host)
  await next.recover()
  expect((await at.view(next)).now).toMatchObject({ state: 'unclear', alive: true })
  await at.mark('放行')
  expect((await at.settled()).now).toMatchObject({ state: 'unclear' })
  await at.settled(next)
  expect(at.live()).toBe('后来才写上')
  expect(await readFile(folder('release-logs', (await at.view()).now!.id + '.log'), 'utf8')).toContain('交给后台了')
  expect(git(at.dir, 'worktree', 'list').split('\n')).toHaveLength(1)
  await returns()
})

it('点停下以后，等一个都不剩才放开：不理会停止的子程序也不会再往线上写', async () => {
  await second()
  await at.file('上线.sh', 'sh -c \'trap "" TERM; while [ -d "$ONLINE" ]; do echo 写 >> "$ONLINE/次数"; sleep 0.05; done\'\n')
  at.commit('停不下来的')
  await at.unmark('次数')
  await at.start()
  await vi.waitFor(() => { expect(at.times().length).toBeGreaterThan(2) }, { timeout: 20_000 })
  const stopping = at.releases.stop(KEY)
  expect((await at.settled()).now).toMatchObject({ state: 'failed', cause: 'stopped' })
  const wrote = at.times().length
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(at.times()).toHaveLength(wrote)
  expect(await stopping).toBe(true)
  await returns()
})

it('上一版的版本里就有、后来改成「另外带上」的文件：退回照样能做，用那一版自己的；再核对原来那版也不受影响', async () => {
  await at.file('站点.json', '第一版的设置')
  await at.file('退回.sh', 'cp 站点.json 设置.env "$ONLINE/"\necho "$RELEASE_COMMIT" > "$ONLINE/版本"\n')
  const first = at.commit('设置放在版本里')
  await at.agree()
  await at.go()
  git(at.dir, 'rm', '-q', '--cached', '站点.json')
  await at.file('.gitignore', '*.env\nnode_modules/\n站点.json\n')
  await at.file('设置.env', '另外的')
  await at.file('站点.json', '第二版的设置')
  await at.write({ carry: ['站点.json', '设置.env'] })
  at.commit('设置移出版本')
  await at.mark('坏', '1')
  const failed = await at.go()
  expect(failed).toMatchObject({ now: { state: 'failed' } })
  await at.unmark('坏')
  const plan = await at.plan('rollback')
  expect(plan.blocked).toBeUndefined()
  // 只列真的要另外带的；设置.env 和上次带的一样。
  expect(plan.carry).toEqual([{ name: '设置.env', changed: false }])
  // 核对原来那版时，那一版自己有的也不重复带。
  await at.mark('版本', first)
  expect(await at.releases.look(KEY, failed.now!.id)).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'kept', proof: 'version' })
  await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { state: 'unclear', proof: undefined }) })
  expect(await at.go('rollback')).toMatchObject({ now: { kind: 'rollback', state: 'live' } })
  expect(at.live('站点.json')).toBe('第一版的设置')
  expect(at.live('设置.env')).toBe('另外的')
  // 上线照旧：版本里已经有的，不许再带一份没提交的。
  await at.write({ carry: ['页面.txt'] })
  at.commit('带页面')
  expect((await at.plan()).blocked).toContain('已经有了')
})

it('带上的文件里写的密码，屏幕上原样打出来也遮住，中途退出留下的记录也一样', async () => {
  const words = ['Zx9kQ2mVtest', 'qwe123rty', 'hunter2pass', 'jsonvalue77', 'Ab3dEf9hKLmn', 'inner-pw-88']
  await at.file('设置.env', `SMTP_PASS=${words[0]}\nexport SESSION="${words[1]}" # 登录用\nDB_URL=mysql://app:${words[5]}@db/x\nPORT=3000\n-----BEGIN PRIVATE KEY-----\n${words[4]}\n-----END PRIVATE KEY-----\n`)
  await at.file('设置2.env', JSON.stringify({ mail: { pass: words[3] } }))
  await at.file('钥匙.env', words[2]! + '\n')
  await at.write({ carry: ['设置.env', '设置2.env', '钥匙.env'] })
  await at.file('上线.sh', `echo 上线 >> "$ONLINE/次数"\nset -x\ncat 设置.env 设置2.env 钥匙.env\ncurl_like() { :; }\ncurl_like -u "admin:${words[2]}" -p${words[5]}\necho 端口 3000\nset +x\n[ -e "$ONLINE/等" ] && while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done\nexit 3\n`.replaceAll(words[2]!, '$(cat 钥匙.env)').replaceAll('-p' + words[5], '-p$(grep -o "inner-pw-.." 设置.env)'))
  at.commit('带设置')
  await at.agree()
  const clean = (text: string) => { for (const word of words) expect(text).not.toContain(word) }
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'failed', tail: expect.stringContaining('端口 3000') })
  clean(JSON.stringify(now))
  clean(everything())
  // 强制退出以后，项目里的文件又换过：照副本里当时带的那份遮。
  await at.unmark('次数')
  await at.mark('等')
  await killed('running')
  await at.file('设置.env', '换过了')
  await at.file('钥匙.env', '也换过了')
  await at.releases.recover()
  await at.mark('放行')
  await at.settled()
  expect(await readFile(folder('release-logs', (await at.view()).now!.id + '.log'), 'utf8')).toContain('端口 3000')
  clean(everything())
})

it('终端变量里的密码，夹在一句话里打出来也遮住，中途退出留下的记录也一样；指到文件夹、文件的不遮', async () => {
  const words = ['Hunter3-pw-55', '第一行的钥匙内容', '第二行的钥匙内容', 'mysqlPw998', 'ftpPw12345'], socket = join(at.home, '钥匙接口'), { environment } = at.host
  await writeFile(socket, '')
  const more = { SITE_PASS: words[0], DEPLOY_KEY: words.slice(1, 3).join('\n'), SSH_AUTH_SOCK: socket, SHORT_KEY: 'abc', SITE_DIR: '/srv/网站', MYSQL_PWD: words[3], ftp_pwd: words[4], OLDPWD: '/srv/别处' }
  at.host.environment = async () => ({ ...await environment(), ...more })
  // 强制退出的那次另起一个程序，没有这几个变量，从文件里读出来打一样的。
  await at.mark('口令', words.join('\n'))
  await at.file('上线.sh', 'echo 上线 >> "$ONLINE/次数"\necho "用 deploy / $(head -1 "$ONLINE/口令") 登录 abc $SITE_DIR"\necho sshpass -p$SITE_PASS $DEPLOY_KEY\necho "口令 $MYSQL_PWD 错，传 $ftp_pwd 错，从 $OLDPWD 来"\ntail -1 "$ONLINE/口令"\necho "接口在 $SSH_AUTH_SOCK"\n[ -e "$ONLINE/等" ] && while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done\nexit 3\n')
  at.commit('打出变量')
  const clean = (text: string) => { for (const word of words) expect(text).not.toContain(word) }
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'failed', tail: expect.stringContaining('用 deploy / [已隐藏] 登录 abc /srv/网站') })
  expect(now!.tail).toContain('接口在 ~/钥匙接口')
  expect(now!.tail).toContain('口令 [已隐藏] 错，传 [已隐藏] 错，从 ')
  clean(JSON.stringify(now))
  clean(everything())
  await at.unmark('次数')
  await at.mark('等')
  await killed('running')
  // 这时取不到终端的变量，遮不全：先不收进记录，留到下次打开。
  const next = new Releases({ ...at.host, environment: async () => undefined })
  await next.recover()
  await at.mark('放行')
  await at.settled(next)
  const [id] = (await readdir(raw())).map(name => name.slice(0, -4))
  expect(await readdir(folder('release-logs'))).not.toContain(id + '.log')
  await at.releases.recover()
  await vi.waitFor(swept, { timeout: 20_000 })
  expect(await readFile(folder('release-logs', id + '.log'), 'utf8')).toContain('用 deploy / [已隐藏] 登录')
  clean(everything())
})

it('没有要遮的，打开监控台时不去取终端的变量', async () => {
  await at.go()
  const environment = vi.fn(at.host.environment)
  const next = new Releases({ ...at.host, environment })
  await mkdir(join(next.copies(KEY), '留下的'), { recursive: true })
  await next.recover()
  await vi.waitFor(swept, { timeout: 20_000 })
  expect(environment).not.toHaveBeenCalled()
})

it('取不到终端里的变量：一步都不跑，写明线上没动过，再点一次就行；上线以后才取不到的，不影响核实', async () => {
  const { environment } = at.host, given = vi.fn<typeof environment>(async () => undefined)
  at.host.environment = given
  expect(await at.go()).toMatchObject({ now: { state: 'failed', tail: '还没有开始上线，线上没有动过。没读到你终端里的设置，再点一次试试。' } })
  expect(at.times()).toEqual([])
  await swept()
  given.mockClear().mockImplementationOnce(environment)
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' } })
  expect(given).toHaveBeenCalledTimes(1)
  // 再核对也一样：取不到就说清楚，不当成核对过了。
  await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { state: 'unclear', proof: undefined }) })
  const { id } = (await at.view()).now!
  expect(await at.releases.look(KEY, id)).toEqual({ state: 'failed', why: '没读到你终端里的设置，再点一次试试。' })
  given.mockClear().mockImplementationOnce(environment)
  expect(await at.releases.look(KEY, id)).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(given).toHaveBeenCalledTimes(1)
})

it('版本里的链接写成绝对位置、或者指到项目外面：不能做，写明是哪个文件；指在项目里的可以', async () => {
  await at.file('草稿.txt', '没提交的草稿')
  await mkdir(join(at.dir, '里面'))
  await symlink('../页面.txt', join(at.dir, '里面/好的.txt'))
  git(at.dir, 'add', '里面/好的.txt')
  git(at.dir, 'commit', '-qm', '链接在项目里')
  expect((await at.plan()).blocked).toBeUndefined()
  for (const [target, name] of [[join(at.dir, '草稿.txt'), '绝对.txt'], ['../../外面.txt', '里面/外面.txt']] as const) {
    await symlink(target, join(at.dir, name))
    git(at.dir, 'add', name)
    git(at.dir, 'commit', '-qm', '加链接')
    const plan = await at.plan()
    expect(plan.blocked).toContain(`「${name}」`)
    expect(await at.releases.run(KEY, plan.digest, riskKinds)).toMatchObject({ state: 'blocked' })
    git(at.dir, 'rm', '-qf', name)
    git(at.dir, 'commit', '-qm', '去掉链接')
  }
  expect(at.times()).toEqual([])
})

it('要上的这一版不包含线上那版的内容：清单先写线上会没有什么；一样的改动换了个提交不算少', async () => {
  await at.go()
  git(at.dir, 'checkout', '-q', '-b', '另一条')
  await at.file('漏洞.txt', '补上了')
  at.commit('补上漏洞')
  await at.file('小改.txt', '一样的')
  const small = at.commit('两边都有的小改')
  await at.go()
  git(at.dir, 'checkout', '-q', 'main')
  await at.file('新页.txt', '新的')
  at.commit('加新页')
  git(at.dir, 'cherry-pick', small)
  const plan = await at.plan()
  expect(plan.changes[0]).toBe('线上会没有：补上漏洞')
  expect(plan.changes.slice(1).sort()).toEqual(['两边都有的小改', '加新页'].sort())
})

it('没填网址的：清单、没开始就停下、不对劲、分不出版本，写给他看的都不提「线上」「上线」', async () => {
  await at.site(undefined)
  await at.go()
  git(at.dir, 'checkout', '-q', '-b', '另一条')
  await at.file('漏洞.txt', '补上了')
  at.commit('补上漏洞')
  await at.go()
  git(at.dir, 'checkout', '-q', 'main')
  await at.file('新页.txt', '新的')
  at.commit('加新页')
  expect((await at.plan()).changes).toEqual(['换过以后会没有：补上漏洞', '加新页'])
  expect((await at.plan('rollback')).changes).toEqual(['换过以后会没有：补上漏洞'])
  const { environment } = at.host
  at.host.environment = async () => undefined
  for (const [kind, word] of [['release', '交付'], ['rollback', '退回']] as const) expect((await at.go(kind)).now!.tail).toBe(`还没有开始${word}，什么都没有动过。没读到你终端里的设置，再点一次试试。`)
  at.host.environment = environment
  // 推不动旧版、会删掉别的分支的：原因里也不提。
  for (const run of ['git push origin main', 'git push --mirror origin', 'git pull && sh 上.sh']) {
    await at.write({ release: { run, say: '推上去' }, rollback: undefined })
    at.commit(run)
    await at.agree()
    const { blocked } = await at.plan()
    expect(blocked, run).toBeTruthy()
    expect(blocked, run).not.toMatch(/线上|上线/u)
  }
})

it('线上那版在项目里已经找不到了：退回清单照样给得出来', async () => {
  await second()
  await at.go()
  const gone = 'f'.repeat(40)
  await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { sha: gone }) })
  expect((await at.plan()).changes).toContain('第二版')
  expect(await at.plan('rollback')).toMatchObject({ version: ms(at.first), changes: [] })
})

it('结果没存上，后来再存上别的时一起补：重开以后，核实过的那版还是核实过的', async () => {
  await second()
  await at.file('页面.txt', '第三版')
  const third = at.commit('第三版')
  await at.mark('等')
  await at.unmark('次数')
  await at.start()
  await at.running()
  const update = at.store.update.bind(at.store)
  // 收尾那一笔存不进去：硬盘满了。
  at.store.update = ((...args: Parameters<typeof update>) => { return update(args[0], args[1], async value => { await args[2](value as never); if ('releases' in value && value.releases.some(item => item.sha === third && item.state === 'live')) throw new Error('硬盘满了') }) }) as typeof at.store.update
  await at.mark('放行')
  expect(await at.settled()).toMatchObject({ live: { version: ms(third) }, now: { state: 'live', proof: 'version' } })
  expect((await at.records()).at(-1)!.state).not.toBe('live')
  at.store.update = update
  await at.unmark('等')
  await at.unmark('放行')
  await at.mark('坏', '1')
  await at.file('页面.txt', '第四版')
  at.commit('第四版')
  expect(await at.go()).toMatchObject({ now: { state: 'failed' }, previous: ms(third) })
  const next = new Releases(at.host)
  await next.recover()
  expect(await at.view(next)).toMatchObject({ live: { version: ms(third), proof: 'version' }, previous: ms(third), history: [{ end: 'failed' }, { end: 'ok' }, { end: 'ok' }] })
})

it('他说过不对劲的，再核对认出就是这一版：还留着「不对劲」，也不当成能退回的那版', async () => {
  await second()
  await at.go()
  const bad = (await at.view()).now!.id
  await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { state: 'live', proof: 'reachable' }) })
  expect(await at.releases.mark(KEY, bad, 'bad')).toEqual({ state: 'ok' })
  expect(await at.releases.look(KEY, bad)).toEqual({ state: 'ok' })
  await quiet()
  expect(await at.view()).toMatchObject({ live: { version: ms(at.first) }, previous: ms(at.first), now: { state: 'failed', cause: 'bad', proof: 'version' }, history: [{ id: bad, end: 'bad' }, { end: 'ok' }] })
  await at.file('页面.txt', '第三版')
  at.commit('第三版')
  await at.mark('坏', '1')
  expect(await at.go()).toMatchObject({ now: { state: 'failed' }, previous: ms(at.first) })
})

it('停在 running、verifying 的，重开后一律是「不清楚」；停在 agreed 的一行都没跑，写成还没有开始', async () => {
  await second()
  const sha = git(at.dir, 'rev-parse', 'HEAD')
  await at.store.update(KEY, 'releases', value => { value.releases.push({ ...value.releases[0]!, id: 'cut', sha, version: ms(sha), state: 'agreed', proof: undefined, startedAt: undefined, endedAt: undefined } as never) })
  await at.releases.recover()
  expect(await at.view()).toMatchObject({ live: { version: ms(at.first), proof: 'version' }, now: { id: 'cut', state: 'failed', tail: '还没有开始上线，线上没有动过。', still: true } })
  await at.store.update(KEY, 'releases', value => { value.releases.pop() })
  for (const state of ['running', 'verifying'] as const) {
    await at.store.update(KEY, 'releases', value => { value.releases[0]!.state = state })
    const next = new Releases(at.host)
    await next.recover()
    expect((await at.view(next)).now!.state, state).toBe('unclear')
  }
  expect(at.times()).toEqual(['上线'])
})

it('收拾上次留下的东西时，正在上线的那份副本不动', async () => {
  await mkdir(join(at.releases.copies(KEY), '留下的'), { recursive: true })
  await at.mark('等')
  await at.start()
  await at.running()
  await at.releases.recover()
  await vi.waitFor(async () => { expect(await readdir(at.releases.copies(KEY))).toEqual([(await at.view()).now!.id]) }, { timeout: 20_000 })
  expect((await at.view()).now!.state).toBe('running')
  await at.mark('放行')
  expect(at.live('页面.txt')).toBeUndefined()
  await at.settled()
  expect(at.live()).toBe('第一版')
})

const keeper = () => new RecordBackup({ root: at.root, copies: join(at.base, '另开的副本'), app: '6.0.0', now: () => Date.now(), still: work => work(), rules: { acceptance: () => true, automations: () => true, committee: () => true }, clone: (from, to) => promisify(execFile)('/bin/cp', ['-cRp', from, to]) })
/** 用系统的复制做一份备份，返回里面的内容连在一起是什么、有哪些文件。 */
async function backedUp() {
  expect(await keeper().byHand()).toEqual({ state: 'ok' })
  const dir = join(at.root, 'backups')
  return { text: execFileSync('/usr/bin/grep', ['-rhas', '', dir], { encoding: 'utf8' }), files: execFileSync('/usr/bin/find', [dir, '-type', 'f'], { encoding: 'utf8' }) }
}
/** 上过两版以后存一份备份，再上第三版；上线记录坏了，单独取回那一份，重新打开。 */
const fetched = async () => {
  await at.go()
  const two = await change('第二版')
  await at.go()
  expect(await keeper().byHand()).toEqual({ state: 'ok' })
  const three = await change('第三版')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version', version: ms(three) })
  await writeFile(folder('releases.json'), '{')
  const id = `projects/${groupId(KEY)}/releases.json`, back = await keeper().newest(id)
  expect(await keeper().request(back!.id, id)).toEqual({ state: 'ok' })
  expect((await keeper().beforeStart()).restore).toMatchObject({ state: 'ok' })
  const next = new Releases(at.host)
  await next.recover()
  return { next, two, three, id: (await at.view(next)).now!.id }
}
it('单独取回上线记录以后：不说取回的那版核实过，不给退回；说了线上是哪一版才给', async () => {
  const { next, two, id } = await fetched(), view = await at.view(next)
  expect(view).toMatchObject({ live: { version: ms(two) }, now: { state: 'unclear', version: ms(two) }, history: [{ end: 'unclear' }, { end: 'ok' }] })
  expect(view).not.toHaveProperty('previous')
  expect(doubtful(view)).toBe(true)
  expect(await next.plan(KEY, 'rollback')).toBeNull()
  // 核实步骤两版都认不出：线上是后来上的，还是不清楚。
  expect(await next.look(KEY, id)).toEqual({ state: 'ok' })
  await vi.waitFor(async () => { expect((await at.view(next)).now).not.toHaveProperty('doing') }, { timeout: 20_000 })
  expect(await at.view(next)).toEqual(view)
  // 只说不对劲，还是不知道是哪一版。
  expect(await next.mark(KEY, id, 'bad')).toMatchObject({ state: 'blocked', why: expect.stringContaining('哪一版') })
  expect(await at.view(next)).toEqual(view)
  await at.site(undefined)
  expect(await next.mark(KEY, id, 'bad')).toEqual({ state: 'blocked', why: '先说现在用的是哪一版。看不出来的，让总负责查一下，或者重新交付一次。' })
  await at.site(SITE)
  expect(await next.mark(KEY, id, 'live')).toEqual({ state: 'ok' })
  expect(await at.view(next)).toMatchObject({ live: { version: ms(two), proof: 'seen' }, previous: ms(at.first), now: { state: 'live' } })
  expect((await at.records()).at(-1)).not.toHaveProperty('restored')
})
it('单独取回以后再核对一次：认得出线上是取回的那版，或者它换下来的那版', async () => {
  const { next, two, id } = await fetched(), saved = await at.records()
  for (const [sha, more] of [[two, { now: { state: 'live', proof: 'version' }, live: { version: ms(two) }, previous: ms(at.first) }], [at.first, { now: { state: 'kept' }, live: { version: ms(at.first) } }]] as const) {
    await at.store.update(KEY, 'releases', value => { value.releases = structuredClone(saved) })
    await at.mark('版本', sha)
    expect(await next.look(KEY, id)).toEqual({ state: 'ok' })
    await vi.waitFor(async () => { expect(await at.view(next)).toMatchObject(more) }, { timeout: 20_000 })
    expect((await at.records()).at(-1)).not.toHaveProperty('restored')
  }
  expect(await at.view(next)).not.toHaveProperty('previous')
})
it('单独取回以后不说是哪一版，直接再上一次：认得出新上的，出了问题退回到取回的那版，不会多退一版', async () => {
  const { next, two, three } = await fetched()
  expect(await at.start('release', next)).toEqual({ state: 'ok' })
  expect(await at.settled(next)).toMatchObject({ live: { version: ms(three), proof: 'version' }, previous: ms(two), now: { state: 'live' } })
  expect(await at.start('rollback', next)).toEqual({ state: 'ok' })
  await at.settled(next)
  expect(at.live()).toBe('第二版')
})
it('单独取回以后不说是哪一版，再上一次又没成：两份清单都写明线上是哪一版不清楚；定了以后就没有，看过的那份作废', async () => {
  const { next, two, three, id } = await fetched(), plan = await at.plan('release', next)
  expect(plan).toMatchObject({ adrift: true, version: ms(three), from: ms(two) })
  const saved = await at.records()
  expect(await next.mark(KEY, id, 'live')).toEqual({ state: 'ok' })
  expect(await next.run(KEY, plan.digest, riskKinds)).toEqual({ state: 'changed' })
  expect(await at.plan('release', next)).not.toHaveProperty('adrift')
  await at.store.update(KEY, 'releases', value => { value.releases = structuredClone(saved) })
  await at.mark('坏', '1')
  expect(await at.start('release', next)).toEqual({ state: 'ok' })
  expect((await at.settled(next)).now).toMatchObject({ state: 'failed' })
  await at.unmark('坏')
  expect(await at.plan('rollback', next)).toMatchObject({ adrift: true, half: true, version: ms(two), from: ms(three) })
  // 只知道网站打得开的那版不算核实过，清单上不能说成是。
  await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { state: 'live', proof: 'reachable' }) })
  expect(await at.plan('release', next)).toMatchObject({ adrift: true, from: ms(two) })
  expect(await at.start('rollback', next)).toEqual({ state: 'ok' })
  expect((await at.settled(next)).now).toMatchObject({ kind: 'rollback', state: 'live', proof: 'version' })
  expect(await at.plan('release', next)).not.toHaveProperty('adrift')
})

it('上线途中做备份：副本、带上的密码和没遮过的输出都不进备份，也不会因为副本里的文件在变而做不成；遮好的记录照样进', async () => {
  const fake = 'Qw7tReview88'
  await at.file('设置.env', 'SMTP_PASS=' + fake)
  await at.write({ carry: ['设置.env'] })
  await at.file('上线.sh', 'cat 设置.env\necho 上线 >> "$ONLINE/次数"\nwhile [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do touch 变 && rm 变; done\n')
  at.commit('带上设置')
  await at.agree()
  await at.start()
  await at.running()
  const during = await backedUp()
  expect(during.text).not.toContain(fake)
  expect(during.files).toContain('releases.json')
  expect(during.files).not.toMatch(/release-copy|release-running|[.]part/u)
  await at.mark('放行')
  const { now } = await at.settled(), after = await backedUp()
  expect(after.files).toContain(`release-logs/${now!.id}.log`)
  expect(after.text).not.toContain(fake)
})

it('步骤在副本里留下只读的文件夹：照样收得掉，中途退出留下的也一样', async () => {
  await at.file('上线.sh', 'mkdir -p 只读/里面 && touch 只读/里面/文件 && chmod -R a-w 只读\necho 上线 >> "$ONLINE/次数"\n[ -e "$ONLINE/等" ] && while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done\nexit 3\n')
  at.commit('留下只读的')
  expect((await at.go()).now).toMatchObject({ state: 'failed' })
  await swept()
  await at.unmark('次数')
  await at.mark('等')
  await killed('running')
  await at.releases.recover()
  await at.mark('放行')
  await at.settled()
  await swept()
})

it('重开后还没收拾完就点「再核对一次」：第一次就认得出线上是这一版，留下的副本和输出一样收掉、一样遮住', async () => {
  await at.file('设置.env', 'PLAIN=当时的口令内容\n')
  await at.write({ carry: ['设置.env'] })
  await at.file('上线.sh', `cat 设置.env\n${await at.text('上线.sh')}`)
  at.commit('带设置')
  await at.agree()
  await at.mark('等')
  await killed('running')
  await at.mark('放行')
  await vi.waitFor(() => { expect(at.live('版本')).toBeDefined() }, { timeout: 20_000 })
  // 收拾之前，项目里那份已经换过了。
  await at.file('设置.env', 'PLAIN=换过的口令内容\n')
  const { environment } = at.host, slow = Promise.withResolvers<void>()
  at.host.environment = async () => { await slow.promise; return environment() }
  await vi.waitFor(async () => { const next = new Releases(at.host); await next.recover(); expect(next.busy(KEY)).toBe(false); at.releases = next }, { timeout: 20_000 })
  const id = (await at.view()).now!.id, asked = at.releases.look(KEY, id)
  await new Promise(resolve => setTimeout(resolve, 100))
  slow.resolve()
  expect(await asked).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'live', proof: 'version' })
  await vi.waitFor(swept, { timeout: 20_000 })
  expect(everything()).not.toContain('当时的口令内容')
})

it('副本删不掉：不当成删掉了，不在旧的上面接着做；下次打开再收', async () => {
  await at.file('上线.sh', 'touch 锁住 && chflags uchg 锁住; echo 上线 >> "$ONLINE/次数"; exit 3\n')
  await at.file('核实.sh', 'echo 核实 >> "$ONLINE/次数"\nfalse\n')
  at.commit('锁住')
  const id = (await at.go()).now!.id, copy = join(at.releases.copies(KEY), id)
  try {
    expect(await readdir(copy)).toContain('锁住')
    expect(await at.releases.look(KEY, id)).toEqual({ state: 'ok' })
    await quiet()
    expect((await at.view()).now).toMatchObject({ state: 'failed' })
    expect(at.times()).toEqual(['上线'])
  } finally { execFileSync('/usr/bin/chflags', ['-R', 'nouchg', copy]) }
  await at.releases.recover()
  await vi.waitFor(swept, { timeout: 20_000 })
})

it('重开以后：认完还在跑的就放开，收拾上次留下的放在后面；没收拾完就再上线，等收拾完才建副本', async () => {
  await killed('gate')
  const { environment } = at.host, slow = Promise.withResolvers<void>()
  at.host.environment = async () => { await slow.promise; return environment() }
  await at.releases.recover()
  expect((await at.view()).now).toMatchObject({ state: 'unclear' })
  expect(at.releases.busy(KEY)).toBe(false)
  const [id] = await readdir(at.releases.copies(KEY))
  expect(await at.releases.mark(KEY, id!, 'unchanged')).toEqual({ state: 'ok' })
  expect(await at.start()).toEqual({ state: 'ok' })
  expect(await readdir(at.releases.copies(KEY))).toEqual([id])
  slow.resolve()
  expect((await at.settled()).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(at.times()).toEqual(['上线'])
  await swept()
})

it('放项目的外接硬盘拔了：上线情况、上线步骤都算没读到，读到一半拔掉的也一样；插回来照旧', async () => {
  expect((await at.go()).now).toMatchObject({ state: 'live' })
  await change('第二版')
  const view = await at.view(), away = at.dir + '-拔掉了'
  expect(view).toMatchObject({ pending: 1, live: { version: ms(at.first) } })
  // 阶段那边这时也会说没读到。
  at.unmet.mockRejectedValue(new Error('找不到项目文件夹'))
  await rename(at.dir, away)
  await expect(at.releases.read(KEY)).rejects.toThrow()
  await expect(at.releases.commands(KEY)).rejects.toThrow()
  // 点了再核对的，说清是文件夹不在，不说成刚才又有变化。
  expect(await at.releases.look(KEY, view.now!.id)).toEqual({ state: 'blocked', why: expect.stringContaining('找不到这个项目的文件夹了') })
  await rename(away, at.dir)
  const { read } = at.store
  at.store.read = async (...args: Parameters<typeof read>) => { const got = await read.apply(at.store, args) as never; if (args[1] === 'settings') await rename(at.dir, away).catch(() => {}); return got }
  await expect(at.releases.read(KEY)).rejects.toThrow()
  at.store.read = read
  await rename(away, at.dir)
  expect(await at.view()).toEqual(view)
  expect(await at.releases.commands(KEY)).toMatchObject({ state: 'ok' })
})

it('要拦的步骤：点过头的和项目里刚改的都算，检查和核实不算；别的群没有', async () => {
  await at.write({ release: { run: 'sh 新的.sh', say: '换过' } })
  expect((await at.releases.steps(KEY)).sort()).toEqual(['sh 上线.sh', 'sh 新的.sh', 'sh 退回.sh'].sort())
  await at.file('项目命令.json', '{')
  expect(await at.releases.steps(KEY)).toEqual(['sh 上线.sh', 'sh 退回.sh'])
  expect(await at.releases.steps('别的群')).toEqual([])
})

const verifying = async (run: string, change = {}) => { await at.write({ verify: { run, say: '看线上是不是这一版' }, ...change }); const sha = at.commit('换核实：' + run); await at.agree(); return sha }


/** 一次上线或退回；等他看的，由他说是新版，接着才有上一版可退。 */
const eyed = async (kind: 'release' | 'rollback' = 'release') => { const { now } = await at.go(kind); if (now!.proof === 'reachable') expect(await at.releases.mark(KEY, now!.id, 'live')).toEqual({ state: 'ok' }); return now! }
/** 上线真的换，退回什么都没换、也不报错：服务器只会说「已经是最新」。 */
const stuckBack = { release: { run: 'mkdir -p 成品 && touch "$ONLINE/开着" && cp 页面.txt "$ONLINE/页面.txt"', say: '传' }, rollback: { run: 'mkdir -p 成品 && touch "$ONLINE/开着" && echo 已经是最新', say: '退', cannot: [] } }
/** 第几遍问的时候网站正在重启，一直等它好，那一遍等不到。 */
const restarting = (n: number) => `echo 问 >> "$ONLINE/问过"; while [ "$(wc -l < "$ONLINE/问过")" -eq ${n} ]; do sleep 0.05; done`
/** 分不出是哪一版的写法。第三项是每次开始以前做的事。 */
const lax: [string, string, (() => unknown)?][] = [
  ['写 true', 'true'],
  ['先等一会儿再看打不打得开', 'sleep 1; [ -e "$ONLINE/开着" ]', () => { at.host.spareMs = 500 }],
  ['网站正坏着，步骤里重启后又打得开', '[ -e "$ONLINE/开着" ]', () => at.unmark('开着')],
  ['要用步骤做出来的文件', 'test -d 成品 && [ -e "$ONLINE/开着" ]'],
  ['拿写死的字去比', 'grep -q 版 "$ONLINE/页面.txt"'],
  ['写在脚本里', 'sh 看.sh'],
  ['两次问之间网站断了一下', 'echo 问 >> "$ONLINE/问过"; [ "$(wc -l < "$ONLINE/问过")" -ne 2 ]', () => at.unmark('问过')],
  ['换编号问时网站正在重启，过了时限才好', `${restarting(2)}; [ -e "$ONLINE/开着" ]`, () => { at.host.spareMs = 500; return at.unmark('问过') }],
]
it.each(lax)('核实步骤分不出是哪一版（%s）：上线、上线、退回没有一次写成核实过的，请他自己看', async (_name, run, before) => {
  await at.file('看.sh', '[ -e "$ONLINE/开着" ]\n')
  await verifying(run, stuckBack)
  const blind = { state: 'live', proof: 'reachable', blind: true }
  await before?.()
  expect(await eyed()).toMatchObject(blind)
  await change('第二版')
  await before?.()
  expect(await eyed()).toMatchObject(blind)
  await before?.()
  expect(await eyed('rollback')).toMatchObject({ kind: 'rollback', ...blind })
  expect(at.live()).toBe('第二版')
  await swept()
})

/** 准备时就失败，步骤一行都没跑。 */
const unstarted = async () => {
  const { environment } = at.host
  at.host.environment = async () => undefined
  expect((await at.go()).now).toMatchObject({ state: 'failed', tail: expect.stringContaining('线上没有动过') })
  at.host.environment = environment
}

const waiting = 'while [ "$(cat "$ONLINE/版本" 2>/dev/null)" != "$RELEASE_COMMIT" ]; do sleep 0.05; done'
const exact = [
  ['到网站上找编号', '[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]'],
  ['拿副本停在哪一版去比', '[ "$(cat "$ONLINE/版本")" = "$(git rev-parse HEAD)" ]'],
  ['一直等到新版出现', `echo $$ >> "$ONLINE/编号"; ${waiting}`],
  ['等不到时叫它停也说是', `trap 'exit 0' TERM; echo $$ >> "$ONLINE/编号"; ${waiting}`],
]
/** 上线或退回一次，要直接核实过，不用他点。 */
const done = async (kind: 'release' | 'rollback' = 'release') => { const { now } = await at.go(kind); expect(now).toMatchObject({ kind, state: 'live', proof: 'version' }); expect(now).not.toHaveProperty('blind') }
/** 核实步骤记下的程序一个都不在了。 */
const ended = () => { for (const pid of (at.live('编号') ?? '').split('\n').filter(Boolean)) expect(() => process.kill(Number(pid), 0)).toThrow() }
it.each(exact)('认得出版本的核实步骤（%s）：第一次上、同一版再上、上新的、没成功以后退回、退回，都记核实过，不留程序', async (_name, run) => {
  at.host.spareMs = 300
  await verifying(run)
  await done()
  await done()
  await change('第二版')
  await done()
  await change('第三版')
  await at.mark('坏', '1')
  expect((await at.go()).now).toMatchObject({ state: 'failed' })
  await at.unmark('坏')
  await done('rollback')
  expect(at.live()).toBe('第二版')
  await change('第四版')
  await done()
  await done('rollback')
  expect(at.live()).toBe('第二版')
  ended()
  await swept()
})
it.each(exact)('认得出版本的核实步骤（%s）：中间夹着没成功的、没开始的，再上、同一版再上、退回，也都直接核实过', async (_name, run) => {
  at.host.spareMs = 300
  await verifying(run)
  await done()
  await change('第二版')
  await at.mark('坏', '1')
  expect((await at.go()).now).toMatchObject({ state: 'failed' })
  await at.unmark('坏')
  await unstarted()
  await change('第三版')
  await done()
  await done()
  await change('第四版')
  await unstarted()
  await done('rollback')
  expect(at.live()).toBe('第一版')
  ended()
  await swept()
}, 60_000)

it('再问这一版时网站正在重启，过了时限才好：不一直等下去，按分不出算', async () => {
  at.host.spareMs = 500
  await verifying(`${restarting(3)}; [ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]`)
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'reachable', blind: true })
  expect(at.live('问过')!.split('\n')).toHaveLength(3)
})

it('步骤先提交成品再传，核实拿副本停在哪一笔去比：换过编号以后还换回原来那一笔', async () => {
  const run = 'mkdir -p dist && echo 成品 > dist/a && git add -f dist && git -c user.name=a -c user.email=a@example.com commit -qm 成品 && git rev-parse HEAD > "$ONLINE/版本"'
  await verifying('[ "$(cat "$ONLINE/版本")" = "$(git rev-parse HEAD)" ] && [ -z "$(git status --porcelain dist)" ]', { release: { run, say: '传' } })
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
})

it('换编号再问时只换编号：文件和暂存区不动，问的先后是这一版、换下来的、这一版、换下来的', async () => {
  await second()
  await at.go()
  const two = git(at.dir, 'rev-parse', 'HEAD')
  await at.file('核实.sh', 'echo "$RELEASE_COMMIT $(git rev-parse HEAD) $(cat 页面.txt) $(git ls-files -s 页面.txt | cut -d" " -f2)" >> "$ONLINE/问过"\n[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]\n')
  await at.file('页面.txt', '第三版')
  const three = at.commit('第三版'), blob = git(at.dir, 'rev-parse', 'HEAD:页面.txt'), row = (sha: string) => `${sha} ${sha} 第三版 ${blob}`
  await at.mark('问过')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(at.live('问过')!.split('\n')).toEqual([row(three), row(two), row(three), row(two)])
  // 同一版再上一次，换的是再往前的另一版。
  await at.mark('问过')
  await at.go()
  expect(at.live('问过')!.split('\n')[1]).toBe(row(two))
  expect(git(at.dir, 'rev-parse', 'HEAD')).toBe(three)
})

it('线上可能停着的每一版都问，一共两圈：最后核实过的、它以后做到一半失败的；失败两次的不重复，没开始的、更早的不问', async () => {
  await second()
  await at.go()
  await at.file('核实.sh', 'echo "$RELEASE_COMMIT" >> "$ONLINE/问过"\n[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]\n')
  const two = git(at.dir, 'rev-parse', 'HEAD'), three = await change('第三版')
  await at.mark('坏', '1')
  for (const _time of [1, 2]) expect((await at.go()).now).toMatchObject({ state: 'failed' })
  await at.unmark('坏')
  await change('第四版')
  await unstarted()
  const five = await change('第五版')
  await at.mark('问过')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(at.live('问过')!.split('\n')).toEqual([five, two, three, five, two, three])
})

/** 服务器每一版放一个文件夹，再把「现在」指过去；ln 少写了 -n，指过一次以后不报错，也不再换。 */
const folders = { run: '[ -e "$ONLINE/坏" ] && exit 1; mkdir -p "$ONLINE/版/$RELEASE_COMMIT" && cp 页面.txt "$ONLINE/版/$RELEASE_COMMIT/" && ln -sf "$RELEASE_COMMIT" "$ONLINE/版/现在"; [ ! -e "$ONLINE/后坏" ]', say: '传' }
it.each(['步骤自己失败', '准备时就失败'])('上一版已上线，中间一次%s，再上一版，线上没换：核实只看这一版的文件夹在不在，不算核实过；再核对一次也一样', async how => {
  await verifying('[ -d "$ONLINE/版/$RELEASE_COMMIT" ]', { release: folders })
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
  await change('第二版')
  if (how === '准备时就失败') await unstarted()
  else {
    await at.mark('坏', '1')
    expect((await at.go()).now).toMatchObject({ state: 'failed' })
    await at.unmark('坏')
  }
  await change('第三版')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'reachable', blind: true })
  expect(at.live('版/现在/页面.txt')).toBe('第一版')
  // 再上一次，这次放好了文件夹才报错：没问过核实步骤，等他点「再核对一次」。
  await at.store.update(KEY, 'releases', value => { value.releases.pop() })
  await at.mark('后坏')
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'failed' })
  expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'failed', blind: true })
})

it('没有换下来的那一版，或者在项目里已经找不到了：另做一笔空的来问，只在副本里', async () => {
  await at.file('核实.sh', 'echo "$RELEASE_COMMIT $(git diff --stat HEAD~1 HEAD | wc -l | tr -d " ")" >> "$ONLINE/问过"\n[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]\n')
  at.commit('记下来')
  const sha = git(at.dir, 'rev-parse', 'HEAD')
  for (const gone of [false, true]) {
    await at.mark('问过')
    if (gone) await at.store.update(KEY, 'releases', value => { value.releases = [{ ...value.releases[0]!, sha: 'a'.repeat(40) }] })
    expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
    const [first, other] = at.live('问过')!.split('\n').map(row => row.split(' '))
    expect(first![0]).toBe(sha)
    expect(other![0]).toMatch(/^[0-9a-f]{40}$/u)
    expect(other).not.toEqual([sha, expect.anything()])
    expect(other![1]).toBe('0')
    expect(() => git(at.dir, 'cat-file', '-e', other![0]!)).toThrow()
  }
})

it('网站在再问的时候断了一下：认得出版本的，问别的编号时断了不影响；再问这一版时断了，按分不出算', async () => {
  const blink = (n: number) => `echo 问 >> "$ONLINE/问过"; [ "$(wc -l < "$ONLINE/问过")" -ne ${n} ] && [ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]`
  await verifying(blink(2))
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
  await at.unmark('问过')
  await verifying(blink(3))
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'reachable', blind: true })
})

it('步骤把副本里的 Git 删了、换成新建的：换不了编号，按分不出算；外面那一层的仓库不动', async () => {
  git(at.base, 'init', '-q', '-b', 'main')
  git(at.base, '-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', '外面的')
  const outer = git(at.base, 'rev-parse', 'HEAD')
  await second()
  for (const more of ['', ' && git init -q']) {
    await verifying('[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]', { release: { run: 'sh 上线.sh && rm -rf .git' + more, say: '传' } })
    expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'reachable', blind: true })
  }
  expect(git(at.base, 'rev-parse', 'HEAD')).toBe(outer)
})

it('核实步骤放到后台的程序：每问一遍都收掉，不留到下一遍', async () => {
  await verifying('(while [ -d "$ONLINE" ]; do echo 写 >> "$ONLINE/后台"; sleep 0.02; done) > /dev/null 2>&1 & sleep 0.1; [ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
  const before = at.live('后台')
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(at.live('后台')).toBe(before)
})

it('分不出的：再核对也不能改口；他看过三种都收，收了就不再记着', async () => {
  await verifying('true')
  const blind = { state: 'live', proof: 'reachable', blind: true }
  expect(await at.go()).toMatchObject({ live: { proof: 'reachable' }, now: blind })
  expect(at.reach).toHaveBeenCalledWith(KEY)
  expect((await at.records()).at(-1)).toMatchObject(blind)
  const id = async () => (await at.view()).now!.id
  expect(await at.releases.look(KEY, await id())).toEqual({ state: 'blocked', why: '核实的步骤分不出是不是这一版，请你自己看一眼。' })
  for (const [as, now] of [['live', { state: 'live', proof: 'seen' }], ['unchanged', { state: 'kept' }], ['bad', { state: 'failed', cause: 'bad' }]] as const) {
    if (as !== 'live') await at.go()
    expect(await at.releases.mark(KEY, await id(), as)).toEqual({ state: 'ok' })
    const seen = (await at.view()).now
    expect(seen).toMatchObject(now)
    expect(seen).not.toHaveProperty('blind')
  }
  // 说过不对劲的再核对：还是分不出，不写「线上确实是这一版」，这时他能重新说。
  expect(await at.releases.look(KEY, await id())).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'failed', cause: 'bad', blind: true })
  expect((await at.view()).now).not.toHaveProperty('proof')
  expect(await at.releases.mark(KEY, await id(), 'live')).toEqual({ state: 'ok' })
  expect((await at.view()).now).toMatchObject({ state: 'live', proof: 'seen' })
  // 网站打不开、没看成的，和没有核实步骤时一样写，也都能由他说。
  at.reach.mockResolvedValue({ state: 'down', why: '没有回应' })
  expect((await at.go()).now).toMatchObject({ state: 'failed', blind: true, tail: '步骤跑完了，但网站打不开：没有回应。' })
  expect(await at.releases.look(KEY, await id())).toMatchObject({ state: 'blocked', why: expect.stringContaining('分不出') })
  expect(await at.releases.mark(KEY, await id(), 'unchanged')).toEqual({ state: 'ok' })
  at.reach.mockResolvedValue({ state: 'unknown' })
  expect((await at.go()).now).toMatchObject({ state: 'unclear', blind: true })
  await at.site(undefined)
  expect((await at.go()).now).toMatchObject(blind)
})

/** 换了编号问时才卡住，卡住以前记一笔。 */
const hanging = async () => {
  await second()
  await at.unmark('次数')
  const now = await verifying('[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ] && exit 0; echo $$ >> "$ONLINE/编号"; echo 再问 >> "$ONLINE/次数"; while [ -e "$ONLINE/卡" ]; do sleep 0.05; done; exit 1', { release: { run: 'cp 页面.txt "$ONLINE/页面.txt"; echo "$RELEASE_COMMIT" > "$ONLINE/版本"', say: '传' } })
  await at.mark('卡')
  return now
}
const gone = () => vi.waitFor(() => { expect(() => process.kill(-Number(at.live('编号')!.split('\n').at(-1)), 0)).toThrow() }, { timeout: 5000 })
it('换编号再问时点停下：整组停掉，记成不清楚，不写成核实过；再核对一次时点停下，保持原样；到时限自己停，记核实过', async () => {
  await hanging()
  await at.start()
  await at.running()
  expect((await at.view()).now).toMatchObject({ state: 'verifying', doing: 'verify' })
  expect(await at.releases.stop(KEY)).toBe(true)
  const { now } = await at.settled()
  expect(now).toMatchObject({ state: 'unclear' })
  for (const key of ['miss', 'blind']) expect(now).not.toHaveProperty(key)
  await gone()
  await swept()
  await at.unmark('次数')
  expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'ok' })
  await at.running()
  expect((await at.view()).now).toMatchObject({ state: 'verifying', doing: 'look' })
  expect(await at.releases.stop(KEY)).toBe(true)
  await quiet()
  expect((await at.view()).now).toEqual(now)
  await gone()
  at.host.spareMs = 300
  expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'live', proof: 'version' })
  await gone()
  await swept()
})

it('线上可能停着两版时，核实一共问六遍：每一遍都停得下来，保持原样，不留程序', async () => {
  await second()
  await at.mark('坏', '1')
  expect((await at.go()).now).toMatchObject({ state: 'failed' })
  await at.unmark('坏')
  await verifying('echo $$ >> "$ONLINE/编号"; while [ "$(wc -l < "$ONLINE/编号")" -eq "$(cat "$ONLINE/卡在")" ]; do sleep 0.05; done; [ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]')
  await at.mark('卡在', '6')
  const asked = (n: number) => vi.waitFor(() => { expect(at.live('编号')?.split('\n')).toHaveLength(n) }, { timeout: 20_000, interval: 20 })
  await at.start()
  await asked(6)
  expect(await at.releases.stop(KEY)).toBe(true)
  const { now } = await at.settled()
  expect(now).toMatchObject({ state: 'unclear' })
  await gone()
  for (const n of [1, 2, 3, 4, 5, 6]) {
    await at.unmark('编号')
    await at.mark('卡在', String(n))
    expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'ok' })
    await asked(n)
    expect(await at.releases.stop(KEY)).toBe(true)
    await quiet()
    expect((await at.view()).now).toEqual(now)
    await gone()
  }
  await at.unmark('编号')
  await at.mark('卡在', '0')
  expect(await at.releases.look(KEY, now!.id)).toEqual({ state: 'ok' })
  await quiet()
  expect((await at.view()).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(at.live('编号')!.split('\n')).toHaveLength(6)
  await swept()
})

it('换编号再问时强制退出监控台：整组跟着停掉；重开后是不清楚，不会因为副本停在别的编号上就说步骤换了版本', async () => {
  await hanging()
  await killed('running')
  await gone()
  await at.releases.recover()
  const { now } = await at.settled()
  expect(now).toMatchObject({ state: 'unclear' })
  for (const key of ['miss', 'alive', 'blind']) expect(now).not.toHaveProperty(key)
  await vi.waitFor(swept, { timeout: 20_000 })
  expect((await at.view()).now).not.toHaveProperty('miss')
})

it('后来才补的核实步骤写得松：再核对一次也不能把没退成的改成已退回，请他自己看；补的认得出版本，照样认得出', async () => {
  const { verify: _verify, ...rest } = { ...defaults, ...stuckBack, release: { run: stuckBack.release.run + ' && echo "$RELEASE_COMMIT" > "$ONLINE/版本"', say: '传' } }
  await at.file('项目命令.json', JSON.stringify(rest))
  at.commit('没有核实')
  await at.store.update(KEY, 'settings', value => { value.commands = {} })
  await at.agree()
  const id = async () => (await at.view()).now!.id, again = async () => { expect(await at.releases.look(KEY, await id())).toEqual({ state: 'ok' }); await quiet(); return (await at.view()).now }
  await eyed()
  await change('第二版')
  await eyed()
  expect((await at.go('rollback')).now).toMatchObject({ kind: 'rollback', state: 'live', proof: 'reachable' })
  await verifying('[ -e "$ONLINE/开着" ]', stuckBack)
  expect(await again()).toMatchObject({ kind: 'rollback', state: 'live', proof: 'reachable', blind: true })
  expect(at.live()).toBe('第二版')
  expect(await at.releases.look(KEY, await id())).toMatchObject({ state: 'blocked', why: expect.stringContaining('分不出') })
  await at.store.update(KEY, 'releases', value => { delete value.releases.at(-1)!.blind })
  await verifying('[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]', stuckBack)
  const same = await again()
  expect(same).toMatchObject({ kind: 'rollback', state: 'live', proof: 'reachable' })
  expect(same).not.toHaveProperty('blind')
  await at.mark('版本', (await at.records()).at(-1)!.sha)
  expect(await again()).toMatchObject({ kind: 'rollback', state: 'live', proof: 'version' })
})

it('再核对一次分不出的：原来是没成功、不清楚的照旧，他能说是哪种；说线上还是原来那版的也要换编号问过', async () => {
  await second()
  await at.mark('坏', '1')
  expect((await at.go()).now).toMatchObject({ state: 'failed' })
  const { id } = (await at.view()).now!
  // 头一次说不是，之后都说是：问到上一版时它说是，换了编号也说是。
  for (const run of ['true', 'mkdir "$ONLINE/来过" 2> /dev/null && exit 1; exit 0']) {
    await verifying(run)
    for (const state of ['failed', 'unclear'] as const) {
      await rm(join(at.online, '来过'), { recursive: true, force: true })
      await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { state }); delete value.releases.at(-1)!.blind })
      expect(await at.releases.look(KEY, id)).toEqual({ state: 'ok' })
      await quiet()
      expect((await at.view()).now).toMatchObject({ state, blind: true })
    }
  }
  expect(await at.releases.mark(KEY, id, 'unchanged')).toEqual({ state: 'ok' })
  expect(await at.view()).toMatchObject({ live: { version: ms(at.first) }, now: { state: 'kept' } })
})

it('没写核实步骤、步骤自己失败的：他看过说是新版、没变都收，不是没有出路；认得出版本的不收', async () => {
  const failing = { run: 'cp 页面.txt "$ONLINE/页面.txt"; exit 1', say: '传' }
  const { verify: _verify, ...rest } = { ...defaults, release: failing }
  await at.file('项目命令.json', JSON.stringify(rest))
  at.commit('没有核实')
  await at.store.update(KEY, 'settings', value => { delete value.commands!.verify })
  await at.agree()
  for (const [as, state] of [['unchanged', 'kept'], ['live', 'live'], ['bad', 'failed']] as const) {
    const { now } = await at.go()
    expect(now).toMatchObject({ state: 'failed', blind: true })
    expect(await at.releases.mark(KEY, now!.id, as)).toEqual({ state: 'ok' })
    const seen = (await at.view()).now
    expect(seen).toMatchObject({ state })
    for (const key of ['blind', 'tail']) expect(seen).not.toHaveProperty(key)
  }
  expect(await at.releases.mark(KEY, (await at.view()).now!.id, 'live')).toEqual({ state: 'changed' })
  await at.write({ release: failing })
  at.commit('写了核实')
  await at.agree()
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'failed' })
  expect(now).not.toHaveProperty('blind')
  expect(await at.releases.mark(KEY, now!.id, 'live')).toEqual({ state: 'changed' })
})

/** 准备副本时停住，等点停下。 */
const halted = async () => {
  const { dependencies } = at.host, entered = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>()
  at.host.dependencies = async (...args) => { entered.resolve(); await hold.promise; await dependencies(...args) }
  await at.start()
  await entered.promise
  expect(await at.releases.stop(KEY)).toBe(true)
  hold.resolve()
  at.host.dependencies = dependencies
  return at.settled()
}
it('还没开始就停下、失败的那次：线上照原来的说，退回是退到再上一版；再核对一次就收掉', async () => {
  await second()
  const two = git(at.dir, 'rev-parse', 'HEAD')
  await at.go()
  await change('第三版')
  const view = await halted()
  expect(view).toMatchObject({ live: { version: ms(two), proof: 'version' }, previous: ms(at.first), now: { state: 'failed', cause: 'stopped', still: true }, history: [{ end: 'stopped' }, { end: 'ok' }, { end: 'ok' }] })
  expect(doubtful(view)).toBe(false)
  const back = await at.plan('rollback')
  expect(back).toMatchObject({ version: ms(at.first), from: ms(two) })
  expect(back).not.toHaveProperty('half')
  expect(await at.releases.mark(KEY, view.now!.id, 'live')).toEqual({ state: 'changed' })
  expect(await at.releases.look(KEY, view.now!.id)).toEqual({ state: 'ok' })
  const kept = await at.view()
  expect(kept).toMatchObject({ live: { version: ms(two) }, previous: ms(at.first), now: { state: 'live', version: ms(two) }, history: [{ end: 'kept' }, {}, {}] })
  expect((await at.go('rollback')).now).toMatchObject({ kind: 'rollback', state: 'live', proof: 'version', version: ms(at.first) })
  expect(at.live()).toBe('第一版')
})

it('上一次还等他看是不是新版，这一次又没开始：收掉以后照样能说，以后退回的就是那一版', async () => {
  await second()
  const id = (await at.go()).now!.id, two = git(at.dir, 'rev-parse', 'HEAD')
  await at.store.update(KEY, 'releases', value => { Object.assign(value.releases.at(-1)!, { proof: 'reachable', blind: true }) })
  await change('第三版')
  const view = await halted()
  expect(await at.releases.look(KEY, view.now!.id)).toEqual({ state: 'ok' })
  expect((await at.view()).now).toMatchObject({ id, state: 'live', proof: 'reachable', blind: true })
  expect(await at.releases.mark(KEY, id, 'live')).toEqual({ state: 'ok' })
  expect(await at.go()).toMatchObject({ now: { state: 'live', proof: 'version' }, previous: ms(two) })
})

it('上一次就说不准，这一次又没开始：线上照样说不准；再核对一次，接着请他处理上一次', async () => {
  await second()
  await at.mark('坏', '1')
  const before = (await at.go()).now!, view = await halted()
  expect(view).toMatchObject({ live: { version: ms(at.first) }, previous: ms(at.first), now: { state: 'failed', cause: 'stopped' } })
  expect(view.now).not.toHaveProperty('still')
  expect(doubtful(view)).toBe(true)
  expect(await at.plan('rollback')).toMatchObject({ half: true, version: ms(at.first), from: before.version })
  expect(await at.releases.look(KEY, view.now!.id)).toEqual({ state: 'ok' })
  expect((await at.view()).now).toMatchObject({ id: before.id, state: 'failed' })
})

it.each([['push.default', 'upstream'], ['branch.main.merge', 'refs/heads/别的'], ['remote.origin.push', 'main:refs/heads/别的']])('看过清单以后只换了默认推到哪一条（%s）：要重新看；没换的照样上得去', async (key, value) => {
  git(at.base, 'init', '-q', '--bare', '远端.git')
  git(at.dir, 'remote', 'add', 'origin', join(at.base, '远端.git'))
  git(at.dir, 'push', '-q', '-u', 'origin', 'main')
  await at.write({ release: { run: 'git push && sh 上线.sh', say: '推' }, rollback: { run: 'git push -f && sh 退回.sh', say: '退', cannot: [] } })
  at.commit('推代码')
  await at.agree()
  const { digest } = await at.plan()
  expect((await at.plan()).digest).toBe(digest)
  git(at.dir, 'config', key, value)
  expect(await at.releases.run(KEY, digest, riskKinds)).toEqual({ state: 'changed' })
  git(at.dir, 'config', key, key === 'branch.main.merge' ? 'refs/heads/main' : key === 'push.default' ? 'simple' : 'main')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
})
