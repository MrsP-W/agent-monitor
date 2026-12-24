import { execFileSync } from 'node:child_process'
import { chmod, cp, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as changes from '../../src/main/changes.ts'
import { DraftStore, type Letter } from '../../src/main/draft-store.ts'
import type { Groups } from '../../src/main/groups.ts'
import { sendLetter } from '../../src/main/letters.ts'
import { setup, until } from './groups-fixture.ts'
import { besideCache, besideVenv, handWritten, lostRepos, reports, strayBranch, testedModule, type Lost } from './lost-fixture.ts'

const parent = 'cg-1'
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trimEnd()
const put = (dir: string, name: string, text = name) => writeFile(join(dir, name), text)
const read = (dir: string, name: string) => readFile(join(dir, name), 'utf8')
const save = (dir: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', '修改') }
const row = async (groups: Groups, key: string) => (await groups.groups())!.groups.find(group => group.key === key)!
const idle = async (groups: Groups, key: string) => until(async () => expect(await row(groups, key)).toMatchObject({ busy: false, thing: { state: 'open' } }))
const open = async (groups: Groups, text = '第一句话', files?: string[]) => {
  const result = await groups.openThing(parent, text, files)
  if (result.state !== 'ok') throw new Error(result.state)
  return result.key
}
const place = async (groups: Groups, key: string) => (await groups.changes(key))!.places[0]!
const stamp = async (groups: Groups, key: string) => (await place(groups, key)).stamp
const entries = async (store: string) => JSON.parse(await read(store, 'groups.json'))
const hook = (dir: string, name: string, body: string) => writeFile(join(dir, '.git/hooks', name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 })

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(key, undefined)
})
afterEach(() => vi.unstubAllEnvs())

async function project() {
  const at = await setup(), { dir } = at
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', '测试')
  git(dir, 'config', 'user.email', 'test@example.com')
  await put(dir, '.gitignore', 'node_modules/\n.env\n被忽略\n')
  await put(dir, '主文件')
  await put(dir, '另一个')
  await mkdir(join(dir, '子目录'))
  await put(dir, '子目录/说明')
  save(dir)
  return at
}

async function started() {
  const at = await project(), groups = at.open(), key = await open(groups)
  await idle(groups, key)
  return { ...at, groups, key, copy: (await row(groups, key)).dir }
}

/** 阶段那边每次被叫去重新看，项目正在哪一版。 */
const looked = (groups: Groups, dir: string) => {
  const heads: string[] = []
  Reflect.get(groups, 'options').stages = { tick: async (key: string) => { if (key === parent) heads.push(git(dir, 'rev-parse', 'HEAD')) }, interrupt: async () => {}, halt: async () => {} }
  return heads
}

async function snapshot(dir: string) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(item =>
    item.isFile() && !join(item.parentPath, item.name).startsWith(join(dir, '.git/')))
  return {
    head: git(dir, 'rev-parse', 'HEAD'), branch: git(dir, 'branch', '--show-current'), status: git(dir, 'status', '--porcelain', '-z'),
    index: await readFile(join(dir, '.git/index')),
    files: Object.fromEntries(await Promise.all(files.map(async file => [join(file.parentPath, file.name), await read(file.parentPath, file.name)]))),
  }
}

it('标题取第一句话，跟页面先显示的一样，不从半个词中间断开', async () => {
  const { groups } = await started()
  for (const [text, title] of [
    ['先看看能不能打开。请用 Bash 跑一遍全部检查，再告诉我结果', '先看看能不能打开。'],
    ['把价目表改成两列，手机上改成一列，字号也调大一点', '把价目表改成两列，手机上改成一列，字号也…'],
    ['\n- 改标题\n第二行', '改标题 第二行'],
  ] as const) expect((await row(groups, await open(groups, text))).thing!.title).toBe(title)
})

it('非仓库、还没提交的仓库都不开副本', async () => {
  const at = await setup(), groups = at.open()
  expect(await groups.openThing(parent, '试试')).toEqual({ state: 'no-repo' })
  git(at.dir, 'init', '-q')
  expect(await groups.openThing(parent, '试试')).toEqual({ state: 'no-repo' })
})

it('从群所在子目录开工，带上各层依赖和附件，排除其他忽略文件和项目钩子', async () => {
  const at = await project(), { dir, home } = at
  at.source[0]!.chats[0]!.dir = join(dir, '子目录')
  await hook(dir, 'post-checkout', 'echo 跑过 > 钩子')
  for (const prefix of ['', '子目录']) {
    await mkdir(join(dir, prefix, 'node_modules'))
    await put(dir, join(prefix, 'node_modules/包'))
    await put(dir, join(prefix, '.env'))
  }
  await put(dir, '主文件', '没提交')
  const groups = at.open(), file = await groups.attach(parent, { name: '附件', bytes: Buffer.from('文字') })
  if (typeof file === 'string') throw new Error(file)
  const key = await open(groups, '一二三四五六七八九十一二三四五六七八九十多', [file.id])
  await idle(groups, key)
  const short = key.slice(6, 14), root = join(home, '.agent-monitor/copies', short, basename(dir))
  expect(await row(groups, key)).toMatchObject({ dir: join(root, '子目录'), thing: { title: '一二三四五六七八九十一二三四五六七八九十…' } })
  expect(git(root, 'branch', '--show-current')).toBe('monitor/' + short)
  expect(await read(root, '主文件')).toBe('主文件')
  // 克隆依赖用的是 macOS 的 cp -c，Linux 上没有，副本照建、只是不带依赖。
  if (process.platform === 'darwin') for (const path of ['node_modules/包', '子目录/node_modules/包']) expect(await read(root, path)).toBe(path)
  for (const path of ['.env', '子目录/.env', '钩子']) await expect(lstat(join(root, path))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await groups.chat(key))!.messages[0]!.files).toEqual([file])
  expect(await groups.discard(parent, file.id)).toBe(false)
  const prompt = (await at.calls())[0]!.args.join(' ')
  for (const term of [dir, '工作树', git(dir, 'rev-parse', 'HEAD'), 'git merge main', '合回']) expect(prompt).toContain(term)
  await groups.say(key, '事件：' + JSON.stringify(['【分工】目标：前一个', '【分工】目标：现在的目标', { type: 'result', subtype: 'success' }]))
  await until(async () => expect((await row(groups, key)).thing?.title).toBe('现在的目标'))
})

it('四个同时开只放行三个，闲下来再同时发话也和原群共用三个名额', async () => {
  const at = await project(), groups = at.open()
  const results = await Promise.all(Array.from({ length: 4 }, () => groups.openThing(parent, '一直干')))
  expect(results.map(result => result.state)).toEqual(['ok', 'ok', 'ok', 'full'])
  const keys = results.flatMap(result => result.state === 'ok' ? [result.key] : [])
  await until(async () => expect(await at.calls()).toHaveLength(3))
  expect(await groups.say(parent, '一直干')).toBe('full')
  for (const key of keys) expect(await groups.say(key, '交回')).toBe('ok')
  await Promise.all(keys.map(key => idle(groups, key)))
  expect(await Promise.all([parent, ...keys].map(key => groups.say(key, '一直干')))).toEqual(['ok', 'ok', 'ok', 'full'])
  expect(await groups.halt(parent)).toBe(true)
  expect((await row(groups, keys[0]!)).busy).toBe(true)
})

it('同仓库同时开两件事并删除旧副本，工作树登记和删除都不重叠', async () => {
  const at = await started(), { groups } = at
  const { commands, trees } = changes
  const order: string[] = []
  const opened = Promise.withResolvers<void>()
  const observe = (run: changes.Tree['git']): changes.Tree['git'] => async (args, options) => {
    const action = args[args.indexOf('worktree') + 1]
    if (!args.includes('worktree') || (action !== 'add' && action !== 'remove')) return run(args, options)
    order.push(action + ' 开始')
    // 让删除和两次创建都准备好，拖慢登记命令，直接检查它们是否重叠。
    if (action === 'remove') await opened.promise
    await new Promise(resolve => setTimeout(resolve, 150))
    const output = await run(args, options)
    order.push(action + ' 结束')
    return output
  }
  const create = vi.spyOn(changes, 'commands').mockImplementation((dir, env) => observe(commands(dir, env)))
  const remove = vi.spyOn(changes, 'trees').mockImplementation(async (dir, home) => {
    const result = await trees(dir, home)
    result.main.git = observe(result.main.git)
    return result
  })
  try {
    const dropped = groups.dropThing(at.key)
    await until(() => expect(order[0]).toBe('remove 开始'))
    const keys = await Promise.all(['甲', '乙'].map(text => open(groups, text)))
    opened.resolve()
    expect(await dropped).toBe(true)
    await Promise.all(keys.map(key => idle(groups, key)))
    expect(order).toEqual(['remove 开始', 'remove 结束', 'add 开始', 'add 结束', 'add 开始', 'add 结束'])
    expect(await at.calls()).toHaveLength(3)
  } finally {
    opened.resolve()
    create.mockRestore()
    remove.mockRestore()
  }
})

