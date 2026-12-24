import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { maxCommitText, maxLeftFiles, type ChangesSnapshot, type LeftFile, type MergeAgreed, type MergeResult } from '../shared/changes.ts'
import { unlock } from './automations.ts'
import { acceptanceState, commands, commit, environment, gitFolder, GitError, hasIdentity, interrupted, line, pending, trees, treeText, validTree, worktreeRoot, writing, type Project, type Tree } from './changes.ts'
import { settleIndex } from './git-lock.ts'
import type { ThingEntry } from './groups.ts'
import { carryOver, foldsCase, hollowModules, leftovers, losing, markOf, sameCase, unhide } from './leftovers.ts'
import { commandFile } from './project-commands.ts'

const noHooks = ['-c', 'core.hooksPath=/dev/null']
const names = (data: string) => data.split('\0').filter(Boolean)
/** 建和删一份副本要用到的几项。合回前检查用的临时那一份不是一件事，也只有这几项。 */
export type CopyInfo = Pick<ThingEntry, 'root' | 'copy' | 'branch' | 'base' | 'projectBranch' | 'removing' | 'keepBranch'>

export async function planCopy(dir: string, home: string, copies: string, short: string) {
  const root = await worktreeRoot(dir)
  if (!root) return
  const git = commands(root, await environment(home))
  const base = line(await git(['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => ''))
  if (!base) return
  const projectBranch = line(await git(['branch', '--show-current']))
  const copy = join(copies, short, basename(root)), branch = 'monitor/' + short
  if (await git(['branch', '--list', branch])) throw new Error('副本分支已存在。')
  return { dir: join(copy, relative(root, await realpath(dir))), info: { root, copy, branch, base, projectBranch } }
}

// 只查项目自己的依赖目录。忽略规则由 Git 判断，连同目录里的链接一起克隆。
export async function dependencies({ root, copy }: Pick<ThingEntry, 'root' | 'copy'>, git: Tree['git']) {
  const paths: string[] = []
  async function visit(path: string) {
    const children = await readdir(join(root, path), { withFileTypes: true }).catch(() => [])
    if (path && children.some(child => child.name === '.git')) return
    for (const child of children) {
      if (!child.isDirectory() || child.name === '.git') continue
      const next = join(path, child.name)
      if (child.name === 'node_modules') paths.push(next)
      else await visit(next)
    }
  }
  await visit('')
  if (!paths.length) return
  const ignored = await git(['--no-literal-pathspecs', 'check-ignore', '-z', '--stdin'], { input: paths.join('\0') + '\0' })
  for (const path of names(ignored)) {
    const target = join(copy, path)
    if (await lstat(target).catch(() => null)) continue
    // 只有依赖的子目录在提交里可能不存在。逐层建，不能顺着副本里的链接写到别处。
    let parent = copy
    for (const part of path.split('/').slice(0, -1)) {
      parent = join(parent, part)
      await mkdir(parent).catch(() => {})
      if (await realpath(parent).catch(() => '') !== parent) break
    }
    if (await realpath(dirname(target)).catch(() => '') === dirname(target)) {
      await promisify(execFile)('/bin/cp', ['-cR', join(root, path), target]).catch(() => {})
    }
  }
}

// 同仓库的 add 和 remove 都会读取其他工作树的 commondir，不能撞上登记写到一半或正在删除。
const worktreeUpdates = new Map<string, Promise<string>>()

export async function updateWorktree(common: string, git: Tree['git'], action: 'add' | 'remove', ...args: string[]) {
  const previous = worktreeUpdates.get(common) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(() => git([...noHooks, 'worktree', action, ...args], { slow: true }))
  worktreeUpdates.set(common, current)
  try { await current } finally {
    if (worktreeUpdates.get(common) === current) worktreeUpdates.delete(common)
  }
}

export async function createCopy(thing: CopyInfo, home: string, dir: string) {
  const git = commands(thing.root, await environment(home))
  await mkdir(dirname(thing.copy), { recursive: true })
  if (await lstat(thing.copy).catch(() => null)) throw new Error('副本的位置已被占用。')
  const common = await realpath(line(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])))
  await updateWorktree(common, git, 'add', '-b', thing.branch, thing.copy, thing.base)
  if (await realpath(dir).catch(() => '') !== dir) throw new Error('这次提交里没有群所在的文件夹。')
  await dependencies(thing, git).catch(() => {})
}

// 只认位置和仓库，不认分支：在副本里换过分支，也还要能合回和删掉。
async function owned(tree: Tree) {
  return !tree.main && await validTree(tree)
}

const missing = (path: string) => lstat(path).then(() => false, error => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return true
  throw error
})

