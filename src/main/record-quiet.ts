import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Criterion, Proof } from '../shared/acceptance.ts'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { committeeAgents } from '../shared/committee.ts'
import { maxGroupText, type GroupMessage, type GroupThing } from '../shared/dispatch.ts'
import { taskParts } from '../shared/group-tasks.ts'
import { validRoomRecord, type RoomFile } from '../shared/rooms.ts'
import { readBatches, type Book, type Row } from './rooms/store.ts'
import { record } from './committee-proposal.ts'
interface ThingEntry extends GroupThing { copy: string; root: string; merging?: unknown; trashing?: unknown; removing?: unknown }

/** 群登记里的一项，只列备份和恢复要用到的。 */
export interface GroupEntry { dir: string; added?: string; /** 有它才显示成项目。 */ models?: unknown; interrupted?: unknown; holding?: unknown; direct?: unknown; removing?: unknown; thing?: ThingEntry }
export type GroupIndex = Record<string, GroupEntry>

/** 整份替换，再真正写进磁盘：恢复途中断电，靠它接着做。 */
export async function putRecord(path: string, value: unknown) {
  await writeFileAtomic(path, JSON.stringify(value), { mode: 0o600, dirMode: 0o700 })
  const file = await open(path, 'r')
  try { await file.sync() } finally { await file.close() }
}

/** 读不出来也交回 undefined，由调用的地方决定算不算坏。 */
export async function readRecord(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')) as unknown } catch { return undefined }
}

// 按群聊加载顺序读消息，断电时还没追加的最后一批也算。只核对，不向备份补写。
export async function readRoom(store: string, key: string) {
  const dir = join(store, key)
  const data: Book['data'] = JSON.parse(await readFile(join(dir, 'room.json'), 'utf8'))
  if (!validRoomRecord(data, key)) throw new Error('群的登记不完整')
  const { room, files, jobs, asks, items, seats } = data
  const members = new Map(room.members.map(m => [m.name, m.agent]))
  const topics = new Set(room.threads.map(t => t.id))
  if (!members.size || !topics.size || members.size !== room.members.length || topics.size !== room.threads.length ||
    room.members.some(m => !m.name.trim() || !m.agent) || room.threads.some(t => !t.id)) throw new Error('话题或岗位不完整')
  const rows = new Map<string, Row>()
  await readBatches(join(dir, 'messages.jsonl'), rows, data)
  const inTopic = (id: string, thread: string) => {
    const row = rows.get(id)
    return row?.thread === thread ? row.entry : undefined
  }
  const attached = new Map(files.map(f => [f.id, f]))
  if (attached.size !== files.length) throw new Error('附件数量不对')
  const checkFiles = (refs: RoomFile[] = []) => {
    for (const file of refs) {
      const saved = attached.get(file.id)
      if (!saved || saved.name !== file.name || saved.size !== file.size || saved.kind !== file.kind) throw new Error('消息的附件不对')
    }
  }
  for (const topic of room.threads) checkFiles(topic.draft?.files)
  for (const { entry, thread } of rows.values()) {
    if (!topics.has(thread) || !entry.id || !['post', 'turn', 'handoff'].includes(entry.type)) throw new Error('消息找不到话题')
    if (entry.type === 'post' && entry.reply && !inTopic(entry.reply.id, thread)) throw new Error('找不到回复的那句话')
    if (entry.type === 'handoff') {
      if (inTopic(entry.turn, thread)?.type !== 'turn') throw new Error('找不到接力的回答')
    } else checkFiles(entry.files)
  }
  // 历史回答和会话可以属于已经离群的岗位，正在做的任务必须找得到现在的岗位。
  const pending = new Map(jobs.map(job => [job.id, job]))
  for (const job of jobs) {
    const turn = inTopic(job.id, job.thread)
    if (turn?.type !== 'turn' || turn.member !== job.member || members.get(job.member) !== turn.agent ||
      job.answer && inTopic(job.answer, job.thread)?.type !== 'post') throw new Error('待处理记录不完整')
  }
  for (const ask of asks) {
    const job = pending.get(ask.turn)
    const turn = job && inTopic(job.id, job.thread)
    // 新登记只留编号，问的话在那一段回答里。
    if (turn?.type !== 'turn' || !ask.kind && !turn.asked?.some(a => a.id === ask.id)) throw new Error('找不到提问的岗位或任务')
  }
  if (seats.some(s => !topics.has(s.thread)) || items.some(i => !topics.has(i.thread) ||
    i.source && inTopic(i.source, i.thread)?.type !== 'turn')) throw new Error('会话或事项找不到原来的记录')
  for (const file of files) {
    if ([file.id, file.name].some(n => !n || n === '.' || n === '..' || n.includes('/'))) throw new Error('附件位置不对')
    const info = await lstat(join(dir, 'files', file.id, file.name))
    if (!info.isFile() || info.size !== file.size) throw new Error('附件不完整')
  }
  return { data, rows }
}

