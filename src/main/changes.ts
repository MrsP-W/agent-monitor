import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { maxChangeFiles, maxChangeLines, maxCommitText, type ChangeCommit, type ChangeFile, type ChangeLine, type ChangePlace, type ChangesSnapshot, type ChangeText, type CommitResult } from '../shared/changes.ts'
import { copyIndex, holdIndex, publishIndex, settleIndex } from './git-lock.ts'
import { probeLoginShell } from './login-shell-environment.ts'

const MAX_TEXT = 1024 * 1024
const comparison = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--submodule=short', '--ignore-submodules=none', '-M']
const summary = [...comparison, '--raw', '--numstat', '--no-abbrev', '-z']
export const writing = new Set<string>()

export class GitError extends Error {
  constructor(readonly code: number | null, message: string, readonly stopped?: 'timeout' | 'overflow', readonly output = '') { super(message) }
}

export async function environment(home: string) {
  const shell = await probeLoginShell(home)
  const dirs = [shell.inspected ? shell.values.PATH : '', process.env.PATH ?? '', '/usr/bin:/bin']
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: [...new Set(dirs.join(':').split(':').filter(isAbsolute))].join(':'),
    GIT_TERMINAL_PROMPT: '0' }
  // 从终端启动时，不能让外层 Git 的工作树或暂存区覆盖群目录。
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX',
    'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_OPTIONAL_LOCKS', 'GIT_LITERAL_PATHSPECS', 'GIT_NO_LAZY_FETCH']) delete env[key]
  return env
}

/** slow：要成批写文件的操作。半路掐断会留下只更新了一半的文件夹，多等一会儿。stop：退出监控台时停掉这一步。spawned：告诉进程编号。 */
type Git = (args: string[], options?: { input?: string; index?: string; limit?: number; slow?: boolean; stop?: AbortSignal | undefined; spawned?: (pid: number) => void }) => Promise<string>

export function commands(dir: string, env: NodeJS.ProcessEnv, always?: AbortSignal): Git {
  // 项目检查脚本也会调用 Git，不能让它们把通配符当成文件名。
  const literal = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1' }
  return (args, { input, index, limit = 16 * MAX_TEXT, slow = false, stop: signal = always, spawned } = {}) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const committing = args[0] === 'commit', base = committing ? env : literal
    // 使用者若让 Git 省掉空白行前的空格，逐行解析会少算行号，读取时统一关掉。
    const child = spawn('git', committing ? args : ['-c', 'core.fsmonitor=false', '-c', 'diff.suppressBlankEmpty=false', ...args], {
      cwd: dir, env: index ? { ...base, GIT_INDEX_FILE: index } : base, detached: true,
    })
    if (child.pid) spawned?.(child.pid)
    let bytes = 0, stopped: 'timeout' | 'overflow' | undefined
    const output: Buffer[] = [], errors: Buffer[] = []
    // 检查脚本还会开子进程。只杀 git 会留下它们继续写文件、占住管道。
    const stop = (reason: 'timeout' | 'overflow') => {
      if (stopped || !child.pid) return
      stopped = reason
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
    const abort = () => stop('timeout')
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, committing || slow ? 5 * 60_000 : 10_000)
    const collect = (chunks: Buffer[]) => (data: Buffer) => {
      bytes += data.length
      if (bytes > limit) stop('overflow')
      else chunks.push(data)
    }
    child.stdout.on('data', collect(output))
    child.stderr.on('data', collect(errors))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('error', reject)
    let tail: NodeJS.Timeout | undefined
    const finish = (code: number | null) => {
      signal?.removeEventListener('abort', abort)
      clearTimeout(timer)
      clearTimeout(tail)
      // 留下的程序照常让它跑，它再写什么都读走不要，免得把它堵住。
      for (const stream of [child.stdout, child.stderr]) stream.removeAllListeners('data').resume()
      if (stopped || code !== 0) reject(new GitError(code, Buffer.concat(errors).toString().trim(), stopped, Buffer.concat(output).toString()))
      else resolve(Buffer.concat(output).toString())
    }
    child.on('close', finish)
    // 项目的检查可能留下后台程序，一直占着输出。Git 自己退出了就算提交完，最多再等 1.5 秒收齐它写的话。
    if (committing) child.on('exit', code => { tail = setTimeout(finish, 1_500, code) })
  })
}

