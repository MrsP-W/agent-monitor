import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { maxChangeLines, maxCommitText, type ChangeCommit, type ChangeFile, type ChangeLine, type ChangePlace, type ChangesSnapshot, type ChangeText, type CommitResult, type MergeAgreed, type MergeResult } from '../../shared/changes.ts'
import { maxGroupText, type DispatchBridge, type GroupChat, type GroupInfo, type GroupThing } from '../../shared/dispatch.ts'
import { languageForPath, useCodeHighlighter, type HighlightSpan } from '../primitives/code-highlighting.ts'
import { IconBranchOutlineMedium, IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconFolderCloseMedium, IconRefreshOutlineMedium } from '../primitives/icons/index.tsx'
import { AcceptanceMerge } from './DispatchAcceptance.tsx'
import { useForeground } from './foreground.ts'
import type { ProjectBridge, ProjectSnapshot } from '../../shared/project.ts'
import { asideWhy, CheckRunning, isCheckOutcome, MergeCheck } from './DispatchCheck.tsx'
import { goWord } from './DispatchProject.tsx'
import { refusal, refusalText, type Refusal } from './DispatchProject.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { conflictText, defaultSay, groupHeld, MERGE_PATHS, mergePathsText, mergeRefusedText, saidGoal, fileKey, lineKey, notedPaths, noteFileKey, notesMoved, notesText, notesTooLong, ownWords, pickedByDefault, pickedPaths, placeTitle, refusedText, sameLine, settleFiles, settleNotes, splitPath, type AsideSay, type ChangeNote } from './monitor/changes-view.ts'
import { clockText, dayText } from './monitor/dispatch-view.ts'
import { isComposing, isEscape } from './monitor/keys.ts'
import { flushNotes, itemOf, keepNotes, listOf, noteChanged, noteFailed, noteGone, numberOf, resetNotes, useNotes, wordOf } from './monitor/notes.ts'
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
  /** 重开后放回来的：框自己出现时不抢焦点，他点过去看才放。 */
  restored?: true | undefined
}
/** 读到的一个文件的内容。stamp 是读它时清单上那个文件夹的版本，对不上就说明右边看的不是清单这一版。 */
type Cached = { text: ChangeText | null; stamp?: string | undefined }
/** 一次提交的结果，连同提交那一刻文件夹在哪个分支上：分支换了，这个结果就不作数了。 */
type Outcome = { result: CommitResult; main?: true | undefined; branch?: string | undefined; seen?: string | undefined }

/** 从一件事进来写的意见，和要发给它的东西：同一个群的两件事各记各的，不串。正在发也记在这里，退出再进来不能重复点。 */
interface Side {
  notes: readonly ChangeNote[]
  notesOpen: boolean
  drafts: ReadonlyMap<string, Draft>
  sending: boolean
  sendError?: Refusal | undefined
  /** 每个文件夹最近一次点提交的结果。 */
  outcomes: ReadonlyMap<string, Outcome>
  /** 每个文件夹里改过的提交说明。 */
  says: ReadonlyMap<string, string>
  /** 正在把哪个文件夹的检查结果发回群里。 */
  fixing?: string | undefined
  fixError?: Refusal & { place: string } | undefined
}
/** 一个群在这一页里记住的东西：换页、切群再回来还停在原处；正在提交也记在这里，退出再进来不能重复点。 */
interface Kept {
  /** 按说给哪件事分开（GroupTask.id，新的一件是 new）；另开的事整份只有一个，是空串。 */
  sides: Map<string, Side>
  /** undefined 还没读到过，null 读不出来。 */
  snapshot: ChangesSnapshot | null | undefined
  reading: boolean
  picked?: Picked | undefined
  /** 窄窗口里现在看的是清单还是文件。 */
  view: 'list' | 'file'
  /** 每个文件夹里改过勾选的文件；没改过的按默认。 */
  picks: ReadonlyMap<string, ReadonlyMap<string, boolean>>
  /** 展开的提交。 */
  opened: ReadonlySet<string>
  texts: ReadonlyMap<string, Cached>
  /** 最近一次没读出来的文件：和「后台说文件不在了」是两回事，不记成内容，可以再试。 */
  failed: ReadonlySet<string>
  /** 正在提交的文件夹。 */
  committing?: string | undefined
  /** 另开的事：正在合回项目。 */
  merging: boolean
  /** 另开的事：最近一次点「合回项目」的结果，连同那时清单的版本；清单变了这个结果就不作数了。changed 的版本等重新读回来再记。 */
  merge?: { result: MergeResult; stamp?: string | undefined; agreed?: Agreed; /** 他同意步骤时已经不是最新的，这一份是重新取来的。 */ late?: true | undefined } | undefined
  listTop: number
  fileTop: number
  /** 清单和每个文件各自读到第几次：晚到的旧结果不盖掉新的。 */
  turn: number
  turns: Map<string, number>
  /** 现在开着的这一页：发送、提交是在页面外等结果的，回来时要叫它重画。 */
  listeners: Set<() => void>
}
/** 看过名单以后答应的，连着点几次合回时一起带上。 */
type Agreed = MergeAgreed & { secrets?: true }
const memory = new Map<string, Kept>()
const placeOf = (key: string) => `changes:${key}` as const
function keptOf(key: string): Kept {
  let kept = memory.get(key)
  if (!kept) memory.set(key, kept = { sides: new Map(), snapshot: undefined, reading: false, view: 'list', picks: new Map(), opened: new Set(), texts: new Map(), failed: new Set(), merging: false, listTop: 0, fileTop: 0, turn: 0, turns: new Map(), listeners: new Set() })
  return kept
}
function sideOf(kept: Kept, from = ''): Side {
  let side = kept.sides.get(from)
  if (!side) kept.sides.set(from, side = { notes: [], notesOpen: false, drafts: new Map(), sending: false, outcomes: new Map(), says: new Map() })
  return side
}
/** 一件事名下还没发的意见有几条，写了一半没记下的也算。 */
const leftIn = (side: Side) => side.notes.length + [...side.drafts.values()].filter(draft => draft.dirty && !side.notes.some(note => note.id === draft.note?.id)).length
/** 这个群哪些事名下还有没发的意见。 */
export const changesLeft = (key: string) => [...memory.get(key)?.sides ?? []].flatMap(([id, side]) => { const n = leftIn(side); return n > 0 ? [{ id, n }] : [] })
/** 记在 from 名下的换到 to 名下；不带 key 就每个群都换。 */
export function renameChanges(from: string, to: string, key?: string) {
  for (const [of, { sides }] of memory) { const side = key === undefined || of === key ? sides.get(from) : undefined; if (side) { sides.delete(from); sides.set(to, side); noteChanged(placeOf(of)) } }
}
/** 这个群全部的意见，不管记在哪件事名下。 */
const allNotes = (kept: Kept) => [...kept.sides.values()].flatMap(side => side.notes)
/** 他点了「不要了」：这份副本里写的都不留。 */
export function forgetChanges(key: string) { memory.delete(key); noteGone(placeOf(key)) }
/** 一件事收尾了、不是他点「不要了」：没发的意见（写了一半的也算）拼成一段交出来。正在发的先不动，发完再来。存着的那份先留着，重开后还能再拼出来；他放回输入框或不要了，再用 forgetChanges 删。 */
export function takeChanges(key: string, t: WorkbenchText): { n: number; text: string; quoted: [from: number, to: number][] } | undefined {
  const kept = memory.get(key), sides = [...kept?.sides ?? []].filter(([, side]) => !side.sending)
  flushNotes()
  const notes = sides.flatMap(([id, side]) => {
    kept!.sides.delete(id)
    const drafts = [...side.drafts.values()].filter(draft => draft.dirty && draft.text.trim()), changed = new Map(drafts.flatMap(draft => draft.note ? [[draft.note.id, draft.text]] : []))
    return [...side.notes.map(note => changed.has(note.id) ? { ...note, text: changed.get(note.id)! } : note),
      ...drafts.filter(draft => !side.notes.some(note => note.id === draft.note?.id)).map((draft): ChangeNote => ({ ...draft.note, id: crypto.randomUUID(), place: draft.place, path: draft.path, secret: draft.secret, line: draft.note?.line ?? draft.line, text: draft.text }))]
  })
  if (sides.length > 0 && notes.length === 0) noteChanged(placeOf(key), true)
  return notes.length > 0 ? { n: notes.length, ...notesMoved(notes, t) } : undefined
}
/** 测试之间清掉记住的看法和意见。 */
export function resetChangesMemory() { memory.clear(); resetNotes() }
/** 某个群还没发出去的意见；带 from 就只要那件事名下的。 */
export const pendingNotes = (key: string, from?: string): readonly ChangeNote[] => { const kept = memory.get(key); return !kept ? [] : from === undefined ? allNotes(kept) : kept.sides.get(from)?.notes ?? [] }
/** 没发出去的意见一共几条，写了一半没记下的也算。 */
export const unsentChanges = (key: string): number => changesLeft(key).reduce((n, side) => n + side.n, 0)

