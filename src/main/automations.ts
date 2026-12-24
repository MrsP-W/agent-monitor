import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { maxCheckText, maxFixes, maxGroupText, maxRules, type AutoDraft, type AutoResult, type AutoRule } from '../shared/dispatch.ts'
import { lookProfile } from './look-only.ts'
import { dayKeyOf } from './monitor-usage.ts'
import { recordWrites } from './write-gate.ts'

interface Stored {
  parent: string
  rule: AutoRule
  since: number
  claimed?: { day: string; times: string[] }
  previous?: string
}

export interface AutoJob {
  parent: string
  rule: AutoRule
  previous?: string
  result: AutoResult
  controller: AbortController
  /** 他点「现在跑一次」开的，读不到额度时当场说，不等。 */
  manual?: true
  /** 他在那件事里说的话，有几句正排在这一轮后面。 */
  said?: number
  /** 正在读额度、问上限：叫一声就先让出队列。 */
  yield?: () => void
  /** 让出来时停在哪：looked 是手上的活被只看不改打断过。答完那句从这里接着。 */
  left?: { looked: boolean }
}

/** 出错的原因写给他看的样子：监控台自己写的照给，系统报的英文换成 other。 */
export function plainError(error: unknown, other: string) {
  if (!(error instanceof Error)) return other
  if (/ENOSPC|no space left on device/iu.test(error.message)) return '电脑硬盘满了，腾出一些空间再来。'
  return 'code' in error || !/\p{Script=Han}/u.test(error.message) ? other : error.message
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/u
export function validDraft(value: unknown): value is AutoDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false
  const d = value as Record<string, unknown>
  const words = d.kind === 'say' ? d.text : d.kind === 'check' ? d.command : undefined
  return typeof d.time === 'string' && clock.test(d.time) && typeof words === 'string' && !!words.trim() &&
    !words.includes('\0') && words.trim().length <= (d.kind === 'say' ? maxGroupText : maxCheckText)
}

// 应用藏在后台闲着时，macOS 会把计时器往后拖好几分钟；晚到半小时以内照常开工，再晚才算错过。
export const lateGrace = 30 * 60_000
const states = ['checking', 'working', 'waiting', 'passed', 'review', 'done', 'stuck', 'stopped', 'missed', 'skipped', 'failed']
const ongoing = (state: AutoResult['state']) => state === 'checking' || state === 'working' || state === 'waiting'
function validLast(last: AutoResult) {
  return last && Number.isFinite(last.at) && states.includes(last.state) &&
    (last.state === 'skipped' ? ['active', 'quota', 'unread', 'full'].includes(last.why!) : last.why === undefined) &&
    (last.thing === undefined || typeof last.thing === 'string' && last.thing.startsWith('thing:')) &&
    (last.text === undefined || typeof last.text === 'string') &&
    (last.fixes === undefined || Number.isInteger(last.fixes) && last.fixes >= 1 && last.fixes <= maxFixes)
}

function valid(rows: Stored[]) {
  const ids = new Set<string>(), counts = new Map<string, number>()
  return Array.isArray(rows) && rows.every(row => {
    if (!row?.rule || !Number.isFinite(row.since) || typeof row.parent !== 'string' || !row.parent || row.parent.startsWith('thing:')) return false
    const { id, paused, createdAt, last, ...draft } = row.rule
    if (typeof id !== 'string' || !id || ids.has(id) || typeof paused !== 'boolean' || !Number.isFinite(createdAt) ||
      !validDraft(draft) || (last !== undefined && !validLast(last))) return false
    ids.add(id)
    const count = (counts.get(row.parent) ?? 0) + 1
    counts.set(row.parent, count)
    const claimed = row.claimed
    return count <= maxRules && (claimed === undefined || claimed && typeof claimed.day === 'string' && /^\d{4}-\d\d-\d\d$/u.test(claimed.day) &&
      Array.isArray(claimed.times) && claimed.times.length > 0 && claimed.times.every(time => typeof time === 'string' && clock.test(time))) &&
      (row.previous === undefined || typeof row.previous === 'string' && row.previous.startsWith('thing:'))
  })
}

/** 整份自动开工的安排读不读得出来。备份也用它。 */
export function validSchedule(value: unknown) {
  try { return valid(value as Stored[]) } catch { return false }
}

/**
 * 5.46.0 及以前不认「读不到额度」这个原因，见到就把整份规则当成坏的，装回旧版后自动开工全没了。
 * 存盘时写成它认得的「额度不足」，另记一笔 unread，读回来再换回去。
 */
