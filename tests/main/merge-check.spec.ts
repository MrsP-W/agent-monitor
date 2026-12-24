import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Groups } from '../../src/main/groups.ts'
import type { ProjectChecks } from '../../src/main/project-check.ts'
import { ProjectCalls, type ProjectHost } from '../../src/main/project-ipc.ts'
import { agreeSteps, stepDigest, type ProjectCommands } from '../../src/main/project-commands.ts'
import { checkCopy } from '../../src/main/things.ts'
import { setup, until } from './groups-fixture.ts'

const parent = 'cg-1'
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trimEnd()
const put = (dir: string, name: string, text = name) => writeFile(join(dir, name), text)
const read = (dir: string, name: string) => readFile(join(dir, name), 'utf8')
const save = (dir: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', '修改') }
const head = (dir: string) => git(dir, 'rev-parse', 'HEAD')
const exists = (path: string) => lstat(path).then(() => true, () => false)
const row = async (groups: Groups, key: string) => (await groups.groups())!.groups.find(group => group.key === key)!
const idle = async (groups: Groups, key: string) => until(async () => expect(await row(groups, key)).toMatchObject({ busy: false }))
const stamp = async (groups: Groups, key: string) => (await groups.changes(key))!.places[0]!.stamp
const notes = async (groups: Groups, key: string) => (await groups.chat(key))!.messages.filter(message => message.kind === 'status').map(message => message.text)
const file = (run: string): ProjectCommands => ({ version: 1, check: { run, say: '算一遍总价' } })
/** 价格加运费不能超过 20。两件事各改一处，各自都过，合到一起就超了。 */
const sum = '[ "$(($(cat 价格) + $(cat 运费)))" -le 20 ]'

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(key, undefined)
})
afterEach(() => vi.unstubAllEnvs())

type More = NonNullable<Parameters<Awaited<ReturnType<typeof setup>>['open']>[5]>
/** run 是项目里写的检查，他也点过头；不带就没有检查。 */
async function project(run?: string, folder = '') {
  const at = await setup(), { dir } = at
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', '测试')
  git(dir, 'config', 'user.email', 'test@example.com')
  await mkdir(join(dir, '子目录'))
  await put(dir, '.gitignore', 'node_modules/\n被忽略\n')
  await put(dir, '子目录/说明')
  await put(dir, '价格', '10')
  await put(dir, '运费', '5')
  if (run) await put(dir, join(folder, '项目命令.json'), JSON.stringify(file(run)))
  save(dir)
  const agree = (commands: ProjectCommands) => at.projectStore.update(parent, 'settings', value => { value.commands = agreeSteps(commands, ['check'], 1) })
  if (run) await agree(file(run))
  /** 每次真的查以前先做一件事；查还是真的查。 */
  const watched = (before: (time: number) => unknown = () => {}) => {
    const check = vi.fn<ProjectChecks['check']>(async (...args) => { await before(check.mock.calls.length); return at.checks.check(...args) })
    return { check, more: { checks: { check, owns: path => at.checks.owns(path) } } satisfies More }
  }
  const open = (more: More = {}, now = Date.now) => at.open(now, undefined, 2_000, 10_000, undefined, more)
  const thing = async (groups: Groups, name: string, text: string, title = name) => {
    const result = await groups.openThing(parent, title)
    if (result.state !== 'ok') throw new Error(result.state)
    await until(async () => expect(await row(groups, result.key)).toMatchObject({ busy: false, thing: { state: 'open' } }))
    const copy = (await row(groups, result.key)).dir
    await put(copy, name, text)
    return { key: result.key, copy }
  }
  return { ...at, agree, watched, open, thing }
}
async function snapshot(dir: string) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(item => item.isFile() && !join(item.parentPath, item.name).startsWith(join(dir, '.git/')))
  return { head: head(dir), branch: git(dir, 'branch', '--show-current'), status: git(dir, 'status', '--porcelain', '--ignored'),
    files: Object.fromEntries(await Promise.all(files.map(async item => [join(item.parentPath, item.name), await readFile(join(item.parentPath, item.name), 'utf8')]))) }
}