it('另开的事建好了，Claude 却没登录：写明原因和要他做什么', async () => {
  const at = await project(), groups = at.open()
  at.available.mockResolvedValue({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  const key = await open(groups, '改首页')
  await until(async () => expect((await groups.chat(key))!.messages.at(-1)).toMatchObject({ kind: 'failed', text: '副本已建好，第一句话没送到：Claude Code 还没登录。登录好以后在这里再说一遍。' }))
})

it('还在建副本时点都停下：不开工，说明第一句没送到，好让页面放回原话', async () => {
  const at = await project(), groups = at.open(), built = Promise.withResolvers<void>(), started = vi.fn()
  const things = await import('../../src/main/things.ts'), real = things.createCopy
  const create = vi.spyOn(things, 'createCopy').mockImplementation(async (...args) => { started(); await built.promise; return real(...args) })
  try {
    const key = await open(groups, '很长的一段要求')
    await until(() => expect(started).toHaveBeenCalled())
    expect(await groups.halt(key)).toBe(true)
    built.resolve()
    await until(async () => expect((await row(groups, key)).thing?.state).toBe('open'))
    await until(async () => expect((await groups.chat(key))!.messages).toContainEqual(expect.objectContaining({ kind: 'failed', text: '副本已建好，第一句话没能送给 Claude Code。' })))
    expect((await groups.chat(key))!.messages.some(message => message.from === 'me')).toBe(false)
    await expect(at.calls()).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { built.resolve(); create.mockRestore() }
})

it.each(['正常送到', '没登录', '没建成副本', '建副本时点都停下', '建副本时退出'])('另开一件事，第一句真的进了群才清掉原话，没进的重开后放得回来：%s', async how => {
  const at = await project(), built = Promise.withResolvers<void>(), started = vi.fn(), settled = vi.fn(), data = join(at.home, 'data')
  const things = await import('../../src/main/things.ts'), real = things.createCopy
  const create = vi.spyOn(things, 'createCopy').mockImplementation(async (...args) => { started(); await built.promise; if (how === '没建成副本') throw new Error('磁盘满了'); return real(...args) })
  // 和主程序「另开一件」那一处一样接。
  const hand = (groups: Groups, letter: Letter) => sendLetter(letter, { drafts: new DraftStore(data), groups, hand: () => groups.openThing(parent, letter.text, [], false, undefined, letter.id),
    taken: ({ state }) => state === 'ok', later: { arrived: () => groups.arrived(letter.id), settled } })
  const left = async (dir: string, groups: Groups) => { const store = new DraftStore(dir); await store.settle(one => groups.delivered(one)); return (await store.read()).letters }
  const letter: Letter = { id: '11111111-1111-4111-8111-111111111111', root: parent, key: parent, at: 1, text: '把首页改成红色\n第二行也要在', apart: true }
  try {
    const groups = at.open(), opened = await hand(groups, letter)
    if (opened === 'unsaved' || opened.state !== 'ok') throw new Error(JSON.stringify(opened))
    await until(() => expect(started).toHaveBeenCalled())
    // 副本还在建，这时断电：原话还在盘上。
    await cp(data, join(at.home, '断电'), { recursive: true })
    expect(await left(join(at.home, '断电'), groups)).toEqual([letter])
    expect(settled).not.toHaveBeenCalled()
    if (how === '没登录') at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
    if (how === '建副本时点都停下') expect(await groups.halt(opened.key)).toBe(true)
    const closing = how === '建副本时退出' && groups.shutdown()
    built.resolve()
    await closing
    await until(() => expect(settled).toHaveBeenCalledOnce())
    await groups.shutdown()
  } finally { built.resolve(); create.mockRestore() }
  const again = at.open()
  await again.resume()
  const kept = await left(data, again)
  expect(kept).toEqual(how === '正常送到' ? [] : [letter])
  if (how !== '正常送到') {
    // 放回去再发，用原来的编号。
    expect(await hand(again, kept[0]!)).toMatchObject({ state: 'ok' })
    await until(() => expect(settled).toHaveBeenCalledTimes(2))
    expect(await left(data, again)).toEqual([])
  }
  // 只有一件事真的收到了这句。对面写下收到了什么，比群里记下晚一点。
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const keys = (await again.groups())!.groups.filter(group => group.thing).map(group => group.key)
  expect((await Promise.all(keys.map(async key => (await again.chat(key))!.messages.filter(message => message.id === letter.id)))).flat()).toHaveLength(1)
})

it('两件事同时发话，各用各的会话、目录和记录', async () => {
  const at = await project(), groups = at.open()
  const keys = await Promise.all(['甲', '乙'].map(text => open(groups, text)))
  await Promise.all(keys.map(key => idle(groups, key)))
  await Promise.all(keys.map((key, i) => groups.say(key, '继续' + i)))
  await Promise.all(keys.map(key => idle(groups, key)))
  const rows = await Promise.all(keys.map(key => row(groups, key)))
  expect(rows[0]!.dir).not.toBe(rows[1]!.dir)
  expect(rows[0]!.sessions![0]).not.toBe(rows[1]!.sessions![0])
  for (const [i, key] of keys.entries()) {
    const first = ['甲', '乙'][i]
    expect((await groups.chat(key))!.messages.map(m => m.text)).toEqual([first, '答：' + first, '继续' + i, '答：继续' + i])
  }
})

it('同一个编号的第一句只开一件：正在开、已经开好、重开以后都返回同一件，没送进去的接着送', async () => {
  const at = await project(), groups = at.open(), first = '11111111-1111-4111-8111-111111111111'
  expect(await groups.openThing(parent, '你好', [], false, undefined, '编号')).toEqual({ state: 'failed' })
  const start = () => groups.openThing(parent, '你好', [], false, undefined, first)
  const [one, two] = await Promise.all([start(), start()])
  if (one!.state !== 'ok') throw new Error(one!.state)
  expect(two).toEqual(one)
  await idle(groups, one!.key)
  expect(await start()).toEqual(one)
  await groups.shutdown()
  const letter = { id: first, root: parent, key: parent, at: 1, text: '你好', apart: true as const }
  const again = at.open()
  expect(await again.delivered(letter)).toBe('sent')
  expect(await again.delivered({ ...letter, id: first.replace('1', '2') })).toBe('unsent')
  expect(await again.openThing(parent, '你好', [], false, undefined, first)).toEqual(one)
  // 界面靠它认出刚发的那句开成了哪一件。
  expect((await row(again, (one as { key: string }).key)).thing!.first).toBe(first)
  expect(await at.texts()).toHaveLength(1)
  await again.shutdown()
  // 副本开好了，第一句还没送到就断了：送进原来那件，不另开。
  const store = await entries(at.store)
  delete store[one!.key].session
  await put(at.store, 'groups.json', JSON.stringify(store))
  await rm(again['logPath'](one!.key))
  const last = at.open()
  expect(await last.delivered(letter)).toBe('unsent')
  expect(await last.openThing(parent, '你好', [], false, undefined, first)).toEqual(one)
  await until(async () => expect(await at.texts()).toHaveLength(2))
  expect(Object.keys(await entries(at.store)).filter(key => key.startsWith('thing:'))).toEqual([one!.key])
})

it('另开的第一句说不准有没有送到，再发前对话记录才出现：认出来已经送到，Claude 只收到一次', async () => {
  const at = await project(), groups = at.open(), first = '11111111-1111-4111-8111-111111111111'
  const letter = { id: first, root: parent, key: parent, at: 1, text: '你好', apart: true as const }
  const one = await groups.openThing(parent, '你好', [], true, undefined, first)
  if (one.state !== 'ok') throw new Error(one.state)
  await idle(groups, one.key)
  await groups.shutdown()
  // 写进管道、还没记进群就断了，对话记录过一会儿才写出来。
  const log = join(at.project, (await entries(at.store))[one.key].session + '.jsonl')
  await rm(groups['logPath'](one.key))
  await rename(log, log + '.晚到')
  const again = at.open()
  expect(await again.delivered(letter)).toBe('unsure')
  await rename(log + '.晚到', log)
  expect(await again.openThing(parent, '你好', [], true, undefined, first)).toEqual(one)
  expect(await again.arrived(first)).toBe(true)
  expect((await again.chat(one.key))!.messages).toMatchObject([{ id: first, from: 'me', text: '你好', look: true }])
  expect(await at.texts()).toHaveLength(1)
})

it('带附件另开、第一次没建成副本：放回去再发能开成，附件还在', async () => {
  const at = await project(), groups = at.open(), first = '11111111-1111-4111-8111-111111111111'
  const file = await groups.attach(parent, { name: '附件', bytes: Buffer.from('文字') })
  if (typeof file === 'string') throw new Error(file)
  const things = await import('../../src/main/things.ts'), real = things.createCopy, noted = Promise.withResolvers<void>(), built = Promise.withResolvers<void>()
  const create = vi.spyOn(things, 'createCopy').mockRejectedValueOnce(new Error('磁盘满了')).mockImplementationOnce(async (...args) => { await built.promise; return real(...args) })
  // 已经显示没建成、说明还没写进群，他就再发了。
  const inner = groups as unknown as { post: (...args: unknown[]) => Promise<void> }, post = inner.post.bind(groups)
  vi.spyOn(inner, 'post').mockImplementationOnce(async (...args) => { await noted.promise; return post(...args) })
  try {
    const failed = await groups.openThing(parent, '照附件改', [file.id], false, undefined, first)
    if (failed.state !== 'ok') throw new Error(failed.state)
    await until(async () => expect((await row(groups, failed.key)).thing?.state).toBe('failed'))
    const opened = await groups.openThing(parent, '照附件改', [file.id], false, undefined, first)
    if (opened.state !== 'ok') throw new Error(opened.state)
    expect(opened.key).not.toBe(failed.key)
    noted.resolve()
    await until(async () => expect((await groups.chat(failed.key))!.messages.at(-1)).toMatchObject({ kind: 'failed', text: expect.stringContaining('磁盘满了') }))
    await new Promise(resolve => setTimeout(resolve, 50))
    // 前一件收尾，不能把正在开的这件说成没送到。
    const arrived = groups.arrived(first)
    built.resolve()
    expect(await arrived).toBe(true)
    await idle(groups, opened.key)
    expect((await groups.chat(opened.key))!.messages[0]).toMatchObject({ id: first, files: [file] })
    expect((await at.texts())[0]).toContain('附件：')
  } finally { noted.resolve(); built.resolve(); create.mockRestore() }
})

it.each([
  ['另外：\n把首页的字调大一点', '另外： 把首页的字调大一点'], ['改一下\n\n好\n首页的字太小', '改一下 好 首页的字太小'], ['下面这几处都要改一改：\n一、标题', '下面这几处都要改一改： 一、标题'],
  ['把首页的字调大一点\n再把按钮换成蓝色', '把首页的字调大一点'], ['改一下', '改一下'], ['好的。把首页的字调大一点', '好的。把首页的字调大一点'],
])('另开一件的标题：第一行看不出是什么事才接着取下一行（%j）', async (words, title) => {
  const at = await project(), groups = at.open()
  expect(await row(groups, await open(groups, words))).toMatchObject({ thing: { title } })
})

it('同一个编号的那件已经不要了，再点开出新的一件，助手真的收到', async () => {
  const at = await project(), groups = at.open(), first = '11111111-1111-4111-8111-111111111111'
  const ask = async () => { const opened = await groups.openThing(parent, '网站打不开，查一下原因\nhttps://example.com 从 10:00 起打不开。', [], true, '', first, 'investigate'); if (opened.state !== 'ok') throw new Error(opened.state); return opened.key }
  const one = await ask()
  await idle(groups, one)
  // 标题只取第一行，后面的网址不算。
  expect(await row(groups, one)).toMatchObject({ thing: { title: '网站打不开，查一下原因' } })
  expect(await ask()).toBe(one)
  expect(await groups.dropThing(one)).toBe(true)
  const two = await ask()
  expect(two).not.toBe(one)
  await idle(groups, two)
  expect(await groups.arrived(first)).toBe(true)
  expect(await ask()).toBe(two)
  expect(await at.texts()).toHaveLength(2)
})

it('项目已前进时合成一个提交，保留无关的暂存和工作区内容，成果链接跟随项目', async () => {
  const { dir, key, groups, copy, openPath } = await started()
  await put(copy, '主文件', '已提交')
  save(copy)
  await put(copy, '子目录/说明', '还没提交')
  await put(copy, '成果.md')
  const view = await place(groups, key)
  expect(view).toMatchObject({ main: true, commits: [], id: copy })
  expect(view.files.map(file => file.path)).toEqual(['主文件', '子目录/说明', '成果.md'])
  for (const file of view.files) expect((await groups.changeText(key, copy, file.path))?.hunks.length).toBe(1)
  expect((await groups.changes(parent))!.places.map(place => place.id)).toEqual([dir])
  for (const id of [parent, key]) expect(await groups.commitChanges(id, copy, ['成果.md'], view.stamp, '提交')).toEqual({ state: 'failed' })
  await groups.say(key, '事件：' + JSON.stringify(['【总结】好了\n成果：说明 | ' + join(copy, '成果.md'), { type: 'result', subtype: 'success' }]))
  await idle(groups, key)
  const message = (await groups.chat(key))!.messages.at(-1)!
  await put(dir, '前进')
  save(dir)
  const head = git(dir, 'rev-parse', 'HEAD')
  await put(dir, '另一个', '已暂存')
  git(dir, 'add', '另一个')
  await put(dir, '另一个', '未暂存')
  await hook(dir, 'post-merge', 'echo 跑过 > 钩子')
  const heads = looked(groups, dir)
  expect(await groups.mergeThing(key, view.stamp, '这件事', false, { unchecked: true })).toEqual({ state: 'ok', sha: git(dir, 'rev-parse', 'HEAD'), check: 'skipped' })
  // 合完再看一次：群顶部那一条、线上差几处都要跟着换。
  await until(() => expect(heads).toContain(git(dir, 'rev-parse', 'HEAD')))
  expect(git(dir, 'log', '-1', '--format=%P %s')).toBe(head + ' 这件事')
  expect(git(dir, 'status', '--porcelain', '-z')).toBe('MM 另一个\0')
  expect(git(dir, 'show', ':另一个')).toBe('已暂存')
  expect(await read(dir, '另一个')).toBe('未暂存')
  expect(await read(dir, '主文件')).toBe('已提交')
  expect(await read(dir, '子目录/说明')).toBe('还没提交')
  expect(await read(dir, '前进')).toBe('前进')
  expect(await row(groups, key)).toMatchObject({ thing: { state: 'merged', closedAt: expect.any(Number) }, last: { text: '没有检查就合回项目了。' } })
  expect(await groups.say(key, '继续')).toBe('closed')
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
  expect(await groups.openResult(key, message.id, 0)).toBe(true)
  expect(openPath).toHaveBeenCalledWith(join(dir, '成果.md'))
})

it.each([
  ['两边冲突', 'conflict'], ['工作区重叠', 'overlap'], ['暂存区重叠', 'overlap'], ['被忽略文件同名', 'overlap'],
  ['看过后工作区又改了', 'changed'], ['看过后又提交', 'changed'], ['密钥文件', 'secret'], ['提交检查拒绝', 'refused'],
  ['没有身份', 'identity'], ['没有改动', 'empty'], ['不在分支上', 'no-branch'], ['变基中', 'no-branch'],
] as const)('%s 时保留群分支、暂存区和所有文件', async (reason, state) => {
  const { dir, groups, key, copy } = await started()
  const name = reason === '密钥文件' ? '证书.pem' : reason === '被忽略文件同名' ? '被忽略' : '主文件'
  if (state !== 'empty') await put(copy, name, '副本的内容')
  if (reason === '被忽略文件同名') git(copy, 'add', '-f', name)
  if (state === 'conflict' || state === 'overlap') await put(dir, name, '项目的内容')
  if (state === 'conflict') save(dir)
  if (reason === '暂存区重叠') git(dir, 'add', name)
  if (state === 'refused') await hook(dir, 'pre-commit', 'echo 不通过 >&2; exit 1')
  if (state === 'identity') git(dir, 'config', '--unset', 'user.email')
  if (reason === '不在分支上') git(dir, 'switch', '--detach')
  if (reason === '变基中') await mkdir(join(dir, '.git/rebase-merge'))
  const checked = await stamp(groups, key)
  if (reason === '看过后工作区又改了') await put(copy, name, '再改')
  if (reason === '看过后又提交') git(copy, 'commit', '--allow-empty', '-qm', '空提交')
  const before = await snapshot(dir)
  const result = await groups.mergeThing(key, checked, '合回', false, { unchecked: true })
  expect(await snapshot(dir)).toEqual(before)
  expect(result).toMatchObject({ state })
  if (state === 'refused') expect(result).toMatchObject({ detail: expect.stringContaining('不通过') })
  if (['conflict', 'overlap', 'secret'].includes(state)) expect(result).toMatchObject({ paths: [name] })
  expect(await read(copy, name)).toBe(state === 'empty' ? name : reason === '看过后工作区又改了' ? '再改' : '副本的内容')
  expect((await row(groups, key)).thing?.state).toBe('open')
  if (state === 'secret') expect((await groups.mergeThing(key, checked, '确认', true, { unchecked: true })).state).toBe('ok')
})

it('不要时停掉这件事、清掉副本和分支，留着记录', async () => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '未提交')
  await groups.say(key, '一直干')
  expect(await groups.dropThing(key)).toBe(true)
  expect(await row(groups, key)).toMatchObject({ thing: { state: 'dropped', closedAt: expect.any(Number) }, last: { kind: 'status', text: '这件事不要了，副本已经删掉。' } })
  expect(await groups.say(key, '再来')).toBe('closed')
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
})

it('在副本里换过分支，照样能看改动和合回', async () => {
  const { dir, groups, key, copy } = await started()
  git(copy, 'switch', '-qc', '另一条分支')
  await put(copy, '主文件', '换分支后改的')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '主文件')).toBe('换分支后改的')
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('换过分支、建到一半还上着锁的副本也能不要，换过去的分支留着', async () => {
  const { dir, groups, key, copy } = await started()
  git(copy, 'switch', '-qc', '另一条分支')
  git(dir, 'worktree', 'lock', '--reason', 'initializing', copy)
  expect(await groups.dropThing(key)).toBe(true)
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
  expect(git(dir, 'branch', '--list', '另一条分支')).toContain('另一条分支')
})

it.each(['副本', '项目'])('%s正被别的 Git 操作占着时说清楚，不碰那把锁，放开后照常合回', async where => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '主文件', '新内容')
  const lock = join(git(where === '副本' ? copy : dir, 'rev-parse', '--absolute-git-dir'), 'index.lock')
  await writeFile(lock, '别人的锁')
  const before = git(dir, 'rev-parse', 'HEAD')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'locked' })
  expect(await readFile(lock, 'utf8')).toBe('别人的锁')
  expect(git(dir, 'rev-parse', 'HEAD')).toBe(before)
  await rm(lock)
  expect((await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).state).toBe('ok')
  expect(await read(dir, '主文件')).toBe('新内容')
})

