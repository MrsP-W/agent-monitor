import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { maxChangeLines, maxCommitText, type ChangeCommit, type ChangeFile, type ChangeLine, type ChangePlace, type ChangesSnapshot, type ChangeText, type CommitResult, type MergeResult } from '../../shared/changes.ts'
import { currentTask } from '../../shared/group-tasks.ts'
import { maxGroupText, type DispatchBridge, type GroupChat, type GroupInfo, type GroupThing } from '../../shared/dispatch.ts'
import { languageForPath, useCodeHighlighter, type HighlightSpan } from '../primitives/code-highlighting.ts'
import { IconBranchOutlineMedium, IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconFolderCloseMedium, IconRefreshOutlineMedium } from '../primitives/icons/index.tsx'
import { AcceptanceMerge } from './DispatchAcceptance.tsx'
import { useForeground } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { conflictText, defaultSay, groupHeld, MERGE_PATHS, mergeRefusedText, saidGoal, fileKey, lineKey, notedPaths, noteFileKey, notesText, notesTooLong, ownWords, pickedByDefault, pickedPaths, placeTitle, refusedText, sameLine, settleFiles, settleNotes, splitPath, type AsideSay, type ChangeNote } from './monitor/changes-view.ts'
import { clockText, dayText } from './monitor/dispatch-view.ts'
import page from './DispatchPage.module.css'
import css from './DispatchChanges.module.css'

/** 行数超过这么多的文件不上色：一次给几千行分词会让页面顿一下。 */
const HIGHLIGHT_LINES = 1500
/** 一个群最多记住这么多个文件的内容；正在看的、写了意见或草稿的不算在内。 */
const TEXT_CACHE = 30

/**
 * 正在看的那个文件：commit 不带就是还没提交的。
 * 选中时就把提交的标题、文件夹是不是主文件夹和分支、像不像存密码的文件记下来：之后它离开了清单（比如那次提交排到 30 次以外），写意见时仍按原来的说。
 */
type Picked = { place: string; path: string; commit?: string | undefined; title?: string | undefined; main?: true | undefined; branch?: string | undefined; secret?: true | undefined }
/**
 * 正在写、还没点「先记下」的一条意见，一个文件最多一条。切文件、切群、离开这一页都留着，只有取消才丢。
 * 打开时就记住是哪一行（原文和行号）：刷新后同一个行号上可能已经是别的代码，不能跟着换。
 */
interface Draft {
  readonly file: string; readonly place: string; readonly path: string; readonly commit?: string | undefined
  /** 打开时的提交标题和分支：记下时按这个算，不跟着文件夹换到别的分支上。 */
  readonly title?: string | undefined; readonly main?: true | undefined; readonly branch?: string | undefined
  /** 像存密码的文件：记上了就不去掉，文件离开清单再回来也不带原文。 */
  secret?: true | undefined
  /** 在改一条已经记下的意见：它的编号和打开时的样子。 */
  readonly note?: ChangeNote | undefined
  /** 新写在某一行上；note 和 line 都没有就是对整个文件说的。 */
  readonly line?: ChangeLine | undefined
  /** 框里现在的字。打字时直接改这里，不让整页跟着重画。 */
  text: string
  /** 框里的字和记下的不一样：这时不能「发回去改」。 */
  dirty: boolean
}
/** 读到的一个文件的内容。stamp 是读它时清单上那个文件夹的版本，对不上就说明右边看的不是清单这一版。 */
type Cached = { text: ChangeText | null; stamp?: string | undefined }
/** 一次提交的结果，连同提交那一刻文件夹在哪个分支上：分支换了，这个结果就不作数了。 */
type Outcome = { result: CommitResult; main?: true | undefined; branch?: string | undefined; seen?: string | undefined }

/** 一个群在这一页里记住的东西：换页、切群再回来还停在原处，没发出去的意见不丢；正在发、正在提交也记在这里，退出再进来不能重复点。 */
interface Kept {
  /** undefined 还没读到过，null 读不出来。 */
  snapshot: ChangesSnapshot | null | undefined
  reading: boolean
  picked?: Picked | undefined
  /** 窄窗口里现在看的是清单还是文件。 */
  view: 'list' | 'file'
  /** 每个文件夹里改过勾选的文件；没改过的按默认。 */
  picks: ReadonlyMap<string, ReadonlyMap<string, boolean>>
  /** 每个文件夹里改过的提交说明。 */
  says: ReadonlyMap<string, string>
  /** 展开的提交。 */
  opened: ReadonlySet<string>
  texts: ReadonlyMap<string, Cached>
  /** 最近一次没读出来的文件：和「后台说文件不在了」是两回事，不记成内容，可以再试。 */
  failed: ReadonlySet<string>
  /** 每个文件夹最近一次点提交的结果。 */
  outcomes: ReadonlyMap<string, Outcome>
  notes: readonly ChangeNote[]
  notesOpen: boolean
  drafts: ReadonlyMap<string, Draft>
  /** 正在提交的文件夹。 */
  committing?: string | undefined
  sending: boolean
  sendError?: string | undefined
  /** 正在把哪个文件夹的检查结果发回群里。 */
  fixing?: string | undefined
  fixError?: { place: string; text: string } | undefined
  /** 另开的事：正在合回项目。 */
  merging: boolean
  /** 另开的事：最近一次点「合回项目」的结果，连同那时清单的版本；清单变了这个结果就不作数了。changed 的版本等重新读回来再记。 */
  merge?: { result: MergeResult; stamp?: string | undefined } | undefined
  listTop: number
  fileTop: number
  /** 清单和每个文件各自读到第几次：晚到的旧结果不盖掉新的。 */
  turn: number
  turns: Map<string, number>
  /** 现在开着的这一页：发送、提交是在页面外等结果的，回来时要叫它重画。 */
  listeners: Set<() => void>
}
const memory = new Map<string, Kept>()
let serial = 0
function keptOf(key: string): Kept {
  let kept = memory.get(key)
  if (!kept) memory.set(key, kept = { snapshot: undefined, reading: false, view: 'list', picks: new Map(), says: new Map(), opened: new Set(), texts: new Map(), failed: new Set(), outcomes: new Map(), notes: [], notesOpen: false, drafts: new Map(), sending: false, merging: false, listTop: 0, fileTop: 0, turn: 0, turns: new Map(), listeners: new Set() })
  return kept
}
/** 测试之间清掉记住的看法和意见。 */
export function resetChangesMemory() { memory.clear() }
/** 某个群还没发出去的意见。 */
export const pendingNotes = (key: string): readonly ChangeNote[] => memory.get(key)?.notes ?? []
/** 没发出去的意见一共几条，写了一半没记下的也算。 */
export function unsentChanges(key: string): number {
  const kept = memory.get(key)
  return kept ? kept.notes.length + [...kept.drafts.values()].filter(draft => draft.dirty && !kept.notes.some(note => note.id === draft.note?.id)).length : 0
}

