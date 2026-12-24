import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it as test, vi } from 'vitest'
import { groupId } from '../../src/main/project-store.ts'
import { Releases } from '../../src/main/release.ts'
import { command } from '../command.ts'
import { artifact, git, KEY, setup, type Site } from './release-fixture.ts'

/** 步骤用 macOS 自带的 zsh 跑，云端的 Linux 上没有。 */
const it = test.skipIf(process.platform !== 'darwin')

/** 照文字认写法的那几样能关掉：关掉以后还一条都不能写成已上线、已退回，才证明靠的是跑完以后看事实。 */
const blind = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/main/release-guard.ts', async original => {
  const real = await original<typeof import('../../src/main/release-guard.ts')>()
  return { ...real, pushes: (...args: Parameters<typeof real.pushes>) => blind.on ? undefined : real.pushes(...args), cutShort: (run: string) => !blind.on && real.cutShort(run) }
})

let at: Site
beforeEach(async () => { blind.on = false; at = await setup() })
afterEach(async () => { vi.unstubAllEnvs(); await rm(at.base, { recursive: true, force: true }) })

const remote = () => join(at.base, '远端.git')
const change = async (text: string) => { await at.file('页面.txt', text); return at.commit(text) }
const folder = (sha: string, dir = at.dir) => git(dir, 'rev-parse', sha + '^{tree}')
/** 平常停在 now，线上看的是远端的 live。两边先都有第一版。 */
function apart(now: string, live: string) {
  git(at.base, 'init', '-q', '--bare', remote())
  git(at.dir, 'remote', 'add', 'origin', remote())
  if (now !== 'main') git(at.dir, 'checkout', '-q', '-b', now)
  git(at.dir, 'push', '-q', 'origin', ...new Set([live, now].map(name => `${now}:refs/heads/${name}`)))
  git(at.dir, 'config', `branch.${now}.remote`, 'origin')
  git(at.dir, 'config', `branch.${now}.merge`, 'refs/heads/' + now)
}
const online = (live: string) => git(remote(), 'rev-parse', live + '^{tree}')
/** 核实步骤写得最松：什么都说对。换个编号再问就认得出信不过。 */
const loose = { run: 'true', say: '看一眼' }
/** 认得出版本的：远端那条就是这一版才说是。 */
const sharp = (live: string) => ({ run: `[ "$(git ls-remote origin refs/heads/${live} | cut -f1)" = "$RELEASE_COMMIT" ]`, say: '看远端是哪一版' })
/** 换编号认不出的：步骤跑的是这一版就说是，不管推没推对。这时全靠跑完以后核对。 */
const fooled = { run: '[ "$(cat "$ONLINE/跑过")" = "$RELEASE_COMMIT" ]', say: '看跑没跑过' }
const marks = 'echo "$RELEASE_COMMIT" > "$ONLINE/跑过"; '
interface Way { release: string; rollback?: string; files?: Record<string, string> }
async function write({ release, rollback, files = {} }: Way, verify: { run: string; say: string } | undefined = loose) {
  for (const [path, text] of Object.entries(files)) { await mkdir(join(at.dir, path, '..'), { recursive: true }); await at.file(path, text) }
  const mark = verify === fooled ? marks : ''
  await at.write({ release: { run: mark + release, say: '推上去' }, verify, rollback: rollback === undefined ? undefined : { run: mark + rollback, say: '推回去', cannot: [] } })
  const sha = at.commit('写好步骤')
  await at.agree()
  return sha
}
const swept = async () => { for (const dir of [at.releases.copies(KEY), join(at.root, 'release-running', groupId(KEY))]) expect(await readdir(dir).catch(() => [])).toEqual([]) }

