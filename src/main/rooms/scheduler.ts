import { checkText, sendProblems, type RoomMember } from '../../shared/rooms.ts'
import { firstLookup, ResearchJob } from '../committee-research.ts'
import { readOnlyCommand } from './approval.ts'
import { Claude } from './claude.ts'
import { Codex } from './codex.ts'
import { Antigravity } from './antigravity.ts'
import { preparePrompt, TurnOutput, withoutMentions } from './content.ts'
import { failure, type Adapter, type RoomsOptions, type Signal } from './protocol.ts'
import { folder, type Book, type Job, type Seat, inputs, renew, retryDelivery, stricter } from './store.ts'
import type { ProjectGuards } from './project-guards.ts'
import { Elsewhere } from './elsewhere.ts'
import { CheckWorkflow } from './check-workflow.ts'

interface Live {
  seat: Seat
  adapter?: Adapter
  job?: Job
  research?: ResearchJob
  timer?: NodeJS.Timeout
  compacting?: boolean
  output?: TurnOutput
  steering?: { job: Job; before: Job['phone'] }
  noSteer?: boolean
  reopen?: boolean
  resuming?: boolean
}
type Permit = Extract<Signal, { type: 'permit' }>
type Failure = Extract<Signal, { type: 'failure' }>
type Outcome = Failure | { type: 'done' | 'merged' } | { type: 'stop'; stopping: Live[] }
const adapters = { claude: Claude, codex: Codex, antigravity: Antigravity }
const reasons = { permission: '缺少权限', helper: '请检查是否已安装调研助手并登录 Gemini', busy: '调研助手正忙', timeout: '等了很久也没有收到结果', stopped: '调研已停下', other: '请检查是否已登录 Gemini，再试一次' }

function resetTime(message: string, now: number) {
  const stamp = /resets?(?: at)?\s+(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(message)
  if (stamp && Number.isFinite(Date.parse(stamp[1]!))) return Date.parse(stamp[1]!)
  const duration = /resets? in\s*((?:\d+\s*[dhms]\s*)+)/i.exec(message)
  if (duration) {
    const units = { d: 86400, h: 3600, m: 60, s: 1 }
    let seconds = 0
    for (const m of duration[1]!.toLowerCase().matchAll(/(\d+)\s*([dhms])/g)) seconds += Number(m[1]) * units[m[2] as keyof typeof units]
    return now + seconds * 1000
  }
  const clock = /resets?\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])m\b(?:\s*\(([^)]+)\))?/i.exec(message)
  if (!clock || clock[6] && clock[6] !== Intl.DateTimeFormat().resolvedOptions().timeZone) return
  const hour = Number(clock[3]), minute = Number(clock[4] ?? 0)
  if (hour < 1 || hour > 12 || minute > 59) return
  const time = new Date(now)
  time.setHours(hour % 12 + (/p/i.test(clock[5]!) ? 12 : 0), minute, 0, 0)
  if (clock[1]) {
    const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(clock[1].toLowerCase())
    if (month < 0) return
    time.setMonth(month, Number(clock[2]))
    if (time.getMonth() !== month) return
    if (+time <= now) time.setFullYear(time.getFullYear() + 1)
  } else if (+time <= now) time.setDate(time.getDate() + 1)
  return +time
}