const stampText = (at: number, now: number, t: WorkbenchText) => { const day = dayText(at, now, t), clock = clockText(at); return day === clock ? clock : `${day} ${clock}` }
const withKey = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V | undefined) => { const next = new Map(map); if (value === undefined) next.delete(key); else next.set(key, value); return next }
const keyOf = (target: Pick<Picked, 'place' | 'path' | 'commit'>) => fileKey(target.place, target.path, target.commit)
/** 按清单补全选中文件的说明；清单里已经找不到的部分沿用之前记下的。像存密码的标记记上了就不去掉。 */
function located(snapshot: ChangesSnapshot | null | undefined, target: Picked): Picked {
  const place = snapshot?.places.find(item => item.id === target.place)
  const commit = target.commit === undefined ? undefined : place?.commits.find(item => item.sha === target.commit)
  const file = (target.commit === undefined ? place?.files : commit?.files)?.find(item => item.path === target.path)
  return { place: target.place, path: target.path, commit: target.commit, title: commit?.title ?? target.title, main: place ? place.main : target.main, branch: place ? place.branch : target.branch, secret: file?.secret || target.secret ? true : undefined }
}
const firstFile = (snapshot: ChangesSnapshot): Picked | undefined => {
  // 像存密码的文件不自动打开，免得旁边有人或正在录屏时露出来。
  for (const place of snapshot.places) { const file = place.files.find(item => !item.secret); if (file) return { place: place.id, path: file.path } }
  for (const place of snapshot.places) for (const commit of place.commits) { const file = commit.files.find(item => !item.secret); if (file) return { place: place.id, path: file.path, commit: commit.sha } }
  return undefined
}
/** 记住的文件内容不无限攒：离开了清单的丢掉，再多就从最早读的丢起。正在看的、写了意见或草稿的一直留着（核对意见要用上一次的内容）。 */
function trimTexts(kept: Kept) {
  const keep = new Set<string>([...kept.notes.map(noteFileKey), ...kept.drafts.keys()])
  if (kept.picked) keep.add(keyOf(kept.picked))
  const listed = new Set<string>()
  for (const place of kept.snapshot?.places ?? []) {
    for (const file of place.files) listed.add(fileKey(place.id, file.path))
    for (const commit of place.commits) for (const file of commit.files) listed.add(fileKey(place.id, file.path, commit.sha))
  }
  const stay = (id: string) => keep.has(id) || listed.has(id)
  let extra = [...kept.texts.keys()].filter(id => stay(id) && !keep.has(id)).length - TEXT_CACHE
  const texts = new Map([...kept.texts].filter(([id]) => keep.has(id) || (stay(id) && extra-- <= 0)))
  if (texts.size !== kept.texts.size) kept.texts = texts
  if ([...kept.failed].some(id => !stay(id))) kept.failed = new Set([...kept.failed].filter(stay))
  for (const id of [...kept.turns.keys()]) if (!texts.has(id) && !stay(id)) kept.turns.delete(id)
}
/** 清单读回来以后核对提交结果：文件夹不在了或换了分支的清掉；「提交好了」留到这个文件夹下一次有变化。 */
function settleOutcomes(outcomes: ReadonlyMap<string, Outcome>, snapshot: ChangesSnapshot): ReadonlyMap<string, Outcome> {
  const next = new Map<string, Outcome>()
  for (const [id, outcome] of outcomes) {
    const place = snapshot.places.find(item => item.id === id)
    if (!place || place.branch !== outcome.branch) continue
    if (outcome.result.state !== 'ok') next.set(id, outcome)
    else if (outcome.seen === undefined) next.set(id, { ...outcome, seen: place.stamp })
    else if (outcome.seen === place.stamp) next.set(id, outcome)
  }
  return next
}

export interface DispatchChangesProps {
  group: GroupInfo
  /** 这个群的聊天：看有没有人在干活、现在这件事的目标。 */
  chat: GroupChat | undefined
  bridge: DispatchBridge
  t: WorkbenchText
  now: number
  /** 以「动手做」发到这个群，不动输入框里的草稿；没发出去时返回原因。 */
  /** named 是他这次亲手写的话，点名派活只看它。 */
  onSend: (text: string, named: string) => Promise<AsideSay | undefined>
  /** 这一份在「看效果」里还有几条没发的意见：合回以后就找不回来，先不让合。点的那一刻再问一次。 */
  previewUnsent?: () => number
  onBack: () => void
  /** 看的是另开的一件事：清单是它和项目相比的全部改动，不勾选、不提交，底下换成「合回项目」。 */
  thing?: GroupThing | undefined
  /** 合回成了。 */
  onMerged?: (() => void) | undefined
  /** 回群里展开任务卡，看验收标准逐条的结果。 */
  onAcceptance?: ((id: string) => void) | undefined
  /** 去这件事所在的群的「看改动」。 */
  onParent?: (() => void) | undefined
}