/** 像存密码的文件，那一行的原文不存盘；重开后对不上，会请他再看一眼。 */
const lineKept = (line: ChangeLine | undefined, secret: true | undefined) => line && secret ? { ...line, text: '' } : line
const lineBack = (value: unknown): ChangeLine | undefined => {
  const item = itemOf(value), kind = item?.kind, text = wordOf(item?.text), was = numberOf(item?.was), now = numberOf(item?.now)
  // 行号要和这一行的样子对得上：删掉的只有原来的行号，加的只有现在的，没变的两个都有。
  if (text === undefined || (kind !== 'same' && kind !== 'added' && kind !== 'removed') || (kind !== 'added' && was === undefined) || (kind !== 'removed' && now === undefined)) return undefined
  return { kind, text, ...(was !== undefined && { was }), ...(now !== undefined && { now }) }
}
/** 一条意见、一个写了一半的框共有的：在哪个文件夹、哪个文件、哪一行，和写的字。那一行认不出来就整条不要，免得当成对整个文件说的。 */
function spotBack(item: Record<string, unknown>) {
  const place = wordOf(item.place), path = wordOf(item.path), text = wordOf(item.text), line = lineBack(item.line)
  if (!place || !path || text === undefined || (item.line !== undefined && !line)) return undefined
  return { place, path, text, line, main: item.main === true ? true as const : undefined, branch: wordOf(item.branch), secret: item.secret === true ? true as const : undefined }
}
function noteBack(item: Record<string, unknown>): ChangeNote | undefined {
  const id = wordOf(item.id), spot = spotBack(item), commit = itemOf(item.commit), sha = wordOf(commit?.sha)
  if (!id || !spot || (item.commit !== undefined && !sha)) return undefined
  return { ...spot, id, commit: sha ? { sha, title: wordOf(commit!.title) ?? '' } : undefined, stale: item.stale === 'line' || item.stale === 'file' || item.stale === 'branch' ? item.stale : undefined }
}
function draftBack(item: Record<string, unknown>): Draft | undefined {
  const spot = spotBack(item), old = itemOf(item.note), note = old && noteBack(old), commit = wordOf(item.commit)
  return spot && { ...spot, file: fileKey(spot.place, spot.path, commit), commit, title: wordOf(item.title), note, dirty: true, restored: true }
}
keepNotes('changes', {
  read: key => {
    const kept = (note: ChangeNote) => ({ ...note, line: lineKept(note.line, note.secret) })
    const sides = [...memory.get(key)?.sides ?? []].map(([from, side]) => ({ from, notes: side.notes.map(kept), says: [...side.says].map(([place, text]) => ({ place, text })),
      drafts: [...side.drafts.values()].filter(draft => draft.dirty).map(({ file: _file, dirty: _dirty, restored: _restored, ...draft }) => ({ ...draft, line: lineKept(draft.line, draft.secret), note: draft.note && kept(draft.note) })) }))
      .filter(side => side.notes.length + side.drafts.length + side.says.length > 0)
    return sides.length > 0 ? { sides } : null
  },
  put: (key, value) => {
    for (const { from, notes, drafts, says } of listOf(value.sides, item => ({ from: wordOf(item.from), notes: listOf(item.notes, noteBack), drafts: listOf(item.drafts, draftBack), says: listOf(item.says, say => { const place = wordOf(say.place), text = wordOf(say.text); return place && text !== undefined ? [place, text] as const : undefined }) }))) {
      if (from === undefined || notes.length + drafts.length + says.length === 0) continue
      const side = sideOf(keptOf(key), from)
      side.notes = [...notes.filter(note => !side.notes.some(item => item.id === note.id)), ...side.notes]
      side.drafts = new Map([...drafts.map(draft => [draft.file, draft] as const), ...side.drafts])
      side.says = new Map([...says, ...side.says])
    }
    for (const listener of memory.get(key)?.listeners ?? []) listener()
  },
})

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
  const keep = new Set<string>([...allNotes(kept).map(noteFileKey), ...[...kept.sides.values()].flatMap(side => [...side.drafts.keys()])])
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