const noSandbox = process.platform !== 'darwin' || spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true']).status !== 0
describe.skipIf(noSandbox)('合回前真的跑检查', () => {
  it('两件事各自都过、合到一起才坏：第二件进不去，项目一个字没变，没入库的文件也没带进去', async () => {
    const at = await project(sum), { dir } = at, { check, more } = at.watched(), groups = at.open(more)
    const one = await at.thing(groups, '价格', '15'), two = await at.thing(groups, '运费', '10')
    await put(two.copy, '被忽略', '没入库')
    expect(await groups.mergeThing(one.key, await stamp(groups, one.key), '涨价')).toEqual({ state: 'ok', sha: head(dir), check: 'passed' })
    // 合进去的就是查过的那一次提交。
    expect(check.mock.calls[0]!.slice(0, 3)).toEqual([{ key: parent, dir }, head(dir), sum])
    expect(await notes(groups, one.key)).toEqual(['已经合回项目了。'])
    const before = await snapshot(dir), seen = await stamp(groups, two.key)
    expect(await groups.mergeThing(two.key, seen, '涨运费')).toMatchObject({ state: 'check', why: 'failed' })
    expect(await snapshot(dir)).toEqual(before)
    expect((await row(groups, two.key)).thing).toMatchObject({ state: 'open', unmerged: 'failed' })
    expect(await notes(groups, two.key)).toEqual(['合回没成：检查没通过。项目没有动。'])
    // 改好再合，记着的「没成」跟着清掉。
    await put(two.copy, '运费', '4')
    expect(await groups.mergeThing(two.key, await stamp(groups, two.key), '运费')).toMatchObject({ state: 'ok', check: 'passed' })
    expect(await read(dir, '被忽略')).toBe('没入库')
    expect((await row(groups, two.key)).thing).not.toHaveProperty('unmerged')
  })

  it('没通过以后，清单的摘要还是他看过的那个；内容没变再点一次，会真的再查', async () => {
    const at = await project('echo 少了依赖; [ -e node_modules/包 ]'), { dir } = at, { check, more } = at.watched(), groups = at.open(more)
    const { key, copy } = await at.thing(groups, '价格', '11'), seen = await stamp(groups, key)
    expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'check', why: 'failed', detail: '少了依赖' })
    // 副本已经被合回提交过一次。
    expect(git(copy, 'status', '--porcelain')).toBe('')
    expect(await stamp(groups, key)).toBe(seen)
    expect(await groups.mergeThing(key, seen, '合回')).toMatchObject({ state: 'check', why: 'failed' })
    await mkdir(join(dir, 'node_modules'))
    await put(dir, 'node_modules/包')
    expect(await groups.mergeThing(key, seen, '合回')).toMatchObject({ state: 'ok', check: 'passed' })
    expect(check).toHaveBeenCalledTimes(3)
    const records = await at.projectStore.read(parent, 'checks')
    expect(records.state === 'ok' && records.value.checks.map(item => item.state)).toEqual(['failed', 'failed', 'passed'])
  })

  it('没过以后副本又改了：摘要是新的，拿旧的来合不认', async () => {
    const at = await project('exit 1'), groups = at.open(), { key, copy } = await at.thing(groups, '价格', '11'), seen = await stamp(groups, key)
    expect(await groups.mergeThing(key, seen, '合回')).toMatchObject({ state: 'check' })
    await put(copy, '价格', '12')
    expect(await stamp(groups, key)).not.toBe(seen)
    expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'changed' })
  })

  it('项目自带的提交检查改了文件：请他再看，不拿改过的去查，也不说成他看过', async () => {
    const at = await project('exit 0'), { check, more } = at.watched(), groups = at.open(more), before = await snapshot(at.dir)
    const { key, copy } = await at.thing(groups, '价格', '11'), seen = await stamp(groups, key)
    await writeFile(join(at.dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho 13 > 价格\ngit add 价格\n', { mode: 0o755 })
    expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'changed' })
    expect(check).not.toHaveBeenCalled()
    expect(await read(copy, '价格')).toBe('13\n')
    expect(await stamp(groups, key)).not.toBe(seen)
    expect(await snapshot(at.dir)).toEqual(before)
  })

  it('检查期间项目有新提交：自动重来一次，对着新的项目再查一遍', async () => {
    const at = await project(sum), { dir } = at
    const { check, more } = at.watched(async time => { if (time === 1) { await put(dir, '他加的'); save(dir) } })
    const groups = at.open(more), { key } = await at.thing(groups, '价格', '11')
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toMatchObject({ state: 'ok', check: 'passed', sha: head(dir) })
    expect(check).toHaveBeenCalledTimes(2)
    expect(check.mock.calls[1]![1]).toBe(head(dir))
    expect([await read(dir, '他加的'), await read(dir, '价格')]).toEqual(['他加的', '11'])
  })

  it('重来那次才查出坏的：没查过的进不去', async () => {
    const at = await project(sum), { dir } = at
    const groups = at.open(at.watched(async time => { if (time === 1) { await put(dir, '运费', '10'); save(dir) } }).more)
    const { key } = await at.thing(groups, '价格', '15')
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toMatchObject({ state: 'check', why: 'failed' })
    expect(await read(dir, '价格')).toBe('10')
  })

  it('检查期间项目一直在变：只自动重来一次，再变就请他再看', async () => {
    const at = await project(sum), { dir } = at
    const { check, more } = at.watched(async time => { await put(dir, '他加的' + time); save(dir) }), groups = at.open(more)
    const { key } = await at.thing(groups, '价格', '11'), seen = await stamp(groups, key)
    expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'changed' })
    expect(check).toHaveBeenCalledTimes(2)
    expect(await read(dir, '价格')).toBe('10')
    expect(await stamp(groups, key)).toBe(seen)
  })

  it('检查期间项目换了分支：不悄悄合到别的分支上，先问', async () => {
    const at = await project(sum), { dir } = at, groups = at.open(at.watched(() => { git(dir, 'switch', '-qc', '实验') }).more)
    const { key } = await at.thing(groups, '价格', '11'), before = head(dir)
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toEqual({ state: 'moved', branch: '实验', from: 'main' })
    expect(head(dir)).toBe(before)
  })

  it('检查期间他改了项目里的同一个文件、还没提交：不盖掉', async () => {
    const at = await project(sum), { dir } = at, { check, more } = at.watched(() => put(dir, '价格', '他改到一半')), groups = at.open(more)
    const { key } = await at.thing(groups, '价格', '11')
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toEqual({ state: 'overlap', paths: ['价格'] })
    expect(check).toHaveBeenCalledOnce()
    expect(await read(dir, '价格')).toBe('他改到一半')
  })

  it.each(['还没提交', '已经提交'])('检查期间副本又变了（%s）：请他再看，不自动重来', async reason => {
    const at = await project(sum), { dir } = at, before = await snapshot(dir)
    let copy = ''
    const { check, more } = at.watched(async () => { await put(copy, '价格', '12'); if (reason === '已经提交') save(copy) }), groups = at.open(more)
    const made = await at.thing(groups, '价格', '11'), seen = await stamp(groups, made.key)
    copy = made.copy
    expect(await groups.mergeThing(made.key, seen, '合回')).toEqual({ state: 'changed' })
    expect(check).toHaveBeenCalledOnce()
    expect(await snapshot(dir)).toEqual(before)
    expect(await stamp(groups, made.key)).not.toBe(seen)
  })

  it('检查期间副本里多了带不过去的文件：列出来，不合', async () => {
    const at = await project(sum), { dir } = at
    let copy = ''
    const groups = at.open(at.watched(async () => { await put(dir, '被忽略', '项目的'); await put(copy, '被忽略', '副本的') }).more), before = head(dir)
    const made = await at.thing(groups, '价格', '11')
    copy = made.copy
    expect(await groups.mergeThing(made.key, await stamp(groups, made.key), '合回')).toMatchObject({ state: 'left', files: [{ path: '被忽略', why: 'differs' }] })
    expect([head(dir), await read(dir, '被忽略')]).toEqual([before, '项目的'])
  })

  it('副本里改了检查的步骤：先给他看，一次都没跑；点过头的就是合并后的那一份，再合才查', async () => {
    const at = await project(sum), { dir } = at, { check, more } = at.watched(), groups = at.open(more), before = await snapshot(dir)
    const always = file('exit 0'), { key } = await at.thing(groups, '项目命令.json', JSON.stringify(always)), seen = await stamp(groups, key)
    expect(await groups.mergeThing(key, seen, '合回', false, { unchecked: true })).toEqual({ state: 'commands', commands: {
      digest: expect.any(String), items: [{ kind: 'check', say: '算一遍总价', run: 'exit 0', agreed: false, was: sum }] } })
    expect(check).not.toHaveBeenCalled()
    expect(await snapshot(dir)).toEqual(before)
    expect((await row(groups, key)).thing).not.toHaveProperty('unmerged')
    expect(groups.mergeCommands(parent)).toEqual(always)
    await at.agree(groups.mergeCommands(parent)!)
    expect(await groups.mergeThing(key, seen, '合回')).toMatchObject({ state: 'ok', check: 'passed' })
    expect(check.mock.calls[0]![2]).toBe('exit 0')
    expect(groups.mergeCommands(parent)).toBeUndefined()
  })

  it('有检查时说这次不查也照样查', async () => {
    const at = await project('exit 1'), groups = at.open(), { key } = await at.thing(groups, '价格', '11')
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'check', why: 'failed' })
  })

  it('群开在子目录：读子目录里的那份步骤，也在子目录里查', async () => {
    const at = await project('[ "$(cat 说明)" = 新的 ]', '子目录')
    at.source[0]!.chats[0]!.dir = join(at.dir, '子目录')
    await at.agree(file('[ "$(cat 说明)" = 新的 ]'))
    const { check, more } = at.watched(), groups = at.open(more), { key } = await at.thing(groups, '说明', '新的')
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toMatchObject({ state: 'ok', check: 'passed' })
    expect(check.mock.calls[0]![0]).toEqual({ key: parent, dir: join(at.dir, '子目录') })
  })

  it('退出时正在查、还有排着队的：马上停，不等 20 秒；重开后没有记成被他停下，能再合', async () => {
    const at = await project('touch 开始; sleep 60'), groups = at.open(), before = await snapshot(at.dir)
    const one = await at.thing(groups, '价格', '11'), two = await at.thing(groups, '运费', '4')
    const first = groups.mergeThing(one.key, await stamp(groups, one.key), '合回')
    await until(() => expect(groups.mergeCheck(parent)?.key).toBe(one.key))
    const second = groups.mergeThing(two.key, await stamp(groups, two.key), '合回')
    // 等它排上队。
    await until(() => expect(Reflect.get(groups, 'merges').size).toBe(2))
    const from = Date.now()
    await groups.shutdown()
    expect(Date.now() - from).toBeLessThan(15_000)
    for (const result of [first, second]) expect(await result).toMatchObject({ state: 'check', why: 'stopped' })
    expect(await snapshot(at.dir)).toEqual(before)
    const again = at.open()
    await again.resume()
    for (const { key } of [one, two]) {
      expect((await row(again, key)).thing).toMatchObject({ state: 'open' })
      expect((await row(again, key)).thing).not.toHaveProperty('unmerged')
      expect(await notes(again, key)).toEqual([])
    }
    await at.agree(file('exit 0'))
    await put(two.copy, '项目命令.json', JSON.stringify(file('exit 0')))
    expect(await again.mergeThing(two.key, await stamp(again, two.key), '合回')).toMatchObject({ state: 'ok', check: 'passed' })
  })

  it('他自己点停下：查得到是哪一件在查，停完才收起，记在这件事上，群里也说一句', async () => {
    const at = await project('touch 开始; sleep 60'), projectChanged = vi.fn(), groups = at.open({ projectChanged }), before = await snapshot(at.dir)
    const { key } = await at.thing(groups, '价格', '11'), from = Date.now()
    expect([groups.mergeCheck(parent), groups.stopMergeCheck(parent)]).toEqual([undefined, false])
    const merging = groups.mergeThing(key, await stamp(groups, key), '合回')
    await until(() => expect(groups.mergeCheck(parent)).toEqual({ key, startedAt: expect.any(Number) }))
    expect(groups.mergeCheck(parent)!.startedAt).toBeGreaterThanOrEqual(from)
    expect(projectChanged.mock.calls).toEqual([[parent]])
    // 真的在查，它那一份已经登记在项目里，「看改动」里也看不到。
    await until(() => expect(git(at.dir, 'worktree', 'list')).toContain('/.agent-monitor/checks/'))
    expect((await groups.changes(parent))!.places.map(place => place.id)).toEqual([at.dir])
    expect(groups.mergeCheck('别的群')).toBeUndefined()
    expect(groups.stopMergeCheck('别的群')).toBe(false)
    expect(groups.stopMergeCheck(parent)).toBe(true)
    expect(groups.mergeCheck(parent)?.key).toBe(key)
    expect(await merging).toMatchObject({ state: 'check', why: 'stopped' })
    expect([groups.mergeCheck(parent), groups.stopMergeCheck(parent)]).toEqual([undefined, false])
    expect(projectChanged.mock.calls).toEqual([[parent], [parent]])
    expect((await row(groups, key)).thing).toMatchObject({ state: 'open', unmerged: 'stopped' })
    expect(await notes(groups, key)).toEqual(['合回没成：检查被你停下了。项目没有动。'])
    expect(await snapshot(at.dir)).toEqual(before)
  })
})

