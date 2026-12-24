import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { expect, vi } from 'vitest'
import { agreeSteps, commandKinds, parseCommands, type ProjectCommands } from '../../src/main/project-commands.ts'
import { ProjectStore, type CheckResult } from '../../src/main/project-store.ts'
import { Releases, type ReleaseHost } from '../../src/main/release.ts'
import { riskKinds, type CommandKind, type ReleaseView } from '../../src/shared/project.ts'
import { commandParts as split } from '../../src/main/observed-command.ts'

/** 「线上」是本机一个文件夹，上线步骤只往里写文件，不碰任何真的网站。 */
export const KEY = 'cg-1', SITE = 'https://example.com'
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
/** 只放成品的一笔，和项目没有共同来历，推到 gh-pages 这类分支上用。 */
export const artifact = (dir: string) => git(dir, 'commit-tree', '-m', '成品', execFileSync('git', ['mktree'], { cwd: dir, encoding: 'utf8', input: `100644 blob ${git(dir, 'rev-parse', 'HEAD:页面.txt')}\t页面.txt\n` }).trimEnd())

/** 次数里一行是真的跑了一次。核实那一步放了「慢」就先等着。放了「等」就停在半路，等「放行」；放了「坏」就半路失败，还把假密钥打在屏幕上。 */
const put = (word: string) => `echo ${word} >> "$ONLINE/次数"
[ -e "$ONLINE/等" ] && while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done
if [ -e "$ONLINE/坏" ]; then echo "连接断开 token=$(cat "$ONLINE/坏")" >&2; exit 3; fi
cp 页面.txt "$ONLINE/页面.txt"
[ -e 设置.env ] && cp 设置.env "$ONLINE/设置.env"
echo "$RELEASE_COMMIT" > "$ONLINE/版本"
echo 传好了
`
export const defaults: ProjectCommands = {
  version: 1, check: { run: 'sh 查.sh', say: '走一遍页面' }, release: { run: 'sh 上线.sh', say: '把页面传上去' }, verify: { run: 'sh 核实.sh', say: '看线上是不是这一版' },
  rollback: { run: 'sh 退回.sh', say: '换回上一版', cannot: ['已经挂出去的书'] },
  risks: { money: '不花钱', delete: '不删', downtime: '断开几秒', message: '不发', secret: '不动', permission: '不改' }, tell: '页脚写着新日期',
}

export async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), '上线-'))), dir = join(base, '项目'), online = join(base, '线上'), root = join(base, '数据'), home = join(base, '家')
  for (const path of [dir, online, root, home]) await mkdir(path)
  for (const [name, value] of Object.entries({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })) vi.stubEnv(name, value)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', '测试')
  git(dir, 'config', 'user.email', 'test@example.com')
  let tick = 1_790_000_000
  const file = (name: string, text: string) => writeFile(join(dir, name), text)
  /** 提交时间一次比一次晚一分钟：版本是按这个时间叫的。 */
  const commit = (title: string) => {
    const at = `@${tick += 60} +0800`
    git(dir, 'add', '-A')
    execFileSync('git', ['commit', '-qm', title], { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } })
    return git(dir, 'rev-parse', 'HEAD')
  }
  const write = (change: Partial<ProjectCommands> = {}) => file('项目命令.json', JSON.stringify({ ...defaults, ...change }))
  await file('.gitignore', '*.env\nnode_modules/\n')
  await file('页面.txt', '第一版')
  await file('上线.sh', put('上线'))
  await file('退回.sh', put('退回'))
  await file('核实.sh', 'while [ -e "$ONLINE/慢" ]; do sleep 0.05; done\necho 线上是 "$(cat "$ONLINE/版本")"\n[ "$(cat "$ONLINE/版本")" = "$RELEASE_COMMIT" ]\n')
  await write()
  const first = commit('第一版页面')

  const store = new ProjectStore(root)
  const project: NonNullable<Awaited<ReturnType<ReleaseHost['project']>>> = { dir, things: [] }
  const result = { state: 'passed' as CheckResult['state'], tail: '' }
  const check = vi.fn<ReleaseHost['check']>(async (_project, sha, run) => ({ id: 'c', tree: sha, commands: run, at: 5, tookMs: 1, ...result }))
  const reach = vi.fn<ReleaseHost['reach']>(async () => ({ state: 'ok' })), unmet = vi.fn<ReleaseHost['unmet']>(async () => undefined)
  const host: ReleaseHost = {
    root, home, store, split, now: () => Date.now(), check, reach, unmet, projects: async () => [KEY], project: async key => key === KEY ? project : null,
    environment: async () => ({ PATH: process.env.PATH, HOME: home, ONLINE: online }),
    dependencies: async (from, copy) => { if (existsSync(join(from, 'node_modules'))) await cp(join(from, 'node_modules'), join(copy, 'node_modules'), { recursive: true }) },
    changed: () => {},
  }
  const releases = new Releases(host)
  const current = () => { const read = parseCommands(git(dir, 'show', 'HEAD:项目命令.json')); if (read.state !== 'ok') throw new Error(read.state); return read.commands }
  const agree = (kinds: readonly CommandKind[] = commandKinds) => store.update(KEY, 'settings', value => { value.commands = { ...value.commands, ...agreeSteps(current(), kinds, 1) } })
  const site = (url: string | undefined) => store.update(KEY, 'settings', value => { if (url === undefined) delete value.site; else value.site = { url, on: false, at: 1 } })
  await agree()
  await site(SITE)

  const view = async (from = releases) => await from.read(KEY) as ReleaseView
  /** 取清单，等自动检查出结果。again 是他重新打开的，不写就是页面自己刷新。 */
  const plan = async (kind: 'release' | 'rollback' = 'release', from = releases, again = false) => {
    let found = await from.plan(KEY, kind, again)
    await vi.waitFor(async () => { found = await from.plan(KEY, kind); expect(found?.check?.state).not.toBe('running') }, { timeout: 20_000 })
    return found!
  }
  const start = async (kind: 'release' | 'rollback' = 'release', from = releases) => from.run(KEY, (await plan(kind, from)).digest, riskKinds)
  /** 等到不再占着，返回那时的样子。 */
  const settled = async (from = releases) => {
    await vi.waitFor(() => { expect(from.busy(KEY)).toBe(false) }, { timeout: 20_000, interval: 20 })
    return view(from)
  }
  const go = async (kind: 'release' | 'rollback' = 'release') => { expect(await start(kind)).toEqual({ state: 'ok' }); return settled() }
  const at = (name: string) => join(online, name)
  const live = (name = '页面.txt') => existsSync(at(name)) ? readFileSync(at(name), 'utf8').trimEnd() : undefined
  const times = () => (live('次数') ?? '').split('\n').filter(Boolean)
  const records = async () => { const read = await store.read(KEY, 'releases'); return read.state === 'ok' ? read.value.releases : [] }
  return { base, dir, online, root, home, store, project, result, check, reach, unmet, host, releases, first, file, commit, write, agree, site, view, plan, start, settled, go, live, times, records,
    mark: (name: string, text = '') => writeFile(at(name), text), unmark: (name: string) => rm(at(name), { force: true }),
    /** 步骤已经真的跑起来了。 */
    running: (n = 1) => vi.waitFor(() => { expect(times()).toHaveLength(n) }, { timeout: 20_000, interval: 20 }),
    text: (name: string) => readFile(join(dir, name), 'utf8'), name: basename(dir) }
}
export type Site = Awaited<ReturnType<typeof setup>>