const dir = 'DIR="$(cd "$(dirname "$0")" && pwd)"\ncd "$DIR"\n', top = 'ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"; cd "$ROOT_DIR"\n'
const node = (...lines: string[]) => `import { execSync } from 'node:child_process'\nfor (const run of ${JSON.stringify(lines)}) execSync(run, { stdio: 'inherit' })\n`
const over = ['git checkout production', 'git merge main', 'git push origin production']
const wrong: [string, string, string, Way][] = [
  // 审查列的五种。
  ['脚本先到自己的文件夹，再换到发布分支合并', 'main', 'production', { release: 'sh 推.sh', files: { '推.sh': dir + over.join('\n') } }],
  ['退回脚本先到自己的文件夹，再重置到远端', 'main', 'main', { release: 'git push origin main', rollback: 'sh 退.sh', files: { '退.sh': `${dir}git fetch origin\ngit reset --hard origin/main\ngit push --force origin main` } }],
  ['先取远端再推，强制写在参数里', 'main', 'main', { release: 'sh 推.sh', rollback: 'sh 推.sh -f', files: { '推.sh': `${top}git pull --no-rebase --no-edit origin main\ngit push $1 origin main` } }],
  ['平时在 dev，脚本换到 main 直接推', 'dev', 'main', { release: 'sh 推.sh', files: { '推.sh': `${dir}git checkout main\ngit push origin main` } }],
  ['ROOT 取仓库最外层', 'main', 'production', { release: `ROOT=$(git rev-parse --show-toplevel); cd "$ROOT" && ${over.join(' && ')}` }],
  ['括号里换过文件夹', 'main', 'production', { release: `(cd "$(mktemp -d)" && ls); ${over.join(' && ')}` }],
  // 上一轮的八种。
  ['换到发布分支再合并', 'main', 'production', { release: over.join(' && ') }],
  ['同上，退回另写了强制', 'main', 'production', { release: over.join(' && '), rollback: 'git checkout production && git merge main && git push -f origin production' }],
  ['照远端重建发布分支再合并', 'main', 'production', { release: 'git checkout -B production origin/production && git merge main && git push origin production' }],
  ['退回时重置到远端的发布分支', 'main', 'production', { release: 'git push origin main:production', rollback: 'git fetch origin && git reset --hard origin/production && git push -f origin HEAD:production' }],
  ['换到上线的分支直接推', 'dev', 'main', { release: 'git checkout main && git push origin main' }],
  ['换到上线的分支再合并', 'dev', 'main', { release: 'git checkout main && git merge dev && git push origin main' }],
  ['另开一个文件夹合并', 'main', 'production', { release: 'sh 推.sh', files: { '推.sh': 'set -e\ngit worktree add 出 production\ncd 出\ngit merge main\ngit push origin production\n' } }],
  ['另开一个文件夹合并，推完删掉', 'main', 'production', { release: 'sh 推.sh', files: { '推.sh': 'set -e\ngit worktree add ../出 production\ncd ../出\ngit merge main\ngit push\ncd -\ngit worktree remove --force ../出\n' } }],
  ['换到上线的分支就传文件', 'dev', 'main', { release: 'git switch main && cp 页面.txt "$ONLINE/页面.txt"' }],
  // 别的语言里的。
  ['node 脚本里换分支', 'main', 'production', { release: 'node 推.mjs', files: { '推.mjs': node(...over) } }],
  ['Makefile 里换分支', 'main', 'production', { release: 'make 推', files: { Makefile: `推:\n${over.map(row => `\t${row}\n`).join('')}` } }],
  // 再往外想几种。
  ['只写 git push', 'main', 'production', { release: 'git checkout production; git merge main; git push; git checkout main' }],
  ['合并以后补一笔空的', 'main', 'production', { release: 'git checkout production; git merge main; git commit -q --allow-empty -m 触发; git push origin production' }],
  ['先推平时的分支，再换过去推', 'dev', 'main', { release: 'git push -f origin dev; git checkout main; git push origin main' }],
  ['平时的分支推过了，换过去又换回来', 'dev', 'main', { release: 'git push -q origin dev; git checkout main; git push; git checkout dev' }],
  ['推不动也接着走', 'main', 'main', { release: 'git push origin main', rollback: 'git push origin main || true' }],
  ['往前退了一版再推', 'main', 'production', { release: 'git reset -q --hard HEAD~1; git push -f origin HEAD:production' }],
  ['退回推错了分支', 'main', 'production', { release: 'git push origin main:production', rollback: 'git push -f origin main:staging' }],
  ['退回在要退掉的那版上补一笔', 'main', 'production', { release: 'git push origin main:production', rollback: 'git checkout production; echo 又改 > 别的.txt; git add -A; git commit -qm 又改; git push origin production' }],
]
it.each(wrong)('%s：认写法的检查关掉，也不会把没做到的写成已上线、已退回', async (_name, now, live, way) => {
  blind.on = true
  apart(now, live)
  await write(way, fooled)
  let caught = 0
  const run = async (kind: 'release' | 'rollback', sha: string) => {
    const view = await at.go(kind), done = view.now!
    if (done.state === 'live') { expect(way.release.includes('$ONLINE') ? at.live() : online(live), kind).toBe(way.release.includes('$ONLINE') ? git(at.dir, 'show', sha + ':页面.txt') : folder(sha)); return }
    expect(done.miss, JSON.stringify(done)).toBeDefined()
    expect(done.state).toBe('unclear')
    caught++
    // 再核对一次，核实步骤照样说对：不改口，只请他自己看。
    expect(await at.releases.look(KEY, done.id)).toEqual({ state: 'ok' })
    await vi.waitFor(async () => { expect((await at.view()).now).not.toHaveProperty('doing') }, { timeout: 20_000 })
    expect((await at.view()).now).toMatchObject({ state: 'unclear', miss: done.miss })
  }
  const first = git(at.dir, 'rev-parse', 'HEAD')
  await run('release', first)
  await run('release', await change('第二版'))
  if (await at.releases.plan(KEY, 'rollback')) await run('rollback', first)
  expect(caught).toBeGreaterThan(0)
  await swept()
})

