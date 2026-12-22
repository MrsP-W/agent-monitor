import { execFileSync } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as changes from '../../src/main/changes.ts'
import type { Groups } from '../../src/main/groups.ts'
import { setup, until } from './groups-fixture.ts'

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

async function snapshot(dir: string) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(item =>
    item.isFile() && !join(item.parentPath, item.name).startsWith(join(dir, '.git/')))
  return {
    head: git(dir, 'rev-parse', 'HEAD'), branch: git(dir, 'branch', '--show-current'), status: git(dir, 'status', '--porcelain', '-z'),
    index: await readFile(join(dir, '.git/index')),
    files: Object.fromEntries(await Promise.all(files.map(async file => [join(file.parentPath, file.name), await read(file.parentPath, file.name)]))),
  }
}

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
  expect(await row(groups, key)).toMatchObject({ dir: join(root, '子目录'), thing: { title: '一二三四五六七八九十一二三四五六七八九十' } })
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
  expect(await groups.mergeThing(key, view.stamp, '这件事')).toEqual({ state: 'ok', sha: git(dir, 'rev-parse', 'HEAD') })
  expect(git(dir, 'log', '-1', '--format=%P %s')).toBe(head + ' 这件事')
  expect(git(dir, 'status', '--porcelain', '-z')).toBe('MM 另一个\0')
  expect(git(dir, 'show', ':另一个')).toBe('已暂存')
  expect(await read(dir, '另一个')).toBe('未暂存')
  expect(await read(dir, '主文件')).toBe('已提交')
  expect(await read(dir, '子目录/说明')).toBe('还没提交')
  expect(await read(dir, '前进')).toBe('前进')
  expect(await row(groups, key)).toMatchObject({ thing: { state: 'merged', closedAt: expect.any(Number) }, last: { text: '已经合回项目了。' } })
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
  const result = await groups.mergeThing(key, checked, '合回')
  expect(await snapshot(dir)).toEqual(before)
  expect(result).toMatchObject({ state })
  if (state === 'refused') expect(result).toMatchObject({ detail: expect.stringContaining('不通过') })
  if (['conflict', 'overlap', 'secret'].includes(state)) expect(result).toMatchObject({ paths: [name] })
  expect(await read(copy, name)).toBe(state === 'empty' ? name : reason === '看过后工作区又改了' ? '再改' : '副本的内容')
  expect((await row(groups, key)).thing?.state).toBe('open')
  if (state === 'secret') expect((await groups.mergeThing(key, checked, '确认', true)).state).toBe('ok')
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
  expect(await groups.mergeThing(key, await stamp(groups, key), '合回')).toMatchObject({ state: 'ok' })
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

it('副本路径被别的目录占用时不删', async () => {
  const { groups, key, copy } = await started()
  await rename(copy, copy + '移走')
  await mkdir(copy)
  await put(copy, '别人的文件')
  expect(await groups.dropThing(key)).toBe(false)
  expect(await read(copy, '别人的文件')).toBe('别人的文件')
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
  expect((await again.mergeThing(key, '', '再合一次')).state).toBe('failed')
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
  expect(await groups.mergeThing(key, await stamp(groups, key), '试合')).toEqual({ state: 'changed' })
  expect(await snapshot(dir)).toEqual(advanced)
  expect(await read(copy, '主文件')).toBe('副本内容')
})