/** 记在别的事名下、还没处理的意见。 */
export interface Elsewhere { readonly id: string; readonly title: string; readonly n: number }
/** 别的事名下还有意见：点了换到那一份，能发也能删。 */
export function Others({ others = [], onOther, t }: { others?: readonly Elsewhere[] | undefined; onOther: ((id: string) => void) | undefined; t: WorkbenchText }) {
  return others.length > 0 && onOther ? <p className={css.sendAlert} data-s="wait">{t('dispatch.panel.others')}
    {others.map(item => <button key={item.id} type="button" className={page.more} onClick={() => onOther(item.id)}>{t('dispatch.panel.other', { title: item.title, n: item.n })}</button>)}</p> : null
}

export interface DispatchChangesProps {
  group: GroupInfo
  /** 意见记给、发给哪件事：GroupTask.id，新的一件是 new；另开的事不带。title 是那件事的名字。 */
  from?: string | undefined; title?: string | undefined
  /** 意见发给哪件事；另开的事写在标题里了，不带。 */
  whom?: string | undefined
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
  /** 从「更多」进来时：别的事名下还有没发的意见，点了换过去看。 */
  others?: readonly Elsewhere[] | undefined; onOther?: ((id: string) => void) | undefined
  onBack: () => void
  /** 看的是另开的一件事：清单是它和项目相比的全部改动，不勾选、不提交，底下换成「合回项目」。 */
  thing?: GroupThing | undefined
  /** 合回成了：branch 是合到了不是开工时的分支；check 是合回前查过，还是他说这次不查。 */
  onMerged?: ((branch?: string, check?: 'passed' | 'skipped') => void) | undefined
  /** 合回前自动检查：后台有这项能力才带。onQuote 把话带进说话框，由他自己发。 */
  check?: { root: string; bridge: ProjectBridge; snapshot: ProjectSnapshot | undefined; onQuote: (text: string, lead?: true) => void } | undefined
  /** 回到群里那件事的清单，看验收标准逐条的结果。 */
  onAcceptance?: ((id: string) => void) | undefined
  /** 去这件事所在的群的「看改动」。 */
  onParent?: (() => void) | undefined
}