it('退出时等正在进行的合回收尾', async () => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '主文件', '新内容')
  await hook(dir, 'pre-commit', 'touch "' + join(dir, '.git/在检查') + '"\nsleep 1')
  const request = groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })
  await until(() => lstat(join(dir, '.git/在检查')))
  expect(groups.count).toBe(1)
  await groups.shutdown()
  expect(await read(dir, '主文件')).toBe('新内容')
  expect(git(dir, 'status', '--porcelain')).toBe('')
  expect((await request).state).toBe('ok')
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('副本路径被别的目录占用时不删', async () => {
  const { groups, key, copy } = await started()
  await rename(copy, copy + '移走')
  await mkdir(copy)
  await put(copy, '别人的文件')
  expect(await groups.dropThing(key)).toBe(false)
  expect(await read(copy, '别人的文件')).toBe('别人的文件')
})

it.each(['已经合进、没收尾', '旧版合回、副本还在'])('重启时正在收尾的一件，这时说话、点「不要了」都不插进来，收完照常：%s', async how => {
  const { dir, store, open, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  save(copy)
  git(dir, 'merge', '-q', '--ff-only', git(copy, 'rev-parse', 'HEAD'))
  await groups.shutdown()
  const saved = await entries(store)
  if (how === '已经合进、没收尾') saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  else Object.assign(saved[key].thing, { state: 'merged', closedAt: Date.now() + 1000 })
  await put(store, 'groups.json', JSON.stringify(saved))
  const again = open(), gate = Promise.withResolvers<void>(), keep = again['keepStray'].bind(again)
  // 卡在成果带走以后、删副本以前。
  const slow = vi.spyOn(again as unknown as { keepStray: typeof keep }, 'keepStray').mockImplementationOnce(async thing => { await gate.promise; return keep(thing) })
  const resumed = again.resume()
  await until(() => expect(slow).toHaveBeenCalled())
  expect(await again.say(key, '再改一处')).not.toBe('ok')
  expect(await again.dropThing(key)).toBe(false)
  expect(await exists(copy)).toBe(true)
  gate.resolve()
  await resumed
  expect((await row(again, key)).thing?.state).toBe('merged')
  expect(await exists(copy)).toBe(false)
  expect((await again.chat(key))!.messages.map(message => message.text)).not.toContain('再改一处')
})

it('写文件工具不能通过绝对路径和符号链接写入原项目', async () => {
  const { groups, key, copy, dir } = await started()
  await symlink(dir, join(copy, '链接'))
  await symlink(join(dir, '不存在'), join(copy, '新文件'))
  for (const [tool, target] of [['Write', join(dir, '新文件')], ['Edit', '链接/主文件'], ['MultiEdit', '新文件'], ['NotebookEdit', '链接/新目录/笔记']]) {
    const input = { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: target }
    await groups.say(key, '动手：' + JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }))
    await idle(groups, key)
    const reply = (await groups.chat(key))!.messages.at(-1)!.text
    expect(reply).toContain('"permissionDecision":"deny"')
    expect(reply).toContain('原文件夹')
  }
  // 会跑命令的工具没有要写的文件，不能当成写不明的地方拦下。
  for (const tool of ['Bash', 'Monitor']) {
    await groups.say(key, '动手：' + JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command: 'pnpm build' } }))
    await idle(groups, key)
    expect((await groups.chat(key))!.messages.at(-1)!.text, tool).not.toContain('deny')
  }
})

it('重启后在原副本接回中断的话', async () => {
  const at = await started()
  await at.groups.say(at.key, '一直干')
  await until(async () => expect(await at.texts()).toContain('一直干'))
  await at.groups.shutdown()
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.calls()).at(-1)).toMatchObject({ cwd: at.copy, args: expect.arrayContaining(['--resume']) }))
  expect((await again.chat(at.key))!.messages.some(m => m.text === '监控台重启了，接着干。')).toBe(true)
})

it('重启后清掉准备中的工作树，保留失败记录并允许不要', async () => {
  const { store, open, groups, key, copy } = await started()
  await groups.shutdown()
  const saved = await entries(store)
  saved[key].thing.state = 'preparing'
  await put(store, 'groups.json', JSON.stringify(saved))
  const again = open()
  expect(await again.say(key, '继续')).toBe('failed')
  await again.resume()
  expect(await row(again, key)).toMatchObject({ thing: { state: 'failed' }, last: { kind: 'failed' } })
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await again.say(key, '继续')).toBe('failed')
  expect(await again.dropThing(key)).toBe(true)
})

it('重启后认出群分支已经包含合回提交，记成已合回并清掉副本', async () => {
  const { dir, store, open, groups, key, copy } = await started()
  await groups.shutdown()
  const saved = await entries(store)
  await put(dir, '已合回')
  save(dir)
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(store, 'groups.json', JSON.stringify(saved))
  await put(dir, '又前进')
  save(dir)
  const again = open()
  await again.resume()
  expect(await row(again, key)).toMatchObject({ thing: { state: 'merged' }, last: { text: '已经合回项目了。' } })
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await again.mergeThing(key, '', '再合一次', false, { unchecked: true })).state).toBe('failed')
})

it('群子目录还没有入库时报告建副本失败，清掉半成品', async () => {
  const at = await project(), dir = join(at.dir, '没提交')
  await mkdir(dir)
  at.source[0]!.chats[0]!.dir = dir
  const groups = at.open(), key = await open(groups)
  await until(async () => expect(await row(groups, key)).toMatchObject({ thing: { state: 'failed' }, last: { kind: 'failed', text: expect.stringContaining('文件夹') } }))
  expect(git(at.dir, 'branch', '--list', 'monitor/*')).toBe('')
  expect(await groups.dropThing(key)).toBe(true)
})

it('试合后群分支又前进时不覆盖新提交', async () => {
  const { groups, dir, copy, key, store } = await started()
  await put(copy, '主文件', '副本内容')
  let advanced: Awaited<ReturnType<typeof snapshot>> | undefined
  const registry = groups as unknown as { save: () => Promise<void> }
  const saveIndex = registry.save.bind(groups)
  vi.spyOn(registry, 'save').mockImplementation(async () => {
    await saveIndex()
    if (!advanced && (await entries(store))[key].thing.merging) {
      await put(dir, '外部改动')
      save(dir)
      advanced = await snapshot(dir)
    }
  })
  expect(await groups.mergeThing(key, await stamp(groups, key), '试合', false, { unchecked: true })).toEqual({ state: 'changed' })
  expect(await snapshot(dir)).toEqual(advanced)
  expect(await read(copy, '主文件')).toBe('副本内容')
})

const inner = async (dir: string, name: string, committed = true) => {
  const at = join(dir, name)
  await mkdir(at, { recursive: true })
  git(at, 'init', '-q', '-b', 'main')
  git(at, 'config', 'user.name', '测试')
  git(at, 'config', 'user.email', 'test@example.com')
  await put(at, '页面.js', '辛苦写的代码')
  if (committed) save(at)
  return at
}
const exists = (path: string) => lstat(path).then(() => true, () => false)

it('合回时先把没入库的成果复制到项目同一位置，再删副本；依赖、缓存和检查留下的不管，成果照样能打开', async () => {
  const { dir, groups, key, copy, openPath } = await started()
  await writeFile(join(dir, '.git/info/exclude'), '成果/\n缓存/\n.venv/\ncoverage/\n.eslintcache\n*.tsbuildinfo\ndist/\n')
  await put(copy, '主文件', '改了代码')
  await mkdir(join(copy, '成果/深一层'), { recursive: true })
  await put(copy, '成果/报告.pdf', '报告')
  await put(copy, '成果/深一层/表格.csv', '表格')
  await symlink('报告.pdf', join(copy, '成果/最新'))
  await put(copy, '被忽略', '没入库')
  for (const [path, tag] of [['node_modules/包', '包'], ['缓存', 'CACHEDIR.TAG'], ['.venv', 'pyvenv.cfg'], ['coverage', 'lcov.info'], ['', '.eslintcache'], ['', 'tsconfig.tsbuildinfo'], ['dist', '网页.html']] as const) {
    await mkdir(join(copy, path), { recursive: true })
    await put(copy, join(path, tag))
  }
  await groups.say(key, '事件：' + JSON.stringify(['【总结】好了\n成果：报告 | ' + join(copy, '成果/报告.pdf'), { type: 'result', subtype: 'success' }]))
  await idle(groups, key)
  const message = (await groups.chat(key))!.messages.at(-1)!
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '成果/报告.pdf')).toBe('报告')
  expect(await read(dir, '成果/深一层/表格.csv')).toBe('表格')
  expect(await read(dir, '成果/最新')).toBe('报告')
  expect(await read(dir, '被忽略')).toBe('没入库')
  for (const path of ['node_modules', '缓存', '.venv', 'coverage', '.eslintcache', 'tsconfig.tsbuildinfo']) expect(await exists(join(dir, path))).toBe(false)
  // 构建出来的可能就是要交的东西，照样带过去。
  expect(await read(dir, 'dist/网页.html')).toBe('dist/网页.html')
  expect(git(dir, 'status', '--porcelain')).toBe('')
  expect(await exists(copy)).toBe(false)
  expect(await groups.openResult(key, message.id, 0)).toBe(true)
  expect(openPath).toHaveBeenCalledWith(join(dir, '成果/报告.pdf'))
})