/** 不在 Git 登记里的文件夹，先认清是监控台为这件事建的那一份：位置和编号对得上。 */
async function ours(thing: CopyInfo, copies: string) {
  return dirname(dirname(thing.copy)) === copies && 'monitor/' + basename(dirname(thing.copy)) === thing.branch &&
    await realpath(thing.copy).catch(() => '') === thing.copy
}

/**
 * 副本现在的样子。ready 完好；gone 文件夹已经不在；partial 上次删到一半；
 * orphan 是这件事的副本，但项目搬走、删掉或重新下载过，对不上了；foreign 认不出，绝不删。
 */
export async function copyState(thing: CopyInfo & Partial<Pick<ThingEntry, 'state'>>, home: string, copies: string): Promise<'ready' | 'gone' | 'partial' | 'orphan' | 'foreign'> {
  if (await missing(thing.copy)) return 'gone'
  const away = await missing(thing.root), view = away ? undefined : await trees(thing.root, home).catch(() => undefined)
  const tree = view?.all.find(tree => tree.id === thing.copy)
  if (tree) return await owned(tree) ? 'ready' : 'foreign'
  if (view && await registered(thing, view.main) || !await ours(thing, copies)) return 'foreign'
  // 已经合回的，登记没了就是删到过一半；5.46.0 及以前没记 removing。
  if (thing.removing || thing.state === 'merged') return 'partial'
  const link = await readFile(join(thing.copy, '.git'), 'utf8').catch(() => '')
  const record = /^gitdir: (.+\/worktrees\/[^/]+)\n$/u.exec(link)?.[1]
  if (!record) return 'foreign'
  // 项目自己是另开的工作树或子模块时，登记在别处，项目搬走了它也还在：文件夹都找不到，就只能算没法核对。
  return away || dirname(dirname(record)) === (view?.main.common ?? join(thing.root, '.git')) && await missing(record) ? 'orphan' : 'foreign'
}

const registered = async (thing: CopyInfo, main: Tree) =>
  (await main.git(['worktree', 'list', '--porcelain', '-z'])).split('\0\0').some(record => record.startsWith('worktree ' + thing.copy + '\0'))

/**
 * 删副本、它的登记和分支。动手前先记下 removing：Git 会先去掉登记，删到一半失败时靠它认出剩下的。
 * 分支上还有别处都没有的提交、又没有人答应过不要时，调用前要记下 keepBranch（见 strayCommits）。
 */
export async function removeCopy(thing: CopyInfo, home: string, copies: string, save: () => Promise<void>) {
  const state = await copyState(thing, home, copies)
  if (state === 'foreign') return false
  if (state !== 'gone') {
    thing.removing = true
    await save()
    // 里面有只读的文件夹时，git 和 rm 都删不动。
    await unlock(thing.copy)
  }
  if (state === 'partial' || state === 'orphan') await rm(thing.copy, { recursive: true, force: true })
  // 项目不在了、不再是仓库，或是重新下载的，就没有这份副本的登记和分支。
  if (state !== 'orphan' && await worktreeRoot(thing.root)) {
    const { main } = await trees(thing.root, home)
    // 建到一半断电的副本还上着锁，要写两遍 --force 才删得掉；文件夹已经不在时，这一步只去掉登记。
    if (await registered(thing, main)) await updateWorktree(main.common, main.git, 'remove', '--force', '--force', thing.copy)
    if (!thing.keepBranch && await main.git(['branch', '--list', thing.branch])) await main.git([...noHooks, 'branch', '-D', thing.branch])
  }
  await rmdir(dirname(thing.copy)).catch(() => {})
  delete thing.removing
  return true
}

