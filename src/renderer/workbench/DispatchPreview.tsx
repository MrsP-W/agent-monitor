import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { maxGroupFiles, maxGroupText, type DispatchBridge, type GroupChat, type GroupFile, type GroupInfo } from '../../shared/dispatch.ts'
import { sameText } from '../../shared/group-tasks.ts'
import { previewSteps, type PreviewAsk, type PreviewBridge, type PreviewSnapshot, type PreviewSpot, type PreviewTell } from '../../shared/preview.ts'
import { IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconEditOutlineMedium, IconRefreshOutlineMedium } from '../primitives/icons/index.tsx'
import { NoteEditor, Others, type Elsewhere } from './DispatchChanges.tsx'
import { asideWhy } from './DispatchCheck.tsx'
import { refusal, refusalText, type Refusal } from './DispatchProject.tsx'
import { Results, Tag } from './DispatchParts.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { groupHeld, ownWords, type AsideSay } from './monitor/changes-view.ts'
import { clockText, dayText } from './monitor/dispatch-view.ts'
import { isEscape } from './monitor/keys.ts'
import { itemOf, keepNotes, listOf, noteChanged, noteFailed, noteGone, noteMoved, numberOf, useNotes, wordOf } from './monitor/notes.ts'
import page from './DispatchPage.module.css'
import changes from './DispatchChanges.module.css'
import css from './DispatchPreview.module.css'

/** 「电脑」宽度下页面至少按这么宽排版，面板没这么宽就整页缩小，不让它变成手机的样子。 */
const WIDE = 1120
const PHONE = { width: 390, height: 844 }
/** 写意见的小框多大，用来算放在标记的哪一边。 */
const EDITOR = { width: 270, height: 112 }
/** 截图：等标记画好最多等多久、滚过去或换宽度后等页面停稳多久、截一张最多等多久（毫秒）。 */
const SHOT = { find: 900, step: 30, nudge: 150, still: 60, moved: 250, take: 1500 }
/** 一张图存成附件最多等多久，超时就只发文字（毫秒）。 */
const ATTACH_MS = 10_000
/** 滚过去的同时下面多出一块、或者刚换了宽度，这么久内再滚一次，免得那里又被挤出去（毫秒）。 */
const RESIZE_MS = 600

/** 一条意见的画面截图。taking 是还在截；file 是已经存成附件的那份，没发出去再发时接着用；gone 是意见已经删了。 */
interface Shot { taking?: Promise<void> | undefined; bytes?: Uint8Array; url?: string; file?: GroupFile; gone?: true }
/** 记下的一条意见：n 是标记上的编号，截图里也是它，删了别的也不变；指的是画面上哪里、是不是在手机宽度下看的、原话。again 是哪一次发的第几条、改了还不对的原话，这时 text 是补的话，可以是空的。 */
interface PreviewNote { id: string; n: number; spot: PreviewSpot; phone: boolean; text: string; again?: { at: number; n: number; text: string } | undefined; shot?: Shot | undefined }
/** 发回去的意见，编号是自己的，和待发时那条不是同一个。at 是发出的时间，同一次发的一样；said 是那次发的整段话，靠它在群里找到属于哪件事。ready 是那一轮已经做完、请他逐条看过，之后又忙起来也不收回；doubt 是点了「还不对」正在补的那句。 */
interface SentNote extends PreviewNote { at: number; said: string; ready?: true; doubt?: string | undefined; /** 重开后放回来的：补字的小框不抢焦点。 */ restored?: true }
/** 正在写、还没点「先记下」的一条；note 有就是在改已经记下的那条。 */
interface Draft { spot: PreviewSpot; phone: boolean; note?: PreviewNote | undefined; text: string; dirty: boolean; typed?: true; /** 重开后放回来的：不抢焦点，并写明原来指的是哪里，那里可能已经不在了。 */ restored?: true }
interface Kept {
  phone: boolean; picking: boolean; notes: PreviewNote[]; sent: SentNote[]; draft: Draft | undefined
  notesOpen: boolean; sending: boolean; sendError: Refusal | undefined
  listeners: Set<() => void>
}
/** 按群和另开的事记住，同一个群再按说给哪件事分开（GroupTask.id，新的一件是 new；另开的事整份只有一个，是空串）：换页、换群再回来，写到一半的和没发的意见都还在，两件事不串。 */
const memory = new Map<string, Map<string, Kept>>()
const placeOf = (key: string) => `preview:${key}` as const
function keptOf(key: string, from = ''): Kept {
  const parts = memory.get(key) ?? new Map<string, Kept>()
  memory.set(key, parts)
  let kept = parts.get(from)
  if (!kept) parts.set(from, kept = { phone: false, picking: false, notes: [], sent: [], draft: undefined, notesOpen: false, sending: false, sendError: undefined, listeners: new Set() })
  return kept
}
/** 记在 from 那件事名下的；不带就是这个群的全部。 */
const keptIn = (key: string, from?: string): readonly Kept[] => [...memory.get(key) ?? []].flatMap(([at, kept]) => from === undefined || at === from ? [kept] : [])
/** 测试之间清掉记住的意见。 */
export function resetPreviewMemory() { memory.clear() }
const unsentIn = (kept: Kept) => kept.notes.length + (kept.draft?.dirty && !kept.notes.some(note => note.id === kept.draft!.note?.id) ? 1 : 0) + kept.sent.filter(note => note.doubt?.trim()).length
/** 记在 from 名下的换到 to 名下；不带 key 就每个群都换。 */
export function renamePreview(from: string, to: string, key?: string) {
  for (const [of, parts] of memory) { const kept = key === undefined || of === key ? parts.get(from) : undefined; if (kept) { parts.delete(from); parts.set(to, kept); noteChanged(placeOf(of)) } }
}
/** 还没发出去的意见有几条：记下的、写了一半的、「还不对」里补了字没记下的。 */
export const previewUnsent = (key: string): number => keptIn(key).reduce((n, kept) => n + unsentIn(kept), 0)
/**
 * 一件事收尾了（自动开工收掉旧副本、合回了项目），没发的意见移到项目自己的「看效果」里，截图跟着走。返回移了几条。
 * 正在发的先不动，发完再来。编号和项目里已有的撞上时换新号，图上画的是旧号，不再带。
 */
