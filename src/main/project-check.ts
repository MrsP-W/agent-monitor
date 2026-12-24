import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { digestOf } from '../shared/consent.ts'
import { plainError, runCheck, unlock } from './automations.ts'
import { commands, environment, line } from './changes.ts'
import { redactExplainText } from './explain-sensitive.ts'
import type { ThingEntry } from './groups.ts'
import type { Broken, CheckResult, ProjectStore } from './project-store.ts'
import { createCopy, planCopy, removeCopy } from './things.ts'

export interface ProjectChecksOptions {
  /** 应用数据目录。临时那一份建好之前先在这里登记，中途退出后靠它认领。 */
  root: string
  home: string
  store: ProjectStore
  /** 命令看到的环境变量，和自动开工的检查用同一份；像密钥的由 runCheck 去掉。 */
  environment: () => Promise<NodeJS.ProcessEnv>
}
/** key 是所属的群，dir 是群的文件夹；群开在仓库的子目录时，检查也在同一个子目录里跑。 */
export interface CheckedProject { key: string; dir: string }
/** note 是监控台自己加的说明，output 是检查打印的原文。 */
interface Outcome { state: CheckResult['state']; note: string; output: string }

const run = promisify(execFile)
const maxTail = 4000

/** 拆开监控台加的说明和检查自己打印的。 */
function split(text: string, reason: boolean) {
  const left = '检查留下了还在跑的后台程序。\n', first = reason ? text.indexOf('\n') + 1 : 0
  const at = text.startsWith(left, first) ? first + left.length : first
  return { note: text.slice(0, at), output: text.slice(at) }
}

/** 对某一次提交跑项目的自动检查。只在另建的临时副本里跑，项目只读，查的时候不占合回的锁。 */
export class ProjectChecks {
  /** 和各件事的副本分开放，清残留时绝不会碰到它们。 */
  private readonly copies: string
  private readonly notes: string
  private readonly running = new Set<string>()
  private readonly queues = new Map<string, Promise<unknown>>()
  constructor(private readonly options: ProjectChecksOptions) {
    this.copies = join(options.home, '.agent-monitor', 'checks')
    this.notes = join(options.root, 'checking')
  }

  /** 是不是检查用的临时副本。按位置认，没清掉的残留也算。 */
  owns(path: string) { return path.startsWith(this.copies + '/') }

