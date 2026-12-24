import { createHash } from 'node:crypto'
import { constants, createReadStream, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rmdir, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { text } from 'node:stream/consumers'
import type { LeftFile } from '../shared/changes.ts'
import { commands, environment, line, secret, worktreeRoot, type Tree } from './changes.ts'

/** 能重新装出来、跑出来的，不算成果。dist、build 这类可能就是要交的东西，不算在里面。 */
const regenerable = new Set(['node_modules', 'bower_components', '__pycache__', '.gradle', '.pnpm-store', '.next', '.nuxt', '.turbo', '.parcel-cache',
  '.nyc_output', '.eslintcache', '.stylelintcache', '.DS_Store', '.tox', 'htmlcov', '.dart_tool'])
/** 这两个名字也可能是手写的源码或资料，里面有工具留下的标志才算。 */
const marked: Readonly<Record<string, readonly string[]>> = {
  coverage: ['lcov.info', 'coverage-final.json', 'clover.xml', 'lcov-report'],
  Pods: ['Manifest.lock'],
}
/** 覆盖率工具（vitest、jest、nyc 和 genhtml）放在 coverage 里的固定文件。同一层里别的都可能是手写的，照常算。 */
const coverageParts = new Set([...marked.coverage!, 'coverage-summary.json', 'cobertura-coverage.xml',
  'base.css', 'block-navigation.js', 'prettify.css', 'prettify.js', 'sorter.js', 'sort-arrow-sprite.png', 'favicon.png', 'bundle.js', 'spa.css',
  'gcov.css', 'amber.png', 'emerald.png', 'glass.png', 'ruby.png', 'snow.png', 'updown.png'])
/** 跑到一半的数据，工具只放在自己的临时文件夹里。别处叫这个名字的可能是手写的。 */
const halfway = /(?:^|\/)\.?tmp\/coverage-[\d-]+\.json$/u
/** 报告网页跟着源码起名，光看名字和手写的分不开，要看开头。 */
const reportPage = /<title>(?:Code coverage report for |LCOV - )|<link rel="stylesheet" href="spa\.css"/u
const ofCoverage = async (path: string, inside: readonly string[]) => inside.includes('lcov-report') || coverageParts.has(basename(path)) ||
  halfway.test(path) || path.endsWith('.html') && reportPage.test(await text(createReadStream(path, { end: 1023 })).catch(() => ''))
async function generated(root: string, path: string) {
  const parts = path.split('/')
  if (parts.some(part => regenerable.has(part) || part.endsWith('.tsbuildinfo'))) return true
  for (const [i, part] of parts.entries()) for (const sign of Object.hasOwn(marked, part) ? marked[part]! : []) {
    if (!await lstat(join(root, ...parts.slice(0, i + 1), sign)).catch(() => undefined)) continue
    if (part !== 'coverage' || await ofCoverage(join(root, path), parts.slice(i + 1))) return true
    break
  }
  return false
}
/** 文件夹里有没有不是工具生成的文件。读不了的算有。 */
async function written(root: string, path: string): Promise<boolean> {
  const items = await readdir(join(root, path), { withFileTypes: true }).catch(() => undefined)
  if (!items) return true
  for (const item of items) {
    const next = join(path, item.name)
    if (item.isDirectory() ? await written(root, next) : !await generated(root, next)) return true
  }
  return false
}
/** Python 虚拟环境自己的东西。同一层里别的都可能是手写的，照常算。 */
const venvParts = new Set(['pyvenv.cfg', 'bin', 'lib', 'lib64', 'include', 'share', 'CACHEDIR.TAG'])
/** 建虚拟环境的工具还会放一个空的锁，和一份把整个目录都忽略掉的 .gitignore。 */
const ofVenv = async (folder: string, name: string) => venvParts.has(name) ||
  (name === '.lock' || name === '.gitignore') && (await readFile(join(folder, name), 'utf8').catch(() => '读不了')).split('\n').every(row => !row || row.startsWith('#') || row === '*')
/** 带着缓存标记、又认得出是哪种工具的缓存。认不出的可能混着手写的文件，要写明不带。 */
const knownCache = (path: string, children: readonly string[]) => /^\.[\w.-]*cache$/u.test(basename(path)) || children.includes('.rustc_info.json')
/** 助手的权限、钩子和外接工具设置。带进项目就会生效，看改动里又看不到，不能悄悄带。 */
const settings = (path: string) => /(?:^|\/)(?:\.(?:claude|codex|gemini|agents?|antigravity)(?:\/|$)|\.mcp\.json$)/iu.test(path)
const maxCarryFiles = 5000
const maxCarryBytes = 1024 ** 3

/** within 是装着它的、整个被忽略的那一层文件夹。 */
type Loose = { path: string; info: Stats; within?: string; gone?: true; changed?: true }
const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0
export const markOf = (files: readonly unknown[]) => files.length ? createHash('sha256').update(JSON.stringify(files)).digest('hex') : ''
const version = ({ path, info }: Loose) => [path, info.size, info.mtimeMs]

type Place = Pick<Tree, 'id' | 'git'>

/** 同一个被忽略的文件夹里超过这么多条就合成一行，构建产出常有几十上百个。 */
const maxAlone = 5
const folded = <T extends { path: string; within?: string | undefined }>(files: readonly T[]): T[] =>
  [...Map.groupBy(files, file => file.within ?? file.path)].flatMap(([within, items]) => items.length > maxAlone ? [{ ...items[0]!, path: `${within} 里的 ${items.length} 个文件` }] : items)

/** 助手让 Git 别看的文件，改了也不报。去掉这种标记再看改动，只动副本自己的暂存区。 */
export async function unhide({ id, git }: Place) {
  const skipped: string[] = [], assumed: string[] = []
  for (const row of (await git(['ls-files', '-v', '-z'], { limit: 256 * 1024 ** 2 })).split('\0')) {
    const [tag, path] = [row[0], row.slice(2)]
    // 项目只取出一部分文件时，没取出来的也带这个标记，去掉就成了删除。
    if ((tag === 'S' || tag === 's') && await lstat(join(id, path)).catch(() => undefined)) skipped.push(path)
    if (tag && /[a-z]/u.test(tag)) assumed.push(path)
  }
  for (const [flag, paths] of [['--no-skip-worktree', skipped], ['--no-assume-unchanged', assumed]] as const) {
    if (paths.length) await git(['update-index', flag, '-z', '--stdin'], { input: paths.join('\0') + '\0' })
  }
}

/** 登记成子模块、又没有取出来的文件夹，里面却有文件：Git 当它是空的，写在里面的东西哪儿都不显示。 */
export async function hollowModules({ id, git }: Place) {
  const found: string[] = []
  for (const row of (await git(['ls-files', '-s', '-z'], { limit: 256 * 1024 ** 2 })).split('\0')) {
    if (!row.startsWith('160000 ')) continue
    const path = row.slice(row.indexOf('\t') + 1), full = join(id, path)
    // 换成了链接或普通文件的，Git 会报。
    if ((await lstat(full).catch(() => undefined))?.isDirectory() && await worktreeRoot(full) !== full && await written(id, path)) found.push(path)
  }
  return found
}

/** 一个仓库里自己留着的版本：各分支、现在停着的提交、stash 里存着的每一份。从来源取来的不算。 */
async function points({ git }: Place) {
  const texts = await Promise.all([git(['for-each-ref', '--format=%(objectname)', 'refs/heads']), git(['rev-parse', '-q', '--verify', 'HEAD']).catch(() => ''),
    git(['rev-parse', '-q', '--verify', 'refs/stash']).then(() => git(['log', '-g', '--no-show-signature', '--format=%H', 'refs/stash']), () => '')])
  return new Set(texts.join('\n').split('\n').filter(Boolean))
}

/** 随项目依赖一起克隆来的仓库有没有动过：留着的版本和没提交的内容，项目那份里都有才算没动。 */
async function untouched(mine: Place, theirs: Place) {
  const known = await points(theirs)
  for (const tip of await points(mine)) {
    if (known.has(tip) || !await mine.git(['rev-list', '-n', '1', tip, '--not', '--remotes'])) continue
    if (await theirs.git(['rev-list', '-n', '1', tip, '--not', 'HEAD', '--all']).catch(() => '项目那份里没有')) return false
  }
  await unhide(mine)
  const { files, unread } = await looseFiles(mine, true)
  if (unread.length) return false
  for (const { path, info } of files) {
    const to = join(theirs.id, path), other = await lstat(to).catch(() => undefined)
    if (!other || !await same(join(mine.id, path), info, to, other)) return false
  }
  return true
}

/**
 * 副本里自带版本记录的文件夹，依赖和缓存目录里的、套在子模块里的也要找出来：里面的提交别处没有，丢了找不回来。
 * 没改过、或只换到来源仓库已有版本的子模块不算，项目按登记的编号就能取回同样的内容；依赖目录里跟着项目一起克隆来、没动过的也不算。
 */
async function repositories(copy: Tree, root: string, ancestor: string, home: string) {
  const env = await environment(home), found: string[] = []
  type Parent = Place & { commit: string }
  async function own(path: string, here: Place, parent: Parent) {
    const theirs = join(root, path)
    if (await generated(copy.id, path) && await worktreeRoot(theirs) === theirs) return !await untouched(here, { id: theirs, git: commands(theirs, env) })
    const [mode, , hash] = (await parent.git(['ls-tree', '-z', parent.commit, '--', relative(parent.id, here.id)]).catch(() => '')).split(/[ \t]/u)
    if (mode !== '160000') return true
    await unhide(here)
    const status = await here.git(['status', '--porcelain', '-z', '--no-renames', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=none'], { slow: true })
    // 归 Git 管的、没忽略的改动一律算数，不看名字像不像缓存。
    for (const row of status.split('\0')) if (row) {
      const name = row.slice(3).replace(/\/$/u, '')
      if (!row.startsWith('!! ') || !await generated(here.id, name) && (!row.endsWith('/') || await written(here.id, name))) return true
    }
    // 换到来源仓库里已有的版本，项目照样取得回；只在本地的提交和 stash 取不回。标签分不清是本地的还是取来的，不看。
    return !!await here.git(['rev-list', '-n', '1', 'HEAD', '--exclude=refs/tags/*', '--all', '--not', '--remotes', hash!]).catch(() => '读不出来')
  }
  async function look({ path, parent }: { path: string; parent: Parent }) {
    const folder = join(copy.id, path), children = await readdir(folder, { withFileTypes: true }).catch(error => {
      // 读不了的文件夹交给 Git 判断：被忽略的列进名单，没忽略的提交时会报错。
      if (error.code === 'EACCES') return []
      throw error
    })
    if (path && children.some(child => child.name === '.git') && await worktreeRoot(folder) === folder) {
      const here = { id: folder, git: commands(folder, env) }
      if (await own(path, here, parent)) { found.push(path + '/'); return [] }
      parent = { ...here, commit: 'HEAD' }
    }
    if (parent.id === folder) found.push(...(await hollowModules(parent)).map(name => join(path, name) + '/'))
    return children.filter(child => child.isDirectory() && child.name !== '.git').map(child => ({ path: join(path, child.name), parent }))
  }
  // 依赖目录里可能有几万个文件夹，一层一层分批看，限制同时打开的个数。
  for (let level = [{ path: '', parent: { id: copy.id, git: copy.git, commit: ancestor } as Parent }]; level.length;) {
    const next: typeof level = []
    for (let i = 0; i < level.length; i += 32) for (const places of await Promise.all(level.slice(i, i + 32).map(look))) next.push(...places)
    level = next
  }
  return found.sort()
}

/** 副本里没入库的文件，不含能重新生成的目录和自带版本记录的文件夹。all 是连改过还没提交的也算上。 */
async function looseFiles(copy: Place, all = false) {
  const files: Loose[] = [], unread: string[] = [], caches: string[] = []
  async function add(path: string, ignored: boolean, within?: string) {
    const name = path.replace(/\/$/u, ''), full = join(copy.id, name)
    if (ignored && await generated(copy.id, name)) return
    const info = await lstat(full).catch(error => {
      if (!all || error.code !== 'ENOENT') throw error
    })
    if (!info) return
    if (info.isFile() || info.isSymbolicLink()) files.push({ path: name, info, ...(within && { within }) })
    if (!info.isDirectory()) return
    const children = await readdir(full).catch(() => undefined)
    if (!children) { unread.push(path); return }
    // 自带版本记录的文件夹由 repositories 列，这里不拆开。
    if (children.includes('.git') && await worktreeRoot(full) === full) return
    const venv = children.includes('pyvenv.cfg')
    if (!venv && children.includes('CACHEDIR.TAG')) {
      if (!knownCache(name, children)) caches.push(name)
      return
    }
    for (const child of children) if (!venv || !await ofVenv(full, child)) await add(join(name, child), ignored, within ?? name + '/')
  }
  const status = await copy.git(['status', '--porcelain', '-z', '--no-renames', '--ignored=matching', '--untracked-files=all'], { slow: true })
  for (const row of status.split('\0')) if (all ? row : row.startsWith('!! ')) await add(row.slice(3), row.startsWith('!! '))
  return { files: files.sort(byPath), unread: unread.sort(), caches: caches.sort() }
}

/** 磁盘不分大小写时，两种写法是同一个文件。 */
export const sameCase = (path: string) => path.normalize('NFC').toLowerCase()
export const foldsCase = async ({ git }: Pick<Place, 'git'>) => line(await git(['config', '--type=bool', 'core.ignorecase']).catch(() => '')) === 'true'

/** 从版本里拿掉的路径。磁盘不分大小写时，提交里的写法和磁盘上的可能不同，按同一个文件认。 */
class Dropped {
  private readonly paths: ReadonlySet<string>
  private constructor(paths: ReadonlySet<string>, private readonly key: (path: string) => string) { this.paths = new Set([...paths].map(key)) }
  static async of(copy: Place, paths: ReadonlySet<string>) {
    return new Dropped(paths, await foldsCase(copy) ? sameCase : path => path)
  }
  has(path: string) { return this.paths.has(this.key(path)) }
  /** 是不是每一个都在 files 里了。 */
  within(files: readonly Loose[]) {
    const known = new Set(files.map(file => this.key(file.path)))
    return [...this.paths].every(path => known.has(path))
  }
}

/** 当成缓存不带的文件夹里，除了标记和会放回项目的，还有没有别的文件。有就返回这一层现在的样子。 */
async function cached(copy: Place, path: string, dropped: Dropped) {
  const more = async (at: string): Promise<boolean> => {
    for (const item of await readdir(join(copy.id, at), { withFileTypes: true })) {
      const next = join(at, item.name)
      if (item.isDirectory() ? await more(next) : item.name !== 'CACHEDIR.TAG' && !dropped.has(next)) return true
    }
    return false
  }
  if (!await more(path)) return
  return Promise.all((await readdir(join(copy.id, path))).sort().map(async name => version({ path: name, info: await lstat(join(copy.id, path, name)) })))
}

/** 要从项目里删掉、副本里还留着的。它们原来归版本管，就算在依赖或缓存目录里也不能不声不响地没了。 */
async function stranded(copy: Tree, dropped: Dropped, found: readonly Loose[]) {
  const known = new Set(found.map(file => file.path)), files: Loose[] = []
  if (dropped.within(found)) return files
  const others = await copy.git(['ls-files', '--others', '-z'], { slow: true, limit: 256 * 1024 ** 2 })
  for (const path of others.split('\0')) if (dropped.has(path) && !known.has(path)) files.push({ path, info: await lstat(join(copy.id, path)) })
  return files
}

async function same(from: string, info: Stats, to: string, other: Stats) {
  if (info.isSymbolicLink()) return other.isSymbolicLink() && await readlink(from) === await readlink(to)
  if (!other.isFile() || info.size !== other.size) return false
  const digest = async (path: string) => {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex')
  }
  const [a, b] = await Promise.all([digest(from), digest(to)])
  return a === b
}

/** 项目里这个位置放不放得下：往上找到的第一层必须是真文件夹，不顺着链接写到别处。 */
async function vacant(root: string, path: string) {
  for (let parent = dirname(join(root, path)); ; parent = dirname(parent)) {
    const info = await lstat(parent).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info) return info.isDirectory() && await realpath(parent) === parent
  }
}

export type Leftovers = { repos: string[]; carry: Loose[]; left: LeftFile[]; mark: string }

/**
 * 逐个对照项目里的同一位置：carry 能直接复制过去；left 带不过去，要总指挥定。
 * paths 是从版本里拿掉的路径。合回时会把它们从项目里删掉：项目里现在有也留不住，内容一样也要重新带过去，改过的记下 changed。
 * merging 为 false 是只核对、不合回，项目那份不会动。
 */
export async function leftovers(copy: Tree, root: string, ancestor: string, home: string, paths: ReadonlySet<string>, merging = true): Promise<Leftovers> {
  const dropped = await Dropped.of(copy, paths)
  const repos = await repositories(copy, root, ancestor, home), { files, unread, caches } = await looseFiles(copy)
  files.push(...await stranded(copy, dropped, files))
  const carry: Loose[] = [], left: (LeftFile & Pick<Loose, 'within'>)[] = unread.map(path => ({ path, why: 'failed' })), marks: unknown[] = [...unread]
  for (const path of caches) {
    const now = await cached(copy, path, dropped).catch(() => [])
    if (now) { left.push({ path: path + '/', why: 'cache' }); marks.push(['cache', path, now]) }
  }
  let bytes = 0, count = 0
  for (const file of files) {
    const from = join(copy.id, file.path), to = join(root, file.path)
    let why: LeftFile['why'] | undefined, gone: true | undefined, changed = false
    try {
      const other = await lstat(to).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      })
      const kept = !!other && await same(from, file.info, to, other)
      if (merging && other && dropped.has(file.path)) gone = true
      changed = !!gone && !kept
      if (kept && !gone) continue
      // 项目里本来就有的同一份，放回去不算新带进来的密钥或设置。
      if (!kept && secret(file.path)) why = 'secret'
      else if (!kept && settings(file.path)) why = 'settings'
      // 指回副本里的链接，副本一删就断了。
      else if (file.info.isSymbolicLink() && (await readlink(from)).startsWith(copy.id + '/')) why = 'failed'
      else if ((other && !gone) || !await vacant(root, file.path)) why = 'differs'
      else if (!gone && (count >= maxCarryFiles || bytes + file.info.size > maxCarryBytes)) why = 'large'
    } catch { why = 'failed' }
    if (!why) {
      if (!gone) { bytes += file.info.size; count++ }
      carry.push({ ...file, ...(gone && { gone }), ...(changed && { changed }) })
    } else {
      left.push({ path: file.path, why, ...(gone ? { gone } : file.within && { within: file.within }) })
      marks.push([why, ...version(file), ...(gone ? ['gone'] : [])])
    }
  }
  const order = ['secret', 'settings', 'failed', 'large', 'differs', 'cache']
  // 密钥、设置和读不了的要一个个看，不合并。
  const many = new Set<LeftFile['why']>(['differs', 'large'])
  const rows = [...left.filter(file => !many.has(file.why)), ...[...many].flatMap(why => folded(left.filter(file => file.why === why)))]
  rows.sort((a, b) => order.indexOf(a.why) - order.indexOf(b.why) || byPath(a, b))
  return { repos, carry, left: rows.map(({ within: _, ...file }) => file), mark: markOf(marks) }
}