/** 看改动：这个项目改了哪些文件、每个文件具体哪几行；在某一行上写意见发回群里改，满意了直接提交。另开的事看的是它和项目相比的全部改动，满意了合回项目。 */
export function DispatchChanges({ group, from, title, others, onOther, whom, chat, bridge, t, now, onSend, onBack, thing, onMerged, onParent, onAcceptance, check: checking, previewUnsent = () => 0 }: DispatchChangesProps) {
  const key = group.key
  const root = thing?.parent ?? key, kept = keptOf(key), side = sideOf(kept, from), sendError = refusalText(root, side.sendError), fixError = refusalText(root, side.fixError)
  const returned = useNotes(bridge.project), lost = noteFailed(placeOf(key))
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    kept.listeners.add(redraw)
    return () => {
      alive.current = false
      kept.listeners.delete(redraw)
      // 只打开没写字的编辑框不用留。
      if ([...side.drafts.values()].some(draft => !draft.dirty)) side.drafts = new Map([...side.drafts].filter(([, draft]) => draft.dirty))
    }
  }, [kept, side])
  /** 改记住的东西，再叫现在开着的这一页重画：等结果的可能是上一次打开的页面，所以不能只重画自己。 */
  const update = useCallback((change: (kept: Kept) => void) => { change(kept); noteChanged(placeOf(key)); for (const listener of kept.listeners) listener() }, [kept, key])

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
      for (const one of now.sides.values()) one.notes = settleNotes(one.notes, id, text, before)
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
      for (const one of now.sides.values()) {
        one.notes = settleFiles(one.notes, next)
        for (const draft of one.drafts.values()) if (located(next, draft).secret) draft.secret = true
        one.outcomes = settleOutcomes(one.outcomes, next)
      }
      // 宽窗口里右边不空着：还没选过就先看第一个文件。
      const picked = now.picked ?? firstFile(next)
      now.picked = picked && located(next, picked)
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
    for (const note of allNotes(kept)) if (note.stale !== 'file') want({ place: note.place, path: note.path, commit: note.commit?.sha })
    for (const target of again.values()) void readText(target)
  }, [bridge, key, kept, readText, update])
  const reading = kept.reading

  // 打开时读一次，窗口回到前面再读；不定时读。
  const foreground = useForeground()
  // 重开后放回了上次的意见，也读一次：核对它们说的文件和那一行还在不在。
  useEffect(() => { if (foreground) void read() }, [foreground, read, returned])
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
    const prior = kept.picked && keyOf(kept.picked) === id ? kept.picked : undefined, note = side.notes.find(item => noteFileKey(item) === id), draft = side.drafts.get(id)
    const target = located(kept.snapshot, { place, path, commit, title: prior?.title ?? note?.commit?.title ?? draft?.title, main: prior?.main ?? note?.main ?? draft?.main, branch: prior?.branch ?? note?.branch ?? draft?.branch, secret: prior?.secret ?? note?.secret ?? draft?.secret })
    update(now => {
      now.picked = target; now.view = 'file'; side.notesOpen = false
      if (draft) draft.restored = undefined
      // 写了字的草稿留着，回到那个文件还在；只打开没写的收掉。
      if ([...side.drafts.values()].some(draft => !draft.dirty)) side.drafts = new Map([...side.drafts].filter(([, draft]) => draft.dirty))
    })
    if (!commit || !kept.texts.has(id)) void readText(target)
  }, [kept, readText, update, side])
  const check = useCallback((place: string, path: string, on: boolean) => update(now => { now.picks = new Map(now.picks).set(place, new Map(now.picks.get(place)).set(path, on)) }), [update])
  const toggleCommit = useCallback((id: string) => update(now => { const next = new Set(now.opened); if (!next.delete(id)) next.add(id); now.opened = next }), [update])

  /** 每个文件上有几条意见，清单里标出来。 */
  const noteCounts = useMemo(() => { const counts = new Map<string, number>(); for (const note of side.notes) counts.set(noteFileKey(note), (counts.get(noteFileKey(note)) ?? 0) + 1); return counts }, [side.notes])

  // 意见：写、改、删。
  const returnTo = useRef<HTMLElement | null>(null)
  const closeEditor = useCallback((file: string) => {
    update(() => { side.drafts = withKey(side.drafts, file, undefined) })
    const target = returnTo.current
    returnTo.current = null
    // 等编辑框收起后再把键盘放回原来那一行。
    queueMicrotask(() => { (target?.isConnected ? target : fileBox.current?.querySelector<HTMLElement>('[data-ln][tabindex="0"]'))?.focus({ preventScroll: true }) })
  }, [update, side])
  const openEditor = useCallback((target: { note?: ChangeNote | undefined; line?: ChangeLine | undefined }, from: HTMLElement | null) => {
    const at = kept.picked
    if (!at) return
    const file = keyOf(at)
    // 这个文件上还有写了一半的，不换到别的行去，免得把它冲掉。
    if (side.drafts.get(file)?.dirty) return
    returnTo.current = from
    update(() => { side.drafts = new Map(side.drafts).set(file, { file, place: at.place, path: at.path, commit: at.commit, title: at.title, main: at.main, branch: at.branch, secret: at.secret ?? target.note?.secret, note: target.note, line: target.note ? target.note.line : target.line, text: target.note?.text ?? '', dirty: false }) })
  }, [kept, update, side])
  /** 框里的字变了：只在「和记下的一不一样」翻转时重画，底下的「发回去改」跟着能点或不能点。 */
  const typeDraft = useCallback((draft: Draft, text: string) => {
    draft.text = text
    const dirty = text.trim() !== (draft.note?.text ?? '').trim()
    if (dirty !== draft.dirty) update(() => { draft.dirty = dirty })
    else noteChanged(placeOf(key))
  }, [update, key])
  /** 新记下的意见马上按清单核对一遍：写的时候文件夹可能已经换了分支。 */
  const settled = (now: Kept, note: ChangeNote) => now.snapshot ? settleFiles([...side.notes, note], now.snapshot) : [...side.notes, note]
  const saveNote = useCallback((draft: Draft, raw: string) => {
    const text = raw.trim()
    update(now => {
      const old = draft.note && side.notes.find(note => note.id === draft.note!.id)
      if (old) { side.notes = text ? side.notes.map(note => note === old ? { ...note, text } : note) : side.notes.filter(note => note !== old); return }
      if (!text) return
      // 改到一半时原来那条已经发出去了：新写的算一条新意见，不丢。
      if (draft.note) { side.notes = settled(now, { ...draft.note, id: crypto.randomUUID(), secret: draft.secret, text }); return }
      const at = now.picked
      if (!at || keyOf(at) !== draft.file) return
      const read = now.texts.get(draft.file)?.text, line = draft.line
      // 打开编辑框以后这一行变了：按打开时那一行的原文记下，并标明。
      const stale = read === null ? 'file' as const : line && !read?.hunks.some(hunk => hunk.some(item => sameLine(item, line))) ? 'line' as const : undefined
      side.notes = settled(now, { id: crypto.randomUUID(), place: draft.place, main: draft.main, branch: draft.branch, commit: draft.commit === undefined ? undefined : { sha: draft.commit, title: draft.title ?? '' }, path: draft.path, secret: draft.secret ?? at.secret, line, text, stale })
      // 写了意见的文件默认不勾：之前的勾选不算数，他自己再勾上才提交。
      if (at.commit === undefined && now.picks.get(at.place)?.has(at.path)) { const mine = new Map(now.picks.get(at.place)); mine.delete(at.path); now.picks = new Map(now.picks).set(at.place, mine) }
    })
    closeEditor(draft.file)
  }, [closeEditor, update, side])
  const removeNote = useCallback((id: string) => update(() => {
    side.notes = side.notes.filter(note => note.id !== id)
    side.drafts = new Map([...side.drafts].filter(([, draft]) => draft.note?.id !== id))
  }), [update, side])

  // 发回去改。
  const message = useMemo(() => notesText(side.notes, t, thing !== undefined), [side.notes, t, thing !== undefined])
  const tooLong = side.notes.length > 0 && notesTooLong(message)
  const unsaved = [...side.drafts.values()].filter(draft => draft.dirty)
  const sending = side.sending
  const sendNotes = async () => {
    if (side.sending || side.notes.length === 0 || tooLong || held || unsaved.length > 0) return
    // 按编号和当时的原话记下发的是哪些：等结果期间意见可能被核对换了新的一份，也可能又写了新的。
    const sent = new Map(side.notes.map(note => [note.id, note.text]))
    update(() => { side.sending = true; side.sendError = undefined })
    const result = await onSend(message, ownWords(side.notes)).catch(() => 'failed' as const)
    update(now => {
      side.sending = false
      if (result === 'ok') { side.notes = side.notes.filter(note => sent.get(note.id) !== note.text); side.notesOpen = false }
      else side.sendError = refusal(root, t('dispatch.changes.sendKept', { reason: asideWhy(result, t, 'changes') }), result === 'limit')
    })
    if (result === 'ok') noteChanged(placeOf(key), true)
    // 等结果期间又写了一半的，留在这一页让他写完。
    if (result === 'ok' && alive.current && ![...side.drafts.values()].some(draft => draft.dirty)) onBack()
  }

  // 提交。
  // 从哪件进来就用哪件的目标；它是「发回去改」那样自己拼的话，就往前找原来说的那件。
  const all = chat?.tasks ?? [], at = from === undefined || from === 'new' ? 0 : all.findIndex(task => task.id === from)
  const goal = saidGoal(at < 0 ? [{ goal: title ?? '' }] : all.slice(at), t)
  const sayOf = (place: ChangePlace) => side.says.get(place.id) ?? (thing ? thing.title : defaultSay(place, goal))
  const notedOf = (place: ChangePlace) => notedPaths(place.id, allNotes(kept))
  /** 清单正在重读，或者正在看的这个文件夹里的文件还没读到清单这一版：他看到的不是要提交的内容，先不让提交。 */
  const syncing = (place: ChangePlace) => kept.reading || (behind && picked?.place === place.id)
  const commit = async (place: ChangePlace) => {
    const paths = pickedPaths(place, kept.picks.get(place.id), notedOf(place)), text = sayOf(place).trim()
    if (kept.committing !== undefined || working || syncing(place) || paths.length === 0 || !text) return
    update(now => { now.committing = place.id; for (const one of now.sides.values()) one.outcomes = withKey(one.outcomes, place.id, undefined) })
    const result = await bridge.commitChanges(key, place.id, paths, place.stamp, text).catch((): CommitResult => ({ state: 'failed' }))
    update(now => {
      now.committing = undefined
      side.outcomes = withKey(side.outcomes, place.id, { result, main: place.main, branch: place.branch })
      // 提交好了：这个文件夹的勾选和说明回到默认，下一批从头来。
      if (result.state === 'ok') { now.picks = withKey(now.picks, place.id, undefined); for (const one of now.sides.values()) one.says = withKey(one.says, place.id, undefined) }
    })
    // 提交好了清单要马上少掉这些文件；中间变过的也马上读回新的，请他再看一眼。
    if (result.state === 'ok' || result.state === 'changed') await read()
  }
  const fix = async (place: string) => {
    const outcome = side.outcomes.get(place)
    if (side.fixing !== undefined || outcome?.result.state !== 'refused') return
    update(() => { side.fixing = place; side.fixError = undefined })
    // 位置和分支按提交那一刻的说，不按现在清单上的。
    const result = await onSend(refusedText({ id: place, main: outcome.main, branch: outcome.branch }, outcome.result.detail, t), '').catch(() => 'failed' as const)
    update(now => {
      side.fixing = undefined
      if (result === 'ok') { if (side.outcomes.get(place) === outcome) side.outcomes = withKey(side.outcomes, place, undefined) }
      else side.fixError = { place, ...refusal(root, asideWhy(result, t, 'changes'), result === 'limit') }
    })
    if (result === 'ok' && alive.current) onBack()
  }

  // 合回项目：点了才合；像存密码的文件、带不进项目的文件都要看过名单、再点一次确认。
  const merge = async (place: ChangePlace, more?: Agreed, late?: true) => {
    const text = sayOf(place).trim()
    // 还有没发的意见、写了一半的意见时不合：先发回去改，或者删掉。
    if (!thing || kept.merging || working || syncing(place) || !text || side.notes.length > 0 || unsaved.length > 0 || previewUnsent() > 0) return
    // 确认只认名单出来时的那一版清单：清单变过就得重新点合回、重新拿名单。
    if (more && !(kept.merge && kept.merge.stamp === place.stamp)) return
    const { secrets, ...agreed } = { ...(more && kept.merge?.agreed), ...more }
    update(now => { now.merging = true; now.merge = undefined; side.fixError = undefined })
    const result = await (Object.keys(agreed).length ? bridge.mergeThing(key, place.stamp, text, !!secrets, agreed) : secrets ? bridge.mergeThing(key, place.stamp, text, true) : bridge.mergeThing(key, place.stamp, text)).catch((): MergeResult => ({ state: 'failed' }))
    // 这两种结果回来时清单已经是新的一版，读回来再对上。
    const moved = result.state === 'changed' || result.state === 'kept'
    update(now => {
      now.merging = false
      // 结果回来时清单已经是另一版了：它说的是旧的那版，不留着，更不能拿它的名单去确认新的。
      const stale = result.state !== 'ok' && !moved && now.snapshot?.places.find(item => item.id === place.id)?.stamp !== place.stamp
      now.merge = stale ? undefined : { result, stamp: moved ? undefined : place.stamp, agreed: { ...agreed, ...(secrets && { secrets }) }, late }
    })
    if (result.state === 'ok') onMerged?.(result.branch, result.check)
    // 中间变过的马上读回新的，请他再看一眼。
    else if (moved) await read()
  }
  /** 改到了同一处、检查没过、有带不进项目的：一句话发回这件事，让它在自己的副本里弄好。 */
  const mergeFix = async (place: string) => {
    const outcome = kept.merge, result = outcome?.result
    const text = result?.state === 'conflict' ? conflictText(result.paths, t) : result?.state === 'refused' ? mergeRefusedText(result.detail, t)
      : result?.state === 'nested' ? mergePathsText('nested', result.paths, result.paths.length, t) : result?.state === 'left' ? mergePathsText('left', result.files.map(file => file.path), result.total, t)
      : result?.state === 'stray' ? mergePathsText('stray', [result.text], 1, t) : undefined
    if (side.fixing !== undefined || text === undefined) return
    update(() => { side.fixing = place; side.fixError = undefined })
    const said = await onSend(text, '').catch(() => 'failed' as const)
    update(now => {
      side.fixing = undefined
      if (said === 'ok') { if (now.merge === outcome) now.merge = undefined }
      else side.fixError = { place, ...refusal(root, asideWhy(said, t, 'changes'), said === 'limit') }
    })
    if (said === 'ok' && alive.current) onBack()
  }

  // 还有没发的意见或写到一半的草稿时，文件那一栏要留着，不然没法记下、取消或修改。
  const blank = snapshot ? side.notes.length === 0 && unsaved.length === 0 && snapshot.places.every(place => place.files.length === 0 && place.commits.length === 0) : false
  const notes = side.notes
  const text = cached?.text
  const fileNotes = useMemo(() => pickedKey === undefined ? [] : notes.filter(note => noteFileKey(note) === pickedKey), [notes, pickedKey])
  const whole = fileNotes.find(note => !note.line)
  const draft = pickedKey === undefined ? undefined : side.drafts.get(pickedKey)
  const retry = useCallback(() => { if (kept.picked) void readText(kept.picked) }, [kept, readText])
  /** 别的文件里还有写了一半的，或者这里有意见等着发：都要让他知道为什么发不了。 */
  const draftAlert = unsaved.length > 0 && (notes.length > 0 || unsaved.some(item => item.file !== pickedKey))
  /** 窄窗口里清单和文件分两页看：停在清单上时，写了一半的那条就算在选着的文件里也看不见，也要说。 */
  const draftHidden = !draftAlert && unsaved.length > 0 && kept.view === 'list'
  const draftWhy = useId()
  /** 正写着的框里已经说了没存上，底下就不再说一遍。 */
  const lostHere = lost && !draft?.dirty && (notes.length > 0 || unsaved.length > 0 || side.says.size > 0)
  const unshown = previewUnsent()
  /** 群里有事等他定，这时发会被当成对那道题的回答：先不发。 */
  const held = groupHeld(group, chat)
  /** 合回带走整个副本的改动，各件的标准都要看；群里提交只看意见记给的那件，是新的一件时看现在这件。新的在前，第一件就是现在这件。 */
  const known = chat?.key === key ? chat.tasks : [], current = from === undefined || from === 'new' ? known[0] : known.find(row => row.id === from)
  const tasks = thing ? known : current ? [current] : []
  const items = tasks.flatMap(row => row.acceptance?.items ?? [])
  const target = tasks.find(row => row.acceptance?.items.some(item => item.state !== 'met')) ?? tasks[0]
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
          {snapshot.places.map(place => { const noted = notedOf(place), outcome = side.outcomes.get(place.id)?.result, mine = kept.committing === place.id
            const result = outcome && !mine && <Result outcome={outcome} fixing={side.fixing === place.id} fixError={side.fixError?.place === place.id ? fixError : undefined} t={t} onFix={() => void fix(place.id)} />
            if (thing) return <Place key={place.id} place={place} thing={thing.title} picks={undefined} noted={noted} opened={kept.opened} current={picked?.place === place.id ? picked : undefined} counts={noteCounts} now={now} t={t}
              onPick={pick} onCheck={check} onToggle={toggleCommit} onCheckAll={() => {}}>
              {(place.files.length > 0 || kept.merge) && <MergeBox bare={place.files.length === 0} say={sayOf(place)} working={working} syncing={syncing(place)} merging={kept.merging} accept={accept} notes={side.notes.length > 0 || unsaved.length > 0 ? 'here' : unshown > 0 ? 'preview' : undefined} t={t}
                onSay={value => update(() => { side.says = new Map(side.says).set(place.id, value) })} onMerge={() => void merge(place)}>
                {kept.merge && !kept.merging && (kept.merge.stamp === undefined || kept.merge.stamp === place.stamp || kept.merge.result.state === 'ok') && <MergeOutcome outcome={kept.merge.result} held={working || syncing(place) || !sayOf(place).trim() || side.notes.length > 0 || unsaved.length > 0 || unshown > 0} fixing={side.fixing === place.id} fixError={side.fixError?.place === place.id ? fixError : undefined} t={t}
                  onFix={() => void mergeFix(place.id)} onAgree={more => void merge(place, more)} onParent={onParent}
                  check={checking && isCheckOutcome(kept.merge.result) ? <MergeCheck root={checking.root} outcome={kept.merge.result} go={goWord(checking.snapshot, t)} bridge={checking.bridge} t={t} held={working || syncing(place) || !sayOf(place).trim() || side.notes.length > 0 || unsaved.length > 0 || unshown > 0} onMerge={how => void merge(place, how ? { [how]: true } : {})} onAgain={() => void merge(place, {}, true)} late={kept.merge.late} onNo={() => update(now => { now.merge = undefined })} onQuote={checking.onQuote} /> : undefined} />}
                {checking?.snapshot?.checking && (checking.snapshot.checking.key === key || kept.merging) && <CheckRunning root={checking.root} thing={key} checking={checking.snapshot.checking} bridge={checking.bridge} t={t} />}
              </MergeBox>}
            </Place>
            return <Place key={place.id} place={place} picks={kept.picks.get(place.id)} noted={noted} opened={kept.opened} current={picked?.place === place.id ? picked : undefined} counts={noteCounts} now={now} t={t}
              onPick={pick} onCheck={check} onToggle={toggleCommit}
              onCheckAll={on => update(state => { state.picks = new Map(state.picks).set(place.id, new Map(place.files.map(file => [file.path, on ? pickedByDefault(file, noted.has(file.path)) || state.picks.get(place.id)?.get(file.path) === true : false]))) })}>
              {place.files.length > 0 ? <CommitBox place={place} count={pickedPaths(place, kept.picks.get(place.id), noted).length} say={sayOf(place)} working={working} syncing={syncing(place)} committing={kept.committing} accept={accept} t={t}
                onSay={value => update(() => { side.says = new Map(side.says).set(place.id, value) })} onCommit={() => void commit(place)}>{result}</CommitBox>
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
              <Diff key={pickedKey} path={picked.path} text={cached ? text : undefined} failed={failed} notes={fileNotes} draft={draft} moved={!thing && draft !== undefined && draft.commit === undefined && pickedPlace !== undefined && pickedPlace.branch !== draft.branch} lost={lost} t={t}
                onEdit={openEditor} onType={typeDraft} onSave={saveNote} onRemove={removeNote} onCancel={closeEditor} onRetry={retry} />
            </div>
          </> : <p className={css.state}>{t('dispatch.changes.pickFile')}</p>}
        </div>
      </div>}
    {side.notesOpen && notes.length > 0 && <ul className={css.pile} aria-label={t('dispatch.changes.notes', { n: notes.length })}>{notes.map(note => <li key={note.id}>
      <button type="button" className={css.pWhere} aria-label={t('dispatch.changes.note.open', { path: note.path })} onClick={() => pick(note.place, note.path, note.commit?.sha)}>
        <b>{splitPath(note.path).name}</b><span>{whereText(note, t)}</span>{note.stale && <span className={page.tag} data-s="stopped">{t(`dispatch.changes.note.stale.${note.stale}`)}</span>}</button>
      <p>{note.text}</p>
      <button type="button" className={page.more} aria-label={t('dispatch.changes.note.removeLabel', { text: note.text })} onClick={() => removeNote(note.id)}>{t('dispatch.changes.note.remove')}</button>
    </li>)}</ul>}
    {(draftAlert || draftHidden) && <p id={draftWhy} className={css.sendAlert} data-s="wait" data-narrow={draftHidden ? '' : undefined}>{t('dispatch.changes.draft')}
      {unsaved.map(item => <button key={item.file} type="button" className={page.more} onClick={() => pick(item.place, item.path, item.commit)}>{splitPath(item.path).name}</button>)}</p>}
    {held && (notes.length > 0 || fixError) && <p className={css.sendAlert} data-s="wait" role="status">{notes.length > 0 ? t('dispatch.changes.sendKept', { reason: t('dispatch.say.held') }) : t('dispatch.say.held')}
      <button type="button" className={page.more} onClick={onBack}>{t(thing ? 'dispatch.thing.changes.back' : 'dispatch.changes.back')}</button></p>}
    {thing?.auto !== undefined && notes.length > 0 && <p className={`${css.sendAlert} ${css.auto}`} role="note">{t('dispatch.preview.autoNote')}</p>}
    {(tooLong || (sendError && !held)) && <p className={css.sendAlert} role="alert">{tooLong ? t('dispatch.changes.tooLong', { n: message.length, max: maxGroupText }) : sendError}</p>}
    {lostHere && <p className={css.sendAlert} role="alert">{t('dispatch.notes.lost')}</p>}
    <Others others={others} onOther={onOther} t={t} />
    {whom !== undefined && (notes.length > 0 || [...side.outcomes.values()].some(outcome => outcome.result.state === 'refused')) && <p className={css.whom}>{whom}</p>}
    {(notes.length > 0 || (snapshot && !blank)) && <footer className={css.foot}>
      {notes.length > 0 ? <button type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" aria-expanded={side.notesOpen} onClick={() => update(() => { side.notesOpen = !side.notesOpen })}>{t('dispatch.changes.notes', { n: notes.length })}</button>
        : <span className={css.fHint}>{t('dispatch.changes.note.none')}</span>}
      <button type="button" className={`${page.btn} ${css.send}`} data-solid="" disabled={notes.length === 0 || tooLong || held || sending || unsaved.length > 0} aria-describedby={draftAlert || draftHidden ? draftWhy : undefined} onClick={() => void sendNotes()}>{t(sending ? 'dispatch.changes.sending' : 'dispatch.changes.send')}</button>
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
function MergeOutcome({ outcome, fixing, fixError, held, t, onFix, onAgree, onParent, check }: {
  outcome: MergeResult
  /** 合回前的检查没过、没看过步骤、没有检查：这几种由它写。 */
  check?: ReactNode
  /** 现在不能合回（还在干、有没发的意见、没写说明）：确认按钮也先不能点。 */
  held: boolean; fixing: boolean; fixError: string | undefined; t: WorkbenchText
  /** 把这次的情况发回这件事，让它自己弄好。 */
  onFix: () => void
  /** 看过名单，答应了再合一次。 */
  onAgree: (more: Agreed) => void; onParent: (() => void) | undefined
}) {
  const state = outcome.state, soft = state === 'changed' || state === 'busy' || state === 'interrupted' || state === 'locked' || state === 'empty'
  const paths = 'paths' in outcome ? outcome.paths : undefined
  const fix = (label: 'conflictFix' | 'nestedFix') => <button type="button" className={page.btn} disabled={fixing} onClick={onFix}>{t(fixing ? 'dispatch.changes.sending' : `dispatch.thing.merge.${label}`)}</button>
  const failed = fixError && <span className={css.cWhy} data-s="bad">{fixError}</span>
  if (isCheckOutcome(outcome)) {
    // 他自己停下的检查不是出错，不用红，也不打断读屏。
    const calm = outcome.state === 'check' && outcome.why === 'stopped'
    return <div className={css.cOut} data-s={calm ? 'calm' : outcome.state === 'check' ? 'refused' : 'changed'} role={calm ? 'status' : 'alert'}>{check}</div>
  }
  return <div className={css.cOut} data-s={soft ? 'changed' : state} role={state === 'ok' || soft ? 'status' : 'alert'}>
    <p>{outcome.state === 'moved' ? t('dispatch.thing.merge.moved', { branch: outcome.branch }) : t(state === 'empty' && paths ? 'dispatch.thing.merge.emptyLeft' : `dispatch.thing.merge.${outcome.state}`)}</p>
    {paths && <ul className={css.mPaths} aria-label={t('dispatch.thing.merge.paths')}>{(state === 'secret' ? paths : paths.slice(0, MERGE_PATHS)).map(path => <li key={path}>{path}</li>)}
      {state !== 'secret' && paths.length > MERGE_PATHS && <li data-more="">{t('dispatch.thing.merge.pathsMore', { n: paths.length - MERGE_PATHS })}</li>}</ul>}
    {state === 'conflict' && <><p>{t('dispatch.thing.merge.conflictNext')}</p>
      <div className={css.cRow}>{fix('conflictFix')}{failed}</div></>}
    {state === 'kept' && <p>{t('dispatch.thing.merge.emptyLeftNext')}</p>}
    {state === 'empty' && paths && <p>{t('dispatch.thing.merge.emptyLeftNext')}</p>}
    {outcome.state === 'moved' && <>{outcome.from && <p>{t('dispatch.thing.merge.movedBack', { from: outcome.from })}</p>}
      <div className={css.cRow}><button type="button" className={page.btn} disabled={held} onClick={() => onAgree({ branch: outcome.branch })}>{t('dispatch.thing.merge.movedGo', { branch: outcome.branch })}</button></div></>}
    {state === 'nested' && <><p>{t('dispatch.thing.merge.nestedNext')}</p><div className={css.cRow}>{fix('nestedFix')}{failed}</div></>}
    {outcome.state === 'left' && <><ul className={css.mPaths} aria-label={t('dispatch.thing.merge.paths')}>{outcome.files.map(file => <li key={file.path}>{t(`dispatch.thing.merge.left.${file.why}`, { path: file.path })}{file.gone && t('dispatch.thing.merge.left.gone')}</li>)}
      {outcome.total > outcome.files.length && <li data-more="">{t('dispatch.thing.merge.pathsMore', { n: outcome.total - outcome.files.length })}</li>}</ul>
      <p>{t('dispatch.thing.merge.leftNext')}</p>
      <div className={css.cRow}>{fix('nestedFix')}<button type="button" className={page.btn} disabled={held} onClick={() => onAgree({ left: outcome.mark })}>{t('dispatch.thing.merge.leftGo')}</button>{failed}</div></>}
    {outcome.state === 'stray' && <><ul className={css.mPaths} aria-label={t('dispatch.thing.merge.paths')}><li>{outcome.text}</li></ul>
      <p>{t('dispatch.thing.merge.strayNext')}</p>
      <div className={css.cRow}>{fix('nestedFix')}<button type="button" className={page.btn} disabled={held} onClick={() => onAgree({ stray: outcome.tip })}>{t('dispatch.thing.merge.leftGo')}</button>{failed}</div></>}
    {state === 'overlap' && <><p>{t('dispatch.thing.merge.overlapNext')}</p>
      {onParent && <div className={css.cRow}><button type="button" className={page.btn} onClick={onParent}>{t('dispatch.thing.merge.overlapGo')}</button></div>}</>}
    {state === 'secret' && <><p>{t('dispatch.thing.merge.secretNext')}</p>
      <div className={css.cRow}><button type="button" className={page.btn} disabled={held} onClick={() => onAgree({ secrets: true })}>{t('dispatch.thing.merge.secretGo')}</button></div></>}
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
    {outcome.state === 'together' && <ul className={css.mPaths} aria-label={t('dispatch.thing.merge.paths')}>{outcome.paths.map(path => <li key={path}>{path}</li>)}</ul>}
    {outcome.state === 'refused' && <>
      <pre tabIndex={0}>{outcome.detail}</pre>
      <div className={css.cRow}><button type="button" className={page.btn} disabled={fixing} onClick={onFix}>{t(fixing ? 'dispatch.changes.sending' : 'dispatch.changes.commit.fix')}</button>{fixError && <span className={css.cWhy} data-s="bad">{fixError}</span>}</div>
    </>}
  </div>
}

/** 写意见的小框：回车记下，Shift 加回车换行，Esc 取消。框里的字每次变都交给外面记着，这个框被挪走重画时从那里接着写。 */
export function NoteEditor({ initial, saved, blank = false, quiet = false, lost = false, label, placeholder, t, onType, onSave, onCancel }: {
  initial: string
  /** 已经记下的那句（新写的是空的）：清空再记下就是删掉它。 */
  saved: string
  /** 不写字也能记下。 */
  blank?: boolean
  /** 重开后自己放回来的：出现时不抢焦点。 */
  quiet?: boolean
  /** 框里的字没存上。 */
  lost?: boolean; label: string; placeholder?: string; t: WorkbenchText; onType: (text: string) => void; onSave: (text: string) => void; onCancel: () => void
}) {
  const [text, setText] = useState(initial), able = blank || text.trim() !== '' || saved !== ''
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { const input = box.current; if (!input || quiet) return; input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length) }, [])
  const keydown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法选词时的回车只是上屏，Esc 只是取消候选。
    if (isComposing(event)) return
    // 这一下 Esc 只收起编辑框，不让外面跟着退回群聊。
    if (isEscape(event)) { event.preventDefault(); event.stopPropagation(); onCancel() }
    else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (able) onSave(text) }
  }
  return <form className={css.editor} onSubmit={event => { event.preventDefault(); if (able) onSave(text) }}>
    <textarea ref={box} rows={2} aria-label={label} placeholder={placeholder ?? t('dispatch.changes.note.placeholder')} value={text} onChange={event => { setText(event.target.value); onType(event.target.value) }} onKeyDown={keydown} />
    <div><button type="submit" className={page.btn} data-solid="" disabled={!able}>{t('dispatch.changes.note.save')}</button>
      <button type="button" className={page.btn} data-quiet="" onClick={onCancel}>{t('dispatch.changes.note.cancel')}</button></div>
    {lost && <p className={css.lost} role="alert">{t('dispatch.notes.lost')}</p>}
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
const Diff = memo(function Diff({ path, text, failed, notes, draft, moved, lost, t, onEdit, onType, onSave, onRemove, onCancel, onRetry }: {
  path: string
  /** undefined 还没读到，null 后台说文件已经不在改动里。 */
  text: ChangeText | null | undefined
  /** 最近一次没读出来。 */
  failed: boolean; notes: readonly ChangeNote[]
  /** 这个文件上正在写的那条意见。 */
  draft: Draft | undefined; moved: boolean; /** 写着的字没存上。 */ lost: boolean; t: WorkbenchText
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
  const editor = draft && <div className={css.under}>{moved && <p className={css.dStale} role="status"><span>{t('dispatch.changes.draft.branch')}</span></p>}<NoteEditor initial={draft.text} saved={draft.note?.text ?? ''} quiet={draft.restored === true} lost={lost && draft.dirty} label={t('dispatch.changes.note.label')} t={t}
    onType={value => onType(draft, value)} onSave={value => onSave(draft, value)} onCancel={() => onCancel(draft.file)} /></div>
  const retry = failed && <p className={css.state} role="alert">{t('dispatch.changes.text.failed')}<button type="button" className={page.more} onClick={onRetry}>{t('dispatch.changes.retry')}</button></p>

  if (text === undefined) return failed ? retry : <p className={css.state} role="status">{t('dispatch.changes.text.loading')}</p>
  let index = 0
  return <>
    {retry}
    {(loose.length > 0 || editLoose) && <div className={css.loose}>
      {editLoose && <div data-draft="">
        {draft.line && <p className={css.dStale}><span>{text === null ? whereText(draft, t) : t('dispatch.changes.draft.stale')}</span><code title={draft.line.text}>{draft.line.text.trim()}</code></p>}
        {editor}
      </div>}
      {loose.map(note => editNote === note ? <div key={note.id}>{editor}</div>
        : <NoteCard key={note.id} note={note} quote t={t} onEdit={from => onEdit({ note }, from)} onRemove={() => onRemove(note.id)} />)}
    </div>}
    {text === null ? <p className={css.state}>{t('dispatch.changes.text.gone')}</p>
      : text.state === 'binary' || text.state === 'large' || text.state === 'repo' ? <p className={css.state}>{t(`dispatch.changes.text.${text.state}`)}</p>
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
