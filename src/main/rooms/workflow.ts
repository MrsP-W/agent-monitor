import { realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { permitOptions } from '../../shared/dispatch.ts'
import type { RoomAsk, RoomTurn, TurnProblem } from '../../shared/rooms.ts'
import { finishText, projectFile, question, targets } from './content.ts'
import type { RoomsOptions, Signal } from './protocol.ts'
import { asked, inputs, retryDelivery, stricter, type Book, type Job } from './store.ts'

type Permit = Extract<Signal, { type: 'permit' }>

export abstract class Workflow {
  protected finished: RoomTurn[] = []
  protected permits = new Map<string, Permit>()
  constructor(readonly book: Book, protected options: RoomsOptions) {}
  get room() { return this.book.room }
  get data() { return this.book.data }
  get now() { return this.options.now }

  reserve(thread: string, member: string, phone: Job['phone'], body: string, source?: RoomTurn | 'user', sequence = this.data.sequence, retry?: Job) {
    const target = this.room.members.find(m => m.name === member)
    if (!target) return
    if (source === 'user') {
      const ask = this.data.asks.find(a => a.thread === thread && a.member === member && a.kind === 'question')
      if (ask) {
        const waiting = this.data.jobs.find(j => j.id === ask.turn)!
        phone = stricter(phone, waiting.phone)
        this.end(waiting, 'done')
      }
    }
    const from = source === 'user' ? undefined : source
    const origin = from && this.book.rows.get(from.id)!
    const task = origin?.task ?? sequence
    if (from && this.stalled(task, from.member, member)) {
      from.text += '\n\n' + from.member + '和' + member + '来回请了几次，没有新进展，先停下了。要继续就说一声。'
      this.book.latest(thread, from, this.now())
      return
    }
    const id = randomUUID(), at = this.now()
    if (from) this.book.add(thread, { id: randomUUID(), type: 'handoff', at, from: from.member, to: member, turn: from.id })
    const job: Job = retry ? { ...retry, id, retries: 0, phone: stricter(phone, retry.phone) }
      : { id, thread, member, phone, from: origin?.sequence ?? sequence, through: this.data.sequence, retries: 0 }
    if (from?.agent === 'gemini') job.continues = from.id
    const supplement = retry && body.trim()
    if (retry) {
      delete job.renewed
      delete job.retriedExpired
      delete job.handoffFrom
      retryDelivery(job)
      if (supplement) job.extra = [...job.extra ?? [], sequence]
      if (target.agent !== 'gemini' || supplement) delete job.lookup
    }
    this.data.jobs.push(job)
    this.book.add(thread, { id, at, type: 'turn', member, agent: target.agent, state: 'queued', steps: [], stepCount: 0, text: '' }).task = task
    if (target.agent === 'gemini') {
      if (job.lookup?.chat) job.lookup = { ...job.lookup, reads: 0 }
      if (retry) {
        const required = new Set(inputs(retry))
        job.question ??= [...required].sort((a, b) => a - b).flatMap(sequence => {
          const entry = this.book.bySequence(thread, sequence)?.entry
          return !entry || entry.type === 'handoff' ? [] : [question(entry.text, this.room.members, member, entry.type === 'turn')]
        }).join('\n')
        if (supplement) job.question += '\n' + supplement
      }
      job.question ??= question(body, this.room.members, member, !!from)
      if (from) job.requester = from.member
      this.ask(job, 'research', job.question, [])
    }
    return job
  }
  private stalled(task: number, from: string, to: string) {
    // 倒数第二次同向接力以后没有新动作，才算连续两次没有进展。
    let last = 0, previous = 0
    for (const { entry, sequence } of this.book.rows.values()) {
      if (entry.type !== 'handoff' || entry.from !== from || entry.to !== to || this.book.rows.get(entry.turn)?.task !== task) continue
      previous = last
      last = sequence
    }
    if (!previous) return false
    const before = new Set<string>(), after = new Set<string>()
    for (const row of this.book.rows.values()) {
      if (row.task !== task) continue
      for (const step of Object.values(row.steps ?? {})) {
        if (step.state !== 'ok') continue
        if (step.kind === 'edit' && row.sequence > previous) return false
        const seen = row.sequence > previous ? after : before
        seen.add(step.kind + ':' + step.text)
      }
    }
    return [...after].every(step => before.has(step))
  }

  protected ask(job: Job, kind: RoomAsk['kind'], text: string, options: string[], permit?: Permit | Pick<Permit, 'permit' | 'detail'>) {
    const turn = this.book.turn(job), id = randomUUID()
    const ask: RoomAsk = { id, kind, text, options, at: this.now(), member: job.member, agent: turn.agent, thread: job.thread, turn: job.id }
    if (permit) {
      if ('respond' in permit) this.permits.set(id, permit)
      ask.permit = permit.permit
      ask.detail = permit.detail
    }
    this.data.asks.push(ask)
    const history = turn.asked ??= []
    history.push(asked(ask))
    turn.state = 'waiting'
    this.book.mark(job.id)
  }
  protected clearAsks(job: Job) {
    this.data.asks = this.data.asks.filter(a => {
      if (a.turn !== job.id) return true
      this.permits.delete(a.id)
      return false
    })
  }
  protected async allowed(job: Job, p: Permit) {
    if (p.readOnly && p.reads) {
      const { dir } = this.room, cwd = p.cwd ?? dir
      // 用户上传和岗位交接的附件都在项目文件夹外，按本群的附件目录核对。
      const files = await realpath(join(this.book.path, 'files')).catch(() => '')
      const visible = async (path: unknown) => {
        if (typeof path !== 'string' || !path || path.split('/').includes('..')) return false
        const file = resolve(dir, cwd, path)
        if (await projectFile(dir, file, true)) return true
        return !!files && (await realpath(file).catch(() => '')).startsWith(files + sep)
      }
      if (await projectFile(dir, cwd, true) && (await Promise.all(p.reads.map(visible))).every(Boolean)) return true
    }
    const access = job.phone === 'ask' || this.room.members.find(m => m.name === job.member)?.readOnly ? 'ask' : this.room.access
    if (access === 'all' && !job.phone) return true
    return access !== 'ask' && p.paths.length > 0 && (await Promise.all(p.paths.map(path => projectFile(this.room.dir, path)))).every(Boolean)
  }
  protected abstract grant(job: Job, permit: Permit, explicit: boolean): Promise<void>
  protected async permit(job: Job, p: Permit) {
    if (await this.allowed(job, p)) {
      await this.grant(job, p, false)
      return !p.readOnly
    }
    this.ask(job, 'permit', p.text, p.permit.scope === 'turn' ? ['允许这一轮', permitOptions[1]] : [...permitOptions], p)
    return true
  }
  protected cancel(job: Job, request: string | number) {
    const ask = this.data.asks.find(a => a.turn === job.id && this.permits.get(a.id)?.request === request)
    if (!ask) return
    this.data.asks.splice(this.data.asks.indexOf(ask), 1)
    this.permits.delete(ask.id)
    if (!this.data.asks.some(a => a.turn === job.id)) this.book.turn(job).state = 'running'
    this.book.mark(job.id)
  }
  async reconsider() {
    for (const [id, p] of this.permits) {
      const ask = this.data.asks.find(a => a.id === id)!
      const job = this.data.jobs.find(j => j.id === ask.turn)!
      if (await this.allowed(job, p)) await this.answer(ask, ask.options[0]!)
    }
  }

  protected abstract checkAnswer(job: Job, allow: boolean): Promise<void>
  async answer(ask: RoomAsk, text: string) {
    const job = this.data.jobs.find(j => j.id === ask.turn)!
    const turn = this.book.turn(job)
    const permit = this.permits.get(ask.id)
    if (ask.kind === 'permit' && (!permit && !job.checkRequest || !ask.options.includes(text))) return false
    const allow = text === ask.options[0]
    const index = this.data.asks.indexOf(ask)
    const record = turn.asked!.find(a => a.id === ask.id)!
    // 先记住答案，再交给助手。存不下来时，原来的问题和允许按钮还可以用。
    if (record.answer === undefined) {
      record.answer = text
      this.book.mark(job.id)
      // 以后是否还要问和这次回答一起登记，不能在后一次写盘时再放宽权限。
      const check = job.checkRequest
      const next = check && !check.once
        ? { ...this.data, checkChoice: { digest: check.digest, allow } } : this.data
      try { await this.book.saveInput(next) } catch (error) {
        delete record.answer
        throw error
      }
    }
    this.data.asks.splice(index, 1)
    this.book.mark(job.id)
    if (job.checkRequest) await this.checkAnswer(job, allow)
    else if (permit) {
      if (!this.data.asks.some(a => a.turn === job.id)) turn.state = 'running'
      this.permits.delete(ask.id)
      if (allow) await this.grant(job, permit, true)
      else permit.respond(false)
    } else if (ask.kind === 'research') {
      if (!text.trim()) this.end(job, 'stopped')
      else {
        if (record.text !== text) {
          record.detail = record.text
          record.text = text
          delete job.lookup
        }
        job.question = text
        turn.state = 'queued'
      }
    } else {
      this.end(job, 'done')
      const reply = this.book.add(job.thread, { type: 'post', text, id: randomUUID(), at: this.now() }, [job.member])
      reply.answerFor = job.member
      this.reserve(job.thread, job.member, job.phone, text)
      // 等用户答复期间另发的话仍在排队，回答优先送回正在等它的会话。
      const next = this.data.jobs.pop()!
      if (job.repair) next.repair = job.repair
      next.continues = job.id
      next.through = job.through
      if (job.from !== undefined) next.from = job.from
      next.extra = [...job.extra ?? [], reply.sequence]
      if (job.received) next.received = job.received
      if (job.phone) reply.phone = job.phone
      this.data.jobs.unshift(next)
    }
    return true
  }
  protected end(job: Job, state: 'done' | 'stopped' | 'failed', problem?: TurnProblem, reason?: string) {
    const turn = this.book.turn(job)
    delete job.elsewhereUntil
    const asked = turn.asked?.some(a => a.kind === 'question')
    const row = this.book.rows.get(job.id)!
    if (job.phone) row.phone = job.phone
    if (state !== 'done') {
      row.unfinished = job
      // 留在群里供人查看，后面的任务不能把已取消的原话当作新消息再捎带过去。
      const source = job.from !== undefined ? this.book.bySequence(job.thread, job.from) : this.book.history(job.thread).findLast(r =>
        r.sequence <= job.through && (r.entry.type === 'post' || r.entry.type === 'turn' && r.entry.member !== job.member))
      if (source) {
        job.from = source.sequence
        const cancelled = source.cancelled ??= []
        if (!cancelled.includes(job.member)) cancelled.push(job.member)
        this.book.mark(source.entry.id)
      }
    }
    if (state !== 'done' && job.repair && !this.data.jobs.some(j => j !== job && j.thread === job.thread)) {
      turn.check = { ...job.repair.failure, reason: state === 'stopped' ? '发现问题后，修复已停下' : '发现问题后，岗位没能修完' }
    }
    if (state === 'failed' || turn.check) this.finished.push(turn)
    delete turn.projectWait
    turn.state = state
    turn.endedAt = this.now()
    // 这一段已经收尾，没等到结果的步骤不能还写着在做。
    for (const step of [...turn.steps, ...Object.values(this.book.rows.get(job.id)!.steps ?? {})]) if (step.state === 'running') step.state = 'unknown'
    delete turn.resumeAt
    if (problem) turn.problem = problem
    if (reason && problem === 'other') {
      const message = reason.trim().replace(/\s+/gu, ' ').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')
      // 错误只另起一行，和上一句仍是同一段，不能跟过程一起折叠。
      if (turn.progress && turn.progress.at(-1)?.paragraph === turn.text.split('\n\n').length - 1) turn.progress.pop()
      turn.text += (turn.text ? '\n' : '') + message
    }
    this.clearAsks(job)
    this.data.jobs.splice(this.data.jobs.indexOf(job), 1)
    this.book.mark(job.id)
    if (turn.check || turn.text && !asked) {
      this.book.advance(row)
      this.book.latest(job.thread, turn, turn.endedAt)
    }
  }
  protected done(job: Job) {
    const turn = this.book.turn(job)
    this.clearAsks(job)
    if (turn.agent === 'gemini') {
      this.end(job, 'done')
      if (job.requester) this.reserve(job.thread, job.requester, job.phone, turn.text, turn)
    } else {
      const ask = finishText(this.book, job, this.now())
      if (ask) {
        this.ask(job, 'question', ask.text, ask.options)
        const row = this.book.rows.get(job.id)!
        this.book.advance(row)
        if (job.phone) row.phone = job.phone
        job.extra = [...job.extra ?? [], row.sequence]
        if (job.received) job.received.count = inputs(job).length
        this.book.latest(job.thread, turn, this.now())
      } else this.end(job, 'done')
      for (const member of targets(turn.text.slice(job.handoffFrom), this.room.members, job.member)) {
        this.reserve(job.thread, member, job.phone, turn.text, turn)
      }
    }
    // 接力和调研回传都排好后，才能确定这是不是话题的最后一棒。
    if (job.repair) for (const next of this.data.jobs) {
      if (next.thread === job.thread && !next.repair && this.book.rows.get(next.id)!.task === this.book.rows.get(job.id)!.task) {
        next.repair = { round: job.repair.round, failure: job.repair.failure }
      }
    }
    if (!this.data.jobs.some(j => j.thread === job.thread)) this.completed(job)
  }
  protected abstract completed(job: Job): void
  protected step(job: Job, signal: Extract<Signal, { type: 'step' }>) {
    const { id, kind, text, state } = signal
    const row = this.book.rows.get(job.id)!
    const steps = row.steps ??= {}
    const previous = steps[id]
    steps[id] = { at: previous?.at ?? this.now(), kind, text: text || previous?.text || '', state }
    const turn = this.book.turn(job)
    const all = Object.values(steps)
    turn.steps = all.slice(-5)
    turn.stepCount = all.length
    return !previous
  }
}