/** 不真的跑，由用例放行。 */
function held(owns = (_path: string) => false) {
  const waits: { sha: string; pass: () => void }[] = []
  const result = (state: 'passed' | 'stopped') => ({ id: '1', tree: '', commands: '', at: 0, tookMs: 0, state, tail: '' })
  const check = vi.fn<ProjectChecks['check']>((_project, sha, _run, signal) => new Promise(resolve => {
    waits.push({ sha, pass: () => resolve(result('passed')) })
    signal.addEventListener('abort', () => resolve(result('stopped')))
  }))
  return { waits, check, checks: { check, owns } }
}

it('检查和排队期间对这件事说话都不送，说明在查；别的群、别的事照常；查完就能说', async () => {
  const at = await project('exit 0'), { checks, waits, check } = held(), groups = at.open({ checks })
  const one = await at.thing(groups, '价格', '11'), two = await at.thing(groups, '运费', '4'), other = await at.thing(groups, '别的', '一')
  const first = groups.mergeThing(one.key, await stamp(groups, one.key), '合回')
  await until(() => expect(waits).toHaveLength(1))
  const second = groups.mergeThing(two.key, await stamp(groups, two.key), '合回')
  for (const { key } of [one, two]) {
    expect(await groups.say(key, '再改改')).toBe('checking')
    expect((await groups.chat(key))!.messages.some(message => message.text === '再改改')).toBe(false)
  }
  for (const key of [parent, other.key]) { expect(await groups.say(key, '进度怎么样了呢')).toBe('ok'); await idle(groups, key) }
  // 后一件等前一件整个做完才开始算，查的已经是新的项目。
  expect(check).toHaveBeenCalledOnce()
  waits[0]!.pass()
  expect(await first).toMatchObject({ state: 'ok', check: 'passed' })
  await until(() => expect(waits).toHaveLength(2))
  expect(git(at.dir, 'rev-parse', waits[1]!.sha + '^')).toBe(head(at.dir))
  expect(groups.stopMergeCheck(parent)).toBe(true)
  expect(await second).toMatchObject({ state: 'check', why: 'stopped' })
  expect(await groups.say(two.key, '再改改')).toBe('ok')
  await idle(groups, two.key)
  expect(await groups.say(one.key, '再改改')).toBe('closed')
})