export function movePreview(key: string, parent: string, bridge: Pick<DispatchBridge, 'discard'>): number {
  let moved = 0
  for (const [from, kept] of [...memory.get(key) ?? []]) {
    if (kept.sending) continue
    const going = [...kept.notes], add = (note: Omit<PreviewNote, 'id' | 'n'>) => going.push({ ...note, id: crypto.randomUUID(), n: nextNumber(going) })
    if (kept.draft?.dirty) {
      const { note, spot, phone } = kept.draft, text = kept.draft.text.trim(), at = going.findIndex(item => item.id === note?.id)
      if (at < 0) { if (text) add({ spot, phone, text, again: note?.again }) } else if (text) going[at] = { ...going[at]!, text }
    }
    for (const note of kept.sent) if (note.doubt?.trim()) add({ spot: note.spot, phone: note.phone, text: note.doubt.trim(), again: { at: note.at, n: note.n, text: saidOf(note) } })
    memory.get(key)!.delete(from)
    if (going.length === 0) { noteChanged(placeOf(key), true); continue }
    // 它原来那件已经没了，移过去的算给新的一件。
    const target = keptOf(parent, 'new'), fresh = going.filter(note => !target.notes.some(item => item.id === note.id || (item.text === note.text && item.phone === note.phone && JSON.stringify(item.spot) === JSON.stringify(note.spot))))
    for (const note of fresh) {
      const { shot } = note, taken = target.notes.some(item => item.n === note.n)
      if (shot?.file) { void bridge.discard(key, shot.file.id).catch(() => false); delete shot.file }
      if (taken && shot) { shot.gone = true; if (shot.url !== undefined) URL.revokeObjectURL(shot.url) }
      target.notes = [...target.notes, taken ? { ...note, n: nextNumber(target.notes), shot: undefined } : note]
    }
    for (const listener of target.listeners) listener()
    // 中间断了、没存上，宁可两边都有，也不两边都没有；重开后再移一次，已经移过去的上面认得出。
    noteMoved(placeOf(key), placeOf(parent))
    moved += fresh.length
  }
  return moved
}
/** 他点了「不要了」：意见和截图都不留，存成附件没发的也删掉。 */
export function forgetPreview(key: string, bridge: Pick<DispatchBridge, 'discard'>) {
  const all = keptIn(key)
  memory.delete(key)
  noteGone(placeOf(key))
  for (const { shot } of all.flatMap(kept => kept.notes)) if (shot) {
    shot.gone = true
    if (shot.url !== undefined) URL.revokeObjectURL(shot.url)
    if (shot.file) void bridge.discard(key, shot.file.id).catch(() => false)
  }
}

function spotBack(value: unknown): PreviewSpot | undefined {
  const item = itemOf(value), page = wordOf(item?.page), pageName = wordOf(item?.pageName), path = wordOf(item?.path), what = wordOf(item?.what), dx = numberOf(item?.dx), dy = numberOf(item?.dy)
  return page === undefined || pageName === undefined || path === undefined || what === undefined || dx === undefined || dy === undefined ? undefined : { page, pageName, path, what, dx, dy }
}
function noteBack(item: Record<string, unknown>): PreviewNote | undefined {
  const id = wordOf(item.id), n = numberOf(item.n), spot = spotBack(item.spot), text = wordOf(item.text), again = itemOf(item.again), at = numberOf(again?.at), of = numberOf(again?.n), said = wordOf(again?.text)
  if (!id || n === undefined || !spot || text === undefined) return undefined
  return { id, n, spot, phone: item.phone === true, text, ...(at !== undefined && of !== undefined && said !== undefined && { again: { at, n: of, text: said } }) }
}
function sentBack(item: Record<string, unknown>): SentNote | undefined {
  const note = noteBack(item), at = numberOf(item.at), said = wordOf(item.said), doubt = wordOf(item.doubt)
  return note && at !== undefined && said !== undefined && doubt ? { ...note, at, said, doubt, ready: true, restored: true } : undefined
}
function draftBack(value: unknown, notes: readonly PreviewNote[]): Draft | undefined {
  const item = itemOf(value), spot = spotBack(item?.spot), text = wordOf(item?.text), old = itemOf(item?.note), note = old && noteBack(old)
  return item && spot && text !== undefined ? { spot, phone: item.phone === true, text, dirty: true, typed: true, restored: true, ...(note && { note: notes.find(one => one.id === note.id) ?? note }) } : undefined
}
// 截图不存：重开后这几条只带文字和位置。发出去的只留「还不对」里正补着字的。
keepNotes('preview', {
  read: key => {
    const bare = ({ shot: _, ...note }: PreviewNote) => note
    const parts = [...memory.get(key) ?? []].map(([from, kept]) => ({ from, notes: kept.notes.map(bare), sent: kept.sent.filter(note => note.doubt?.trim()).map(bare),
      ...(kept.draft?.dirty && { draft: { spot: kept.draft.spot, phone: kept.draft.phone, text: kept.draft.text, ...(kept.draft.note && { note: bare(kept.draft.note) }) } }) }))
      .filter(part => part.notes.length + part.sent.length > 0 || part.draft)
    return parts.length > 0 ? { parts } : null
  },
  put: (key, value) => {
    for (const { from, notes, sent, draft } of listOf(value.parts, item => { const notes = listOf(item.notes, noteBack); return { from: wordOf(item.from), notes, sent: listOf(item.sent, sentBack), draft: draftBack(item.draft, notes) } })) {
      if (from === undefined || (notes.length + sent.length === 0 && !draft)) continue
      const kept = keptOf(key, from)
      // 编号和刚写的撞上时换新号。
      for (const note of notes) if (!kept.notes.some(item => item.id === note.id)) kept.notes = [...kept.notes, kept.notes.some(item => item.n === note.n) ? { ...note, n: nextNumber(kept.notes) } : note]
      kept.sent = [...sent.filter(note => !kept.sent.some(item => item.id === note.id)), ...kept.sent]
      kept.draft ??= draft
      for (const listener of kept.listeners) listener()
    }
  },
})

/** 没人在干活，也没有等他拍板或允许的。 */
const settled = (group: GroupInfo, chat: GroupChat) => !group.busy && !groupHeld(group, chat) && !chat.claude && chat.runs.length === 0
/** 发出去的那段话所在的那件事做完了没有，和群聊里「现在这件事」同一个判断：中间的汇报、失败、卡住都不算。 */
function finished(note: SentNote, chat: GroupChat): boolean {
  const said = chat.messages.find(message => message.from === 'me' && message.at >= note.at && sameText(message.text, note.said))
  const owner = said && chat.owners?.[said.id]
  // 归哪件事以后台记的为准；没带的旧数据里，新的一件在前，第一件比这句话开始得早的就是它。
  return said !== undefined && chat.tasks.find(task => owner !== undefined ? task.id === owner : task.startedAt <= said.at)?.state === 'done'
}
/** 可以去看改好没有的意见：说的那件事做完了，群里也歇下了。认过一次就记住，之后又忙起来也不收回。 */
function toCheck(sent: readonly SentNote[], group: GroupInfo, chat: GroupChat | undefined) {
  if (chat && sent.some(note => !note.ready) && settled(group, chat)) for (const note of sent) if (!note.ready && finished(note, chat)) note.ready = true
  return sent.filter(note => note.ready)
}
/** 入口上的数：先算改好了等他看一眼的，没有就算还没发的。from 是记在哪件事名下的，不带就数整个群的。 */
export function previewWaits(group: GroupInfo, chat: GroupChat | undefined, from?: string): { n: number; check: boolean } | undefined {
  const all = keptIn(group.key, from), check = all.reduce((n, kept) => n + toCheck(kept.sent, group, chat).length, 0), notes = all.reduce((n, kept) => n + kept.notes.length, 0)
  return check > 0 ? { n: check, check: true } : notes > 0 ? { n: notes, check: false } : undefined
}

