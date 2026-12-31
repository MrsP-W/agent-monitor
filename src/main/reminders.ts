import { compareWaitingOrder } from '../shared/waiting-order.ts'
import { ofRemoved, type Broken, type ProjectStore } from './project-store.ts'
import { removedKeys } from './write-gate.ts'

/** 一件等他处理的事。同一件事每次报上来，编号要一样：处理前后靠它认。 */
export interface Waiting {
  id: string
  /** 点开提醒到哪里。 */
  key: string
  title: string
  body: string
  /** 开始等待的时间；没有记录时回退到首次见到它的时间。 */
  at?: number
  /** 放着不管也不耽误别的，只提醒一次：改好了等他看、等合回。 */
  once?: true
  /** 只留在名单里，不弹提醒。 */
  quiet?: true
  /** 是哪个会话里的事。那个会话自己已经在等他时，合计里只算一次。 */
  session?: string
}
export interface Notice { title: string; body: string; key: string }

const hour = 3_600_000
/** 晚上 10 点到早上 8 点不弹。 */
const night = (at: number) => { const time = new Date(at).getHours(); return time >= 22 || time < 8 }

/**
 * 等他定的事该不该弹、弹哪一句、弹过几次。
 * 只看每次报上来的还没定的事，不靠各处自己来登记；弹窗由外面传进来的 show 做。
 */
export class Reminders {
  constructor(private readonly options: {
    store: ProjectStore
    now(): number
    /** 「等你确认时提醒」开着没有。 */
    on(): boolean
    /** 窗口就在他眼前。 */
    front(): boolean
    show(notice: Notice): void
  }) {}

  /**
   * 每分钟报一遍现在还没定的事，不在里面的就是处理了。
   * whole 是群那边这一次读全了没有：没读全时报上来的照常提醒，没报上来的次数先留着，不然会被当成处理了，下次又从头提醒。
   * unsure 是说不准还在不在的，写的是编号开头那一段：有它就只留它们的，别的照常清。
   * 立项那几件不从群那边来，每次都是全的，没报上来就是处理了。
   * 提醒记录坏了就不弹，把哪份坏了交回来。
   */
  async tick(waiting: readonly Waiting[], whole = true, unsure?: readonly string[]): Promise<Broken | undefined> {
    const { store, show } = this.options
    let notice: Notice | undefined
    const kept = (id: string) => !id.startsWith('case:') && (unsure ? unsure.some(start => id.startsWith(start)) : !whole)
    const saved = await store.update(null, 'reminders', ({ items }) => {
      const at = this.options.now()
      // 取名单的时候项目还在，这会儿已经删了的不算。
      const rows = waiting.filter(({ id, key, quiet }) => !quiet && !ofRemoved(id) && !removedKeys.has(key))
      for (const id of Object.keys(items)) if (!kept(id) && !rows.some(item => item.id === id)) delete items[id]
      // 关着的时候不记次数：再打开时，还没定的照样提醒他一次。
      if (!this.options.on()) return
      for (const { id } of rows) items[id] ??= { since: at, times: 0 }
      const front = this.options.front()
      if (!front && night(at)) return
      const due = rows.filter(({ id, once }) => {
        const { times, last } = items[id]!
        return last === undefined || !once && at - last >= (times === 1 ? hour : 4 * hour)
      })
      for (const { id } of due) items[id] = { since: items[id]!.since, times: items[id]!.times + 1, last: at }
      if (front || !due.length) return
      const first = [...due].sort((a, b) => compareWaitingOrder(
        { at: a.at ?? items[a.id]!.since, key: a.id },
        { at: b.at ?? items[b.id]!.since, key: b.id },
      ))[0]!
      notice = due.length === 1 ? { title: first.title, body: first.body, key: first.key }
        : { title: `有 ${due.length} 件事等你处理`, body: `最早的一件 · ${first.title}`, key: first.key }
    })
    if (saved.state === 'broken') return saved
    // 先存下次数再弹：存不上还弹，每分钟都会弹一次；弹完才存，中间退出，重开又弹一次。
    if (notice) show(notice)
  }
}
