import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { uptime } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { FloatHelper, FloatLetter, FloatWork } from '../shared/float.ts'

const DAY_MS = 86_400_000
/** 派活脚本先建目录再写 dispatch.json，超过这么久还没有就不等了。 */
const BIRTH_MS = 60_000
const kinds: Record<string, string> = {
  'codex-review': '代码审查', 'codex-worker': '写代码或排查', 'agy-worker': '写代码', 'agy-ask-read': '读代码或看截图', 'agy-ask-copy': '改文案', 'agy-ask-plan': '出方案',
}

/** 派活脚本的运行记录。没装派活脚本就没有这个目录，也就没有浮标可看。 */
export function floatRuns(home: string) {
  let real = home
  try { real = realpathSync(home) } catch { /* 主目录读不到时照原样，后面自然当成没有。 */ }
  return join(real, 'agent-tools', 'runs')
}
/** 总目录和它的上级都要是真的目录，是链接的不跟过去。 */
const realRuns = (root: string) => [dirname(root), root].every(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
export const floatSupported = (home: string) => { try { return realRuns(floatRuns(home)) } catch { return false } }

/** Claude Code 每个对话登记着自己忙不忙：有一个在忙就算。等你回复、空着的不算。 */
export async function claudeBusy(home: string, isAlive = alive, bootedAt = Date.now() - uptime() * 1000) {
  const dir = await realpath(join(home, '.claude', 'sessions')).catch(() => undefined)
  const names = dir === undefined ? [] : await readdir(dir).catch(() => [])
  return names.some(name => {
    if (!/^\d+\.json$/u.test(name)) return false
    try {
      const { pid, status, startedAt } = JSON.parse(readHead(join(dir!, name))) as Record<string, unknown>
      // 强行关掉的会留下「忙」的登记，进程不在了、开机以前的都不算。
      return status === 'busy' && Number.isSafeInteger(pid) && (pid as number) > 1 && typeof startedAt === 'number' && startedAt >= bootedAt && isAlive(pid as number)
    } catch { return false }
  })
}

export interface FloatJob { helper: FloatHelper; title: string; project: string; tree: string; startedAt: number }
type Running = FloatJob & { id: number; pid: number }

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** macOS 的 O_NOFOLLOW_ANY：路径上任何一级是链接都打不开，检查完再换成链接也没用。Node 没有列出它；不能和 O_NOFOLLOW 一起用。 */
const NO_LINKS = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
/** 只认普通文件，遇到管道也不等；只读开头，标题、派活记录和位置都在里面。 */
export function readHead(path: string) {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | NO_LINKS)
  try {
    if (!fstatSync(file).isFile()) throw new Error('不是普通文件')
    const buffer = Buffer.alloc(65_536)
    return buffer.toString('utf8', 0, readSync(file, buffer))
  } finally { closeSync(file) }
}
const readable = (path: string) => { try { readHead(path); return true } catch { return false } }

