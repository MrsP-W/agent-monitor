import { randomUUID } from 'node:crypto'
import { readFile, realpath, rm } from 'node:fs/promises'
import { basename, dirname, extname } from 'node:path'
import { charterPrefix } from '../../shared/committee.ts'
import { compareWaitingOrder } from '../../shared/waiting-order.ts'
import { reviewProblem } from '../../shared/room-posts.ts'
import { audience, dayTokenLine, mentions, splitTurn, strangerIn, type Room, type RoomActivity, type RoomAgent, type RoomComment, type RoomDraft, type RoomFile, type RoomItem,
  type RoomMember, type RoomPage, type RoomSend, type RoomsBridge, type SaveRoom, type SendFailure, type SendResult } from '../../shared/rooms.ts'
import { roomNameProblem } from '../../shared/committee.ts'
import { hideSecrets } from '../doing.ts'
import { autoTitle, shownSteps, shownText, validChange } from './content.ts'
import type { RoomsOptions } from './protocol.ts'
import { dayKeyOf } from '../monitor-usage.ts'
import { recordWrites } from '../write-gate.ts'
import { ProjectGuards } from './project-guards.ts'
import { indexActivity, roomTime } from './elsewhere.ts'
import { Scheduler } from './scheduler.ts'
import { author, Book, excerpt, folder, inputs, projectPath, thread, renew, stricter, type Row } from './store.ts'

export { roomLaunchers, type RoomsOptions } from './protocol.ts'

const agents: RoomAgent[] = ['claude', 'codex', 'antigravity', 'gemini']
const images = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.webp', 'webp'], ['.gif', 'gif']])

interface PhoneOrder { origin: 'phone'; id: string; dir: string }
const accepts = (room: Room, dir: string) => room.phone && projectPath(room.dir) === projectPath(dir)

interface Project { caseId: string; charter: string; note?: string }
const readOnlyKinds = (members: RoomMember[]) => members.filter(m => m.readOnly).map(m => m.kind)

function enforceReadOnly(members: RoomMember[], kinds: RoomMember['kind'][]) {
  let changed = false
  for (const member of members) {
    if (!member.readOnly && kinds.includes(member.kind)) {
      member.readOnly = true
      changed = true
    }
  }
  return changed
}

function continuation(book: Book, thread: string, id: string): Pick<RoomSend, 'reply' | 'retry'> {
  // 补写手机回执时，沿用这封信第一次选中的回答。后面可能已经有新的失败或停下。
  const sent = book.rows.get(id)
  if (sent?.entry.type === 'post') {
    if (sent.retry) return { retry: sent.retry }
    return sent.entry.reply ? { reply: sent.entry.reply.id } : {}
  }
  const last = book.history(thread).findLast(row => row.entry.type === 'turn' && !row.entry.continued && !row.entry.projectNotice)
  if (last?.unfinished) return { retry: last.entry.id }
  return last ? { reply: last.entry.id } : {}
}

function shownQuestion<T extends { kind: string; text: string }>(ask: T): T {
  return ask.kind === 'question' ? { ...ask, text: hideSecrets(ask.text) } : ask
}
function shownBody({ entry, generated }: Row) {
  if (entry.type === 'turn') return shownText(entry)
  if (entry.type === 'handoff') return ''
  return generated ? hideSecrets(entry.text.slice(0, generated)) + entry.text.slice(generated) : entry.text
}

// 只缓存脱敏后的只读副本，避免长距离跳转时反复复制已结束的回合。
function shownEntry(row: Row) {
  const e = row.entry
  const view = e.type === 'turn' ? { ...e, text: shownText(e), steps: shownSteps(e.steps), ...e.asked && { asked: e.asked.map(shownQuestion) } }
    : e.type === 'handoff' ? e : { ...e, text: shownBody(row), ...e.reply && e.reply.who !== 'me' && { reply: { ...e.reply, text: hideSecrets(e.reply.text) } } }
  return Object.freeze(structuredClone(view))
}