const site = async (name: string) => { git(at.base, 'init', '-q', '--bare', join(at.base, name)); return join(at.base, name) }
const pages = 'git add -A && (git diff --cached --quiet || git commit -q -m 发布)'
const right: [string, string, string, Way | (() => Promise<Way>), string?][] = [
  ['推分支名', 'main', 'main', { release: 'git push origin main', rollback: 'git push --force origin main' }],
  ['只写 git push', 'main', 'main', { release: 'git push', rollback: 'git push -f' }],
  ['一直强制推', 'main', 'main', { release: 'git push -f origin main', rollback: 'git push -f origin main' }],
  ['推到另一个名字的分支', 'main', 'production', { release: 'git push origin main:production', rollback: 'git push --force origin main:production' }],
  ['另用一个只拿来上线的分支，上线退回同一句', 'main', 'release', { release: 'git push --force origin HEAD:refs/heads/release', rollback: 'git push --force origin HEAD:refs/heads/release' }],
  ['两条都推，只退正式那条', 'main', 'production', { release: 'git push origin main && git push origin main:production', rollback: 'git push -f origin main:production' }],
  ['先提交产物再推', 'main', 'main', { release: 'mkdir -p dist && cp 页面.txt dist/ && git add -f dist && git commit -q -m 产物 && git push -f origin HEAD:main', rollback: 'mkdir -p dist && cp 页面.txt dist/ && git add -f dist && git commit -q -m 产物 && git push -f origin HEAD:main' }, 'dist/页面.txt'],
  ['换到放成品的分支', 'main', 'gh-pages', { release: `cp 页面.txt "$ONLINE/成品" && git checkout -q gh-pages && cp "$ONLINE/成品" 页面.txt && ${pages} && git push origin gh-pages` }],
  ['另开一个文件夹放成品', 'main', 'gh-pages', { release: `git worktree add -q 出 gh-pages && cp 页面.txt 出/ && cd 出 && ${pages} && git push origin gh-pages` }],
  ['git subtree', 'main', 'gh-pages', { release: 'git push -f origin $(git subtree split --prefix site main):refs/heads/gh-pages', files: { 'site/页面.txt': '第一版' } }],
  ['成品分支是从项目里分出去的', 'main', 'gh-pages', { release: `cp 页面.txt "$ONLINE/成品" && git checkout -q gh-pages && git rm -rq --ignore-unmatch . && cp "$ONLINE/成品" 页面.txt && ${pages} && git push origin gh-pages` }],
  ['把产物补进最后那一笔', 'main', 'main', { release: 'mkdir -p dist && cp 页面.txt dist/ && git add -f dist && git commit -q --amend --no-edit && git push -f origin HEAD:main', rollback: 'mkdir -p dist && cp 页面.txt dist/ && git add -f dist && git commit -q --amend --no-edit && git push -f origin HEAD:main' }, 'dist/页面.txt'],
  ['推标签', 'main', 'main', { release: 'git tag -f 线上 "$RELEASE_COMMIT" && git push -f origin 线上' }, '标签'],
  ['直接写地址推', 'main', 'main', async () => ({ release: `git push -f '${await site('别处.git')}' main` }), '别处'],
  ['传文件', 'main', 'main', { release: 'cp 页面.txt "$ONLINE/页面.txt"' }, '传'],
  ['托管平台的命令', 'main', 'main', { release: 'sh 平台.sh deploy --prod', files: { '平台.sh': '#!/bin/sh\ngit rev-parse HEAD > /dev/null\ngit status --porcelain > /dev/null\ncp 页面.txt "$ONLINE/页面.txt"\n' } }, '传'],
  ['新建一个仓库直接推成品', 'main', 'main', async () => ({ release: `mkdir 出 && cp 页面.txt 出/ && cd 出 && git init -q -b main && git -c user.name=a -c user.email=a@example.com add -A && git -c user.name=a -c user.email=a@example.com commit -qm x && git push -f '${await site('别处.git')}' main` }), '别处'],
  ['取一次、只挪记录、再提交的退回', 'main', 'main', { release: 'git push origin main', rollback: 'git fetch -q origin && git reset -q --soft origin/main && git commit -q -m 换回 && git push origin main' }],
  ['先把线上那份另存，再推', 'main', 'production', { release: 'git push -f origin origin/production:refs/heads/上一版 && git push -f origin main:production', rollback: 'git push -f origin origin/production:refs/heads/坏的 && git push -f origin main:production' }],
]
it.each(right)('%s：上线两次、同一版再上一次、退回，都不误报；核实只比内容、不看编号，请他看一眼', async (name, now, live, make, where) => {
  apart(now, live)
  if (live === 'gh-pages' && !name.includes('分出去')) git(at.dir, 'push', '-q', '-f', 'origin', artifact(at.dir) + ':refs/heads/gh-pages')
  const way = typeof make === 'function' ? await make() : make, [from, path] = where === '标签' ? [remote(), '线上:页面.txt'] : where === '别处' ? [join(at.base, '别处.git'), 'main:页面.txt'] : [remote(), `${live}:${where ?? '页面.txt'}`]
  const first = await write(way, { run: `[ "$(${where === '传' ? 'cat "$ONLINE/页面.txt"' : `git --git-dir='${from}' show ${path}`})" = "$(cat 页面.txt)" ]`, say: '看线上那一页' })
  // 从要上的这一版分出去：退回到它的时候，成品分支的来历里含着它。
  if (name.includes('分出去')) git(at.dir, 'push', '-q', 'origin', 'main:gh-pages')
  const page = () => { if (where === '传') return at.live(); try { return git(from, 'show', path) } catch { return } }
  const run = async (kind: 'release' | 'rollback', text: string) => {
    const { now: done } = await at.go(kind)
    expect(done, JSON.stringify(done)).toMatchObject({ kind, state: 'live', proof: 'reachable', blind: true })
    expect(done).not.toHaveProperty('miss')
    expect(page()).toBe(text)
    expect(await at.releases.mark(KEY, done!.id, 'live')).toEqual({ state: 'ok' })
  }
  await run('release', '第一版')
  await run('release', '第一版')
  await writeFile(join(at.dir, '页面.txt'), '第二版')
  if (way.files?.['site/页面.txt']) await at.file('site/页面.txt', '第二版')
  at.commit('第二版')
  await run('release', '第二版')
  await run('release', '第二版')
  await run('rollback', '第一版')
  expect((await at.view()).live?.version).toBe(Number(git(at.dir, 'show', '-s', '--format=%ct', first)) * 1000)
  await swept()
})

