import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { hideSecrets } from './doing.ts'
import { checkText, sendProblems, strangerIn, type Room, type RoomTurn } from '../shared/rooms.ts'
import { projectPath } from './rooms/store.ts'
import type { Rooms } from './rooms/index.ts'
import type { WriteGate } from './write-gate.ts'

interface Options {
  root: string
  rooms: Pick<Rooms, 'list' | 'read' | 'newThread' | 'waiting' | 'send' | 'stop' | 'phoneResult'>
  recordWrites: Pick<WriteGate, 'write'>
  ready(): boolean
  now(): number
}

interface Project { name: string; dir: string }
interface Config { folder: string; projects: Project[] }
const kinds = ['做事', '查原因', '补充', '暂停', '继续'] as const
interface Order {
  id: string
  at: string
  project: string
  kind: typeof kinds[number]
  text: string
  thing?: number
}
interface Incoming { id: string; at: number; order?: Order; error?: string }
interface Target { key: string; busy: boolean; task?: string; look?: boolean }
interface Received { state: 'received'; order: Order; parent: string; dir: string; targets: Target[] }
interface Result { state: 'done'; result: string; messages?: string[] }
type Receipt = { id: string; at: number; project: string } & (Received | Result)
interface Book {
  version: 1
  receipts: Receipt[]
  registered: string[]
  // 只往后加，下标加一是事情号码，加九是等定事项号码。
  things: string[]
  waits: { id: string; key: string; open: boolean; round?: string }[]
  paused: { parent: string; stopped: Target[] }[]
}

const unknown = '不认识的指令', unclear = '没说清是哪件事，请带上事情的号码。', missing = '找不到可接收指令的项目群。请在电脑上核对群设置。'
const expired = '过时没做，要做再说一遍'
const tooOld = (at: number, now: number) => now - at > 12 * 3_600_000
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const iso = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/u
const maxBytes = 16 * 1024
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const plain = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item)
const fields = (item: object, names: string[]) => Object.keys(item).every(key => names.includes(key))
const path = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')

const projectOf = (projects: Project[], name: string) => projects.find(p => p.name === name)
function roomOf(rooms: Room[], project: Project) {
  if (!project.dir) return
  const path = projectPath(project.dir)
  const matches = rooms.filter(r => r.phone && projectPath(r.dir) === path)
  if (matches.length === 1) return matches[0]
  const named = matches.filter(r => r.name === project.name)
  return named.length === 1 ? named[0] : undefined
}

function config(value: unknown): Config | undefined {
  if (!plain(value) || !fields(value, ['version', 'folder', 'projects']) || value.version !== 1 ||
    !path(value.folder) || !Array.isArray(value.projects) || !value.projects.length) return
  const projects: Project[] = []
  for (const p of value.projects) {
    if (!plain(p) || !fields(p, ['name', 'dir']) || typeof p.name !== 'string' || !p.name.trim() ||
      /[\r\n\0]/u.test(p.name) || !path(p.dir)) return
    const dir = resolve(p.dir)
    if (projectOf(projects, p.name) || projects.some(other => other.dir === dir)) return
    projects.push({ name: p.name, dir })
  }
  return { folder: resolve(value.folder), projects }
}

function parse(value: unknown, id: string): Order | undefined {
  if (!plain(value) || !fields(value, ['id', 'at', 'project', 'kind', 'text', 'thing'])) return
  const { at, project, kind, thing } = value
  if (value.id !== id || !uuid.test(id) || typeof at !== 'string' || !iso.test(at) || !Number.isFinite(Date.parse(at)) ||
    new Date(at.slice(0, 10)).toISOString().slice(0, 10) !== at.slice(0, 10) ||
    typeof project !== 'string' || !project.trim() || !kinds.some(k => k === kind) ||
    (thing !== undefined && (typeof thing !== 'number' || !Number.isSafeInteger(thing) || thing <= 0))) return
  const optional = kind === '暂停' || kind === '继续'
  if (typeof value.text !== 'string' && !(optional && value.text === undefined)) return
  const text = value.text?.trim() ?? ''
  if ((!optional && !text) || text.includes('\0') || Array.from(text).length > 2000) return
  return { id, at, project, kind: kind as Order['kind'], text, ...(thing !== undefined && { thing }) }
}

/** 建好再查一次，不能顺着同步目录里的链接读写。 */
async function directory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  return (await lstat(dir)).isDirectory()
}