export async function hasRepository(folder: string) {
  return !!await worktreeRoot(folder)
}

export async function worktreeRoot(folder: string) {
  let dir = await realpath(folder).catch(() => '')
  while (dir) {
    const dot = join(dir, '.git')
    const info = await lstat(dot).catch(() => undefined)
    if (info?.isDirectory()) return lstat(join(dot, 'HEAD')).then(file => file.isFile() ? dir : undefined, () => undefined)
    if (info?.isFile()) return dir
    if (dirname(dir) === dir) break
    dir = dirname(dir)
  }
}

export type Tree = { id: string; record: string; git: Git; branch?: string; head?: string; scope: string[]; common: string; main: boolean }
export const line = (text: string) => text.replace(/\n$/u, '')
const commonDir = async (git: Git) => realpath(line(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])))

export async function trees(folder: string, home: string) {
  const dir = await realpath(folder), env = await environment(home), git = commands(dir, env)
  const root = line(await git(['rev-parse', '--show-toplevel']))
  const prefix = relative(root, dir)
  const common = await commonDir(git)
  const records = (await git(['worktree', 'list', '--porcelain', '-z'])).split('\0\0')
  // 项目是别的仓库的子模块时，Git 列出来的第一行是它的记录文件夹，不是项目文件夹。
  const inside = !records.some(record => record.startsWith(`worktree ${root}\0`))
  const result: Tree[] = []
  for (const record of records) {
    const fields = record.split('\0')
    if (!fields[0]?.startsWith('worktree ') || fields.includes('bare') || fields.some(field => field.startsWith('prunable'))) continue
    const listed = fields[0].slice(9), id = inside && listed === common ? root : listed, main = id === root, run = commands(id, env)
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length)
    const head = fields.find(field => field.startsWith('HEAD '))?.slice(5)
    result.push({ id, record, git: run, main, common, scope: prefix ? [prefix + '/'] : [], ...(branch && { branch }), ...(head && !/^0+$/u.test(head) && { head }) })
  }
  const main = result.find(tree => tree.main)
  if (!main) throw new Error('找不到群所在的工作树')
  return { main, all: result }
}

// 登记还在，原路径可能已被另一个仓库或符号链接占用。
export async function validTree({ main, id, git, common }: Tree) {
  return main || (await realpath(id).catch(() => '') === id && await commonDir(git).catch(() => '') === common &&
    line(await git(['rev-parse', '--show-toplevel'])) === id)
}

export function secret(path: string) {
  const name = basename(path)
  if (/^\.env\.(?:example|sample|template)$/iu.test(name)) return false
  if (/^(?:\.env(?:\..*)?|\.netrc|\.npmrc|id_(?:rsa|dsa|ecdsa|ed25519))$/iu.test(name)) return true
  const extension = extname(name)
  if (/^\.(?:pem|key|p12|pfx|jks|keystore)$/iu.test(extension)) return true
  return /credential|secret|password|private[-_]?key/iu.test(name) &&
    (!extension || /^\.(?:json|ya?ml|txt|toml|ini|conf|cfg|properties|csv|xml|plist)$/iu.test(extension))
}

function file(path: string, kind: ChangeFile['kind'], from?: string): ChangeFile {
  return { path, kind, ...(from && { from }), ...((secret(path) || (from && secret(from))) && { secret: true }) }
}