export class Scheduler extends CheckWorkflow {
  readonly elsewhere = new Elsewhere(this.book, () => this.now(), seat => {
    const live = this.live.get(seat)
    return !!(live?.job || live?.compacting)
  })
  private waitingReceipt = new WeakMap<Job, NonNullable<Seat['delivered']>>()
  private live = new Map<Seat, Live>()
  private timers = new Map<Job, NodeJS.Timeout>()
  private notify?: NodeJS.Timeout
  private flush?: NodeJS.Timeout
  private streaming = new Set<string>()
  private preparing = new Map<Job, { permit: Permit; explicit: boolean }[]>()
  private refresh = () => {
    if (!this.closed) void this.serial(async () => {
      if (!this.closed) await this.commit()
    }).catch(error => console.error('没能接着处理项目改动', error))
  }
  private enter(job: Job, writing = false) {
    const result = this.guards.enter(this.book, job, this.refresh, writing)
    const turn = this.book.turn(job)
    if (typeof result === 'string') {
      job.reread = true
      turn.projectWait = result
    } else delete turn.projectWait
    this.book.mark(job.id)
    return result
  }
  // Antigravity 的默认模式可能直接执行工具，只有明确的问答和只读工作跳过开工排队。
  private beforeStart(job: Job, member: RoomMember) {
    if (member.agent === 'gemini') return false
    if (job.reread) return true
    if (member.agent !== 'antigravity' || member.readOnly) return false
    const source = job.from && this.book.bySequence(job.thread, job.from)?.entry
    if (!source || source.type !== 'post' || job.continues || job.extra?.length) return true
    const text = withoutMentions(source.text, this.room.members)
    if (/^(?:只读|只看不改|只(?:需要?|用)?(?:回答|解释|说说|分析)|不要改|不用改|不改文件)/u.test(text)) return false
    if (/(?:帮我|请|顺便|然后|并且|并|直接|现在)(?:把|将|做(?!到哪)|改|修|写|加|删|实现|提交|运行|执行|更新|保存)/u.test(text)) return true
    return !/^(?:请问|请|帮我|麻烦你)?(?:为什么|怎么|如何|什么|哪里|哪个|谁|是否|有没|能否解释|解释|介绍|分析|回答|说说|看看|看一下|总结|你好|谢谢|读文件)|[?？吗呢]$/u.test(text)
  }
  protected override async grant(job: Job, permit: Permit, explicit: boolean) {
    if (permit.readOnly) return permit.respond(true)
    const gate = this.enter(job, true)
    if (gate === true && !job.reread) return permit.respond(true)
    if (gate === false && !job.reread) {
      const pending = this.preparing.get(job) ?? []
      pending.push({ permit, explicit })
      this.preparing.set(job, pending)
      return
    }
    // 排过队的请求内容可能已过时。收掉旧请求，轮到时续上原会话重新核对。
    const live = this.live.get(this.book.seat(job.thread, job.member))
    if (live) await this.close(live)
    this.clearAsks(job)
    retryDelivery(job)
    this.book.turn(job).state = 'queued'
  }
  protected override clearAsks(job: Job) {
    this.preparing.delete(job)
    super.clearAsks(job)
  }
  protected override cancel(job: Job, request: string | number) {
    const pending = this.preparing.get(job)
    if (pending) this.preparing.set(job, pending.filter(p => p.permit.request !== request))
    super.cancel(job, request)
  }
  private async releasePermits() {
    for (const [job, pending] of this.preparing) {
      if (this.enter(job) !== true) continue
      this.preparing.delete(job)
      for (const { permit, explicit } of pending) {
        if (explicit) permit.respond(true)
        else await this.permit(job, permit)
      }
    }
  }
  constructor(book: Book, options: RoomsOptions, serial: <T>(action: () => Promise<T>) => Promise<T>, private changed: () => void, guards: ProjectGuards, private working: () => void = () => {}) {
    super(book, options, serial, guards)
  }