it('没入库的文件和项目里同名不同内容、像密钥、位置被占时停下列名单，项目和副本都不动；答应了才合，名单变了要重新问', async () => {
  const { dir, groups, key, copy } = await started()
  await writeFile(join(dir, '.git/info/exclude'), '成果/\n一样\n')
  for (const at of [dir, copy]) await put(at, '一样', '相同')
  await put(copy, '主文件', '改了代码')
  await put(dir, '被忽略', '项目的')
  await put(copy, '被忽略', '副本的')
  await put(copy, '.env', '密钥')
  await put(dir, '成果', '项目里是文件')
  await mkdir(join(copy, '成果'))
  await put(copy, '成果/报告')
  const checked = await stamp(groups, key), before = await snapshot(dir)
  const result = await groups.mergeThing(key, checked, '合回', false, { unchecked: true })
  expect(result).toEqual({ state: 'left', total: 3, mark: expect.any(String), files: expect.arrayContaining([
    { path: '.env', why: 'secret' }, { path: '被忽略', why: 'differs' }, { path: '成果/报告', why: 'differs' }]) })
  if (result.state !== 'left') throw new Error()
  expect(await snapshot(dir)).toEqual(before)
  expect(await read(copy, '.env')).toBe('密钥')
  await put(copy, '被忽略', '副本又改了一次')
  const again = await groups.mergeThing(key, checked, '合回', false, { left: result.mark, unchecked: true })
  expect(again).toMatchObject({ state: 'left', total: 3 })
  expect(await snapshot(dir)).toEqual(before)
  if (again.state !== 'left') throw new Error()
  expect(await groups.mergeThing(key, checked, '合回', false, { left: again.mark, unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '被忽略')).toBe('项目的')
  expect(await exists(join(dir, '.env'))).toBe(false)
  expect(await exists(copy)).toBe(false)
})

it.each(['没改过', '改过'])('助手把项目里的文件夹从版本里拿掉并忽略、内容%s，合回后文件还在项目里', async reason => {
  const { dir, groups, key, copy } = await started()
  git(copy, 'rm', '-rq', '--cached', '子目录')
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n子目录/\n')
  if (reason === '改过') await put(copy, '子目录/说明', '新内容')
  await put(copy, '被忽略', '成果')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '子目录/说明')).toBe(reason === '改过' ? '新内容' : '子目录/说明')
  expect(await read(dir, '被忽略')).toBe('成果')
  expect(git(dir, 'ls-files', '子目录')).toBe('')
  expect(git(dir, 'status', '--porcelain')).toBe('')
  expect(await exists(copy)).toBe(false)
})

it('从版本里拿掉的是带缓存标记的文件夹或依赖目录，合回后也还在项目里；只改了大小写、换成链接的不受影响', async () => {
  const at = await project(), { dir } = at
  for (const [path, name] of [['工具', 'pyvenv.cfg'], ['工具', '脚本.py'], ['node_modules/包', '入口.js'], ['Docs', '说明'], ['旧夹', '文件']] as const) {
    await mkdir(join(dir, path), { recursive: true })
    await put(dir, join(path, name))
  }
  git(dir, 'add', '-Af')
  save(dir)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, 'rm', '-rq', '--cached', '工具', 'node_modules')
  git(copy, 'mv', 'Docs', '临时')
  git(copy, 'mv', '临时', 'docs')
  git(copy, 'mv', '旧夹', '新夹')
  await symlink('新夹', join(copy, '旧夹'))
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n工具/\n')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  for (const path of ['工具/脚本.py', '工具/pyvenv.cfg', 'node_modules/包/入口.js']) expect(await read(dir, path)).toBe(path)
  expect(await read(dir, 'docs/说明')).toBe('Docs/说明')
  expect(await read(dir, '旧夹/文件')).toBe('旧夹/文件')
  expect(git(dir, 'status', '--porcelain')).toBe('')
})

it('从版本里拿掉的密钥文件没改过就放回项目；改过的列出来，写明项目里原来那份也会删', async () => {
  const at = await project(), { dir } = at
  git(dir, 'rm', '-q', '--cached', '.gitignore')
  await put(dir, '.gitignore', '被忽略\n')
  for (const name of ['.env', '密钥.pem']) await put(dir, name, '原来的')
  save(dir)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, 'rm', '-q', '--cached', '.env', '密钥.pem')
  await put(copy, '.gitignore', '被忽略\n.env\n*.pem\n')
  await put(copy, '密钥.pem', '新的')
  const checked = await stamp(groups, key), before = await snapshot(dir)
  // 删掉像存密码的文件也要先确认。
  const result = await groups.mergeThing(key, checked, '合回', true, { unchecked: true })
  expect(result).toMatchObject({ state: 'left', files: [{ path: '密钥.pem', why: 'secret', gone: true }] })
  expect(await snapshot(dir)).toEqual(before)
  if (result.state !== 'left') throw new Error()
  expect(await groups.mergeThing(key, checked, '合回', true, { left: result.mark, unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '.env')).toBe('原来的')
  expect(await exists(join(dir, '密钥.pem'))).toBe(false)
})

it('从版本里拿掉的文件没能放回项目时照实说，副本留着；「不要了」会列出来', async () => {
  const { dir, groups, key, copy, store } = await started()
  git(copy, 'rm', '-rq', '--cached', '子目录')
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n子目录/\n')
  const registry = groups as unknown as { save: () => Promise<void> }, saveIndex = registry.save.bind(groups)
  vi.spyOn(registry, 'save').mockImplementation(async () => {
    await saveIndex()
    if ((await entries(store))[key].thing.merging) await chmod(join(copy, '子目录/说明'), 0)
  })
  const heads = looked(groups, dir)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'kept', paths: ['子目录/说明'] })
  await until(() => expect(heads).toContain(git(dir, 'rev-parse', 'HEAD')))
  await chmod(join(copy, '子目录/说明'), 0o644)
  expect(await read(copy, '子目录/说明')).toBe('子目录/说明')
  expect(await row(groups, key)).toMatchObject({ thing: { state: 'open' }, last: { text: expect.stringContaining('子目录/说明') } })
  expect((await entries(store))[key].thing.merging).toBeUndefined()
  expect(await exists(join(dir, '子目录/说明'))).toBe(false)
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: ['子目录/说明'] })
})

it('从版本里拿掉的文件项目里还有一份，「不要了」不用列，项目那份不动', async () => {
  const { dir, groups, key, copy } = await started()
  git(copy, 'rm', '-rq', '--cached', '子目录')
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n子目录/\n')
  expect(await groups.dropThing(key)).toBe(true)
  expect(await read(dir, '子目录/说明')).toBe('子目录/说明')
})

it('合回已经把文件从项目里删掉、还没放回去就退出，重启收尾时放回去再删副本', async () => {
  const at = await project(), { dir, store } = at
  await mkdir(join(dir, '工具'))
  for (const name of ['CACHEDIR.TAG', '脚本']) await put(dir, '工具/' + name)
  save(dir)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, 'rm', '-rq', '--cached', '子目录', '工具')
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n子目录/\n工具/\n')
  save(copy)
  await groups.shutdown()
  const saved = await entries(store)
  git(dir, 'merge', '-q', '--squash', git(copy, 'rev-parse', 'HEAD'))
  git(dir, 'commit', '-qm', '合回')
  expect(await exists(join(dir, '子目录'))).toBe(false)
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(store, 'groups.json', JSON.stringify(saved))
  const again = at.open()
  await again.resume()
  expect((await row(again, key)).thing?.state).toBe('merged')
  expect(await read(dir, '子目录/说明')).toBe('子目录/说明')
  expect(await read(dir, '工具/脚本')).toBe('工具/脚本')
  expect(await exists(copy)).toBe(false)
})

it('没入库的助手设置会影响权限，不悄悄带进项目，列出来让总指挥定', async () => {
  const { dir, groups, key, copy } = await started()
  const files = ['.agents/规则.md', '.claude/settings.local.json', '.codex/config.toml', '.gemini/settings.json', '.mcp.json', '子目录/.codex/config.toml']
  await writeFile(join(dir, '.git/info/exclude'), '.claude/\n.mcp.json\n.codex/\n.gemini/\n.agents/\n.agent\n')
  await put(copy, '主文件', '改了代码')
  for (const file of files) {
    await mkdir(join(copy, file, '..'), { recursive: true })
    await put(copy, file)
  }
  // 整个文件夹换成链接也一样会生效。
  await symlink(dir, join(copy, '.agent'))
  const checked = await stamp(groups, key), result = await groups.mergeThing(key, checked, '合回', false, { unchecked: true })
  expect(result).toMatchObject({ state: 'left', files: ['.agent', ...files].map(path => ({ path, why: 'settings' })) })
  if (result.state !== 'left') throw new Error()
  expect(await groups.mergeThing(key, checked, '合回', false, { left: result.mark, unchecked: true })).toMatchObject({ state: 'ok' })
  for (const path of ['.agent', ...files]) expect(await exists(join(dir, path))).toBe(false)
})

it('没入库的文件复制不过去时不合回、不删副本，已经复制的收回；答应不带才合', async () => {
  const { dir, groups, key, copy } = await started()
  await writeFile(join(dir, '.git/info/exclude'), '成果/\n')
  await mkdir(join(dir, '成果'))
  await mkdir(join(copy, '成果'))
  await put(copy, '主文件', '改了代码')
  await put(copy, '成果/报告')
  await put(copy, '被忽略', '能复制的')
  await chmod(join(dir, '成果'), 0o555)
  try {
    const head = git(dir, 'rev-parse', 'HEAD')
    const result = await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })
    expect(result).toMatchObject({ state: 'left', total: 1, files: [{ path: '成果/报告', why: 'failed' }] })
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head)
    expect(await exists(join(dir, '被忽略'))).toBe(false)
    expect(await read(copy, '成果/报告')).toBe('成果/报告')
    if (result.state !== 'left') throw new Error()
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { left: result.mark, unchecked: true })).toMatchObject({ state: 'ok' })
    expect(await read(dir, '被忽略')).toBe('能复制的')
  } finally { await chmod(join(dir, '成果'), 0o755) }
})

it('只有没入库的文件时不当成没东西：说出有哪些，副本留着', async () => {
  const { groups, key, copy } = await started()
  await put(copy, '被忽略')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'empty', paths: ['被忽略'] })
  expect(await read(copy, '被忽略')).toBe('被忽略')
})

it.each(['没提交进副本', '已提交进副本', '子仓库没提交过', '子仓库有没提交的内容', '放在被忽略的目录', '建在已有的文件夹里', '副本里另开的工作树'])(
  '副本里套着自带版本记录的文件夹（%s）时不合回、不删副本，写明是哪个', async reason => {
    const { dir, groups, key, copy } = await started()
    await writeFile(join(dir, '.git/info/exclude'), '工具/\n')
    await put(copy, '主文件', '改了代码')
    const name = reason === '放在被忽略的目录' ? '工具/小程序' : reason === '建在已有的文件夹里' ? '子目录' : '小程序'
    if (reason === '副本里另开的工作树') {
      git(copy, 'worktree', 'add', '-q', '--detach', name)
      await put(join(copy, name), '页面.js', '辛苦写的代码')
    } else await inner(copy, name, reason !== '子仓库没提交过')
    if (reason === '子仓库有没提交的内容') await put(join(copy, name), '新页面')
    if (reason === '已提交进副本') save(copy)
    const listed = (await place(groups, key)).files.map(file => file.path)
    if (['没提交进副本', '子仓库没提交过', '子仓库有没提交的内容'].includes(reason)) {
      expect(listed).toContain('小程序/')
      expect(await groups.changeText(key, copy, '小程序/')).toEqual({ state: 'repo', hunks: [] })
    }
    const before = await snapshot(dir)
    for (let i = 0; i < 2; i++) expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: [name + '/'] })
    expect(await snapshot(dir)).toEqual(before)
    expect(await read(copy, join(name, '页面.js'))).toBe('辛苦写的代码')
    expect((await row(groups, key)).thing?.state).toBe('open')
  })