it('排着队的那件也能停下，正在查的不受影响，再后面的仍要等', async () => {
  const at = await project('exit 0'), { checks, waits, check } = held(), groups = at.open({ checks })
  const all = [await at.thing(groups, '价格', '11'), await at.thing(groups, '运费', '4'), await at.thing(groups, '别的', '一')]
  const stamps = await Promise.all(all.map(({ key }) => stamp(groups, key)))
  const first = groups.mergeThing(all[0]!.key, stamps[0]!, '合回')
  await until(() => expect(waits).toHaveLength(1))
  const second = groups.mergeThing(all[1]!.key, stamps[1]!, '合回')
  // 和界面上点「停下检查」走同一条路：传的是那件事的，不是项目群的。
  const calls = new ProjectCalls({ project: key => groups.project(key), stopMergeCheck: key => groups.stopMergeCheck(key) } as ProjectHost)
  await until(async () => expect(await calls.call('project-check-stop', [all[1]!.key])).toBe(true))
  expect(await second).toEqual({ state: 'check', why: 'stopped', detail: '' })
  expect(groups.mergeCheck(parent)?.key).toBe(all[0]!.key)
  const third = groups.mergeThing(all[2]!.key, stamps[2]!, '合回')
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(check).toHaveBeenCalledOnce()
  waits[0]!.pass()
  expect(await first).toMatchObject({ state: 'ok' })
  await until(() => expect(waits).toHaveLength(2))
  waits[1]!.pass()
  expect(await third).toMatchObject({ state: 'ok' })
})