  private active(live: Live) { return this.live.get(live.seat) === live }
  private loseSteering(live: Live) {
    if (!live.steering) return
    this.end(live.steering.job, 'failed', 'lost')
    delete live.steering
  }
  private detach(live: Live) {
    this.loseSteering(live)
    // 做到一半收掉连接也算刚干过活，不然它自己留下的记录会被当成别处还在做。
    if (live.job || live.compacting) live.seat.workedAt = this.now()
    this.live.delete(live.seat)
    clearTimeout(live.timer)
  }
  private close(live: Live) {
    this.detach(live)
    live.research?.stop()
    return live.adapter?.close()
  }
  async shutdown() {
    this.closed = true
    await this.closeChecks()
    this.elsewhere.clear()
    clearTimeout(this.flush)
    clearTimeout(this.notify)
    for (const id of this.streaming) this.book.mark(id)
    for (const timer of this.timers.values()) clearTimeout(timer)
    await Promise.all([...this.live.values()].map(live => this.close(live)))
    await this.guards.settle(this.book, this.refresh, true)
  }
  private idle(live: Live) {
    delete live.job
    delete live.noSteer
    this.loseSteering(live)
    delete live.compacting
    clearTimeout(live.timer)
    live.timer = setTimeout(() => {
      void this.serial(async () => { if (this.active(live) && !live.job) await this.close(live) })
    }, 15 * 60_000)
  }
  async changeMembers(previous: RoomMember[]) {
    for (const live of this.live.values()) {
      if (!live.job && !live.compacting) { await this.close(live); continue }
      const old = previous.find(m => m.name === live.seat.member)
      const next = this.room.members.find(m => m.name === live.seat.member)
      if (old?.model !== next?.model || old?.effort !== next?.effort || old?.kind !== next?.kind) live.reopen = true
    }
  }
  async stop(thread?: string, id?: string, pause?: string) {
    const stopping: Live[] = []
    let stopped = false
    for (const job of [...this.data.jobs]) {
      if (thread !== undefined && job.thread !== thread || id && job.id !== id || !this.data.jobs.includes(job)) continue
      if (this.book.turn(job).check) await this.interruptCheck(job, '你停下了核对')
      else await this.finish(job, { type: 'stop', stopping })
      stopped = true
    }
    if (!stopped) return false
    // 等进程退出时可能被强退，排队任务和手机暂停回执必须一起落盘。
    try {
      await this.book.saveInput(pause ? { ...this.data, pauses: [...this.data.pauses ?? [], pause] } : this.data)
    } finally {
      // 写盘失败也要回收已脱离调度的进程，否则新任务会与它同时执行。
      await Promise.all(stopping.map(live => {
        live.research?.stop()
        return live.adapter?.stop()
      }))
    }
    return true
  }