const written = (rows: Stored[]) => JSON.stringify(rows, (key, value) => key === 'last' && value?.why === 'unread' ? { ...value, why: 'quota', unread: true } : value)
const parsed = (raw: string): Stored[] => JSON.parse(raw, (key, value) => {
  if (key !== 'last' || value?.unread !== true) return value
  const { unread, ...last } = value
  return { ...last, why: 'unread' }
})

// 按本地日历构造，回拨重复的时刻取第一次。隔了几天也只考虑最近的那一次。
function occurrence(now: number, time: string, offset: number) {
  const date = new Date(now)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, Number(time.slice(0, 2)), Number(time.slice(3)))
}
function claimedAt(row: Stored, day: string) {
  const claimed = row.claimed
  return claimed && (claimed.day > day || claimed.day === day && claimed.times.includes(row.rule.time))
}
function view(rows: Stored[], parent: string, now: number) {
  return rows.filter(row => row.parent === parent).map(row => {
    const { rule } = row
    const today = occurrence(now, rule.time, 0)
    const next = +today > now && !claimedAt(row, dayKeyOf(today)) ? today : occurrence(now, rule.time, 1)
    return { ...rule, ...(!rule.paused && { next: +next }) }
  }).sort((a, b) => a.time.localeCompare(b.time))
}

type Notice = (key: string, result: AutoResult) => Promise<void>

export class Automations {
  private queue: Promise<unknown> = Promise.resolve()
  private readonly jobs = new Map<string, AutoJob>()
  private timer: NodeJS.Timeout | undefined
  private closed = false
  private recovered = false
  /** 到点了、额度还读不到，先没算的那几次：规则编号和到点的时刻。 */
  private readonly unread = new Map<string, number>()
  constructor(private readonly store: string, private readonly now: () => number,
    private readonly enabled: () => Promise<boolean>, private readonly exists: (parent: string) => Promise<boolean>,
    private readonly quotaRead: () => Promise<boolean>, private readonly start: (job: AutoJob) => Promise<void>, private readonly notice: Notice) {}

