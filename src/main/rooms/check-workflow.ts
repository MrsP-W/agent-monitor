import type { RoomCheck } from '../../shared/rooms.ts'
import { checkCommand, runCheck, skipped } from './project-check.ts'
import type { ProjectGuards } from './project-guards.ts'
import type { RoomsOptions } from './protocol.ts'
import { stricter, type Book, type Job } from './store.ts'
import { Workflow } from './workflow.ts'

const interrupted = '监控台中途退出'

export abstract class CheckWorkflow extends Workflow {
  protected closed = false
  private checks = new Map<Job, ReturnType<typeof runCheck>>()
  constructor(book: Book, options: RoomsOptions, protected serial: <T>(action: () => Promise<T>) => Promise<T>, protected guards: ProjectGuards) {
    super(book, options)
  }
  protected abstract commit(): Promise<void>

  protected override completed(job: Job) {
    const turn = this.book.turn(job)
    const place = this.guards.current(this.book, job.thread)
    if (!place?.ready || !place.writer && !place.ready.before) {
      if (job.repair) {
        turn.check = { ...job.repair.failure, reason: '上次检查发现问题，修复后没能再核对' }
        this.book.latest(job.thread, turn, this.now())
      }
      this.finished.push(turn)
      return
    }
    // 同一条原话并行派给多个岗位时，最后收工的那个不能盖过前一个的失败或停下。
    const task = this.book.rows.get(job.id)!.task
    if (task !== undefined) for (const row of this.book.topic(job.thread).recent(this.data.sequence)) {
      if (row.sequence <= task) break
      if (row.task !== task || row.entry.type !== 'turn') continue
      if (row.entry.state === 'failed' || row.entry.state === 'stopped') {
        turn.check = skipped(row.entry.state === 'failed' ? '有岗位出错，事情没做完' : '有岗位已停下，事情没做完')
        this.book.latest(job.thread, turn, this.now())
        this.guards.checked(this.book, job)
        return
      }
    }
    // 接力已经排完。沿用最后一段占住项目，也让停下、退出和重开都能找到它。
    this.data.jobs.push(job)
    job.phone = stricter(job.phone, stricter(place.phone ?? false, place.writer?.phone ?? false))
    turn.state = 'running'
    turn.check = { state: 'running', reason: '' }
    this.book.latest(job.thread, turn, this.now())
    this.book.mark(job.id)
    void this.guards.history.changed(place.ready).then(changed => this.serial(async () => {
      if (this.closed || !this.data.jobs.includes(job)) return
      if (typeof changed === 'string') this.completeCheck(job, skipped(changed))
      else if (!changed && !job.repair) this.completeCheck(job)
      else await this.choose(job)
      await this.commit()
    }))
  }

  private async choose(job: Job, approved?: string) {
    const turn = this.book.turn(job)
    const place = this.guards.current(this.book, job.thread)
    if (!place?.ready) return this.completeCheck(job, skipped('等候期间项目已让给其他话题'))
    const command = await checkCommand(this.room.dir).catch(() => '没核对成，项目里的检查命令读不出来')
    if (typeof command === 'string') return this.completeCheck(job, skipped(command))
    const { digest, detail } = command
    turn.check = { state: 'running', reason: '', command: detail }
    this.book.mark(job.id)
    const member = place.writer?.member ?? job.member
    const once = !!job.phone || !!this.room.members.find(m => m.name === member)?.readOnly
    const choice = this.data.checkChoice
    if (once || this.room.access !== 'all') {
      if (choice?.digest === digest && !choice.allow) return this.completeCheck(job, skipped('你选了不核对'))
      if (approved !== digest && (once || choice?.digest !== digest)) {
        job.checkRequest = { digest, once }
        this.ask(job, 'permit', once ? '允许这次运行项目检查吗？选「不核对」也只对这次有效。' : '允许这个群运行项目检查吗？命令不变，以后就按这次的选择办。',
          [once ? '允许这一次' : '同意核对', '不核对'], { detail, permit: { kind: 'check', scope: once ? 'once' : 'unchanged' } })
        return
      }
    }
    turn.state = 'running'
    // 答复已受理。启动状态没能登记时，结束这次核对，不让命令在后台继续跑。
    if (!await this.book.accept(this.data)) return this.completeCheck(job, skipped('没核对成，启动前没能保存群记录'))
    const check = runCheck(this.room.dir, this.options.home, this.options.checkPath?.() ?? process.env.PATH, command)
    this.checks.set(job, check)
    void check.result.then(result => this.serial(async () => {
      if (!this.checks.delete(job)) return
      const round = job.repair?.round ?? 0
      if (result.state === 'failed' && round < 2 && this.room.members.some(m => m.name === member && m.agent !== 'gemini')) {
        const source = this.book.rows.get(place.writer?.id ?? job.id)!
        const fix = this.reserve(job.thread, member, job.phone, '', undefined, source.sequence)!
        fix.continues = source.entry.id
        fix.repair = { round: round + 1, failure: result, direct: true }
        this.book.rows.get(fix.id)!.task = source.task ?? source.sequence
        this.releaseCheck(job)
        this.book.latest(job.thread, turn, this.now())
        this.room.latest!.text = '核对发现问题，已请' + member + '修复'
      } else {
        if (result.state === 'failed' && round === 2) result.reason = '修了两次，项目的检查仍发现问题'
        this.completeCheck(job, result)
      }
      await this.commit()
    }))
  }

  protected override async checkAnswer(job: Job, allow: boolean) {
    const { digest } = job.checkRequest!
    delete job.checkRequest
    if (!allow) this.completeCheck(job, skipped('你选了不核对'))
    else await this.choose(job, digest)
  }
  private releaseCheck(job: Job) {
    const turn = this.book.turn(job)
    this.clearAsks(job)
    this.data.jobs.splice(this.data.jobs.indexOf(job), 1)
    delete turn.check
    turn.state = 'done'
    this.book.mark(job.id)
    return turn
  }
  private completeCheck(job: Job, result?: RoomCheck) {
    const turn = this.releaseCheck(job)
    if (result) turn.check = result
    turn.endedAt = this.now()
    this.guards.checked(this.book, job)
    this.book.latest(job.thread, turn, this.now())
    this.finished.push(turn)
  }
  protected async interruptCheck(job: Job, reason: string) {
    const check = this.checks.get(job)
    this.checks.delete(job)
    check?.stop(reason)
    this.completeCheck(job, check ? await check.result : skipped(reason))
  }
  async newInput(thread: string) {
    const job = this.data.jobs.find(j => j.thread === thread && this.book.turn(j).check)
    if (job) {
      const latest = this.room.latest
      await this.interruptCheck(job, '收到新消息，已停下核对')
      if (latest) this.room.latest = latest
      return true
    }
    return false
  }
  protected async closeChecks() {
    const checks = [...this.checks]
    this.checks.clear()
    await Promise.all(checks.map(async ([job, check]) => {
      check.stop(interrupted)
      this.book.turn(job).check = await check.result
      this.book.mark(job.id)
    }))
  }
  protected recoverCheck(job: Job) {
    const check = this.book.turn(job).check!
    this.completeCheck(job, { ...check, ...skipped(interrupted) })
  }
}