  async failPending() {
    let changed = false
    for (const job of [...this.data.jobs]) {
      if (this.live.get(this.book.seat(job.thread, job.member))?.steering?.job === job) continue
      const state = this.book.turn(job).state
      if (state !== 'queued' && state !== 'limited' && !(state === 'waiting' && this.data.asks.some(a => a.turn === job.id && a.kind !== 'permit'))) continue
      await this.finish(job, { type: 'failure', problem: 'other', message: sendProblems.folder })
      changed = true
    }
    if (changed) {
      await this.guards.settle(this.book, this.refresh)
      await this.book.save()
      this.publish()
    }
  }
  async recover() {
    // 答案已经存下、还没来得及排队就退出。审批只对当时那一步有效，不能重放。
    for (const ask of [...this.data.asks]) {
      if (ask.kind === 'permit') continue
      const turn = this.book.rows.get(ask.turn)?.entry
      const answer = turn?.type === 'turn' ? turn.asked?.find(a => a.id === ask.id)?.answer : undefined
      if (answer !== undefined) await this.answer(ask, answer)
    }
    for (const job of [...this.data.jobs]) {
      const turn = this.book.turn(job)
      this.book.rows.get(job.id)!.task ??= job.from ?? job.through
      if (turn.check) this.recoverCheck(job)
      else if (turn.state === 'limited') this.schedule(job)
      else if (turn.state === 'waiting') {
        if (this.data.asks.some(a => a.turn === job.id && a.kind === 'permit')) this.end(job, 'failed', 'lost')
      } else if (turn.agent === 'gemini' && job.lookup?.chat) turn.state = 'queued'
      else if (job.delivery || job.lookup) {
        // 插话写出去后仍可能显示排队。没有回执不代表没做过，由用户决定是否接着做。
        this.end(job, 'failed', 'lost')
      } else turn.state = 'queued'
      this.book.mark(job.id)
    }
    if (!await folder(this.room.dir)) await this.failPending()
    await this.commit()
  }
  private schedule(job: Job) {
    const wait = this.book.turn(job).resumeAt! - this.now()
    this.timers.set(job, setTimeout(() => {
      void this.serial(() => this.resumeDue(job))
    }, Math.max(0, Math.min(wait, 2_147_483_647))))
  }
  async resumeDue(alarm?: Job) {
    if (this.closed) return
    let changed = false
    for (const [job, timer] of this.timers) {
      const turn = this.book.turn(job)
      if (turn.resumeAt! > this.now()) {
        if (job === alarm) this.schedule(job)
        continue
      }
      clearTimeout(timer)
      this.timers.delete(job)
      job.retries++
      retryDelivery(job)
      turn.state = 'queued'
      delete turn.resumeAt
      this.book.mark(job.id)
      changed = true
    }
    if (changed || this.elsewhere.due()) await this.commit()
    else if (!alarm) {
      await this.guards.settle(this.book, this.refresh)
      if (this.book.pending) await this.commit()
    }
  }
  private publish() {
    this.changed()
    for (const turn of this.finished.splice(0)) {
      const thread = this.book.rows.get(turn.id)!.thread
      const state = turn.state === 'failed' || turn.check?.state === 'failed' ? 'failed' : 'done'
      if (turn.check) this.options.finished?.(this.room.key, this.room.name, turn.member, state, thread, checkText(turn.check))
      else this.options.finished?.(this.room.key, this.room.name, turn.member, state, thread)
    }
  }
  private async finish(job: Job, outcome: Outcome) {
    clearTimeout(this.timers.get(job))
    this.timers.delete(job)
    this.streaming.delete(job.id)
    const seat = this.book.seat(job.thread, job.member)
    const live = this.live.get(seat)
    if (live?.job === job) seat.workedAt = this.now()
    if (live?.steering?.job === job) {
      delete live.steering
      if (outcome.type === 'merged') {
        const active = live.job!
        active.extra = [...active.extra ?? [], ...inputs(job)]
        this.book.rows.get(active.id)!.task = this.book.rows.get(job.id)!.task!
        this.book.mark(active.id)
        this.book.turn(job).continued = active.id
        return this.end(job, 'done')
      }
      // 插话已经写出，迟到的结果没有独立回合号。主任务说完就收掉这条连接。
      live.reopen = true
    }
    if (outcome.type === 'stop') {
      if (live?.job === job) {
        this.detach(live)
        outcome.stopping.push(live)
      }
      return this.end(job, 'stopped')
    }
    if (live?.job === job) {
      const queued = outcome.type === 'done' && !live.reopen && live.adapter?.queues ? live.steering?.job : undefined
      if (queued) {
        // 助手已经收下插话，上一段结束后会自行接着做。
        live.job = queued
        delete live.steering
        delete live.noSteer
        delete live.output
        this.book.turn(queued).state = 'running'
        this.book.mark(queued.id)
      } else if (outcome.type === 'failure' || live.reopen || live.research) await this.close(live)
      else this.idle(live)
    }
    if (outcome.type === 'failure') {
      const turn = this.book.turn(job)
      if (!job.renewed && live?.resuming && outcome.gone) {
        renew(seat)
        job.renewed = true
        delete job.delivery
        turn.state = 'queued'
        this.book.mark(job.id)
        return
      }
      if (outcome.problem === 'quota' && job.retries < 5) {
        const reset = outcome.reset ?? resetTime(outcome.message, this.now()) ??
          (await this.options.quotas().catch(() => [])).find(q => q.agent === turn.agent && q.state === 'out')?.resetsAt
        const expired = reset !== undefined && reset <= this.now()
        if (reset && (!expired || !job.retriedExpired)) {
          if (expired) job.retriedExpired = true
          this.clearAsks(job)
          turn.state = 'limited'
          turn.resumeAt = reset
          this.book.mark(job.id)
          this.schedule(job)
          return
        }
      }
      return this.end(job, 'failed', outcome.problem, outcome.message)
    }
    if (seat.agent === 'gemini' || job.delivery === 'received') this.done(job)
    else this.end(job, 'failed', 'lost')
  }

  private stream(job?: Job) {
    if (job) this.streaming.add(job.id)
    this.notify ??= setTimeout(() => {
      delete this.notify
      this.changed()
    }, 100)
    this.flush ??= setTimeout(() => {
      void this.serial(async () => {
        delete this.flush
        if (this.closed) return
        for (const id of this.streaming) this.book.mark(id)
        this.streaming.clear()
        await this.book.save()
      })
    }, 10_000)
  }