/** 看改动：这个项目改了哪些文件、每个文件具体哪几行；在某一行上写意见发回群里改，满意了直接提交。另开的事看的是它和项目相比的全部改动，满意了合回项目。 */
export function DispatchChanges({ group, chat, bridge, t, now, onSend, onBack, thing, onMerged, onParent, onAcceptance, previewUnsent = () => 0 }: DispatchChangesProps) {
  const key = group.key
  const kept = keptOf(key)
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    kept.listeners.add(redraw)
    return () => {
      alive.current = false
      kept.listeners.delete(redraw)
      // 只打开没写字的编辑框不用留。
      if ([...kept.drafts.values()].some(draft => !draft.dirty)) kept.drafts = new Map([...kept.drafts].filter(([, draft]) => draft.dirty))
    }
  }, [kept])
  /** 改记住的东西，再叫现在开着的这一页重画：等结果的可能是上一次打开的页面，所以不能只重画自己。 */
  const update = useCallback((change: (kept: Kept) => void) => { change(kept); for (const listener of kept.listeners) listener() }, [kept])

  const readText = useCallback(async (target: Picked) => {
    const id = keyOf(target), mine = (kept.turns.get(id) ?? 0) + 1
    kept.turns.set(id, mine)
    const stamp = target.commit === undefined ? kept.snapshot?.places.find(place => place.id === target.place)?.stamp : undefined
    if (kept.failed.has(id)) update(now => { const next = new Set(now.failed); next.delete(id); now.failed = next })
    let text: ChangeText | null
    try { text = await bridge.changeText(key, target.place, target.path, target.commit) }
    // 这一次没读成不等于文件不在了：不记成内容，读到过的留着，意见也不标，可以再试。
    catch { if (kept.turns.get(id) === mine) update(now => { now.failed = new Set(now.failed).add(id) }); return }
    if (kept.turns.get(id) !== mine) return
    update(now => {
      const before = now.texts.get(id)?.text
      const texts = new Map(now.texts)
      texts.delete(id)
      now.texts = texts.set(id, { text, stamp })
      now.notes = settleNotes(now.notes, id, text, before)
      trimTexts(now)
    })
  }, [bridge, key, kept, update])

  const read = useCallback(async () => {
    const mine = ++kept.turn
    update(now => { now.reading = true })
    const next = await bridge.changes(key).catch(() => null)
    if (mine !== kept.turn) return
    update(now => {
      now.reading = false
      now.snapshot = next
      if (!next) return
      now.notes = settleFiles(now.notes, next)
      for (const draft of now.drafts.values()) if (located(next, draft).secret) draft.secret = true
      // 宽窗口里右边不空着：还没选过就先看第一个文件。
      const picked = now.picked ?? firstFile(next)
      now.picked = picked && located(next, picked)
      now.outcomes = settleOutcomes(now.outcomes, next)
      // 合回的结果只对当时那份清单说话：这件事的文件又变了，就不再留着。
      if (now.merge && now.merge.result.state !== 'ok') {
        const stamp = next.places[0]?.stamp
        if (now.merge.stamp === undefined) now.merge = { ...now.merge, stamp }
        else if (now.merge.stamp !== stamp) now.merge = undefined
      }
      trimTexts(now)
    })
    if (!next) return
    // 还没提交的内容可能又变了：正在看的和写了意见的重读一遍。提交过的内容不会变，读过就不再读。
    const again = new Map<string, Picked>()
    const want = (target: Picked) => { const id = keyOf(target); if (!target.commit || !kept.texts.has(id)) again.set(id, target) }
    if (kept.picked) want(kept.picked)
    for (const note of kept.notes) if (note.stale !== 'file') want({ place: note.place, path: note.path, commit: note.commit?.sha })
    for (const target of again.values()) void readText(target)
  }, [bridge, key, kept, readText, update])
  const reading = kept.reading

  // 打开时读一次，窗口回到前面再读；不定时读。
  const foreground = useForeground()
  useEffect(() => { if (foreground) void read() }, [foreground, read])
  // 有活做完（正在干的少了一件）再读一次。
  const active = useMemo(() => [...(chat?.runs ?? []).map(run => run.id), ...(chat?.outside ?? []).filter(run => run.state === 'running').map(run => run.id), ...(chat?.claude ? ['claude'] : []), ...(group.busy ? ['busy'] : [])], [chat, group.busy])
  const before = useRef(active)
  useEffect(() => {
    const prior = before.current
    before.current = active
    if (prior.some(id => !active.includes(id))) void read()
  }, [active, read])
  const working = active.length > 0

  const snapshot = kept.snapshot
  const picked = kept.picked
  const pickedKey = picked && keyOf(picked)
  const pickedPlace = picked && snapshot?.places.find(place => place.id === picked.place)
  const pickedFile = picked && (picked.commit === undefined ? pickedPlace?.files : pickedPlace?.commits.find(commit => commit.sha === picked.commit)?.files)?.find(file => file.path === picked.path)
  const cached = pickedKey === undefined ? undefined : kept.texts.get(pickedKey)
  const failed = pickedKey !== undefined && kept.failed.has(pickedKey)
  /** 右边看的还是清单上一版的内容，新的正在读。 */
  const behind = picked !== undefined && picked.commit === undefined && pickedPlace !== undefined && pickedFile !== undefined && cached?.stamp !== pickedPlace.stamp

  const listBox = useRef<HTMLDivElement>(null), fileBox = useRef<HTMLDivElement>(null)
  // 再回来时滚回原处。
  useLayoutEffect(() => { if (listBox.current) listBox.current.scrollTop = kept.listTop; if (fileBox.current) fileBox.current.scrollTop = kept.fileTop }, [kept])
  const shownKey = useRef(pickedKey)
  // 换了一个文件从头看；同一个文件刷新时不动。
  useLayoutEffect(() => {
    if (shownKey.current === pickedKey) return
    shownKey.current = pickedKey
    if (fileBox.current) fileBox.current.scrollTop = 0
  }, [pickedKey])

  const pick = useCallback((place: string, path: string, commit?: string) => {
    const id = fileKey(place, path, commit)
    // 清单里已经找不到它时，沿用之前记下的：上一次选中时的，或写在它上面的意见里的。
    const prior = kept.picked && keyOf(kept.picked) === id ? kept.picked : undefined, note = kept.notes.find(item => noteFileKey(item) === id), draft = kept.drafts.get(id)
    const target = located(kept.snapshot, { place, path, commit, title: prior?.title ?? note?.commit?.title ?? draft?.title, main: prior?.main ?? note?.main ?? draft?.main, branch: prior?.branch ?? note?.branch ?? draft?.branch, secret: prior?.secret ?? note?.secret ?? draft?.secret })
    update(now => {
      now.picked = target; now.view = 'file'; now.notesOpen = false
      // 写了字的草稿留着，回到那个文件还在；只打开没写的收掉。
      if ([...now.drafts.values()].some(draft => !draft.dirty)) now.drafts = new Map([...now.drafts].filter(([, draft]) => draft.dirty))
    })
    if (!commit || !kept.texts.has(id)) void readText(target)
  }, [kept, readText, update])
  const check = useCallback((place: string, path: string, on: boolean) => update(now => { now.picks = new Map(now.picks).set(place, new Map(now.picks.get(place)).set(path, on)) }), [update])
  const toggleCommit = useCallback((id: string) => update(now => { const next = new Set(now.opened); if (!next.delete(id)) next.add(id); now.opened = next }), [update])

  /** 每个文件上有几条意见，清单里标出来。 */
  const noteCounts = useMemo(() => { const counts = new Map<string, number>(); for (const note of kept.notes) counts.set(noteFileKey(note), (counts.get(noteFileKey(note)) ?? 0) + 1); return counts }, [kept.notes])

  // 意见：写、改、删。
  const returnTo = useRef<HTMLElement | null>(null)
  const closeEditor = useCallback((file: string) => {
    update(now => { now.drafts = withKey(now.drafts, file, undefined) })
    const target = returnTo.current
    returnTo.current = null
    // 等编辑框收起后再把键盘放回原来那一行。
    queueMicrotask(() => { (target?.isConnected ? target : fileBox.current?.querySelector<HTMLElement>('[data-ln][tabindex="0"]'))?.focus({ preventScroll: true }) })
  }, [update])
  const openEditor = useCallback((target: { note?: ChangeNote | undefined; line?: ChangeLine | undefined }, from: HTMLElement | null) => {
    const at = kept.picked
    if (!at) return
    const file = keyOf(at)
    // 这个文件上还有写了一半的，不换到别的行去，免得把它冲掉。
    if (kept.drafts.get(file)?.dirty) return
    returnTo.current = from
    update(now => { now.drafts = new Map(now.drafts).set(file, { file, place: at.place, path: at.path, commit: at.commit, title: at.title, main: at.main, branch: at.branch, secret: at.secret ?? target.note?.secret, note: target.note, line: target.note ? target.note.line : target.line, text: target.note?.text ?? '', dirty: false }) })
  }, [kept, update])
  /** 框里的字变了：只在「和记下的一不一样」翻转时重画，底下的「发回去改」跟着能点或不能点。 */
  const typeDraft = useCallback((draft: Draft, text: string) => {
    draft.text = text
    const dirty = text.trim() !== (draft.note?.text ?? '').trim()
    if (dirty !== draft.dirty) update(() => { draft.dirty = dirty })
  }, [update])
  /** 新记下的意见马上按清单核对一遍：写的时候文件夹可能已经换了分支。 */
  const settled = (now: Kept, note: ChangeNote) => now.snapshot ? settleFiles([...now.notes, note], now.snapshot) : [...now.notes, note]
  const saveNote = useCallback((draft: Draft, raw: string) => {
    const text = raw.trim()
    update(now => {
      const old = draft.note && now.notes.find(note => note.id === draft.note!.id)
      if (old) { now.notes = text ? now.notes.map(note => note === old ? { ...note, text } : note) : now.notes.filter(note => note !== old); return }
      if (!text) return
      // 改到一半时原来那条已经发出去了：新写的算一条新意见，不丢。
      if (draft.note) { now.notes = settled(now, { ...draft.note, id: `n${++serial}`, secret: draft.secret, text }); return }
      const at = now.picked
      if (!at || keyOf(at) !== draft.file) return
      const read = now.texts.get(draft.file)?.text, line = draft.line
      // 打开编辑框以后这一行变了：按打开时那一行的原文记下，并标明。
      const stale = read === null ? 'file' as const : line && !read?.hunks.some(hunk => hunk.some(item => sameLine(item, line))) ? 'line' as const : undefined
      now.notes = settled(now, { id: `n${++serial}`, place: draft.place, main: draft.main, branch: draft.branch, commit: draft.commit === undefined ? undefined : { sha: draft.commit, title: draft.title ?? '' }, path: draft.path, secret: draft.secret ?? at.secret, line, text, stale })
      // 写了意见的文件默认不勾：之前的勾选不算数，他自己再勾上才提交。
      if (at.commit === undefined && now.picks.get(at.place)?.has(at.path)) { const mine = new Map(now.picks.get(at.place)); mine.delete(at.path); now.picks = new Map(now.picks).set(at.place, mine) }
    })
    closeEditor(draft.file)
  }, [closeEditor, update])
  const removeNote = useCallback((id: string) => update(now => {
    now.notes = now.notes.filter(note => note.id !== id)
    now.drafts = new Map([...now.drafts].filter(([, draft]) => draft.note?.id !== id))
  }), [update])

  // 发回去改。
  const message = useMemo(() => notesText(kept.notes, t, thing !== undefined), [kept.notes, t, thing !== undefined])
  const tooLong = kept.notes.length > 0 && notesTooLong(message)
  const unsaved = [...kept.drafts.values()].filter(draft => draft.dirty)
  const sending = kept.sending
  const sendNotes = async () => {
    if (kept.sending || kept.notes.length === 0 || tooLong || held || unsaved.length > 0) return
    // 按编号和当时的原话记下发的是哪些：等结果期间意见可能被核对换了新的一份，也可能又写了新的。
    const sent = new Map(kept.notes.map(note => [note.id, note.text]))
    update(now => { now.sending = true; now.sendError = undefined })
    const result = await onSend(message, ownWords(kept.notes)).catch(() => 'failed' as const)
    update(now => {
      now.sending = false
      if (result === 'ok') { now.notes = now.notes.filter(note => sent.get(note.id) !== note.text); now.notesOpen = false }
      else now.sendError = t('dispatch.changes.sendKept', { reason: t(`dispatch.say.${result ?? 'failed'}`) })
    })
    // 等结果期间又写了一半的，留在这一页让他写完。
    if (result === 'ok' && alive.current && ![...kept.drafts.values()].some(draft => draft.dirty)) onBack()
  }

  // 提交。
  const goal = saidGoal(chat?.tasks ?? [], t)
  const sayOf = (place: ChangePlace) => kept.says.get(place.id) ?? (thing ? thing.title : defaultSay(place, goal))
  const notedOf = (place: ChangePlace) => notedPaths(place.id, kept.notes)
  /** 清单正在重读，或者正在看的这个文件夹里的文件还没读到清单这一版：他看到的不是要提交的内容，先不让提交。 */
  const syncing = (place: ChangePlace) => kept.reading || (behind && picked?.place === place.id)
  const commit = async (place: ChangePlace) => {
    const paths = pickedPaths(place, kept.picks.get(place.id), notedOf(place)), text = sayOf(place).trim()
    if (kept.committing !== undefined || working || syncing(place) || paths.length === 0 || !text) return
    update(now => { now.committing = place.id; now.outcomes = withKey(now.outcomes, place.id, undefined) })
    const result = await bridge.commitChanges(key, place.id, paths, place.stamp, text).catch((): CommitResult => ({ state: 'failed' }))
    update(now => {
      now.committing = undefined
      now.outcomes = withKey(now.outcomes, place.id, { result, main: place.main, branch: place.branch })
      // 提交好了：这个文件夹的勾选和说明回到默认，下一批从头来。
      if (result.state === 'ok') { now.picks = withKey(now.picks, place.id, undefined); now.says = withKey(now.says, place.id, undefined) }
    })
    // 提交好了清单要马上少掉这些文件；中间变过的也马上读回新的，请他再看一眼。
    if (result.state === 'ok' || result.state === 'changed') await read()
  }
  const fix = async (place: string) => {
    const outcome = kept.outcomes.get(place)
    if (kept.fixing !== undefined || outcome?.result.state !== 'refused') return
    update(now => { now.fixing = place; now.fixError = undefined })
    // 位置和分支按提交那一刻的说，不按现在清单上的。
    const result = await onSend(refusedText({ id: place, main: outcome.main, branch: outcome.branch }, outcome.result.detail, t), '').catch(() => 'failed' as const)
    update(now => {
      now.fixing = undefined
      if (result === 'ok') { if (now.outcomes.get(place) === outcome) now.outcomes = withKey(now.outcomes, place, undefined) }
      else now.fixError = { place, text: t(`dispatch.say.${result ?? 'failed'}`) }
    })
    if (result === 'ok' && alive.current) onBack()
  }

  // 合回项目：点了才合；像存密码的文件要看过名单、再点一次确认才带上。
  const merge = async (place: ChangePlace, secrets = false) => {
    const text = sayOf(place).trim()
    // 还有没发的意见、写了一半的意见时不合：先发回去改，或者删掉。
    if (!thing || kept.merging || working || syncing(place) || !text || kept.notes.length > 0 || unsaved.length > 0 || previewUnsent() > 0) return
    // 「确认，一起合回」只认名单出来时的那一版清单：清单变过就得重新点合回、重新拿名单。
    if (secrets && !(kept.merge?.result.state === 'secret' && kept.merge.stamp === place.stamp)) return
    update(now => { now.merging = true; now.merge = undefined; now.fixError = undefined })
    const result = await (secrets ? bridge.mergeThing(key, place.stamp, text, true) : bridge.mergeThing(key, place.stamp, text)).catch((): MergeResult => ({ state: 'failed' }))
    update(now => {
      now.merging = false
      // 结果回来时清单已经是另一版了：它说的是旧的那版，不留着，更不能拿它的名单去确认新的。
      const stale = result.state !== 'ok' && result.state !== 'changed' && now.snapshot?.places.find(item => item.id === place.id)?.stamp !== place.stamp
      now.merge = stale ? undefined : { result, stamp: result.state === 'changed' ? undefined : place.stamp }
    })
    if (result.state === 'ok') onMerged?.()
    // 中间变过的马上读回新的，请他再看一眼。
    else if (result.state === 'changed') await read()
  }
  /** 改到了同一处、检查没过：一句话发回这件事，让它在自己的副本里弄好。 */
  const mergeFix = async (place: string) => {
    const outcome = kept.merge, result = outcome?.result
    const text = result?.state === 'conflict' ? conflictText(result.paths, t) : result?.state === 'refused' ? mergeRefusedText(result.detail, t) : undefined
    if (kept.fixing !== undefined || text === undefined) return
    update(now => { now.fixing = place; now.fixError = undefined })
    const said = await onSend(text, '').catch(() => 'failed' as const)
    update(now => {
      now.fixing = undefined
      if (said === 'ok') { if (now.merge === outcome) now.merge = undefined }
      else now.fixError = { place, text: t(`dispatch.say.${said ?? 'failed'}`) }
    })
    if (said === 'ok' && alive.current) onBack()
  }

  // 还有没发的意见或写到一半的草稿时，文件那一栏要留着，不然没法记下、取消或修改。
  const blank = snapshot ? kept.notes.length === 0 && unsaved.length === 0 && snapshot.places.every(place => place.files.length === 0 && place.commits.length === 0) : false
  const notes = kept.notes
  const text = cached?.text
  const fileNotes = useMemo(() => pickedKey === undefined ? [] : notes.filter(note => noteFileKey(note) === pickedKey), [notes, pickedKey])
  const whole = fileNotes.find(note => !note.line)
  const draft = pickedKey === undefined ? undefined : kept.drafts.get(pickedKey)
  const retry = useCallback(() => { if (kept.picked) void readText(kept.picked) }, [kept, readText])
  /** 别的文件里还有写了一半的，或者这里有意见等着发：都要让他知道为什么发不了。 */
  const draftAlert = unsaved.length > 0 && (notes.length > 0 || unsaved.some(item => item.file !== pickedKey))
  const draftWhy = useId()
  const unshown = previewUnsent()
  /** 群里有事等他定，这时发会被当成对那道题的回答：先不发。 */
  const held = groupHeld(group, chat)
  /** 合回带走整个副本的改动，提交只看主群当前这件。 */
  const current = currentTask(chat, key)
  const tasks = thing && chat?.key === key ? chat.tasks : current ? [current] : []
  const items = tasks.flatMap(row => row.acceptance?.items ?? [])
  const target = tasks.find(row => row.acceptance?.items.some(item => item.state !== 'met')) ?? current
  const pending = items.filter(item => item.state === 'open' || item.state === 'checking')
  const accept = target && items.length > 0 && onAcceptance && <AcceptanceMerge acceptance={{ items, doer: [] }}
    t={(label, args) => label === 'dispatch.accept.sum.pending' && thing
      ? t('dispatch.accept.merge.pending', { n: pending.length, items: pending.map(item => '「' + item.text + '」').join('、') })
      : t(label, args)} onOpen={() => onAcceptance(target.id)} />

  return <section className={`${page.chat} ${css.changes}`} aria-label={t('dispatch.changes')}>
    <header className={page.cHead}>
      <button type="button" className={page.back} data-always="" aria-label={t(thing ? 'dispatch.thing.changes.back' : 'dispatch.changes.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.changes.title')}</h2><span className={page.cDir} title={thing ? undefined : group.dir}>{thing ? `${group.name} · ${thing.title}` : group.name}</span>
      <span className={css.hSide}>{snapshot && <span className={css.hAt}>{t('dispatch.changes.readAt', { time: clockText(snapshot.at) })}</span>}
        <button type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" disabled={reading} onClick={() => void read()}><IconRefreshOutlineMedium size={12} />{t(reading && snapshot !== undefined ? 'dispatch.changes.refreshing' : 'dispatch.changes.refresh')}</button></span>
    </header>
    {snapshot === undefined ? <div className={css.fill} role="status"><div className={page.hint}><p>{t('dispatch.changes.loading')}</p></div></div>
      : snapshot === null ? <div className={css.fill} role="alert"><div className={page.hint}><h3>{t('dispatch.changes.failed.title')}</h3><p>{t('dispatch.changes.failed.body')}</p>
        <div className={css.hintAct}><button type="button" className={page.btn} disabled={reading} onClick={() => void read()}>{t('dispatch.changes.retry')}</button></div></div></div>
      : blank ? <div className={css.fill}><div className={page.hint}><h3>{t(thing ? 'dispatch.thing.changes.empty.title' : 'dispatch.changes.empty.title')}</h3><p>{t(thing ? 'dispatch.thing.changes.empty.body' : 'dispatch.changes.empty.body')}</p></div></div>
      : <div className={css.body} data-view={kept.view}>
        <div ref={listBox} className={css.list} role="region" aria-label={t('dispatch.changes.list')} onScroll={event => { kept.listTop = event.currentTarget.scrollTop }}>
          {snapshot.places.map(place => { const noted = notedOf(place), outcome = kept.outcomes.get(place.id)?.result, mine = kept.committing === place.id
            const result = outcome && !mine && <Result outcome={outcome} fixing={kept.fixing === place.id} fixError={kept.fixError?.place === place.id ? kept.fixError.text : undefined} t={t} onFix={() => void fix(place.id)} />
            if (thing) return <Place key={place.id} place={place} thing={thing.title} picks={undefined} noted={noted} opened={kept.opened} current={picked?.place === place.id ? picked : undefined} counts={noteCounts} now={now} t={t}
              onPick={pick} onCheck={check} onToggle={toggleCommit} onCheckAll={() => {}}>
              {(place.files.length > 0 || kept.merge) && <MergeBox bare={place.files.length === 0} say={sayOf(place)} working={working} syncing={syncing(place)} merging={kept.merging} accept={accept} notes={kept.notes.length > 0 || unsaved.length > 0 ? 'here' : unshown > 0 ? 'preview' : undefined} t={t}
                onSay={value => update(state => { state.says = new Map(state.says).set(place.id, value) })} onMerge={() => void merge(place)}>
                {kept.merge && !kept.merging && (kept.merge.stamp === undefined || kept.merge.stamp === place.stamp || kept.merge.result.state === 'ok') && <MergeOutcome outcome={kept.merge.result} held={working || syncing(place) || !sayOf(place).trim() || kept.notes.length > 0 || unsaved.length > 0 || unshown > 0} fixing={kept.fixing === place.id} fixError={kept.fixError?.place === place.id ? kept.fixError.text : undefined} t={t}
                  onFix={() => void mergeFix(place.id)} onSecrets={() => void merge(place, true)} onParent={onParent} />}
              </MergeBox>}
            </Place>
            return <Place key={place.id} place={place} picks={kept.picks.get(place.id)} noted={noted} opened={kept.opened} current={picked?.place === place.id ? picked : undefined} counts={noteCounts} now={now} t={t}
              onPick={pick} onCheck={check} onToggle={toggleCommit}
              onCheckAll={on => update(state => { state.picks = new Map(state.picks).set(place.id, new Map(place.files.map(file => [file.path, on ? pickedByDefault(file, noted.has(file.path)) || state.picks.get(place.id)?.get(file.path) === true : false]))) })}>
              {place.files.length > 0 ? <CommitBox place={place} count={pickedPaths(place, kept.picks.get(place.id), noted).length} say={sayOf(place)} working={working} syncing={syncing(place)} committing={kept.committing} accept={accept} t={t}
                onSay={value => update(state => { state.says = new Map(state.says).set(place.id, value) })} onCommit={() => void commit(place)}>{result}</CommitBox>
                // 全部提交完，提交框跟着没了，结果还要看得见。
                : result && <div className={css.commit} data-bare="">{result}</div>}
            </Place> })}
        </div>
        <div className={css.file}>
          {picked && pickedKey !== undefined ? <>
            <header className={css.fHead}>
              <button type="button" className={`${page.more} ${css.toList}`} onClick={() => update(state => { state.view = 'list' })}><IconChevronLeftOutlineMedium size={10} />{t('dispatch.changes.toList')}</button>
              <div className={css.fTitle}><h3>{pickedFile && <Kind kind={pickedFile.kind} t={t} />}<span>{splitPath(picked.path).name}</span>{pickedFile && <Counts file={pickedFile} t={t} />}
                {behind && cached && !failed && <span className={page.tag} role="status">{t('dispatch.changes.text.updating')}</span>}</h3>
                <p>{(thing ? [splitPath(picked.path).dir, t('dispatch.thing.changes.in', { title: thing.title })]
                  : [splitPath(picked.path).dir, placeTitle({ id: picked.place, main: picked.main, branch: picked.branch }, t).title, picked.commit !== undefined ? t('dispatch.changes.in.commit', { title: picked.title || picked.commit.slice(0, 12) }) : t('dispatch.changes.in.open')]).filter(Boolean).join(' · ')}</p>
                {pickedFile?.from && <p>{t('dispatch.changes.from', { from: pickedFile.from })}</p>}</div>
              {cached && text !== null && <button type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" disabled={whole !== undefined || draft !== undefined}
                onClick={event => openEditor({}, event.currentTarget)}>{t('dispatch.changes.note.file')}</button>}
            </header>
            <div ref={fileBox} className={css.fBody} role="region" aria-label={t('dispatch.changes.text')} tabIndex={-1} onScroll={event => { kept.fileTop = event.currentTarget.scrollTop }}>
              <Diff key={pickedKey} path={picked.path} text={cached ? text : undefined} failed={failed} notes={fileNotes} draft={draft} moved={!thing && draft !== undefined && draft.commit === undefined && pickedPlace !== undefined && pickedPlace.branch !== draft.branch} t={t}
                onEdit={openEditor} onType={typeDraft} onSave={saveNote} onRemove={removeNote} onCancel={closeEditor} onRetry={retry} />
            </div>
          </> : <p className={css.state}>{t('dispatch.changes.pickFile')}</p>}
        </div>
      </div>}
    {kept.notesOpen && notes.length > 0 && <ul className={css.pile} aria-label={t('dispatch.changes.notes', { n: notes.length })}>{notes.map(note => <li key={note.id}>
      <button type="button" className={css.pWhere} aria-label={t('dispatch.changes.note.open', { path: note.path })} onClick={() => pick(note.place, note.path, note.commit?.sha)}>
        <b>{splitPath(note.path).name}</b><span>{whereText(note, t)}</span>{note.stale && <span className={page.tag} data-s="stopped">{t(`dispatch.changes.note.stale.${note.stale}`)}</span>}</button>
      <p>{note.text}</p>
      <button type="button" className={page.more} aria-label={t('dispatch.changes.note.removeLabel', { text: note.text })} onClick={() => removeNote(note.id)}>{t('dispatch.changes.note.remove')}</button>
    </li>)}</ul>}
    {draftAlert && <p id={draftWhy} className={css.sendAlert} data-s="wait">{t('dispatch.changes.draft')}
      {unsaved.map(item => <button key={item.file} type="button" className={page.more} onClick={() => pick(item.place, item.path, item.commit)}>{splitPath(item.path).name}</button>)}</p>}
    {held && (notes.length > 0 || kept.fixError) && <p className={css.sendAlert} data-s="wait" role="status">{notes.length > 0 ? t('dispatch.changes.sendKept', { reason: t('dispatch.say.held') }) : t('dispatch.say.held')}
      <button type="button" className={page.more} onClick={onBack}>{t(thing ? 'dispatch.thing.changes.back' : 'dispatch.changes.back')}</button></p>}
    {thing?.auto !== undefined && notes.length > 0 && <p className={`${css.sendAlert} ${css.auto}`} role="note">{t('dispatch.preview.autoNote')}</p>}
    {(tooLong || (kept.sendError && !held)) && <p className={css.sendAlert} role="alert">{tooLong ? t('dispatch.changes.tooLong', { n: message.length, max: maxGroupText }) : kept.sendError}</p>}
    {(notes.length > 0 || (snapshot && !blank)) && <footer className={css.foot}>
      {notes.length > 0 ? <button type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" aria-expanded={kept.notesOpen} onClick={() => update(state => { state.notesOpen = !state.notesOpen })}>{t('dispatch.changes.notes', { n: notes.length })}</button>
        : <span className={css.fHint}>{t('dispatch.changes.note.none')}</span>}
      <button type="button" className={`${page.btn} ${css.send}`} data-solid="" disabled={notes.length === 0 || tooLong || held || sending || unsaved.length > 0} aria-describedby={draftAlert ? draftWhy : undefined} onClick={() => void sendNotes()}>{t(sending ? 'dispatch.changes.sending' : 'dispatch.changes.send')}</button>
    </footer>}
  </section>
}