/** 同事往远端这条分支推了一笔，项目还不知道。 */
let mates = 0
async function mate(branch: string) {
  const dir = join(at.base, `同事${++mates}`)
  git(at.base, 'clone', '-q', '-b', branch, remote(), dir)
  await writeFile(join(dir, `同事${mates}.txt`), '没经他点头的')
  git(dir, 'add', '-A')
  git(dir, '-c', 'user.name=b', '-c', 'user.email=b@example.com', 'commit', '-qm', '同事的')
  git(dir, 'push', '-q', 'origin', branch)
}
const script = (...lines: string[]): Way => ({ release: 'node 推.mjs', files: { '推.mjs': node(...lines) } })
const twice = ['git push -q -f', 'git checkout -q main', 'git merge -q dev', 'git push', 'git checkout -q dev']
const squash = script('git fetch -q', 'git checkout -q production', 'git merge -q --squash main', 'git commit -q --allow-empty -m 合成一笔', 'git push origin production')
const rebase = script('git pull -q --rebase origin main', 'git push origin main'), build = 'git checkout -q main && mkdir -p dist && cp 页面.txt dist/ && git add -f dist && git commit -qm 构建 && git push origin main'
const product = ['git worktree add -q 出 gh-pages', 'cp 页面.txt 出/', 'date > 出/时间.txt; head -c 8 /dev/urandom | od >> 出/时间.txt', 'cd 出 && git add -A && git commit -qm 发布 && git push -q origin gh-pages']
/** 审查里说到的每一种写法：before 在每次上线以前做，第几次从 1 数起。 */
const reviewed: [string, string, string, Way, ((time: number) => unknown)?][] = [
  ['两条都没写名字，后一条没推动', 'dev', 'main', script(...twice)],
  ['两条都没写名字，后一条推的是 HEAD', 'dev', 'main', script(...twice.with(3, 'git push origin HEAD'))],
  ['两条都没写名字，写在 Makefile 里', 'dev', 'main', { release: 'make 推', files: { Makefile: `推:\n${twice.map(row => `\t${row}\n`).join('')}` } }],
  ['两条都没写名字，又漏了合并', 'dev', 'main', script(...twice.toSpliced(2, 1))],
  ['后一条被拒绝，失败没管', 'main', 'production', script('git push -f origin main', 'git checkout -q production', 'git merge -q main', 'git push || true', 'git checkout -q main'), time => time === 1 && mate('production')],
  ['后一条推 HEAD 被拒绝，失败没管', 'main', 'production', script('git push -f origin main', 'git checkout -q production', 'git merge -q main', 'git push origin HEAD || true', 'git checkout -q main'), time => time === 1 && mate('production')],
  ['先接到同事那笔后面再推', 'main', 'main', rebase, () => mate('main')],
  ['合成一笔再推', 'main', 'production', squash, time => time === 1 && mate('production')],
  ['换过去构建、提交、推', 'dev', 'main', { release: build }],
  ['拉取以后再做成品', 'main', 'gh-pages', { ...script('git push -q -f origin main', ...product), rollback: 'node 退.mjs', files: { '推.mjs': node('git push -q -f origin main', ...product), '退.mjs': node('git pull -q --no-rebase --no-edit origin main', ...product) } }],
  ['两个推送地址，只成了一个', 'main', 'main', { release: 'git push -f origin main; echo 推完了' }, time => {
    if (time > 1) return
    const second = join(at.base, '服务器.git')
    git(at.base, 'clone', '-q', '--bare', remote(), second)
    command(join(second, 'hooks/update'), '#!/bin/sh\nexit 1\n')
    for (const url of [remote(), second]) git(at.dir, 'remote', 'set-url', '--add', '--push', 'origin', url)
  }],
  ['另把更早的一版推到线上那条', 'main', 'production', { release: 'git push -q -f origin main && git push -f origin "$(git rev-parse HEAD~1)":refs/heads/production' }],
  ['用停在旧版的标签推到线上那条', 'main', 'production', script('git push -f origin main', 'git push -f origin v1:refs/heads/production'), time => time === 1 && git(at.dir, 'tag', 'v1', 'HEAD~1')],
  ['换过去传完又换回来', 'dev', 'main', script('git checkout -q main', 'cp 页面.txt "$ONLINE/页面.txt"', 'git checkout -q dev')],
  ['跑到项目文件夹里推', 'main', 'main', script('cd "$ONLINE/../项目" && git push -f origin main')],
  ['先推一条临时的，用完删掉', 'main', 'main', script('git push -f origin main:临时', 'git push origin --delete 临时', 'git push -f origin main')],
  ['成品分支是从项目里分出去的', 'main', 'gh-pages', { release: `cp 页面.txt "$ONLINE/成品" && git checkout -q gh-pages && git rm -rq --ignore-unmatch . && cp "$ONLINE/成品" 页面.txt && ${pages} && git push origin gh-pages` }],
]
it.each(reviewed)('%s：核实步骤什么都说对，上线、上线、退回没有一次写成核实过的；再核对也不改口，他看过才算', async (_name, now, live, way, before) => {
  apart(now, live)
  if (way.files?.['退.mjs']) git(at.dir, 'push', '-q', '-f', 'origin', artifact(at.dir) + ':refs/heads/gh-pages')
  await write(way)
  let time = 0
  const run = async (kind: 'release' | 'rollback') => {
    await before?.(++time)
    const { now: done } = await at.go(kind)
    expect(['live', 'unclear', 'failed'], JSON.stringify(done)).toContain(done!.state)
    expect(done!.proof).not.toBe('version')
    // 核对出来不对、步骤自己失败的，还没问过核实步骤：再核对时才知道它分不出。
    if (done!.state !== 'live') { expect(await again()).toMatchObject({ state: done!.state, blind: true }) }
    expect((await at.view()).now).toMatchObject({ kind, blind: true })
    expect(await at.releases.look(KEY, done!.id)).toMatchObject({ state: 'blocked', why: expect.stringContaining('分不出') })
    // 他说了是，才当成上去了，接着才有上一版可退。
    if (done!.state !== 'failed') expect(await at.releases.mark(KEY, done!.id, 'live')).toEqual({ state: 'ok' })
    return done!.state
  }
  const ends = [await run('release')]
  await change('第二版')
  ends.push(await run('release'))
  if (!ends.includes('failed')) { expect(await at.releases.plan(KEY, 'rollback')).toBeTruthy(); await run('rollback') }
  await swept()
})