  private signal(live: Live, event: Signal) {
    void this.serial(async () => {
      // 停下或换进程后，旧连接的结束事件不能再派生接力。
      if (!this.active(live)) return
      const { seat, job } = live
      if (event.type === 'step' || event.type === 'done') this.working()
      if (event.type === 'context' || event.type === 'compacted') {
        if (event.type === 'context') {
          const previous = seat.context
          seat.context = event.fraction
          // 有的助手自动整理后只上报占比下降，迟到的回执也不能证明旧说明还在。
          if (previous === undefined || event.fraction >= previous) return this.stream()
        }
        delete seat.delivered
        if (job) this.waitingReceipt.delete(job)
        if (live.steering) this.waitingReceipt.delete(live.steering.job)
      } else if (event.type === 'session') {
        if (seat.session !== event.id) delete seat.delivered
        seat.session = event.id
        if (!this.data.sessions?.includes(event.id)) this.data.sessions = [...this.data.sessions ?? [], event.id]
        // 启动时的会话号跟待回执一起登记，连接建立前没有任务写出。
        if (job && this.book.turn(job).state === 'starting') return
      } else if (event.type === 'failure' || event.type === 'done') {
        if (live.compacting) seat.workedAt = this.now()
        if (job) await this.finish(job, event)
        else if (event.type === 'failure' || live.reopen) await this.close(live)
        else this.idle(live)
      } else if (!job) {
        if (event.type === 'permit') event.respond(false)
        return
      } else if (event.type === 'received' || event.type === 'rejected') {
        const sent = event.id === job.id ? job : live.steering?.job
        if (!sent || sent.id !== event.id) return
        const delivered = this.waitingReceipt.get(sent)
        this.waitingReceipt.delete(sent)
        if (event.type === 'received') {
          if (delivered) seat.delivered = delivered
          sent.delivery = 'received'
          delete sent.uncertain
          delete seat.past
          delete seat.rolledBack
          delete seat.reread
          if (!sent.answer) seat.seen = Math.max(seat.seen, sent.through)
          delete live.resuming
          if (sent !== job) await this.finish(sent, { type: 'merged' })
          if (seat.session) job.received = { session: seat.session, count: inputs(job).length }
        } else {
          if (sent.delivery === 'pending') delete sent.delivery
          if (sent !== job) {
            job.phone = live.steering!.before
            delete live.steering
          }
          live.noSteer = true
        }
      } else if (event.type === 'permit') {
        if (!await this.permit(job, event)) return
      } else if (event.type === 'cancel') {
        this.cancel(job, event.request)
      } else if (event.type === 'break') {
        live.output?.separate()
        return
      } else if (event.type === 'text' || event.type === 'step') {
        const output = live.output ??= new TurnOutput(this.book.turn(job), this.room.members, job)
        if (event.type === 'step') {
          if (event.state !== 'failed' && (event.kind === 'edit' || event.kind === 'command' && event.text && !readOnlyCommand(event.text))) {
            this.guards.touched(this.book, job)
          }
          output.step(this.step(job, event))
        } else if (event.text) output.append(event.text, event.block)
        return this.stream(job)
      }
      await this.commit()
    })
  }

  /**
   * 歇了半小时、记忆又用过一半多：接着原来那段，每一步都要把读过的文件和命令输出从头重读。
   * 换一段新的，带上用户原话和岗位结论，全文按需读附件。回答提问、接着没做完的，不换。
   */
  private stale(seat: Seat, job: Job) {
    if (!seat.session || (seat.context ?? 0) < 0.55 || job.retries || job.continues || job.answer ||
      job.received || job.delivery || job.uncertain) return false
    const last = this.book.topic(seat.thread).latest.get(seat.member)
    return last?.state === 'done' && this.now() - last.endedAt! >= 30 * 60_000 && !this.data.asks.some(ask => ask.turn === last.id)
  }

  private disabled(seat: Seat) { return this.options.disabled().includes(seat.agent) }