async function readOrder(file: string, id: string, now: number): Promise<Incoming | undefined> {
  const bad = (error: string): Incoming => ({ id, at: now, error })
  const info = await lstat(file)
  if (!info.isFile()) return bad('指令必须是普通文件')
  if (info.size > maxBytes) return bad('指令文件太大')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await handle.stat()
    if (!current.isFile()) return bad('指令必须是普通文件')
    if (current.size > maxBytes) return bad('指令文件太大')
    // 文件还可能继续长，最多多读一个字节。
    const bytes = Buffer.alloc(maxBytes + 1)
    let size = 0
    while (size <= maxBytes) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > maxBytes) return bad('指令文件太大')
    let value: unknown
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))) }
    catch { return now - current.mtimeMs < 60_000 ? undefined : bad(unknown) }
    const order = parse(value, id)
    return order ? { id, at: Date.parse(order.at), order } : bad(unknown)
  } finally { await handle.close() }
}

function thingNumber(book: Book, key: string) {
  const i = book.things.indexOf(key)
  return i < 0 ? book.things.push(key) : i + 1
}
function receive(book: Book, projects: Project[], rooms: Room[], item: Incoming, now: number): Receipt {
  const { order, id, at } = item
  const project = order && projectOf(projects, order.project)
  const base = { id, at: now, project: project?.name ?? '' }
  const reject = (why: string): Receipt => ({ ...base, state: 'done', result: '没收：' + why })
  if (!order) return reject(item.error ?? unknown)
  if (tooOld(at, now) || at - now > 600_000) return reject(expired)
  if (!project) return reject('这个项目没开手机指令')
  const room = roomOf(rooms, project)
  if (!room) return reject(project.dir ? missing : sendProblems.folder)
  const targets: Target[] = []
  if (order.kind !== '做事' && order.kind !== '查原因') {
    const choices = room.threads.slice(1), open = choices.filter(t => !t.closed)
    const topic = order.thing === undefined ? open.length === 1 && open[0]
      : choices.find(t => t.id === book.things[order.thing! - 1])
    if (!topic) return reject(order.thing && book.things[order.thing - 1] ? sendProblems.gone : unclear)
    targets.push({ key: topic.id, busy: !!topic.working })
  }
  return { ...base, state: 'received', order, parent: room.key, dir: room.dir, targets }
}

const time = (at: number) => {
  const d = new Date(at), two = (n: number) => String(n).padStart(2, '0')
  return two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes())
}

// 只拿短标题。标题混进路径、命令或代码时，整行不带出去。
const title = (words: string) => words && /^(?:[\p{L}\p{N} ，、。！？：·「」“”（）《》…-]|(?<=\d)\.(?=\d)){1,40}$/u.test(words) ? words : '还没有标题'

async function report(book: Book, projects: Project[], rooms: Room[], api: Options['rooms']) {
  const waiting = api.waiting()
  for (const row of book.waits) row.open = false
  const blocks: string[] = []
  for (const [i, project] of projects.entries()) {
    const room = roomOf(rooms, project), rows: string[] = [], waits: string[] = []
    let errors = 0
    if (room) for (const [index, topic] of room.threads.entries()) {
      const number = index && thingNumber(book, topic.id)
      if (topic.closed) continue
      const label = index ? '事 ' + number : '项目群'
      const page = await api.read(room.key, topic.id)
      // 回合按开工顺序占位。几个岗位并行时，最先开工的也可能最后才交回核对结果。
      let last: RoomTurn | undefined
      for (const entry of page?.entries ?? []) {
        if (entry.type !== 'turn' || entry.continued) continue
        if (entry.check?.state === 'running') { last = entry; break }
        if (!last || (entry.endedAt ?? entry.at) >= (last.endedAt ?? last.at)) last = entry
      }
      const elsewhere = topic.elsewhere?.some(p => p.running)
      const progress = topic.asks ? '等你定' : elsewhere ? '正在别处接着做' : topic.working && last?.check?.state !== 'running' ? '在做'
        : last?.check ? checkText(last.check) : last?.state === 'done' ? '做完了' : '停着'
      if (last?.state === 'failed' || last?.check?.state === 'failed') errors++
      // 新话题的默认标题取自原话，不能原样发回同步目录。
      const automatic = topic.auto || page?.entries.some(e => e.type === 'post' && e.text.includes(topic.title))
      const headline = automatic ? '话题 ' + number : hideSecrets(title(topic.title))
      if (index || elsewhere || last?.check || last && last.state !== 'done') rows.push('- ' + label + (index ? '：' + headline : '') + '（' + progress + '）')
      for (const ask of waiting.filter(a => a.key === room.key && a.thread === topic.id)) {
        let at = book.waits.findIndex(w => w.id === ask.id)
        if (at < 0) at = book.waits.push({ id: ask.id, key: topic.id, open: true }) - 1
        book.waits[at]!.open = true
        waits.push((at + 9) + '. ' + label + '：有一个问题等你定')
      }
    }
    const receipts = book.receipts.filter(r => r.project === project.name || !i && !r.project).slice(-10)
    blocks.push(['# ' + project.name, '', '截至', '', '正在做：', ...(!room ? [project.dir ? missing : sendProblems.folder] : rows.length ? rows : ['暂无']),
      '', '等你定 ' + waits.length + ' 件（要回电脑上点）：', ...waits, '', '出错 ' + errors + ' 件。', '',
      '手机指令（最近 10 条）：', ...receipts.map(r => '- ' + time(r.at) + ' ' + (r.state === 'received' ? '正在收信' : r.result))].join('\n'))
  }
  return blocks.join('\n\n') + '\n'
}

