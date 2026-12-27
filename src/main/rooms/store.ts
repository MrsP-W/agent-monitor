import { hash, randomUUID } from 'node:crypto'
import { appendFile, lstat, readFile, readdir, realpath, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../../shared/atomic-write/index.ts'
import { checkText, splitTurn, turnLive, validRoomRecord } from '../../shared/rooms.ts'
import type { Room, RoomAsk, RoomAsked, RoomCheck, RoomEntry, RoomFile, RoomItem, RoomMember, RoomStep, RoomThread, RoomTurn } from '../../shared/rooms.ts'
import type { Lookup } from '../committee-research.ts'

export interface Seat {
  rolledBack?: true
  reread?: true
  thread: string
  member: string
  agent: RoomMember['agent']
  session?: string
  /** 这个岗位上一次在群里实际干到什么时候。 */
  workedAt?: number
  seen: number
  /** 换会话前的已读位置，新会话收到第一次交接后清掉。 */
  past?: number
  context?: number
  delivered?: { fixed: string; items: string }
}
/** 会话接不回来了，下次另开一段。 */
export function renew(seat: Seat) {
  seat.past = seat.seen
  delete seat.session
  delete seat.workedAt
  delete seat.context
  delete seat.delivered
}
export interface Job {
  checkRequest?: { digest: string; once: boolean }
  repair?: { round: number; failure: RoomCheck; direct?: true }
  /** 等到别人做完要重新读文件，重开也保留。 */
  reread?: true
  thread: string
  member: string
  id: string
  /** 手机指令最多自动放行项目内改动，查原因还要逐次确认改动。 */
  phone: boolean | 'ask'
  /** 本次必须交给岗位的原话范围，前面的聊天只是背景。 */
  from?: number
  through: number
  /** 合入的插话、问题和答复只记原话序号。 */
  extra?: number[]
  /** 原会话已经收到前几句，换会话要从头交代。 */
  received?: { session: string; count: number }
  uncertain?: true
  /** 未写入时留空。写入前先记待回执，断电后不能假定对方没收到。 */
  delivery?: 'pending' | 'received'
  retries: number
  elsewhereUntil?: number
  retriedExpired?: true
  renewed?: true
  /** 额度恢复后仍会接着写同一段，之前撤回的点名不能重新生效。 */
  handoffFrom?: number
  /** 答题、接着做或调研回传所接续的回合。 */
  continues?: string
  answer?: string
  question?: string
  requester?: string
  lookup?: Lookup
}
export const stricter = (a: Job['phone'], b: Job['phone']) => a === 'ask' || b === 'ask' ? 'ask' : a || b
export const inputs = (job: Job) => job.from === undefined ? [] : [job.from, ...job.extra ?? []]

/** 上次发送的回执不能算作本次已写出。 */
export function retryDelivery(job: Job) {
  if (job.delivery === 'pending') job.uncertain = true
  delete job.delivery
}

export interface Row {
  /** 同一条用户消息派出的回合共用原话序号，重开后仍能按任务核对接力。 */
  task?: number
  phone?: true | 'ask'
  /** 转派消息中由助手生成的部分到哪里结束，后面是用户的留言。 */
  generated?: number
  transfer?: string
  thread: string
  entry: RoomEntry
  sequence: number
  to?: string[]
  answerFor?: string
  cancelled?: string[]
  retry?: string
  unfinished?: Job
  steps?: Record<string, RoomStep>
}

interface Batch { id: string; rows: Row[] }
interface Registry {
  checkChoice?: { digest: string; allow: boolean }
  room: Room
  charter?: string
  restored?: true
  withdrawn?: true
  pauses?: string[]
  /** 立项书批准时定了只读的岗位种类。群设置、换助手、去掉再加回，都不能超过它。 */
  readOnly?: RoomMember['kind'][]
  /** 旧版搬来的话题：到这个序号为止的都处理过了，只能当背景。 */
  old?: Record<string, number>
  renamed?: string[]
  sequence: number
  count?: number
  /** 各岗位用过的会话，换了也留着，好算今天一共用了多少。 */
  sessions?: string[]
  /** 哪天超过了提醒线，用了多少。 */
  spent?: { day: string; tokens: number }
  jobs: Job[]
  seats: Seat[]
  items: RoomItem[]
  asks: RoomAsk[]
  files: RoomFile[]
  tail?: Batch
}

/** 两边都先取真实路径再比。真实路径已经是磁盘上的大小写，不能再转小写：有的磁盘上 App 和 app 是两个项目。 */
export const projectPath = (path: string) => path.normalize()

export async function folder(dir: string) {
  try { return await realpath(dir) === dir && (await stat(dir)).isDirectory() } catch { return false }
}

export function thread(at: number, title = '新话题'): RoomThread {
  return { id: randomUUID(), title, at, working: 0, asks: 0, unread: false }
}
export const privateFile = { mode: 0o600, dirMode: 0o700, flush: true }
export const author = (e: RoomEntry) => e.type === 'post' ? 'me' : e.type === 'turn' ? e.member : e.from
/** 摘要只有一行，加粗、标题、列表这些记号画不出来，去掉。 */
export const excerpt = (text: string) => text.slice(0, 400).replace(/^\s*(?:#{1,6}|[-*>]|```.*$)\s+|\*\*|`+/gmu, '').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')

export function asked(ask: RoomAsk): RoomAsked {
  const { id, at, kind, text, options, detail, permit } = ask
  return { id, at, kind, text, options, ...permit && { permit }, ...detail !== undefined && { detail } }
}

// 备份只核对，启动和重试才动原件。中文可能断在一个字中间，截断位置必须按原始字节算。
export async function readBatches(path: string, rows: Map<string, Row>, { tail, sequence, count }: Pick<Registry, 'tail' | 'sequence' | 'count'>) {
  const bytes = await readFile(path).catch(error => {
    if (error.code === 'ENOENT') return Buffer.alloc(0)
    throw error
  })
  const lines = bytes.toString().split('\n')
  let last: string | undefined, cut: number | undefined
  const apply = (batch: Batch) => {
    if (!batch?.id || !Array.isArray(batch.rows) || !batch.rows.length ||
      batch.rows.some(row => !row?.entry?.id || !Number.isSafeInteger(row.sequence))) throw new Error('群消息不完整')
    for (const row of batch.rows) rows.set(row.entry.id, row)
    last = batch.id
  }
  for (const [i, line] of lines.entries()) {
    const end = i === lines.length - 1
    if (!line && end) break
    try { apply(JSON.parse(line)) } catch {
      if (!end) throw new Error('群消息不完整')
      cut = bytes.lastIndexOf('\n') + 1
      const fragment = bytes.subarray(cut)
      if (!tail || tail.id === last || !Buffer.from(JSON.stringify(tail)).subarray(0, fragment.length).equals(fragment)) throw new Error('群消息不完整')
    }
  }
  const missing = tail && last !== tail.id ? tail : undefined
  if (missing) apply(missing)
  let latest = 0
  for (const row of rows.values()) latest = Math.max(latest, row.sequence)
  // 只剩最后一批时最大序号仍能对上，还要核对登记时的消息总数。
  if (latest !== sequence || count !== undefined && rows.size !== count) throw new Error('群消息不完整')
  return { cut, newline: cut === undefined && !!lines.at(-1), missing }
}

// 页面按占位顺序翻，提示按最后发言序号读。回答完成会改变后者，不能把页面一起挪动。
class TopicRows {
  history: Row[] = []
  positions = new Map<string, number>()
  ordered: Row[] = []
  private views: ({ text: string | undefined; view: RoomEntry } | undefined)[] = []
  firstPost?: Row
  replies: Row[] = []
  latest = new Map<string, RoomTurn>()
  private ended(turn: RoomTurn) {
    const last = this.latest.get(turn.member)
    if (turn.endedAt && (!last || turn.endedAt > last.endedAt! ||
      turn.endedAt === last.endedAt && this.positions.get(turn.id)! < this.positions.get(last.id)!)) {
      this.latest.set(turn.member, turn)
    }
  }
  changed(entry: RoomEntry) {
    if (entry.type === 'turn' && turnLive(entry.state)) return
    this.views[this.positions.get(entry.id)!] = undefined
    if (entry.type === 'turn') this.ended(entry)
  }
  add(row: Row) {
    this.positions.set(row.entry.id, this.history.length)
    if (row.entry.type === 'turn') this.ended(row.entry)
    if (row.entry.type === 'post') {
      this.firstPost ??= row
      if (row.entry.reply) this.replies.push(row)
    }
    this.history.push(row)
    this.ordered.push(row)
  }
  *recent(through: number) {
    let end = this.ordered.length, start = 0
    while (start < end) {
      const mid = Math.floor((start + end) / 2)
      if (this.ordered[mid]!.sequence <= through) start = mid + 1
      else end = mid
    }
    while (end) yield this.ordered[--end]!
  }
  page(before: string | undefined, until: string | undefined, show: (row: Row) => RoomEntry) {
    const end = before === undefined ? this.history.length : this.positions.get(before)
    const target = until === undefined ? end : this.positions.get(until)
    if (end === undefined || target === undefined || target > end) return
    const start = Math.max(0, Math.min(target, end - 60))
    const entries: RoomEntry[] = []
    for (let i = start; i < end; i++) {
      const row = this.history[i]!
      // 步骤和状态可以在两次落盘之间变化，正文不变也要重新取。
      if (row.entry.type === 'turn' && turnLive(row.entry.state)) {
        entries.push(show(row))
        continue
      }
      const text = row.entry.type === 'handoff' ? undefined : row.entry.text
      let cached = this.views[i]
      if (!cached || cached.text !== text) this.views[i] = cached = { text, view: show(row) }
      entries.push(cached.view)
    }
    return { entries, more: start > 0 }
  }
}

export class Book {
  readonly rows = new Map<string, Row>()
  private topics = new Map<string, TopicRows>()
  private sequences = new Map<number, Row>()
  private savedRows = new Map<string, string>()
  private savedRegistry?: string
  private dirty = new Set<Row>()
  private unsaved = false
  private savedSequence = 0
  get pending() { return this.unsaved || this.dirty.size > 0 }
  private get log() { return join(this.path, 'messages.jsonl') }
  get room() { return this.data.room }
  get path() { return join(this.root, this.room.key) }
  constructor(private root: string, public data: Registry) {}

  static create(root: string, room: Room) {
    return new Book(root, { room, sequence: 0, jobs: [], seats: [], items: [], asks: [], files: [] })
  }
  static async load(root: string, damaged: string[] = []) {
    const dirs = await readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const folders = dirs.filter(d => d.isDirectory() && /^[a-f0-9-]{36}$/.test(d.name))
    const books = await Promise.all(folders.map(dir => Book.loadOne(root, dir.name, damaged).catch(error => {
      console.error('跳过无法读取的群', dir.name, error)
      return null
    })))
    return books.filter(book => book !== null)
  }
  private static async loadOne(root: string, key: string, damaged: string[]) {
    const data: Registry = JSON.parse(await readFile(join(root, key, 'room.json'), 'utf8'))
    if (!validRoomRecord(data, key)) throw new Error('群编号或登记内容不完整')
    const book = new Book(root, data)
    const log = await readBatches(book.log, book.rows, data).catch(error => {
      damaged.push(data.room.name)
      throw new Error('「' + data.room.name + '」的聊天记录读不完整，原件已保留。请到「设置」的「记录备份」里恢复。', { cause: error })
    })
    book.reindex()
    for (const [id, row] of book.rows) book.savedRows.set(id, hash('sha256', JSON.stringify(row)))
    book.savedRegistry = book.registry()
    // 新登记只留编号。老登记里的问题搬进原回合，之后也只写一份。
    data.asks = data.asks.map(ref => {
      const row = book.rows.get(ref.turn)
      if (row?.entry.type !== 'turn') throw new Error('找不到提问的回合')
      const turn = row.entry, history = turn.asked ??= []
      let record = history.find(a => a.id === ref.id)
      if (!record) {
        if (!ref.kind) throw new Error('找不到待回答的问题')
        record = asked(ref)
        history.push(record)
        book.mark(turn.id)
      }
      return { ...record, turn: turn.id, thread: row.thread, member: turn.member, agent: turn.agent }
    })
    for (const job of data.jobs) {
      if (book.rows.get(job.id)?.entry.type !== 'turn' || !data.room.members.some(m => m.name === job.member) ||
        !data.room.threads.some(t => t.id === job.thread)) throw new Error('待处理记录不完整')
    }
    await book.repair(log)
    return book
  }
  private async repair(log: Awaited<ReturnType<typeof readBatches>>) {
    if (log.cut !== undefined) await truncate(this.log, log.cut)
    if (log.newline) await appendFile(this.log, '\n', { flush: true })
    if (log.missing) await this.append(log.missing)
    delete this.data.tail
  }
  private append(batch: Batch) {
    return appendFile(this.log, JSON.stringify(batch) + '\n', { mode: 0o600, flush: true })
  }
  phoneResult(thread: string, id: string, pause: boolean) {
    if (pause) return this.savedRegistry && JSON.parse(this.savedRegistry).pauses?.includes(id) ? 'paused' : undefined
    const row = this.rows.get(id)
    if (this.savedRows.has(id) && row?.thread === thread && row.entry.type === 'post' && row.entry.phone) {
      return row.entry.silent ? 'silent' : 'sent'
    }
  }
  private registry(data = this.data, tail?: Batch) {
    const asks = data.asks.map(({ id, turn }) => ({ id, turn }))
    return JSON.stringify({ ...data, asks, tail })
  }
  async save(data = this.data, staged: Row[] = []) {
    this.unsaved = true
    const tail = this.data.tail
    if (tail) {
      await this.repair(await readBatches(this.log, new Map(), { tail, sequence: this.savedSequence, count: this.data.count! }))
      delete data.tail
    }
    for (const info of data.room.threads) {
      info.working = data.jobs.filter(j => j.thread === info.id).length
      info.asks = data.asks.filter(a => a.thread === info.id).length
    }
    data.count = this.rows.size + staged.filter(r => !this.rows.has(r.entry.id)).length
    const registry = this.registry(data)
    const changed = new Map<Row, string>()
    const dirty = new Set(this.dirty)
    for (const row of staged) {
      const old = this.rows.get(row.entry.id)
      if (old) dirty.delete(old)
      dirty.add(row)
    }
    for (const row of dirty) {
      const digest = hash('sha256', JSON.stringify(row))
      if (digest !== this.savedRows.get(row.entry.id)) changed.set(row, digest)
    }
    // 登记带着待追加的行，断电后才能把送达标记和接力一起补齐。补写副本不参与内容比较。
    const batch = changed.size ? { id: randomUUID(), rows: [...changed.keys()] } : undefined
    if (batch || registry !== this.savedRegistry) {
      const content = batch ? this.registry(data, batch) : registry
      await writeFileAtomic(join(this.path, 'room.json'), content, privateFile)
      this.savedRegistry = registry
      this.data = data
      for (const row of staged) {
        const old = this.rows.get(row.entry.id)
        if (old) {
          old.entry = row.entry
          this.topic(old.thread).changed(old.entry)
        } else {
          this.rows.set(row.entry.id, row)
          this.index(row)
        }
      }
      for (const [row, digest] of changed) this.savedRows.set(row.entry.id, digest)
      if (batch) {
        try { await this.append(batch) } catch (error) {
          this.savedSequence = this.data.sequence
          this.data.tail = JSON.parse(content).tail
          throw error
        }
      }
    }
    this.unsaved = false
    this.dirty.clear()
  }
  // 登记已带着这批原文落盘就算受理。补写旧批次失败不算本次登记成功。
  async saveInput(data = this.data, staged?: Row[]) {
    const prior = this.data.tail
    try { await this.save(data, staged) } catch (error) {
      if (!this.data.tail || this.data.tail === prior) throw error
    }
  }
  // 设置和立项消息只写在草稿里，登记成功后同时换入。保留此前仍需补写的内容。
  async accept(data: Registry, staged?: Row[]) {
    const pending = this.unsaved
    try {
      await this.saveInput(data, staged)
      return true
    } catch {
      this.unsaved = pending
      return false
    }
  }
  // 登记之前只会新增行、收起已有提问或给原回合标上后继。保留正在运行的任务对象，连接还在用它们。
  async register(retry: Row | undefined, add: () => void) {
    const { sequence, jobs, asks, room } = this.data
    const saved = structuredClone([retry, ...asks.filter(a => a.kind === 'question').map(a => this.rows.get(a.turn))])
    const before = { sequence, jobs: jobs.slice(), asks: asks.slice(), room: structuredClone(room), items: this.data.items }
    const dirty = [...this.dirty].map(row => row.entry.id)
    add()
    if (await this.accept(this.data)) return true
    for (const row of this.dirty) if (row.sequence > sequence) this.rows.delete(row.entry.id)
    for (const row of saved) if (row) this.rows.set(row.entry.id, row)
    this.reindex()
    Object.assign(this.data, before)
    if (!this.data.tail) this.data.count = this.rows.size
    this.dirty = new Set(dirty.map(id => this.rows.get(id)!))
    return false
  }
  seat(thread: string, member: string) {
    const agent = this.room.members.find(m => m.name === member)!.agent
    const seats = this.data.seats.filter(s => s.thread === thread && s.member === member)
    let seat = seats.find(s => s.agent === agent)
    if (!seat) {
      seat = { thread, member, agent, seen: this.data.old?.[thread] ?? 0 }
      this.data.seats.push(seat)
      this.unsaved = true
    }
    // 换过助手的，前一个助手处理过的话不能再当新消息交代一遍。
    const seen = Math.max(...seats.map(s => s.seen))
    if (seen > seat.seen) seat.past = seat.seen = seen
    return seat
  }
  turn(job: Job) { return this.rows.get(job.id)!.entry as RoomTurn }
  topic(thread: string) {
    let topic = this.topics.get(thread)
    if (!topic) this.topics.set(thread, topic = new TopicRows())
    return topic
  }
  private reindex() {
    this.topics.clear()
    this.sequences.clear()
    for (const row of this.rows.values()) this.index(row)
    for (const topic of this.topics.values()) topic.ordered.sort((a, b) => a.sequence - b.sequence)
  }
  private index(row: Row) {
    this.topic(row.thread).add(row)
    this.sequences.set(row.sequence, row)
  }
  bySequence(thread: string, sequence: number) {
    const row = this.sequences.get(sequence)
    return row?.thread === thread ? row : undefined
  }
  advance(row: Row) {
    const { ordered } = this.topic(row.thread)
    ordered.splice(ordered.lastIndexOf(row), 1)
    this.sequences.delete(row.sequence)
    row.sequence = ++this.data.sequence
    ordered.push(row)
    this.sequences.set(row.sequence, row)
    this.mark(row.entry.id)
  }
  mark(id: string) {
    const row = this.rows.get(id)!
    this.topic(row.thread).changed(row.entry)
    this.dirty.add(row)
  }
  projectNotice(thread: string, at: number, kind: NonNullable<RoomTurn['projectNotice']>, text: string, changes: RoomTurn['changes']) {
    this.add(thread, { id: randomUUID(), at, type: 'turn', member: '监控台', agent: 'claude', state: 'done',
      projectNotice: kind, text, steps: [], stepCount: 0, ...changes && { changes } })
  }
  add(thread: string, entry: RoomEntry, to?: string[]) {
    const row: Row = { thread, entry, sequence: ++this.data.sequence }
    if (to) row.to = to
    this.rows.set(entry.id, row)
    this.index(row)
    this.dirty.add(row)
    if (entry.type === 'post') this.latest(thread, entry, entry.at)
    return row
  }
  latest(thread: string, entry: Exclude<RoomEntry, { type: 'handoff' }>, at: number) {
    const info = this.room.threads.find(t => t.id === thread)!
    info.at = at
    info.unread = entry.type === 'turn'
    delete info.closed
    const text = entry.type === 'post' ? entry.text : entry.check ? checkText(entry.check) : splitTurn(entry).answer
    this.room.latest = { who: author(entry), text: excerpt(text), at }
  }
  history(thread: string): readonly Row[] { return this.topic(thread).history }
  async attach(name: string, bytes: Uint8Array, kind: RoomFile['kind'], files = this.data.files) {
    const file: RoomFile = { id: randomUUID(), name, size: bytes.byteLength, kind }
    await writeFileAtomic(this.filePath(file), bytes, privateFile)
    files.push(file)
    return file
  }
  hasFile(file: RoomFile) {
    return lstat(this.filePath(file)).then(info => info.isFile(), () => false)
  }
  filePath(file: RoomFile) { return join(this.path, 'files', file.id, file.name) }
}