  private async open(live: Live) {
    const seat = live.seat
    if (seat.agent === 'gemini') return
    try {
      const member = this.room.members.find(m => m.name === seat.member)!
      const defaults = await this.options.defaults(member)
      if (!await folder(this.room.dir)) return this.signal(live, { type: 'failure', problem: 'other', message: sendProblems.folder })
      if (!this.active(live)) return
      if (this.disabled(seat)) return this.signal(live, { type: 'failure', problem: 'missing', message: '' })
      const adapter = live.adapter = new adapters[seat.agent]({
        launch: this.options.launch[seat.agent], dir: this.room.dir, emit: event => this.signal(live, event),
        model: member.model === 'default' ? '' : member.model || defaults.model || '',
        effort: member.effort === 'default' ? '' : member.effort ?? defaults.effort ?? '',
        context: defaults.context ?? 0,
      })
      live.resuming = !!seat.session
      await adapter.open(seat.session)
      await this.serial(async () => {
        if (!this.active(live)) return
        if (this.disabled(seat)) return this.signal(live, { type: 'failure', problem: 'missing', message: '' })
        if (live.compacting) adapter.compact()
        else if (live.job) { await this.deliver(live, live.job); await this.commit() }
      })
    } catch (e) {
      this.signal(live, failure(e))
    }
  }
  async compact(thread: string) {
    if (this.data.jobs.some(j => j.thread === thread)) return false
    const seats = this.data.seats.filter(s => s.thread === thread && s.session && !this.disabled(s) &&
      this.room.members.some(m => m.name === s.member && m.agent === s.agent))
    if (!seats.length || seats.some(s => this.live.get(s)?.compacting || this.elsewhere.progress(s)?.running)) return false
    // 整理可能在监控台退出后才完成，必须在请求发出前让旧回执失效。
    const receipts = seats.map(seat => seat.delivered)
    for (const seat of seats) delete seat.delivered
    if (!await this.book.accept(this.data)) {
      seats.forEach((seat, i) => { if (receipts[i]) seat.delivered = receipts[i] })
      return false
    }
    for (const seat of seats) {
      if (this.disabled(seat)) continue
      const live = this.live.get(seat) ?? { seat }
      this.live.set(seat, live)
      live.compacting = true
      clearTimeout(live.timer)
      if (live.adapter) live.adapter.compact()
      else void this.open(live)
    }
    this.changed()
    return true
  }

