import { mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { standaloneFixture } from './monitor-standalone-fixture.ts'
import { Groups } from '../../src/main/groups.ts'
import { ProjectChecks } from '../../src/main/project-check.ts'
import { ProjectStore } from '../../src/main/project-store.ts'
import { maxChangeFiles, maxChangeLines, maxCommitText } from '../../src/shared/changes.ts'
import type { DispatchRun } from '../../src/shared/dispatch.ts'

vi.mock('node:child_process', async importOriginal => {
  const module = await importOriginal<typeof import('node:child_process')>()
  return { ...module, spawn: vi.fn(module.spawn) }
})

let home: string, root: string
const key = '项目'
const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, stdio: 'pipe',
  env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file' } })
const git = (...args: string[]) => run(root, ...args)
const put = (path: string, text = '一行\n') => writeFile(join(root, path), text)
const index = () => readFile(join(root, '.git/index'))
const save = (title = '起点') => { git('add', '-A'); git('commit', '-qm', title) }

function group(dir = root, more: Partial<ConstructorParameters<typeof Groups>[0]> = {}) {
  const state = vi.fn(async () => ({ at: Date.now(), runs: [] as DispatchRun[] }))
  mkdirSync(join(home, '群'), { recursive: true })
  writeFileSync(join(home, '群/groups.json'), JSON.stringify({ [key]: { dir, models: {} } }))
  const groups = new Groups({ home, store: join(home, '群'), disabled: () => [], dispatch: { state }, ...more,
    projects: { read: async () => [{ key, name: key, chats: [{ dir, hidden: false }] }] } } as ConstructorParameters<typeof Groups>[0])
  const places = async () => (await groups.changes(key))!.places
  const main = async () => (await places())[0]!
  const commit = (stamp: string, paths: string[], text = '这次提交', place = root) => groups.commitChanges(key, place, paths, stamp, text)
  const detail = (path: string, sha?: string, place = root) => groups.changeText(key, place, path, sha)
  return { groups, places, main, commit, detail, state }
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), '改动-')))
  root = join(home, '中文 项目')
  await mkdir(root)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('XDG_CONFIG_HOME', home)
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(name, undefined)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', '测试')
  git('config', 'user.email', 'test@example.org')
})
afterEach(async () => { vi.mocked(spawn).mockReset(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

it('没有首个提交也能看和提交，只按字面处理名字，保留没勾的暂存', async () => {
  const { groups, main, commit, detail } = group()
  const names = ['-选项', '中文 空格\n下一行', 'a*', 'a[1]', 'a1', '.env', '证书.pem']
  for (const name of names) await put(name, '甲\n乙')
  await put('.gitignore', '忽略\n')
  await put('忽略')
  git('add', 'a1')
  const before = await index()
  const [one, two] = await Promise.all([groups.changes(key), groups.changes(key)])
  expect(one).toBe(two)
  expect((await groups.chat(key))?.repo).toBe(true)
  const view = await main()
  expect(view).toMatchObject({ id: root, main: true, branch: 'main', commits: [] })
  expect(view.files.map(item => item.path)).toEqual([...names, '.gitignore'].sort())
  expect(view.files.filter(item => item.secret).map(item => item.path)).toEqual(['.env', '证书.pem'])
  expect(await detail(names[1]!)).toEqual({ hunks: [[{ kind: 'added', text: '甲', now: 1 }, { kind: 'added', text: '乙', now: 2 }]] })
  expect(await index()).toEqual(before)
  const chosen = names.slice(0, 4)
  expect(await commit(view.stamp, chosen, '  -说明\n\n第二段  ')).toEqual({ state: 'ok', sha: git('rev-parse', 'HEAD').trim() })
  expect(git('ls-tree', '--name-only', '-rz', 'HEAD').split('\0').filter(Boolean).sort()).toEqual(chosen.sort())
  expect(git('diff', '--cached', '--name-only')).toBe('a1\n')
  const first = (await main()).commits[0]!
  expect(first.title).toBe('-说明')
  expect((await detail('a*', first.sha))?.hunks[0]?.length).toBe(2)
})

it('只提交勾选的工作区内容，改名两端一起走，另一文件的暂存版和工作版都不丢', async () => {
  const { main, commit, detail } = group()
  await put('旧名字', '改名\n'); await put('部分'); await put('删除'); save()
  git('mv', '旧名字', '新名字')
  await put('部分', '暂存版'); git('add', '部分'); await put('部分', '工作版')
  await unlink(join(root, '删除'))
  const view = await main()
  expect(view.files).toContainEqual({ path: '新名字', from: '旧名字', kind: 'renamed', added: 0, removed: 0 })
  expect((await detail('删除'))?.hunks).toEqual([[{ kind: 'removed', text: '一行', was: 1 }]])
  expect((await commit(view.stamp, ['新名字', '删除'])).state).toBe('ok')
  expect(git('diff', '--cached', '--name-only', '-z')).toBe('部分\0')
  expect(git('show', ':部分')).toBe('暂存版')
  expect(git('show', 'HEAD:部分')).toBe('一行\n')
  expect(await readFile(join(root, '部分'), 'utf8')).toBe('工作版')
  expect(git('ls-tree', '-rz', '--name-only', 'HEAD')).toBe('新名字\0部分\0')
  expect((await main()).commits[0]?.files).toContainEqual(expect.objectContaining({ path: '新名字', from: '旧名字' }))
})

it('提交检查只看到勾选项，检查失败与锁被占时原暂存区逐字节不变', async () => {
  const { main, commit } = group()
  await put('a'); save()
  await put('a', '暂存'); git('add', 'a'); await put('a', '另一个版本')
  await put('b')
  await writeFile(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\ngit diff --cached --name-only >&2\necho 检查未通过 >&2\nexit 1\n', { mode: 0o755 })
  const { stamp } = await main(), before = await index()
  expect(await commit(stamp, ['b'])).toEqual({ state: 'refused', detail: 'b\n检查未通过' })
  expect(await index()).toEqual(before)
  await put('.git/index.lock', '别人的锁')
  expect(await commit(stamp, ['b'])).toEqual({ state: 'locked' })
  expect(await readFile(join(root, '.git/index.lock'), 'utf8')).toBe('别人的锁')
  expect(await index()).toEqual(before)
})

it('看过后等长改写、暂存变化、文件消失都要重看，拒绝越界参数和空选择', async () => {
  const { main, commit, detail } = group()
  await put('a'); await put('b'); save()
  await put('a', '原稿')
  const { stamp } = await main()
  for (const path of ['b', '../a', './a', '*', '.git/config']) {
    expect(await detail(path)).toBeNull()
    expect(await commit(stamp, [path])).toEqual({ state: 'failed' })
  }
  for (const message of ['  \n ', '字'.repeat(maxCommitText + 1)]) expect(await commit(stamp, ['a'], message)).toEqual({ state: 'failed' })
  expect(await commit(stamp, [])).toEqual({ state: 'failed' })
  await put('a', '改稿')
  expect(await commit(stamp, ['a'])).toEqual({ state: 'changed' })
  const next = await main()
  git('add', 'a')
  expect(await commit(next.stamp, ['a'])).toEqual({ state: 'changed' })
  const last = await main()
  git('restore', '--staged', '--worktree', 'a')
  expect(await detail('a')).toBeNull()
  expect(await commit(last.stamp, ['a'])).toEqual({ state: 'changed' })
})

it('只看群子目录，路径相对仓库根，拒绝别的目录和未列出的提交', async () => {
  const sub = join(root, '组[*]')
  await mkdir(sub)
  await put('组[*]/a'); await put('外面'); save()
  const { groups, main, commit, detail } = group(sub)
  await put('组[*]/a', '一行\n二行\n')
  await put('组[*]/b'); await put('外面', '不能提交'); git('add', '外面')
  expect((await groups.chat(key))?.repo).toBe(true)
  const view = await main(), sha = view.commits[0]!.sha
  expect(view.files.map(item => item.path)).toEqual(['组[*]/a', '组[*]/b'])
  expect(view.commits[0]!.files.map(item => item.path)).toEqual(['组[*]/a'])
  expect((await detail('组[*]/a'))?.hunks[0]).toEqual([{ kind: 'same', text: '一行', was: 1, now: 1 }, { kind: 'added', text: '二行', now: 2 }])
  for (const ref of [sha.slice(0, 10), 'HEAD', '--help', '']) expect(await detail('组[*]/a', ref)).toBeNull()
  expect(await detail('外面', sha)).toBeNull()
  expect(await detail('组[*]/a', undefined, sub)).toBeNull()
  expect(await commit(view.stamp, ['外面'])).toEqual({ state: 'failed' })
  expect(await commit(view.stamp, ['组[*]/a'], '错目录', sub)).toEqual({ state: 'failed' })
  expect((await commit(view.stamp, ['组[*]/a', '组[*]/b'])).state).toBe('ok')
  expect(git('show', 'HEAD:外面')).toBe('一行\n')
  expect(git('show', ':外面')).toBe('不能提交')
})

it('只列有动静的工作树，限制各自的提交和文件，不能借旧工作树访问其他仓库', async () => {
  await put('a'); save()
  const other = join(home, '工作 树')
  git('worktree', 'add', '-q', '--detach', other)
  const { places, commit, detail } = group()
  expect(await places()).toHaveLength(1)
  await writeFile(join(other, 'a'), '新行')
  const [first, second] = await places()
  expect(second?.id).toBe(other)
  expect(second?.branch).toBeUndefined()
  expect(second?.commits).toEqual([])
  expect(await detail('a', first!.commits[0]!.sha, other)).toBeNull()
  expect((await commit(second!.stamp, ['a'], '工作树独有', other)).state).toBe('ok')
  const sha = run(other, 'rev-parse', 'HEAD').trim()
  expect((await places())[1]?.commits.map(item => item.sha)).toEqual([sha])
  expect(await detail('a', sha)).toBeNull()
  expect(await detail('a', sha, other)).toMatchObject({ hunks: [[{ kind: 'removed' }, { kind: 'added' }]] })
  expect((await group(other).places())[0]?.main).toBe(true)
  await unlink(join(other, '.git'))
  run(other, 'init', '-q')
  expect(await detail('a', undefined, other)).toBeNull()
  expect(await commit(second!.stamp, ['a'], '不允许', other)).toEqual({ state: 'failed' })
})

it('群内外写任务和 Claude 正在动手都拦，提交前再查，跳过只读、已结束与同名前缀目录', async () => {
  await put('a')
  const { groups, main, commit, state } = group()
  const { stamp } = await main()
  const active = { state: 'running', role: 'write', dir: join(root, '子目录') } as DispatchRun
  const running = { at: Date.now(), runs: [active] }
  state.mockResolvedValueOnce(running)
  expect(await commit(stamp, ['a'])).toEqual({ state: 'busy' })
  state.mockResolvedValueOnce({ ...running, runs: [] }).mockResolvedValueOnce({ ...running, runs: [{ ...active, session: '群外' }] })
  expect(await commit(stamp, ['a'])).toEqual({ state: 'busy' })
  expect(git('ls-files')).toBe('')
  const live = Reflect.get(groups, 'live')
  live.set(key, { turn: {}, look: false })
  expect(await commit(stamp, ['a'])).toEqual({ state: 'busy' })
  live.set(key, { turn: {}, look: true, tasks: [] })
  state.mockResolvedValue({ ...running, runs: [{ ...active, role: 'read' }, { ...active, state: 'done' }, { ...active, dir: root + '二' }] })
  expect((await commit(stamp, ['a'])).state).toBe('ok')
})

it('同一个仓库的两个工作树不能同时提交', async () => {
  await put('a'); save()
  const other = join(home, '工作树')
  git('worktree', 'add', '-q', '--detach', other)
  await put('a', '主目录'); await writeFile(join(other, 'a'), '另一份')
  const { places, commit, state } = group()
  const [one, two] = await places()
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  state.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; return { at: Date.now(), runs: [] } })
  const first = commit(one!.stamp, ['a'])
  await entered.promise
  try { expect(await commit(two!.stamp, ['a'], '同时提交', other)).toEqual({ state: 'failed' }) }
  finally { resume.resolve() }
  expect((await first).state).toBe('ok')
})

it('有冲突、合并待完成和变基中都能看，不能提交', async () => {
  const { main, commit } = group()
  await put('a'); save()
  git('checkout', '-qb', 'side')
  await put('a', '另一边\n'); save('另一个')
  git('checkout', '-q', 'main')
  await put('a', '这一边\n'); save('主分支')
  expect(() => git('merge', 'side')).toThrow()
  const check = async () => {
    const view = await main()
    expect(view.files.some(file => file.path === 'a')).toBe(true)
    expect(await commit(view.stamp, ['a'])).toEqual({ state: 'failed' })
  }
  await check()
  await put('a', '解决了'); git('add', 'a')
  await check()
  git('merge', '--abort')
  expect(() => git('rebase', 'side')).toThrow()
  await check()
  await put('a', '解决了'); git('add', 'a')
  await check()
})

it('符号链接只看链接本身，不调用外部比较、文字转换和文件监控', async () => {
  const { main, detail } = group()
  await put('a', '原文'); await put('.gitattributes', 'a diff=custom\n'); save()
  await put('a', '新文')
  const marker = join(home, '执行过')
  const tool = join(home, '检查')
  await writeFile(tool, '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n', { mode: 0o755 })
  git('config', 'diff.external', tool)
  git('config', 'diff.custom.textconv', tool)
  git('config', 'core.fsmonitor', tool)
  await writeFile(join(home, '外面'), '外部内容')
  await symlink('../外面', join(root, '链接'))
  const before = await index()
  const view = await main()
  expect(view.files.map(item => item.path)).toEqual(['a', '链接'])
  expect((await detail('链接'))?.hunks[0]?.[0]?.text).toBe('../外面')
  expect((await detail('a'))?.hunks[0]?.[1]?.text).toBe('新文')
  expect((await detail('a', view.commits[0]?.sha))?.hunks[0]?.[0]?.text).toBe('原文')
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await index()).toEqual(before)
})

it('子模块只列一项，文件夹不是仓库时隐藏入口', async () => {
  const other = join(home, '来源')
  await mkdir(other)
  expect((await group(other).groups.chat(key))?.repo).toBeUndefined()
  expect(await group(other).groups.changes(key)).toBeNull()
  run(other, 'init', '-q')
  await writeFile(join(other, '文件'), '一')
  run(other, 'add', '.')
  run(other, '-c', 'user.name=测试', '-c', 'user.email=test@example.org', 'commit', '-qm', '子模块')
  git('submodule', 'add', '-q', other, '模块')
  save()
  await put('模块/文件', '二')
  await put('模块/新文件')
  expect((await group().main()).files.map(item => item.path)).toEqual(['模块'])
})

it('新文件过大、二进制、截断与总数上限', async () => {
  const { main, detail } = group()
  await put('大', 'x'.repeat(1024 * 1024 + 1))
  await put('图', 'a\0b')
  await put('长', 'a\n'.repeat(maxChangeLines + 1))
  expect(await detail('大')).toEqual({ state: 'large', hunks: [] })
  expect(await detail('图')).toEqual({ state: 'binary', hunks: [] })
  const cut = await detail('长')
  expect(cut?.state).toBe('cut')
  expect(cut?.hunks[0]).toHaveLength(maxChangeLines)
  for (let start = 0; start < 3000; start += 50) await Promise.all(Array.from({ length: 50 }, (_, i) => put('a' + (start + i))))
  const view = await main()
  expect(view.total).toBe(3003)
  expect(view.files).toHaveLength(maxChangeFiles)
  expect(view.files.every(item => item.added === 1 && item.removed === 0)).toBe(true)
})

it('没有配置身份时提示设置，不动原暂存区', async () => {
  git('config', '--unset', 'user.name')
  git('config', '--unset', 'user.email')
  await put('a')
  const { main, commit } = group()
  expect(await commit((await main()).stamp, ['a'])).toEqual({ state: 'identity' })
  expect(git('ls-files')).toBe('')
})

it('有部分暂存和改名时，下一次普通提交只带没勾的暂存，不会退回勾选文件', async () => {
  await put('a'); await put('旧', '保留的第一行\n保留的第二行\n'); save()
  git('mv', '旧', '新')
  await put('新', '保留的第一行\n保留的第二行\n新增\n')
  await put('a', '中间版'); await put('b', '待提交'); git('add', 'a', 'b')
  await put('a', '最终版'); await put('b', '工作版')
  const { main, commit } = group()
  const view = await main()
  expect(view.files).toContainEqual(expect.objectContaining({ kind: 'renamed', path: '新', from: '旧' }))
  expect((await commit(view.stamp, ['a', '新'])).state).toBe('ok')
  expect(git('show', ':a')).toBe('最终版')
  expect(git('show', ':新')).toBe('保留的第一行\n保留的第二行\n新增\n')
  expect(git('diff', '--cached', '--name-only', '-z')).toBe('b\0')
  git('commit', '-qm', '普通提交')
  expect(git('diff', 'HEAD^', 'HEAD', '--name-only', '-z')).toBe('b\0')
  expect(git('show', 'HEAD:a')).toBe('最终版')
  expect(git('show', 'HEAD:b')).toBe('待提交')
  expect(await readFile(join(root, 'b'), 'utf8')).toBe('工作版')
})

it.each(['pre-commit', 'post-commit'])('%s 超时后结束整组进程，只在尚未提交时返回检查超时', async phase => {
  await put('a'); save()
  await put('a', '暂存'); git('add', 'a')
  await put('a', '改动')
  const before = await index()
  const hook = join(root, '.git/hooks', phase), pidFile = join(home, '检查进程')
  await writeFile(hook, '#!/bin/sh\nsleep 310 &\necho $$ $! > "' + pidFile + '"\nwait\n', { mode: 0o755 })
  const { main, commit } = group()
  const { stamp } = await main()
  const timers = vi.spyOn(globalThis, 'setTimeout')
  try {
    const request = commit(stamp, ['a'])
    const pids = await vi.waitFor(async () => {
      const ids = (await readFile(pidFile, 'utf8')).trim().split(' ').map(Number)
      expect(ids).toHaveLength(2)
      expect(ids.every(pid => pid > 1)).toBe(true)
      return ids
    }, 8000)
    const deadline = timers.mock.calls.findLast(([, ms]) => Number(ms) >= 10_000)!
    deadline[0]()
    const result = await request
    expect(deadline[1]).toBe(300_000)
    if (phase === 'pre-commit') expect(result).toEqual({ state: 'refused', detail: '提交前检查超过 5 分钟还没跑完，已停止检查。' })
    else expect(result).toEqual({ state: 'ok', sha: git('rev-parse', 'HEAD').trim() })
    for (const pid of pids) await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  } finally { timers.mockRestore() }
  if (phase === 'pre-commit') {
    expect(await index()).toEqual(before)
    await unlink(hook)
    expect((await commit(stamp, ['a'])).state).toBe('ok')
  }
  expect(git('show', 'HEAD:a')).toBe('改动')
  expect(git('show', ':a')).toBe('改动')
})

it.each(['pre-commit', 'post-commit'])('%s 留下占着输出的后台程序：提交照常很快完成，程序接着跑，写多少都不堵也不被停掉', async phase => {
  await put('a'); save()
  await put('a', '改动')
  const pidFile = join(home, '后台程序'), wrote = join(home, '写完了')
  await writeFile(join(root, '.git/hooks', phase), `#!/bin/sh\n(sleep 3; head -c 20000000 /dev/zero; echo 好 > "${wrote}"; sleep 30) &\necho $! > "${pidFile}"\n`, { mode: 0o755 })
  const { main, commit } = group(), { stamp } = await main(), started = Date.now()
  expect(await commit(stamp, ['a'])).toEqual({ state: 'ok', sha: git('rev-parse', 'HEAD').trim() })
  expect(Date.now() - started).toBeLessThan(6_000)
  const pid = Number(await readFile(pidFile, 'utf8'))
  try {
    await vi.waitFor(() => readFile(wrote), 8_000)
    expect(() => process.kill(pid, 0)).not.toThrow()
  // 有的系统里最后那条命令顶替了外壳，没有子程序可停。
  } finally { spawnSync('/usr/bin/pkill', ['-P', String(pid)]); try { process.kill(pid, 'SIGKILL') } catch {} }
})

it('跨天的事从起头算，做完后只列今天，历史的每个文件按对应提交取行', async () => {
  const yesterday = Date.now() - 86_400_000
  await put('a')
  vi.stubEnv('GIT_COMMITTER_DATE', new Date(yesterday).toISOString())
  const { main, commit, groups, detail } = group()
  const first = await commit((await main()).stamp, ['a'], '昨天')
  vi.stubEnv('GIT_COMMITTER_DATE', undefined)
  expect(first.state).toBe('ok')
  await put('a', '今天'); save('今天')
  expect((await main()).commits.map(item => item.title)).toEqual(['今天'])
  const messages = [{ id: '1', at: yesterday - 5000, from: 'me', kind: 'say', text: '接着改' }]
  Reflect.get(groups, 'messages').set(key, Promise.resolve(messages))
  const history = (await main()).commits
  expect(history.map(item => item.title)).toEqual(['今天', '昨天'])
  expect((await detail('a', history[1]!.sha))?.hunks[0]?.[0]?.text).toBe('一行')
  messages.push({ id: '2', at: Date.now(), from: 'claude', kind: 'summary', text: '完成' })
  expect(await detail('a', history[1]!.sha)).toBeNull()
})

it('从预加载入口读、看、提交，主进程拒绝伪造窗口、多余参数和错误类型', async () => {
  await put('a')
  const id = 'dir:' + root
  await mkdir(join(home, 'groups'), { recursive: true })
  await writeFile(join(home, 'groups/groups.json'), JSON.stringify({ [id]: { dir: root, models: {} } }))
  const host = await standaloneFixture(home)
  try {
    const bridge = host.bridge.dispatch!
    const view = (await bridge.changes(id))!.places[0]!
    expect((await bridge.changeText(id, root, 'a'))?.hunks[0]?.[0]?.text).toBe('一行')
    const handler = host.handlers.get('monitor:dispatch')!
    const forged = { ...host.event, sender: {} }
    for (const args of [['changes', id], ['change-text', id, root, 'a']]) {
      expect(await handler(forged, ...args)).toBeNull()
      expect(await handler(host.event, ...args, 42)).toBeNull()
      for (let i = 1; i < args.length; i++) expect(await handler(host.event, ...args.with(i, 42))).toBeNull()
    }
    const args = ['commit-changes', id, root, ['a'], view.stamp, '说明']
    const failed = { state: 'failed' }
    expect(await handler(forged, ...args)).toEqual(failed)
    expect(await handler(host.event, ...args, 42)).toEqual(failed)
    for (let i = 1; i < args.length; i++) expect(await handler(host.event, ...args.with(i, 42))).toEqual(failed)
    for (const invalid of [['a', 42], new Array(1), 'a', []]) expect(await handler(host.event, ...args.with(3, invalid))).toEqual(failed)
    expect((await bridge.commitChanges(id, root, ['a'], view.stamp, '说明')).state).toBe('ok')
    expect(git('log', '--format=%s')).toBe('说明\n')
  } finally { host.dispose() }
})

it('检查脚本按通配符格式化并暂存后，勾选文件的真实暂存区跟随提交内容', async () => {
  await put('a.ts', '原文'); await put('b', '原文'); save()
  await put('a.ts', '手写版'); await put('b', '待提交'); git('add', 'b')
  await writeFile(join(root, '.git/hooks/pre-commit'), `#!/bin/sh
set -e
test -z "$GIT_LITERAL_PATHSPECS$GIT_OPTIONAL_LOCKS$GIT_NO_LAZY_FETCH"
test -z "$(git config --get core.fsmonitor)"
test "$(git diff --cached --name-only -- '*.ts')" = 'a.ts'
printf 格式化版 > a.ts
git add -- '*.ts'
printf 工作版 > a.ts
`, { mode: 0o755 })
  const { main, commit } = group()
  const result = await commit((await main()).stamp, ['a.ts'])
  expect(result).toMatchObject({ state: 'ok' })
  expect(git('show', 'HEAD:a.ts')).toBe('格式化版')
  expect(git('show', ':a.ts')).toBe('格式化版')
  expect(await readFile(join(root, 'a.ts'), 'utf8')).toBe('工作版')
  expect(git('diff', '--cached', '--name-only')).toBe('b\n')
  expect(git('show', 'HEAD:b')).toBe('原文')
  expect(git('show', ':b')).toBe('待提交')
})

it('提交完成后即使暂存区副本更新失败也返回成功，原暂存区不受损', async () => {
  await put('a'); save()
  await put('a', '新内容')
  const before = await index()
  await writeFile(join(root, '.git/hooks/post-commit'), '#!/bin/sh\nfor file in .git/monitor-*; do mkdir "$file.index.lock"; done\n', { mode: 0o755 })
  const { main, commit } = group()
  const result = await commit((await main()).stamp, ['a'])
  expect(result).toEqual({ state: 'ok', sha: git('rev-parse', 'HEAD').trim() })
  expect(git('show', 'HEAD:a')).toBe('新内容')
  expect(await index()).toEqual(before)
  await expect(readFile(join(root, '.git/index.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
})

const gone = (path: string) => expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
const slowHook = (seconds: number) => writeFile(join(root, '.git/hooks/pre-commit'), `#!/bin/sh\necho $$ > "${join(home, '检查进程')}"\nsleep ${seconds}\n`, { mode: 0o755 })
const hookPid = () => vi.waitFor(async () => {
  const pid = Number(await readFile(join(home, '检查进程'), 'utf8'))
  expect(pid).toBeGreaterThan(1)
  return pid
}, 15_000)

it('退出时等正在进行的提交收尾，之后不再接新的提交', async () => {
  await put('a'); save()
  await put('a', '改动')
  await slowHook(1)
  const { groups, main, commit } = group(), { stamp } = await main()
  const request = commit(stamp, ['a'])
  await hookPid()
  expect(groups.count).toBe(1)
  await groups.shutdown()
  expect(groups.count).toBe(0)
  expect(git('show', 'HEAD:a')).toBe('改动')
  expect(git('status', '--porcelain')).toBe('')
  await gone(join(root, '.git/index.lock'))
  expect((await request).state).toBe('ok')
  await put('a', '再改')
  expect(await commit(stamp, ['a'])).toEqual({ state: 'failed' })
})

it('退出时提交检查迟迟不完，到时停掉它并放开锁，项目原样留着', async () => {
  await put('a'); save()
  await put('a', '改动')
  await slowHook(310)
  const before = await index(), head = git('rev-parse', 'HEAD')
  const { groups, main, commit } = group(root, { writesMs: 100 })
  const request = commit((await main()).stamp, ['a'])
  const pid = await hookPid()
  await groups.shutdown()
  expect(await request).toEqual({ state: 'failed' })
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  await gone(join(root, '.git/index.lock'))
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(await index()).toEqual(before)
  expect((await readdir(join(root, '.git'))).filter(name => name.startsWith('monitor-'))).toEqual([])
})

/** 在另一个进程里提交，检查跑起来以后像崩溃那样直接没了。 */
async function crash(paths: string[]) {
  const code = `const { readChanges, commitChanges } = await import(${JSON.stringify(resolve('src/main/changes.ts'))})
    const project = ${JSON.stringify({ dir: root, home, now: 1 })}, place = (await readChanges(project)).places[0]
    await commitChanges(project, place.id, ${JSON.stringify(paths)}, place.stamp, '崩溃前的提交', async () => false)`
  const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', code], { stdio: 'ignore' })
  const pid = await hookPid()
  // 等锁里记下检查的进程。
  await new Promise(done => setTimeout(done, 500))
  child.kill('SIGKILL')
  await new Promise(done => child.once('exit', done))
  return pid
}

it('崩溃留下的锁：检查还在跑时不碰，跑完后收拾干净，暂存区跟上已经成功的提交，没勾的暂存留着', async () => {
  await put('a'); await put('b'); save()
  await put('a', '改动'); await put('b', '待提交'); git('add', 'b')
  await slowHook(6)
  const pid = await crash(['a'])
  const { main, commit } = group()
  expect(await commit((await main()).stamp, ['b'])).toEqual({ state: 'locked' })
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 15_000)
  await vi.waitFor(() => expect(git('show', 'HEAD:a')).toBe('改动'))
  await rm(join(root, '.git/hooks/pre-commit'))
  // 收拾完清单和刚才看的不一样，要再看一眼。
  expect(await commit((await main()).stamp, ['b'])).toEqual({ state: 'changed' })
  await gone(join(root, '.git/index.lock'))
  expect(git('show', ':a')).toBe('改动')
  expect(git('diff', '--cached', '--name-only')).toBe('b\n')
  expect((await commit((await main()).stamp, ['b'])).state).toBe('ok')
  expect(git('status', '--porcelain')).toBe('')
  expect((await readdir(join(root, '.git'))).filter(name => name.startsWith('monitor-'))).toEqual([])
}, 60_000)

it('崩溃时提交还没成功：下次放开锁就能提交，原来的暂存一个字节不动', async () => {
  await put('a'); await put('b'); save()
  await put('a', '暂存'); git('add', 'a'); await put('a', '改动')
  await slowHook(310)
  const before = await index(), pid = await crash(['a'])
  process.kill(-Number(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8' })), 'SIGKILL')
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
  expect(await index()).toEqual(before)
  await rm(join(root, '.git/hooks/pre-commit'))
  const { main, commit } = group()
  expect((await commit((await main()).stamp, ['a'])).state).toBe('ok')
  expect(git('log', '--format=%s')).toBe('这次提交\n起点\n')
  expect(git('status', '--porcelain')).toBe('')
}, 60_000)

it('敏感文件只认配置扩展名、私钥和实际环境文件，源码、模板和公钥证书照常勾选', async () => {
  const marked = ['.env', '.env.local', '.npmrc', 'id_ed25519', '私钥.key', 'certificate.pem', 'password', 'private-key.json',
    'PRIVATE_KEY.YML', 'secret.yaml', 'credentials.txt', 'password.toml', 'secret.ini', 'secret.conf', 'credentials.cfg',
    'password.properties', 'credentials.csv', 'secret.xml', 'privateKey.plist']
  const plain = ['PasswordField.tsx', 'secret-scan.ts', 'credential.js', 'private-key.md', 'secret.json.ts',
    '.env.example', '.env.sample', '.env.template', 'server.crt', 'secret.cer', 'secret-source/file.txt']
  await mkdir(join(root, 'secret-source'))
  for (const name of [...marked, ...plain]) await put(name)
  const { main } = group()
  const check = (files: { path: string; secret?: true }[]) => {
    expect(files.filter(file => file.secret).map(file => file.path).sort()).toEqual(marked.toSorted())
    expect(files.filter(file => !file.secret).map(file => file.path).sort()).toEqual(plain.toSorted())
  }
  check((await main()).files)
  save()
  check((await main()).commits[0]!.files)
})

it('派活只占用最深的工作树，干净的内置工作树也不拦外层提交', async () => {
  await put('.gitignore', '.burn-wt/\n'); await put('a'); save()
  const child = join(root, '.burn-wt', 'x'), nested = join(child, '.burn-wt', 'y')
  git('worktree', 'add', '-q', '--detach', child)
  git('worktree', 'add', '-q', '--detach', nested)
  await put('a', '主目录')
  const { state, main, places, commit } = group()
  const active = { role: 'write', state: 'running', dir: join(nested, '子目录') } as DispatchRun
  state.mockResolvedValue({ at: Date.now(), runs: [active] })
  expect(await places()).toHaveLength(1)
  expect((await commit((await main()).stamp, ['a'])).state).toBe('ok')
  await writeFile(join(child, 'a'), '第一层')
  await writeFile(join(nested, 'a'), '第二层')
  const views = await places()
  const stamp = (dir: string) => views.find(item => item.id === dir)!.stamp
  expect(await commit(stamp(nested), ['a'], '里层', nested)).toEqual({ state: 'busy' })
  expect((await commit(stamp(child), ['a'], '外层', child)).state).toBe('ok')
  await put('a', '第二次修改')
  state.mockResolvedValue({ at: Date.now(), runs: [{ ...active, dir: child + '同名前缀' }] })
  expect(await commit((await main()).stamp, ['a'])).toEqual({ state: 'busy' })
})

it('列表并行最多四个工作树，点击文件只查目标工作树，重新核对路径和提交', async () => {
  await put('a'); save()
  const dirs = Array.from({ length: 6 }, (_, i) => join(home, '工作树' + i))
  for (const dir of dirs) {
    git('worktree', 'add', '-q', '--detach', dir)
    await writeFile(join(dir, 'a'), '修改')
  }
  const target = dirs[1]!
  run(target, 'commit', '-qam', '分支独有')
  await writeFile(join(target, 'a'), '未提交')
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  let active = 0, peak = 0
  const queried = new Set<string>()
  vi.mocked(spawn).mockImplementation((command, args, options) => {
    const child = actual.spawn(command, args, options)
    if (command === 'git') {
      peak = Math.max(peak, ++active)
      child.once('close', () => { active-- })
      if (!args.includes('worktree') && !args.includes('rev-parse')) queried.add(String(options.cwd))
    }
    return child
  })
  const { places, detail } = group()
  const views = await places()
  expect(views).toHaveLength(7)
  expect(peak).toBeGreaterThan(1)
  expect(peak).toBeLessThanOrEqual(4)
  expect(active).toBe(0)
  expect(queried).toEqual(new Set([root, ...dirs]))
  queried.clear()
  vi.mocked(spawn).mockClear()
  const sha = views.find(view => view.id === target)!.commits[0]!.sha
  expect((await detail('a', undefined, target))?.hunks[0]?.[1]?.text).toBe('未提交')
  expect((await detail('a', sha, target))?.hunks[0]?.[1]?.text).toBe('修改')
  expect(queried).toEqual(new Set([target]))
  const visited = vi.mocked(spawn).mock.calls.map(([, , options]) => options.cwd)
  expect(new Set(visited)).toEqual(new Set([root, target]))
  run(target, 'restore', 'a')
  expect(await detail('a', undefined, target)).toBeNull()
  git('merge', '--ff-only', sha)
  expect(await detail('a', sha, target)).toBeNull()
})

it('某个工作树读到一半被删掉时只少那一份，其余照常列出', async () => {
  await put('a'); save()
  const gone = join(home, '快没了'), kept = join(home, '还在')
  for (const dir of [gone, kept]) { git('worktree', 'add', '-q', '--detach', dir); await writeFile(join(dir, 'a'), '修改') }
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  vi.mocked(spawn).mockImplementation((command, args, options) =>
    actual.spawn(options.cwd === gone && args.includes('diff') ? '/usr/bin/false' : command, args, options))
  expect((await group().places()).map(place => place.id)).toEqual([root, kept])
})

it('改名后原来的名字又有了新文件：只勾改名的那个，不把没勾的新内容带进提交', async () => {
  const { main, commit } = group()
  await put('旧名字', '第一行\n第二行\n第三行\n'); save()
  git('mv', '旧名字', '新名字')
  await put('旧名字', '没勾选的新内容\n')
  const view = await main()
  expect(view.files).toContainEqual(expect.objectContaining({ path: '新名字', from: '旧名字', kind: 'renamed' }))
  expect((await commit(view.stamp, ['新名字'])).state).toBe('ok')
  expect(git('ls-tree', '-rz', '--name-only', 'HEAD')).toBe('新名字\0')
  expect(await readFile(join(root, '旧名字'), 'utf8')).toBe('没勾选的新内容\n')
  const after = await main()
  expect(after.files.map(item => [item.path, item.kind])).toEqual([['旧名字', 'added']])
  // 两个都勾时，新内容照常提交。
  expect((await commit(after.stamp, ['旧名字'])).state).toBe('ok')
  expect(git('show', 'HEAD:旧名字')).toBe('没勾选的新内容\n')
})

it('别的群用同一个文件夹正在改时也不能提交；上层只是放项目的文件夹不拦', async () => {
  await put('a')
  const { groups, main, commit } = group()
  const all = Reflect.get(groups, 'options') as { projects: { read: () => Promise<unknown> } }
  const chat = (name: string, dir: string) => ({ key: name, name, chats: [{ dir, hidden: false }] })
  await writeFile(join(home, '群/groups.json'), JSON.stringify({
    [key]: { dir: root, models: {} }, 别的群: { dir: root, models: {} }, 上层: { dir: home, models: {} },
  }))
  all.projects.read = async () => [chat(key, root), chat('别的群', root), chat('上层', home)]
  const live = Reflect.get(groups, 'live'), starting = Reflect.get(groups, 'starting')
  const { stamp } = await main()
  live.set('别的群', { turn: {}, look: false })
  expect(await commit(stamp, ['a'])).toEqual({ state: 'busy' })
  live.delete('别的群'); starting.add('别的群')
  expect(await commit(stamp, ['a'])).toEqual({ state: 'busy' })
  starting.delete('别的群'); live.set('上层', { turn: {}, look: false })
  expect((await commit(stamp, ['a'])).state).toBe('ok')
})

it('刷新以后再读同一个文件，不沿用刷新前还没读完的那次', async () => {
  await put('a', '旧\n'); save(); await put('a', '第一版\n')
  const { detail } = group()
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  let first = true, reached = () => {}
  const stuck = new Promise<void>(resolve => { reached = resolve }), hold = join(home, '放行')
  vi.mocked(spawn).mockImplementation((command, args, options) => {
    if (!first || !args.includes('--patch')) return actual.spawn(command, args, options)
    first = false
    // 第一次先读出旧内容，再等放行才交回。
    const child = actual.spawn('/bin/sh', ['-c', 'out=$(git "$@"); : > "$READ"; while [ ! -e "$HOLD" ]; do sleep 0.02; done; printf "%s\\n" "$out"', 'sh', ...args],
      { ...options, env: { ...options.env, HOLD: hold, READ: hold + '-已读' } })
    reached()
    return child
  })
  const before = detail('a')
  await stuck
  await vi.waitFor(() => readFile(hold + '-已读'), 5000)
  await put('a', '第二版\n')
  const after = await detail('a')
  await writeFile(hold, '')
  expect(after?.hunks[0]?.at(-1)?.text).toBe('第二版')
  expect((await before)?.hunks[0]?.at(-1)?.text).toBe('第一版')
})

it('使用者让 Git 省掉空白行前的空格时，行号也不错位', async () => {
  git('config', 'diff.suppressBlankEmpty', 'true')
  await put('a', '甲\n\n旧\n'); save(); await put('a', '甲\n\n新\n')
  expect((await group().detail('a'))?.hunks[0]).toEqual([{ kind: 'same', text: '甲', was: 1, now: 1 }, { kind: 'same', text: '', was: 2, now: 2 },
    { kind: 'removed', text: '旧', was: 3 }, { kind: 'added', text: '新', now: 3 }])
})

it.each(['文件', '符号链接'])('文件夹换成同名%s：一起勾上能提交；只勾一半时说明要一起勾哪些', async reason => {
  await mkdir(join(root, '子'))
  await put('子/甲')
  await put('子/乙')
  save()
  await rm(join(root, '子'), { recursive: true })
  if (reason === '文件') await put('子', '新内容\n')
  else await symlink('别处', join(root, '子'))
  const { main, commit } = group(), { stamp, files } = await main()
  expect(files.map(file => file.path)).toEqual(['子', '子/乙', '子/甲'])
  const before = await index()
  expect(await commit(stamp, ['子'])).toEqual({ state: 'together', paths: ['子/乙', '子/甲'] })
  expect(await commit(stamp, ['子', '子/甲'])).toEqual({ state: 'together', paths: ['子/乙'] })
  expect(await index()).toEqual(before)
  expect(await commit(stamp, ['子', '子/甲', '子/乙'])).toMatchObject({ state: 'ok' })
  expect(git('ls-tree', '--name-only', '-r', '-z', 'HEAD')).toBe('子\0')
  expect(git('status', '--porcelain')).toBe('')
})

it('文件换成同名文件夹，只勾里面的新文件时也说明要一起勾上原来那个', async () => {
  await put('子')
  save()
  await unlink(join(root, '子'))
  await mkdir(join(root, '子'))
  await put('子/甲')
  const { main, commit } = group(), { stamp } = await main()
  expect(await commit(stamp, ['子/甲'])).toEqual({ state: 'together', paths: ['子'] })
  expect(await commit(stamp, ['子/甲', '子'])).toMatchObject({ state: 'ok' })
})

it('同一秒内改成一样长的内容，提交别的文件以后仍列在清单里', async () => {
  await put('甲', '零')
  await put('乙', '零')
  save()
  const { main, commit } = group()
  for (let same = false; !same;) {
    await new Promise(resolve => setTimeout(resolve, 1005 - Date.now() % 1000))
    const second = Math.floor(Date.now() / 1000)
    for (const name of ['甲', '乙']) await unlink(join(root, name))
    git('checkout', '--', '.')
    for (const name of ['甲', '乙']) await put(name, '三')
    same = second === Math.floor(Date.now() / 1000)
  }
  // 真点合回、提交时已经过了那一秒。
  await new Promise(resolve => setTimeout(resolve, 1000))
  const { stamp, files } = await main()
  expect(files.map(file => file.path)).toEqual(['乙', '甲'])
  expect(await commit(stamp, ['甲'])).toMatchObject({ state: 'ok' })
  expect((await main()).files.map(file => file.path)).toEqual(['乙'])
})

it('检查用的临时副本不列在「看改动」里，按它的位置取内容、提交都不行；别的工作树照常', async () => {
  await put('甲', '一\n')
  save()
  const checks = new ProjectChecks({ root: join(home, '数据'), home, store: new ProjectStore(join(home, '数据')), environment: async () => ({ HOME: home, PATH: '/usr/bin:/bin' }) })
  const { groups, places, detail, commit } = group(root, { checks })
  // 检查真的在跑时，它那一份就在这个位置。
  const inside = [join(home, '.agent-monitor/checks/12345678/中文 项目')], mine = join(home, '别的副本')
  for (const [i, at] of [...inside, mine].entries()) {
    git('worktree', 'add', '-q', '-b', '分支' + i, at)
    await writeFile(join(at, '甲'), '改了\n')
  }
  expect((await places()).map(place => place.id)).toEqual([root, mine])
  const { stamp } = (await places()).find(place => place.id === mine)!
  for (const at of inside) {
    expect(await detail('甲', undefined, at)).toBeNull()
    expect(await commit(stamp, ['甲'], '提交', at)).toEqual({ state: 'failed' })
  }
  expect((await detail('甲', undefined, mine))?.hunks).toHaveLength(1)
  expect(await commit(stamp, ['甲'], '提交', mine)).toMatchObject({ state: 'ok' })
  expect(groups.count).toBe(0)
})