/** 把 tip 合进 into 会不会多出东西。改到同一处合不上的，也算会。 */
async function absorbed({ git }: Tree, into: string, tip: string) {
  const tree = names(await git(['merge-tree', '--write-tree', '--name-only', '-z', into, tip]).catch(() => ''))[0]
  return !!tree && tree === line(await git(['rev-parse', into + '^{tree}']))
}

/**
 * 只剩这件事自己那条分支留着的提交：副本换到了别的分支上，它们既不在副本现在的版本里，也不在项目里。
 * 看改动时看不到，删副本又会连分支一起删，所以删之前要先告诉总指挥。
 */
export async function strayCommits(thing: ThingEntry, home: string) {
  if (!await worktreeRoot(thing.root)) return
  const { main, all } = await trees(thing.root, home), copy = all.find(tree => tree.id === thing.copy)
  const tip = line(await main.git(['rev-parse', '-q', '--verify', 'refs/heads/' + thing.branch]).catch(() => ''))
  if (!tip || tip === thing.base) return
  const head = copy && line(await copy.git(['rev-parse', '-q', '--verify', 'HEAD']).catch(() => ''))
  // 记着「正在合」不等于合进去了：合回可能没成，或在那一步断了电。
  const merged = await wasMerged(thing, home).catch(() => false)
  const known = [head, main.head, merged && thing.merging?.sha].flatMap(sha => sha ? [sha] : [])
  if (!await main.git(['rev-list', '-n', '1', tip, '--not', thing.base, ...known, '--exclude=' + thing.branch, '--branches', '--remotes', '--tags'])) return
  const files = names(await main.git(['diff', '--name-only', '--no-renames', '-z', (head || thing.base) + '...' + tip]).catch(() => ''))
  // 合回会并成一次提交，编号对不上，要看内容在不在。
  if (files.length) for (const sha of known) if (await absorbed(main, sha, tip)) return
  return { tip, text: `分支「${thing.branch}」上的提交` + (files.length ? `（${files.slice(0, 3).join('、')}${files.length > 3 ? ` 等 ${files.length} 个文件` : ''}）` : '') }
}

async function comparison(thing: ThingEntry, home: string) {
  const { main, all } = await trees(thing.root, home)
  const copy = all.find(tree => tree.id === thing.copy)
  if (!main.head || !copy?.head || !await owned(copy)) return
  await unhide(copy)
  const ancestor = line(await copy.git(['merge-base', main.head, copy.head]))
  return { main, copy, ancestor, all }
}

/** 检查可能留下只读的文件夹，里面的东西改不回去也删不掉。只改文件夹，find 不跟着链接走。 */
export const openFolders = (root: string) =>
  promisify(execFile)('/usr/bin/find', [root, '-type', 'd', '!', '-perm', '-700', '-exec', '/bin/chmod', 'u+rwx', '{}', ';']).catch(() => {})