/** 任务卡第一行是短标题；【】开头的是脚本加的说明。 */
function titleOf(dir: string, script: string) {
  let card = ''
  try { card = readHead(join(dir, 'task.md')) } catch { /* 没有任务卡，按哪种活写。 */ }
  const line = card.split('\n', 20).map(text => text.replace(/^#+\s*/u, '').trim()).find(text => text && !text.startsWith('【'))
  const chars = Array.from((line ?? kinds[script] ?? '一件活').replace(/\p{Cc}/gu, ''))
  return chars.length > 24 ? chars.slice(0, 23).join('') + '…' : chars.join('')
}

/** 活在哪个项目里做：工作树算它所属的项目，另记下工作树的名字；立项评估的目录只有编号，写明是立项评估。 */
export function whereOf(dir: unknown) {
  if (typeof dir !== 'string') return { project: '', tree: '' }
  if (/\/committee\/[^/]+\/work\/?$/u.test(dir)) return { project: '立项评估', tree: '' }
  const [root = '', tree = ''] = dir.replace(/\p{Cc}/gu, '').split(/\/(?:\.burn-wt|\.claude\/worktrees)\//u)
  return { project: basename(root), tree: tree.split('/', 1)[0]! }
}

/** 从派活脚本的运行记录看谁手上有活：建了目录是派出去，写了 exit 是交回来。 */
export class FloatWorkReader {
  private readonly stamps = new Map<string, number>()
  private readonly seen = new Set<string>()
  private readonly running = new Map<string, Running>()
  private first = true
  /** 停看过几回；这一轮看到一半又停看的，不算已经对上。 */
  private pauses = 0
  private count = 0
  constructor(private readonly root: string, private readonly now = Date.now, private readonly isAlive = alive,
    private readonly bootedAt = Date.now() - uptime() * 1000) {}

  get jobs(): FloatJob[] { return [...this.running.values()].sort((a, b) => a.startedAt - b.startedAt) }
  get work(): FloatWork {
    const work: FloatWork = { codex: [], antigravity: [] }
    for (const job of this.running.values()) work[job.helper].push(job.id)
    return work
  }

  /** 停看一阵以后，中间来往过的不补放信封，只对上现在的数。 */
  pause() { this.first = true; this.pauses++ }

  async poll(): Promise<FloatLetter[]> {
    const letters: FloatLetter[] = [], { pauses } = this
    for (const [dir, job] of this.running) {
      const state = await this.stateOf(dir, job)
      if (state === 'busy') continue
      if (state === 'back') letters.push({ id: job.id, to: job.helper, back: true })
      this.running.delete(dir)
    }
    // 有目录这轮没读到，恢复后的第一轮就还没对完。
    let failed = false
    const real = realRuns(this.root)
    if (!real && await lstat(this.root).then(() => true, () => false)) failed = true
    const scripts = (!real ? [] : await readdir(this.root).catch((error: NodeJS.ErrnoException) => { failed = error.code !== 'ENOENT'; return [] })).filter(name => /^(?:codex|agy)-/u.test(name))
    for (const script of scripts) {
      const parent = join(this.root, script)
      // 名字像但不是目录的、是链接的都不看。
      const changed = await lstat(parent).then(info => info.isDirectory() ? info.mtimeMs : undefined, () => undefined)
      if (changed === undefined || this.stamps.get(parent) === changed) continue
      // 有没读到的就不记这次的时间，下一轮再看。
      let retry = false
      const names = await readdir(parent).catch(() => { failed = true; return undefined })
      for (const name of names ?? []) {
        const dir = join(parent, name)
        if (this.seen.has(dir)) continue
        const info = await lstat(dir).catch(() => undefined)
        if (!info) { retry = true; continue }
        const age = this.now() - info.birthtimeMs
        if (!info.isDirectory() || age > DAY_MS) { this.seen.add(dir); continue }
        const job = await this.read(dir, script)
        if (!job && age < BIRTH_MS) { retry = true; continue }
        this.seen.add(dir)
        const state = job && await this.stateOf(dir, job)
        if (!job || state === 'gone') continue
        letters.push({ id: job.id, to: job.helper, back: false })
        if (state === 'back') letters.push({ id: job.id, to: job.helper, back: true })
        else this.running.set(dir, job)
      }
      if (names && !retry) this.stamps.set(parent, changed)
    }
    const quiet = this.first
    if (!failed && pauses === this.pauses) this.first = false
    return quiet ? [] : letters
  }

  /** 被强行停掉的不写 exit，没有回信。先看进程再看一次 exit，免得刚写完就退出的被当成没回。 */
  private async stateOf(dir: string, job: Running): Promise<'busy' | 'back' | 'gone'> {
    if (readable(join(dir, 'exit'))) return 'back'
    // 开机以前的活不会还在做，进程号可能已经给了别的程序。
    if (job.startedAt >= this.bootedAt && this.isAlive(job.pid)) return 'busy'
    return readable(join(dir, 'exit')) ? 'back' : 'gone'
  }

  private async read(dir: string, script: string): Promise<Running | undefined> {
    try {
      const { pid, startedAt, dir: at } = JSON.parse(readHead(join(dir, 'dispatch.json'))) as Record<string, unknown>
      if (!Number.isSafeInteger(pid) || (pid as number) <= 1 || typeof startedAt !== 'number') return
      return { id: ++this.count, helper: script.startsWith('codex-') ? 'codex' : 'antigravity', title: titleOf(dir, script), ...whereOf(at), pid: pid as number, startedAt: startedAt * 1000 }
    } catch { return }
  }
}