it.each([
  ['没存上', new Error('EACCES: permission denied, open'), '检查结果没存上，没有合回。再查一次。'],
  ['硬盘满了', Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }), '电脑硬盘满了，没法检查。腾出一些空间再查一次。'],
])('检查结果%s：不合，说的是大白话，没有英文报错', async (_, error, detail) => {
  const at = await project('exit 0'), groups = at.open({ checks: { check: async () => { throw error }, owns: () => false } }), before = await snapshot(at.dir)
  const { key } = await at.thing(groups, '价格', '11')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toEqual({ state: 'check', why: 'unrun', detail })
  expect(await snapshot(at.dir)).toEqual(before)
  expect((await row(groups, key)).thing).toMatchObject({ unmerged: 'unrun' })
  expect(await notes(groups, key)).toEqual(['合回没成：检查没跑起来。项目没有动。'])
})

it.each([
  ['检查记录', 'checks.json', '检查记录读不出来了。合回前的检查先停用。'],
  ['他点过头的步骤', 'settings.json', '同意过的步骤、网址和用量上限读不出来了。合回前的检查、上线或交付、巡检和用量上限先停用。'],
])('%s坏了：不合，说清是哪一份，原文件不动', async (_, name, detail) => {
  const at = await project('exit 0'), groups = at.open(), before = head(at.dir), { key } = await at.thing(groups, '价格', '11')
  const [folder] = await readdir(join(at.store, 'projects')), path = join(at.store, 'projects', folder!, name)
  await writeFile(path, '坏的')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'check', why: 'unrun', detail })
  expect([head(at.dir), await readFile(path, 'utf8')]).toEqual([before, '坏的'])
})