// 复查前用临时索引记住修复现场，检查后只在这棵已核实的副本恢复，不碰真正的暂存区。
export async function checkCopy<T>(thing: ThingEntry, home: string, retry: boolean, check: () => Promise<T>) {
  const { all } = await trees(thing.root, home)
  const copy = all.find(tree => tree.id === thing.copy)
  if (!copy || !await owned(copy)) throw new Error('找不到检查用的副本。')
  const temp = await mkdtemp(join(tmpdir(), 'agent-monitor-index-'))
  const options = { index: join(temp, 'index'), slow: true }
  try {
    await copy.git([...noHooks, 'read-tree', 'HEAD'], options)
    if (retry) await copy.git([...noHooks, 'add', '-A'], options)
    try {
      return await check()
    } finally {
      if (!await owned(copy)) throw new Error('无法核实副本，已停止清理。')
      await openFolders(copy.id)
      // 先还原 .gitignore 等文件，再按原来的忽略规则清掉新文件。
      await copy.git([...noHooks, 'checkout-index', '-af'], options)
      await copy.git([...noHooks, 'clean', '-ffd'], options)
    }
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export async function copyChanges(thing: ThingEntry, project: Project): Promise<ChangesSnapshot | null> {
  const view = await comparison(thing, project.home)
  if (!view) return null
  const { copy, ancestor } = view
  const { changes } = await pending(copy, true, ancestor)
  // Git 不报的也要看得到。合回会停在这一项上，所以不算进清单的摘要。
  const files = [...changes.files, ...(await hollowModules(copy)).map(path => ({ path: path + '/', kind: 'added' as const }))]
  return { at: project.now, places: [{ id: copy.id, branch: thing.branch, main: true, ...changes, files, commits: [] }] }
}

export async function copyText(thing: ThingEntry, project: Project, place: string, path: string, commit?: string) {
  if (commit !== undefined || place !== thing.copy) return null
  const view = await comparison(thing, project.home)
  if (view && path.endsWith('/') && (await hollowModules(view.copy)).includes(path.slice(0, -1))) return { state: 'repo', hunks: [] }
  return view ? treeText(view.copy, view.main, project, path, undefined, view.ancestor) : null
}

const unfinished = async (tree: Tree) => interrupted(tree, await gitFolder(tree))

// 分开看暂存区和工作区，免得两处改动相互抵消。新文件也包括被忽略的文件。
async function overlaps(main: Tree, result: string) {
  const diff = ['diff', '--name-only', '--no-renames', '-z']
  const changed = new Set(names(await main.git([...diff, main.head!, result])))
  const files = [...changed]
  const local = names(await main.git([...diff, '--cached', main.head!]) + await main.git(diff))
  const others = names(await main.git(['ls-files', '--others', '--directory', '-z']))
  const paths = new Set<string>()
  for (const path of [...local, ...others]) {
    const name = path.replace(/\/$/u, '')
    if (changed.has(name)) paths.add(name)
    else if (!path.endsWith('/') && files.some(file => file.startsWith(path + '/') || path.startsWith(file + '/'))) paths.add(path)
    else if (path.endsWith('/') && files.some(file => file.startsWith(path))) {
      for (const file of names(await main.git(['ls-files', '--others', '-z', '--', path]))) {
        if (changed.has(file)) paths.add(file)
      }
    }
  }
  for (const path of await covered(main, result)) paths.add(path)
  return [...paths].sort()
}

/**
 * 合进来的新文件，位置上已经有别的东西，Git 又不会列出来的：只差大小写的、落在自带版本记录的文件夹里的、落在子模块原来那个文件夹里的。
 * 返回项目里那一份的名字。
 */
async function covered(main: Tree, result: string) {
  const rows = names(await main.git(['diff-tree', '-r', '-z', '--no-renames', main.head!, result]))
  const key = await foldsCase(main) ? sameCase : (path: string) => path, added: string[] = [], gone = new Set<string>(), found: string[] = []
  for (let i = 0; i < rows.length; i += 2) {
    const [was, now, , , kind] = rows[i]!.slice(1).split(' '), path = rows[i + 1]!
    if (kind === 'A') added.push(path)
    else if (kind === 'D') gone.add(key(path))
    // 子模块换成同名文件，要先清空那个文件夹。
    else if (was === '160000' && now !== '160000' && (await readdir(join(main.id, path)).catch(() => [])).length) found.push(path + '/')
  }
  for (const path of added) {
    let at = ''
    for (const part of path.split('/')) {
      at = join(at, part)
      const info = await lstat(join(main.id, at)).catch(() => undefined)
      if (!info) break
      if (info.isDirectory()) continue
      if (!gone.has(key(at))) found.push(join(dirname(at), (await readdir(join(main.id, dirname(at)))).find(name => key(name) === key(part)) ?? part))
      break
    }
  }
  return found
}

export async function wasMerged(thing: ThingEntry, home: string) {
  if (!thing.merging) return false
  const git = commands(thing.root, await environment(home))
  try {
    await git(['merge-base', '--is-ancestor', thing.merging.sha, 'refs/heads/' + thing.merging.branch])
    return true
  } catch (error) {
    if (error instanceof GitError && error.code === 1) return false
    throw error
  }
}

const leftResult = (files: LeftFile[], mark: string): MergeResult => ({ state: 'left', files: files.slice(0, maxLeftFiles), total: files.length, mark })

/** 副本里没进项目的内容，加上只剩它自己那条分支留着的提交。 */
async function unmerged(thing: ThingEntry, home: string, found: { paths: string[]; mark: string }) {
  const stray = await strayCommits(thing, home)
  return stray ? { paths: [...found.paths, stray.text], mark: markOf([found.mark, stray.tip]) } : found
}

/** 「不要了」和自动收掉之前：副本里还有哪些内容没进项目。副本或项目停在还没提交过的新分支上，对不出来，返回空。 */
export async function copyLeft(thing: ThingEntry, home: string) {
  if (await missing(thing.copy)) return unmerged(thing, home, { paths: [], mark: '' })
  const view = await comparison(thing, home)
  return view && unmerged(thing, home, losing(await leftovers(view.copy, view.main.id, view.ancestor, home, new Set(await untracked(view.copy, view.ancestor)), false)))
}

/** 重启后补收尾：改动已经在项目里，没入库的文件照合回的规矩带过去。changed 是合回以后副本又有新改动，unchecked 是对不出来，paths 是带不过去的，carried 是已经放进项目的。 */
export async function settleCopy(thing: ThingEntry, home: string): Promise<{ why?: 'changed' | 'unchecked'; paths: string[]; carried?: string[] }> {
  const view = await comparison(thing, home)
  if (!view) return { ...(!await missing(thing.copy) && { why: 'unchecked' }), paths: [] }
  const { main, copy, ancestor } = view, sha = thing.merging?.sha
  const clean = !await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal'])
  // 5.46.0 及以前合回的没留提交号。那时合回前会把改动都提交掉，收尾以后没有新提交，就是都进去了。
  const inside = sha ? names(await copy.git(['merge-tree', '--write-tree', '--name-only', '-z', sha, copy.head!]).catch(() => ''))[0] === line(await main.git(['rev-parse', sha + '^{tree}']))
    : Number(line(await copy.git(['log', '-1', '--no-show-signature', '--format=%ct']))) * 1000 <= (thing.closedAt ?? 0)
  if (!clean || !inside) return { why: 'changed', paths: [] }
  // 刚合回就退出的，从项目里删掉的文件可能还没放回去。
  const dropped = new Set<string>()
  for (const path of await untracked(copy, ancestor)) if (await missing(join(main.id, path))) dropped.add(path)
  if (sha) await updateModules(main, copy, sha).catch(() => {})
  const { repos, left, carry } = await leftovers(copy, main.id, ancestor, home, dropped)
  const { failed } = await carryOver(carry, copy.id, main.id)
  return { paths: [...repos, ...[...left, ...failed].map(file => file.path)], carried: carry.map(file => file.path).filter(path => !failed.some(file => file.path === path)) }
}

const deleted = ['--no-renames', '--diff-filter=D', '--name-only', '-z']
/** 开工时归 Git 管、副本里现在不归了的路径。 */
const untracked = async (copy: Tree, ancestor: string) => names(await copy.git(['diff', '--cached', ...deleted, ancestor]))

/** 合回时会从项目里删掉的路径：副本里不再归 Git 管，项目那边还归。 */
async function dropping(copy: Tree, main: Tree, ancestor: string) {
  const paths = new Set(await untracked(copy, ancestor))
  if (paths.size) for (const path of names(await main.git(['diff-tree', '-r', ...deleted, ancestor, main.head!]))) paths.delete(path)
  return paths
}

/** 两个提交之间换了编号的内层仓库。was 为空是新加的。 */
async function modules(main: Tree, from: string, to: string) {
  const rows = names(await main.git(['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', from, to]))
  return rows.flatMap((row, i) => {
    const [, mode, was, now] = /^:(\d+) 160000 (\w+) (\w+) /u.exec(row) ?? []
    return now ? [{ path: rows[i + 1]!, was: mode === '160000' ? was! : '', now }] : []
  })
}

const moduleHead = async (tree: Tree, path: string) => await worktreeRoot(join(tree.id, path)) === join(tree.id, path)
  ? line(await tree.git(['-C', path, 'rev-parse', '--verify', 'HEAD']).catch(() => '')) : ''

/** 快进只换编号，不动子模块里的文件。项目那份还停在旧版本时从副本取来新的，免得下次提交又退回去。取不成、或会盖掉里面被忽略的文件，就照旧显示有改动。 */
async function updateModules(main: Tree, copy: Tree, sha: string) {
  for (const { path, was, now } of await modules(main, sha + '^', sha)) {
    if (!was || await moduleHead(main, path) !== was) continue
    await main.git(['-C', path, 'fetch', '-q', '--no-tags', '--no-recurse-submodules', join(copy.id, path), now], { slow: true })
      .then(() => main.git([...noHooks, '-C', path, 'checkout', '-q', '--detach', '--no-overwrite-ignore', now], { slow: true })).catch(() => {})
  }
}

/** 算好、还没合进去的那一版。parent、branch 是那时的项目，head 是那时的副本；commands 是这一版里「项目命令.json」的原文，before 是合之前项目里的那一份，没有这份文件就是空的。 */
export interface MergeReady { state: 'ready'; sha: string; parent: string; head: string; branch: string; elsewhere: boolean; commands: string | undefined; before: string | undefined }

/**
 * 合回的前一半：提交副本，算出合并后的那一次提交。项目里一个字都不动，只在算的时候占着写入锁。
 * seen 是他看过的清单；项目变了自动重来时没有新的清单给他看，改认上一次的副本提交。folder 是群的文件夹在仓库里的位置。
 * same 在副本提交好、内容又没变时调一次：清单的摘要会因为提交变成这一个，不用请他再看。
 */
export async function prepareMerge(thing: ThingEntry, home: string, copies: string, folder: string, seen: { stamp: string } | { head: string }, text: string, secrets: boolean, agreed: MergeAgreed,
  busy: (nested: string[]) => Promise<boolean>, same: (stamp: string) => void, stop?: AbortSignal): Promise<MergeResult | MergeReady> {
  if (!text.trim() || text.length > maxCommitText) return { state: 'failed' }
  if (await missing(thing.root)) return { state: 'folder-missing' }
  const view = await comparison(thing, home).catch(() => undefined)
  if (!view) {
    const state = await copyState(thing, home, copies)
    return { state: state === 'gone' ? 'copy-missing' : state === 'ready' ? 'failed' : 'mismatch' }
  }
  const { main, copy, ancestor, all } = view
  if (writing.has(main.common)) return { state: 'busy' }
  writing.add(main.common)
  try {
    const nested: string[] = []
    for (const tree of all) if (tree.id.startsWith(main.id + '/') && await validTree(tree)) nested.push(tree.id)
    if (await busy(nested)) return { state: 'busy' }
    // 上次崩溃留下的锁先收拾好，暂存区停在旧内容会把两边都认错。
    for (const tree of [main, copy]) if (!await settleIndex(await gitFolder(tree), tree.git)) return { state: 'locked' }
    if (!main.branch || await unfinished(main)) return { state: 'no-branch' }
    const current = await pending(copy, false, ancestor)
    const { stamp } = 'stamp' in seen ? seen : current.changes
    if (stamp !== current.changes.stamp) return { state: 'changed' }
    if ('head' in seen && (copy.head !== seen.head || await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal']))) return { state: 'changed' }
    const elsewhere = !!thing.projectBranch && thing.projectBranch !== main.branch
    if (elsewhere && agreed.branch !== main.branch) {
      const from = await main.git(['branch', '--list', thing.projectBranch])
      return { state: 'moved', branch: main.branch, ...(from && { from: thing.projectBranch }) }
    }
    const look = async () => leftovers(copy, main.id, ancestor, home, await dropping(copy, main, ancestor))
    let rest = await look()
    if (rest.repos.length) return { state: 'nested', paths: rest.repos }
    const nothing = async (): Promise<MergeResult> => {
      const { paths } = await unmerged(thing, home, losing(rest))
      return { state: 'empty', ...(paths.length && { paths: paths.slice(0, maxLeftFiles) }) }
    }
    if (!current.all.length) return await nothing()
    const paths = current.all.filter(item => item.secret).map(item => item.path)
    if (!secrets && paths.length) return { state: 'secret', paths }
    // 第二段只在复制失败过才有，这里先核对复制之前就知道带不过去的。
    const [known] = (agreed.left ?? '').split(':')
    if (rest.mark && rest.mark !== known) return leftResult(rest.left, rest.mark + ':')
    if (!await hasIdentity(main.git)) return { state: 'identity' }
    let head = copy.head!
    if (await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal'])) {
      const before = await acceptanceState(copy, ancestor)
      const saved = await commit(copy, { ancestor }, stamp, text.trim(), () => busy(nested), stop)
      // 整份一起提交，不会只提交一边。
      if (saved.state !== 'ok') return saved.state === 'together' ? { state: 'failed' } : saved
      head = saved.sha
      const now = { ...copy, head }
      // 项目自带的提交检查改了文件，或者提交进去的和文件夹里的不一样，合进去的就不是他看过的了。
      if ((await acceptanceState(now, ancestor)).stamp !== before.stamp || await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal'])) return { state: 'changed' }
      same((await pending(now, false, ancestor)).changes.stamp)
      // 项目自带的检查也可能新生成文件，以提交以后的为准。
      rest = await look()
      if (rest.repos.length) return { state: 'nested', paths: rest.repos }
      if (rest.mark && rest.mark !== known) return leftResult(rest.left, rest.mark + ':')
    } else if (await unfinished(copy)) return { state: 'failed' }
    const parent = main.head!
    let result: string
    try {
      result = names(await copy.git(['merge-tree', '--write-tree', '--name-only', '-z', parent, head]))[0]!
    } catch (error) {
      if (!(error instanceof GitError) || error.code !== 1 || error.stopped) throw error
      return { state: 'conflict', paths: names(error.output.split('\0\0')[0]!).slice(1) }
    }
    if (result === line(await main.git(['rev-parse', parent + '^{tree}']))) return await nothing()
    // 原来那条分支上没进项目的提交，看改动看不到，合之前先说。没查成就照常合，收尾时会留着那条分支。
    const stray = await strayCommits(thing, home).catch(() => undefined)
    if (stray && stray.tip !== agreed.stray) return { state: 'stray', ...stray }
    // 助手自己登记过的内层仓库只有编号，内容不在提交里，合进来就是空文件夹。
    // 子模块只是换了版本的除外：前面已经核对过，来源仓库里取得回。
    const repos: string[] = []
    for (const { path, was, now } of await modules(main, parent, result)) {
      if (!was || await moduleHead(copy, path) !== now) repos.push(path + '/')
    }
    if (repos.length) return { state: 'nested', paths: repos }
    const overlap = await overlaps(main, result)
    if (overlap.length) return { state: 'overlap', paths: overlap }
    const sha = line(await main.git(['commit-tree', result, '-p', parent, '-F', '-'], { input: text.trim() + '\n' }))
    const path = join(folder, commandFile)
    const written = async (at: string) => await main.git(['ls-tree', '-z', at, '--', path]) ? main.git(['cat-file', 'blob', at + ':' + path]) : undefined
    return { state: 'ready', sha, parent, head, branch: main.branch, elsewhere, commands: await written(sha), before: await written(parent) }
  } finally { writing.delete(main.common) }
}

/**
 * 合回的后一半：核对项目和副本都还是算的时候那样，把算好的那一次提交原样合进项目。
 * moved-on 项目变了，要从头再算；agreed.unchecked 是这次没查，记下来，重启补收尾时也说得出。
 */
export async function finishMerge(thing: ThingEntry, home: string, ready: MergeReady, agreed: MergeAgreed,
  busy: (nested: string[]) => Promise<boolean>, save: () => Promise<void>): Promise<MergeResult | { state: 'moved-on' }> {
  const { sha, parent, head, elsewhere } = ready
  const view = await comparison(thing, home).catch(() => undefined)
  // 项目或副本的文件夹这时不见了，从头再算一遍就说得出是哪一个。
  if (!view) return { state: 'moved-on' }
  const { main, copy, ancestor, all } = view
  if (writing.has(main.common)) return { state: 'busy' }
  writing.add(main.common)
  let undo: (() => Promise<void>) | undefined, merged = false
  try {
    const nested: string[] = []
    for (const tree of all) if (tree.id.startsWith(main.id + '/') && await validTree(tree)) nested.push(tree.id)
    if (await busy(nested)) return { state: 'busy' }
    for (const tree of [main, copy]) if (!await settleIndex(await gitFolder(tree), tree.git)) return { state: 'locked' }
    if (await unfinished(main)) return { state: 'no-branch' }
    if (main.branch !== ready.branch || main.head !== parent) return { state: 'moved-on' }
    if (line(await copy.git(['rev-parse', 'HEAD'])) !== head || await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal'])) return { state: 'changed' }
    // 查的时候他可能改了项目里的文件还没提交，只看提交号看不出来。
    const overlap = await overlaps(main, sha)
    if (overlap.length) return { state: 'overlap', paths: overlap }
    const rest = await leftovers(copy, main.id, ancestor, home, await dropping(copy, main, ancestor))
    if (rest.repos.length) return { state: 'nested', paths: rest.repos }
    const [known, broken] = (agreed.left ?? '').split(':')
    if (rest.mark && rest.mark !== known) return leftResult(rest.left, rest.mark + ':')
    // 先把没入库的文件带过去再合：中途退出，副本还在，重启后接着收尾。
    const carried = await carryOver(rest.carry.filter(file => !file.gone), copy.id, main.id)
    undo = carried.undo
    const failed = markOf(carried.failed)
    if (failed && failed !== broken) return leftResult([...rest.left, ...carried.failed], rest.mark + ':' + failed)
    thing.merging = { sha, branch: main.branch, ...(agreed.unchecked && { unchecked: true }) }
    await save()
    if (await unfinished(main) || line(await main.git(['branch', '--show-current'])) !== main.branch) return { state: 'no-branch' }
    if (line(await main.git(['rev-parse', 'HEAD'])) !== parent) return { state: 'changed' }
    try {
      await main.git([...noHooks, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha], { slow: true })
    } catch (error) {
      if (!await wasMerged(thing, home)) throw error
    }
    undo = undefined
    merged = true
    await updateModules(main, copy, sha).catch(() => {})
    // 这次合回从项目里删掉的位置空出来了，副本里留着的再放回去。放不回去就留着副本。
    const back = await carryOver(rest.carry.filter(file => file.gone), copy.id, main.id)
    if (back.failed.length) return { state: 'kept', paths: back.failed.map(file => file.path) }
    const updated = rest.carry.filter(file => file.changed).map(file => file.path)
    return { state: 'ok', sha, ...(elsewhere && { branch: main.branch }), ...(updated.length && { updated }) }
  } finally {
    await undo?.()
    // 没合进去就不留「正在合」的记录。查不出来的留着，重启收尾时再认。
    if (!merged && thing.merging?.sha === sha && !await wasMerged(thing, home).catch(() => true)) {
      delete thing.merging
      await save().catch(() => {})
    }
    writing.delete(main.common)
  }
}