/** 这个群哪些事名下还有没发的意见，或改好了等他看的。 */
export const previewLeft = (group: GroupInfo, chat: GroupChat | undefined) => [...memory.get(group.key) ?? []].flatMap(([id, kept]) => { const n = unsentIn(kept) + toCheck(kept.sent, group, chat).filter(note => !note.doubt?.trim()).length; return n > 0 ? [{ id, n }] : [] })

const whereText = (note: Pick<PreviewNote, 'spot' | 'phone'>, t: WorkbenchText) => [note.spot.pageName, note.spot.what, note.phone && t('dispatch.preview.where.phone')].filter(Boolean).join(' · ')
/** 说过的原话连在一起，不带「还不对」。 */
const saidOf = (note: PreviewNote) => [note.again?.text, note.text].filter(Boolean).join('；')
/** 待发的一条给他看的样子。 */
const shownText = (note: PreviewNote, t: WorkbenchText) => note.again === undefined ? note.text : [t('dispatch.preview.check.again', { text: note.again.text }), note.text].filter(Boolean).join('\n')
/** 没有图时靠它分清同名的几个：页面里的路径。 */
function placeText({ path }: PreviewSpot, t: WorkbenchText) {
  return t('dispatch.preview.say.place', { path: path.length > 200 ? `…${path.slice(-200)}` : path })
}
/**
 * 发回群里的话。shots 是哪条配了哪张图；只有一部分有图时写明哪几条没有，没图的补一句位置。
 * brief 不写位置，只在字数放不下时用。点名派活只看他这次写的字，另外交（ownWords）。
 */
function notesText(notes: readonly PreviewNote[], shots: ReadonlyMap<string, string>, now: number, t: WorkbenchText, brief = false) {
  const bare = notes.filter(note => !shots.has(note.id)).map(note => note.n)
  return [t('dispatch.preview.say.head', { n: notes.length }),
    ...notes.map(note => { const name = shots.get(note.id)
      return [`${note.n}. ${whereText(note, t)}`, !name && !brief && placeText(note.spot, t), note.again !== undefined && t('dispatch.preview.say.again', { time: stampText(note.again.at, now, t), n: note.again.n, text: note.again.text }),
        note.text && t(note.again === undefined ? 'dispatch.changes.say.note' : 'dispatch.preview.say.more', { text: note.text }), name && t('dispatch.preview.say.shot', { name })].filter(Boolean).join('\n   ') }),
    ...(shots.size > 0 ? [t('dispatch.preview.say.shots') + (bare.length > 0 ? t('dispatch.preview.say.noShot', { list: bare.join('、') }) : '')] : [])].join('\n\n')
}
const shotName = (note: PreviewNote, t: WorkbenchText) => t('dispatch.preview.shot.file', { n: note.n })
/** 新的一条编几号：接着现在最大的往下排。 */
const nextNumber = (notes: readonly PreviewNote[]) => Math.max(0, ...notes.map(note => note.n)) + 1

export interface DispatchPreviewProps {
  /** 正在看的那一份：群就是项目文件夹，另开的事是它的副本。 */
  group: GroupInfo
  /** 意见记给、发给哪件事：GroupTask.id，新的一件是 new；另开的事不带。 */
  from?: string | undefined
  /** 意见发给哪件事；另开的事写在标题里了，不带。 */
  whom?: string | undefined
  /** 能换着看的：群自己和每件没收尾的事。 */
  places: readonly GroupInfo[]
  chat: GroupChat | undefined
  previews: PreviewBridge
  /** 意见的截图存成附件、没发就删掉时清走。 */
  bridge: Pick<DispatchBridge, 'attach' | 'discard' | 'project'>
  t: WorkbenchText
  now: number
  onPlace: (key: string) => void
  /** 从「更多」进来时：别的事名下还有意见，点了换过去看。 */
  others?: readonly Elsewhere[] | undefined; onOther?: ((id: string) => void) | undefined
  /** 以「动手做」发到这个群；没发出去时返回原因。 */
  /** named 是他这次亲手写的话，点名派活只看它。 */
  onSend: (text: string, named: string, files?: readonly GroupFile[]) => Promise<AsideSay | undefined>
  onBack: () => void
  /** 页面底部说一句没做成。 */
  onAlert: (text: string) => void
}