/** 意见落在哪：「第 12 行」「删掉的第 8 行」「整个文件」。 */
const whereText = (note: Pick<ChangeNote, 'line'>, t: WorkbenchText) => !note.line ? t('dispatch.changes.note.whole') : note.line.kind === 'removed' ? t('dispatch.changes.note.atOld', { n: note.line.was }) : t('dispatch.changes.note.at', { n: note.line.now })

/** 新增、修改、删除、改名：写成字，不只靠颜色。 */
function Kind({ kind, t }: { kind: ChangeFile['kind']; t: WorkbenchText }) { return <span className={css.fKind} data-kind={kind}>{t(`dispatch.changes.kind.${kind}`)}</span> }
/** 加减行数：带加号减号，读屏读成一句话。 */
function Counts({ file, t }: { file: Pick<ChangeFile, 'added' | 'removed'>; t: WorkbenchText }) {
  if (file.added === undefined && file.removed === undefined) return null
  const added = file.added ?? 0, removed = file.removed ?? 0
  if (added === 0 && removed === 0) return null
  return <span className={css.fNum} role="img" aria-label={t('dispatch.changes.lines', { added, removed })}>{added > 0 && <span data-s="add">+{added}</span>}{removed > 0 && <span data-s="del">−{removed}</span>}</span>
}

