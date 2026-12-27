import { sessionSource } from '../../shared/native-decision.ts'
import { roomLogDelay, type Room, type RoomActivity, type RoomProgress } from '../../shared/rooms.ts'
import type { Book, Job, Seat } from './store.ts'

const silence = 10 * 60_000

export function validActivity(rows: unknown, listed: string[], now: number): rows is RoomActivity[] {
  if (!Array.isArray(rows) || rows.length > listed.length) return false
  const ids = new Set(listed)
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).length !== 6 || !ids.delete(row.id) ||
      typeof row.session !== 'string' || !/^[a-z0-9_-]{1,128}$/iu.test(row.session) || sessionSource(row.id) !== row.agent ||
      !['chatgpt', 'claude', 'cli', 'other'].includes(row.place) ||
      !Number.isSafeInteger(row.at) || row.at <= 0 || row.at > now ||
      !Number.isSafeInteger(row.runningAt) || row.runningAt < 0 || row.runningAt > row.at) return false
  }
  return true
}

export function indexActivity(rows: RoomActivity[]) {
  const index = new Map<string, RoomActivity | undefined>()
  for (const row of rows) {
    const key = row.agent + ':' + row.session.toLowerCase()
    // 同一编号出现在两个记录目录时，岗位没有留下目录，不能任选其中一个。
    index.set(key, index.has(key) ? undefined : row)
  }
  return index
}

export class Elsewhere {
  private rows = new Map<Seat, RoomActivity>()
  private alarm?: NodeJS.Timeout
  constructor(private book: Book, private now: () => number, private local: (seat: Seat) => boolean) {}

  update(index: ReturnType<typeof indexActivity>) {
    let changed = false
    for (const seat of this.book.data.seats) {
      if (!seat.session) continue
      const next = index.get(seat.agent + ':' + seat.session.toLowerCase())
      const old = this.rows.get(seat)
      if (old?.id === next?.id && old?.at === next?.at && old?.runningAt === next?.runningAt && old?.place === next?.place) continue
      if (next) this.rows.set(seat, next)
      else this.rows.delete(seat)
      changed = true
    }
    return changed
  }

  private workedAt(seat: Seat) {
    const last = this.book.topic(seat.thread).latest.get(seat.member)
    return seat.workedAt ?? (last?.agent === seat.agent ? last.endedAt : undefined) ?? 0
  }

  progress(seat: Seat): RoomProgress | undefined {
    const row = this.rows.get(seat)
    if (!row || row.session.toLowerCase() !== seat.session?.toLowerCase() || this.local(seat)) return
    const worked = this.workedAt(seat)
    // 比记录里的发生时间，不能拿总览读到这条记录的时间当作新进展。
    const after = worked ? worked + roomLogDelay : 0
    if (row.at <= after) return
    const running = row.runningAt > after && this.now() < row.runningAt + silence
    return { id: row.id, at: row.at, place: row.place, member: seat.member, running }
  }

  show(room: Room) {
    for (const seat of this.rows.keys()) {
      if (!room.members.some(m => m.name === seat.member && m.agent === seat.agent)) continue
      const progress = this.progress(seat)
      const thread = room.threads.find(t => t.id === seat.thread)
      if (thread && progress) (thread.elsewhere ??= []).push(progress)
    }
  }

  wait(seat: Seat, job: Job, progress: RoomProgress | undefined) {
    const row = this.rows.get(seat)
    if (progress?.running && row) {
      // 旧群只记了最后一次结束的时间。停下排队的消息也算结束，先记住真正干活的时间。
      seat.workedAt ??= this.workedAt(seat)
      job.elsewhereUntil = row.runningAt + silence
    } else if (row || !seat.session || (job.elsewhereUntil ?? 0) <= this.now()) {
      // 重开后首份清单还没到时，沿用排队时记下的期限。
      delete job.elsewhereUntil
    }
    return job.elsewhereUntil !== undefined
  }

  due() {
    return this.book.data.jobs.some(j => j.elsewhereUntil !== undefined && j.elsewhereUntil <= this.now())
  }
  /** 只在有消息排队时，到期叫醒一次。继续有动静时从那一刻重新算。 */
  schedule(resume: () => void) {
    this.clear()
    let next = Infinity
    for (const job of this.book.data.jobs) next = Math.min(next, job.elsewhereUntil ?? Infinity)
    if (Number.isFinite(next)) this.alarm = setTimeout(resume, Math.max(0, next - this.now()))
  }
  clear() { clearTimeout(this.alarm) }
}

export function roomTime(room: Room) {
  return Math.max(room.latest?.at ?? Math.max(...room.threads.map(t => t.at)),
    ...room.threads.flatMap(t => t.elsewhere?.map(p => p.at) ?? []))
}