// -z 时路径可以包含换行和制表符，改名在两种记录里都占两个路径字段。
function readSummary(data: string, history = false) {
  const commits: ChangeCommit[] = [], files: ChangeFile[] = []
  const tokens = data.split('\0')
  let current = files, count = 0
  for (let i = 0; i < tokens.length - 1;) {
    const token = tokens[i++]!.replace(/^\n/u, '')
    if (!token && history) {
      const sha = tokens[i++]!, at = Number(tokens[i++]) * 1000, title = tokens[i++]!.split(/\r?\n/u, 1)[0]!
      current = []
      commits.push({ sha, at, title, files: current })
      count = 0
    } else if (token.startsWith(':')) {
      const status = token.split(' ').at(-1)![0]
      const path = tokens[i++]!
      current.push(status === 'R' ? file(tokens[i++]!, 'renamed', path) : file(path, status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'edited'))
    } else {
      const match = /^(\d+|-)\t(\d+|-)\t/u.exec(token)
      if (!match) throw new Error('读不到增删行数')
      if (token.length === match[0].length) i += 2
      const item = current[count++]!
      if (match[1] !== '-') { item.added = Number(match[1]); item.removed = Number(match[2]) }
    }
  }
  return { files, commits }
}

async function recent(tree: Tree, main: Tree, { startedAt, now }: Project) {
  const since = Math.min(startedAt ?? now, new Date(now).setHours(0, 0, 0, 0))
  if (!tree.head) return []
  const exclude = !tree.main && main.head ? ['^' + main.head] : []
  const data = await tree.git(['log', '--format=%x00%H%x00%ct%x00%B', '--no-show-signature', '--diff-merges=first-parent', ...summary,
    '-30', '--since=@' + Math.floor(since / 1000), tree.head, ...exclude, '--', ...tree.scope])
  return readSummary(data, true).commits
}

async function newData(root: string, path: string) {
  const full = join(root, path)
  if (await realpath(dirname(full)) !== dirname(full)) throw new Error('路径经过符号链接')
  const info = await lstat(full)
  let data: Buffer
  if (info.isSymbolicLink()) data = await readlink(full, { encoding: 'buffer' })
  else {
    if (!info.isFile() || info.size > MAX_TEXT) return
    const input = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const buffer = Buffer.alloc(info.size + 1)
      const { bytesRead } = await input.read(buffer)
      data = buffer.subarray(0, bytesRead)
    } finally { await input.close() }
  }
  return data.length <= MAX_TEXT ? data : undefined
}

function newText(data: Buffer | undefined): ChangeText {
  if (!data) return { state: 'large', hunks: [] }
  if (data.includes(0)) return { state: 'binary', hunks: [] }
  const lines = data.toString().split('\n', maxChangeLines + 2)
  if (!lines.at(-1)) lines.pop()
  return { hunks: lines.length ? [lines.slice(0, maxChangeLines).map((text, i) => ({ kind: 'added', text, now: i + 1 }))] : [],
    ...(lines.length > maxChangeLines && { state: 'cut' }) }
}

async function workingFiles({ git, head, scope }: Tree, ancestor?: string) {
  // 没有首个提交时，用空树作基准，hash-object 不带 -w 不写对象库。
  const base = ancestor ?? head ?? line(await git(['hash-object', '-t', 'tree', '--stdin']))
  const raw = await git(['diff', ...summary, base, '--', ...scope])
  const others = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...scope])
  // 副本里自带版本记录的新文件夹合不回项目，清单里也要列出来。
  const untracked = new Set(others.split('\0').filter(name => name && (ancestor || !name.endsWith('/'))))
  const byPath = new Map(readSummary(raw).files.map(item => [item.path, item]))
  for (const path of untracked) byPath.set(path, file(path, byPath.has(path) ? 'edited' : 'added'))
  const all = [...byPath.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { raw, others, base, untracked, all }
}

const acceptanceHashes = new Map<string, { size: number; mtime: number; ino: number; hash: string }>()

/** 提交前的防误操作仍用 pending。验收只比内容，从开工时的树取未变文件的摘要，
 * 再用磁盘内容覆盖改过的路径。暂存、提交和时间戳都不参与比较。
 * 里面套着的另一个版本库按它自己的内容再算一遍；同一项目的内层工作树是别的活，不算。 */
