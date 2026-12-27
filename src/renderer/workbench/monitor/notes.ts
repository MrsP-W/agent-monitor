import { useEffect, useSyncExternalStore } from 'react'
import type { ProjectBridge } from '../../../shared/project.ts'

/** 说话框以外没写完的，存在后台：看改动、看效果、自动开工、立项这几页共用。这里只管存、放回、删，绝不替他发。 */
export type NotesBridge = Pick<ProjectBridge, 'notes' | 'saveNote'>
type Kind = 'changes' | 'preview' | 'auto' | 'idea' | 'revise' | 'answers' | 'note'
export type NotePlace = 'idea' | `${Exclude<Kind, 'idea'>}:${string}`
/** 一处输入框怎么交出现在写着的、怎么放回上次的。id 是群、事或立项的编号，idea 是空串。 */
interface Keeper {
  /** 没有写着的就是 null。 */
  read: (id: string) => object | null
  /** 存着的可能是坏的：认得出的放回，认不出的当没有。已经写了新的，不盖掉。 */
  put: (id: string, value: Record<string, unknown>) => void
}

const SAVE_MS = 500
const keepers = new Map<string, Keeper>()
/** 各页在自己的文件里登记一次。 */
export function keepNotes(kind: Kind, keeper: Keeper) { keepers.set(kind, keeper) }
const keeperOf = (place: string): [Keeper, string] | undefined => {
  const at = place.indexOf(':'), keeper = keepers.get(at < 0 ? place : place.slice(0, at))
  return keeper && [keeper, at < 0 ? '' : place.slice(at + 1)]
}
const textOf = (place: string) => { const [keeper, id] = keeperOf(place) ?? [], value = keeper?.read(id!); return value ? JSON.stringify(value) : '' }

const blank = () => ({
  bridge: undefined as NotesBridge | undefined, state: 'none' as 'none' | 'loading' | 'ready' | 'failed',
  /** 每一处后台现在存着的（或正在存的）那一份；没有就是没存着。 */
  kept: new Map<string, string>(),
  /** 改过、还没存的；没存上的，下次一起再存。 */
  dirty: new Set<string>(), failed: new Set<string>(),
  /** 移到别处去了的：移到了哪。那边存上以前，这边存着的不删。 */
  moved: new Map<string, string>(),
  /** 还没读回来，他就已经不要了的：读回来也不放。 */
  gone: new Set<string>(),
  /** 每一处第几次存：晚到的旧结果不算数。 */
  turns: new Map<string, number>(), timer: undefined as ReturnType<typeof setTimeout> | undefined,
})
let memory = blank()
/** 页面跟着重画用的次数，和放回过几次。 */
let version = 0, returned = 0
const views = new Set<() => void>()
const tell = () => { version++; for (const view of views) view() }
const watch = (view: () => void) => { views.add(view); return () => { views.delete(view) } }
/** 上次写了一半的读回来时，他已经写了新的：接在新写的前面。一样的、已经在里面的不重复。 */
export const joinOld = (old: string | undefined, now: string | undefined) => !old?.trim() || now?.includes(old) ? now ?? '' : now?.trim() ? `${old}\n${now}` : old
/** 测试之间清掉，也当作重新打开一次。 */
export function resetNotes() { clearTimeout(memory.timer); memory = blank() }

const mark = (place: string, bad: boolean) => { if (memory.failed.has(place) === bad) return; if (bad) memory.failed.add(place); else memory.failed.delete(place); tell() }

function load(bridge: NotesBridge) {
  if (memory.bridge === bridge && (memory.state === 'loading' || memory.state === 'ready')) return
  const mine = memory
  mine.bridge = bridge; mine.state = 'loading'
  void (async () => { const list = await bridge.notes(); if (!Array.isArray(list)) throw new Error('没读出来'); return list })().then(list => {
    if (mine !== memory || mine.bridge !== bridge) return
    mine.state = 'ready'
    let some = false
    for (const { place, value } of list) {
      const [keeper, id] = keeperOf(place) ?? []
      if (!keeper || !value || typeof value !== 'object') continue
      if (mine.gone.has(place)) { mine.kept.set(place, JSON.stringify(value)); mine.dirty.add(place); continue }
      // 坏的那一份只当没有，别处照常放回。
      try { keeper.put(id!, value as Record<string, unknown>) } catch { /* 当没有 */ }
      some = true
      mine.kept.set(place, mine.dirty.has(place) ? JSON.stringify(value) : textOf(place))
    }
    mine.gone.clear()
    if (some) returned++
    flushNotes()
    tell()
  }, () => {
    if (mine !== memory || mine.bridge !== bridge) return
    // 上次的读不出来，就不能存新的把它盖掉：照实说没存上，下次存之前再读一遍。
    mine.state = 'failed'
    for (const place of mine.dirty) if (textOf(place) !== '') mine.failed.add(place)
    tell()
  })
}