type RowActions = { onPick: (place: string, path: string, commit?: string) => void; onCheck: (place: string, path: string, on: boolean) => void }

/** 清单里的一个文件。几百行一起画，所以只收简单的值，没变就不重画。 */
const FileRow = memo(function FileRow({ place, file, commit, current, checked, notes, why, t, onPick, onCheck }: {
  place: string; file: ChangeFile; commit?: string | undefined; current: boolean
  /** 能勾选的（还没提交的）才有。 */
  checked?: boolean | undefined; notes: number
  /** 像存密码的文件：为什么默认不勾的那句说明的 id。 */
  why?: string | undefined; t: WorkbenchText
} & RowActions) {
  const { name, dir } = splitPath(file.path)
  return <li className={css.fItem}>
    {checked !== undefined && <input type="checkbox" checked={checked} aria-label={t('dispatch.changes.commit.pick', { path: file.path })} aria-describedby={file.secret ? why : undefined} onChange={event => onCheck(place, file.path, event.target.checked)} />}
    <button type="button" className={css.fRow} aria-current={current ? 'true' : undefined} title={file.from ? `${file.from} → ${file.path}` : file.path} onClick={() => onPick(place, file.path, commit)}>
      <Kind kind={file.kind} t={t} />
      <span className={css.fName}><b>{name}</b><small>{file.from ? t('dispatch.changes.from', { from: file.from }) : dir}</small></span>
      <span className={css.fSide}>{file.secret && <span className={css.fSecret}>{t('dispatch.changes.commit.secret')}</span>}
        {notes > 0 && <span className={page.count} role="img" aria-label={t('dispatch.changes.notes', { n: notes })}>{notes}</span>}<Counts file={file} t={t} /></span>
    </button>
  </li>
})