export async function acceptanceState({ git, id, head, scope, common }: Pick<Tree, 'git' | 'id' | 'head' | 'scope' | 'common'>, start?: string): Promise<{ origin: string; paths: string[]; last: number; stamp: string }> {
  const origin = start ?? head ?? line(await git(['hash-object', '-t', 'tree', '--stdin']))
  const [tree, changed, others] = await Promise.all([
    git(['ls-tree', '-rz', origin, '--', ...scope]),
    git(['diff', ...comparison, '--no-renames', '--name-only', '-z', origin, '--', ...scope]),
    git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...scope]),
  ])
  const files = new Map<string, string>()
  for (const row of tree.split('\0')) {
    if (!row) continue
    const tab = row.indexOf('\t'), [mode, , hash] = row.slice(0, tab).split(' ')
    files.set(row.slice(tab + 1), (mode === '120000' ? 'link:' : '') + hash)
  }
  const paths = [...new Set((changed + others).split('\0').filter(Boolean).map(name => name.replace(/\/$/u, '')))]
  const outside = new Set<string>(), inner: string[] = []
  let last = 0
  for (let i = 0; i < paths.length; i += 16) {
    await Promise.all(paths.slice(i, i + 16).map(async name => {
      try {
        const path = join(id, name)
        const parent = dirname(path)
        const actual = await realpath(parent).catch(error => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
          return ''
        })
        if (actual !== parent) { files.delete(name); return }
        const info = await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        if (!info) {
          files.delete(name)
          last = Math.max(last, (await lstat(parent)).mtimeMs)
          return
        }
        if (info.isDirectory()) {
          if (await worktreeRoot(path) !== path) return
          const run: Git = (args, options) => git(['-C', name, ...args], options)
          const own = await commonDir(run)
          if (own === common) { outside.add(name); return }
          const top = line(await run(['rev-parse', '--verify', 'HEAD']).catch(() => ''))
          const state = await acceptanceState({ git: run, id: path, scope: [], common: own, ...(top && { head: top }) })
          files.set(name, 'repo:' + state.stamp)
          inner.push(...state.paths.map(path => join(name, path)))
          last = Math.max(last, state.last)
          return
        }
        last = Math.max(last, info.mtimeMs)
        const hash = createHash(origin.length === 64 ? 'sha256' : 'sha1')
        if (info.isSymbolicLink()) {
          const target = await readlink(path, 'buffer')
          files.set(name, 'link:' + hash.update('blob ' + target.length + '\0').update(target).digest('hex'))
        } else if (info.isFile()) {
          const cached = acceptanceHashes.get(path)
          if (cached && cached.size === info.size && cached.mtime === info.mtimeMs && cached.ino === info.ino &&
            cached.hash.length === origin.length) {
            files.set(name, cached.hash)
            return
          }
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
          try {
            hash.update('blob ' + info.size + '\0')
            for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
            const digest = hash.digest('hex')
            files.set(name, digest)
            if (acceptanceHashes.size >= 20000) acceptanceHashes.delete(acceptanceHashes.keys().next().value!)
            acceptanceHashes.set(path, { size: info.size, mtime: info.mtimeMs, ino: info.ino, hash: digest })
          } finally { await file.close() }
        }
      } catch {
        // 无法读取的路径也参与比较，恢复可读时重新计算。
        files.set(name, 'unreadable')
        last = Infinity
      }
    }))
  }
  const hash = createHash('sha256')
  for (const name of [...files.keys()].sort()) hash.update(name + '\0' + files.get(name) + '\0')
  return { origin, paths: [...paths.filter(name => !outside.has(name)), ...inner.sort()], last, stamp: hash.digest('hex') }
}