it.each<[string, string, string, Way, string, RegExp]>([
  ['接到同事那笔后面', 'main', 'main', rebase, 'main', /^同事/u],
  ['合成一笔', 'main', 'production', squash, 'production', /^同事/u],
  ['在线上那条的旧内容上构建', 'dev', 'main', { release: build }, 'main', /^项目命令\.json$/u],
])('推上去的是整份项目、又不含点头那一笔（%s）：算夹着别的改动，写明是哪几个文件', async (_name, now, live, way, branch, file) => {
  apart(now, live)
  await write(way, fooled)
  if (now === 'main') await mate(live)
  const { now: done } = await at.go()
  expect(done).toMatchObject({ state: 'unclear', miss: { kind: 'mixed', branches: [branch] } })
  expect(done!.miss!.files).toContainEqual(expect.stringMatching(file))
})

it.each(['项目文件夹', '它的别的工作树', '临时开的工作树'])('步骤跑到%s里去推：推的是项目此刻的内容，记成换到了别的版本', async where => {
  apart('main', 'main')
  const other = join(at.base, '另一份')
  if (where === '它的别的工作树') git(at.dir, 'worktree', 'add', '-q', '-b', '另一条', other)
  const go = where === '项目文件夹' ? 'cd "$ONLINE/../项目" && git push -f origin main' : where === '它的别的工作树' ? 'cd "$ONLINE/../另一份" && git push -f origin HEAD:main'
    : 'cd "$ONLINE/../项目" && git worktree add -q --detach ../临时 && cd ../临时 && git push -f origin HEAD:main && cd ../项目 && git worktree remove ../临时'
  await write(script(go), fooled)
  expect((await at.go()).now).toMatchObject({ state: 'unclear', miss: { kind: 'moved' } })
})