it('合并后的那份步骤写坏了：不合，说清哪里不对，也不能用「这次不查」绕过去', async () => {
  const at = await project('exit 0'), groups = at.open(), before = head(at.dir), { key } = await at.thing(groups, '项目命令.json', '{')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'check', why: 'unrun', detail: '项目命令.json 现在不能用：格式不对。' })
  expect(head(at.dir)).toBe(before)
})

it.each(['没有这份文件', '文件里没写检查'])('项目没有检查（%s）：先问；他说这次不查才合，只管这一次，群里记下', async reason => {
  const at = await project(), { dir } = at, groups = at.open(), before = await snapshot(dir)
  const { key, copy } = await at.thing(groups, '价格', '11')
  if (reason === '文件里没写检查') await put(copy, '项目命令.json', JSON.stringify({ version: 1, release: { run: 'echo 上', say: '上线' } }))
  const seen = await stamp(groups, key)
  expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'no-check' })
  expect(await snapshot(dir)).toEqual(before)
  expect((await row(groups, key)).thing).not.toHaveProperty('unmerged')
  expect(await notes(groups, key)).toEqual([])
  expect(await groups.mergeThing(key, seen, '合回', false, { unchecked: true })).toEqual({ state: 'ok', sha: head(dir), check: 'skipped' })
  expect(await notes(groups, key)).toEqual(['没有检查就合回项目了。'])
})