  // 每次排队后再读。只有整份校验过、修改成功且写完后，才把认领的任务交出去。
  private transaction<T>(action: (rows: Stored[]) => Promise<T> | T) {
    const work = this.queue.then(async () => {
      const file = join(this.store, 'automations.json')
      const raw = await readFile(file, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '[]'
        throw error
      })
      const rows = parsed(raw)
      if (!valid(rows)) return null
      const before = JSON.stringify(rows)
      const result = await action(rows)
      if (before !== JSON.stringify(rows)) await recordWrites.write(() => writeFileAtomic(file, written(rows), { mode: 0o600, dirMode: 0o700 }))
      return result
    }).catch(() => null)
    this.queue = work
    return work
  }

  private async access(parent: string, edit?: (rows: Stored[], now: number) => boolean) {
    if (!parent || parent.startsWith('thing:') || !await this.exists(parent).catch(() => false)) return null
    return this.transaction(rows => {
      const now = this.now()
      if (edit && (this.closed || !edit(rows, now))) return null
      return view(rows, parent, now)
    })
  }
  rules(parent: string) { return this.access(parent) }
  saveRule(parent: string, input: AutoDraft, id?: string) {
    return this.access(parent, (rows, now) => {
      if (!validDraft(input)) return false
      const { time } = input
      const draft: AutoDraft = input.kind === 'say' ? { time, kind: 'say', text: input.text.trim() } : { time, kind: 'check', command: input.command.trim() }
      if (id === undefined) {
        if (rows.filter(row => row.parent === parent).length >= maxRules) return false
        rows.push({ parent, since: now, rule: { ...draft, id: randomUUID(), paused: false, createdAt: now } })
      } else {
        const row = rows.find(item => item.parent === parent && item.rule.id === id)
        if (!row) return false
        const { createdAt, last, paused, ...old } = row.rule
        if (old.time !== time || (old.kind === 'say' ? old.text : old.command) !== (draft.kind === 'say' ? draft.text : draft.command) || old.kind !== draft.kind) {
          row.since = now
        }
        row.rule = { ...draft, id, createdAt, paused, ...(last && { last }) }
      }
      return true
    })
  }
  pauseRule(parent: string, id: string, paused: boolean) {
    return this.access(parent, (rows, now) => {
      const row = rows.find(item => item.parent === parent && item.rule.id === id)
      if (!row || typeof paused !== 'boolean') return false
      if (row.rule.paused && !paused) row.since = now
      row.rule.paused = paused
      return true
    })
  }
  removeRule(parent: string, id: string) {
    return this.access(parent, rows => {
      const index = rows.findIndex(item => item.parent === parent && item.rule.id === id)
      if (index < 0) return false
      rows.splice(index, 1)
      return true
    })
  }
  async runRule(parent: string, id: string) {
    if (!await this.enabled()) return null
    const jobs: AutoJob[] = []
    const result = await this.access(parent, (rows, now) => {
      const row = rows.find(item => item.parent === parent && item.rule.id === id)
      if (!row) return false
      jobs.push({ ...this.claim(row, now), manual: true })
      return true
    })
    if (result) this.launch(jobs)
    return result
  }

  private claim(row: Stored, at: number, over: false | Pick<AutoResult, 'state' | 'why' | 'text'> = false): AutoJob {
    const { parent, rule, previous } = row
    const result: AutoResult = over ? { at, ...over }
      : this.jobs.has(rule.id) ? { at, state: 'skipped', why: 'active', ...(previous && { thing: previous }) }
      : { at, state: rule.kind === 'check' ? 'checking' : 'working' }
    rule.last = result
    return { parent, rule, ...(previous && { previous }), result, controller: new AbortController() }
  }

  private launch(jobs: AutoJob[]) {
    for (const job of jobs) {
      if (this.closed) return
      if (['missed', 'skipped'].includes(job.result.state)) {
        void this.notice(job.parent, job.result).catch(() => {})
        continue
      }
      this.jobs.set(job.rule.id, job)
      void this.start(job).catch(error => this.update(job, { state: 'failed', text: plainError(error, '监控台出了错，这次没跑成。可以再点「现在跑一次」。') })).catch(() => {})
    }
  }

  async tick() {
    if (this.closed) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.tick() }, 60_000 - this.now() % 60_000)
    const pending = await this.transaction(async rows => {
      const jobs: AutoJob[] = [], interrupted: Stored[] = []
      if (!this.recovered) for (const row of rows) {
        const last = row.rule.last
        if (last && ongoing(last.state) && !this.jobs.has(row.rule.id) && await this.exists(row.parent)) {
          row.rule.last = { ...last, state: 'failed', text: '上次自动开工时监控台退出了，没有自动继续。' }
          interrupted.push(row)
        }
      }
      if (rows.some(row => !row.rule.paused) && await this.enabled()) {
        const now = this.now()
        let read: Promise<boolean> | undefined
        for (const row of rows) {
          if (row.rule.paused || interrupted.includes(row)) continue
          const { time } = row.rule
          const today = occurrence(now, time, 0)
          const due = +today <= now ? today : occurrence(now, time, -1)
          const day = dayKeyOf(due)
          if (+due < row.since || claimedAt(row, day)) continue
          if (!await this.exists(row.parent)) continue
          const late = now - +due > lateGrace, waited = this.unread.get(row.rule.id) === +due
          // 刚睡醒时额度常常还没刷新，读到了再开；等满半小时还读不到才算没开工。
          if (row.rule.kind === 'say' && !late && !this.jobs.has(row.rule.id) && !await (read ??= this.quotaRead())) {
            this.unread.set(row.rule.id, +due)
            continue
          }
          this.unread.delete(row.rule.id)
          if (row.claimed?.day === day) row.claimed.times.push(time)
          else row.claimed = { day, times: [time] }
          jobs.push(this.claim(row, +due, late && (waited ? { state: 'skipped', why: 'unread' } : { state: 'missed', text: time + ' 的自动开工错过了，今天不补跑。' })))
        }
      }
      return { jobs, interrupted }
    })
    if (!pending) return
    this.recovered = true
    this.launch(pending.jobs)
    for (const { parent, rule } of pending.interrupted) await this.notice(rule.last!.thing ?? parent, rule.last!).catch(() => {})
  }

  job(key: string) { return [...this.jobs.values()].find(job => job.result.thing === key) }
  active(job: AutoJob) { return !this.closed && this.jobs.get(job.rule.id) === job }

  async update(job: AutoJob, change: Pick<AutoResult, 'state'> & Partial<AutoResult>, announce = true) {
    if (!this.active(job)) return false
    const result = job.result = { ...job.result, ...change }
    const terminal = !ongoing(result.state)
    const saved = await this.transaction(rows => {
      const row = rows.find(item => item.rule.id === job.rule.id)
      if (row) {
        row.rule.last = result
        if (result.thing && result.why !== 'active') row.previous = result.thing
        else if (!result.thing && job.rule.kind === 'check') delete row.previous
      }
      return true
    })
    if (!this.active(job)) return false
    if (!saved || terminal) this.jobs.delete(job.rule.id)
    if (!saved) {
      await this.notice(result.thing ?? job.parent, { at: this.now(), state: 'failed', text: '没能保存自动开工记录，已停下。' })
      return false
    }
    if (announce && terminal && !['passed', 'done', 'stopped'].includes(result.state)) {
      await this.notice(result.why === 'active' ? job.parent : result.thing ?? job.parent, result)
    }
    return true
  }

  async stop(key: string) {
    const job = this.job(key)
    if (job) {
      this.jobs.delete(job.rule.id)
      job.controller.abort()
    }
    await this.transaction(rows => {
      const row = rows.find(item => item.previous === key || item.rule.last?.thing === key)
      if (row && (!this.jobs.has(row.rule.id) || job)) {
        const last = job?.result ?? row.rule.last
        row.rule.last = { at: this.now(), state: 'stopped', thing: key, ...(last?.fixes && { fixes: last.fixes }) }
      }
    })
  }

  shutdown() {
    this.closed = true
    clearTimeout(this.timer)
    for (const job of this.jobs.values()) job.controller.abort()
    return this.queue
  }
}

