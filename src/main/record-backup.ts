import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, truncate } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { BackupItem } from '../shared/project.ts'
import { record } from './committee-proposal.ts'
import { DraftStore } from './draft-store.ts'
import { groupId, ProjectStore } from './project-store.ts'
import { hasCopy, putRecord, quietDown, readIndex, readRecord, readRoom, type GroupIndex } from './record-quiet.ts'

type Kind = BackupItem['kind']
/** 每种留最近几份。 */
const keep: Record<Kind, number> = { day: 14, hand: 3, upgrade: 3, before: 3 }

/** 几份记录各自怎么算读得出来，和应用里平时读的是同一个函数。这里不能引用会发话的文件，所以由外面传进来。 */
export interface RecordRules {
  /** 一个群每件活的验收标准。 */
  acceptance(value: unknown): boolean
  automations(value: unknown): boolean
  /** id 是它所在文件夹的名字。 */
  committee(value: unknown, id: string): boolean
}

// phone-orders.json 不进备份，恢复旧记录不能让已经办过的手机指令再做一遍。
const covered = ['groups', 'rooms', 'committee', 'projects', 'drafts', 'reminders.json']
/** 整份恢复只换立项：群已经停用，界面上看不到，不能跟着倒退；提醒过几次也不倒退。 */
const returning = ['committee']
/** 能不能用要连群一起查：坏了的那几天，最后一份好的不能被轮换清掉。 */
const checked = ['groups', 'rooms', 'committee', 'reminders.json']
const indexId = 'groups/groups.json', noteId = 'restored.json'
const registry = (id: string) => id === indexId || /^rooms\/[a-f0-9-]{36}\/room\.json$/u.test(id)
/** 恢复时现在多出来的附件也留着：草稿和没送到的话不倒退，它们带的附件不能没了。没有记录提到的，哪里也不显示。 */
const attached = ['committee/drafts']
/** 登记读不出来会用旁边的上一份，所以两份算一份：要取一起取，要查一起查。 */
const together = (only: string) => only === indexId ? [indexId, indexId + '.bak'] : [only]

async function roomLabel(root: string, id: string) {
  const data = id !== indexId && await readRecord(join(root, id))
  return record(data) && record(data.room) && typeof data.room.name === 'string' ? `「${data.room.name}」群的登记` : '群的登记'
}

interface Manifest {
  version: 1
  kind: Kind
  /** 开始复制的那一刻：之后写的都不在里面。 */
  at: number
  /** 存的时候监控台是哪一版。 */
  app: string
  files: Record<string, { size: number; sha256: string }>
  /** 当时就读不出来的，照原样存着。别的记录不能因为它没有备份，也不能因为它恢复不了。 */
  broken?: string[]
  /** 存的时候已经跳过去的那几段，恢复到这份就从它们接着算。 */
  skipped?: Span[]
}
interface Span { from: number; to: number }
/** 取回来的记录按哪一版规则停住的。规则变严时加一。 */
const QUIET = 2
interface Request {
  quiet?: number
  version: 1
  name: string
  at: number
  only?: string
  /** 有了它就是已经开始换：put 换上去，drop 是那天还没有的，挪走。 */
  swap?: { put: string[]; drop: string[] }
}
interface Mismatch { gone: string[]; extra: string[] }
interface Note {
  version: 1
  /** 回到什么时候。 */
  to: number
  /** 还没点「知道了」的群。 */
  groups: Record<string, Mismatch>
  /** 对不上、又没有哪个群能写的，整句：后来新建的项目，所属的群不显示的事。 */
  elsewhere: string[]
  /** 现在这份记录跳过去的那几段。那段时间派出去的活，不该再冒出来。 */
  skipped: Span[]
}

/** broken 是读不出来的那几份，别的都备份好了。tell 是今天第一次说，要提醒他。 */
export type BackupResult = { state: 'ok'; broken?: string[]; tell?: boolean } | { state: 'failed'; why: string; tell: boolean }
/** stuck 是换到一半换不下去、也退不回来：这时不能打开任何记录。 */
export type RestoreResult = { state: 'ok'; to: number } | { state: 'failed' | 'stuck'; why: string }