function groupEntry(value: unknown): value is GroupEntry {
  if (!record(value) || typeof value.dir !== 'string' || !value.dir ||
    value.added !== undefined && typeof value.added !== 'string') return false
  const thing = value.thing
  return thing === undefined || record(thing) && typeof thing.parent === 'string' && typeof thing.title === 'string'
}

// 主登记能读时只补其中损坏的项。整份换回备用登记会丢掉新群，还会找回已删除的群。
export async function readIndex(root: string, skipped?: (path: string, error: unknown) => void): Promise<GroupIndex | undefined> {
  const index: GroupIndex = Object.create(null)
  let keys: string[] | undefined
  for (const name of ['groups.json', 'groups.json.bak']) {
    const file = join(root, 'groups', name)
    let entries: unknown
    try {
      entries = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      if (skipped && !(error instanceof SyntaxError)) throw error
      skipped?.(file, error)
      continue
    }
    if (!record(entries)) { skipped?.(file, '群登记不完整'); continue }
    keys ??= Object.keys(entries)
    const missing: string[] = []
    for (const key of keys) {
      const entry = entries[key]
      if (groupEntry(entry)) index[key] = entry
      else { missing.push(key); skipped?.(file, key) }
    }
    if (!missing.length) return index
    keys = missing
  }
  // 搬迁可以单独跳过坏群，备份不能把不完整的登记算作完好。
  return skipped ? index : undefined
}

/** 和 groups.ts 的 log() 同一个读法：读不出来的行跳过。 */
async function messages(roots: readonly string[], name: string): Promise<GroupMessage[]> {
  for (const root of roots) {
    const text = await readFile(join(root, 'groups', name), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; return undefined })
    if (text !== undefined) return text.split('\n').flatMap(line => { try { return line ? [JSON.parse(line) as GroupMessage] : [] } catch { return [] } }).sort((a, b) => a.at - b.at)
  }
  return []
}

/** 恢复以后副本在不在：和 groups.ts 的 resume() 同一个判断。 */
export const hasCopy = async (copy: string) => await realpath(copy).catch(() => '') === copy

function quietIndex(index: GroupIndex, copies: ReadonlySet<string>) {
  for (const entry of Object.values(index)) {
    delete entry.interrupted
    delete entry.holding
    delete entry.direct
    // 那时正删到一半：恢复就是要它回来，不接着删。同一个位置后来新立的项目也不能让它清掉。
    delete entry.removing
    const { thing } = entry
    if (!thing) continue
    // 留着「准备中」，启动时会当成没建完，把副本删掉。
    if (thing.state === 'preparing') thing.state = copies.has(thing.copy) ? 'open' : 'failed'
    // 这两个记号在启动时也会删副本。
    delete thing.merging
    delete thing.trashing
    if (thing.state === 'merged') delete thing.removing
  }
}

interface Task { items: Criterion[]; round?: string; limited?: true }
function quietStandards(book: Record<string, Task>, log: GroupMessage[]) {
  const last = new Map(taskParts(log).map(part => [part.id, part.messages.at(-1)!.id]))
  for (const [id, task] of Object.entries(book)) {
    if (task.items.some(item => item.state === 'checking')) delete task.round
    task.items = task.items.map(item => item.state === 'checking' ? { id: item.id, text: item.text, ...(item.from && { from: item.from }), state: 'open' } : item)
    // 被用量上限挡住的，下次用量放得过就会自己接着核对。
    delete task.limited
    // round 对不上最后一句，启动后就会自动叫人来核对。记成已经处理过，等他再说话才重新核对。
    const round = last.get(id)
    if (task.items.length && round) task.round = round
  }
}