  /**
   * command 是他同意过、另存的那一份原文。没查出结果的几种也照样返回；检查记录坏了就不查，把哪份坏了交回来。
   * 结果没存上会抛错，和 ProjectStore.update 一样由点的那一步告诉他。
   */
  async check(project: CheckedProject, sha: string, command: string, signal: AbortSignal): Promise<CheckResult | Broken> {
    const before = this.queues.get(project.key), { promise, resolve } = Promise.withResolvers<void>()
    // 排队时被停下的先走，后面的仍要等前面那次查完。
    this.queues.set(project.key, Promise.all([before, promise]))
    try {
      if (!signal.aborted) await Promise.race([before, new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))])
      return await this.turn(project, sha, command, signal)
    } finally { resolve() }
  }

  private async turn({ key, dir }: CheckedProject, sha: string, command: string, signal: AbortSignal) {
    const { home, store } = this.options, at = Date.now()
    const records = await store.read(key, 'checks')
    if (records.state === 'broken') return records
    const tree = line(await commands(dir, await environment(home))(['rev-parse', '--verify', sha + '^{tree}'])), digest = digestOf(command)
    // 只有通过能沿用。没通过也可能是少装了依赖、硬盘满了，修好以后内容没变，也要能真的再查。
    const known = records.state === 'ok' && records.value.checks.findLast(item => item.tree === tree && item.commands === digest && item.state === 'passed')
    if (known && !signal.aborted) return known
    const { state, note, output } = signal.aborted ? { state: 'stopped' as const, note: '', output: '' } : await this.run(dir, sha, command, signal)
    const tail = note + redactExplainText(output.replaceAll(home, '~')).trim().slice(note.length - maxTail)
    const result: CheckResult = { id: randomUUID(), tree, commands: digest, at, tookMs: Date.now() - at, state, tail: tail.trim() }
    const saved = await store.update(key, 'checks', value => { value.checks.push(result) })
    return saved.state === 'broken' ? saved : result
  }

  private async run(dir: string, sha: string, command: string, signal: AbortSignal): Promise<Outcome> {
    const { home } = this.options, short = randomUUID().slice(0, 8)
    let copy: ThingEntry | undefined, ready = false
    this.running.add(short)
    try {
      const plan = await planCopy(dir, home, this.copies, short)
      if (!plan) throw new Error('项目没有版本记录。')
      // 借用给一件事建副本的办法：依赖怎么带、同一个仓库排队登记都和它一样。
      // 这一份从登记起就是要删的：建到一半断了、git 里还没有它时，removeCopy() 靠 removing 才认得出剩下的文件夹。
      copy = { ...plan.info, base: sha, removing: true } as ThingEntry
      await this.note(short, copy)
      await createCopy(copy, home, plan.dir)
      const env = await this.options.environment()
      ready = true
      const { state, text } = await runCheck(command, plan.dir, copy.copy, env, signal), said = split(text, state === 'failed')
      // 是他自己停下的，不用再说检查是怎么结束的。
      if (signal.aborted) return { state: 'stopped', note: '', output: said.output }
      if (state !== 'failed') return { state: state === 'fix' ? 'failed' : 'passed', ...said }
      return { state: text.startsWith('检查超过 10 分钟。') ? 'timeout' : 'unrun', ...said }
    } catch (error) {
      if (signal.aborted) return { state: 'stopped', note: '', output: '' }
      // git 报的没有 ENOSPC 这个错误码，只能认它的原话。
      if (/ENOSPC|no space left on device/iu.test(String(error))) return { state: 'unrun', note: '电脑硬盘满了，没法检查。腾出一些空间再查一次。', output: '' }
      return { state: 'unrun', note: (ready ? '检查没能做完。\n' : '没能准备好检查用的那一份。\n') + plainError(error, '可以再查一次。'), output: '' }
    } finally {
      // 清不掉不改检查的结果，登记还在，下次启动再清。
      if (copy) await this.remove(short, copy).catch(() => {})
      this.running.delete(short)
    }
  }

  private note(short: string, copy: ThingEntry) {
    return writeFileAtomic(join(this.notes, short + '.json'), JSON.stringify(copy), { mode: 0o600, dirMode: 0o700 })
  }

  private async remove(short: string, copy: ThingEntry) {
    // 停 git 的那一刻它可能刚又起了一个，再看一遍，直到一个都不剩；停不掉的也不一直等。
    for (let times = 0; times < 20 && await this.stopLeft(short); times++);
    await unlock(join(this.copies, short))
    if (await removeCopy(copy, this.options.home, this.copies, () => this.note(short, copy))) await rm(join(this.notes, short + '.json'), { force: true })
  }

  /** 监控台被强制退出时，那条检查、正在建这一份的 git 和 cp 没人管了还会接着跑，边删它们边写就删不干净。返回这一遍有没有要停的。 */
  private async stopLeft(short: string) {
    const user = String(process.getuid!()), options = { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 }, output = (error: { stdout?: string }) => ({ stdout: error.stdout ?? '' })
    // 名字里的中文会被写成转义，只认前面这一段。
    const inside = `/.agent-monitor/checks/${short}/`
    let found = false, pid = 0
    const stop = (pid: number, signal: NodeJS.Signals) => { found = true; try { process.kill(pid, signal) } catch { /* 已经退出了。 */ } }
    // 建这一份的命令工作目录在别处，按参数认，只认 createCopy() 用的这两条。让 git 自己收尾，好去掉写到一半的登记。
    const building = /^ *(\d+) (?:\S*\/)?(?:git .*worktree add|cp -cR) /u
    for (const row of (await run('/bin/ps', ['-ww', '-u', user, '-o', 'pid=,command='], options).catch(output)).stdout.split('\n')) {
      const match = row.includes(inside) && building.exec(row)
      if (match) stop(Number(match[1]), 'SIGTERM')
    }
    // 其余的只停工作目录在这份临时副本里的。
    for (const row of (await run('/usr/sbin/lsof', ['-nP', '-a', '-u', user, '-d', 'cwd', '-Fpn'], options).catch(output)).stdout.split('\n')) {
      if (row.startsWith('p')) pid = Number(row.slice(1))
      else if (pid > 1 && row.startsWith('n') && row.includes(inside)) stop(pid, 'SIGKILL')
    }
    return found
  }

  /** 启动时清掉上次没清完的：临时副本、它在 git 里的登记和分支、还在跑的检查。认不出的不删。 */
  async clean() {
    for (const name of await readdir(this.notes).catch(() => [])) {
      const short = /^([\da-f]{8})\.json$/u.exec(name)?.[1]
      if (!short || this.running.has(short)) continue
      try { await this.remove(short, JSON.parse(await readFile(join(this.notes, name), 'utf8')) as ThingEntry) } catch { /* 这份清不掉，不耽误别的。 */ }
    }
  }
}