it('子模块换到来源仓库已有的新版本照常合回，项目里那份跟着更新；只在本地的提交仍停下', async () => {
  const at = await project(), { dir } = at
  const source = await inner(at.home, '来源')
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, '模块')
  save(dir)
  await put(source, '页面.js', '新版本')
  save(source)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir, module = join(copy, '模块')
  git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
  git(module, 'config', 'user.name', '测试')
  git(module, 'config', 'user.email', 'test@example.com')
  git(module, 'checkout', '-q', '--detach')
  await put(module, '页面.js', '只在本地')
  save(module)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: ['模块/'] })
  git(module, '-c', 'protocol.file.allow=always', 'fetch', '-q')
  git(module, 'checkout', '-q', '--detach', 'origin/main')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(git(dir, 'rev-parse', 'HEAD:模块')).toBe(git(source, 'rev-parse', 'HEAD'))
  expect(await read(dir, '模块/页面.js')).toBe('新版本')
  expect(git(dir, 'status', '--porcelain')).toBe('')
  expect(await exists(copy)).toBe(false)
})

const markedPlaces = [
  ['根目录有 pyvenv.cfg', ['pyvenv.cfg'], '工具/小程序'],
  ['子文件夹有 CACHEDIR.TAG', ['子目录/CACHEDIR.TAG'], '子目录/工具/小程序'],
  ['被忽略的虚拟环境里', ['工具/pyvenv.cfg'], '工具/src/小程序'],
  ['依赖目录里', [], 'node_modules/小程序'],
] as const
async function marked(markers: readonly string[], name: string) {
  const at = await project()
  await writeFile(join(at.dir, '.git/info/exclude'), '工具/\npyvenv.cfg\nCACHEDIR.TAG\n')
  // 项目自己的依赖里原来就带着的仓库会跟着克隆过来，不算新东西。
  await inner(at.dir, 'node_modules/原有')
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  await inner(copy, name)
  for (const path of markers) await put(copy, path)
  return { ...at, groups, key, copy }
}

it.each(markedPlaces)('自带版本记录的文件夹在%s，合回和「不要了」都先列出来，不会悄悄删掉', async (_, markers, name) => {
  const { dir, groups, key, copy } = await marked(markers, name)
  await put(copy, '主文件', '改了代码')
  const before = await snapshot(dir)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: [name + '/'] })
  expect(await snapshot(dir)).toEqual(before)
  const dropped = await groups.dropThing(key)
  expect(dropped).toMatchObject({ state: 'left', paths: expect.arrayContaining([name + '/']) })
  expect((dropped as { paths: string[] }).paths).not.toContain('node_modules/原有/')
  expect(await read(copy, join(name, '页面.js'))).toBe('辛苦写的代码')
})

it.each(markedPlaces)('重启补收尾时自带版本记录的文件夹在%s，留着副本写明是哪个', async (_, markers, name) => {
  const { dir, store, open, groups, key, copy } = await marked(markers, name)
  await groups.shutdown()
  const saved = await entries(store)
  await put(dir, '已合回')
  save(dir)
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(store, 'groups.json', JSON.stringify(saved))
  const again = open()
  await again.resume()
  expect(await row(again, key)).toMatchObject({ thing: { state: 'open' }, last: { text: expect.stringContaining(name + '/') } })
  expect(await read(copy, join(name, '页面.js'))).toBe('辛苦写的代码')
})

it('子模块取出来没改过的照常合回；改过或只留在本地的提交，停下写明是哪个文件夹', async () => {
  const at = await project(), { dir } = at
  const source = await inner(at.home, '来源')
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, '模块')
  save(dir)
  const groups = at.open(), keys = [await open(groups, '甲'), await open(groups, '乙')]
  for (const key of keys) await idle(groups, key)
  for (const [i, key] of keys.entries()) {
    const copy = (await row(groups, key)).dir, module = join(copy, '模块')
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
    git(module, 'config', 'user.name', '测试')
    git(module, 'config', 'user.email', 'test@example.com')
    await put(copy, i ? '另一个' : '主文件', '改了代码')
    if (i === 0) expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
    else {
      git(module, 'switch', '-qc', '本地')
      await put(module, '页面.js', '改了子模块')
      expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: ['模块/'] })
      save(module)
      expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: ['模块/'] })
      git(module, 'switch', '-q', '--detach', 'origin/main')
      expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: ['模块/'] })
      expect(await read(module, '页面.js')).toBe('辛苦写的代码')
    }
  }
})

it('「不要了」先列出还没进项目的文件和自带版本记录的文件夹，答应了才删；中间又变了重新问', async () => {
  const { dir, groups, key, copy } = await started()
  await put(dir, '被忽略', '一样')
  await put(copy, '被忽略', '一样')
  await put(copy, '.env', '密钥')
  await inner(copy, '小程序')
  const first = await groups.dropThing(key)
  expect(first).toEqual({ state: 'left', paths: ['小程序/', '.env'], total: 2, mark: expect.any(String) })
  expect((await row(groups, key)).thing?.state).toBe('open')
  await put(copy, '.env', '密钥又改了')
  const second = await groups.dropThing(key, (first as { mark: string }).mark)
  expect(second).toMatchObject({ state: 'left', total: 2 })
  expect(await read(copy, '.env')).toBe('密钥又改了')
  expect(await groups.dropThing(key, (second as { mark: string }).mark)).toBe(true)
  expect(await exists(copy)).toBe(false)
})

it.each([['能带的', 'merged'], ['带不过去的', 'open'], ['合回后又改了的', 'open']] as const)('重启补收尾时副本里有%s文件，也照合回的规矩', async (reason, state) => {
  const { dir, store, open, groups, key, copy } = await started()
  await groups.shutdown()
  const saved = await entries(store)
  await put(dir, '已合回')
  save(dir)
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(store, 'groups.json', JSON.stringify(saved))
  if (reason === '合回后又改了的') await put(copy, '主文件', '后来改的')
  else await put(copy, '被忽略', '成果')
  if (reason === '带不过去的') await put(dir, '被忽略', '项目的')
  const again = open()
  await again.resume()
  const now = await row(again, key)
  expect(now.thing?.state).toBe(state)
  expect(await read(dir, '被忽略').catch(() => '')).toBe(reason === '能带的' ? '成果' : reason === '带不过去的' ? '项目的' : '')
  expect(await exists(copy)).toBe(state === 'open')
  if (state === 'open') expect(now.last?.text).toContain(reason === '带不过去的' ? '被忽略' : '新改动')
  expect((await entries(store))[key].thing.merging).toBeUndefined()
})

it.each(['副本', '项目'])('%s停在还没提交过的新分支上，「不要了」先说没法核对，再点一次才删', async where => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '被忽略', '成果')
  git(where === '副本' ? copy : dir, 'checkout', '-q', '--orphan', '新')
  expect(await groups.dropThing(key)).toEqual({ state: 'unchecked', mark: 'unchecked' })
  expect(await read(copy, '被忽略')).toBe('成果')
  expect(await groups.dropThing(key, 'unchecked')).toBe(true)
  expect(await exists(copy)).toBe(false)
})

it('重启补收尾时副本停在还没提交过的新分支上，没法核对就留着副本并说明', async () => {
  const { dir, store, open, groups, key, copy } = await started()
  await groups.shutdown()
  const saved = await entries(store)
  await put(dir, '已合回')
  save(dir)
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(store, 'groups.json', JSON.stringify(saved))
  await put(copy, '被忽略', '成果')
  git(copy, 'checkout', '-q', '--orphan', '新')
  const again = open()
  await again.resume()
  expect(await row(again, key)).toMatchObject({ thing: { state: 'open' }, last: { text: expect.stringContaining('没法核对') } })
  expect(await read(copy, '被忽略')).toBe('成果')
})

it('重启补收尾时合到的不是开工时的分支，留着副本的说明里也写明合到了哪', async () => {
  const { dir, store, open, groups, key, copy } = await started()
  await groups.shutdown()
  const saved = await entries(store)
  git(dir, 'switch', '-qc', '实验')
  await put(dir, '已合回')
  save(dir)
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: '实验' }
  await put(store, 'groups.json', JSON.stringify(saved))
  await put(copy, '主文件', '后来改的')
  const again = open()
  await again.resume()
  expect(await row(again, key)).toMatchObject({ thing: { state: 'open' }, last: { text: '改动已经合回项目了，合到了「实验」上。副本里后来又有新改动，副本先留着，等你看。' } })
})

const worktrees = (dir: string) => git(dir, 'worktree', 'list', '--porcelain').match(/^worktree /gmu)!.length

it.each(['没提交过', '提交过'])('副本文件夹被清理掉以后（助手%s），合回说明原因，「不要了」能收掉', async reason => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  if (reason === '提交过') save(copy)
  const checked = await stamp(groups, key)
  await rm(copy, { recursive: true })
  expect(await groups.mergeThing(key, checked, '合回', false, { unchecked: true })).toEqual({ state: 'copy-missing' })
  // 提交过的内容只剩分支留着，先列出来。
  const dropped = await groups.dropThing(key)
  if (reason === '提交过') {
    expect(dropped).toMatchObject({ state: 'left', total: 1, paths: [expect.stringContaining('主文件')] })
    expect(await groups.dropThing(key, (dropped as { mark: string }).mark)).toBe(true)
  } else expect(dropped).toBe(true)
  expect((await row(groups, key)).thing?.state).toBe('dropped')
  expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
  expect(worktrees(dir)).toBe(1)
})

it.each(['改了名', '原地重新下载', '换成了普通文件夹'])('项目文件夹%s后，合回说明原因；「不要了」先说没法核对，再点一次才删副本', async reason => {
  const { dir, home, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  const checked = await stamp(groups, key)
  await rename(dir, dir + '-旧')
  if (reason === '原地重新下载') git(home, 'clone', '-q', dir + '-旧', dir)
  if (reason === '换成了普通文件夹') await mkdir(dir)
  expect(await groups.mergeThing(key, checked, '合回', false, { unchecked: true })).toEqual({ state: reason === '改了名' ? 'folder-missing' : 'mismatch' })
  expect(await groups.dropThing(key)).toEqual({ state: 'unchecked', mark: 'unchecked' })
  expect(await read(copy, '主文件')).toBe('改了代码')
  expect(await groups.dropThing(key, 'unchecked')).toBe(true)
  expect(await exists(copy)).toBe(false)
  expect((await row(groups, key)).thing?.state).toBe('dropped')
})

it.each(['别的仓库的子模块', '另开的工作树'])('项目自己是%s：看得到改动、能提交、合得回；搬走以后先说没法核对，再点一次才删副本', async kind => {
  const at = await project(), { dir, home } = at, upper = join(home, '上级'), own = kind === '另开的工作树' ? join(home, '另一份') : join(upper, '子项目')
  if (kind === '另开的工作树') git(dir, 'worktree', 'add', '-q', '-b', '另一份', own)
  else {
    git(home, 'init', '-q', '上级')
    git(upper, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', dir, '子项目')
    for (const [name, value] of [['user.name', '测试'], ['user.email', 'test@example.com']] as const) git(own, 'config', name, value)
  }
  at.source[0]!.chats[0]!.dir = own
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  await put(copy, '主文件', '改了代码')
  expect((await place(groups, key)).files.map(file => file.path)).toEqual(['主文件'])
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'ok', sha: git(own, 'rev-parse', 'HEAD'), check: 'skipped' })
  expect(await read(own, '主文件')).toBe('改了代码')
  expect(git(own, 'status', '--porcelain')).toBe('')
  expect(await exists(copy)).toBe(false)

  await put(own, '另一个', '项目里直接改的')
  const { places } = (await groups.changes(parent))!
  expect(await groups.commitChanges(parent, places[0]!.id, ['另一个'], places[0]!.stamp, '直接提交')).toMatchObject({ state: 'ok' })

  const next = await open(groups, '第二件')
  await idle(groups, next)
  const left = (await row(groups, next)).dir
  await rename(kind === '另开的工作树' ? own : upper, join(home, '搬走了'))
  expect(await groups.dropThing(next)).toEqual({ state: 'unchecked', mark: 'unchecked' })
  expect(await read(left, '主文件')).toBe('改了代码')
  expect(await groups.dropThing(next, 'unchecked')).toBe(true)
  expect(await exists(left)).toBe(false)
})