export class PhoneOrders {
  private config?: Config
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private running: Promise<void> | undefined
  private calculated: number | undefined
  private broken = false
  private saved: string | undefined
  private last = ''
  private written = 0
  private readonly file: string

  constructor(private readonly options: Options) {
    this.file = join(options.root, 'phone-orders.json')
  }

  get recordBroken() { return this.broken }

  async start() {
    const file = join(this.options.root, 'phone.json')
    let settings: Config | undefined
    try { settings = config(JSON.parse(await readFile(file, 'utf8'))) }
    catch (error) { if (absent(error)) return }
    if (!settings) { console.error('手机指令配置读不懂，没有开启'); return }
    if (this.stopped) return
    for (const project of settings.projects) project.dir = await realpath(project.dir).catch(() => '')
    if (this.stopped) return
    this.config = settings
    this.timer = setInterval(() => { if (!this.running) void this.scan() }, 10_000)
    await this.scan()
  }

  stop() {
    this.stopped = true
    clearInterval(this.timer)
  }

  private get ready() { return !this.stopped && this.options.ready() }

  scan(): Promise<void> {
    if (!this.config || !this.ready) return Promise.resolve()
    return this.running ??= this.round(this.config)
      .catch(error => { console.error('手机指令这次没能读写', error) })
      .finally(() => { this.running = undefined })
  }

  /** 校验整份记录，漏掉一条已经办过的也不能当作新信重收。 */
  private async load(): Promise<Book | undefined> {
    if (this.broken) return
    try {
      const info = await lstat(this.file)
      if (!info.isFile()) throw new Error('手机指令记录不是普通文件')
      const { checksum, ...book } = JSON.parse(await readFile(this.file, 'utf8'))
      const data = JSON.stringify(book)
      if (book.version !== 1 || checksum !== digest(data) || (this.saved !== undefined && this.saved !== data) ||
        ![book.receipts, book.things, book.waits, book.paused].every(Array.isArray) ||
        (book.registered !== undefined && (!Array.isArray(book.registered) || !book.registered.every(path)))) throw new Error('手机指令记录不完整')
      this.saved = data
      book.registered ??= []
      return book as Book
    } catch (error) {
      if (absent(error) && this.saved === undefined) return { version: 1, receipts: [], registered: [], things: [], waits: [], paused: [] }
      this.broken = true
      console.error('手机指令记录读不出来，已经停收', error)
    }
  }

  private async save(book: Book) {
    const data = JSON.stringify(book)
    if (data === this.saved) return
    const content = JSON.stringify({ ...book, checksum: digest(data) })
    await this.options.recordWrites.write(() => writeFileAtomic(this.file, content, { mode: 0o600, flush: true }))
    this.saved = data
  }

  private async inbox(folder: string, book: Book) {
    const dir = join(folder, '指令'), seen = new Set(book.receipts.map(r => r.id)), incoming: Incoming[] = []
    if (!await directory(dir)) return incoming
    for (const file of await readdir(dir)) {
      const id = file.slice(0, -5)
      if (!file.endsWith('.json') || seen.has(id)) continue
      try {
        const item = await readOrder(join(dir, file), id, this.options.now())
        if (item) incoming.push(item)
      } catch (error) {
        if (!absent(error)) console.error('有一份手机指令读不到', error)
      }
    }
    return incoming.sort((a, b) => a.at - b.at)
  }

  private async publish(folder: string, content: string) {
    const now = this.options.now()
    if (content === this.last && now - this.written < 600_000) return
    if (!(await lstat(folder)).isDirectory()) return
    await writeFileAtomic(join(folder, '状态.md'), content.replace(/^截至$/gmu, '截至 ' + time(now)), { mode: 0o600 })
    this.last = content
    this.written = now
  }