interface Case { stage: string; auto?: true; resume?: unknown; reviseWaiting?: unknown; questions?: unknown; research?: unknown; lookup?: unknown; lastAttempt?: number; trusted?: true; seats?: unknown; paused?: boolean; trouble?: boolean; revising?: boolean; revision?: string; reviseKept?: string; reviseFailed?: boolean; build?: { broken?: string; done?: number } }
function quietCase(item: Case) {
  // 取回的对话不能自己去读。让它和中断的评估一样，等他点继续。
  if (item.stage === 'researching') {
    item.stage = 'meeting'
    delete item.lookup
    if (record(item.research) && item.research.state === 'running') {
      item.research.state = 'failed'
      item.research.why = 'stopped'
    }
  }
  // 旧版没有问题要答时也停在 asking，载入后会自己往下走，先换成现在的写法再停。
  if (item.stage === 'asking' && Array.isArray(item.questions) && !item.questions.length) item.stage = record(item.research) && item.research.state === 'draft' ? 'confirming' : 'scoping'
  delete item.auto
  // 等额度的、做到一半的，载入后都会自己接着做。取回来的是旧进度，都停住，等他点继续。
  if (item.stage === 'waiting' || item.stage === 'short') {
    item.stage = Array.isArray(item.seats) && item.seats.length ? 'meeting' : item.resume === 'scoping' ? 'scoping' : 'preparing'
    delete item.resume
    delete item.lastAttempt
    delete item.trusted
  }
  if (item.stage === 'preparing' || item.stage === 'scoping' || item.stage === 'meeting') item.paused = item.trouble = true
  if (item.revising) {
    delete item.revising
    delete item.reviseWaiting
    if (item.revision !== undefined) item.reviseKept = item.revision
    delete item.revision
    item.reviseFailed = true
  }
  if (item.stage === 'building' && record(item.build) && (!item.build.broken || item.build.broken === 'quit')) item.build.broken = 'other'
}

/**
 * 线上不跟着记录倒退：备份以后上过什么，取回来的这份里没有，所以最后一次不管当时怎样，线上现在是不是它都不清楚了。
 * proof 只留当时核实过、他看过的：往后还能退回到它；已经取回来过一次、还没说清的，上次留下的照旧。restored 由 release.ts 认，他说了线上是哪一版才去掉。
 */
function quietReleases({ releases }: { releases: Record<string, unknown>[] }) {
  const last = releases.at(-1)!
  if ((last.state !== 'live' && last.restored !== true) || last.proof === 'reachable') delete last.proof
  delete last.cause
  Object.assign(last, { state: 'unclear', restored: true })
}

/** 没有这一份就是 undefined，读不到就报错。 */
const present = <T>(reading: Promise<T>) => reading.catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
  throw error
})
const names = async (dir: string) => await present(readdir(dir)) ?? []

/**
 * 把从备份取回的记录里会自己动起来的都清掉。root 是还没换上去的那一份，里面有哪几份就清哪几份；
 * live 是现在的数据目录，只取回一份标准时，对话要从那里读。内容坏了的原样留着，由各自的功能停用；
 * 一时读不到的就中止恢复：当成没有的话，换上去以后又读得到，就会自己开工。
 */