it('项目文件夹找不到、又认不出副本是不是自己建的，不删，说明原因；副本也没了就直接收尾', async () => {
  const { dir, groups, key, copy } = await started()
  await rename(dir, dir + '-旧')
  await rm(join(copy, '.git'))
  expect(await groups.dropThing(key, 'unchecked')).toBe('folder-missing')
  expect(await read(copy, '主文件')).toBe('主文件')
  await rm(copy, { recursive: true })
  expect(await groups.dropThing(key)).toBe(true)
})

it('副本里有只读的文件夹，也一次删得干净', async () => {
  const { dir, groups, key, copy } = await started()
  await mkdir(join(copy, '产出/里'), { recursive: true })
  await put(copy, '产出/里/文件')
  for (const name of ['产出/里', '产出']) await chmod(join(copy, name), 0o555)
  expect(await groups.dropThing(key)).toBe(true)
  expect(await exists(copy)).toBe(false)
  expect(worktrees(dir)).toBe(1)
})

/** 在访达里锁上的文件夹：改权限也删不掉。锁和解锁用的是 macOS 的命令，用到它的几条只在 Mac 上跑。 */
const flag = (name: 'uchg' | 'nouchg', path: string) => execFileSync('/usr/bin/chflags', [name, path])

it.skipIf(process.platform !== 'darwin')('副本删到一半失败，处理好原因再点「不要了」能接着删完', async () => {
  const { dir, groups, key, copy } = await started()
  await mkdir(join(copy, '只读'))
  await put(copy, '只读/文件')
  flag('uchg', join(copy, '只读'))
  try {
    expect(await groups.dropThing(key)).toBe(false)
    expect(await groups.dropThing(key)).toBe(false)
  } finally { flag('nouchg', join(copy, '只读')) }
  expect(await groups.dropThing(key)).toBe(true)
  expect(await exists(copy)).toBe(false)
  expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
  expect(worktrees(dir)).toBe(1)
})

it.skipIf(process.platform !== 'darwin')('合回后副本没删掉，重启时接着删', async () => {
  const { dir, store, open, groups, key, copy } = await started()
  await mkdir(join(copy, '只读'))
  await put(copy, '只读/文件')
  flag('uchg', join(copy, '只读'))
  try {
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
    expect(await exists(copy)).toBe(true)
    await groups.shutdown()
  } finally { flag('nouchg', join(copy, '只读')) }
  const again = open()
  await again.resume()
  expect(await exists(copy)).toBe(false)
  expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
  expect((await entries(store))[key].thing).not.toHaveProperty('removing')
  expect(await read(dir, '只读/文件')).toBe('只读/文件')
})

it.each([
  ['没有剩下东西', 'merged'], ['有能带过去的成果', 'merged'], ['有带不过去的文件', 'open'], ['后来又提交过', 'open'], ['删到过一半', 'open'],
] as const)('旧版合回后没删掉的副本（%s），重启时先核对，带得走才删，带不走就放开让总指挥定', async (reason, state) => {
  const { dir, store, open, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  save(copy)
  // 旧版没有 removing 这个记号，副本和分支都还在。项目后来又改过同一处。
  git(dir, 'merge', '-q', '--squash', git(copy, 'rev-parse', 'HEAD'))
  git(dir, 'commit', '-qm', '合回')
  await put(dir, '主文件', '项目后来又改')
  save(dir)
  await groups.shutdown()
  const saved = await entries(store)
  Object.assign(saved[key].thing, { state: 'merged', closedAt: Date.now() + 1000 })
  await put(store, 'groups.json', JSON.stringify(saved))
  if (reason === '有能带过去的成果' || reason === '有带不过去的文件') await put(copy, '被忽略', '成果')
  if (reason === '有带不过去的文件') await put(dir, '被忽略', '项目的')
  if (reason === '后来又提交过') {
    await put(copy, '另一个', '后来改的')
    git(copy, 'add', '-A')
    execFileSync('git', ['commit', '-qm', '后来'], { cwd: copy, env: { ...process.env, GIT_COMMITTER_DATE: '2099-01-01T00:00:00Z' } })
  }
  if (reason === '删到过一半') {
    await rm(join(dir, '.git/worktrees'), { recursive: true })
    await rm(join(copy, '.git'))
  }
  const again = open()
  await again.resume()
  const now = await row(again, key)
  expect(now.thing?.state).toBe(state)
  expect(await exists(copy)).toBe(state === 'open')
  expect(await read(dir, '被忽略').catch(() => '')).toBe(reason === '有能带过去的成果' ? '成果' : reason === '有带不过去的文件' ? '项目的' : '')
  if (state === 'merged') {
    expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
    return
  }
  expect(now.last?.text).toContain({ 有带不过去的文件: '被忽略', 后来又提交过: '新改动', 删到过一半: '没法核对' }[reason as '删到过一半'])
  const dropped = await again.dropThing(key)
  if (reason === '有带不过去的文件') expect(await again.dropThing(key, (dropped as { mark: string }).mark)).toBe(true)
  else expect(dropped).toBe(true)
  expect(await exists(copy)).toBe(false)
})

it('做到一半被打断、还没接上时合回，说明是被打断了，不说成还在干；接着做完就能合', async () => {
  const at = await started(), { groups, key, copy } = at
  await put(copy, '主文件', '改了代码')
  await groups.say(key, '一直干')
  await until(async () => expect(await at.calls()).toHaveLength(1))
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'busy' })
  await groups.shutdown()
  const again = at.open()
  expect((await entries(at.store))[key].interrupted).toBeDefined()
  expect((await row(again, key)).busy).toBe(false)
  expect(await again.mergeThing(key, await stamp(again, key), '合回', false, { unchecked: true })).toEqual({ state: 'interrupted' })
  expect(await read(copy, '主文件')).toBe('改了代码')
  await again.say(key, '接着做')
  await idle(again, key)
  expect(await again.mergeThing(key, await stamp(again, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
})

it('开工后项目换了分支：不直接合，说明原来在哪、现在在哪；答应合到现在这里才合，分支又变了重新问', async () => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  git(dir, 'switch', '-qc', '实验')
  const checked = await stamp(groups, key), before = await snapshot(dir)
  expect(await groups.mergeThing(key, checked, '合回', false, { unchecked: true })).toEqual({ state: 'moved', branch: '实验', from: 'main' })
  expect(await groups.mergeThing(key, checked, '合回', false, { branch: '别处', unchecked: true })).toMatchObject({ state: 'moved', branch: '实验' })
  expect(await snapshot(dir)).toEqual(before)
  expect(await groups.mergeThing(key, checked, '合回', false, { branch: '实验', unchecked: true })).toMatchObject({ state: 'ok', branch: '实验' })
  expect(await row(groups, key)).toMatchObject({ thing: { state: 'merged' }, last: { text: '没有检查就合回项目了，合到了「实验」上。' } })
  expect(git(dir, 'show', 'main:主文件')).toBe('主文件')
})

it('开工时的分支后来删掉了，就不提切回去；没换过分支的照旧直接合', async () => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  git(dir, 'switch', '-qc', '新主线')
  git(dir, 'branch', '-qD', 'main')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'moved', branch: '新主线' })
  git(dir, 'branch', '-qm', 'main')
  const result = await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })
  expect(result).toMatchObject({ state: 'ok' })
  expect(result).not.toHaveProperty('branch')
})

it('文件刚取出来、同一秒内就改成一样长的内容，合回认得出', async () => {
  const { dir, groups, key, copy } = await started()
  // 等到一秒的开头再动手，暂存区和两次写入才会落在同一秒。
  for (let same = false; !same;) {
    await new Promise(resolve => setTimeout(resolve, 1005 - Date.now() % 1000))
    const second = Math.floor(Date.now() / 1000)
    await rm(join(copy, '主文件'))
    git(copy, 'checkout', '--', '主文件')
    await put(copy, '主文件', '主文伴')
    same = second === Math.floor(Date.now() / 1000)
  }
  // 真点合回、提交时已经过了那一秒。
  await new Promise(resolve => setTimeout(resolve, 1000))
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '主文件')).toBe('主文伴')
})

it('副本里提交过，另有文件暂存后又改回原样，照常合回', async () => {
  const { dir, groups, key, copy } = await started()
  await put(copy, '主文件', '改了代码')
  save(copy)
  await put(copy, '另一个', '暂存一下')
  git(copy, 'add', '另一个')
  await put(copy, '另一个', '另一个')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '主文件')).toBe('改了代码')
  expect(await read(dir, '另一个')).toBe('另一个')
})

it('项目的检查不通过又什么都没说，也写明原因，不给一片空白', async () => {
  const { dir, groups, key, copy } = await started()
  await hook(dir, 'pre-commit', 'exit 1')
  await put(copy, '主文件', '改了代码')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'refused', detail: '检查没有写明原因。' })
})

it('首条消息的编号和点了哪个按钮记进群里，还在干的项目和记下的一句都问得到', async () => {
  const at = await project(), groups = at.open(), first = '11111111-1111-4111-8111-111111111111', stage = '22222222-2222-4222-8222-222222222222'
  expect([await groups.working(), (await groups.project(parent))?.things]).toEqual([[], []])
  const opened = await groups.openThing(parent, '一直干', [], true, undefined, first, 'investigate')
  if (opened.state !== 'ok') throw new Error(opened.state)
  await until(async () => expect((await groups.chat(opened.key))!.messages[0]).toMatchObject({ id: first, from: 'me', look: true, tap: 'investigate' }))
  // 只看不改的没有东西要合回，不列。
  expect([await groups.working(), (await groups.project(parent))?.things]).toEqual([['网店'], []])
  expect(await groups.dropThing(opened.key)).toBe(true)
  await until(async () => expect([await groups.working(), (await groups.project(parent))?.things]).toEqual([[], []]))
  for (let time = 0; time < 2; time++) expect(await groups.stage.send(parent, '做第二阶段', stage, 'start')).toBe('ok')
  await groups.note(parent, '网站恢复了')
  await groups.stage.decided(parent, '第一阶段通过吗？', '通过', '第一阶段通过了。')
  const { messages } = (await groups.chat(parent))!
  expect(messages.filter(message => message.from === 'me')).toMatchObject([{ id: stage, task: 'new', tap: 'start', text: '做第二阶段' }])
  expect(messages.filter(message => message.kind === 'status')).toMatchObject([{ text: '网站恢复了' }, { text: '第一阶段通过了。', decided: { question: '第一阶段通过吗？', choice: '通过' } }])
  expect(at.notify.mock.calls.filter(([, , message]) => message.kind === 'status')).toEqual([])
})

/** 助手把子模块换到来源仓库的新版本，新版本自带一份「本机设置」；项目那份子模块里，同名文件被忽略着，是使用者自己的。 */
async function ownSettings() {
  const at = await project(), { dir } = at
  const source = await inner(at.home, '来源')
  await put(source, '.gitignore', '本机设置\n')
  save(source)
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, '模块')
  save(dir)
  await put(dir, '模块/本机设置', '使用者自己的')
  git(source, 'rm', '-q', '.gitignore')
  await put(source, '本机设置', '示例')
  save(source)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
  git(join(copy, '模块'), 'checkout', '-q', '--detach', 'origin/main')
  return { ...at, groups, key, copy }
}

