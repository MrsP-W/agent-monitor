import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as automations from '../../src/main/automations.ts'
import { trees } from '../../src/main/changes.ts'
import { ProjectChecks } from '../../src/main/project-check.ts'
import { ProjectStore } from '../../src/main/project-store.ts'

const { buildSync } = createRequire(import.meta.url)('esbuild') as { buildSync(options: Record<string, unknown>): void }

const key = 'dir:/books', never = new AbortController().signal
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trimEnd()
const until = (check: () => unknown) => vi.waitFor(check, 15_000)

let root: string, home: string, data: string, dir: string, store: ProjectStore, checks: ProjectChecks
const env = () => ({ HOME: home, PATH: '/usr/bin:/bin', SHOP_TOKEN: '不该看到' })
beforeEach(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  root = await realpath(await mkdtemp(join(tmpdir(), 'project-check-')))
  home = join(root, 'home'); data = join(root, 'data'); dir = join(root, '网店')
  await Promise.all([home, data, dir].map(path => mkdir(path)))
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', '测试')
  git(dir, 'config', 'user.email', 'test@example.com')
  await put('.gitignore', 'node_modules/\n.env\n')
  await put('价格', '10')
  save('开头')
  store = new ProjectStore(data)
  checks = new ProjectChecks({ root: data, home, store, environment: async () => env() })
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const put = (name: string, text: string, at = dir) => writeFile(join(at, name), text)
const save = (text: string, at = dir) => { git(at, 'add', '-A'); git(at, 'commit', '-qm', text); return git(at, 'rev-parse', 'HEAD') }
const head = () => git(dir, 'rev-parse', 'HEAD')
async function check(command: string, sha = head(), signal = never) {
  const result = await checks.check({ key, dir }, sha, command, signal)
  if (result.state === 'broken') throw new Error(result.what)
  return result
}
const saved = async () => {
  const read = await store.read(key, 'checks')
  return read.state === 'ok' ? read.value.checks : read.state
}
/** 正在用的临时那一份，还没建好就是 undefined。 */
async function copy() {
  const [short] = await readdir(join(home, '.agent-monitor/checks')).catch(() => [])
  return short && join(home, '.agent-monitor/checks', short, basename(dir))
}
const began = async (name = '开始') => (await until(async () => expect(await readdir((await copy())!)).toContain(name)), (await copy())!)
/** 项目里他看得到、git 认得的全部。 */
async function snapshot() {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(item => item.isFile() && !join(item.parentPath, item.name).startsWith(join(dir, '.git/')))
  return {
    head: git(dir, 'symbolic-ref', 'HEAD'), refs: git(dir, 'for-each-ref'), status: git(dir, 'status', '--porcelain', '--ignored'),
    trees: git(dir, 'worktree', 'list', '--porcelain'), config: await readFile(join(dir, '.git/config'), 'utf8'),
    index: (await readFile(join(dir, '.git/index'))).toString('base64'), registered: await readdir(join(dir, '.git/worktrees')).catch(() => []),
    files: Object.fromEntries(await Promise.all(files.map(async file => [join(file.parentPath, file.name), await readFile(join(file.parentPath, file.name), 'utf8')]))),
  }
}
const leftovers = async () => [...await readdir(join(home, '.agent-monitor/checks')).catch(() => []), ...await readdir(join(data, 'checking')).catch(() => [])]

const noSandbox = process.platform !== 'darwin' || spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true']).status !== 0
describe.skipIf(noSandbox)('合回前自动检查', () => {
  it('通过、没通过、没跑起来分得开，结果记下来', async () => {
    const passed = await check('echo 查完了'), failed = await check('echo 总价不对; exit 3'), unrun = await check('没有这个命令')
    expect(passed).toMatchObject({ state: 'passed', tail: '查完了', tree: git(dir, 'rev-parse', 'HEAD^{tree}') })
    expect(failed).toMatchObject({ state: 'failed', tail: '总价不对' })
    expect(unrun).toMatchObject({ state: 'unrun', tail: expect.stringContaining('command not found') })
    expect(await saved()).toEqual([passed, failed, unrun])
    expect(await leftovers()).toEqual([])
  })

  it('被停下的说是被停下，只留它自己打印的，很快结束，什么都不留下', async () => {
    const controller = new AbortController(), before = await snapshot(), running = check('echo 查到一半; touch 开始; sleep 30', head(), controller.signal)
    await began()
    const at = Date.now()
    controller.abort()
    expect(await running).toMatchObject({ state: 'stopped', tail: '查到一半' })
    expect(Date.now() - at).toBeLessThan(8000)
    expect(await snapshot()).toEqual(before)
    expect(await leftovers()).toEqual([])
  })

  it('超过 10 分钟就停下，说是太久', async () => {
    const wait = setTimeout
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let done = false
      const running = check('echo 还没完; touch 开始; sleep 60').finally(() => { done = true })
      while (!await readdir(await copy() ?? '').then(names => names.includes('开始'), () => false)) await new Promise(resolve => wait(resolve, 50))
      vi.advanceTimersByTime(600_000)
      while (!done) { await new Promise(resolve => wait(resolve, 50)); vi.advanceTimersByTime(50) }
      expect(await running).toMatchObject({ state: 'timeout', tail: expect.stringContaining('还没完') })
    } finally { vi.useRealTimers() }
    expect(await leftovers()).toEqual([])
  })

  it('只留最后 4000 字，去掉像密钥的内容', async () => {
    const { tail } = await check(`printf 'x %.0s' {1..5000}; echo; echo API_KEY=sk-abcdefghijkl; echo ${home}/账本; echo 最后一行; exit 1`)
    expect(tail.length).toBeLessThanOrEqual(4000)
    expect(tail).toMatch(/~\/账本\n最后一行$/u)
    expect(tail).not.toContain('abcdefghijkl')
  })

  it('密钥正好被截断时，露出来的后半截也去掉；没截断的一个字不少，监控台自己加的说明留着', async () => {
    const long = (count: number) => `printf 'x %.0s' {1..${count}}`, secret = 'echo DB_PASSWORD=hunter2-very-secret-pw'
    // 换行、整段只有一行、末尾有空行，三种都从密钥中间截断。
    for (const command of [`${secret}; ${long(1985)}; echo; exit 1`, `echo -n 'DB_PASSWORD=hunter2-very-secret-pw '; ${long(1990)}; exit 1`, `${secret}; ${long(1970)}; repeat 30 echo; exit 1`]) {
      const { state, tail } = await check(command)
      expect(state).toBe('failed')
      expect(tail).not.toMatch(/secret|-pw/u)
      expect(tail.length).toBeGreaterThan(3500)
    }
    expect((await check(`echo 第一行; ${long(1800)}; exit 1`)).tail).toMatch(/^第一行\n/u)
    const killed = await check(`${secret}; ${long(1985)}; echo; echo 最后一行; kill -9 $$`)
    expect(killed.tail).toMatch(/^检查没跑完就被结束了。\nx [^]*最后一行$/u)
    expect(killed.tail).not.toMatch(/secret|-pw/u)
    expect(killed.tail.length).toBeLessThanOrEqual(4000)
  })

  it('检查在自己的临时文件夹里留下只读的文件夹，照样算通过，临时文件夹也删干净', async () => {
    const { state, tail } = await check('mkdir -p "$TMPDIR/只读/里面"; echo 1 > "$TMPDIR/只读/里面/文件"; chmod -R a-w "$TMPDIR/只读"; basename "$TMPDIR"')
    expect(state).toBe('passed')
    expect(tail).toMatch(/^agent-monitor-check-\w+$/u)
    expect(existsSync(join(tmpdir(), tail))).toBe(false)
  })

  it('没截断、正好接近 4000 字的，第一行也不丢', async () => {
    const { tail } = await check(`echo 第一行; printf 'x %.0s' {1..1995}; exit 1`)
    expect(tail.length).toBeGreaterThan(3900)
    expect(tail).toMatch(/^第一行\nx /u)
  })

  it('没能准备好就开不了头：只用大白话说清，系统和 Git 的英文报错不写出来；硬盘满了单独说；被停下的不带报错', async () => {
    const failing = (error: Error) => new ProjectChecks({ root: data, home, store, environment: async () => { throw error } }).check({ key, dir }, head(), 'echo 好', never)
    const unready = '没能准备好检查用的那一份。\n', full = '电脑硬盘满了，没法检查。腾出一些空间再查一次。'
    expect(await failing(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))).toMatchObject({ state: 'unrun', tail: full })
    expect(await failing(new Error('fatal: cannot create directory: No space left on device'))).toMatchObject({ state: 'unrun', tail: full })
    await rm(join(home, '.agent-monitor'), { recursive: true })
    await put('.agent-monitor', '不是文件夹', home)
    expect(await check('echo 好')).toMatchObject({ state: 'unrun', tail: unready + '可以再查一次。' })
    await rm(join(home, '.agent-monitor'))
    // Git 的报错里带着中文路径，也不能当成是监控台写的。
    expect(await failing(Object.assign(new Error("fatal: could not create leading directories of '网店'"), { code: 128 }))).toMatchObject({ state: 'unrun', tail: unready + '可以再查一次。' })
    expect(await failing(new Error('这次提交里没有群所在的文件夹。'))).toMatchObject({ state: 'unrun', tail: unready + '这次提交里没有群所在的文件夹。' })
    vi.spyOn(automations, 'runCheck').mockRejectedValueOnce(Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }))
    expect(await check('echo 好')).toMatchObject({ state: 'unrun', tail: '检查没能做完。\n可以再查一次。' })
    const controller = new AbortController()
    const stopping = new ProjectChecks({ root: data, home, store, environment: async () => { controller.abort(); return env() } })
    expect(await stopping.check({ key, dir }, head(), 'echo 好', controller.signal)).toMatchObject({ state: 'stopped', tail: '' })
  })

  it('查的是那一次提交，不带没提交的；依赖照样带进去；断网，看不到像密钥的环境变量', async () => {
    await mkdir(join(dir, '页面/node_modules/包'), { recursive: true })
    await mkdir(join(dir, 'node_modules/包'), { recursive: true })
    await put('node_modules/包/说明', '依赖')
    await put('页面/node_modules/包/说明', '里层依赖')
    await put('页面/内容', '旧')
    const sha = save('旧的')
    await put('页面/内容', '新')
    save('新的')
    await put('价格', '没提交')
    await put('.env', '不带')
    // 群开在子目录时，检查也在同一个子目录里跑。
    const result = await checks.check({ key, dir: join(dir, '页面') }, sha, `[ "$(cat 内容)" = 旧 ] || exit 11
[ "$(cat ../价格)" = 10 ] || exit 12
[ "$(cat node_modules/包/说明)$(cat ../node_modules/包/说明)" = 里层依赖依赖 ] || exit 13
[ -e ../.env ] && exit 14
[ -z "$SHOP_TOKEN" ] || exit 15
/usr/bin/nc -z -w 1 127.0.0.1 9 2>&1 | grep -q 'Operation not permitted' || /usr/bin/perl -MSocket -e 'socket(S,PF_INET,SOCK_STREAM,0); exit(connect(S,sockaddr_in(9,inet_aton("127.0.0.1"))) || $!{EPERM} ? ($!{EPERM} ? 0 : 1) : 1)' || exit 16
exit 0`, never)
    expect(result).toMatchObject({ state: 'passed' })
  })

  it('检查想改项目也改不到：文件、分支、暂存、登记前后都一样', async () => {
    await put('暂存的', '一'); git(dir, 'add', '暂存的'); await put('没入库的', '二'); await put('价格', '改到一半')
    await mkdir(join(dir, 'node_modules')); await put('node_modules/包', '原样')
    // 他自己另开的一份，也不能动。
    git(dir, 'worktree', 'add', '-q', '-b', '他的', join(root, '他的'))
    const before = await snapshot()
    const result = await check(`echo 坏 > '${dir}/价格'; rm -rf '${dir}/没入库的' '${dir}/node_modules' '${dir}/.git/index'
echo 坏 > node_modules/包; echo 坏 > 价格
git add -A; git commit -qm 坏; git branch 坏; git stash; git checkout -b 坏; git config user.name 坏; git worktree prune
git -C '${dir}' checkout -q -- 价格; git -C '${dir}' branch -D 他的; git -C '${dir}' worktree remove --force '${root}/他的'
exit 0`)
    expect(result.state).toBe('passed')
    expect(await snapshot()).toEqual(before)
    expect(await readFile(join(root, '他的/价格'), 'utf8')).toBe('10')
    expect(await leftovers()).toEqual([])
  })

  it('检查留下只读、打不开的文件夹，也删得干净，不顺着链接改到外面', async () => {
    const outside = join(root, '外面')
    await mkdir(join(outside, '只读'), { recursive: true }); await chmod(join(outside, '只读'), 0o555)
    const before = await snapshot(), controller = new AbortController()
    const leave = `mkdir -p 结果/里/深; echo 1 > 结果/里/深/x; ln -s '${outside}' 结果/链接; chmod 555 结果/里/深; chmod 0 结果/里`
    expect((await check(leave)).state).toBe('passed')
    expect(await leftovers()).toEqual([])
    expect(await snapshot()).toEqual(before)
    const running = check(leave + '; touch 开始; sleep 30', head(), controller.signal)
    await began()
    controller.abort()
    expect((await running).state).toBe('stopped')
    expect(await leftovers()).toEqual([])
    expect(await snapshot()).toEqual(before)
    expect((await stat(join(outside, '只读'))).mode & 0o777).toBe(0o555)
  })

  it('同一份内容、同一条命令通过过就用上次的；没通过、没跑成的会真的再查', async () => {
    const first = await check('echo 好')
    git(dir, 'commit', '-q', '--allow-empty', '-m', '内容一样的另一次提交')
    expect(await check('echo 好')).toEqual(first)
    expect(await saved()).toHaveLength(1)
    // 少装了依赖没通过，装好以后内容没变，也要能查出通过。
    const needs = '[ -e node_modules/包 ]', bad = await check(needs)
    expect(bad.state).toBe('failed')
    await mkdir(join(dir, 'node_modules')); await put('node_modules/包', '装好了')
    expect(await check(needs)).toMatchObject({ state: 'passed' })
    expect(await saved()).toHaveLength(3)
    await put('价格', '11'); save('内容变了')
    expect((await check('echo 好')).id).not.toBe(first.id)
    const missing = await check('没有这个命令')
    expect((await check('没有这个命令')).id).not.toBe(missing.id)
  })

  it('同一个项目一次只查一个，别的项目不用等；排队时停下不用等前面的', async () => {
    const one = check('touch 开始; sleep 2; exit 0'), at = Date.now()
    await began()
    const controller = new AbortController(), same = check('touch 开始; sleep 2; exit 0'), stopped = check('echo 轮不到', head(), controller.signal), next = check('echo 下一个')
    const other = await checks.check({ key: 'dir:/other', dir }, head(), 'echo 别的项目', never)
    controller.abort()
    expect(await stopped).toMatchObject({ state: 'stopped' })
    const first = await one
    expect(other.state === 'passed' && other.at).toBeLessThan(first.at + first.tookMs)
    // 排着的那次内容和命令都一样，轮到时已经有结果了。
    expect(await same).toEqual(first)
    expect((await next).at).toBeGreaterThanOrEqual(first.at + first.tookMs)
    expect(at).toBeLessThanOrEqual(first.at)
  })

  it('检查记录读坏了：不查，说清是哪一份，原文件不动', async () => {
    await check('echo 好')
    const [folder] = await readdir(join(data, 'projects')), file = join(data, 'projects', folder!, 'checks.json')
    await writeFile(file, '坏的')
    expect(await checks.check({ key, dir }, head(), 'echo 好', never)).toMatchObject({ state: 'broken', what: '检查记录' })
    expect(await readFile(file, 'utf8')).toBe('坏的')
    expect(await leftovers()).toEqual([])
  })

  it('临时的那一份认得出来，「看改动」里能排除', async () => {
    const running = check('touch 开始; sleep 1'), at = await began()
    const { all } = await trees(dir, home)
    expect(all.filter(tree => checks.owns(tree.id)).map(tree => tree.id)).toEqual([at])
    expect(checks.owns(dir)).toBe(false)
    expect(checks.owns(join(home, '.agent-monitor/checks2/12345678/网店'))).toBe(false)
    await running
  })

  describe('查到一半监控台没了', () => {
    /** 另起一个进程来查，好真的把它杀掉。 */
    async function killed(command: string, name?: string) {
      const file = join(root, '另一个.mjs')
      buildSync({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
        import { ProjectChecks } from './src/main/project-check.ts'
        import { ProjectStore } from './src/main/project-store.ts'
        const [root, home, dir, command] = process.argv.slice(2)
        const checks = new ProjectChecks({ root, home, store: new ProjectStore(root), environment: async () => ({ HOME: home, PATH: '/usr/bin:/bin' }) })
        await checks.check({ key: '${key}', dir }, 'HEAD', command, new AbortController().signal)` },
      bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
      const child = spawn(process.execPath, [file, data, home, dir, command], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, TMPDIR: root } })
      const closed = new Promise(resolve => child.once('exit', resolve)), at = await began(name)
      child.kill('SIGKILL')
      await closed
      return at
    }

    it('下次启动清干净，不碰项目、他自己另开的和别的事的副本，还能再查', async () => {
      git(dir, 'worktree', 'add', '-q', '-b', '他的', join(root, '他的'))
      const thing = join(home, '.agent-monitor/copies/12345678', basename(dir))
      await mkdir(join(home, '.agent-monitor/copies/12345678'), { recursive: true })
      git(dir, 'worktree', 'add', '-q', '-b', 'monitor/12345678', thing)
      await put('做到一半', '副本里的', thing)
      const before = await snapshot(), at = await killed('touch 开始; echo $$ > 编号; exec sleep 60')
      const pid = Number(await readFile(join(at, '编号'), 'utf8'))
      // 那条检查没人管了，还在跑。
      expect(() => process.kill(pid, 0)).not.toThrow()
      expect(git(dir, 'worktree', 'list', '--porcelain', '-z')).toContain('worktree ' + at + '\0')
      await checks.clean()
      await until(() => expect(() => process.kill(pid, 0)).toThrow())
      expect(await snapshot()).toEqual(before)
      expect(await leftovers()).toEqual([])
      expect(await readFile(join(thing, '做到一半'), 'utf8')).toBe('副本里的')
      expect(await check('echo 好')).toMatchObject({ state: 'passed' })
    })

    it.each([['取项目文件', '.git'], ['复制依赖', 'node_modules']])('临时那一份建到一半（%s）没了，马上重开也清干净', async (_, name) => {
      if (name === '.git') {
        // 取文件时停住，好正好停在这一步。
        await put('.gitattributes', '慢的 filter=slow\n'); await put('慢的', '一'); save('慢的')
        git(dir, 'config', 'filter.slow.smudge', 'sleep 5; cat')
      } else {
        const packages = join(dir, 'node_modules')
        for (let at = 0; at < 40; at++) {
          await mkdir(join(packages, String(at)), { recursive: true })
          await Promise.all(Array.from({ length: 100 }, (_, file) => writeFile(join(packages, String(at), String(file)), '依赖')))
        }
      }
      const before = await snapshot(), at = await killed('touch 查过了', name)
      expect(await leftovers()).toHaveLength(2)
      await checks.clean()
      expect(await leftovers()).toEqual([])
      // 没人管的那条命令也停了，不会过一会儿又写出来。
      await new Promise(resolve => setTimeout(resolve, 1000))
      await expect(stat(at)).rejects.toThrow('ENOENT')
      expect(await leftovers()).toEqual([])
      expect(await snapshot()).toEqual(before)
    })

    it('项目搬走了，也清得掉临时的那一份', async () => {
      await killed('touch 开始; exec sleep 60')
      await rename(dir, join(root, '搬走了'))
      await checks.clean()
      expect(await leftovers()).toEqual([])
    })

    it('上次没清完的接着清；认不出的不删，也不耽误别的', async () => {
      const at = await killed('touch 开始; exec sleep 60')
      const [note] = await readdir(join(data, 'checking'))
      // git 里没有登记、文件夹还在：建到一半，或上次删到一半断电的样子。
      const text = await readFile(join(data, 'checking', note!), 'utf8')
      git(dir, 'worktree', 'remove', '--force', at)
      await mkdir(at, { recursive: true }); await put('剩下的', '一', at)
      const mine = join(root, '我的文件夹')
      await mkdir(mine); await put('要紧的', '留着', mine)
      await writeFile(join(data, 'checking/00000000.json'), JSON.stringify({ ...JSON.parse(text), copy: mine, branch: 'monitor/00000000' }))
      await checks.clean()
      expect(await readFile(join(mine, '要紧的'), 'utf8')).toBe('留着')
      expect(await leftovers()).toEqual(['00000000.json'])
      expect(git(dir, 'branch', '--list', 'monitor/*')).toBe('')
    })

    it('正在查的不会被当成残留清掉', async () => {
      const running = check('touch 开始; sleep 2; [ -e 价格 ]')
      await began()
      await checks.clean()
      expect(await running).toMatchObject({ state: 'passed' })
    })
  })

  describe('先算合并结果，查那一份，再合入同一份', () => {
    const sum = '[ "$(($(cat 价格) + $(cat 运费)))" -le 20 ]'
    /** 和 things.ts 的 mergeCopy() 算法一样：以项目现在为父提交，只有合并后的内容。 */
    function prepare(branch: string) {
      const parent = head(), tree = git(dir, 'merge-tree', '--write-tree', parent, branch).split('\n')[0]!
      return { parent, sha: git(dir, 'commit-tree', tree, '-p', parent, '-m', '合回 ' + branch) }
    }
    /** 项目和准备时不一样就不合。 */
    function finish({ parent, sha }: ReturnType<typeof prepare>) {
      if (head() !== parent) return 'changed'
      git(dir, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha)
      return 'ok'
    }
    async function thing(name: string, file: string, text: string) {
      git(dir, 'worktree', 'add', '-q', '-b', name, join(root, name), 'main')
      await put(file, text, join(root, name))
      return save(name, join(root, name))
    }
    beforeEach(async () => { await put('运费', '5'); save('加上运费') })

    it('两件事各自都查得过、合到一起才坏：第二件进不去，项目一个字没变', async () => {
      const one = await thing('甲', '价格', '15'), two = await thing('乙', '运费', '10')
      expect([(await check(sum, one)).state, (await check(sum, two)).state]).toEqual(['passed', 'passed'])
      const first = prepare('甲')
      expect((await check(sum, first.sha)).state).toBe('passed')
      expect(finish(first)).toBe('ok')
      // 合进去的就是查过的那一次提交。
      expect(head()).toBe(first.sha)
      const before = await snapshot(), second = prepare('乙')
      expect((await check(sum, second.sha)).state).toBe('failed')
      expect(await snapshot()).toEqual(before)
    })

    it('检查期间项目又有新提交：不合，重新算、重新查，没查过的进不去', async () => {
      await thing('乙', '运费', '10')
      const first = prepare('乙'), running = check('touch 开始; sleep 1; ' + sum, first.sha)
      await began()
      await put('价格', '15'); const now = save('他自己改了价格')
      expect((await running).state).toBe('passed')
      expect(finish(first)).toBe('changed')
      expect(head()).toBe(now)
      const again = prepare('乙')
      expect(again.sha).not.toBe(first.sha)
      expect((await check('touch 开始; sleep 1; ' + sum, again.sha)).state).toBe('failed')
      expect(head()).toBe(now)
    })
  })
})