export async function quietDown(root: string, live: string) {
  const dir = join(root, 'groups')
  // 登记读不到时不能悄悄换成备用的那份。
  for (const name of ['groups.json', 'groups.json.bak']) await present(readFile(join(dir, name)))
  const index = await readIndex(root)
  const change = async <T>(path: string, valid: (value: unknown) => boolean, edit: (value: T) => void) => {
    const text = await present(readFile(path, 'utf8'))
    let value: unknown
    try { value = text === undefined ? undefined : JSON.parse(text) } catch { return }
    if (!valid(value)) return
    edit(value as T)
    await putRecord(path, value)
  }
  for (const key of await names(join(root, 'rooms'))) {
    if (!/^[a-f0-9-]{36}$/u.test(key)) continue
    const { data } = await readRoom(join(root, 'rooms'), key)
    await putRecord(join(root, 'rooms', key, 'room.json'), { ...data, restored: true })
  }
  if (index) {
    const copies = new Set<string>()
    for (const { thing } of Object.values(index)) if (thing?.state === 'preparing' && await hasCopy(thing.copy)) copies.add(thing.copy)
    quietIndex(index, copies)
    // 上一份也换成同样的，不然哪天主文件坏了，会换回恢复之前的登记。
    for (const name of ['groups.json.bak', 'groups.json']) await putRecord(join(dir, name), index)
  }
  await change<{ rule: { paused: boolean } }[]>(join(dir, 'automations.json'), value => Array.isArray(value) && value.every(row => record(row) && record(row.rule)), rows => {
    for (const { rule } of rows) rule.paused = true
  })
  for (const name of await names(dir)) {
    if (!name.endsWith('.acceptance.json')) continue
    const log = await messages([root, live], name.replace(/\.acceptance\.json$/u, '.jsonl'))
    await change<Record<string, Task>>(join(dir, name), value => record(value) && Object.values(value).every(task => record(task) && Array.isArray(task.items) && task.items.every(record)), book => quietStandards(book, log))
  }
  for (const name of await names(join(root, 'committee'))) await change<Case>(join(root, 'committee', name, 'case.json'), record, quietCase)
  // 整份恢复不换上线记录，走到这里的都是单独取回的。
  for (const name of await names(join(root, 'projects'))) {
    const path = join(root, 'projects', name, 'releases.json')
    await change<Parameters<typeof quietReleases>[0]>(path, value => record(value) && Array.isArray(value.releases) && value.releases.length > 0 && value.releases.every(record), quietReleases)
  }
}

// 以下两项是旧群聊标准记录与定时自动开工的格式校验，供备份/恢复旧记录时使用。
const MAX_OBSERVED = 8
const MAX_CHECK_TEXT = 500
const MAX_RULES = 5
const MAX_FIXES = 3
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/u
const AUTO_STATES = ['checking', 'working', 'waiting', 'passed', 'review', 'done', 'stuck', 'stopped', 'missed', 'skipped', 'failed']

function validProof(proof: Proof) {
  if (!['me', 'monitor', 'claude', 'codex', 'antigravity'].includes(proof.by) ||
    typeof proof.text !== 'string' || !Number.isFinite(proof.at)) return false
  if (proof.kind === 'seen') return proof.by === 'me'
  return (proof.kind === 'test' || proof.kind === 'file' && typeof proof.name === 'string') && typeof proof.raw === 'string'
}

function validItem(item: Criterion) {
  if (typeof item.id !== 'string' || typeof item.text !== 'string' || (item.from !== undefined && typeof item.from !== 'string')) return false
  if (item.state === 'open' || item.state === 'checking') return true
  if (item.state === 'unsure') return typeof item.why === 'string' && (item.retry === undefined || item.retry === true)
  return (item.state === 'met' || item.state === 'unmet' && typeof item.why === 'string') &&
    Array.isArray(item.proof) && item.proof.length > 0 && item.proof.every(validProof)
}

const validLook = (look: unknown) => record(look) && (look.kind === 'preview' || look.kind === 'site' ||
  look.kind === 'thing' && typeof look.key === 'string' || look.kind === 'file' && typeof look.path === 'string')