// 「不要了」和自动开工收上一件都不动项目里的子模块，走不到这一步。
it('子模块换到新版本后合回，不盖掉项目子模块里被忽略的同名文件', async () => {
  const { dir, groups, key, copy } = await ownSettings(), old = git(join(dir, '模块'), 'rev-parse', 'HEAD')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '模块/本机设置')).toBe('使用者自己的')
  // 没换成就停在原来的版本，照旧显示有改动。
  expect(git(join(dir, '模块'), 'rev-parse', 'HEAD')).toBe(old)
  expect(git(dir, 'status', '--porcelain', '-z')).toBe(' M 模块\0')
  expect(await exists(copy)).toBe(false)
})

/** 改动已经进了项目、还没收尾就退出，再打开。 */
async function relaunch({ dir, store, open, groups, key, copy }: Awaited<ReturnType<typeof started>>) {
  await groups.shutdown()
  const saved = await entries(store)
  git(dir, 'merge', '-q', '--squash', git(copy, 'rev-parse', 'HEAD'))
  git(dir, 'commit', '-q', '--allow-empty', '-m', '合回')
  saved[key].thing.merging = { sha: git(dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(store, 'groups.json', JSON.stringify(saved))
  const again = open()
  await again.resume()
  return again
}

it('重启补收尾时也不盖掉项目子模块里被忽略的同名文件', async () => {
  const at = await ownSettings()
  save(at.copy)
  const again = await relaunch(at)
  expect((await row(again, at.key)).thing?.state).toBe('merged')
  expect(await read(at.dir, '模块/本机设置')).toBe('使用者自己的')
})

/** 按 lost-fixture 里的例子开工、干完，停在等总指挥点的时候。 */
async function lost({ before, work }: Lost) {
  const at = await project()
  await before(at.dir, at.home)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  await work(copy)
  return { ...at, groups, key, copy }
}
const thingBranch = (dir: string) => git(dir, 'branch', '--list', '--format=%(refname:short)', 'monitor/*')

it('助手换了分支，原来那条分支上还有没进项目的提交：合回前先点名，项目不动；他说先不带才合，合回后留着分支，群里写明分支名和文件', async () => {
  const { dir, groups, key, copy } = await lost(strayBranch), branch = thingBranch(dir), before = git(dir, 'rev-parse', 'HEAD')
  await put(copy, '主文件', '另一做法')
  const first = await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })
  expect(first).toEqual({ state: 'stray', tip: git(dir, 'rev-parse', branch), text: expect.stringContaining(branch) })
  expect((first as { text: string }).text).toContain('报告.md')
  expect(git(dir, 'rev-parse', 'HEAD')).toBe(before)
  expect(await exists(copy)).toBe(true)
  // 答应的是另一批，要重新问。
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true, stray: before })).toEqual(first)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true, stray: (first as { tip: string }).tip })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '主文件')).toBe('另一做法')
  expect(await exists(copy)).toBe(false)
  expect(git(dir, 'show', branch + ':报告.md')).toBe('报告.md')
  const { last } = await row(groups, key)
  expect(last?.text).toContain('没有检查就合回项目了。')
  expect(last?.text).toContain(branch)
  expect(last?.text).toContain('报告.md')
})

it('原来那条分支上的内容并到现在这条以后，合回不再问，一起进项目', async () => {
  const { dir, groups, key, copy } = await lost(strayBranch), branch = thingBranch(dir)
  await put(copy, '主文件', '另一做法')
  save(copy)
  git(copy, 'merge', '-q', '--no-edit', branch)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '报告.md')).toBe('报告.md')
  expect(thingBranch(dir)).toBe('')
})

it('只有原来那条分支上有提交时，合回说没有改动也列出来', async () => {
  const { groups, key } = await lost(strayBranch)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'empty', paths: [expect.stringContaining('报告.md')] })
})

it.skipIf(process.platform !== 'darwin')('合回后副本没删成、分支要留着的，重启接着删副本，分支还在', async () => {
  const at = await lost(strayBranch), { dir, open, groups, key, copy } = at, branch = thingBranch(dir)
  await mkdir(join(copy, '只读'))
  await put(copy, '只读/文件')
  flag('uchg', join(copy, '只读'))
  try {
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true, stray: git(dir, 'rev-parse', branch) })).toMatchObject({ state: 'ok' })
    expect(await exists(copy)).toBe(true)
    await groups.shutdown()
  } finally { flag('nouchg', join(copy, '只读')) }
  const again = open()
  await again.resume()
  expect(await exists(copy)).toBe(false)
  expect(git(dir, 'show', branch + ':报告.md')).toBe('报告.md')
})

it('助手换了分支，原来那条分支上还有没进项目的提交：「不要了」先列出来，答应了才一起删；又多了提交重新问', async () => {
  const { dir, groups, key, copy } = await lost(strayBranch), branch = thingBranch(dir)
  const first = await groups.dropThing(key)
  expect(first).toMatchObject({ state: 'left', total: 1, paths: [expect.stringContaining(branch)] })
  expect((first as { paths: string[] }).paths[0]).toContain('报告.md')
  expect(await exists(copy)).toBe(true)
  git(copy, 'switch', '-q', branch)
  await put(copy, '报告.md', '又改了')
  save(copy)
  git(copy, 'switch', '-q', '另一做法')
  const second = await groups.dropThing(key, (first as { mark: string }).mark)
  expect(second).toMatchObject({ state: 'left', total: 1 })
  expect(await groups.dropThing(key, (second as { mark: string }).mark)).toBe(true)
  expect(thingBranch(dir)).toBe('')
})

it.each(['这一版', '5.46.0'])('%s合回后没收尾就退出，原来那条分支上还有没进项目的提交：重启收尾留着分支，群里写明', async version => {
  const at = await lost(strayBranch), { dir, store, key, copy } = at, branch = thingBranch(dir)
  await put(copy, '主文件', '另一做法')
  save(copy)
  let again: Groups
  if (version === '这一版') again = await relaunch(at)
  else {
    await at.groups.shutdown()
    git(dir, 'merge', '-q', '--squash', git(copy, 'rev-parse', 'HEAD'))
    git(dir, 'commit', '-qm', '合回')
    const saved = await entries(store)
    Object.assign(saved[key].thing, { state: 'merged', closedAt: Date.now() + 1000 })
    await put(store, 'groups.json', JSON.stringify(saved))
    again = at.open()
    await again.resume()
  }
  const now = await row(again, key)
  expect(now.thing?.state).toBe('merged')
  expect(await exists(copy)).toBe(false)
  expect(git(dir, 'show', branch + ':报告.md')).toBe('报告.md')
  expect(now.last?.text).toContain(branch)
  expect(now.last?.text).toContain('报告.md')
})

it('分支上的提交已经在项目的别的分支里，不另外提醒，照常删掉', async () => {
  const { dir, groups, key, copy } = await lost(strayBranch)
  git(copy, 'branch', '备份', thingBranch(dir))
  expect(await groups.dropThing(key)).toBe(true)
  expect(thingBranch(dir)).toBe('')
  expect(git(dir, 'show', '备份:报告.md')).toBe('报告.md')
})

it('合回后没收尾就退出、副本文件夹也没了：提交过的内容已经在项目里，分支照常删掉，不另外提醒', async () => {
  const at = await lost({ before: async () => {}, work: copy => put(copy, '主文件', '改了代码').then(() => save(copy)), listed: '' })
  await at.groups.shutdown()
  git(at.dir, 'merge', '-q', '--squash', thingBranch(at.dir))
  git(at.dir, 'commit', '-qm', '合回')
  const saved = await entries(at.store)
  saved[at.key].thing.merging = { sha: git(at.dir, 'rev-parse', 'HEAD'), branch: 'main' }
  await put(at.store, 'groups.json', JSON.stringify(saved))
  await rm(at.copy, { recursive: true })
  const again = at.open()
  await again.resume()
  expect(await row(again, at.key)).toMatchObject({ thing: { state: 'merged' }, last: { text: '已经合回项目了。' } })
  expect(thingBranch(at.dir)).toBe('')
})

it.each(lostRepos)('%s：合回停下写明是哪个，「不要了」先列出来，都不会悄悄删掉', async (_, example) => {
  const { dir, groups, key, copy } = await lost(example)
  await put(copy, '主文件', '改了代码')
  const before = await snapshot(dir)
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: [example.listed] })
  expect(await snapshot(dir)).toEqual(before)
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: expect.arrayContaining([example.listed]) })
  expect(await exists(copy)).toBe(true)
})

it.each(lostRepos)('%s：重启补收尾时留着副本，写明是哪个', async (_, example) => {
  const at = await lost(example)
  const again = await relaunch(at)
  expect(await row(again, at.key)).toMatchObject({ thing: { state: 'open' }, last: { text: expect.stringContaining(example.listed) } })
  expect(await exists(join(at.copy, example.listed))).toBe(true)
})

it('没取出来的子模块文件夹里有文件，改动清单里看得到，不说成没有改动', async () => {
  const [, example] = lostRepos.find(([name]) => name.startsWith('写在没取出来的子模块'))!
  const { groups, key, copy } = await lost(example)
  expect((await place(groups, key)).files).toEqual([{ path: '模块/', kind: 'added' }])
  expect(await groups.changeText(key, copy, '模块/')).toEqual({ state: 'repo', hunks: [] })
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'nested', paths: ['模块/'] })
})

it('没取出来的子模块文件夹里只有系统生成的文件，照常合回', async () => {
  const [, example] = lostRepos.find(([name]) => name.startsWith('写在没取出来的子模块'))!
  const { groups, key, copy } = await lost({ ...example, work: copy => put(copy, '模块/.DS_Store') })
  await put(copy, '主文件', '改了代码')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
})

it.each(handWritten)('手写的 %s 不当成工具生成的：「不要了」列出来，合回带进项目', async (path, example) => {
  const { dir, groups, key, copy } = await lost(example)
  await put(copy, '主文件', '改了代码')
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: [path] })
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, path)).toBe(path)
})

it.each(handWritten)('手写的 %s，重启补收尾时也带进项目', async (path, example) => {
  const at = await lost(example), again = await relaunch(at)
  expect((await row(again, at.key)).thing?.state).toBe('merged')
  expect(await read(at.dir, path)).toBe(path)
})

it.each(reports)('平常的 %s 覆盖率报告不打扰：合回不带，「不要了」和重启补收尾都不提', async (_, report) => {
  const example: Lost = { before: dir => writeFile(join(dir, '.git/info/exclude'), 'coverage/\n'), work: copy => report(join(copy, 'coverage')), listed: '' }
  const at = await lost(example), again = await relaunch(at)
  expect((await row(again, at.key)).thing?.state).toBe('merged')
  expect(await exists(join(at.dir, 'coverage'))).toBe(false)
  for (const way of ['合回', '不要了']) {
    const { dir, groups, key, copy } = await lost(example)
    if (way === '不要了') expect(await groups.dropThing(key)).toBe(true)
    else {
      await put(copy, '主文件', '改了代码')
      expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
    }
    expect(await exists(join(dir, 'coverage'))).toBe(false)
  }
})

it('子模块里只多了一份覆盖率报告，照常合回', async () => {
  const { groups, key, copy } = await lost(testedModule())
  await put(copy, '主文件', '改了代码')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
})

it.each(['--skip-worktree', '--assume-unchanged'])('助手用 %s 让 Git 别看的文件，改动照样看得到、合得回去', async flag => {
  const { dir, groups, key, copy } = await started()
  git(copy, 'update-index', flag, '主文件')
  await put(copy, '主文件', '改了代码')
  expect((await place(groups, key)).files).toMatchObject([{ path: '主文件', kind: 'edited' }])
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await read(dir, '主文件')).toBe('改了代码')
})

it('项目只取出一部分文件时，没取出来的不当成删除', async () => {
  const at = await project(), { dir } = at
  git(dir, 'sparse-checkout', 'set', '--no-cone', '/*', '!/另一个')
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, 'sparse-checkout', 'set', '--no-cone', '/*', '!/另一个')
  expect(await exists(join(copy, '另一个'))).toBe(false)
  await put(copy, '主文件', '改了代码')
  expect((await place(groups, key)).files.map(file => file.path)).toEqual(['主文件'])
})