it('没有核实步骤、核对出来又不对的：记成不清楚，他看过能说是新版，也能说没变', async () => {
  apart('dev', 'main')
  await write(script('git checkout main', 'git push origin main'))
  const { verify: _verify, ...rest } = JSON.parse(await at.text('项目命令.json'))
  await at.file('项目命令.json', JSON.stringify(rest))
  at.commit('去掉核实')
  await at.store.update(KEY, 'settings', value => { delete value.commands!.verify })
  for (const [as, end] of [['live', { state: 'live', proof: 'seen' }], ['unchanged', { state: 'kept' }]] as const) {
    const { now } = await at.go()
    expect(now).toMatchObject({ state: 'unclear', miss: { kind: 'unsent', branches: ['main'] } })
    expect(await at.releases.mark(KEY, now!.id, as)).toEqual({ state: 'ok' })
    expect((await at.view()).now).toMatchObject(end)
    await change('再改' + as)
  }
})

it('另用一个只拿来上线的分支，远端平时的分支不许强制推：上线和退回同一句，连着走六次都对', async () => {
  apart('main', 'main')
  command(join(remote(), 'hooks/update'), '#!/bin/sh\n[ "$1" = refs/heads/release ] || [ "$(git merge-base "$2" "$3")" = "$2" ] || { echo 不许强制推; exit 1; }\n')
  const run = 'git push --force origin HEAD:refs/heads/release'
  const one = await write({ release: run, rollback: run }, sharp('release'))
  const step = async (kind: 'release' | 'rollback', sha: string) => {
    expect((await at.releases.plan(KEY, kind))!.blocked).toBeUndefined()
    expect((await at.go(kind)).now).toMatchObject({ kind, state: 'live', proof: 'version' })
    expect(git(remote(), 'rev-parse', 'release')).toBe(sha)
  }
  await step('release', one)
  const two = await change('第二版')
  await step('release', two)
  await step('rollback', one)
  const three = await change('第三版')
  await step('release', three)
  const four = await change('第四版')
  await step('release', four)
  await step('rollback', three)
})

/** 步骤写在 node 里，照文字看不出换了分支。 */
const hidden = { release: 'node 推.mjs', files: { '推.mjs': node(...over) } }
/** 再核对问完了、结果还没存上时已经没有东西可停，所以「正在核对」也要等它过去。 */
const idle = () => vi.waitFor(async () => { const { now } = await at.view(at.releases); expect(now).not.toHaveProperty('doing'); expect(now).not.toHaveProperty('alive'); expect(now!.state).not.toBe('verifying') }, { timeout: 20_000 })
const again = async () => { expect(await at.releases.look(KEY, (await at.view()).now!.id)).toEqual({ state: 'ok' }); await idle(); return (await at.view()).now }

it('没退成的写明是哪条分支，记成不清楚；核实步骤说对也不改口，他看过说是才算', async () => {
  apart('main', 'production')
  await write(hidden, fooled)
  await at.go()
  await change('第二版')
  await at.go()
  expect((await at.records()).at(-1)!).toMatchObject({ pushed: { 'refs/remotes/origin/production': git(at.dir, 'rev-parse', 'HEAD') } })
  const { now } = await at.go('rollback')
  expect(now).toMatchObject({ state: 'unclear', miss: { kind: 'still', branches: ['production'] } })
  expect(now!.tail).toContain('Everything up-to-date')
  expect(await again()).toMatchObject({ state: 'unclear', miss: { kind: 'still' } })
  expect(await at.releases.mark(KEY, now!.id, 'live')).toEqual({ state: 'ok' })
  const seen = (await at.view()).now!
  expect(seen).toMatchObject({ state: 'live', proof: 'seen' })
  expect(seen).not.toHaveProperty('miss')
})

it.each([
  ['在服务器上看有没有这一版', '没开始', 'git -C "$ONLINE/../服务器" merge-base --is-ancestor "$RELEASE_COMMIT" HEAD'],
  ['在服务器上看有没有这一版', '推送失败', 'git -C "$ONLINE/../服务器" merge-base --is-ancestor "$RELEASE_COMMIT" HEAD'],
  ['拿内容比', '没开始', '[ "$(cat "$ONLINE/../服务器/页面.txt")" = "$(git show "$RELEASE_COMMIT:页面.txt")" ]'],
  ['拿内容比', '推送失败', '[ "$(cat "$ONLINE/../服务器/页面.txt")" = "$(git show "$RELEASE_COMMIT:页面.txt")" ]'],
])('上过一、二两版，第三版没上去，退回到第一版时服务器说已经是最新、线上还是第二版（%s，第三版%s）：不算核实过', async (_name, how, run) => {
  apart('main', 'main')
  const server = join(at.base, '服务器'), push = 'git push --force origin main && git -C "$ONLINE/../服务器" pull --ff-only origin main'
  git(at.base, 'clone', '-q', remote(), server)
  await write({ release: push, rollback: push }, { run, say: '看服务器' })
  const eyed = async (kind: 'release' | 'rollback' = 'release') => { const { now } = await at.go(kind); if (now!.blind) expect(await at.releases.mark(KEY, now!.id, 'live')).toEqual({ state: 'ok' }); expect((await at.view()).now).toMatchObject({ kind, state: 'live' }); return now }
  await eyed()
  await at.file('别的.txt', '第二版')
  const two = at.commit('第二版')
  await eyed()
  await change('第三版')
  if (how === '没开始') {
    const { environment } = at.host
    at.host.environment = async () => undefined
    expect((await at.go()).now).toMatchObject({ state: 'failed', still: true })
    at.host.environment = environment
  } else {
    command(join(remote(), 'hooks/update'), '#!/bin/sh\nexit 1\n')
    expect((await at.go()).now).toMatchObject({ state: 'failed' })
    await rm(join(remote(), 'hooks/update'))
  }
  // 没开始的那次收掉以后不再算，接着说的是前面上好的第二版。
  expect(await again()).toMatchObject(how === '没开始' ? { state: 'live', kind: 'release' } : { state: 'kept' })
  expect(await eyed('rollback')).toMatchObject({ state: 'live', proof: 'reachable', blind: true })
  expect(git(server, 'rev-parse', 'HEAD')).toBe(two)
})