/** 一个文件夹：先是还没提交的文件和提交框，再是已经提交的各次提交。 */
function Place({ place, thing, picks, noted, opened, current, counts, now, t, children, onPick, onCheck, onCheckAll, onToggle }: {
  place: ChangePlace
  /** 另开的事的名字：带了就是它和项目相比的全部改动，一张清单，不勾选。 */
  thing?: string | undefined; picks: ReadonlyMap<string, boolean> | undefined
  /** 写了意见还没发出去的文件：默认不勾，全选也不带上。 */
  noted: ReadonlySet<string>; opened: ReadonlySet<string>
  /** 正在看的文件在这个文件夹里时才有。 */
  current: Picked | undefined; counts: ReadonlyMap<string, number>; now: number; t: WorkbenchText
  /** 提交框；文件都提交完了就只剩最近一次的结果。 */
  children: ReactNode
  onCheckAll: (on: boolean) => void; onToggle: (id: string) => void
} & RowActions) {
  const name = placeTitle(place, t), why = useId()
  const plain = place.files.filter(file => pickedByDefault(file, noted.has(file.path))), on = plain.filter(file => picks?.get(file.path) ?? true).length
  const secret = place.files.some(file => file.secret)
  const all = useRef<HTMLInputElement>(null)
  const full = plain.length > 0 && on === plain.length
  useEffect(() => { if (all.current) all.current.indeterminate = on > 0 && !full }, [on, full])
  if (thing !== undefined) return <section className={css.place} aria-label={thing}>
    <h3 className={css.pHead} title={thing}><IconFolderCloseMedium size={14} /><span className={css.pThing}>{thing}</span></h3>
    <h4 className={css.sub}>{t('dispatch.thing.changes.all')}<b>{place.total ?? place.files.length}</b></h4>
    {place.files.length === 0 ? <p className={css.none}>{t('dispatch.thing.changes.none')}</p> : <>
      <ul className={css.files} data-plain="thing">{place.files.map(file => <FileRow key={file.path} place={place.id} file={file} current={current !== undefined && current.commit === undefined && current.path === file.path}
        notes={counts.get(fileKey(place.id, file.path)) ?? 0} t={t} onPick={onPick} onCheck={onCheck} />)}</ul>
      {place.total !== undefined && place.total > place.files.length && <p className={css.more} role="note">{t('dispatch.changes.more', { total: place.total, n: place.files.length })}</p>}
    </>}
    {children}
  </section>
  return <section className={css.place} aria-label={name.side ? `${name.title} ${name.side}` : name.title}>
    <h3 className={css.pHead} title={place.id}>{place.main ? <IconFolderCloseMedium size={14} /> : <IconBranchOutlineMedium size={14} />}{name.title}{name.side && <span>{name.side}</span>}</h3>
    <h4 className={css.sub}>{t('dispatch.changes.open')}<b>{place.total ?? place.files.length}</b>
      {place.files.length > 0 && <label className={css.all}><input ref={all} type="checkbox" checked={full} onChange={event => onCheckAll(event.target.checked)} />{t('dispatch.changes.commit.all')}</label>}</h4>
    {place.files.length === 0 ? <><p className={css.none}>{t('dispatch.changes.open.none')}</p>{children}</> : <>
      {secret && <p id={why} className={css.secretWhy}>{t('dispatch.changes.commit.secretWhy')}</p>}
      <ul className={css.files}>{place.files.map(file => <FileRow key={file.path} place={place.id} file={file} current={current !== undefined && current.commit === undefined && current.path === file.path}
        checked={picks?.get(file.path) ?? pickedByDefault(file, noted.has(file.path))} notes={counts.get(fileKey(place.id, file.path)) ?? 0} why={why} t={t} onPick={onPick} onCheck={onCheck} />)}</ul>
      {place.total !== undefined && place.total > place.files.length && <p className={css.more} role="note">{t('dispatch.changes.more', { total: place.total, n: place.files.length })}{t('dispatch.changes.commit.partial')}</p>}
      {children}
    </>}
    {place.commits.length > 0 && <>
      <h4 className={css.sub}>{t('dispatch.changes.done')}<b>{place.commits.length}</b></h4>
      <ul className={css.commits}>{place.commits.map(commit => <Commit key={commit.sha} place={place.id} commit={commit} shown={opened.has(`${place.id}\n${commit.sha}`)} current={current?.commit === commit.sha ? current.path : undefined}
        counts={counts} now={now} t={t} onPick={onPick} onCheck={onCheck} onToggle={onToggle} />)}</ul>
    </>}
  </section>
}

/** 一次提交：标题、时间、几个文件，点开看文件。 */
function Commit({ place, commit, shown, current, counts, now, t, onPick, onCheck, onToggle }: { place: string; commit: ChangeCommit; shown: boolean; current: string | undefined; counts: ReadonlyMap<string, number>; now: number; t: WorkbenchText; onToggle: (id: string) => void } & RowActions) {
  return <li data-open={shown ? '' : undefined}>
    <button type="button" className={css.cmt} aria-expanded={shown} title={commit.title} onClick={() => onToggle(`${place}\n${commit.sha}`)}>
      <IconChevronRightOutlineMedium size={10} /><strong>{commit.title}</strong><time>{stampText(commit.at, now, t)}</time>
      <small>{t('dispatch.changes.files', { n: commit.files.length })}</small>
    </button>
    {shown && <ul className={css.files} data-plain="">{commit.files.map(file => <FileRow key={file.path} place={place} file={file} commit={commit.sha} current={current === file.path}
      notes={counts.get(fileKey(place, file.path, commit.sha)) ?? 0} t={t} onPick={onPick} onCheck={onCheck} />)}</ul>}
  </li>
}

/** 提交框：一句说明和「提交」。点了直接提交，不再确认。 */
function CommitBox({ place, count, say, working, syncing, committing, accept, t, children, onSay, onCommit }: {
  /** 验收标准还差几条的那一行。 */
  accept?: ReactNode
  place: ChangePlace; count: number; say: string; working: boolean
  /** 清单或正在看的文件还没读到最新的。 */
  syncing: boolean
  /** 正在提交的文件夹；别的文件夹这时也先不能点。 */
  committing: string | undefined; t: WorkbenchText
  /** 最近一次提交的结果。 */
  children: ReactNode
  onSay: (text: string) => void; onCommit: () => void
}) {
  const why = useId()
  const mine = committing === place.id
  const reason = working ? t('dispatch.changes.commit.working') : syncing ? t('dispatch.changes.commit.syncing') : count === 0 ? t('dispatch.changes.commit.noFiles') : !say.trim() ? t('dispatch.changes.commit.noText') : undefined
  return <div className={css.commit}>
    <textarea rows={2} maxLength={maxCommitText} aria-label={t('dispatch.changes.commit.label')} placeholder={t('dispatch.changes.commit.placeholder')} value={say} disabled={mine} onChange={event => onSay(event.target.value)} />
    <div className={css.cRow}>
      <button type="button" className={page.btn} data-solid="" disabled={committing !== undefined || reason !== undefined} aria-describedby={why} onClick={onCommit}>{mine ? t('dispatch.changes.commit.going') : t('dispatch.changes.commit.go', { n: count })}</button>
      {accept}
      <span id={why} className={css.cWhy} data-s={working || syncing ? 'wait' : undefined}>{reason ?? t('dispatch.changes.commit.local')}</span>
    </div>
    {children}
  </div>
}