it('副本里把检查删了：说清是这件事删的，列出原来那条，不说成还没有；用原来的查，过了才合', async () => {
  const at = await project('原来的查法'), { dir } = at, states: ('failed' | 'passed')[] = ['failed', 'passed']
  const check = vi.fn<ProjectChecks['check']>(async () => ({ id: '1', tree: '', commands: '', at: 0, tookMs: 0, state: states.shift()!, tail: '' })), groups = at.open({ checks: { check, owns: () => false } }), before = await snapshot(dir)
  const { key, copy } = await at.thing(groups, '价格', '11'), was = { run: '原来的查法', say: '算一遍总价' }
  await rm(join(copy, '项目命令.json'))
  const seen = await stamp(groups, key)
  expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'no-check', was: { ...was, here: true, agreed: true } })
  expect(check).not.toHaveBeenCalled()
  expect(await groups.mergeThing(key, seen, '合回', false, { former: true })).toMatchObject({ state: 'check', why: 'failed' })
  expect(await snapshot(dir)).toEqual(before)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { former: true })).toEqual({ state: 'ok', sha: head(dir), check: 'passed' })
  expect(check.mock.calls.map(([, , run]) => run)).toEqual(['原来的查法', '原来的查法'])
  expect(await exists(join(dir, '项目命令.json'))).toBe(false)
  // 下一件没有删过，项目里早就没了：不赖在它头上。
  const next = await at.thing(groups, '运费', '4')
  expect(await groups.mergeThing(next.key, await stamp(groups, next.key), '合回')).toEqual({ state: 'no-check', was: { ...was, agreed: true } })
  expect(await groups.mergeThing(next.key, await stamp(groups, next.key), '合回', false, { unchecked: true })).toEqual({ state: 'ok', sha: head(dir), check: 'skipped' })
})

it('删掉的检查他从来没同意过：照样说清是这件事删的，但不能拿它去查', async () => {
  const at = await project(), check = vi.fn(), groups = at.open({ checks: { check, owns: () => false } })
  await put(at.dir, '项目命令.json', JSON.stringify(file('没看过的')))
  save(at.dir)
  const { key, copy } = await at.thing(groups, '价格', '11')
  await rm(join(copy, '项目命令.json'))
  for (const agreed of [{}, { former: true }] as const)
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, agreed)).toEqual({ state: 'no-check', was: { run: '没看过的', say: '算一遍总价', here: true } })
  expect(check).not.toHaveBeenCalled()
})

it('没查就合进去、还没收尾就退出：重开后群里照样写明没有检查', async () => {
  const at = await project(), { dir, store } = at, groups = at.open(), { key } = await at.thing(groups, '价格', '11')
  const registry = groups as unknown as { merged: () => Promise<void> }
  vi.spyOn(registry, 'merged').mockImplementation(async () => {})
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  await groups.shutdown()
  expect(JSON.parse(await read(store, 'groups.json'))[key].thing.merging).toEqual({ sha: head(dir), branch: 'main', unchecked: true })
  const again = at.open()
  await again.resume()
  expect(await row(again, key)).toMatchObject({ thing: { state: 'merged' }, last: { text: '没有检查就合回项目了。' } })
})

it('没接上检查时和以前一样直接合', async () => {
  const at = await project('exit 1'), groups = at.open({ checks: undefined as never }), { key } = await at.thing(groups, '价格', '11')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toEqual({ state: 'ok', sha: head(at.dir) })
})

it('正在上线时不合回、不提交，说明原因；查的时候开始上线的，查过了也不合', async () => {
  const at = await project('exit 0'), { dir } = at, { checks, waits, check } = held(), busy = vi.fn(() => true), stopPreview = vi.fn(async () => {})
  const groups = at.open({ checks, stopPreview, releases: { busy, steps: async () => [] } })
  const { key, copy } = await at.thing(groups, '价格', '11'), seen = await stamp(groups, key), before = await snapshot(dir)
  expect(await groups.mergeThing(key, seen, '合回')).toEqual({ state: 'busy' })
  expect(busy).toHaveBeenLastCalledWith(parent)
  expect(git(copy, 'status', '--porcelain')).not.toBe('')
  expect(stopPreview).not.toHaveBeenCalled()
  expect(check).not.toHaveBeenCalled()
  expect(await notes(groups, key)).toEqual(['正在上线，做完再合回。'])
  busy.mockReturnValue(false)
  const merging = groups.mergeThing(key, seen, '合回')
  await until(() => expect(waits).toHaveLength(1))
  busy.mockReturnValue(true)
  waits[0]!.pass()
  expect(await merging).toEqual({ state: 'busy' })
  expect(await snapshot(dir)).toEqual(before)
  await put(dir, '价格', '他改的')
  const place = (await groups.changes(parent))!.places[0]!
  expect(await groups.commitChanges(parent, dir, ['价格'], place.stamp, '提交')).toEqual({ state: 'busy' })
  expect(await notes(groups, parent)).toEqual(['正在上线，做完再提交。'])
  expect(head(dir)).toBe(before.head)
  busy.mockReturnValue(false)
  expect(await groups.commitChanges(parent, dir, ['价格'], place.stamp, '提交')).toMatchObject({ state: 'ok' })
})