/** 看效果：把项目跑起来直接看页面，在画面上指着哪里写意见，攒几条一起发回群里改；改好了逐条看。 */
export function DispatchPreview({ group, from, others, onOther, whom, places, chat, previews, bridge, t, now, onPlace, onSend, onBack, onAlert }: DispatchPreviewProps) {
  const key = group.key, root = group.thing?.parent ?? key, kept = keptOf(key, from), sendError = refusalText(root, kept.sendError)
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const update = useCallback((change: (kept: Kept) => void) => { change(kept); noteChanged(placeOf(key)); for (const listener of kept.listeners) listener() }, [kept, key])
  useNotes(bridge.project)
  const lost = noteFailed(placeOf(key))
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    kept.listeners.add(redraw)
    return () => {
      alive.current = false
      kept.listeners.delete(redraw)
      // 只点开没写字的不用留；下次进来先是正常用页面。
      if (kept.draft && !kept.draft.dirty) kept.draft = undefined
      kept.picking = false
    }
  }, [kept])

  const [snapshot, setSnapshot] = useState<PreviewSnapshot | null>()
  const reread = useRef(() => {})
  useEffect(() => {
    let live = true, asked = 0
    const read = () => { const turn = ++asked; void previews.read(key).catch(() => null).then(next => { if (live && turn === asked) setSnapshot(next) }) }
    const off = previews.onChange(changed => { if (changed === key) read() })
    reread.current = read
    read()
    return () => { live = false; off() }
  }, [previews, key])
  const start = () => { void previews.start(key).catch(() => false).then(ok => { if (!ok) onAlert(t('dispatch.preview.startFailed')) }) }
  const stop = () => { void previews.stop(key).catch(() => false).then(ok => { if (!ok) { onAlert(t('dispatch.preview.stopFailed')); reread.current() } }) }
  /** 点一次「重新打开页面」加一，页面整个重来。 */
  const [opened, setOpened] = useState(0)

  const below = useRef<HTMLDivElement>(null), frame = useRef<FrameHandle | null>(null)
  const notes = kept.notes, draft = kept.draft
  const checks = toCheck(kept.sent, group, chat), waiting = kept.sent.length - checks.length
  const web = snapshot?.kind === 'web', shown = web && snapshot.state === 'running' && snapshot.url !== undefined ? snapshot.url : undefined

  const picking = kept.picking && shown !== undefined
  const setPicking = useCallback((on: boolean) => update(state => { state.picking = on; if (!on && state.draft && !state.draft.dirty) state.draft = undefined }), [update])
  /** Esc 一层一层退：先收意见框，再退出「写意见」，再按才回群聊。写了字的意见框不收，把焦点放回去。焦点在外面和在页面里都走这里。返回这一下用掉没有。 */
  const stepBack = useCallback(() => {
    if (kept.draft?.dirty) frame.current?.focusDraft()
    else if (kept.draft) update(state => { state.draft = undefined })
    else if (kept.picking) setPicking(false)
    else return false
    return true
  }, [kept, setPicking, update])
  const layered = shown !== undefined && (picking || draft !== undefined)
  useEffect(() => {
    if (!layered) return
    const keydown = (event: globalThis.KeyboardEvent) => {
      // 焦点在意见框里时，由它自己收起。
      if (!isEscape(event) || event.defaultPrevented || event.target instanceof HTMLTextAreaElement) return
      if (stepBack()) event.preventDefault()
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  }, [layered, stepBack])

  const [pageReady, setPageReady] = useState(false)
  /** 意见不要了或发走了，图跟着扔；存成附件还没发的也从后台删掉。正在发的先不删，没发成再删。 */
  const dropShot = (shot: Shot | undefined, sent = false) => {
    if (!shot) return
    shot.gone = true
    if (shot.url !== undefined) { URL.revokeObjectURL(shot.url); delete shot.url }
    if (shot.file && !sent && !kept.sending) void bridge.discard(key, shot.file.id).catch(() => false)
  }
  /** 记下一条，顺手截下画面；截不到就只有文字，不等它。moved 是要先滚到那里。 */
  const addNote = (state: Kept, note: PreviewNote, moved: boolean) => {
    const shot: Shot = {}, turned = state.phone !== note.phone
    if (frame.current) {
      note.shot = shot
      shot.taking = frame.current.snap(note.id, note.spot, note.phone, moved || turned, rect => previews.capture(key, rect)).catch(() => null).then(bytes => {
        if (bytes && !shot.gone) { shot.bytes = bytes; shot.url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' })) }
        shot.taking = undefined
        update(() => {})
      })
    }
    state.phone = note.phone
    state.notes = [...state.notes, note]
  }
  const saveDraft = (raw: string) => {
    const text = raw.trim()
    update(state => {
      const now = state.draft
      if (!now) return
      state.draft = undefined
      const old = now.note && state.notes.find(note => note.id === now.note!.id)
      if (!old) { if (text || now.note?.again) addNote(state, { id: crypto.randomUUID(), n: nextNumber(state.notes), spot: now.spot, phone: now.phone, text, again: now.note?.again }, false) }
      else if (text || old.again !== undefined) state.notes = state.notes.map(note => note === old ? { ...note, text } : note)
      else { dropShot(old.shot); state.notes = state.notes.filter(note => note !== old) }
    })
  }
  const removeNote = (id: string) => update(state => {
    dropShot(state.notes.find(note => note.id === id)?.shot)
    state.notes = state.notes.filter(note => note.id !== id)
    if (state.draft?.note?.id === id) state.draft = undefined
    if (state.notes.length === 0) state.notesOpen = false
  })
  /** 写到一半的先写完，不换到别处去把它冲掉。 */
  const editNote = (note: PreviewNote) => {
    if (kept.draft?.dirty) { frame.current?.focusDraft(); return }
    update(state => { state.phone = note.phone; state.draft = { spot: note.spot, phone: note.phone, note, text: note.text, dirty: false } })
    frame.current?.show(note.spot)
  }
  const look = (note: PreviewNote) => { update(state => { state.phone = note.phone }); frame.current?.show(note.spot) }
  // 补一句的小框在列表靠下时，把它和按钮整个露出来。
  const [opening, setOpening] = useState<{ id: string }>()
  useEffect(() => { if (opening) below.current?.querySelector(`[data-doubt="${opening.id}"]`)?.scrollIntoView?.({ block: 'nearest' }) }, [opening])
  const passed = (note: SentNote) => update(state => { state.sent = state.sent.filter(item => item.id !== note.id) })
  /** 点了「还不对」：在那一条下面补一句，画面也滚过去；取消就还是没判。 */
  const doubt = (note: SentNote, text: string | undefined) => update(() => { note.doubt = text; delete note.restored })
  const saveDoubt = (note: SentNote, text: string) => update(state => {
    state.sent = state.sent.filter(item => item.id !== note.id)
    addNote(state, { id: crypto.randomUUID(), n: nextNumber(state.notes), spot: note.spot, phone: note.phone, text: text.trim(), again: { at: note.at, n: note.n, text: saidOf(note) } }, true)
    state.notesOpen = true
  })
  const doubting = checks.find(note => note.doubt?.trim()), half = draft?.dirty === true || doubting !== undefined

  // 图带不上不挡发送：只看光有文字时放不放得下。
  const briefest = notesText(notes, new Map(), now, t, true).length, tooLong = notes.length > 0 && briefest > maxGroupText
  /** 会带上图的那几条。 */
  const shooting = new Map(notes.filter(note => note.shot?.bytes || note.shot?.taking).slice(0, maxGroupFiles).map(note => [note.id, shotName(note, t)]))
  const carried = notesText(notes, shooting, now, t).length > maxGroupText ? new Map<string, string>() : shooting
  const held = groupHeld(group, chat)
  const sendNotes = async () => {
    if (kept.sending || kept.notes.length === 0 || tooLong || held || half) return
    const going = kept.notes
    update(state => { state.sending = true; state.sendError = undefined })
    await Promise.all(going.map(note => note.shot?.taking))
    const files: GroupFile[] = [], shots = new Map<string, string>()
    for (const note of going) {
      const shot = note.shot
      if (!shot?.bytes || files.length >= maxGroupFiles) continue
      if (!shot.file) {
        const storing = bridge.attach(key, new File([shot.bytes as BlobPart], shotName(note, t), { type: 'image/png' })).catch(() => 'failed' as const)
        const stored = await Promise.race([storing, pause(ATTACH_MS).then(() => 'late' as const)])
        // 晚到的那份没人用，删掉。
        if (stored === 'late') void storing.then(file => { if (typeof file !== 'string') void bridge.discard(key, file.id).catch(() => false) })
        // 存不下就只发文字。
        if (typeof stored === 'string') continue
        shot.file = stored
      }
      files.push(shot.file); shots.set(note.id, shot.file.name)
    }
    // 图没存全，说明会变长；放不下就退回只发文字，再放不下连位置也不写。
    const full = notesText(going, shots, Date.now(), t), plain = notesText(going, new Map(), Date.now(), t)
    const [said, sending] = full.length <= maxGroupText ? [full, files] : [plain.length <= maxGroupText ? plain : notesText(going, new Map(), Date.now(), t, true), []]
    const at = Date.now(), result = await onSend(said, ownWords(going), sending).catch(() => 'failed' as const)
    update(state => {
      state.sending = false
      if (result !== 'ok') { state.sendError = refusal(root, t('dispatch.changes.sendKept', { reason: asideWhy(result, t, 'preview') }), result === 'limit'); for (const { shot } of going) if (shot?.gone) dropShot(shot); return }
      state.notes = state.notes.filter(note => !going.includes(note)); state.notesOpen = false
      // 发的时候改过文字的那条还留着，图也留着。
      for (const { shot } of going) if (!state.notes.some(note => note.shot === shot)) dropShot(shot, sending.some(file => file.id === shot?.file?.id))
      state.sent = [...state.sent, ...going.map(({ shot: _, ...note }) => ({ ...note, id: crypto.randomUUID(), at, said }))]
    })
    if (result === 'ok') noteChanged(placeOf(key), true)
    if (result === 'ok' && alive.current && !kept.draft?.dirty) onBack()
  }
  const [fixing, setFixing] = useState(false)
  const fix = async () => {
    if (fixing || held || snapshot?.state !== 'failed') return
    setFixing(true)
    const said = t('dispatch.preview.say.failed', { why: t(`dispatch.preview.why.${snapshot.why}`), detail: snapshot.detail.slice(-4000) })
    const result = await onSend(said, '').catch(() => 'failed' as const)
    if (!alive.current) return
    setFixing(false)
    if (result === 'ok') onBack()
    else onAlert(asideWhy(result, t, 'preview'))
  }

  /** 画面上的标记：待发的是实心的，等他看改好没有的是空心的，正在写的那条也占一个号。 */
  const pins: Pin[] = [...notes.map(note => ({ id: note.id, spot: note.spot, n: note.n, label: t('dispatch.preview.pin', { n: note.n, text: shownText(note, t) }), check: false })),
    ...(draft && !draft.note ? [{ id: 'draft', spot: draft.spot, n: nextNumber(notes), label: t('dispatch.preview.note', { n: nextNumber(notes) }), check: false }] : []),
    ...checks.map(note => ({ id: note.id, spot: note.spot, n: note.n, label: t('dispatch.preview.pin', { n: note.n, text: saidOf(note) }), check: true }))]
  const state = snapshot && (snapshot.kind === 'app' && snapshot.state === 'running' ? 'app' : snapshot.state)
  const placeName = (item: GroupInfo) => item.thing ? item.thing.auto !== undefined ? t('dispatch.preview.place.auto', { title: item.thing.title }) : item.thing.title : t('dispatch.preview.place.main')
  /** 新写要有页面；已经写下的，页面停了、认不出项目了也照样能看、能改、能发。 */
  const footed = shown !== undefined || notes.length > 0
  /** 页面不在时，写了一半的挪到下面接着写。 */
  const adrift = shown === undefined && draft && (draft.typed || draft.note) ? draft : undefined
  const noteEditor = draft && <NoteEditor key={draft.note?.id ?? draft.spot.path + draft.spot.dx} quiet={draft.restored === true} lost={lost && draft.dirty} initial={draft.text} saved={draft.note?.text ?? ''} blank={draft.note?.again !== undefined} label={t('dispatch.preview.note', { n: draft.note?.n ?? nextNumber(notes) })} t={t}
    onType={text => { draft.text = text; draft.typed = true; const dirty = text.trim() !== (draft.note?.text ?? ''); if (dirty !== draft.dirty) update(() => { draft.dirty = dirty }); else noteChanged(placeOf(key)) }} onSave={saveDraft} onCancel={() => update(now => { now.draft = undefined })} />
  /** 一次发的算一批，编号各自从 1 起，有几批就分开列。 */
  const batches = [...new Set(checks.map(note => note.at))].map(at => checks.filter(note => note.at === at))
  const back = t(group.thing ? 'dispatch.thing.changes.back' : 'dispatch.changes.back')

  return <section className={`${page.chat} ${changes.changes} ${css.preview}`} aria-label={t('dispatch.preview')}>
    <header className={`${page.cHead} ${css.head}`}>
      <button type="button" className={page.back} data-always="" aria-label={back} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.preview.title')}</h2>
      {places.length > 1 ? <select className={`${page.pick} ${css.place}`} aria-label={t('dispatch.preview.place')} value={key} onChange={event => onPlace(event.target.value)}>
        {places.map(item => <option key={item.key} value={item.key}>{placeName(item)}</option>)}</select>
        : <span className={css.placeOnly}>{placeName(group)}</span>}
      {state && <span className={css.state} role="status"><Tag s={STATE_TAG[state]}>{t(`dispatch.preview.state.${state}`)}</Tag></span>}
      <span className={changes.hSide}>
        {shown !== undefined && <>
          <div className={css.width} role="radiogroup" aria-label={t('dispatch.preview.width')}>{[false, true].map(phone => <button type="button" key={String(phone)} role="radio" aria-checked={kept.phone === phone} tabIndex={kept.phone === phone ? 0 : -1}
            onKeyDown={event => { if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; event.preventDefault(); update(now => { now.phone = !phone }); (event.currentTarget.parentElement?.children[phone ? 0 : 1] as HTMLElement | undefined)?.focus() }}
            onClick={() => update(now => { now.phone = phone })}>{t(phone ? 'dispatch.preview.width.phone' : 'dispatch.preview.width.wide')}</button>)}</div>
          <button type="button" className={`${page.btn} ${changes.hBtn} ${css.reload}`} data-quiet="" aria-label={t('dispatch.preview.reload')} title={t('dispatch.preview.reload')} onClick={() => setOpened(opened + 1)}><IconRefreshOutlineMedium size={12} /><span>{t('dispatch.preview.reload')}</span></button></>}
        {snapshot && (snapshot.state === 'starting' || snapshot.state === 'running') ? <button type="button" className={`${page.btn} ${changes.hBtn}`} onClick={stop}>{t('dispatch.preview.stop')}</button>
          : null}
      </span>
    </header>
    {shown !== undefined ? <Frame key={`${shown}\n${opened}`} ref_={frame} url={shown} phone={kept.phone} picking={picking} pins={pins} t={t}
      editing={draft && { id: draft.note?.id ?? 'draft', node: draft.restored ? <><p className={css.from}>{whereText(draft, t)}</p>{noteEditor}</> : noteEditor }}
      onPicked={spot => { if (kept.draft?.dirty) frame.current?.focusDraft(); else update(now => { now.draft = { spot, phone: now.phone, text: '', dirty: false } }) }}
      onReady={setPageReady} onPin={id => { const note = kept.notes.find(item => item.id === id); if (note) editNote(note) }} onEscape={() => { if (!stepBack()) onBack() }} />
      : <div className={css.fill}>{snapshot === undefined ? <div className={page.hint} role="status"><p>{t('dispatch.preview.loading')}</p></div>
        : snapshot === null ? <div className={page.hint}><h3>{t('dispatch.preview.none.title')}</h3><p>{t('dispatch.preview.none.body')}</p></div>
        : snapshot.state === 'starting' ? <div className={`${page.hint} ${css.wide}`} role="status"><h3>{t('dispatch.preview.starting.title')}</h3>
          <ol className={css.steps}>{previewSteps.map((step, index) => { const at = previewSteps.indexOf(snapshot.step), how = index < at ? 'done' : index === at ? 'now' : 'next'
            return <li key={step} data-state={how}><i aria-hidden="true" /><span>{t(`dispatch.preview.step.${step}`)}</span><b>{t(`dispatch.preview.step.${how}`)}</b></li> })}</ol></div>
        : snapshot.state === 'failed' ? <Failed snapshot={snapshot} fixing={fixing} held={held} t={t} onFix={() => void fix()} onRetry={start} />
        : snapshot.kind === 'script' && snapshot.output ? <div className={css.output}>
          <h3>{t('dispatch.preview.script.output')}<time>{stampText(snapshot.output.at, now, t)}</time></h3>
          <pre tabIndex={0}>{snapshot.output.text}</pre>
          {snapshot.output.files.length > 0 && <><h3>{t('dispatch.preview.script.files')}</h3>
            <Results results={snapshot.output.files.map(name => ({ name, kind: 'file' as const }))} t={t} onOpen={index => { void previews.openFile(key, index).catch(() => false).then(ok => { if (!ok) onAlert(t('dispatch.preview.openFailed')) }) }} /></>}
          <p className={css.acts}><button type="button" className={page.btn} data-solid="" onClick={start}>{t('dispatch.preview.script.again')}</button></p></div>
        : <Ready snapshot={snapshot} t={t} onStart={start} />}</div>}

    <div ref={below} className={css.below}>
      {checks.length > 0 && <section className={css.checks} aria-label={t('dispatch.preview.check', { n: checks.length })}><h3>{t('dispatch.preview.check', { n: checks.length })}</h3>
        {batches.map(batch => <Fragment key={batch[0]!.at}>{batches.length > 1 && <h4>{t('dispatch.preview.check.batch', { time: stampText(batch[0]!.at, now, t), n: batch.length })}</h4>}
          <ul className={changes.pile}>{batch.map(note => <li key={note.id}><Where note={note} n={note.n} check t={t} onOpen={shown === undefined ? undefined : () => look(note)} /><p>{saidOf(note)}</p>
            {note.doubt !== undefined && <div className={css.doubt} data-doubt={note.id}><NoteEditor initial={note.doubt} saved="" blank quiet={note.restored === true} lost={lost && note.doubt.trim() !== ''} label={t('dispatch.preview.check.more', { n: note.n })} placeholder={t('dispatch.preview.check.placeholder')} t={t}
              onType={text => { const was = note.doubt?.trim() !== ''; note.doubt = text; if ((text.trim() !== '') !== was) update(() => {}); else noteChanged(placeOf(key)) }} onSave={text => saveDoubt(note, text)} onCancel={() => doubt(note, undefined)} /></div>}
            <span className={css.judge}>{note.doubt === undefined && <><button type="button" className={page.btn} aria-label={t('dispatch.preview.check.okLabel', { text: saidOf(note) })} onClick={() => passed(note)}>{t('dispatch.preview.check.ok')}</button>
              <button type="button" className={page.btn} data-quiet="" aria-label={t('dispatch.preview.check.noLabel', { text: saidOf(note) })} onClick={() => { doubt(note, ''); setOpening({ id: note.id }); look(note) }}>{t('dispatch.preview.check.no')}</button></>}</span></li>)}</ul></Fragment>)}</section>}
      {adrift && <div className={css.adrift} data-draft=""><p>{whereText(adrift, t)}</p>{noteEditor}</div>}
      {kept.notesOpen && notes.length > 0 && <ul className={changes.pile} aria-label={t('dispatch.changes.notes', { n: notes.length })}>{notes.map(note => <li key={note.id}>
        <Where note={note} n={note.n} t={t} onOpen={shown === undefined ? undefined : () => look(note)} /><p>{shownText(note, t)}</p>
        <span className={`${changes.nAct} ${css.acted}`}>{note.shot?.url !== undefined && (label => <span className={page.chip} data-image="" data-wait={carried.has(note.id) ? undefined : ''}><img src={note.shot!.url} alt={label} title={label} /></span>)(carried.has(note.id) ? t('dispatch.preview.shot', { n: note.n }) : t('dispatch.preview.shot.over', { n: note.n, max: maxGroupFiles, chars: maxGroupText }))}
          <button type="button" className={page.more} aria-label={t('dispatch.changes.note.editLabel', { text: saidOf(note) })} onClick={() => editNote(note)}>{t('dispatch.changes.note.edit')}</button>
          <button type="button" className={page.more} aria-label={t('dispatch.changes.note.removeLabel', { text: saidOf(note) })} onClick={() => removeNote(note.id)}>{t('dispatch.changes.note.remove')}</button></span></li>)}</ul>}
    </div>
    {half && notes.length > 0 && <p className={changes.sendAlert} data-s="wait">{t('dispatch.preview.draft')}
      <button type="button" className={page.more} onClick={() => {
        if (draft?.dirty && shown !== undefined) { update(now => { now.phone = draft.phone }); frame.current?.show(draft.spot); frame.current?.focusDraft() }
        else below.current?.querySelector<HTMLElement>(draft?.dirty ? '[data-draft] textarea' : `[data-doubt="${doubting!.id}"] textarea`)?.focus()
      }}>{t('dispatch.preview.draft.go')}</button></p>}
    {held && (notes.length > 0 || snapshot?.state === 'failed') && <p className={changes.sendAlert} data-s="wait" role="status">{notes.length > 0 ? t('dispatch.changes.sendKept', { reason: t('dispatch.say.held') }) : t('dispatch.say.held')}
      <button type="button" className={page.more} onClick={onBack}>{back}</button></p>}
    {group.thing?.auto !== undefined && (footed || snapshot?.state === 'failed') && <p className={`${changes.sendAlert} ${changes.auto}`} role="note">{t('dispatch.preview.autoNote')}</p>}
    {(tooLong || (sendError && !held)) && <p className={changes.sendAlert} role="alert">{tooLong ? t('dispatch.preview.tooLong', { n: briefest, max: maxGroupText }) : sendError}</p>}
    {lost && !half && notes.length > 0 && <p className={changes.sendAlert} role="alert">{t('dispatch.notes.lost')}</p>}
    <Others others={others} onOther={onOther} t={t} />
    {whom !== undefined && (notes.length > 0 || snapshot?.state === 'failed') && <p className={changes.whom}>{whom}</p>}
    {footed && <footer className={`${changes.foot} ${css.foot}`}>
      {shown !== undefined && <button type="button" className={`${page.btn} ${css.pick}`} aria-pressed={picking} onClick={() => setPicking(!picking)}><IconEditOutlineMedium size={12} />{t('dispatch.preview.pick')}</button>}
      {notes.length > 0 && <button type="button" className={`${page.btn} ${css.pick}`} data-quiet="" aria-expanded={kept.notesOpen} onClick={() => update(now => { now.notesOpen = !now.notesOpen })}>{t('dispatch.changes.notes', { n: notes.length })}</button>}
      {shown !== undefined && <span className={changes.fHint}>{picking ? t(pageReady ? 'dispatch.preview.pick.on' : 'dispatch.preview.pick.wait') : waiting > 0 && notes.length === 0 ? t('dispatch.preview.waiting', { n: waiting }) : notes.length === 0 ? t('dispatch.preview.pick.off') : ''}</span>}
      <button type="button" className={`${page.btn} ${changes.send}`} data-solid="" disabled={notes.length === 0 || tooLong || held || kept.sending || half} onClick={() => void sendNotes()}>{t(kept.sending ? 'dispatch.changes.sending' : 'dispatch.changes.send')}</button>
    </footer>}
  </section>
}

/** 状态牌沿用已有的几种样子。 */
const STATE_TAG = { idle: 'stopped', starting: 'live', running: 'run', app: 'run', failed: 'failed' } as const
const stampText = (at: number, now: number, t: WorkbenchText) => { const day = dayText(at, now, t), clock = clockText(at); return day === clock ? clock : `${day} ${clock}` }

/** 意见指的是哪里：编号和位置，点了滚到那里。 */
function Where({ note, n, check, t, onOpen }: { note: PreviewNote; n: number; check?: boolean; t: WorkbenchText; onOpen: (() => void) | undefined }) {
  return <button type="button" className={`${changes.pWhere} ${css.at}`} aria-label={t('dispatch.preview.note.open', { n })} disabled={!onOpen} onClick={onOpen}><i className={css.num} data-check={check ? '' : undefined} aria-hidden="true">{n}</i><span>{whereText(note, t)}</span></button>
}

/** 还没跑过：认出来是什么项目、会怎样，和一个主按钮。桌面应用打开以后也停在这里。 */
function Ready({ snapshot, t, onStart }: { snapshot: PreviewSnapshot; t: WorkbenchText; onStart: () => void }) {
  if (snapshot.kind === 'app' && snapshot.state === 'running') return <div className={page.hint}><h3>{t('dispatch.preview.app.on.title')}</h3><p>{t('dispatch.preview.app.on.body')}</p></div>
  return <div className={page.hint}><h3>{t(`dispatch.preview.${snapshot.kind}.title`)}</h3><p>{t(`dispatch.preview.${snapshot.kind}.body`)}</p>
    <div className={css.acts}><button type="button" className={page.btn} data-solid="" onClick={onStart}>{t(snapshot.kind === 'web' ? 'dispatch.preview.start' : snapshot.kind === 'app' ? 'dispatch.preview.app.open' : 'dispatch.preview.script.go')}</button></div></div>
}

/** 没跑起来：一句大白话说为什么，原始报错收着。 */
function Failed({ snapshot, fixing, held, t, onFix, onRetry }: { snapshot: PreviewSnapshot & { state: 'failed' }; fixing: boolean; held: boolean; t: WorkbenchText; onFix: () => void; onRetry: () => void }) {
  const [shown, setShown] = useState(false), detail = useId()
  return <div className={`${page.hint} ${css.wide}`} role="alert"><h3>{t('dispatch.preview.failed.title')}</h3><p>{t(`dispatch.preview.why.${snapshot.why}`)}</p>
    <div className={css.acts}><button type="button" className={page.btn} data-solid="" disabled={fixing || held} onClick={onFix}>{t(fixing ? 'dispatch.changes.sending' : 'dispatch.preview.fix')}</button><button type="button" className={page.btn} onClick={onRetry}>{t('dispatch.preview.retry')}</button></div>
    <button type="button" className={`${page.more} ${css.why}`} aria-expanded={shown} aria-controls={detail} onClick={() => setShown(!shown)}><IconChevronRightOutlineMedium size={10} />{t('dispatch.preview.detail')}</button>
    {shown && <pre id={detail} className={css.detail} tabIndex={0}>{snapshot.detail}</pre>}</div>
}

interface Pin { id: string; spot: PreviewSpot; n: number; label: string; check: boolean }
interface Rect { x: number; y: number; width: number; height: number }
interface FrameHandle {
  show: (spot: PreviewSpot) => void
  focusDraft: () => void
  /** 等这条的标记画好了截一张；moved 是要先滚到那里、等页面停稳。标记一直没出来、面板关了、截太久，或中途换了宽度、换了页、滚走了，都是 null。 */
  snap: (id: string, spot: PreviewSpot, phone: boolean, moved: boolean, take: (rect: Rect) => Promise<Uint8Array | null>) => Promise<Uint8Array | null>
}
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

/**
 * 嵌在面板里的页面，和盖在上面的标记、写意见的小框。
 * 标记的位置由页面里的那段脚本回报：页面一滚动、变宽变窄或换页就更新，标记始终跟着它指的地方。
 */
function Frame({ ref_, url, phone, picking, pins, editing, t, onReady, onPicked, onPin, onEscape }: {
  ref_: { current: FrameHandle | null }; url: string; phone: boolean; picking: boolean; pins: readonly Pin[]
  editing: { id: string; node: ReactNode } | undefined; t: WorkbenchText
  onReady: (ready: boolean) => void; onPicked: (spot: PreviewSpot) => void; onPin: (id: string) => void; onEscape: () => void
}) {
  const stage = useRef<HTMLDivElement>(null), view = useRef<HTMLIFrameElement>(null), editor = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const box = stage.current!
    const measure = () => setSize({ width: box.clientWidth, height: box.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  const scale = phone ? 1 : Math.min(1, size.width / WIDE)
  const wide = phone ? Math.min(PHONE.width, size.width) : size.width, high = phone ? Math.min(PHONE.height, size.height) : size.height
  const left = Math.round((size.width - wide) / 2)

  /** 页面说「准备好了」的次数：在里面换到另一个网址时会再说一次，要跟踪的位置得重新告诉它。 */
  const [ready, setReady] = useState(0)
  const [places, setPlaces] = useState<Extract<PreviewTell, { type: 'places' }>['places']>({})
  /** 只和这个地址的页面说话。本地文件做的样子没有地址，写作 null，发话时只能不限。 */
  const origin = useMemo(() => { try { return new URL(url).origin } catch { return undefined } }, [url])
  const ask = useCallback((message: PreviewAsk) => { if (origin !== undefined) view.current?.contentWindow?.postMessage(message, origin === 'null' ? '*' : origin) }, [origin])
  /** 换宽度时页面要先排好版再滚过去。 */
  const wanted = useRef<PreviewSpot>()
  const [asked, setAsked] = useState(0)
  /** 最近一次要滚过去的地方。换到另一个网址由页面里的脚本自己接着滚，这里不重发，免得把他拉回来。 */
  const heading = useRef<{ spot: PreviewSpot; at: number }>()
  const latest = useRef({ onReady, onPicked, onEscape })
  latest.current = { onReady, onPicked, onEscape }
  useEffect(() => () => latest.current.onReady(false), [])
  useEffect(() => {
    const heard = (event: MessageEvent<PreviewTell>) => {
      if (event.source !== view.current?.contentWindow || event.origin !== origin || event.data?.preview !== 'tell') return
      const said = event.data
      if (said.type === 'ready') {
        setPlaces({}); setReady(count => count + 1); latest.current.onReady(true)
      }
      else if (said.type === 'places') setPlaces(said.places)
      else if (said.type === 'picked') latest.current.onPicked(said.spot)
      else latest.current.onEscape()
    }
    window.addEventListener('message', heard)
    return () => window.removeEventListener('message', heard)
  }, [origin])
  useEffect(() => { if (ready) ask({ preview: 'ask', type: 'picking', on: picking }) }, [ask, ready, picking])
  const tracked = JSON.stringify(pins.map(({ id, spot }) => ({ id, spot })))
  useEffect(() => { if (ready) ask({ preview: 'ask', type: 'track', spots: JSON.parse(tracked) as { id: string; spot: PreviewSpot }[] }) }, [ask, ready, tracked])
  useEffect(() => { if (ready && wanted.current) { ask({ preview: 'ask', type: 'show', spot: wanted.current }); wanted.current = undefined } }, [ask, ready, phone, asked])
  const focusDraft = () => editor.current?.querySelector('textarea')?.focus({ preventScroll: true })
  const show = useCallback((spot: PreviewSpot) => { wanted.current = spot; heading.current = { spot, at: Date.now() }; setAsked(count => count + 1) }, [])
  useEffect(() => {
    const going = heading.current
    if (!going || Date.now() - going.at >= RESIZE_MS) return
    // 页面自己要过一会儿才知道变了大小，等它排好再滚。
    const timer = setTimeout(() => { wanted.current = going.spot; setAsked(count => count + 1) }, 80)
    return () => clearTimeout(timer)
  }, [wide, high])
  /** 正在截图：上次意见的空心标记和写意见的小框先让开。 */
  const [snapping, setSnapping] = useState(0)
  /** 此刻画面是什么样：按多宽显示、页面准备好第几次、某一条的标记在哪（看不见为空）。 */
  const scene = useRef<(id: string) => { phone: boolean; ready: number; x: number; y: number } | undefined>(() => undefined)
  const snap = useCallback<FrameHandle['snap']>(async (id, spot, wantPhone, moved, take) => {
    if (moved) show(spot)
    for (let waited = 0; scene.current(id)?.phone !== wantPhone; waited += SHOT.step) {
      if (waited >= SHOT.find || !stage.current) return null
      // 写的时候把页面滚走了：先滚回来。
      if (!moved && waited >= SHOT.nudge) { moved = true; show(spot) }
      await pause(SHOT.step)
    }
    if (moved) await pause(SHOT.moved)
    setSnapping(count => count + 1)
    try {
      await pause(SHOT.still)
      const box = stage.current?.getBoundingClientRect(), before = scene.current(id)
      if (!box || before?.phone !== wantPhone) return null
      const bytes = await Promise.race([take({ x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }), pause(SHOT.take).then(() => null)])
      // 等页面把最新的位置报回来再核对：截的时候画面变了，这张就不要；面板关了，截到的也不是这个页面。
      await pause(SHOT.still)
      const after = scene.current(id)
      const same = after && after.phone === before.phone && after.ready === before.ready && Math.abs(after.x - before.x) < 2 && Math.abs(after.y - before.y) < 2
      return stage.current && same ? bytes : null
    } finally { setSnapping(count => count - 1) }
  }, [show])
  useEffect(() => {
    ref_.current = { focusDraft, show, snap }
    return () => { ref_.current = null }
  }, [ref_, show, snap])

  /** 页面里的坐标换成面板里的；滚出去看不见的不画。 */
  const at = (id: string) => {
    const place = places[id]
    if (!place) return undefined
    const x = place.x * scale, y = place.y * scale
    return { x: left + x, y, seen: x >= -4 && y >= -4 && x <= wide + 4 && y <= high + 4 }
  }
  scene.current = id => { const place = at(id); return place?.seen ? { phone, ready, x: place.x, y: place.y } : undefined }
  const spot = editing && at(editing.id)
  const roomy = (value: number, most: number) => Math.max(8, Math.min(value, most - 8))
  // 小框放在标记右下方；放不下就翻到上面、挪回来。它指的地方滚出去了，也停在边上看得见。
  const anchor = spot ?? { x: size.width / 2 - EDITOR.width / 2, y: 0 }
  const editorAt = { left: roomy(anchor.x + 16, size.width - EDITOR.width), top: roomy(anchor.y + 16 + EDITOR.height > size.height - 8 ? anchor.y - 16 - EDITOR.height : anchor.y + 16, size.height - EDITOR.height) }

  return <div ref={stage} className={css.stage} data-phone={phone ? '' : undefined} data-picking={picking ? '' : undefined} data-snapping={snapping > 0 ? '' : undefined}>
    <div className={css.view} style={{ left, width: wide, height: high }}>
      <iframe ref={view} src={url} sandbox="allow-scripts allow-same-origin allow-forms allow-modals" title={t('dispatch.preview.page')} style={{ width: wide / (scale || 1), height: high / (scale || 1), transform: scale === 1 ? undefined : `scale(${scale})` } as CSSProperties} /></div>
    {pins.map(pin => { const place = at(pin.id)
      return place?.seen && <button type="button" key={pin.id} className={css.pin} data-check={pin.check ? '' : undefined} data-on={editing?.id === pin.id ? '' : undefined} disabled={pin.check || pin.id === 'draft'} style={{ left: Math.min(place.x, size.width - 28), top: Math.max(place.y, 28) }} title={pin.label} aria-label={pin.label} onClick={() => onPin(pin.id)}>{pin.n}</button> })}
    {editing && <div ref={editor} className={css.editor} style={{ ...editorAt, width: EDITOR.width }}>{editing.node}</div>}
  </div>
}