/** 合回框：一句说明（默认是事名）和「合回项目」。点了才合，不再确认；合回后这件事就收尾。 */
function MergeBox({ bare, say, working, syncing, merging, notes, accept, t, children, onSay, onMerge }: {
  /** 验收标准还差几条的那一行。 */
  accept?: ReactNode
  /** 清单已经空了，只剩上一次的结果要看。 */
  bare: boolean; say: string; working: boolean; syncing: boolean; merging: boolean
  /** 这件事还有没发的意见，或写了一半的意见：here 是写在这一页的，preview 是写在「看效果」里的。 */
  notes: 'here' | 'preview' | undefined; t: WorkbenchText
  /** 最近一次合回的结果。 */
  children: ReactNode
  onSay: (text: string) => void; onMerge: () => void
}) {
  const why = useId()
  if (bare) return <div className={css.commit} data-bare="">{children}</div>
  const reason = working ? t('dispatch.thing.merge.working') : syncing ? t('dispatch.changes.commit.syncing') : notes ? t(notes === 'here' ? 'dispatch.thing.merge.notes' : 'dispatch.thing.merge.previewNotes') : !say.trim() ? t('dispatch.thing.merge.noText') : undefined
  return <div className={css.commit}>
    <textarea rows={2} maxLength={maxCommitText} aria-label={t('dispatch.thing.merge.label')} placeholder={t('dispatch.thing.merge.placeholder')} value={say} disabled={merging} onChange={event => onSay(event.target.value)} />
    <div className={css.cRow}>
      <button type="button" className={page.btn} data-solid="" disabled={merging || reason !== undefined} aria-describedby={why} onClick={onMerge}>{t(merging ? 'dispatch.thing.merge.going' : 'dispatch.thing.merge.go')}</button>
      {accept}
      <span id={why} className={css.cWhy} data-s={working || syncing || notes ? 'wait' : undefined}>{reason ?? t('dispatch.thing.merge.local')}</span>
    </div>
    {children}
  </div>
}

/** 一次合回的结果：每种一句大白话，加上接下来怎么办。涉及文件的列出来；能一键解决的给按钮。 */
function MergeOutcome({ outcome, fixing, fixError, held, t, onFix, onSecrets, onParent }: {
  outcome: MergeResult
  /** 现在不能合回（还在干、有没发的意见、没写说明）：确认按钮也先不能点。 */
  held: boolean; fixing: boolean; fixError: string | undefined; t: WorkbenchText
  /** 把这次的情况发回这件事，让它自己弄好。 */
  onFix: () => void
  /** 看过名单，像存密码的文件也一起合回。 */
  onSecrets: () => void; onParent: (() => void) | undefined
}) {
  const state = outcome.state, soft = state === 'changed' || state === 'busy' || state === 'empty'
  const paths = 'paths' in outcome ? outcome.paths : undefined
  const failed = fixError && <span className={css.cWhy} data-s="bad">{fixError}</span>
  return <div className={css.cOut} data-s={soft ? 'changed' : state} role={state === 'ok' || soft ? 'status' : 'alert'}>
    <p>{t(`dispatch.thing.merge.${state}`)}</p>
    {paths && <ul className={css.mPaths} aria-label={t('dispatch.thing.merge.paths')}>{(state === 'secret' ? paths : paths.slice(0, MERGE_PATHS)).map(path => <li key={path}>{path}</li>)}
      {state !== 'secret' && paths.length > MERGE_PATHS && <li data-more="">{t('dispatch.thing.merge.pathsMore', { n: paths.length - MERGE_PATHS })}</li>}</ul>}
    {state === 'conflict' && <><p>{t('dispatch.thing.merge.conflictNext')}</p>
      <div className={css.cRow}><button type="button" className={page.btn} disabled={fixing} onClick={onFix}>{t(fixing ? 'dispatch.changes.sending' : 'dispatch.thing.merge.conflictFix')}</button>{failed}</div></>}
    {state === 'overlap' && <><p>{t('dispatch.thing.merge.overlapNext')}</p>
      {onParent && <div className={css.cRow}><button type="button" className={page.btn} onClick={onParent}>{t('dispatch.thing.merge.overlapGo')}</button></div>}</>}
    {state === 'secret' && <><p>{t('dispatch.thing.merge.secretNext')}</p>
      <div className={css.cRow}><button type="button" className={page.btn} disabled={held} onClick={onSecrets}>{t('dispatch.thing.merge.secretGo')}</button></div></>}
    {outcome.state === 'refused' && <>
      <pre tabIndex={0}>{outcome.detail}</pre>
      <div className={css.cRow}><button type="button" className={page.btn} disabled={fixing} onClick={onFix}>{t(fixing ? 'dispatch.changes.sending' : 'dispatch.thing.merge.refusedFix')}</button>{failed}</div>
    </>}
  </div>
}

/** 一次提交的结果：每种一句大白话；检查没过时带上它的报错和「让他们修」。 */
function Result({ outcome, fixing, fixError, t, onFix }: { outcome: CommitResult; fixing: boolean; fixError: string | undefined; t: WorkbenchText; onFix: () => void }) {
  return <div className={css.cOut} data-s={outcome.state} role={outcome.state === 'ok' ? 'status' : 'alert'}>
    <p>{t(`dispatch.changes.commit.${outcome.state}`)}</p>
    {outcome.state === 'refused' && <>
      <pre tabIndex={0}>{outcome.detail}</pre>
      <div className={css.cRow}><button type="button" className={page.btn} disabled={fixing} onClick={onFix}>{t(fixing ? 'dispatch.changes.sending' : 'dispatch.changes.commit.fix')}</button>{fixError && <span className={css.cWhy} data-s="bad">{fixError}</span>}</div>
    </>}
  </div>
}

/** 写意见的小框：回车记下，Shift 加回车换行，Esc 取消。框里的字每次变都交给外面记着，这个框被挪走重画时从那里接着写。 */
export function NoteEditor({ initial, saved, blank = false, label, placeholder, t, onType, onSave, onCancel }: {
  initial: string
  /** 已经记下的那句（新写的是空的）：清空再记下就是删掉它。 */
  saved: string
  /** 不写字也能记下。 */
  blank?: boolean; label: string; placeholder?: string; t: WorkbenchText; onType: (text: string) => void; onSave: (text: string) => void; onCancel: () => void
}) {
  const [text, setText] = useState(initial), able = blank || text.trim() !== '' || saved !== ''
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { const input = box.current; if (!input) return; input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length) }, [])
  const keydown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法选词时的回车只是上屏。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    // 这一下 Esc 只收起编辑框，不让外面跟着退回群聊。
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel() }
    else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (able) onSave(text) }
  }
  return <form className={css.editor} onSubmit={event => { event.preventDefault(); if (able) onSave(text) }}>
    <textarea ref={box} rows={2} aria-label={label} placeholder={placeholder ?? t('dispatch.changes.note.placeholder')} value={text} onChange={event => { setText(event.target.value); onType(event.target.value) }} onKeyDown={keydown} />
    <div><button type="submit" className={page.btn} data-solid="" disabled={!able}>{t('dispatch.changes.note.save')}</button>
      <button type="button" className={page.btn} data-quiet="" onClick={onCancel}>{t('dispatch.changes.note.cancel')}</button></div>
  </form>
}

/** 记下的一条意见：原话，可改可删。 */
function NoteCard({ note, quote, t, onEdit, onRemove }: { note: ChangeNote; quote?: boolean; t: WorkbenchText; onEdit: (from: HTMLElement) => void; onRemove: () => void }) {
  return <div className={css.note} data-stale={note.stale ? '' : undefined} data-note={note.id}>
    <span className={css.nTag}>{note.stale ? t(`dispatch.changes.note.stale.${note.stale}`) : quote ? whereText(note, t) : t('dispatch.changes.note.label')}</span>
    <div>{quote && note.line && <code className={css.nQuote} title={note.line.text}>{note.line.text.trim()}</code>}<p>{note.text}</p></div>
    <span className={css.nAct}><button type="button" className={page.more} aria-label={t('dispatch.changes.note.editLabel', { text: note.text })} onClick={event => onEdit(event.currentTarget)}>{t('dispatch.changes.note.edit')}</button>
      <button type="button" className={page.more} aria-label={t('dispatch.changes.note.removeLabel', { text: note.text })} onClick={onRemove}>{t('dispatch.changes.note.remove')}</button></span>
  </div>
}