export async function pending(tree: Tree, count = true, ancestor?: string) {
  const { git, scope, id } = tree
  const { raw, others, base, untracked, all } = await workingFiles(tree, ancestor)
  const staged = await git(['diff', ...comparison, '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', base, '--', ...scope])
  const hash = createHash('sha256').update(JSON.stringify([id, scope, tree.branch, tree.head, base])).update(raw).update(staged).update(others)
  let last = 0
  // 目录里可能有数千个新文件。只给会显示的数行，同时限制打开的文件数。
  for (let i = 0; i < all.length; i += 16) {
    const versions = await Promise.all(all.slice(i, i + 16).map(async (item, offset) => {
      const path = join(id, item.path)
      const info = await lstat(item.kind === 'deleted' ? dirname(path) : path, { bigint: true }).catch(() => undefined)
      if (!info) return ''
      last = Math.max(last, Number(info.mtimeMs))
      if (item.kind === 'deleted') return ''
      if (count && i + offset < maxChangeFiles && untracked.has(item.path) && item.kind === 'added') {
        const data = await newData(id, item.path).catch(() => undefined)
        if (data && !data.includes(0)) {
          let lines = data.length && data.at(-1) !== 10 ? 1 : 0
          for (const byte of data) if (byte === 10) lines++
          item.added = lines
          item.removed = 0
        }
      }
      return [info.ino, info.mode, info.size, info.ctimeNs, info.mtimeNs].join(':')
    }))
    hash.update(versions.join('\0') + '\0')
  }
  const changes = { files: all.slice(0, maxChangeFiles), ...(all.length > maxChangeFiles && { total: all.length }), stamp: hash.digest('hex') }
  return { changes, last, base, all }
}

export type Project = { dir: string; home: string; now: number; startedAt?: number; /** 各件事的副本、检查用的临时副本，不在这里列。 */ copies?: { has(id: string): boolean } }

export async function readChanges(project: Project): Promise<ChangesSnapshot> {
  const { main, all } = await trees(project.dir, project.home)
  const views: { place: ChangePlace; last: number }[] = []
  // 多个工作树共用对象库，限制同时启动的 Git 进程，避免刷新时挤占整台机器。
  const queue = all.values()
  const read = async () => {
    for (const tree of queue) {
      try {
        if (project.copies?.has(tree.id) || !await validTree(tree)) continue
        const { last, changes } = await pending(tree)
        const commits = await recent(tree, main, project)
        if (!tree.main && !changes.files.length && !commits.length) continue
        const place: ChangePlace = { id: tree.id, ...(tree.main && { main: true }), ...(tree.branch && { branch: tree.branch }), ...changes, commits }
        views.push({ place, last: Math.max(last, commits[0]?.at ?? 0) })
      } catch (error) {
        // 助手做完会随手删工作树，读到一半没了的那份跳过，不连累整页。
        if (tree.main) throw error
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(all.length, 4) }, read))
  for (const result of results) if (result.status === 'rejected') throw result.reason
  views.sort((a, b) => Number(!!b.place.main) - Number(!!a.place.main) || b.last - a.last || a.place.id.localeCompare(b.place.id))
  return { at: project.now, places: views.map(view => view.place) }
}

function patch(text: string): ChangeText {
  const hunks: ChangeLine[][] = []
  let was = 0, now = 0, count = 0, hunk: ChangeLine[] | undefined
  for (const row of text.split('\n')) {
    if (row.startsWith('Binary files ') || row === 'GIT binary patch') return { state: 'binary', hunks: [] }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(row)
    if (header) {
      was = Number(header[1]); now = Number(header[2])
      hunk = []
      hunks.push(hunk)
    } else if (row.startsWith('diff --git ')) hunk = undefined
    else if (hunk && /^[ +\-]/u.test(row)) {
      if (++count > maxChangeLines) return { state: 'cut', hunks }
      const text = row.slice(1)
      hunk.push(row[0] === '+' ? { kind: 'added', text, now: now++ } : row[0] === '-' ?
        { kind: 'removed', text, was: was++ } : { kind: 'same', text, was: was++, now: now++ })
    }
  }
  return { hunks }
}

