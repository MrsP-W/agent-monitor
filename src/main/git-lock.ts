import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, open, readFile, rename, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

/**
 * 提交时占住 Git 自己认可的暂存区锁。锁里写着是监控台的哪个进程占的、要提交哪些文件，
 * 崩溃或断电留下的，下次提交前认得出是自己的才收拾；别人的锁一律不碰。
 */

type Owner = { pid: number; started: string }
interface Held {
  by: 'agent-monitor'
  /** 监控台自己，和它为提交检查另起的进程：监控台没了，检查可能还在跑。 */
  owners: Owner[]
  /** 占锁时的版本。后来变了，说明那次提交其实成功了。 */
  head: string
  /** 要提交的文件，没写就是全部。 */
  paths?: string[]
  temporary: string
}
type Run = (args: string[], options?: { index?: string; input?: string }) => Promise<string>

/** 进程的启动时间，编号被别的进程用上时分得出来。已经没了是空串，查不出来是 undefined。 */
const startedAt = (pid: number) => promisify(execFile)('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { env: { LC_ALL: 'C' }, timeout: 1500 })
  .then(({ stdout }) => stdout.trim(), error => error.code === 1 ? '' : undefined)

const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }
const leftovers = (gitDir: string, temporary: string) => Promise.all(['', '.lock', '.index', '.index.lock', '.owner']
  .map(suffix => unlink(join(gitDir, temporary + suffix)).catch(() => {})))

/** Git 靠暂存区文件自己的修改时间，认出同一秒内又改过的文件。复制时要把时间一起带上，取整秒宁早勿晚。 */
export async function copyIndex(from: string, to: string) {
  const { mtimeMs } = await lstat(from)
  await copyFile(from, to)
  await utimes(to, Math.floor(mtimeMs / 1000), Math.floor(mtimeMs / 1000))
}

/** 锁被占着就返回 undefined。取得之前绝不清理它。 */
export async function holdIndex(gitDir: string, head: string, paths?: string[]) {
  const lock = join(gitDir, 'index.lock'), temporary = 'monitor-' + randomUUID()
  const held: Held = { by: 'agent-monitor', owners: [{ pid: process.pid, started: await startedAt(process.pid) ?? '' }], head, ...(paths && { paths }), temporary }
  const handle = await open(lock, 'wx', 0o600).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (!handle) return
  let noting = Promise.resolve()
  const release = async () => {
    await noting
    await leftovers(gitDir, temporary)
    await unlink(lock).catch(() => {})
  }
  try { await handle.writeFile(JSON.stringify(held)) } catch (error) { await release(); throw error } finally { await handle.close() }
  return {
    temporary: join(gitDir, temporary),
    /** 记下提交检查的进程。 */
    note(pid: number) {
      noting = (async () => {
        const started = await startedAt(pid)
        if (!started) return
        held.owners.push({ pid, started })
        const next = join(gitDir, temporary + '.owner')
        await writeFile(next, JSON.stringify(held), { mode: 0o600 })
        await rename(next, lock)
      })().catch(() => {})
    },
    release,
  }
}

function parse(text: string): Held | undefined {
  try {
    const held = JSON.parse(text) as Held
    if (held.by === 'agent-monitor' && /^monitor-[\da-f-]{36}$/u.test(held.temporary) && typeof held.head === 'string' && Array.isArray(held.owners) &&
      held.owners.length && held.owners.every(owner => Number.isSafeInteger(owner.pid) && typeof owner.started === 'string') &&
      (held.paths === undefined || Array.isArray(held.paths) && held.paths.every(path => typeof path === 'string'))) return held
  } catch { /* 不是监控台写的。 */ }
}

/** 从现在的暂存区做一份副本，照现在的版本更新这些文件（没写就是全部），再整个换上去。调用时必须占着锁。 */
export async function publishIndex(gitDir: string, temporary: string, git: Run, paths?: string[]) {
  const index = join(gitDir, 'index'), next = temporary + '.index'
  const copied = await copyIndex(index, next).then(() => true, missing)
  if (!copied) await git(['read-tree', '--empty'], { index: next })
  if (paths) await git(['reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], { index: next, input: paths.map(path => path + '\0').join('') })
  else {
    await git(['read-tree', 'HEAD'], { index: next })
    // 刚读进来的暂存区不带文件时间，下一次查看会补写它，刚看过的清单就被当成又变了。
    await git(['update-index', '-q', '--refresh'], { index: next }).catch(() => {})
  }
  await rename(next, index)
}

/** 能不能占锁。监控台以前留下、当时的进程都不在了的，先让暂存区跟上已经成功的提交，再放开。 */
export async function settleIndex(gitDir: string, git: Run) {
  const lock = join(gitDir, 'index.lock')
  const info = await lstat(lock).catch(missing)
  if (!info) return true
  const held = info.isFile() ? parse(await readFile(lock, 'utf8').catch(error => { missing(error); return '' })) : undefined
  if (!held) return false
  for (const { pid, started } of held.owners) {
    const now = await startedAt(pid)
    if (now === undefined || now && (now === started || !started)) return false
  }
  const head = (await git(['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim()
  if (head && head !== held.head) await publishIndex(gitDir, join(gitDir, held.temporary), git, held.paths)
  await leftovers(gitDir, held.temporary)
  await unlink(lock)
  return true
}