function validTask(task: Record<string, unknown>) {
  return record(task) && Array.isArray(task.items) && (task.items as Criterion[]).every(validItem) &&
    (task.by === undefined || committeeAgents.includes(task.by as (typeof committeeAgents)[number])) && (task.why === undefined || typeof task.why === 'string') &&
    (task.checkFailed === undefined || task.checkFailed === true) && (task.limited === undefined || task.limited === true) &&
    (task.took === undefined || record(task.took) && Object.values(task.took).every(took => took === 'seen' || took === 'noted')) &&
    (task.looks === undefined || record(task.looks) && Object.values(task.looks).every(validLook)) &&
    (task.origin === undefined || typeof task.origin === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(task.origin)) &&
    Array.isArray(task.doer) && task.doer.every(agent => ['claude', 'codex', 'antigravity'].includes(agent as string)) &&
    [task.before, task.stamp, task.round].every(value => value === undefined || typeof value === 'string') &&
    (task.checkedAt === undefined || Number.isFinite(task.checkedAt)) && (task.reminded === undefined || task.reminded === true) &&
    (task.unavailable === undefined || task.unavailable === true) &&
    (task.write === undefined || record(task.write) && typeof task.write.id === 'string' && typeof task.write.dir === 'string' && Number.isFinite(task.write.startedAt)) &&
    (task.gate === undefined || record(task.gate) && typeof task.gate.id === 'string' && typeof task.gate.stamp === 'string') &&
    (task.observed === undefined || Array.isArray(task.observed) && task.observed.length <= MAX_OBSERVED &&
      task.observed.every(t => record(t) && typeof t.stamp === 'string' && typeof t.commandId === 'string' && typeof t.passed === 'boolean' && (t.partial === undefined || typeof t.partial === 'boolean') &&
        ['测试', '类型检查', '构建', '检查'].includes(t.scope as string) &&
        record(t.proof) && validProof(t.proof as unknown as Proof) && t.proof.kind === 'test' && t.proof.by === 'monitor' && (t.proof.raw as string).length <= 5000)) &&
    [task.original, task.seen, task.addedBy ?? {}].every(map => record(map) && Object.values(map).every(value => typeof value === 'string')) &&
    Array.isArray(task.costs) && task.costs.every(cost => record(cost) && typeof cost.id === 'string' && Number.isFinite(cost.at) &&
      ['claude', 'codex', 'antigravity'].includes(cost.agent as string) && (typeof cost.run === 'string' || Number.isSafeInteger(cost.tokens)))
}

/** 整份旧标准记录读不读得出来，供备份校验旧记录。 */
export function validBook(value: unknown): boolean {
  try { return record(value) && Object.values(value).every(task => record(task) && validTask(task)) } catch { return false }
}

function validAutoDraft(value: unknown): boolean {
  if (!record(value) || Object.keys(value).length !== 3) return false
  const words = value.kind === 'say' ? value.text : value.kind === 'check' ? value.command : undefined
  return typeof value.time === 'string' && CLOCK.test(value.time) && typeof words === 'string' && !!words.trim() &&
    !words.includes('\0') && words.trim().length <= (value.kind === 'say' ? maxGroupText : MAX_CHECK_TEXT)
}

function validAutoLast(last: unknown): boolean {
  return record(last) && Number.isFinite(last.at) && AUTO_STATES.includes(last.state as string) &&
    (last.state === 'skipped' ? ['active', 'quota', 'unread', 'full'].includes(last.why as string) : last.why === undefined) &&
    (last.thing === undefined || typeof last.thing === 'string' && last.thing.startsWith('thing:')) &&
    (last.text === undefined || typeof last.text === 'string') &&
    (last.fixes === undefined || Number.isInteger(last.fixes) && (last.fixes as number) >= 1 && (last.fixes as number) <= MAX_FIXES)
}

/** 整份旧自动开工安排读不读得出来，供备份校验旧记录。 */
export function validSchedule(value: unknown): boolean {
  try {
    if (!Array.isArray(value)) return false
    const ids = new Set<string>(), counts = new Map<string, number>()
    return value.every(row => {
      if (!record(row) || !record(row.rule) || !Number.isFinite(row.since) || typeof row.parent !== 'string' || !row.parent || row.parent.startsWith('thing:')) return false
      const { id, paused, createdAt, last, ...draft } = row.rule
      if (typeof id !== 'string' || !id || ids.has(id) || typeof paused !== 'boolean' || !Number.isFinite(createdAt) ||
        !validAutoDraft(draft) || (last !== undefined && !validAutoLast(last))) return false
      ids.add(id)
      const count = (counts.get(row.parent) ?? 0) + 1
      counts.set(row.parent, count)
      const claimed = row.claimed
      return count <= MAX_RULES && (claimed === undefined || record(claimed) && typeof claimed.day === 'string' && /^\d{4}-\d\d-\d\d$/u.test(claimed.day) &&
        Array.isArray(claimed.times) && claimed.times.length > 0 && claimed.times.every(time => typeof time === 'string' && CLOCK.test(time))) &&
        (row.previous === undefined || typeof row.previous === 'string' && row.previous.startsWith('thing:'))
    })
  } catch { return false }
}