it.each(['被 Git 拒绝', '断电'])('合回没成（%s）以后助手换了分支：「不要了」照样列出原来那条分支上的提交', async how => {
  const at = await started(), { dir, store, key, copy } = at
  await put(copy, '报告.md')
  let groups = at.groups
  if (how === '断电') {
    save(copy)
    await groups.shutdown()
    const saved = await entries(store)
    saved[key].thing.merging = { sha: git(copy, 'rev-parse', 'HEAD'), branch: 'main' }
    await put(store, 'groups.json', JSON.stringify(saved))
    groups = at.open()
  } else {
    // 快进被 Git 拒绝：放一把锁，前面的核对都不碰它。
    await mkdir(join(dir, '.git/refs/heads/main.lock'))
    expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toEqual({ state: 'failed' })
    expect((await entries(store))[key].thing.merging).toBeUndefined()
    await rm(join(dir, '.git/refs/heads/main.lock'), { recursive: true })
  }
  const branch = thingBranch(dir)
  git(copy, 'switch', '-qc', '另一做法', git(dir, 'rev-parse', 'HEAD'))
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: [expect.stringContaining(branch)] })
  expect(git(dir, 'show', branch + ':报告.md')).toBe('报告.md')
})

const covers: [string, string, (dir: string, home: string) => Promise<unknown>, (copy: string) => Promise<unknown>][] = [
  ['落进项目里自带版本记录的文件夹', '工具/页面.js', dir => inner(dir, '工具'), async copy => { await mkdir(join(copy, '工具')); await put(copy, '工具/页面.js', '副本的') }],
  ['落进项目里自带版本记录的文件夹、又把文件当成了文件夹', '工具/页面.js', dir => inner(dir, '工具'), async copy => { await mkdir(join(copy, '工具/页面.js'), { recursive: true }); await put(copy, '工具/页面.js/新的', '副本的') }],
  ['把子模块改成了普通文件夹', '模块/页面.js', async (dir, home) => {
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', await inner(home, '来源'), '模块')
    save(dir)
  }, async copy => { git(copy, 'rm', '-q', '--cached', '模块'); await put(copy, '模块/页面.js', '副本的') }],
  ['把子模块改成了同名文件', '模块/', async (dir, home) => {
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', await inner(home, '来源'), '模块')
    save(dir)
  }, async copy => { git(copy, 'rm', '-q', '--cached', '模块'); await rm(join(copy, '模块'), { recursive: true }); await put(copy, '模块', '副本的') }],
  ...(process.platform === 'darwin' ? [['和项目里没入库的只差大小写', 'Notes.md', (dir: string) => put(dir, 'Notes.md', '他自己的'), (copy: string) => put(copy, 'notes.md', '副本的')] as (typeof covers)[number]] : []),
]
it.each(covers)('合进来的文件%s：停下写明是哪个，项目不动', async (_, name, before, work) => {
  const at = await project(), { dir } = at, groups = at.open(), key = await open(groups)
  await idle(groups, key)
  await groups.dropThing(key)
  await before(dir, at.home)
  const next = await open(groups, '第二件')
  await idle(groups, next)
  await work((await row(groups, next)).dir)
  const was = await snapshot(dir)
  for (let i = 0; i < 2; i++) expect(await groups.mergeThing(next, await stamp(groups, next), '合回', false, { unchecked: true })).toEqual({ state: 'overlap', paths: [name] })
  expect(await snapshot(dir)).toEqual(was)
})

it('同一个被忽略的文件夹里很多文件和项目里的不一样，合成一行；密钥仍单独列', async () => {
  const { dir, groups, key, copy } = await started()
  await writeFile(join(dir, '.git/info/exclude'), 'dist/\n')
  for (const [root, text] of [[dir, '上次的'], [copy, '这次的']] as const) {
    await mkdir(join(root, 'dist/资源'), { recursive: true })
    for (let i = 0; i < 6; i++) await put(root, `dist/资源/${i}.js`, text)
    await put(root, 'dist/.env', text)
  }
  await put(copy, '主文件', '改了代码')
  const first = await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })
  expect(first).toMatchObject({ state: 'left', total: 2, files: [{ path: 'dist/.env', why: 'secret' }, { path: 'dist/ 里的 6 个文件', why: 'differs' }] })
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: ['dist/ 里的 6 个文件', 'dist/.env'] })
  await put(copy, 'dist/资源/0.js', '又变了')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true, left: (first as { mark: string }).mark })).toMatchObject({ state: 'left' })
})

it('依赖目录里项目原有的仓库没动过，就算本来带着没提交的内容、stash 和本地分支，也照常合回', async () => {
  const { dir, groups, key, copy } = await lost({ listed: '', work: async () => {}, before: async dir => {
    const at = await inner(dir, 'node_modules/自家库')
    git(at, 'branch', '本地')
    for (const text of ['存了一', '存了二']) { await put(at, '页面.js', text); git(at, 'stash', '-q') }
    await put(at, '页面.js', '没提交')
    await put(at, '新文件')
  } })
  await put(copy, '主文件', '改了代码')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(git(join(dir, 'node_modules/自家库'), 'stash', 'list').split('\n')).toHaveLength(2)
})

it('虚拟环境旁边手写的文件合回时带进项目，虚拟环境自己的不带；「不要了」会列出来', async () => {
  const { dir, groups, key, copy } = await lost(besideVenv)
  await put(copy, '主文件', '改了代码')
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: [besideVenv.listed] })
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  expect(await readdir(join(dir, '工具'))).toEqual(['分析.py'])
})

it('虚拟环境旁边手写的文件，重启补收尾时也带进项目', async () => {
  const at = await lost(besideVenv), again = await relaunch(at)
  expect((await row(again, at.key)).thing?.state).toBe('merged')
  expect(await readdir(join(at.dir, '工具'))).toEqual(['分析.py'])
})

it('带缓存标记的文件夹里还有别的文件，合回和「不要了」都先写明不带哪个文件夹；答应了才合，里面又变了重新问', async () => {
  const { dir, groups, key, copy } = await lost(besideCache)
  await put(copy, '主文件', '改了代码')
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: [besideCache.listed] })
  const checked = await stamp(groups, key), first = await groups.mergeThing(key, checked, '合回', false, { unchecked: true })
  expect(first).toMatchObject({ state: 'left', total: 1, files: [{ path: besideCache.listed, why: 'cache' }] })
  await put(copy, '工具/又一个.py')
  const second = await groups.mergeThing(key, checked, '合回', false, { unchecked: true, left: (first as { mark: string }).mark })
  expect(second).toMatchObject({ state: 'left', total: 1 })
  expect(await groups.mergeThing(key, checked, '合回', false, { unchecked: true, left: (second as { mark: string }).mark })).toMatchObject({ state: 'ok' })
  expect(await exists(join(dir, '工具'))).toBe(false)
})

it('带缓存标记的文件夹里还有别的文件，重启补收尾时留着副本写明是哪个', async () => {
  const at = await lost(besideCache), again = await relaunch(at)
  expect(await row(again, at.key)).toMatchObject({ thing: { state: 'open' }, last: { text: expect.stringContaining(besideCache.listed) } })
  expect(await exists(join(at.copy, '工具/分析.py'))).toBe(true)
})

it('认得出的缓存和工具自己建的虚拟环境文件不打扰', async () => {
  const { dir, groups, key, copy } = await started()
  await writeFile(join(dir, '.git/info/exclude'), '.venv/\n.pytest_cache/\ntarget/\n')
  await put(copy, '主文件', '改了代码')
  for (const [name, text] of [['.venv/pyvenv.cfg'], ['.venv/bin/python'], ['.venv/.gitignore', '# 自动生成\n*\n'], ['.venv/.lock', ''], ['.venv/CACHEDIR.TAG'],
    ['.pytest_cache/CACHEDIR.TAG'], ['.pytest_cache/v/记录'], ['target/CACHEDIR.TAG'], ['target/.rustc_info.json'], ['target/debug/程序']] as const) {
    await mkdir(join(copy, name, '..'), { recursive: true })
    await put(copy, name, text)
  }
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  for (const path of ['.venv', '.pytest_cache', 'target']) expect(await exists(join(dir, path))).toBe(false)
})

it('从版本里拿掉又改过的文件，合回后群里写明项目里那份换成了新内容；没改过的不提', async () => {
  const { dir, groups, key, copy } = await started()
  git(copy, 'rm', '-q', '--cached', '子目录/说明', '另一个')
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n子目录/\n另一个\n')
  await put(copy, '子目录/说明', '新内容')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok', updated: ['子目录/说明'] })
  expect(await read(dir, '子目录/说明')).toBe('新内容')
  const { last } = await row(groups, key)
  expect(last?.text).toContain('子目录/说明')
  expect(last?.text).not.toContain('另一个')
})

it('原来归版本管的依赖文件被拿掉并改过，「不要了」也列出来；没改过的不列', async () => {
  const at = await project(), { dir } = at
  await mkdir(join(dir, 'node_modules/包'), { recursive: true })
  for (const name of ['入口.js', '没动.js']) await put(dir, 'node_modules/包/' + name)
  git(dir, 'add', '-Af')
  save(dir)
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, 'rm', '-rq', '--cached', 'node_modules')
  await put(copy, 'node_modules/包/入口.js', '改过的')
  expect(await groups.dropThing(key)).toMatchObject({ state: 'left', paths: ['node_modules/包/入口.js'] })
  expect(await read(dir, 'node_modules/包/入口.js')).toBe('node_modules/包/入口.js')
})

it.each(['这一版', '5.46.0'])('重启清理%s留下的副本时把成果放进了项目，在那件事里写明是哪些', async version => {
  const at = await started(), { store, key, copy } = at
  await put(copy, '被忽略', '成果')
  let again: Groups
  if (version === '这一版') again = await relaunch(at)
  else {
    await at.groups.shutdown()
    const saved = await entries(store)
    Object.assign(saved[key].thing, { state: 'merged', closedAt: Date.now() + 1000 })
    await put(store, 'groups.json', JSON.stringify(saved))
    again = at.open()
    await again.resume()
  }
  expect(await read(at.dir, '被忽略')).toBe('成果')
  expect(await row(again, key)).toMatchObject({ thing: { state: 'merged' }, last: { text: expect.stringContaining('放进项目：被忽略') } })
})

it.skipIf(process.platform !== 'darwin')('只差大小写的两个文件夹名在磁盘上是同一个，拿掉版本管理后合回，两边的文件都还在项目里', async () => {
  const at = await project(), { dir } = at
  await mkdir(join(dir, 'Docs'))
  for (const name of ['甲', '乙']) await put(dir, 'Docs/' + name)
  for (const [path, file] of [['Docs/甲', 'Docs/甲'], ['docs/乙', 'Docs/乙']] as const)
    git(dir, 'update-index', '--add', '--cacheinfo', `100644,${git(dir, 'hash-object', '-w', file)},${path}`)
  git(dir, 'commit', '-qm', '两种写法')
  expect(git(dir, 'ls-files', '-z')).toContain('docs/乙')
  const groups = at.open(), key = await open(groups)
  await idle(groups, key)
  const copy = (await row(groups, key)).dir
  git(copy, 'rm', '-q', '--cached', 'Docs/甲', 'docs/乙')
  await put(copy, '.gitignore', 'node_modules/\n.env\n被忽略\n[Dd]ocs/\n')
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回', false, { unchecked: true })).toMatchObject({ state: 'ok' })
  for (const name of ['甲', '乙']) expect(await read(dir, 'Docs/' + name)).toBe('Docs/' + name)
})

it('做完歇着时点「不要了」，只说不要了；副本里还有东西没删成，什么都不说', async () => {
  const { groups, key, copy, said } = await started()
  const before = await groups.chat(key)
  await put(copy, '被忽略')
  const left = await groups.dropThing(key)
  expect(left).toMatchObject({ state: 'left', paths: ['被忽略'] })
  expect((await groups.chat(key))!.messages).toEqual(before!.messages)
  expect(await groups.say(key, '再说一句')).toBe('ok')
  await until(async () => expect((await groups.chat(key))!.messages.at(-1)!.text).toBe('答：再说一句'))
  await idle(groups, key)
  const count = (await groups.chat(key))!.messages.length
  expect(await groups.dropThing(key, (left as { mark: string }).mark)).toBe(true)
  expect((await groups.chat(key))!.messages.slice(count).map(m => m.text)).toEqual(['这件事不要了，副本已经删掉。'])
  expect((await said(groups)).some(([, kind]) => kind === 'stopped')).toBe(false)
})
