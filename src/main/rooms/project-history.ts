import { execFile } from 'node:child_process'
import { hash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { writeFileAtomic } from '../../shared/atomic-write/index.ts'
import type { RoomChanges, UndoPlan, UndoResult } from '../../shared/rooms.ts'
import { uuid } from '../chat-cli.ts'
import { projectFiles, type Change, type Snapshot, type Version } from './project-files.ts'
import { privateFile } from './store.ts'

interface Saved {
  dir: string
  identity: string
  at: number
  changes: Change[]
}
export interface Work {
  id: string
  dir: string
  before?: Snapshot
  reason?: string
}

const run = promisify(execFile)
const expired = '保存的文件已过期或找不到了'
const moved = '项目文件夹换过了'
const days = 14 * 86400_000
const reason = (error: unknown) => error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message) ? error.message : '没有存好项目文件'
const same = (one: Version | null, two: Version | null) => one?.[0] === two?.[0] && one?.[1] === two?.[1]
function ignored(snapshot: Snapshot) {
  const excludes = new Set(snapshot.ignored)
  return (path: string) => {
    if (!excludes.size) return false
    while (path !== '.' && path !== '/') {
      if (excludes.has(hash('sha256', path))) return true
      path = dirname(path)
    }
    return false
  }
}

function difference(before: Snapshot, after: Snapshot) {
  if (before.identity !== after.identity) throw Error(moved)
  const a = new Map(before.files), b = new Map(after.files)
  const wasIgnored = ignored(before), nowIgnored = ignored(after)
  const changes: Change[] = []
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(path) ?? null, to = b.get(path) ?? null
    if (same(from, to) || !from && wasIgnored(path) || !to && nowIgnored(path)) continue
    changes.push([path, from, to])
  }
  return changes
}

function eligible(saved: Saved, current: Snapshot) {
  if (saved.identity !== current.identity) throw Error(moved)
  const now = new Map(current.files), excluded = ignored(current)
  return saved.changes.filter(([path, , end]) => {
    if (excluded(path) || !same(end, now.get(path) ?? null)) return false
    // 原来删除的文件，父目录现在可能是一个链接。
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      if (parent === '/' || now.has(parent)) return false
    }
    return true
  })
}

export class ProjectHistory {
  private active = new Set<string>()
  private readers = new Map<string, number>()
  private async using<T>(id: string, action: () => Promise<T>) {
    this.readers.set(id, (this.readers.get(id) ?? 0) + 1)
    try { return await action() } finally {
      const left = this.readers.get(id)! - 1
      if (left) this.readers.set(id, left)
      else this.readers.delete(id)
    }
  }
  private slow = new Map<string, number>()
  private confirmation?: { token: string; id: string; paths: Set<string> }
  constructor(private root: string, private now: () => number) {}
  private repo(id: string) {
    if (!uuid(id)) throw Error(expired)
    return join(this.root, id)
  }

