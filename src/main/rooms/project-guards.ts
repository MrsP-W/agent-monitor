import { dirname, join } from 'node:path'
import type { RoomChanges, RoomTurn } from '../../shared/rooms.ts'
import { hideSecrets } from '../doing.ts'
import { ProjectHistory, type Work } from './project-history.ts'
import { projectPath, stricter, type Book, type Job } from './store.ts'

interface Place {
  book: Book
  thread: string
  dir: string
  wake: () => void
  starting?: Promise<Work>
  ready?: Work
  writer?: Job
  phone?: Job['phone']
  ending?: Promise<RoomChanges | undefined>
  last?: RoomTurn
  paused?: true
  ended?: true
  timer?: NodeJS.Timeout
}
function overlaps(a: string, b: string) {
  return a === b || a.startsWith(join(b, '/')) || b.startsWith(join(a, '/'))
}
function name(place: Pick<Place, 'book' | 'thread'>) {
  const room = place.book.room
  return hideSecrets(room.name + ' · ' + room.threads.find(t => t.id === place.thread)!.title)
}

// 所有群共用一条登记队列。只登记先后，不在群的写入队列里等另一个话题。
export class ProjectGuards {
  readonly history: ProjectHistory
  private places: Place[] = []
  private undoing?: { dir: string; label: string }
  constructor(store: string, private now: () => number) {
    this.history = new ProjectHistory(join(dirname(store), 'undo-history'), now)
  }

  busy(dir: string) {
    const path = projectPath(dir)
    if (this.undoing && overlaps(this.undoing.dir, path)) return this.undoing.label
    const place = this.places.find(p => overlaps(p.dir, path))
    return place && name(place)
  }
  async undo(book: Book, thread: string, id: string, token: string) {
    const { dir } = book.room
    const owner = this.busy(dir)
    if (owner) return { count: 0, skipped: [], reason: '「' + owner + '」正在改，请等它做完再退回。' }
    this.undoing = { dir: projectPath(dir), label: name({ book, thread }) }
    try { return await this.history.undo(dir, id, token) }
    finally { delete this.undoing; this.wake() }
  }
  private wake() {
    for (const place of this.places) if (!place.starting) place.wake()
  }
  ending(key: string, thread: string) {
    return this.places.find(p => p.book.room.key === key && p.thread === thread && p.ending)?.ending
  }
  current(book: Book, thread: string) {
    return this.places.find(p => p.book === book && p.thread === thread && !p.ending)
  }
  touched(book: Book, job: Job) {
    const place = this.current(book, job.thread)
    if (place) {
      place.writer = job
      place.phone = stricter(place.phone ?? false, job.phone)
    }
  }
  private finish(place: Place) {
    place.ending = place.starting!.then(work => this.history.finish(work))
    void place.ending.then(() => { place.ended = true; place.wake() })
  }
  checked(book: Book, job: Job) {
    const place = this.current(book, job.thread)
    if (place?.starting) {
      place.last = book.turn(job)
      this.finish(place)
    }
  }
  enter(book: Book, job: Job, wake: () => void, writing: boolean) {
    const { thread } = job, dir = projectPath(book.room.dir)
    let place = this.current(book, thread)
    if (!place) {
      place = { book, thread, dir, wake }
      this.places.push(place)
    }
    if (writing) this.touched(book, job)
    if (place.ready) return true
    if (place.starting) return false
    if (this.undoing && overlaps(this.undoing.dir, dir)) return this.undoing.label
    const earlier = this.places.slice(0, this.places.indexOf(place)).filter(p => overlaps(p.dir, dir))
    const blocker = earlier.find(p => p.starting) ?? earlier[0]
    if (blocker) return name(blocker)
    // 存第一份时，其他话题仍可以收发消息、答题和停下。
    place.starting = this.history.begin(book.room.dir)
    void place.starting.then(work => {
      place.ready = work
      if (this.places.includes(place)) wake()
    })
    return false
  }

  async settle(book: Book, wake: () => void, closing = false) {
    for (const place of this.places.filter(p => p.book === book)) {
      clearTimeout(place.timer)
      delete place.timer
      if (place.ending && !place.ended && !closing) continue
      const waiting = book.data.jobs.filter(j => j.thread === place.thread)
      const away = new Set(waiting.filter(j => j.elsewhereUntil !== undefined).map(j => j.member))
      // 岗位的对话正在别处接着跑，等它做完可能要很久，这段时间把项目让给别的话题。
      const jobs = waiting.filter(j => !away.has(j.member))
      if (!closing && !place.ending && jobs.length) {
        // 同一岗位排在提问或额度限制后面的任务，不能把锁延长到下一次开工。
        const current = jobs.filter((j, i) => jobs.findIndex(other => other.member === j.member) === i)
        const states = current.map(j => book.turn(j).state)
        if (!place.starting && jobs.some(j => book.turn(j).projectWait)) continue
        if (place.starting && states.some(s => s === 'running' || s === 'starting')) continue
        if (place.starting && states.includes('queued')) continue
        if (place.starting && states.includes('waiting')) {
          const at = Math.max(...book.data.asks.filter(a => a.thread === place.thread).map(a => a.at))
          const wait = at + 600_000 - this.now()
          if (wait > 0) {
            place.timer = setTimeout(wake, wait)
            continue
          }
          for (const job of current) {
            book.seat(job.thread, job.member).reread = true
            if (book.data.asks.some(a => a.turn === job.id && a.kind === 'permit')) job.reread = true
            book.mark(job.id)
          }
        }
      }
      if (place.starting && !place.ending) {
        // 保存最后一份时仍占着项目，其他群的消息和只读工作不用等磁盘。
        const last = book.history(place.thread).findLast(r => r.entry.type === 'turn' && !r.entry.continued && !r.entry.projectNotice)?.entry
        if (last?.type === 'turn') place.last = last
        // 等额度或许可后可能接着用原回合，前后两段要有各自的退回入口。
        if (waiting.some(j => j.id === last?.id) && !closing) place.paused = true
        if (place.writer) for (const job of waiting) book.seat(job.thread, job.member).reread = true
        this.finish(place)
        if (!closing) continue
      }
      try {
        const changes = await place.ending
        if (changes && (place.writer || changes.count) && place.last) {
          if (place.paused) book.projectNotice(place.thread, this.now(), 'pause', '暂停前的改动，还没核对', changes)
          else {
            place.last.changes = changes
            book.mark(place.last.id)
          }
        }
      } finally {
        this.places.splice(this.places.indexOf(place), 1)
        this.wake()
      }
    }
  }
}