interface Options {
  /** 应用数据目录。 */
  root: string
  /** 放各件事副本的文件夹。 */
  copies: string
  app: string
  now: () => number
  /** 复制一个文件或文件夹，to 还不存在。 */
  clone: (from: string, to: string) => Promise<unknown>
  /** 停住写入，等复制完再放开。 */
  still: <T>(copy: () => Promise<T>) => Promise<T>
  rules: RecordRules
}

const halted = '上次的恢复停在一半，先重新打开监控台'
/** message 直接给他看，后面由调用的地方加句号。 */
class Refused extends Error {}
function reason(error: unknown) {
  if (error instanceof Refused) return error.message
  const { code, message } = error as NodeJS.ErrnoException
  if (code === 'ENOSPC' || /No space left/iu.test(message)) return '磁盘满了'
  return code === 'EACCES' || code === 'EPERM' || /Permission denied|Operation not permitted/iu.test(message) ? '监控台没有权限读写记录所在的文件夹' : '复制到一半出错了'
}

/** 整个删掉一份备份。里面有只读的文件夹也收得掉；还是收不掉就放着，不能让今天的也跟着做不成。 */
async function clear(dir: string) {
  const unlock = async (at: string): Promise<void> => {
    await chmod(at, 0o700)
    for (const item of await readdir(at, { withFileTypes: true })) if (item.isDirectory()) await unlock(join(at, item.name))
  }
  await unlock(dir).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}
const there = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
  throw error
})
function stamp(at: number) {
  const time = new Date(at), two = (value: number) => String(value).padStart(2, '0')
  return `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())}-${two(time.getHours())}${two(time.getMinutes())}${two(time.getSeconds())}${String(time.getMilliseconds()).padStart(3, '0')}`
}
function named(id: string) {
  const parts = /^(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)(\d\d)(\d{3})-(day|hand|upgrade|before)$/u.exec(id)
  if (!parts) return
  const [y, m, d, h, min, s, ms] = parts.slice(1, 8).map(Number) as [number, number, number, number, number, number, number]
  return { id, kind: parts[8] as Kind, day: id.slice(0, 10), at: +new Date(y, m - 1, d, h, min, s, ms) }
}

async function digest(path: string) {
  const bytes = await readFile(path)
  return { size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }
}
async function listing(root: string, dir = ''): Promise<Manifest['files']> {
  const files: Manifest['files'] = {}
  for (const item of await readdir(join(root, dir), { withFileTypes: true })) {
    const id = dir ? `${dir}/${item.name}` : item.name
    if (item.isDirectory()) Object.assign(files, await listing(root, id))
    else if (item.isFile()) files[id] = await digest(join(root, id))
  }
  return files
}
/**
 * 对话最后一行没写完的，裁掉那半行。写完了只差换行的留着，读的时候也认它。
 * 直接派活单用的那份分工不存，恢复以后那件活不会接着跑。
 * 分工文件的锁不能跟着存：里面记着当时监控台的编号，恢复以后碰上别的程序用了同一个编号，就一直打不开。
 */
async function tidy(root: string) {
  const dir = join(root, 'groups')
  for (const name of await readdir(dir).catch(() => [])) {
    if (name.endsWith('.lock') || name.endsWith('.lent-roles.json')) await rm(join(dir, name))
    if (!name.endsWith('.jsonl')) continue
    const bytes = await readFile(join(dir, name)), end = bytes.lastIndexOf(10) + 1
    if (end === bytes.length) continue
    try { JSON.parse(bytes.subarray(end).toString()) } catch { await truncate(join(dir, name), end) }
  }
}

/** 每天备份群、立项、上线这些记录，要用时整份或单份取回。它只搬文件，不碰任何能发话、派活的东西。 */
export class RecordBackup {
  private readonly dir: string
  private readonly requestPath: string
  /** 换的时候用：new 是准备换上去的，old 是换下来的。 */
  private readonly work: string
  private queue: Promise<unknown> = Promise.resolve()
  private failure: string | undefined
  private told: string | undefined
  /** 换到一半停住了：这时的记录新旧混着，不能存成备份；还没换完的那次也不能被新的恢复盖掉。 */
  private halted = false
  /** 这一版的升级前备份做好了没有。没做好之前，不改升级前就有的立项记录。 */
  upgradeSaved = false
  /** 正在把记录换成备份里的那一份，几秒里什么都不能读。 */
  restoring = false