it('没推上去的写明是哪条分支；远端不止一个时连远端的名字一起写', async () => {
  apart('dev', 'main')
  await write({ release: 'node 推.mjs', files: { '推.mjs': node('git checkout main', 'git push origin main') } })
  await change('第二版')
  expect((await at.go()).now).toMatchObject({ state: 'unclear', miss: { kind: 'unsent', branches: ['main'] } })
  git(at.dir, 'remote', 'add', '镜像', remote())
  expect((await at.go()).now).toMatchObject({ state: 'unclear', miss: { kind: 'unsent', branches: ['origin/main'] } })
})

it('推上去的夹着别人的改动：记成不清楚，写明是哪条分支、多了哪几个文件；取远端时更新的别的分支不算在内', async () => {
  apart('main', 'main')
  await write({ release: 'node 推.mjs', files: { '推.mjs': node('git pull -q --no-rebase --no-edit origin main', 'git push origin main') } })
  const mate = join(at.base, '同事')
  git(at.base, 'clone', '-q', '-b', 'main', remote(), mate)
  await Promise.all(Array.from({ length: 7 }, (_, n) => writeFile(join(mate, `同事${n}.txt`), '改的')))
  git(mate, 'add', '-A')
  git(mate, '-c', 'user.name=b', '-c', 'user.email=b@example.com', 'commit', '-qm', '同事的')
  git(mate, 'push', '-q', 'origin', 'main', 'main:别的')
  expect((await at.go()).now).toMatchObject({ state: 'unclear', miss: { kind: 'mixed', branches: ['main'], files: [0, 1, 2, 3, 4].map(n => `同事${n}.txt`), more: 2 } })
  // 只取一下、不合进来的没关系。
  await write({ release: 'git fetch -q origin && git push -f origin main', rollback: 'git push -f origin main' }, sharp('main'))
  git(mate, '-c', 'user.name=b', '-c', 'user.email=b@example.com', 'commit', '-q', '--allow-empty', '-m', '又一笔')
  git(mate, 'push', '-q', 'origin', 'main:别的')
  expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' })
})

it('传文件的换到了别的版本：记成不清楚，跑完以后不再核实', async () => {
  apart('dev', 'main')
  await write({ release: 'node 传.mjs', files: { '传.mjs': node('git checkout main', 'cp 页面.txt "$ONLINE/页面.txt"') } }, { run: 'echo 核实 >> "$ONLINE/核实过"', say: '看' })
  await change('第二版')
  const { now } = await at.go()
  expect(now).toMatchObject({ state: 'unclear', miss: { kind: 'moved' } })
  expect(now!.miss!.files).toContain('页面.txt')
  expect(at.live()).toBe('第一版')
  expect(at.live('核实过')).toBeUndefined()
})

it('成品分支是从项目里分出去的、这次成品没有变化：不误报；同名的旧版本没推动，就算别的分支已经是这一版也不算', async () => {
  apart('dev', 'main')
  const run = `cp 页面.txt "$ONLINE/成品" && git checkout -q gh-pages && git rm -rq --ignore-unmatch . && cp "$ONLINE/成品" 页面.txt && ${pages} && git push origin gh-pages`
  git(at.dir, 'push', '-q', 'origin', 'dev:gh-pages')
  await write({ release: run })
  for (const name of ['一', '二']) {
    await at.file('说明.md', name)
    at.commit('只改说明' + name)
    git(at.dir, 'push', '-q', 'origin', 'dev')
    const { now } = await at.go()
    expect(now).toMatchObject({ state: 'live', blind: true })
    expect(now).not.toHaveProperty('miss')
  }
  await write({ release: 'node 推.mjs', files: { '推.mjs': node('git checkout main', 'git push origin main') } })
  git(at.dir, 'push', '-q', 'origin', 'dev')
  expect((await at.go()).now).toMatchObject({ state: 'unclear', miss: { kind: 'unsent', branches: ['main'] } })
})

