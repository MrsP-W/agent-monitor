import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { maxCommitText, type ChangesSnapshot, type MergeResult } from '../shared/changes.ts'
import { commands, commit, environment, GitError, hasIdentity, interrupted, line, pending, trees, treeText, validTree, worktreeRoot, writing, type Project, type Tree } from './changes.ts'
import type { ThingEntry } from './groups.ts'

const noHooks = ['-c', 'core.hooksPath=/dev/null']
const names = (data: string) => data.split('\0').filter(Boolean)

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
async function dependencies({ root, copy }: ThingEntry, git: Tree['git']) {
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

async function updateWorktree(common: string, git: Tree['git'], action: 'add' | 'remove', ...args: string[]) {
  const previous = worktreeUpdates.get(common) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(() => git([...noHooks, 'worktree', action, ...args], { slow: true }))
  worktreeUpdates.set(common, current)
  try { await current } finally {
    if (worktreeUpdates.get(common) === current) worktreeUpdates.delete(common)
  }
}

export async function createCopy(thing: ThingEntry, home: string, dir: string) {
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

export async function removeCopy(thing: ThingEntry, home: string) {
  const { main, all } = await trees(thing.root, home)
  const tree = all.find(tree => tree.id === thing.copy)
  if (tree) {
    if (!await owned(tree)) return false
    // 建到一半断电的副本还上着锁，要写两遍 --force 才删得掉。
    await updateWorktree(main.common, main.git, 'remove', '--force', '--force', thing.copy)
  } else if (await lstat(thing.copy).then(() => true, error => error.code !== 'ENOENT')) return false
  const ref = 'refs/heads/' + thing.branch
  const head = line(await main.git(['rev-parse', '--verify', ref]).catch(() => ''))
  if (head) {
    if (!tree && head !== thing.base) return false
    await main.git([...noHooks, 'branch', '-D', thing.branch])
  }
  await rmdir(dirname(thing.copy)).catch(() => {})
  return true
}

async function comparison(thing: ThingEntry, home: string) {
  const { main, all } = await trees(thing.root, home)
  const copy = all.find(tree => tree.id === thing.copy)
  if (!main.head || !copy?.head || !await owned(copy)) return
  const ancestor = line(await copy.git(['merge-base', main.head, copy.head]))
  return { main, copy, ancestor, all }
}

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
  return { at: project.now, places: [{ id: copy.id, branch: thing.branch, main: true, ...changes, commits: [] }] }
}

export async function copyText(thing: ThingEntry, project: Project, place: string, path: string, commit?: string) {
  if (commit !== undefined || place !== thing.copy) return null
  const view = await comparison(thing, project.home)
  return view ? treeText(view.copy, view.main, project, path, undefined, view.ancestor) : null
}

const unfinished = async (tree: Tree) => interrupted(tree, line(await tree.git(['rev-parse', '--absolute-git-dir'])))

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
  return [...paths].sort()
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

export async function mergeCopy(thing: ThingEntry, home: string, stamp: string, text: string, secrets: boolean,
  busy: (nested: string[]) => Promise<boolean>, save: () => Promise<void>): Promise<MergeResult> {
  if (!text.trim() || text.length > maxCommitText) return { state: 'failed' }
  const view = await comparison(thing, home)
  if (!view) return { state: 'failed' }
  const { main, copy, ancestor, all } = view
  if (writing.has(main.common)) return { state: 'busy' }
  writing.add(main.common)
  try {
    const nested: string[] = []
    for (const tree of all) if (tree.id.startsWith(main.id + '/') && await validTree(tree)) nested.push(tree.id)
    if (await busy(nested)) return { state: 'busy' }
    if (!main.branch || await unfinished(main)) return { state: 'no-branch' }
    const current = await pending(copy, false, ancestor)
    if (stamp !== current.changes.stamp) return { state: 'changed' }
    if (!current.all.length) return { state: 'empty' }
    const paths = current.all.filter(item => item.secret).map(item => item.path)
    if (!secrets && paths.length) return { state: 'secret', paths }
    if (!await hasIdentity(main.git)) return { state: 'identity' }
    let head = copy.head!
    if (await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal'])) {
      const saved = await commit(copy, { ancestor }, stamp, text.trim(), () => busy(nested))
      if (saved.state !== 'ok') return saved
      head = saved.sha
    } else if (await unfinished(copy)) return { state: 'failed' }
    const parent = main.head!
    let result: string
    try {
      result = names(await copy.git(['merge-tree', '--write-tree', '--name-only', '-z', parent, head]))[0]!
    } catch (error) {
      if (!(error instanceof GitError) || error.code !== 1 || error.stopped) throw error
      return { state: 'conflict', paths: names(error.output.split('\0\0')[0]!).slice(1) }
    }
    if (result === line(await main.git(['rev-parse', parent + '^{tree}']))) return { state: 'empty' }
    const overlap = await overlaps(main, result)
    if (overlap.length) return { state: 'overlap', paths: overlap }
    const sha = line(await main.git(['commit-tree', result, '-p', parent, '-F', '-'], { input: text.trim() + '\n' }))
    if (await busy(nested)) return { state: 'busy' }
    if (line(await copy.git(['rev-parse', 'HEAD'])) !== head || await copy.git(['status', '--porcelain', '-z', '--untracked-files=normal'])) return { state: 'changed' }
    thing.merging = { sha, branch: main.branch }
    await save()
    if (await unfinished(main) || line(await main.git(['branch', '--show-current'])) !== main.branch) return { state: 'no-branch' }
    if (line(await main.git(['rev-parse', 'HEAD'])) !== parent) return { state: 'changed' }
    try {
      await main.git([...noHooks, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha], { slow: true })
    } catch (error) {
      if (!await wasMerged(thing, home)) throw error
    }
    return { state: 'ok', sha }
  } finally {
    writing.delete(main.common)
  }
}