type LineActions = { onPickLine: (index: number, from: HTMLElement | null) => void; onFocusLine: (index: number) => void }
const signs = { added: '+', removed: '−', same: '' } as const

/** 一行改动：两个行号、加减号、原文。点行号或原文都能写意见；几千行一起画，没变就不重画。 */
const Line = memo(function Line({ line, index, spans, tab, noted, t, onPickLine, onFocusLine }: { line: ChangeLine; index: number; spans: readonly HighlightSpan[] | undefined; tab: boolean; noted: boolean; t: WorkbenchText } & LineActions) {
  const where = t(`dispatch.changes.line.${line.kind}`, { n: line.kind === 'removed' ? line.was : line.now })
  const button = useRef<HTMLButtonElement>(null)
  return <div className={css.ln} data-kind={line.kind} data-noted={noted ? '' : undefined}>
    <button ref={button} type="button" className={css.lnPick} data-ln={index} tabIndex={tab ? 0 : -1} aria-label={t('dispatch.changes.line.write', { where, text: line.text.trim() })}
      onFocus={() => onFocusLine(index)} onClick={event => onPickLine(index, event.currentTarget)}>
      <span>{line.was ?? ''}</span><span>{line.now ?? ''}</span><b>{signs[line.kind]}</b>
    </button>
    {/* 拖着选字想复制时不算点。 */}
    <code className={css.lnText} onClick={() => { if (window.getSelection()?.isCollapsed !== false) onPickLine(index, button.current) }}>{spans ? spans.map((span, at) => <span key={at} style={span.style}>{span.text}</span>) : line.text}</code>
  </div>
})

/** 一个文件的具体改动，连同写在上面的意见。 */
const Diff = memo(function Diff({ path, text, failed, notes, draft, moved, t, onEdit, onType, onSave, onRemove, onCancel, onRetry }: {
  path: string
  /** undefined 还没读到，null 后台说文件已经不在改动里。 */
  text: ChangeText | null | undefined
  /** 最近一次没读出来。 */
  failed: boolean; notes: readonly ChangeNote[]
  /** 这个文件上正在写的那条意见。 */
  draft: Draft | undefined; moved: boolean; t: WorkbenchText
  onEdit: (target: { note?: ChangeNote | undefined; line?: ChangeLine | undefined }, from: HTMLElement | null) => void
  onType: (draft: Draft, text: string) => void; onSave: (draft: Draft, text: string) => void; onRemove: (id: string) => void; onCancel: (file: string) => void; onRetry: () => void
}) {
  const highlight = useCodeHighlighter(languageForPath(path))
  const rows = useMemo(() => text?.hunks.flat() ?? [], [text])
  /** 行号列按最大的行号留宽，几万行的文件行号也不挤在一起。 */
  const digits = useMemo(() => Math.max(3, String(rows.reduce((most, line) => Math.max(most, line.was ?? 0, line.now ?? 0), 0)).length), [rows])
  /** 每段各自上色：段和段之间省略了内容，连起来分词会串。 */
  const colors = useMemo(() => {
    if (!text || rows.length > HIGHLIGHT_LINES) return undefined
    const all: (readonly HighlightSpan[] | undefined)[] = []
    for (const hunk of text.hunks) {
      const spans = highlight(hunk.map(line => line.text).join('\n'))
      for (let index = 0; index < hunk.length; index++) all.push(spans?.length === hunk.length ? spans[index] : undefined)
    }
    return all
  }, [text, rows, highlight])
  /** 对得上行的意见按行找；对不上的和对整个文件说的排在最上面。 */
  const byLine = useMemo(() => new Map(notes.filter(note => note.line && !note.stale).map(note => [lineKey(note.line!), note])), [notes])
  const loose = useMemo(() => notes.filter(note => !note.line || note.stale), [notes])
  // 整段改动只占一个 Tab 位，上下键换行。刷新后行数少了，这个位子收回到最后一行，不然键盘就进不来了。
  const [cursor, setCursor] = useState(0)
  const tabAt = Math.min(cursor, rows.length - 1)
  // 点一行：上面已经有意见就改它，没有就新写。意见变了不用让几千行跟着重画，所以从这里取最新的。
  const latest = useRef({ rows, byLine })
  latest.current = { rows, byLine }
  const pickLine = useCallback((index: number, from: HTMLElement | null) => {
    const line = latest.current.rows[index]
    if (!line) return
    const note = latest.current.byLine.get(lineKey(line))
    onEdit(note ? { note } : { line }, from)
  }, [onEdit])
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = (event.target as HTMLElement).dataset.ln
    if (from === undefined || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    const next = event.currentTarget.querySelector<HTMLElement>(`[data-ln="${Number(from) + (event.key === 'ArrowDown' ? 1 : -1)}"]`)
    if (!next) return
    event.preventDefault()
    next.focus()
  }
  /** 编辑框现在该放在哪：改已有意见的跟着那条意见；新写在某一行上的，要打开时那一行原样还在才放在它下面，不在了就放到最上面并标明。 */
  const editNote = draft?.note && notes.find(note => note.id === draft.note!.id)
  const editRow = draft && !draft.note && draft.line && rows.some(line => sameLine(line, draft.line!)) ? lineKey(draft.line) : undefined
  const editLoose = draft !== undefined && !editNote && editRow === undefined
  const editor = draft && <div className={css.under}>{moved && <p className={css.dStale} role="status"><span>{t('dispatch.changes.draft.branch')}</span></p>}<NoteEditor initial={draft.text} saved={draft.note?.text ?? ''} label={t('dispatch.changes.note.label')} t={t}
    onType={value => onType(draft, value)} onSave={value => onSave(draft, value)} onCancel={() => onCancel(draft.file)} /></div>
  const retry = failed && <p className={css.state} role="alert">{t('dispatch.changes.text.failed')}<button type="button" className={page.more} onClick={onRetry}>{t('dispatch.changes.retry')}</button></p>

  if (text === undefined) return failed ? retry : <p className={css.state} role="status">{t('dispatch.changes.text.loading')}</p>
  let index = 0
  return <>
    {retry}
    {(loose.length > 0 || editLoose) && <div className={css.loose}>
      {editLoose && <div data-draft="">
        {draft.line && text !== null && <p className={css.dStale}><span>{t('dispatch.changes.draft.stale')}</span><code title={draft.line.text}>{draft.line.text.trim()}</code></p>}
        {editor}
      </div>}
      {loose.map(note => editNote === note ? <div key={note.id}>{editor}</div>
        : <NoteCard key={note.id} note={note} quote t={t} onEdit={from => onEdit({ note }, from)} onRemove={() => onRemove(note.id)} />)}
    </div>}
    {text === null ? <p className={css.state}>{t('dispatch.changes.text.gone')}</p>
      : text.state === 'binary' || text.state === 'large' ? <p className={css.state}>{t(`dispatch.changes.text.${text.state}`)}</p>
      : rows.length === 0 ? <p className={css.state}>{t('dispatch.changes.text.same')}</p>
      : <div className={css.diff} style={{ '--ln': `${digits}ch` } as CSSProperties} onKeyDown={keydown}>
        {text.hunks.map((hunk, at) => <div key={at} className={css.hunk}>
          {at > 0 && <p className={css.gap}><span aria-hidden="true">⋯</span>{t('dispatch.changes.gap')}</p>}
          {hunk.map(line => {
            const mine = index++, slot = lineKey(line), note = byLine.get(slot)
            return <div key={mine}>
              <Line line={line} index={mine} spans={colors?.[mine]} tab={mine === tabAt} noted={note !== undefined} t={t} onPickLine={pickLine} onFocusLine={setCursor} />
              {(note ? editNote === note : editRow === slot) ? editor : note && <div className={css.under}><NoteCard note={note} t={t} onEdit={from => onEdit({ note }, from)} onRemove={() => onRemove(note.id)} /></div>}
            </div>
          })}
        </div>)}
        {text.state === 'cut' && <p className={css.cut} role="note">{t('dispatch.changes.text.cut', { n: maxChangeLines })}</p>}
      </div>}
  </>
})
