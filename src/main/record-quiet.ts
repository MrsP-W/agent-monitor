import { open, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Criterion } from '../shared/acceptance.ts'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import type { GroupMessage } from '../shared/dispatch.ts'
import { taskParts } from '../shared/group-tasks.ts'
import { record } from './committee-proposal.ts'
import type { ThingEntry } from './groups.ts'

/** 群登记里的一项，只列备份和恢复要用到的。 */
export interface GroupEntry { dir: string; added?: string; /** 有它才显示成项目。 */ models?: unknown; interrupted?: unknown; holding?: unknown; direct?: unknown; thing?: ThingEntry }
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

/** 和 groups.ts 的 readIndex() 同一个读法：每一项都要写明文件夹，坏了就用旁边的上一份。 */
export async function readIndex(root: string): Promise<GroupIndex | undefined> {
  for (const name of ['groups.json', 'groups.json.bak']) {
    const index = await readRecord(join(root, 'groups', name))
    if (record(index) && Object.values(index).every(entry => record(entry) && typeof entry.dir === 'string')) return index as unknown as GroupIndex
  }
  return undefined
}

/** 和 groups.ts 的 log() 同一个读法：读不出来的行跳过。 */
async function messages(roots: readonly string[], name: string): Promise<GroupMessage[]> {
  for (const root of roots) {
    const text = await readFile(join(root, 'groups', name), 'utf8').catch(() => undefined)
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
    const { thing } = entry
    if (!thing) continue
    // 留着「准备中」，启动时会当成没建完，把副本删掉。
    if (thing.state === 'preparing') thing.state = copies.has(thing.copy) ? 'open' : 'failed'
    // 这两个记号在启动时也会删副本。
    delete thing.merging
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

interface Case { stage: string; lastAttempt?: number; trusted?: true; approved?: { progress?: { closedAt?: number; confirm?: string; repick?: string } } }
function quietCase(item: Case) {
  // 等额度的那种一恢复就会自己接着开会，改回请他选等不等。其余做到一半的，立项载入时本来就会停下。
  if (item.stage === 'waiting') {
    item.stage = 'short'
    delete item.lastAttempt
    delete item.trusted
  }
  if (item.stage !== 'started' || !item.approved || item.approved.progress?.closedAt !== undefined) return
  const { repick: _, ...progress } = item.approved.progress ?? { version: 1, passed: [], started: {} }
  item.approved.progress = { ...progress, confirm: 'restored' }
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

/**
 * 把从备份取回的记录里会自己动起来的都清掉。root 是还没换上去的那一份，里面有哪几份就清哪几份；
 * live 是现在的数据目录，只取回一份标准时，对话要从那里读。读不出来的原样留着，由各自的功能停用。
 */
export async function quietDown(root: string, live: string) {
  const dir = join(root, 'groups'), index = await readIndex(root)
  const change = async <T>(path: string, valid: (value: unknown) => boolean, edit: (value: T) => void) => {
    const value = await readRecord(path)
    if (!valid(value)) return
    edit(value as T)
    await putRecord(path, value)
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
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.endsWith('.acceptance.json')) continue
    const log = await messages([root, live], name.replace(/\.acceptance\.json$/u, '.jsonl'))
    await change<Record<string, Task>>(join(dir, name), value => record(value) && Object.values(value).every(task => record(task) && Array.isArray(task.items) && task.items.every(record)), book => quietStandards(book, log))
  }
  for (const name of await readdir(join(root, 'committee')).catch(() => [])) await change<Case>(join(root, 'committee', name, 'case.json'), record, quietCase)
  // 整份恢复不换上线记录，走到这里的都是单独取回的。
  for (const name of await readdir(join(root, 'projects')).catch(() => [])) {
    const path = join(root, 'projects', name, 'releases.json')
    await change<Parameters<typeof quietReleases>[0]>(path, value => record(value) && Array.isArray(value.releases) && value.releases.length > 0 && value.releases.every(record), quietReleases)
  }
}