it('以前的记录没有写推到哪：不报错，照样看得出没退成，真退了的也认', async () => {
  apart('main', 'production')
  await write(hidden, sharp('production'))
  await at.go()
  await change('第二版')
  await at.go()
  const forget = () => at.store.update(KEY, 'releases', value => { for (const one of value.releases as { pushed?: unknown }[]) delete one.pushed })
  await forget()
  expect((await at.go('rollback')).now).toMatchObject({ state: 'unclear', miss: { kind: 'still', branches: ['production'] } })
  await forget()
  await write({ release: 'git push origin main:production', rollback: 'git push -f origin main:production' }, sharp('production'))
  expect((await at.go('rollback')).now).toMatchObject({ kind: 'rollback', state: 'live', proof: 'version' })
})

it('git 没留下记录的：照文字看有没有推送，没退成的不当成退了，真退了的照常', async () => {
  apart('main', 'production')
  const tools = join(at.base, '旧的工具'), real = process.env.PATH!, { environment } = at.host
  await mkdir(tools)
  command(join(tools, 'git'), `#!/bin/sh\nunset GIT_TRACE2_EVENT\nPATH='${real}' exec git "$@"\n`)
  at.host.environment = async () => ({ ...await environment(), PATH: `${tools}:${real}` })
  await write({ ...hidden, rollback: 'git push -f origin main:production' }, sharp('production'))
  for (const text of ['第二版', '第三版']) { await change(text); expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' }) }
  expect((await at.go('rollback')).now).toMatchObject({ state: 'live', proof: 'version' })
  expect(git(remote(), 'show', 'production:页面.txt')).toBe('第二版')
  await change('第四版')
  await at.go()
  await write(hidden, sharp('production'))
  expect((await at.go('rollback')).now).toMatchObject({ state: 'unclear', miss: { kind: 'still', branches: ['production'] } })
})

it('放到后台的等到最后、推到一半强制退出再打开的，也一样核对；git 的记录用完就删，里面的密码不留下', async () => {
  apart('main', 'production')
  git(at.dir, 'config', 'core.logAllRefUpdates', 'false')
  const word = 'tok98765qwe', wait = 'while [ -d "$ONLINE" ] && [ ! -e "$ONLINE/放行" ]; do sleep 0.05; done'
  /** 数据文件夹里哪几个文件有这个密码。 */
  const leaked = () => execFileSync('/usr/bin/grep', ['-rlae', word, at.root], { encoding: 'utf8' })
  await at.go()
  await write({ release: 'node 推.mjs', rollback: 'node 推.mjs; sh 后.sh', files: { '推.mjs': node('git push -q "https://$(cat $ONLINE/口令)@127.0.0.1:1/a.git" main || true', ...over), '后.sh': `(${wait}) &\n` } }, fooled)
  await at.mark('口令', word)
  for (const text of ['第二版', '第三版']) { await change(text); expect((await at.go()).now).toMatchObject({ state: 'live', proof: 'version' }) }
  expect(await at.start('rollback')).toEqual({ state: 'ok' })
  await vi.waitFor(async () => { expect((await at.view()).now).toMatchObject({ state: 'unclear', alive: true }) }, { timeout: 20_000, interval: 50 })
  await at.mark('放行')
  await idle()
  expect((await at.view()).now).toMatchObject({ state: 'unclear', miss: { kind: 'still', branches: ['production'] } })
  expect(await again()).toMatchObject({ state: 'unclear', miss: { kind: 'still' } })
  await swept()
  expect(leaked).toThrow(expect.objectContaining({ status: 1 }))

  // 另起一个程序上线，推完还没跑完就强制结束。
  await at.unmark('放行')
  await write({ release: 'node 推.mjs; echo 上线 >> "$ONLINE/次数"; ' + wait, files: { '推.mjs': node('git push -q "https://$(cat $ONLINE/口令)@127.0.0.1:1/a.git" main || true', 'git checkout production', 'git push origin production') } }, fooled)
  await at.unmark('次数')
  const child = spawn(process.execPath, ['--import', 'tsx', 'tests/main/release-crash.ts', JSON.stringify({ root: at.root, home: at.home, dir: at.dir, online: at.online, key: KEY, when: 'running' })], { stdio: 'ignore' }), ended = new Promise(resolve => child.once('exit', resolve))
  await at.running()
  child.kill('SIGKILL')
  await ended
  // 这时还在没遮过的那个文件夹里，只有本人能读。
  expect((await stat(join(at.root, 'release-running', groupId(KEY)))).mode & 0o77).toBe(0)
  expect(await readdir(join(at.root, 'release-running', groupId(KEY)))).toHaveLength(2)
  at.releases = new Releases(at.host)
  await at.releases.recover()
  await at.mark('放行')
  await at.settled(at.releases)
  await vi.waitFor(swept, { timeout: 20_000 })
  expect((await at.view()).now).toMatchObject({ kind: 'release', state: 'unclear', miss: { kind: 'unsent', branches: ['production'] } })
  expect(await again()).toMatchObject({ state: 'unclear', miss: { kind: 'unsent' } })
  expect(leaked).toThrow(expect.objectContaining({ status: 1 }))
}, 90_000)