export class Rooms implements RoomsBridge {
  private rooms = new Map<string, Scheduler>()
  private listeners = new Set<(key?: string) => void>()
  private pending = Promise.resolve()
  private started = false
  private pendingCount = 0
  private guards: ProjectGuards
  constructor(private options: RoomsOptions) {
    this.guards = new ProjectGuards(options.store, () => this.now())
  }
  private get now() { return this.options.now }
  private serial = <T>(action: () => Promise<T>): Promise<T> => {
    this.pendingCount++
    const task = this.pending.then(() => recordWrites.write(action)).finally(() => { this.pendingCount-- })
    this.pending = task.then(() => {}, () => {})
    return task
  }
  private changed(key?: string) { for (const fn of this.listeners) fn(key) }
  onChange(fn: (key?: string) => void) {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  private register(book: Book) {
    const key = book.room.key
    const run = new Scheduler(book, this.options, this.serial, () => this.changed(key), this.guards, () => void this.weigh(key))
    this.rooms.set(key, run)
    return run
  }
  private weighed = new Map<string, number>()
  /** 岗位干活时每五分钟算一次这个群今天用了多少。过了线只提醒，不停下。 */
  private async weigh(key: string) {
    const at = this.now()
    if (!this.options.usage || at - (this.weighed.get(key) ?? 0) < 5 * 60_000) return
    this.weighed.set(key, at)
    const rows = await this.options.usage().catch(() => undefined)
    // 算的时候跨过了零点，这份数是昨天的。
    const day = dayKeyOf(new Date(at))
    if (!rows || dayKeyOf(new Date(this.now())) !== day) return
    await this.serial(async () => {
      const run = this.rooms.get(key)
      if (!run || run.data.withdrawn) return
      const used = run.data.sessions ?? []
      const tokens = rows.reduce((sum, row) => used.some(id => row.id.includes(id)) ? sum + row.today : sum, 0)
      if (tokens <= dayTokenLine) return
      const first = run.data.spent?.day !== day
      run.data.spent = { day, tokens }
      await run.book.save()
      this.changed(key)
      if (first) this.options.overspent?.(key, run.room.name, tokens)
    }).catch(error => console.error('没存上今天的用量', key, error))
  }
  /** 这次没搬成的旧群。 */
  unmoved: string[] = []
  private damaged: string[] = []
  start() {
    return this.serial(async () => {
      if (this.started) return
      await this.guards.history.clean()
      this.damaged = []
      const books = await Book.load(this.options.store, this.damaged)
      for (const book of books) {
        const run = this.register(book)
        let inferred = !book.data.readOnly
        book.data.readOnly ??= [...new Set(readOnlyKinds(book.room.members))]
        if (enforceReadOnly(book.room.members, book.data.readOnly)) inferred = true
        for (const topic of book.room.threads) {
          if (topic.auto || book.data.renamed?.includes(topic.id)) continue
          const first = book.topic(topic.id).firstPost?.entry
          if (first?.type === 'post' && topic.title === autoTitle(first.text, book.room.members)) {
            topic.auto = true
            inferred = true
          }
        }
        if (book.data.restored) {
          // 恢复的备份只能看记录，不能把当时没做完的事重新派出去。
          for (const topic of book.room.threads) await run.stop(topic.id)
          delete book.data.restored
          await book.save()
        } else if (book.data.jobs.length) await run.recover()
        else if (inferred) await book.save()
      }
      this.started = true
      this.changed()
    })
  }
  shutdown() {
    return this.serial(async () => {
      await Promise.all([...this.rooms.values()].map(async run => {
        await run.shutdown()
        if (run.data.jobs.length || run.book.pending) await run.book.save()
      }))
      this.rooms.clear()
      this.started = false
    })
  }
  wake() {
    return this.serial(async () => {
      void this.guards.history.clean()
      for (const run of this.rooms.values()) await run.resumeDue()
    })
  }
  get active() { return this.rooms.size > 0 || this.pendingCount > 0 }
  async project(dir: string, caseId?: string) {
    await this.pending
    const path = projectPath(await realpath(dir).catch(() => dir))
    const run = [...this.rooms.values()].find(({ room }) => projectPath(room.dir) === path && (!caseId || room.caseId === caseId))
    return run && structuredClone(run.room)
  }
  waiting() {
    return structuredClone([...this.rooms.values()].flatMap(({ data, room }) =>
      data.asks.map(a => ({ ...shownQuestion(a), key: room.key, name: room.name }))))
      .sort((a, b) => compareWaitingOrder({ at: a.at, key: a.id }, { at: b.at, key: b.id }))
  }
  working() {
    return [...this.rooms.values()].filter(r => r.data.jobs.some(job =>
      ['starting', 'running', 'queued'].includes(r.book.turn(job).state))).map(r => r.room.name)
  }
  models() { return this.options.models() }
  pickFolder() { return this.options.pickFolder() }

  sessionIds() {
    if (!this.started) return
    return [...this.rooms.values()].flatMap(run => run.data.seats.flatMap(s => s.session ? [s.session.toLowerCase()] : []))
  }
  reportActivity(rows: RoomActivity[]) {
    const index = indexActivity(rows)
    return this.serial(async () => {
      for (const run of this.rooms.values()) {
        if (!run.elsewhere.update(index)) continue
        if (run.data.jobs.some(j => j.elsewhereUntil !== undefined)) await run.commit()
        else this.changed(run.room.key)
      }
      return true
    })
  }

  async list() {
    await this.pending
    const off = agents.filter(agent => this.options.disabled().includes(agent))
    // 最近说过话的排前面；还没说过话的，按建群的时间算。
    const rooms = structuredClone([...this.rooms.values()].filter(r => !r.data.withdrawn).map(r => r.room))
    for (const room of rooms) {
      const { book, elsewhere } = this.rooms.get(room.key)!
      elsewhere.show(room)
      for (const topic of room.threads) {
        topic.title = hideSecrets(topic.title)
        const wait = book.data.jobs.find(j => j.thread === topic.id && book.turn(j).projectWait)
        if (wait) topic.projectWait = book.turn(wait).projectWait!
        const topicAsks = book.data.asks.filter(a => a.thread === topic.id)
          .sort((a, b) => compareWaitingOrder({ at: a.at, key: a.id }, { at: b.at, key: b.id }))
        if (topicAsks.length) topic.oldestAskAt = topicAsks[0]!.at
        else delete topic.oldestAskAt
        if (!book.history(topic.id).length) topic.empty = true
        else delete topic.empty
      }
      if (room.latest && room.latest.who !== 'me') room.latest.text = hideSecrets(room.latest.text)
      if (!await folder(room.dir)) room.missing = true
      const { spent } = this.rooms.get(room.key)!.data
      if (spent?.day === dayKeyOf(new Date(this.now()))) room.spent = spent.tokens
    }
    rooms.sort((a, b) => roomTime(b) - roomTime(a))
    return { rooms, at: this.now(), off, ...this.damaged.length && { damaged: this.damaged.slice() },
      ...this.unmoved.length && { unmoved: this.unmoved }, ...this.options.rolesSupported && { roles: await this.options.rolesSupported() } }
  }
  private async waitForChanges(key: string, thread: string) {
    await this.pending
    const ending = this.guards.ending(key, thread)
    if (ending) { await ending; await this.pending }
  }
  async read(key: string, thread: string, before?: string, until?: string): Promise<RoomPage | null> {
    await this.waitForChanges(key, thread)
    const run = this.rooms.get(key)
    if (!run?.room.threads.some(t => t.id === thread)) return null
    const page = run.book.topic(thread).page(before, until, shownEntry)
    if (!page) return null
    const asks = structuredClone(run.data.asks.filter(a => a.thread === thread).map(shownQuestion))
      .sort((a, b) => compareWaitingOrder({ at: a.at, key: a.id }, { at: b.at, key: b.id }))
    const context = Object.fromEntries(run.data.seats.filter(s => s.thread === thread && s.context !== undefined &&
      run.room.members.some(m => m.name === s.member && m.agent === s.agent)).map(s => [s.member, s.context!]))
    return { key, thread, ...page, asks, context }
  }
  private changedTurn(key: string, turn: string) {
    const run = this.rooms.get(key), row = run?.book.rows.get(turn)
    if (run && row?.entry.type === 'turn' && row.entry.changes?.count) {
      return { run, thread: row.thread, summary: row.entry.changes }
    }
  }
  /** 一次活的最后一个回合对应的项目相对路径。没有有效记录时返回空值。 */
  async changedFiles(key: string, turn: string) {
    const thread = this.rooms.get(key)?.book.rows.get(turn)?.thread
    if (thread) await this.waitForChanges(key, thread)
    const target = this.changedTurn(key, turn)
    return target ? this.guards.history.files(target.run.room.dir, target.summary.id) : null
  }
  async previewUndo(key: string, turn: string) {
    const thread = this.rooms.get(key)?.book.rows.get(turn)?.thread
    if (thread) await this.waitForChanges(key, thread)
    const target = this.changedTurn(key, turn)
    if (!target) return { files: [], skipped: [], reason: '找不到这次改动' }
    const { dir } = target.run.room
    const owner = this.guards.busy(dir)
    if (owner) return { files: [], skipped: [], reason: '「' + owner + '」正在改，请等它做完再退回。' }
    return this.guards.history.preview(dir, target.summary)
  }
  undo(key: string, turn: string, token: string) {
    return this.serial(async () => {
      const target = this.changedTurn(key, turn)
      if (!target) return { count: 0, skipped: [], reason: '找不到这次改动' }
      const { run, thread, summary } = target
      const result = await this.guards.undo(run.book, thread, summary.id, token)
      if (result.count) {
        const text = '已退回这次改动，共 ' + result.count + ' 个文件'
        run.book.projectNotice(thread, this.now(), 'rollback', text, 'changes' in result ? result.changes : undefined)
        for (const seat of run.data.seats) if (seat.thread === thread) seat.rolledBack = true
        // 文件已经退回，不能因为群记录没写完而让用户再退一次。
        await this.dispatchAccepted(run)
      }
      return result
    })
  }
  async steps(key: string, turn: string) {
    await this.pending
    return shownSteps(Object.values(this.rooms.get(key)?.book.rows.get(turn)?.steps ?? {}))
  }
  async find(key: string, thread: string, text: string) {
    await this.pending
    return this.rooms.get(key)?.book.history(thread).flatMap(row => {
      const { entry } = row
      if (entry.type === 'handoff') return []
      const body = shownBody(row)
      return body.toLowerCase().includes(text.toLowerCase()) ? [{ id: entry.id, at: entry.at, who: author(entry), text: body }] : []
    }) ?? []
  }

  private async saveRoom(change: Partial<RoomDraft>, current?: Scheduler, project?: Project | null): Promise<SaveRoom> {
    const old = current?.room
    const { name, dir: selected, members, reply, access, phone } = structuredClone({ ...old, ...change })
    const dir = change.dir && project !== null ? await realpath(change.dir).catch(() => '') : selected
    if (!name?.trim()) return { state: 'name' }
    if (!members || members.length < (old || project ? 1 : 2) || members.some(m => !agents.includes(m.agent))) return { state: 'members' }
    const problem = roomNameProblem(name, members, [...this.rooms.values()].filter(r => r !== current && !r.data.withdrawn).map(r => r.room))
    if (problem) return { state: problem }
    if (reviewProblem(members, old?.members)) return { state: 'review' }
    if (!dir || project !== null && !await folder(dir)) return { state: 'folder' }
    if (current?.data.jobs.some(j => old?.dir !== dir || !members.some(m => m.name === j.member && m.agent === current.book.turn(j).agent))) {
      return { state: 'busy' }
    }
    if (!reply || !access || phone === undefined) return { state: 'failed' }
    const room: Room = { ...old, key: old?.key ?? randomUUID(), name: name.trim(), dir, members, access, phone,
      threads: old ? structuredClone(old.threads) : [thread(this.now(), '主群')],
      reply: reply.mode === 'member' && !members.some(m => m.name === reply.name) ? { mode: 'mentions' } : reply }
    const book = current?.book ?? Book.create(this.options.store, room)
    const next = { ...book.data, room }
    const staged: Row[] = []
    if (project) {
      const kept = next.withdrawn ? [] : next.readOnly ?? []
      next.readOnly = [...new Set([...kept, ...readOnlyKinds(members)])]
    } else {
      for (const member of members) {
        if (old?.members.some(m => m.kind === member.kind && m.name.toLowerCase() === member.name.toLowerCase() && m.readOnly)) member.readOnly = true
      }
    }
    if (next.readOnly) enforceReadOnly(members, next.readOnly)
    if (old && old.dir !== dir) {
      next.seats = structuredClone(next.seats)
      next.seats.forEach(renew)
    }
    if (project === null) {
      next.withdrawn = true
    } else if (project) {
      delete next.withdrawn
      room.caseId = project.caseId
      next.charter = project.charter
      const lead = members.find(m => m.kind === 'lead')!
      const id = charterPrefix + project.caseId
      const existing = book.rows.get(id)
      const add = (id: string, text: string) => staged.push({ thread: room.threads[0]!.id, sequence: ++next.sequence,
        entry: { type: 'turn', id, at: this.now(), member: lead.name, agent: lead.agent, state: 'done', text, steps: [], stepCount: 0 } })
      if (existing?.entry.type === 'turn') {
        staged.push({ ...existing, entry: { ...existing.entry, text: project.charter } })
      } else add(id, project.charter)
      if (project.note) add(randomUUID(), project.note)
    }
    if (!await book.accept(next, staged)) return { state: 'failed' }
    if (current && old) {
      await this.dispatchAccepted(current, async () => {
        if (change.members || old.dir !== dir) await current.changeMembers(old.members)
        if (change.access) await current.reconsider()
      })
    } else this.register(book)
    this.changed()
    return { state: 'ok', key: room.key }
  }
  create(room: RoomDraft, project?: Project) { return this.serial(() => this.saveRoom(room, undefined, project)) }
  update(key: string, room: Partial<RoomDraft>, project?: Project | null): Promise<SaveRoom> {
    return this.serial<SaveRoom>(async () => {
      const run = this.rooms.get(key)
      return run ? this.saveRoom(room, run, project) : { state: 'failed' }
    })
  }
  remove(key: string) {
    return this.serial(async () => {
      const run = this.rooms.get(key)
      if (!run) return false
      await run.stop()
      await run.shutdown()
      await rm(run.book.path, { recursive: true })
      this.rooms.delete(key)
      this.changed()
      return true
    })
  }
  newThread(key: string, order?: PhoneOrder) {
    return this.serial(async () => {
      const run = this.rooms.get(key)
      if (!run || order && !accepts(run.room, order.dir)) return null
      if (order && run.room.threads.some(t => t.id === order.id)) return order.id
      const next = thread(this.now())
      if (order) next.id = order.id
      const room = { ...run.room, threads: [...run.room.threads, next] }
      if (!await run.book.accept({ ...run.data, room })) return null
      await this.dispatchAccepted(run)
      return next.id
    })
  }
  renameThread(key: string, thread: string, title: string) {
    return this.serial(async () => {
      const run = this.rooms.get(key), t = run?.room.threads.find(t => t.id === thread)
      if (!run || !t || !title.trim()) return false
      // 手动命名的话题会把标题发到手机，登记前保留原来的自动标题标记。
      const next = { ...t, title: title.trim() }
      delete next.auto
      const room = { ...run.room, threads: run.room.threads.map(info => info === t ? next : info) }
      const renamed = [...new Set([...run.data.renamed ?? [], thread])]
      if (!await run.book.accept({ ...run.data, room, renamed })) return false
      await this.dispatchAccepted(run)
      return true
    })
  }
  closeThread(key: string, thread: string, closed: boolean, stop: boolean) {
    return this.serial<boolean | 'busy'>(async () => {
      const run = this.rooms.get(key)
      if (!run || !run.room.threads.some((t, i) => t.id === thread && i > 0)) return false
      // 停下会给那几段记上结果，先停再关，不然刚关掉又被它们叫回来。
      if (closed && run.data.jobs.some(j => j.thread === thread)) {
        if (!stop) return 'busy'
        await run.stop(thread)
      }
      const room = { ...run.room, threads: run.room.threads.map(info => {
        if (info.id !== thread) return info
        const { closed: _, ...open } = info
        return closed ? { ...open, unread: false, closed: true as const } : open
      }) }
      const saved = await run.book.accept({ ...run.data, room })
      // 没存上也可能已经停下了活，照样把占着的项目让出来。
      await this.dispatchAccepted(run)
      return saved
    })
  }
  seen(key: string, thread: string) {
    return this.serial(async () => {
      const run = this.rooms.get(key), t = run?.room.threads.find(t => t.id === thread)
      if (run && t?.unread) { t.unread = false; await run.commit() }
    })
  }

  phoneResult(key: string, thread: string, id: string, pause: boolean) {
    return this.serial(async () => {
      const run = this.rooms.get(key)
      if (!run) return
      const result = run.book.phoneResult(thread, id, pause)
      // 登记落盘就生效。追加中断时先尝试补齐并唤起原队列，不再登记第二次。
      if (result && run.book.pending) {
        try { await run.commit() } catch (error) { console.error('群消息仍待补写', error) }
      }
      return result
    })
  }
  private async dispatchAccepted(run: Scheduler, prepare?: () => Promise<void>) {
    // 已受理的消息不让用户再发。调度中断时由同号核对、下次写盘或重启接手。
    try {
      await prepare?.()
      await run.commit()
    } catch (error) {
      console.error('群消息已受理，等待补写或继续派发', error)
      this.changed(run.room.key)
    }
  }
  send(message: Omit<RoomSend, 'shown'> & { shown?: RoomSend['shown']; kind?: '继续'; askFirst?: boolean; lead?: string } & (PhoneOrder | { origin?: never })): Promise<SendResult> {
    return this.serial<SendResult>(async () => {
      const { key, thread, id } = message, phone = message.origin === 'phone'
      const resume = phone && message.kind === '继续'
      const text = resume && !message.text.trim() ? '接着做' : message.text
      const run = this.rooms.get(key)
      const topic = run?.room.threads.find(t => t.id === thread)
      if (!run || run.data.withdrawn || !topic) return { state: 'gone' }
      if (!id) return { state: 'failed' }
      if (phone && !accepts(run.room, message.dir)) return { state: 'changed' }
      if (run.book.pending) {
        if (run.book.rows.has(id)) await this.dispatchAccepted(run)
        else try { await run.commit() } catch { return { state: 'unsaved' } }
      }
      if (message.lead && run.room.caseId) {
        // 旧版首句用过立项编号、编号加时间，或把时间填进编号的末尾。搬迁后保留原编号。
        const at = Number(id.split(':')[1]), caseId = run.room.caseId
        const encoded = caseId.slice(0, 24) + at.toString(16).padStart(12, '0')
        for (const previous of [id, encoded, caseId]) {
          const row = run.book.rows.get(previous)
          if (row?.thread === thread && row.entry.type === 'post' && (previous !== caseId || row.entry.at >= at)) {
            return { state: 'ok', to: [...row.to ?? []] }
          }
        }
      }
      const old = run.book.rows.get(id)
      const { reply, retry: retryId } = resume ? continuation(run.book, thread, id) : message
      if (old) return old.thread === thread && old.entry.type === 'post' && old.entry.text === text &&
        !!old.entry.phone === phone && old.entry.reply?.id === reply && old.retry === retryId &&
        JSON.stringify(old.entry.files?.map(f => f.id) ?? []) === JSON.stringify(message.files ?? [])
        ? { state: 'ok', to: [...old.to ?? []] } : { state: 'failed' }
      if (resume && !message.text.trim() && !reply && !retryId) return { state: 'segment' }
      const row = reply ? run.book.rows.get(reply) : undefined
      if (reply && (row?.thread !== thread || row.entry.type === 'handoff')) return { state: 'original' }
      const ref = row?.entry
      const previous = retryId ? run.book.rows.get(retryId) : undefined
      if (retryId && (previous?.thread !== thread || previous.entry.type !== 'turn')) return { state: 'segment' }
      if (previous?.entry.type === 'turn' && previous.entry.resumed) return { state: 'ok', to: [previous.entry.member] }
      const target = previous?.entry ?? ref
      const retry = previous?.unfinished
      const missing = (member: string) => !run.room.members.some(m => m.name === member)
      if (retry && missing(retry.member) || target?.type === 'turn' && missing(target.member) &&
        (resume || retryId || !mentions(text, run.room.members).length)) return { state: 'left' }
      const { shown } = message
      if (shown && (shown.access !== run.room.access || shown.dir !== run.room.dir ||
        shown.to.some(([name, agent]) => !run.room.members.some(m => m.name === name && m.agent === agent)))) return { state: 'changed' }
      if (!await folder(run.room.dir)) {
        await run.failPending()
        return { state: 'folder' }
      }
      const name = !message.lead && strangerIn(text, run.room.members)
      if (name) return { state: 'unknown-member', name }
      const files: RoomFile[] = []
      for (const id of message.files ?? []) {
        const file = run.data.files.find(f => f.id === id)
        if (!file) return { state: 'attachment' }
        files.push(file)
      }
      // 接着做和回复也会交出旧附件。先核对原话和文件，免得发出去才发现缺材料。
      const originals = new Set<Row>()
      if (row) originals.add(row)
      if (retry) for (const sequence of inputs(retry)) {
        const source = run.book.bySequence(thread, sequence)
        if (!source || source.entry.type === 'handoff') return { state: 'segment' }
        originals.add(source)
        if (source.entry.type === 'post' && source.entry.reply) {
          const quoted = run.book.rows.get(source.entry.reply.id)
          if (!quoted) return { state: 'original' }
          originals.add(quoted)
        }
      }
      const check = new Set(files)
      for (const { entry } of originals) {
        if (entry.type !== 'handoff') for (const file of entry.files ?? []) check.add(file)
      }
      for (const file of check) if (!await run.book.hasFile(file)) return { state: 'attachment' }
      // 旧版搬来的那几段没留下当时的任务，照普通的一句话送。
      const targets = retry ? [retry.member] : message.lead ? [message.lead] : resume && ref?.type === 'turn' ? [ref.member]
        : audience(text, run.room, ref?.type === 'turn' ? ref.member : undefined)
      if (shown && (shown.to.length !== targets.length || shown.to.some(([name], i) => name !== targets[i]))) return { state: 'changed' }
      const history = run.book.history(thread)
      const first = run.book.topic(thread).firstPost
      const prior = previous ?? row ?? (phone ? history.findLast(r => r.entry.type === 'turn' && !r.entry.continued && !r.entry.projectNotice) : undefined)
      const limit = phone && (message.askFirst || first?.phone === 'ask') ? 'ask' : phone
      const inherited = prior?.phone ?? run.data.jobs.find(j => j.id === prior?.entry.id)?.phone
      const access = stricter(limit, inherited ?? false)
      const body = !retry ? text : resume ? message.text : ''
      const to: string[] = []
      const saved = await run.book.register(previous, () => {
        if (topic.title === '新话题' && !run.data.renamed?.includes(thread) && !first) {
          const title = autoTitle(text, run.room.members)
          if (title) { topic.title = title; topic.auto = true }
        }
        const quote = ref && ref.type !== 'handoff' && { id: ref.id, who: author(ref),
          text: excerpt(ref.type === 'turn' ? splitTurn(ref, shownText(ref)).answer : shownBody(row!)) }
        const post = run.book.add(thread, { type: 'post', at: this.now(), text, id, ...phone && { phone: true },
          ...files.length && { files }, ...quote && { reply: quote } }, to)
        if (access) post.phone = access
        if (retryId) post.retry = retryId
        for (const member of targets) {
          const job = run.reserve(thread, member, access, body, phone ? undefined : 'user', post.sequence, retry)
          if (!job) continue
          if ((resume || retryId) && target?.type === 'turn') job.continues = target.id
          to.push(member)
          if (previous?.entry.type === 'turn') {
            previous.entry.resumed = job.id
            run.book.mark(previous.entry.id)
          }
        }
        if (!to.length && post.entry.type === 'post') post.entry.silent = true
      })
      if (!saved) return { state: 'unsaved' }
      if (await run.newInput(thread) || to.length) await this.dispatchAccepted(run)
      else this.changed(key)
      return { state: 'ok', to: [...to] }
    })
  }
  stop(key: string, thread: string, turn?: string, order?: PhoneOrder) {
    return this.serial(async () => {
      const run = this.rooms.get(key)
      if (!run || order && !accepts(run.room, order.dir)) return false
      if (order && run.data.pauses?.includes(order.id)) return true
      if (!await run.stop(thread, turn, order?.id)) return false
      await this.dispatchAccepted(run)
      return true
    })
  }
  answer(key: string, id: string, text: string, origin?: 'phone') {
    return this.serial(async () => {
      const run = this.rooms.get(key), ask = run?.data.asks.find(a => a.id === id)
      if (origin === 'phone' || !run || !ask || !await run.answer(ask, text)) return false
      await this.dispatchAccepted(run)
      return true
    })
  }
  compact(key: string, thread: string) {
    return this.serial(async () => this.rooms.get(key)?.compact(thread) ?? false)
  }

  async items(key: string) {
    await this.pending
    return structuredClone(this.rooms.get(key)?.data.items.map(item => item.source
      ? { ...item, title: hideSecrets(item.title), detail: hideSecrets(item.detail) } : item) ?? [])
  }
  private assign(run: Scheduler, item: RoomItem, comment?: string) {
    if (!run.room.members.some(m => m.name === item.owner)) return
    const body = '@' + item.owner + (comment === undefined
      ? ' 请接着做「' + item.title + '」' + (item.detail ? '\n' + item.detail : '')
      : ' 关于「' + item.title + '」：' + comment)
    const post = run.book.add(item.thread, { type: 'post', id: randomUUID(), text: body, at: this.now() }, [item.owner])
    if (item.source) {
      post.generated = body.length - (comment?.length ?? 0)
      run.room.latest!.text = excerpt(shownBody(post))
    }
    const phone = item.source && run.book.rows.get(item.source)?.phone
    run.reserve(item.thread, item.owner, phone || false, comment ?? item.title)
  }
  private async saveItem(run: Scheduler, item: RoomItem, assign: boolean, comment?: string) {
    const saved = await run.book.register(undefined, () => {
      run.data.items = run.data.items.map(i => i.id === item.id ? item : i)
      if (assign) this.assign(run, item, comment)
    })
    if (!saved) return false
    await this.dispatchAccepted(run, async () => {
      if (assign) await run.newInput(item.thread)
    })
    return true
  }
  setItem(key: string, id: string, change: Partial<Pick<RoomItem, 'state' | 'owner'>>) {
    return this.serial(async () => {
      const run = this.rooms.get(key), item = run?.data.items.find(i => i.id === id)
      if (!run || !item || !validChange(change, run.room.members)) return false
      const next = { ...item, owner: change.owner ?? item.owner, state: change.state ?? item.state }
      return this.saveItem(run, next, next.owner !== item.owner)
    })
  }
  comment(key: string, id: string, { id: commentId, text }: RoomComment) {
    return this.serial<{ state: 'ok' } | SendFailure>(async () => {
      const run = this.rooms.get(key), item = run?.data.items.find(i => i.id === id)
      if (!run || run.data.withdrawn) return { state: 'gone' }
      if (!item) return { state: 'item' }
      if (!text.trim()) return { state: 'failed' }
      const old = item.comments.find(c => c.id === commentId)
      if (old) return old.text === text ? { state: 'ok' } : { state: 'failed' }
      if (!run.room.threads.some(t => t.id === item.thread)) return { state: 'gone' }
      if (item.owner !== 'me' && !run.room.members.some(m => m.name === item.owner)) return { state: 'left' }
      if (!await folder(run.room.dir)) return { state: 'folder' }
      const comments = [...item.comments, { id: commentId, at: this.now(), who: 'me' as const, text }]
      return await this.saveItem(run, { ...item, comments }, true, text) ? { state: 'ok' } : { state: 'unsaved' }
    })
  }
  attach(key: string, source: { name: string; bytes: Uint8Array }) {
    return this.serial<RoomFile | SendFailure>(async () => {
      const run = this.rooms.get(key)
      if (!run || run.data.withdrawn) return { state: 'gone' }
      const name = basename(source.name)
      const { bytes } = source
      if (!name || name === '.' || name === '..' || !bytes) return { state: 'failed' }
      const files = run.data.files.slice()
      const file = await run.book.attach(name, bytes, images.has(extname(name).toLowerCase()) ? 'image' : 'file', files).catch(() => null)
      if (!file) return { state: 'unsaved' }
      if (!await run.book.accept({ ...run.data, files })) {
        await rm(dirname(run.book.filePath(file)), { recursive: true })
        return { state: 'unsaved' }
      }
      return { ...file }
    })
  }
  private file(id: string) {
    for (const run of this.rooms.values()) {
      const file = run.data.files.find(f => f.id === id)
      if (file) return run.book.filePath(file)
    }
  }
  async preview(id: string) {
    const file = this.file(id), type = file && images.get(extname(file).toLowerCase())
    if (!file || !type) return null
    const data = await readFile(file).catch(() => null)
    return data && 'data:image/' + type + ';base64,' + data.toString('base64')
  }
  async openFile(id: string) {
    const file = this.file(id)
    return file ? this.options.openPath(file) : false
  }
}