/** 名字像存着密钥、密码的变量。MYSQL_PWD 这类才算，PWD、OLDPWD 是所在的文件夹。 */
export const secretName = /key|token|secret|pass|auth|credential|cookie|_pwd$/iu

/** 命令可能留下只读的文件夹，里面的东西删不掉。只改这个文件夹里面的，find 不跟着链接走。 */
export const unlock = (dir: string) => promisify(execFile)('/usr/bin/find', [dir, '-type', 'd', '!', '-perm', '-700', '-exec', '/bin/chmod', 'u+rwx', '{}', ';']).then(() => {}, () => {})

/** text 最多留最后 4000 字。更早的截掉时，从下一行整行开始：半行里的密钥没了名字，就认不出来了。 */
export async function runCheck(command: string, dir: string, copy: string, inherited: NodeJS.ProcessEnv, signal: AbortSignal) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'agent-monitor-check-'))
  let left = false
  try {
    const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => !secretName.test(key)))
    Object.assign(env, { TMPDIR: temp, TMPPREFIX: join(temp, 'zsh') })
    const profile = lookProfile(temp, await realpath(copy))
    if (await realpath(dir) !== dir || !(dir === copy || dir.startsWith(copy + '/'))) throw new Error('检查目录不在副本里。')
    signal.throwIfAborted()
    return await new Promise<{ state: 'passed' | 'failed' | 'fix'; text: string }>((resolve, reject) => {
      const child = spawn('/usr/bin/sandbox-exec', ['-D', 'CWD=/dev/null', '-p', profile, '/bin/zsh', '-c', command],
        { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = '', timeout = false, cut = false
      const collect = (chunk: string) => {
        output += stripVTControlCharacters(chunk).replace(/[\p{Cc}]/gu, c => c === '\n' || c === '\t' ? c : '')
        cut ||= output.length > 4000
        output = output.slice(-4000)
      }
      child.stdout.setEncoding('utf8').on('data', collect)
      child.stderr.setEncoding('utf8').on('data', collect)
      const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch {} }
      const timer = setTimeout(() => { timeout = true; kill() }, 600_000)
      signal.addEventListener('abort', kill)
      const settle = () => { clearTimeout(timer); signal.removeEventListener('abort', kill) }
      // 没能启动就不会有 exit，计时和叫停监听在这里清。
      child.once('error', error => { settle(); reject(error) })
      const finish = (code: number | null, killed: NodeJS.Signals | null) => {
        const failed = timeout || killed || code === null || code === 127 || code === 126 || (code !== 0 && /^sandbox-exec:/mu.test(output))
        const reason = timeout ? '检查超过 10 分钟。' : killed ? '检查没跑完就被结束了。'
          : code === 127 ? '检查没能跑起来：找不到要用的命令。' : code === 126 ? '检查没能跑起来：那个命令不让运行。' : '检查没能跑起来。'
        const said = output.trimEnd(), from = cut ? said.indexOf('\n') + 1 || said.search(/\s/u) + 1 || said.length : 0
        resolve({ state: failed ? 'failed' : code === 0 ? 'passed' : 'fix',
          text: (failed ? reason + '\n' : '') + (left ? '检查留下了还在跑的后台程序。\n' : '') + said.slice(from).trim() })
      }
      let drain: NodeJS.Timeout
      child.once('exit', (code, killed) => {
        settle()
        kill()
        // 另起会话的后台程序不在这一组，会一直占着输出。再等一会儿收尾巴，就按检查自己的退出码交回。
        drain = setTimeout(() => {
          left = true
          child.stdout.destroy()
          child.stderr.destroy()
          finish(code, killed)
        }, 1500)
      })
      child.once('close', (code, killed) => {
        clearTimeout(drain)
        finish(code, killed)
      })
    })
  } finally {
    await unlock(temp)
    // 留下的程序可能还在往临时目录里写，清不掉也不改检查的结果。
    await rm(temp, { recursive: true, force: true }).catch(error => { if (!left) throw error })
  }
}