/** 马上存：停笔到点、切页、关窗、窗口收起时都走这里。 */
export function flushNotes() {
  clearTimeout(memory.timer)
  memory.timer = undefined
  const mine = memory, bridge = mine.bridge
  if (!bridge || mine.dirty.size + mine.failed.size === 0) return
  if (mine.state !== 'ready') { load(bridge); return }
  const places = new Set([...mine.dirty, ...mine.failed])
  mine.dirty.clear()
  for (const place of places) {
    if (mine.moved.has(place)) { mine.dirty.add(place); continue }
    const text = textOf(place)
    if (text === (mine.kept.get(place) ?? '') && !mine.failed.has(place)) continue
    const turn = (mine.turns.get(place) ?? 0) + 1
    mine.kept.set(place, text); mine.turns.set(place, turn)
    void (async () => bridge.saveNote(place, text === '' ? null : JSON.parse(text) as object))().catch(() => false).then(ok => {
      if (mine !== memory || mine.turns.get(place) !== turn) return
      mark(place, ok !== true)
      const freed = ok === true ? [...mine.moved].filter(([, to]) => to === place) : []
      for (const [from] of freed) mine.moved.delete(from)
      if (freed.length > 0) flushNotes()
    })
  }
}

/** 这一处变了：停笔半秒再存。空了，或带 now（发出去了、存好了）的马上存，免得半秒内断电，重开后又冒出来。 */
export function noteChanged(place: NotePlace, now = false) {
  memory.dirty.add(place)
  if (now || textOf(place) === '') { flushNotes(); return }
  clearTimeout(memory.timer)
  memory.timer = setTimeout(flushNotes, SAVE_MS)
}
/** from 写着的移到 to 名下了：先存 to，存上了才删 from 存着的，中间没存上也还留着一份。 */
export function noteMoved(from: NotePlace, to: NotePlace) {
  memory.moved.set(from, to); memory.dirty.add(from)
  // 记成和存着的不一样，to 一定真的存一次。
  memory.kept.set(to, 'moved')
  noteChanged(to, true)
}
/** 他不要了，或整份挪到别处去了：连存着的一起删。 */
export function noteGone(place: NotePlace) {
  memory.moved.delete(place)
  if (memory.state !== 'ready') memory.gone.add(place)
  noteChanged(place, true)
}
/** 这一处最近一次没存上。 */
export const noteFailed = (place: NotePlace) => memory.failed.has(place)

/** 打开页面时把上次没写完的放回去，只取一次；离开这一页、关窗、窗口收起时马上存。返回放回过几次，变了就是又放回了一些。后台没有这项能力时什么也不做。 */
export function useNotes(bridge: NotesBridge | undefined): number {
  useSyncExternalStore(watch, () => version)
  useEffect(() => {
    if (!bridge) return
    load(bridge)
    window.addEventListener('pagehide', flushNotes); window.addEventListener('beforeunload', flushNotes); window.addEventListener('monitor-visible', flushNotes); document.addEventListener('visibilitychange', flushNotes)
    return () => {
      window.removeEventListener('pagehide', flushNotes); window.removeEventListener('beforeunload', flushNotes); window.removeEventListener('monitor-visible', flushNotes); document.removeEventListener('visibilitychange', flushNotes)
      flushNotes()
    }
  }, [bridge])
  return returned
}

/** 放回时逐项认：认不出的一律当没有。 */
export const itemOf = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
export const listOf = <T>(value: unknown, read: (item: Record<string, unknown>) => T | undefined): T[] => !Array.isArray(value) ? [] : value.flatMap(one => { const item = itemOf(one), got = item && read(item); return got === undefined ? [] : [got] })
export const wordOf = (value: unknown) => typeof value === 'string' ? value : undefined
export const numberOf = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
/** 名字对着一段字的一组，不是字的丢掉。 */
export const wordsOf = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(itemOf(value) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