  // 按系统报告的已分配磁盘块计，共享的克隆也保守地计入。
  private async usage(ids: string[]) {
    const sizes = new Map<string, number>()
    if (!ids.length) return sizes
    const result = await run('/usr/bin/du', ['-sk', ...ids], { cwd: this.root }).catch(() => null)
    for (const line of result?.stdout.trim().split('\n') ?? []) {
      const [size, id] = line.split(/\s+/u)
      if (id) sizes.set(id, Number(size) * 1024)
    }
    return sizes
  }
  async clean() {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    const saved = await Promise.all(entries.filter(d => d.isDirectory() && uuid(d.name)).map(async d => {
      const repo = this.repo(d.name)
      // 解包时目录时间会变，已收工的记录按清单写入时间排序。
      const stamp = await lstat(join(repo, 'changes.json')).catch(() => lstat(repo).catch(() => null))
      return { id: d.name, time: stamp?.mtimeMs ?? 0 }
    }))
    const sizes = await this.usage(saved.map(s => s.id))
    let total = 0, count = saved.length
    for (const bytes of sizes.values()) total += bytes
    for (const { id, time } of saved.sort((a, b) => a.time - b.time)) {
      if (this.active.has(id) || this.readers.has(id)) continue
      if (time + days > this.now() && count <= 50 && total <= 2 * 1024 ** 3) break
      await this.drop(id)
      total -= sizes.get(id) ?? 0
      count--
    }
  }
  private async drop(id: string) {
    await rm(this.repo(id), { recursive: true, force: true }).catch(() => {})
  }
  async begin(dir: string): Promise<Work> {
    const id = randomUUID(), repo = this.repo(id)
    try {
      dir = await realpath(dir)
      if ((this.slow.get(dir) ?? 0) > this.now()) throw Error('上次保存超过了 5 秒')
      const marker = await lstat(join(dir, '.git')).catch(() => null)
      if (!marker?.isDirectory() && !marker?.isFile()) throw Error('这个文件夹没有独立的项目记录')
      if (this.root === dir || this.root.startsWith(dir + '/')) throw Error('项目包含监控台的数据目录')
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      const root = await realpath(this.root)
      if (root !== this.root) throw Error('保存位置换过了')
      this.active.add(id)
      const before = await projectFiles(dir, repo, 'before')
      return { dir, id, before }
    } catch (error) {
      const message = reason(error)
      if (message.includes('超过了 5 秒')) this.slow.set(dir, this.now() + 3600_000)
      if (this.active.delete(id)) void this.drop(id)
      return { id, dir, reason: message }
    }
  }
  private async save(id: string, saved: Saved) {
    await writeFileAtomic(join(this.repo(id), 'changes.json'), JSON.stringify(saved), privateFile)
  }
  // 这里只比对，不写收工版本。检查和修复产生的文件仍从同一份开工记录算起。
  async changed(work: Work) {
    if (!work.before) return work.reason!
    try {
      const current = await projectFiles(work.dir, this.repo(work.id), 'preview')
      return difference(work.before, current).length > 0
    } catch (error) { return reason(error) }
  }
  async finish(work: Work): Promise<RoomChanges | undefined> {
    const { id, dir, before } = work
    if (!before) return { id, count: 0, reason: work.reason! }
    let kept = false
    try {
      const after = await projectFiles(dir, this.repo(id), 'after')
      const changes = difference(before, after)
      const nested = new Set([...before.nested, ...after.nested]).size
      if (!changes.length) return nested ? { id, count: 0, nested } : undefined
      const saved: Saved = { dir, identity: before.identity, changes, at: this.now() }
      await this.save(id, saved)
      kept = true
      return { id, count: changes.length, nested, committed: !!after.head && before.head !== after.head }
    } catch (error) {
      return { id, count: 0, reason: reason(error) }
    } finally {
      this.active.delete(id)
      if (!kept) void this.drop(id)
      else void this.clean()
    }
  }
  private async load(dir: string, id: string): Promise<Saved> {
    const repo = this.repo(id)
    if (await realpath(repo).catch(() => '') !== repo) throw Error(expired)
    const saved: Saved = JSON.parse(await readFile(join(repo, 'changes.json'), 'utf8'))
    if (saved.dir !== await realpath(dir)) throw Error(moved)
    if (saved.at + days <= this.now()) throw Error(expired)
    return saved
  }
  async files(dir: string, id: string) {
    return this.using(id, () => this.load(dir, id).then(saved => saved.changes.map(([name]) => name), () => null))
  }
  async preview(dir: string, summary: RoomChanges): Promise<UndoPlan> {
    return this.using(summary.id, () => this.plan(dir, summary))
  }
  private async plan(dir: string, summary: RoomChanges): Promise<UndoPlan> {
    const { id } = summary
    try {
      const saved = await this.load(dir, id)
      const current = await projectFiles(saved.dir, this.repo(id), 'preview')
      const paths = new Set(eligible(saved, current).map(([path]) => path))
      const skipped = saved.changes.map(([path]) => path).filter(path => !paths.has(path))
      const token = randomUUID()
      this.confirmation = { token, id, paths }
      return { files: [...paths], skipped, token, committed: !!summary.committed }
    } catch (error) {
      return { files: [], skipped: [], reason: reason(error) }
    }
  }
  async undo(dir: string, id: string, token: string): Promise<UndoResult & { changes?: RoomChanges }> {
    return this.using(id, () => this.apply(dir, id, token))
  }
  private async apply(dir: string, id: string, token: string): Promise<UndoResult & { changes?: RoomChanges }> {
    const plan = this.confirmation
    if (plan?.token !== token || plan.id !== id) return { count: 0, skipped: [], reason: '请重新核对文件' }
    delete this.confirmation
    try {
      const saved = await this.load(dir, id)
      dir = saved.dir
      const work = await this.begin(dir)
      if (!work.before) throw Error(work.reason)
      let kept = false
      try {
        const changes = eligible(saved, work.before).filter(([name]) => plan.paths.has(name))
        const skipped = new Set(saved.changes.map(([name]) => name))
        if (!changes.length) return { count: 0, skipped: [...skipped] }
        // 先存好反向记录。撤销的比对依据只能是实际写入的版本，不能混进之后别人改的内容。
        const reverse: Saved = { dir, identity: saved.identity, at: this.now(),
          changes: changes.map(([path, from, to]) => [path, to, from]) }
        await this.save(work.id, reverse)
        kept = true
        const applied = await projectFiles(dir, this.repo(id), 'restore', { identity: saved.identity, changes })
        for (const path of applied) skipped.delete(path)
        kept = applied.length > 0
        if (!kept) return { count: 0, skipped: [...skipped] }
        if (applied.length !== changes.length) {
          reverse.changes = reverse.changes.filter(([path]) => !skipped.has(path))
          await this.save(work.id, reverse)
        }
        return { count: applied.length, skipped: [...skipped], changes: { id: work.id, count: applied.length, nested: work.before.nested.length } }
      } finally {
        this.active.delete(work.id)
        if (!kept) void this.drop(work.id)
        else void this.clean()
      }
    } catch (error) {
      return { count: 0, skipped: [], reason: reason(error) }
    }
  }
}