export async function changeText(project: Project, id: string, path: string, commit?: string): Promise<ChangeText | null> {
  const { main, all } = await trees(project.dir, project.home)
  const tree = all.find(item => item.id === id)
  if (!tree || project.copies?.has(id) || !await validTree(tree)) return null
  return treeText(tree, main, project, path, commit)
}

export async function treeText(tree: Tree, main: Tree, project: Project, path: string, commit?: string, ancestor?: string): Promise<ChangeText | null> {
  const { id } = tree
  let item: ChangeFile | undefined, args: string[]
  if (commit === undefined) {
    const { all, untracked, base } = await workingFiles(tree, ancestor)
    item = all.slice(0, maxChangeFiles).find(file => file.path === path)
    if (!item) return null
    if (path.endsWith('/')) return { state: 'repo', hunks: [] }
    if (untracked.has(path)) return newText(await newData(id, path))
    args = ['diff', base]
  } else {
    const commits = await recent(tree, main, project)
    item = commits.find(entry => entry.sha === commit)?.files.find(file => file.path === path)
    if (!item) return null
    args = ['show', '--format=', '--no-show-signature', '--diff-merges=first-parent', commit]
  }
  try {
    return patch(await tree.git([...args, ...comparison, '--patch', '--unified=3', '--', ...(item.from ? [item.from] : []), path], { limit: MAX_TEXT }))
  } catch (error) {
    return error instanceof GitError && error.stopped === 'overflow' ? { state: 'large', hunks: [] } : null
  }
}

export async function interrupted(tree: Tree, gitDir: string) {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']
  for (const marker of markers) if (await lstat(join(gitDir, marker)).catch(() => undefined)) return true
  return !!await tree.git(['ls-files', '--unmerged', '-z'])
}

const failed = { state: 'failed' } as const

export const gitFolder = async ({ git }: Tree) => line(await git(['rev-parse', '--absolute-git-dir']))

export async function hasIdentity(git: Git) {
  // 有些机器会拿系统账号和主机名推测身份，不能代替用户设置的姓名和邮箱。
  for (const role of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    try { await git(['-c', 'user.useConfigOnly=true', 'var', role]) } catch (error) {
      if (error instanceof GitError && error.code === 128) return false
      throw error
    }
  }
  return true
}