/** 「不要了」会一起丢掉的：项目里没有同样内容的文件，加上自带版本记录的文件夹。 */
export function losing({ repos, carry, left, mark }: Leftovers) {
  const paths = [...repos, ...[...left.map(file => file.path), ...folded(carry).map(file => file.path)].sort()]
  return { paths, mark: markOf(paths.length ? [repos, carry.map(version), mark] : []) }
}

/** 只新建，不覆盖。undo 收回这一次新建的；复制后又被人改过的不动。 */
export async function carryOver(files: readonly Loose[], copy: string, root: string) {
  const failed: LeftFile[] = [], made: { path: string; info: Stats }[] = [], folders: string[] = []
  for (const { path, info } of files) {
    const from = join(copy, path), to = join(root, path)
    try {
      let parent = root
      for (const part of path.split('/').slice(0, -1)) {
        parent = join(parent, part)
        await mkdir(parent).then(() => folders.push(parent), error => {
          if (error.code !== 'EEXIST') throw error
        })
        if (await realpath(parent) !== parent) throw new Error('路径经过符号链接')
      }
      if (info.isSymbolicLink()) await symlink(await readlink(from), to)
      else await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      made.push({ path: to, info: await lstat(to) })
    } catch { failed.push({ path, why: 'failed' }) }
  }
  const undo = async () => {
    for (const { path, info } of made) {
      const now = await lstat(path).catch(() => undefined)
      if (now && now.ino === info.ino && now.size === info.size && now.mtimeMs === info.mtimeMs) await unlink(path).catch(() => {})
    }
    for (const folder of folders.reverse()) await rmdir(folder).catch(() => {})
  }
  return { failed, undo }
}