  private async research(live: Live, job: Job) {
    const turn = this.book.turn(job)
    if (!job.question?.trim()) {
      await this.finish(job, { type: 'failure', problem: 'other', message: '没有要调研的问题。' })
      return
    }
    const runner = live.research = new ResearchJob(this.options.home, this.now, this.options.research)
    turn.state = 'running'
    const at = turn.startedAt!
    const send = !job.lookup?.chat
    if (send) job.lookup = firstLookup(at, false)
    try { await this.book.save() } catch (error) {
      this.detach(live)
      turn.state = 'queued'
      throw error
    }
    if (this.disabled(live.seat)) return this.finish(job, { type: 'failure', problem: 'missing', message: '' })
    void runner.run({ question: job.question, deep: false, at, state: 'running' }, job.lookup, send, lookup =>
      this.serial(async () => {
        if (!this.active(live)) return false
        job.lookup = lookup
        await this.book.save()
        return !this.disabled(live.seat)
      })).then(result => this.serial(async () => {
      if (!this.active(live)) return
      if (result.state === 'done') {
        turn.text = result.text
        live.seat.seen = Math.max(live.seat.seen, job.through)
        await this.finish(job, { type: 'done' })
      } else await this.finish(job, { type: 'failure', problem: 'other', message: '调研未完成，' + reasons[result.why] + '。' })
      await this.commit()
    }))
  }
  private async deliver(live: Live, job: Job) {
    const turn = this.book.turn(job), active = live.job!
    let prepared
    try {
      prepared = await preparePrompt(this.book, job, live.seat)
    } catch {
      return this.finish(job, { type: 'failure', problem: 'other', message: '交接全文没能存进群附件。' })
    }
    const { text, delivered } = prepared
    if (!text) {
      await this.finish(job, { type: 'failure', problem: 'other', message: '这条消息太长或原话不完整，请拆成几条再发。' })
      return
    }
    const previous = job.delivery, phone = active.phone
    if (active === job) {
      delete live.output
      turn.state = 'running'
      this.book.mark(job.id)
    } else active.phone = stricter(active.phone, job.phone)
    // 先把待回执和手机限制一起保存。收到匹配的回执，才能移出插话队列、推进已读。
    job.delivery ??= 'pending'
    const undo = () => {
      active.phone = phone
      if (!previous) delete job.delivery
    }
    try { await this.book.save() } catch (error) {
      undo()
      if (active === job) {
        this.idle(live)
        turn.state = 'queued'
      }
      throw error
    }
    if (this.disabled(live.seat)) {
      undo()
      return this.finish(job, { type: 'failure', problem: 'missing', message: '' })
    }
    if (!live.adapter!.writable) {
      undo()
      this.signal(live, { type: 'failure', problem: 'lost', message: '' })
      return
    }
    delete job.reread
    this.waitingReceipt.set(job, delivered)
    if (active === job) live.adapter!.prompt(text, job.id)
    else if (live.adapter!.steerable) {
      live.steering = { job, before: phone }
      live.adapter!.steer(text, job.id)
    } else undo()
  }
  override async commit() {
    await this.releasePermits()
    for (const id of this.streaming) {
      const entry = this.book.rows.get(id)!.entry
      if (entry.type === 'turn' && entry.state !== 'running') this.streaming.delete(id)
    }
    if (!this.streaming.size) {
      clearTimeout(this.flush)
      delete this.flush
    }
    let available: boolean | undefined
    const occupied = new Set<Seat>()
    const opening: { seat: Seat; job: Job }[] = []
    for (const job of [...this.data.jobs]) {
      const seat = this.book.seat(job.thread, job.member)
      const turn = this.book.turn(job)
      let live = this.live.get(seat)
      if (live?.steering?.job === job) continue
      if (turn.state === 'queued' && !(available ??= await folder(this.room.dir))) {
        this.end(job, 'failed', 'other', sendProblems.folder)
        continue
      }
      if (turn.state === 'queued' && this.disabled(seat)) {
        this.end(job, 'failed', 'missing')
        continue
      }
      if (occupied.has(seat)) {
        if (turn.state === 'queued' && live?.job?.delivery === 'received' && !live.steering && !live.noSteer && !live.reopen &&
          this.book.turn(live.job).state === 'running' && live.adapter?.steerable) {
          await this.deliver(live, job)
        }
        continue
      }
      occupied.add(seat)
      if (turn.state !== 'queued' || live?.compacting) continue
      const outside = this.elsewhere.progress(seat)
      if (this.elsewhere.wait(seat, job, outside)) {
        // 等别处做完时不占着项目，也不排在别的群前面。
        if (turn.projectWait) {
          delete turn.projectWait
          this.book.mark(job.id)
        }
        continue
      }
      const member = this.room.members.find(m => m.name === job.member)!
      if (this.beforeStart(job, member) && this.enter(job) !== true) continue
      if (seat.agent === 'gemini' && !job.lookup?.chat && !turn.asked?.some(a => a.kind === 'research' && a.answer === job.question)) {
        this.ask(job, 'research', job.question ?? '', [])
        continue
      }
      // 休眠期间空闲计时器可能还没执行。关完旧连接才能给新会话派活。
      if (seat.agent !== 'gemini' && !live?.job && (outside || this.stale(seat, job))) {
        if (live) await this.close(live)
        live = undefined
        // 别处有新内容时，重新接入同一条对话才能看到它。
        if (!outside) renew(seat)
      }
      if (!live && seat.agent !== 'gemini') {
        opening.push({ seat, job })
        continue
      }
      turn.startedAt ??= this.now()
      this.book.mark(job.id)
      const next: Live = live ?? { seat }
      this.live.set(seat, next)
      clearTimeout(next.timer)
      next.job = job
      if (seat.agent === 'gemini') await this.research(next, job)
      else await this.deliver(next, job)
    }
    await this.guards.settle(this.book, this.refresh)
    await this.book.save()
    this.elsewhere.schedule(() => { void this.serial(() => this.resumeDue()) })
    // 保存失败时保持排队，同号核对还能接着发。
    for (const live of opening) {
      this.live.set(live.seat, live)
      const turn = this.book.turn(live.job)
      turn.startedAt ??= this.now()
      turn.state = 'starting'
      void this.open(live)
    }
    this.publish()
  }
}