it('提交好了叫阶段重看一次，顶部和线上那几句才跟着变；没提交成不叫', async () => {
  const at = await project(), { dir } = at, tick = vi.fn(async (_key: string) => {}), groups = at.open({ stages: { tick, interrupt: async () => {}, halt: async () => {} } })
  await put(dir, '价格', '他改的')
  const { stamp } = (await groups.changes(parent))!.places[0]!
  await put(dir, '价格', '又改了')
  await new Promise(resolve => setTimeout(resolve, 100))
  tick.mockClear()
  expect(await groups.commitChanges(parent, dir, ['价格'], stamp, '提交')).toMatchObject({ state: 'changed' })
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(tick).not.toHaveBeenCalled()
  const next = (await groups.changes(parent))!.places[0]!
  expect(await groups.commitChanges(parent, dir, ['价格'], next.stamp, '提交')).toMatchObject({ state: 'ok' })
  await until(() => expect(tick.mock.calls).toEqual([[parent]]))
})

it.each([['没填网址', 'release', undefined, '交付'], ['填了网址', 'release', 'https://example.com', '上线'], ['正在退回', 'rollback', 'https://example.com', '退回']] as const)('%s时不让提交、不让合回，群里写明正在做的是哪样', async (_name, kind, site, word) => {
  const at = await project(), { dir } = at
  const snapshot = async () => ({ limits: { used: 0 }, broken: [], letters: [], patrol: { on: false, gaps: [], ...(site && { site }) }, release: { pending: 0, history: [], now: { id: 'r', kind, version: 1, startedAt: 1, state: 'running' as const } } })
  const groups = at.open({ snapshot, releases: { busy: () => true, steps: async () => [] } })
  await put(dir, '价格', '他改的')
  expect(await groups.commitChanges(parent, dir, ['价格'], await stamp(groups, parent), '提交')).toEqual({ state: 'busy' })
  expect(await notes(groups, parent)).toEqual([`正在${word}，做完再提交。`])
  const { key } = await at.thing(groups, '价格', '11')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toEqual({ state: 'busy' })
  expect(await notes(groups, key)).toEqual([`正在${word}，做完再合回。`])
})

it('自动开工的检查在副本里留下只读的文件夹，也还原得干净，不改检查的结果', async () => {
  const at = await project(), groups = at.open(), { key, copy } = await at.thing(groups, '价格', '11')
  const { thing } = JSON.parse(await read(at.store, 'groups.json'))[key]
  const leave = async () => {
    await mkdir(join(copy, '结果/里'), { recursive: true })
    await put(copy, '结果/里/东西')
    await put(copy, '子目录/说明', '检查改的')
    for (const name of ['结果/里', '子目录']) await chmod(join(copy, name), 0o555)
    return '查完了'
  }
  try {
    expect(await checkCopy(thing, at.home, true, leave)).toBe('查完了')
    expect(await exists(join(copy, '结果'))).toBe(false)
    expect([await read(copy, '子目录/说明'), await read(copy, '价格')]).toEqual(['子目录/说明', '11'])
  } finally { for (const name of ['结果/里', '子目录']) await chmod(join(copy, name), 0o755).catch(() => {}) }
})

it('点头比的是段名、说明和原文的摘要：只换了说明也要再看', async () => {
  const at = await project('exit 0'), { checks, check } = held(), groups = at.open({ checks })
  const said = { ...file('exit 0'), check: { run: 'exit 0', say: '换了说法' } }
  expect(stepDigest('check', said.check)).not.toBe(stepDigest('check', file('exit 0').check!))
  const { key } = await at.thing(groups, '项目命令.json', JSON.stringify(said))
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toMatchObject({ state: 'commands' })
  expect(check).not.toHaveBeenCalled()
})