  constructor(private readonly options: Options) {
    this.dir = join(options.root, 'backups')
    this.requestPath = join(options.root, 'restore-request.json')
    this.work = join(this.dir, 'restoring')
  }

  /** 读任何记录之前先调这个。restore 是 stuck 时，不能再打开任何记录。 */
  beforeStart(): Promise<{ restore?: RestoreResult; backup?: BackupResult }> {
    return this.serial(async () => {
      const restore = await this.finishRestore().catch((): RestoreResult => ({ state: 'stuck', why: '记录恢复到一半停住了，请重新打开监控台，会接着做完。' }))
      this.restoring = false
      if (restore?.state === 'stuck') {
        this.halted = true
        this.failure = halted
        return { restore }
      }
      const backup = await this.due()
      return { ...(restore && { restore }), ...(backup && { backup }) }
    })
  }

  /** 今天做过了就什么也不做。升级前那份上次没做成的，先补它。 */
  daily() { return this.serial(async () => this.halted ? this.unfinished() : this.due()) }
  /** 他自己点的「现在备份」。升级前那份还没做成的，做的就是那一份。 */
  byHand() { return this.serial(async () => this.halted ? this.unfinished() : this.attempt(this.upgradeSaved ? 'hand' : 'upgrade')) }
  private unfinished(): BackupResult { return { state: 'failed', why: halted, tell: false } }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const done = this.queue.then(work)
    this.queue = done.catch(() => {})
    return done
  }

  private live(id: string) { return join(this.options.root, id) }
  /** 腾出这个位置。收不掉的改名挪开，下次做备份时再收，不能因为它就备份不了、恢复不了。 */
  private async vacate(path: string) {
    await clear(path)
    if (await there(path)) await rename(path, join(this.dir, randomUUID() + '.partial'))
  }
  /** 新的在前。 */
  private async names() { return (await readdir(this.dir).catch(() => [])).flatMap(name => named(name) ?? []).sort((a, b) => a.id < b.id ? 1 : -1) }
  private async manifest(id: string): Promise<Manifest | string> {
    const value = await readRecord(join(this.dir, id, 'manifest.json'))
    if (record(value) && typeof value.version === 'number' && value.version > 1) return '是更新的版本存的，现在这一版读不了'
    if (!record(value) || value.version !== 1 || !Number.isFinite(value.at) || !record(value.files) || !Object.values(value.files).every(file => record(file) && typeof file.size === 'number' && typeof file.sha256 === 'string')) return '里面的清单读不出来'
    return value as unknown as Manifest
  }

  private async due(): Promise<BackupResult | undefined> {
    const kind = await this.needed().catch((error: unknown) => this.failed(error))
    return typeof kind === 'string' ? this.attempt(kind) : kind
  }
  private async needed(): Promise<Kind | undefined> {
    const names = await this.names(), upgrade = names.find(item => item.kind === 'upgrade'), saved = upgrade && await this.manifest(upgrade.id)
    this.upgradeSaved = typeof saved === 'object' && saved.app === this.options.app
    // 第一次装、还没有任何记录时没有东西可存。
    if (!(await Promise.all(covered.map(id => there(this.live(id))))).includes(true)) { this.upgradeSaved = true; return }
    if (!this.upgradeSaved) return 'upgrade'
    return names.some(item => item.kind === 'day' && item.day === stamp(this.options.now()).slice(0, 10)) ? undefined : 'day'
  }

  private async attempt(kind: Kind): Promise<BackupResult> {
    try {
      const broken = [...new Set((await this.create(kind, this.options.now())).map(item => item.what))]
      if (kind === 'upgrade') this.upgradeSaved = true
      this.failure = undefined
      if (broken.length) return { state: 'ok', broken, tell: this.first(broken.join('、')) }
      this.told = undefined
      return { state: 'ok' }
    } catch (error) { return this.failed(error) }
  }
  private failed(error: unknown): BackupResult {
    this.failure = reason(error)
    return { state: 'failed', why: this.failure, tell: this.first('没备份成') }
  }
  /** 同一件事一天只提醒一次。 */
  private first(what: string) {
    const said = `${stamp(this.options.now()).slice(0, 10)} ${what}`, first = this.told !== said
    this.told = said
    return first
  }

  /**
   * 复制完整、摘要都记下了才改成正式的名字，读不出来的另外记明。旧的等新的做成了才清；spare 是正要用来恢复的那份，不清。
   * 交回读不出来的那几份。
   */
  private async create(kind: Kind, at: number, spare?: string) {
    const id = `${stamp(at)}-${kind}`, dir = join(this.dir, id), partial = dir + '.partial'
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    // 上次做到一半退出留下的。
    for (const name of await readdir(this.dir)) if (name.endsWith('.partial')) await clear(join(this.dir, name))
    let broken: { id: string; what: string }[]
    try {
      await mkdir(partial, { mode: 0o700 })
      let began = at
      await this.options.still(async () => { began = this.options.now(); for (const part of covered) if (await there(this.live(part))) await this.options.clone(this.live(part), join(partial, part)) })
      await tidy(partial)
      const files = await listing(partial)
      broken = await this.unreadable(partial, Object.keys(files))
      const skipped = await this.skipped()
      const manifest: Manifest = { version: 1, kind, at: began, app: this.options.app, files, ...(broken.length && { broken: broken.map(item => item.id) }), ...(skipped.length && { skipped }) }
      await putRecord(join(partial, 'manifest.json'), manifest)
      // 恢复途中断过一次，会用同一个名字重做。
      await this.vacate(dir)
      await rename(partial, dir)
    } catch (error) {
      await clear(partial)
      throw error
    }
    const olds = (await this.names()).filter(item => item.kind === kind).slice(keep[kind]), spared = new Set([spare])
    if (olds.length) {
      for (const item of broken) spared.add((await this.newest(item.id))?.id)
      // 各群的登记交替损坏时，能单独取回这个群的备份未必能整包恢复。
      if (broken.some(item => registry(item.id))) spared.add((await this.newest())?.id)
    }
    for (const old of olds) {
      if (spared.has(old.id)) continue
      // 先改名再删：删到一半退出，也不会留下一份看着完整、其实缺文件的。清不掉的下次再清。
      const gone = join(this.dir, old.id + '.partial')
      await rename(join(this.dir, old.id), gone).then(() => clear(gone)).catch(() => {})
    }
    return broken
  }

  /** 旧对话允许跳过坏行。新群的消息按批保存，有一批补不回来就报告这个群。 */
  private async unreadable(root: string, ids: readonly string[]) {
    const bad: { id: string; what: string }[] = [], { rules } = this.options
    const index = await readIndex(root), keys = new Map(Object.keys(index ?? {}).map(key => [groupId(key), key]))
    const store = new ProjectStore(root), drafts = new Map(ids.some(id => id.startsWith('drafts/')) ? (await new DraftStore(root).read()).broken.map(({ id, what }) => [id, what]) : [])
    const called = (hash: string) => {
      const key = keys.get(hash), entry = key === undefined ? undefined : index![key]
      return entry ? `「${entry.thing?.title ?? entry.added ?? basename(entry.dir)}」的` : ''
    }
    const registrations = new Set(ids)
    for (const id of ids) {
      const key = /^rooms\/([a-f0-9-]{36})\//u.exec(id)?.[1]
      if (key) registrations.add(`rooms/${key}/room.json`)
    }
    for (const id of registrations) {
      const [part, name, file] = id.split('/') as [string, string?, string?], path = join(root, id)
      const no = (what: string) => bad.push({ id, what })
      if (id === indexId) { if (!index) no('群的登记') }
      else if (registry(id)) {
        try { await readRoom(join(root, 'rooms'), name!) }
        catch { no(await roomLabel(root, id)) }
      }
      else if (id === 'groups/automations.json') { if (!rules.automations(await readRecord(path))) no('自动开工的安排') }
      else if (part === 'groups' && file === undefined && name!.endsWith('.acceptance.json')) { if (!rules.acceptance(await readRecord(path))) no(called(name!.slice(0, 24)) + '验收标准') }
      else if (part === 'committee' && file === 'case.json') { if (!rules.committee(await readRecord(path), name!)) no('一份立项书') }
      else if (drafts.has(id)) no(drafts.get(id)!)
      else { const read = await store.at(id); if (read?.state === 'broken') no((part === 'projects' ? called(name!) : '') + read.what) }
    }
    return bad
  }

  /** 这份备份能不能用，不能用就交回原因。only 是只看那一份。 */
  private async trouble(id: string, only?: string): Promise<string | undefined> {
    const manifest = await this.manifest(id), root = join(this.dir, id)
    if (typeof manifest === 'string') return manifest
    const ids = only !== undefined ? together(only).filter(file => Object.hasOwn(manifest.files, file)) : Object.keys(manifest.files).filter(file => checked.includes(file.split('/')[0]!))
    if (only !== undefined && !ids.length) return '里面没有这一份'
    for (const file of ids) {
      const now = await digest(join(root, file)).catch(() => undefined)
      if (!now) return '里面少了文件'
      if (now.sha256 !== manifest.files[file]!.sha256) return '里面的文件和当时存的不一样'
    }
    const bad = (await this.unreadable(root, only !== undefined ? [only] : ids)).filter(item => only !== undefined || registry(item.id) || !manifest.broken?.includes(item.id))
    if (bad.length) return `里面${bad.map(item => item.what).join('、')}读不出来`
  }

  /** 列出来时只看文件在不在、大小对不对；真要用时才逐个比内容。 */
  async list(): Promise<{ items: BackupItem[]; failed?: string }> {
    const items = await Promise.all((await this.names()).map(async ({ id, kind, at }): Promise<BackupItem> => {
      const manifest = await this.manifest(id)
      if (typeof manifest === 'string') return { id, kind, at, bad: manifest }
      for (const [file, { size }] of Object.entries(manifest.files)) {
        const info = await lstat(join(this.dir, id, file)).catch(() => undefined)
        if (info?.size !== size) return { id, kind, at: manifest.at, bad: info ? '里面的文件和当时存的不一样' : '里面少了文件' }
      }
      const broken = manifest.broken?.filter(registry)
      if (broken?.length) {
        const names = await Promise.all(broken.map(file => roomLabel(join(this.dir, id), file)))
        return { id, kind, at: manifest.at, bad: '里面' + names.join('、') + '读不出来' }
      }
      return { id, kind, at: manifest.at }
    }))
    return { items, ...(this.failure !== undefined && { failed: this.failure }) }
  }

  /** 最近能恢复的备份。传入记录路径只查这一份，省略时查整包。 */
  async newest(only?: string): Promise<{ id: string; at: number } | undefined> {
    for (const { id } of await this.names()) {
      if (await this.trouble(id, only) !== undefined) continue
      const manifest = await this.manifest(id)
      if (typeof manifest === 'object') return { id, at: manifest.at }
    }
    return undefined
  }

  /** 只记下来，重新打开监控台时才换。 */
  request(id: string, only?: string): Promise<{ state: 'ok' } | { state: 'failed'; why: string }> {
    return this.serial(async () => {
      if (this.halted) throw new Refused(halted)
      const why = named(id) ? await this.trouble(id, only) : '找不到了'
      if (why !== undefined) return { state: 'failed' as const, why: `这份备份不能用：${why}。` }
      await putRecord(this.requestPath, { version: 1, name: id, at: this.options.now(), ...(only !== undefined && { only }) } satisfies Request)
      return { state: 'ok' as const }
    }).catch(error => ({ state: 'failed', why: `没有恢复：${reason(error)}。` }))
  }

  /**
   * 上次点的恢复。开始换之前断掉，记录还是原来的，从头再做；开始换以后断掉，接着换完。
   * 换的每一步都是改名，做到哪了看文件在 new、old 还是正式的位置就知道。
   */
  private async finishRestore(): Promise<RestoreResult | undefined> {
    if (!await there(this.requestPath)) { await clear(this.work); return }
    this.restoring = true
    let asked = await readRecord(this.requestPath) as Request
    const refuse = async (why: string): Promise<RestoreResult> => {
      await rm(this.requestPath, { force: true })
      await clear(this.work)
      return { state: 'failed', why: `没有恢复：${why}。记录还是原来的样子。` }
    }
    if (!record(asked) || asked.version !== 1 || !named(asked.name)) return refuse('要恢复哪一份没有存下来')
    // 8.6 和更早的版本准备好、还没换完的，没按现在的规则停住会自己动起来的。先换回去，重新准备。
    if (asked.swap && asked.quiet !== QUIET) {
      await this.swapBack(asked.swap.put, asked.swap.drop)
      delete asked.swap
      await putRecord(this.requestPath, asked)
    }
    if (!asked.swap) {
      try {
        asked = { ...asked, quiet: QUIET, swap: await this.prepare(asked) }
        await putRecord(this.requestPath, asked)
      } catch (error) { return refuse(reason(error)) }
    }
    const { put, drop } = asked.swap!
    try { await this.swap(put, drop) } catch (error) {
      await this.swapBack(put, drop)
      return refuse(reason(error))
    }
    await rm(this.requestPath)
    await clear(this.work)
    const manifest = await this.manifest(asked.name)
    return { state: 'ok', to: typeof manifest === 'object' ? manifest.at : named(asked.name)!.at }
  }

  private async prepare({ name, only, at }: Request) {
    const why = await this.trouble(name, only), manifest = await this.manifest(name)
    if (why !== undefined || typeof manifest === 'string') throw new Refused(`这份备份不能用，${why}`)
    try { await this.create('before', at, name) } catch (error) { throw new Refused(`现在的记录没能先另存一份，${reason(error)}`) }
    await this.vacate(this.work)
    const next = join(this.work, 'new'), swap = { put: [] as string[], drop: [] as string[] }
    const ids = only !== undefined ? together(only) : returning
    for (const id of ids) if (await there(join(this.dir, name, id))) await this.fill(join(this.dir, name, id), join(next, id))
    await quietDown(next, this.options.root)
    if (only === undefined) for (const id of attached) if (await there(this.live(id))) await this.fill(this.live(id), join(next, id))
    for (const id of ids) {
      if (await there(join(next, id))) swap.put.push(id)
      else if (await there(this.live(id))) swap.drop.push(id)
    }
    if (only === undefined) {
      await putRecord(join(next, noteId), await this.lost(manifest.at))
      swap.put.push(noteId)
    } else if (only === indexId) {
      const index = await readIndex(next)
      if (!index && together(indexId).some(id => Object.hasOwn(manifest.files, id))) throw new Refused('这份备份不能用，里面群的登记读不出来')
      await putRecord(join(next, noteId), await this.compare(index ?? {}, manifest))
      swap.put.push(noteId)
    }
    return swap
  }

  /** 只补 to 里没有的，已经有的不动。 */
  private async fill(from: string, to: string) {
    if (!await there(to)) {
      await mkdir(dirname(to), { recursive: true, mode: 0o700 })
      await this.options.clone(from, to)
    } else if ((await lstat(from)).isDirectory()) for (const name of await readdir(from)) await this.fill(join(from, name), join(to, name))
  }

  private async swap(put: string[], drop: string[]) {
    for (const id of [...put, ...drop]) {
      const next = join(this.work, 'new', id), old = join(this.work, 'old', id), coming = put.includes(id)
      // 准备好的那份已经不在 new 里，就是换过了。
      if (coming && !await there(next)) continue
      if (await there(this.live(id))) {
        await mkdir(dirname(old), { recursive: true, mode: 0o700 })
        await rename(this.live(id), old)
      }
      if (!coming) continue
      await mkdir(dirname(this.live(id)), { recursive: true, mode: 0o700 })
      await rename(next, this.live(id))
    }
  }

  private async swapBack(put: string[], drop: string[]) {
    for (const id of [...put, ...drop].reverse()) {
      const next = join(this.work, 'new', id), old = join(this.work, 'old', id)
      if (put.includes(id) && !await there(next)) await rename(this.live(id), next)
      if (await there(old)) await rename(old, this.live(id))
    }
  }

  /** 按文件夹合并旧登记和已批准的立项，退回修改中的项目仍保留原目录。 */
  private async projects(root: string, index: GroupIndex) {
    const found = new Map(Object.values(index).flatMap(entry => entry.models && !entry.thing && !entry.removing ? [[entry.dir, entry.added ?? basename(entry.dir)] as const] : []))
    for (const name of await readdir(join(root, 'committee')).catch(() => [])) {
      const item = await readRecord(join(root, 'committee', name, 'case.json')), approved = record(item) && item.approved
      if (record(approved) && typeof approved.dir === 'string' && typeof approved.name === 'string' && !found.has(approved.dir)) found.set(approved.dir, approved.name)
    }
    return found
  }

  /** 整份恢复没动群，只写明哪些项目那时还没立项。上次恢复时跳过去的几段照旧。 */
  private async lost(to: number): Promise<Note> {
    const kept = await this.projects(join(this.work, 'new'), {}), elsewhere: string[] = []
    for (const [dir, name] of await this.projects(this.options.root, {})) if (!kept.has(dir)) elsewhere.push(`${name}：那时还没有这个项目，现在看不到它了；项目文件夹${await there(dir) ? '还在' : '也不在了'}`)
    return { version: 1, to, groups: (await this.note())?.groups ?? {}, elsewhere, skipped: await this.skipped() }
  }

  /** 只取回登记时用。对不上的只列出来，不删任何副本。标题从换下来的登记里找，两边都没有的只能写编号。 */
  private async compare(next: GroupIndex, { at: to }: Manifest): Promise<Note> {
    const { root: live, copies } = this.options, before = await readIndex(live) ?? {}
    // 只取回登记时，对话没有倒退，没有新跳过去的。
    const note: Note = { version: 1, to, groups: {}, elsewhere: [], skipped: await this.skipped() }
    const kept = await this.projects(live, next)
    for (const [dir, name] of await this.projects(live, before)) if (!kept.has(dir)) note.elsewhere.push(`${name}：那时还没有这个项目，现在看不到它了；项目文件夹${await there(dir) ? '还在' : '也不在了'}`)
    for (const [key, entry] of Object.entries(next)) if (entry.models && !entry.thing) note.groups[groupId(key)] = { gone: [], extra: [] }
    const list = (which: keyof Mismatch, title: string, parent: string | undefined, project: string) => {
      const group = parent === undefined ? undefined : note.groups[groupId(parent)]
      if (group) group[which].push(title)
      else note.elsewhere.push(`${(before[parent ?? ''] ?? next[parent ?? ''])?.added ?? project}：「${title}」${which === 'gone' ? '有记录，副本没有了' : '的副本还在'}`)
    }
    const things = Object.values(next).flatMap(entry => entry.thing ?? []), open = things.filter(thing => thing.state === 'open')
    for (const thing of open) if (!await hasCopy(thing.copy)) list('gone', thing.title, thing.parent, basename(thing.root))
    const known = new Map([...Object.values(before).flatMap(entry => entry.thing ?? []), ...things].map(thing => [thing.copy, thing]))
    for (const short of await readdir(copies).catch(() => [])) for (const name of await readdir(join(copies, short)).catch(() => [])) {
      const copy = join(copies, short, name), link = await readFile(join(copy, '.git'), 'utf8').catch(() => undefined)
      if (link === undefined || open.some(thing => thing.copy === copy)) continue
      const thing = known.get(copy), root = thing?.root ?? /^gitdir: (.+)\/\.git\/worktrees\/[^/]+\n?$/u.exec(link)?.[1]
      const parent = thing?.parent ?? Object.entries(next).find(([, entry]) => !entry.thing && root && (entry.dir === root || entry.dir.startsWith(root + '/')))?.[0]
      list('extra', thing?.title ?? `找不到名字的事（${short}）`, parent, name)
    }
    return note
  }

  private async note(): Promise<Note | undefined> {
    const value = await readRecord(this.live(noteId))
    return record(value) && value.version === 1 && record(value.groups) && Array.isArray(value.elsewhere) && Array.isArray(value.skipped) ? value as unknown as Note : undefined
  }

  /** 这个群刚恢复过、他还没点「知道了」：回到什么时候，哪些对不上。 */
  async restored(key: string): Promise<{ to: number } & Mismatch | undefined> {
    const note = await this.note(), group = note?.groups[groupId(key)]
    return group && { to: note!.to, ...group }
  }
  seenRestored(key: string): Promise<boolean> {
    return this.serial(async () => {
      const note = await this.note()
      if (!note) return false
      delete note.groups[groupId(key)]
      await putRecord(this.live(noteId), note)
      return true
    }).catch(() => false)
  }
  /** 对不上、又没有哪个群能写的，每条是给他看的一句话，不带句号。 */
  async elsewhere() { return (await this.note())?.elsewhere ?? [] }
  /** 恢复时跳过去的那几段时间。 */
  async skipped() { return (await this.note())?.skipped ?? [] }
}