export async function commit(tree: Tree, selection: string[] | { ancestor: string }, stamp: string, text: string, busy: () => Promise<boolean>, stop?: AbortSignal): Promise<CommitResult> {
  const { git } = tree
  const gitDir = await gitFolder(tree)
  if (!await settleIndex(gitDir, git)) return { state: 'locked' }
  const paths = Array.isArray(selection) ? selection : undefined
  const ancestor = Array.isArray(selection) ? undefined : selection.ancestor
  const current = await pending(tree, false, ancestor)
  if (current.changes.stamp !== stamp) return { state: 'changed' }
  const selected = paths ? current.changes.files.filter(item => paths.includes(item.path)) : []
  if (paths && selected.length !== paths.length) return failed
  // 文件和同名文件夹互换时，新旧两边不能只提交一边。
  const gone = (item: ChangeFile) => item.kind === 'deleted' ? item.path : item.from
  const inside = (a: string, b: string) => a.startsWith(b + '/') || b.startsWith(a + '/')
  const together = paths ? current.all.filter(item => {
    const old = gone(item)
    return old !== undefined && !paths.includes(item.path) && selected.some(one => one.kind !== 'deleted' && inside(one.path, old))
  }).map(item => item.path) : []
  if (together.length) return { state: 'together', paths: together }
  if (await busy()) return { state: 'busy' }
  if (await interrupted(tree, gitDir)) return failed
  const list = (names: string[]) => names.map(name => name + '\0').join('')
  const sources = selected.flatMap(item => item.from ? [item.from] : [])
  const held = await holdIndex(gitDir, tree.head ?? '', paths && [...sources, ...paths])
  if (!held) return { state: 'locked' }
  const { temporary } = held
  try {
    if (!await hasIdentity(git)) return { state: 'identity' }
    if (paths) {
      // 从 HEAD 构造检查脚本和提交共用的快照，检查期间即使工作区再变也不会被重新读取。
      await git(['read-tree', current.base], { index: temporary })
      // 改名前的名字可能又有了新文件。它没被勾上，只记删除，不能把新内容一起带进去。
      await git(['update-index', '--force-remove', '-z', '--stdin'], { index: temporary, input: list(selected.flatMap(item => gone(item) ?? [])) })
      await git(['update-index', '--add', '--remove', '-z', '--stdin'], { index: temporary, input: list(selected.filter(item => item.kind !== 'deleted').map(item => item.path)) })
    } else {
      // 整份副本都要提交。保留手动加入暂存区的忽略文件，检查没过也不动原暂存区。
      await copyIndex(join(gitDir, 'index'), temporary)
      await git(['add', '-A'], { index: temporary, slow: true, stop })
    }
    if ((await pending(tree, false, ancestor)).changes.stamp !== stamp) return { state: 'changed' }
    if (!(await git(['worktree', 'list', '--porcelain', '-z'])).split('\0\0').includes(tree.record)) return { state: 'changed' }
    if (await busy()) return { state: 'busy' }
    const readHead = async () => line(await git(['rev-parse', '--verify', 'HEAD'])
      .catch(() => git(['log', '-1', '--no-show-signature', '--format=%H'])).catch(() => ''))
    let sha: string
    // 暂存后又改回原样时，没有内容可提交，不能去跑一次必定失败的提交。
    const unchanged = line(await git(['write-tree'], { index: temporary })) === line(await git(['rev-parse', (tree.head ?? current.base) + '^{tree}']))
    if (unchanged && paths) return { state: 'empty' }
    try {
      if (unchanged) sha = tree.head!
      else {
        await git(['commit', '-F', '-'], { index: temporary, input: text, stop, spawned: held.note })
        sha = await readHead()
      }
    } catch (error) {
      if (!(error instanceof GitError)) throw error
      // post-commit 也可能卡住。分支已经前进时，不能让用户把同一次改动再提交一遍。
      sha = error.stopped ? await readHead() : ''
      if (!sha || sha === tree.head) {
        if (stop?.aborted) return failed
        if (error.stopped === 'timeout') return { state: 'refused', detail: '提交前检查超过 5 分钟还没跑完，已停止检查。' }
        if (error.code === 1) return { state: 'refused', detail: (error.message || error.output.trim()).slice(-2000) || '检查没有写明原因。' }
        throw error
      }
    }
    // 检查脚本可能格式化后重新暂存。只用最终提交同步勾选路径，免得下一次提交把它们退回去。
    try {
      await publishIndex(gitDir, temporary, git, paths && [...sources, ...paths])
    } catch {
      // 提交已经写入分支，不能误报失败让用户再提交一次。
    }
    return { state: 'ok', sha }
  } finally { await held.release() }
}

export async function commitChanges(project: Project, id: string, paths: string[], stamp: string, text: string,
  busy: (nested: readonly string[]) => Promise<boolean>, stop?: AbortSignal): Promise<CommitResult> {
  if (!text.trim() || text.length > maxCommitText || !paths.length || paths.length > maxChangeFiles) return failed
  const { all } = await trees(project.dir, project.home)
  const tree = all.find(item => item.id === id)
  if (!tree || project.copies?.has(id) || !await validTree(tree) || writing.has(tree.common)) return failed
  writing.add(tree.common)
  try {
    const nested: string[] = []
    for (const child of all) if (child.id.startsWith(id + '/') && await validTree(child)) nested.push(child.id)
    return await commit(tree, paths, stamp, text.trim(), () => busy(nested), stop)
  } finally { writing.delete(tree.common) }
}