  private async round({ folder, projects }: Config) {
    if (!await directory(folder)) return
    const book = await this.load()
    if (!book) return this.publish(folder, '截至\n\n手机指令记录读不出来，已经停收。请回电脑检查。\n')
    const { rooms, now } = this.options
    const pending = book.receipts.filter(r => r.state === 'received')
    const incoming = await this.inbox(folder, book)
    if (!this.ready) return
    // 没信时每分钟才读一次群。只到更新「截至」的时间就沿用上次的内容。
    if (!pending.length && !incoming.length && this.calculated !== undefined && now() - this.calculated < 60_000) {
      if (now() - this.written >= 600_000) await this.publish(folder, this.last)
      return
    }
    // 文件夹可能在开启手机指令后被移走。保留登记时认准的目录，不能改派到别处。
    projects = await Promise.all(projects.map(async p =>
      p.dir && await realpath(p.dir).catch(() => '') ? p : { ...p, dir: '' }))
    const listed = async () => Promise.all((await rooms.list()).rooms.filter(room => room.phone).map(async room =>
      ({ ...room, dir: await realpath(room.dir).catch(() => '') })))
    let rows = await listed()
    for (const item of [...pending, ...incoming].slice(0, 20)) {
      if (!this.ready) return
      const receipt = 'state' in item ? item : receive(book, projects, rows, item, now())
      if (!('state' in item)) {
        book.receipts.push(receipt)
        await this.save(book)
      }
      if (receipt.state === 'done') continue
      if (!this.ready) return
      const result = await this.execute(book, projects, rows, receipt)
      if (!result) return
      const { id, at, project } = receipt
      book.receipts[book.receipts.indexOf(receipt)] = { id, at, project, state: 'done', ...result }
      await this.save(book)
      rows = await listed()
    }
    if (!this.ready) return
    const content = await report(book, projects, rows, rooms)
    await this.save(book)
    await this.publish(folder, content)
    this.calculated = now()
  }

  private async execute(book: Book, projects: Project[], rows: Room[], { order, parent, targets, dir }: Received): Promise<Omit<Result, 'state'> | undefined> {
    const { rooms } = this.options, { id, text, kind } = order
    const reject = (why: string) => ({ result: '没收：' + why })
    const fresh = kind === '做事' || kind === '查原因'
    const thread = fresh ? id : targets.length === 1 && targets[0]!.key
    if (!thread) return reject(unclear)
    const result = (state: 'paused' | 'sent' | 'silent') => {
      const number = thingNumber(book, thread)
      if (state === 'paused') return { result: '收到，已暂停：事 ' + number }
      if (state === 'silent') return { result: '事 ' + number + ' 没有岗位接，请点名。', messages: [id] }
      return { result: '收到，' + (fresh ? '已开始' : kind === '继续' ? '已继续' : '已补充') + '：事 ' + number, messages: [id] }
    }
    // 过期只拦还没执行的指令。补回执时原话可能已翻到上一页，原岗位也可能已经离群。
    const recorded = () => rooms.phoneResult(parent, thread, id, kind === '暂停')
    const saved = await recorded()
    if (saved) return result(saved)
    const project = projectOf(projects, order.project)
    const room = project && roomOf(rows, project)
    if (!room || room.key !== parent || !dir || projectPath(room.dir) !== projectPath(dir)) {
      if (project && !project.dir) return reject(sendProblems.folder)
      return reject(rows.some(r => r.key === parent) ? sendProblems.changed : sendProblems.gone)
    }
    if (tooOld(Date.parse(order.at), this.options.now())) return reject(expired)
    if (kind !== '暂停' && strangerIn(text, room.members)) return reject(sendProblems['unknown-member'])
    const origin = 'phone' as const
    try {
      if (fresh && !await rooms.newThread(parent, { id, origin, dir })) return reject(sendProblems.unsaved)
      if (!fresh && !room.threads.slice(1).some(t => t.id === thread)) return reject(sendProblems.gone)
      if (!this.ready) return
      if (kind === '暂停') {
        return await rooms.stop(parent, thread, undefined, { origin, id, dir }) ? result('paused') : reject('没能停下')
      }
      const words = kind === '查原因' ? '只查不改，不要修改任何文件。\n' + text : text
      const sent = await rooms.send({ key: parent, thread, id, text: words, origin, dir,
        ...kind === '继续' && { kind }, ...kind === '查原因' && { askFirst: true } })
      return sent.state === 'ok' ? result(sent.to.length ? 'sent' : 'silent') : reject(sendProblems[sent.state])
    } catch {
      const saved = await recorded()
      if (saved) return result(saved)
    }
    return reject(sendProblems.failed)
  }
}
