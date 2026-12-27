import { readdir, readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import type { GroupFile } from '../shared/dispatch.ts'
import type { SavedDraft } from '../shared/project.ts'
import { record } from './committee-proposal.ts'
import { groupId, type Broken } from './project-store.ts'
import { recordWrites, removedKeys } from './write-gate.ts'

/**
 * 没发的草稿和没送到的话。这里只管存、读、删，绝不替他发：不引用任何发话、派活的函数，
 * 话到底送到没有，由外面传进来的查法说了算。project-guards.spec.ts 守着这一条。
 */

/** 哪一处输入框，后台认得的只有这几种。say 群里的说话框；changes 看改动的意见；preview 看效果的意见；auto 自动开工没存的；idea 立项的想法；revise 立项书的修改意见；answers 没答完的题；note 评估时的补充说明。冒号后面是群、事或立项的编号。 */
const kinds = ['say', 'changes', 'preview', 'auto', 'revise', 'answers', 'note'] as const
export type Place = 'idea' | `${(typeof kinds)[number]}:${string}`
/** 群里说话框以外的那几处。 */
export const isNotePlace = (value: unknown): value is Exclude<Place, `say:${string}`> => typeof value === 'string' && /^(?:idea|(?:changes|preview|auto|revise|answers|note):.+)$/su.test(value)

/** 他点了发送的一句话，原样整句。编号就是它在群里的消息编号：查有没有送到、再发一次都认它。 */
export interface Letter {
  id: string
  /** 在哪个群的页面上发的。 */
  root: string
  /** 说给哪段对话；另开一件事的第一句还没有自己的对话，写群的。 */
  key: string
  at: number
  text: string
  files?: GroupFile[]
  look?: true
  ask?: string
  task?: string
  /** 只有一部分是他亲手写的，就记那部分。 */
  named?: string
  /** 另开一件事的第一句。 */
  apart?: true
}
type State = 'sending' | 'unsent' | 'unsure'

const text = (value: unknown) => typeof value === 'string'
const maybe = (value: unknown, test: (value: unknown) => boolean) => value === undefined || test(value)
const texts = (value: unknown) => Array.isArray(value) && value.every(text)
const flag = (value: unknown) => typeof value === 'boolean'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

function savedDraft(value: Record<string, unknown>): value is Record<string, unknown> & SavedDraft {
  const { aim, quoted, filled } = value
  return text(value.root) && text(value.text) && texts(value.files) && maybe(value.look, flag) && maybe(value.aside, flag) &&
    maybe(aim, item => record(item) && [item.id, item.key].every(text) && [item.title, item.task, item.ask].every(one => maybe(one, text)) && maybe(item.unread, flag) && maybe(item.apart, flag) && flag(item.look) && texts(item.seen)) &&
    maybe(quoted, list => Array.isArray(list) && list.every(span => Array.isArray(span) && span.length === 2 && span.every(Number.isSafeInteger))) &&
    maybe(filled, item => record(item) && text(item.text) && maybe(item.step, Number.isSafeInteger)) && maybe(value.letter, id => uuid.test(String(id)))
}
/** 群里说话框的样子已经定了，逐项查；别处的由各自的页面读回时自己认。 */
const fits = (place: string, value: unknown) => record(value) && (!place.startsWith('say:') || savedDraft(value) && value.root === place.slice(4))
const isLetter = (value: unknown): value is Letter => record(value) && uuid.test(String(value.id)) && [value.root, value.key, value.text].every(text) && Number.isFinite(value.at) &&
  [value.ask, value.task, value.named].every(one => maybe(one, text)) && [value.look, value.apart].every(one => maybe(one, flag)) &&
  maybe(value.files, list => Array.isArray(list) && list.every(file => record(file) && text(file.id) && text(file.name)))

/** 这一份在应用数据目录里的位置；读坏了、从备份取回时，用它认出是哪一处的。 */
export const draftId = (place: Place) => `drafts/${groupId(place)}.json`
export const letterId = (id: string) => {
  if (!uuid.test(id)) throw new Error('这句话的编号不对。')
  return `drafts/sending/${id}.json`
}
const words = {
  draft: { what: '没发的草稿', effect: '这一处写的字先不存。' },
  letter: { what: '一句没送到的话', effect: '这句话先不列出来。' },
}
type Loaded<T> = { state: 'missing' } | { state: 'ok'; value: T } | Broken
interface DraftFile { place: Place; value: object }
interface LetterFile { state: State; letter: Letter }

/** root 是应用数据目录。整个监控台只建一个，排队才有效。 */
export class DraftStore {
  private readonly queues = new Map<string, Promise<unknown>>()
  /** 这一次打开以后点了发送的：还在路上，不算没送到。 */
  private readonly going = new Set<string>()
  constructor(private readonly root: string, private readonly onTrouble?: (...parts: unknown[]) => void) {}

  private report(...parts: unknown[]) {
    try { this.onTrouble?.(...parts) } catch { /* 不影响草稿保存。 */ }
  }

  /** letters 只有没送到的和不确定的，早的在前。 */
  async read(): Promise<{ drafts: DraftFile[]; letters: (Letter & { unsure?: true })[]; broken: Broken[] }> {
    const drafts: DraftFile[] = [], letters: (Letter & { unsure?: true })[] = [], broken: Broken[] = []
    for (const id of await this.list('drafts')) {
      const found = await this.draft(id)
      if (found.state === 'ok') drafts.push(found.value)
      if (found.state === 'missing') throw new Error('刚才看到的' + words.draft.what + '暂时读不到，请稍后再试。')
      if (found.state === 'broken') broken.push(found)
    }
    for (const id of await this.list('drafts/sending')) {
      const found = await this.letter(id)
      if (found.state === 'missing') throw new Error('刚才看到的' + words.letter.what + '暂时读不到，请稍后再试。')
      if (found.state === 'broken') { broken.push(found); continue }
      const { state, letter } = found.value
      // 上次留下、还没查过的，也只能说不确定。
      if (!this.going.has(letter.id)) letters.push({ ...letter, ...(state !== 'unsent' && { unsure: true as const }) })
    }
    return { drafts, letters: letters.sort((a, b) => a.at - b.at), broken }
  }

  /** 清空了传 null。同一处排队存，最后一次存的留下来。没存上、或那一份读不出来，返回 false。 */
  save(place: Place, value: object | null): Promise<boolean> {
    if (value && !fits(place, value)) return Promise.resolve(false)
    const id = draftId(place), content = value && JSON.stringify({ version: 1, place, value })
    return this.queue(id, async () => {
      if ((await this.draft(id)).state === 'broken') {
        this.report('草稿保存失败', place, '原文件损坏')
        return false
      }
      await this.write(id, content, place.slice(place.indexOf(':') + 1))
      return true
    }).catch(error => {
      this.report('草稿保存失败', place, error)
      return false
    })
  }

  /** 说话框里存着的就是刚发的这一句才删掉，字和附件都要对得上。排到了再读一遍：等着存信的时候，他可能又写了别的。 */
  async dropSent({ root, text, files = [] }: Letter) {
    const id = draftId(`say:${root}`), names = (list: readonly string[]) => [...list].sort().join('\0')
    await this.queue(id, async () => {
      const found = await this.draft(id), draft = found.state === 'ok' && found.value.value as SavedDraft
      if (draft && draft.text.trim() === text.trim() && names(draft.files) === names(files.map(({ name }) => name))) await this.write(id, null)
    }).catch(() => {})
  }

  /** 交给后台以前先存下整句。没存上、或内容不对会抛错，这时不能交出去。 */
  async sending(letter: Letter) {
    this.going.add(letter.id)
    try { await this.put(letter, 'sending') } catch (error) { this.going.delete(letter.id); throw error }
  }

  /** 已经知道没送到的，直接放进「没发出去」：群里撤回来的那几句。 */
  async unsent(letter: Letter) {
    await this.put(letter, 'unsent')
    this.going.delete(letter.id)
  }

  /** 后台收下了、放回输入框了，或他不要了。 */
  async clear(id: string) {
    const file = letterId(id)
    await this.queue(file, () => this.write(file, null))
    this.going.delete(id)
  }

  /**
   * 重开以后，把上次留下的一句一句查清楚。look 只回答送到没有，出错算不确定。
   * 定了没送到的不再查：他后来又说一句一样的，会被当成它的回执。
   */
  async settle(look: (letter: Letter) => Promise<'sent' | 'unsent' | 'unsure'>) {
    await Promise.all((await this.list('drafts/sending')).map(id => this.queue(id, async () => {
      const found = await this.letter(id)
      if (found.state !== 'ok' || found.value.state === 'unsent' || this.going.has(found.value.letter.id)) return
      const { letter, state } = found.value, now = await look(letter).catch(() => 'unsure' as const)
      if (now === 'sent') await this.write(id, null)
      else if (now !== state) await this.write(id, JSON.stringify({ version: 1, state: now, letter }), letter.root, letter.key)
    })))
  }

  /** 还有几份正在存。退出时不是 0 就要先等 flush。 */
  get count() { return this.queues.size }
  /** 退出前等都存完。 */
  async flush() { await Promise.all(this.queues.values()) }

  private async put(letter: Letter, state: State) {
    const id = letterId(letter.id)
    // 话从界面那边传过来，类型拦不住：存进去自己读不回来，重开后他就再也看不到原话。
    if (!isLetter(letter)) throw new Error('这句话的内容不对，没有存。')
    const content = JSON.stringify({ version: 1, state, letter })
    await this.queue(id, async () => {
      if ((await this.letter(id)).state === 'broken') throw new Error(`${id} 读不出来，没有存。`)
      await this.write(id, content, letter.root, letter.key)
    })
  }

  /** 项目删了：owners 是它的群、名下的事和那次立项，没发的草稿和没送到的话都去掉。要先记进 removedKeys。 */
  async remove(owners: readonly string[]) {
    const mine = new Set(owners.flatMap(owner => kinds.map(kind => draftId(`${kind}:${owner}`))))
    for (const id of await this.list('drafts')) if (mine.has(id)) await this.queue(id, () => this.write(id, null))
    for (const id of await this.list('drafts/sending')) await this.queue(id, async () => {
      const found = await this.letter(id)
      if (found.state === 'ok' && [found.value.letter.root, found.value.letter.key].some(key => owners.includes(key))) await this.write(id, null)
    })
  }

  /** owners 是这几个字属于谁，删掉的项目只删不写。 */
  private write(id: string, content: string | null, ...owners: string[]) {
    const path = join(this.root, id)
    return recordWrites.write(() => content === null || owners.some(owner => removedKeys.has(owner)) ? rm(path, { force: true }) : writeFileAtomic(path, content, { mode: 0o600, dirMode: 0o700 }))
  }

  private queue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(work), done = run.then(() => {}, () => {})
    this.queues.set(id, done)
    void done.then(() => { if (this.queues.get(id) === done) this.queues.delete(id) })
    return run
  }

  /** 存到一半留下的临时文件、系统自己放的文件都不算。 */
  private async list(dir: string) {
    const names = await readdir(join(this.root, dir)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error })
    return names.filter(name => dir === 'drafts' ? /^[0-9a-f]{24}\.json$/u.test(name) : name.endsWith('.json') && uuid.test(name.slice(0, -5))).map(name => `${dir}/${name}`)
  }

  private draft(id: string) {
    return this.load<DraftFile>(id, words.draft, file => text(file.place) && draftId(file.place as Place) === id && fits(file.place as string, file.value))
  }
  private letter(id: string) {
    return this.load<LetterFile>(id, words.letter, file => ['sending', 'unsent', 'unsure'].includes(file.state as string) && isLetter(file.letter) && file.letter.id === basename(id, '.json'))
  }
  private async load<T>(id: string, say: Pick<Broken, 'what' | 'effect'>, valid: (file: Record<string, unknown>) => boolean): Promise<Loaded<T>> {
    const content = await readFile(join(this.root, id), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (content === undefined) return { state: 'missing' }
    try {
      const { version, ...file } = JSON.parse(content) as Record<string, unknown>
      if (version === 1 && valid(file)) return { state: 'ok', value: file as T }
    } catch { /* 只有内容损坏才跳过这一份。 */ }
    return { state: 'broken', id, ...say }
  }
}
