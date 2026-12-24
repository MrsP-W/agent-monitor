import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import type { DropLeft } from '../../shared/changes.ts'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText, openAsks, permitOptions, type BoardItem, type BoardSnapshot, type ContextUse, type DispatchBridge, type DispatchDetail, type DispatchRun, type EffectJob, type GroupChat, type GroupCompact, type GroupContext, type GroupFile, type GroupInfo, type GroupMessage, type GroupPermit, type GroupSpeaker, type GroupSay, type GroupsSnapshot, type GroupTokens } from '../../shared/dispatch.ts'
import { IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconCloseOutlineMedium, IconDeliverDocMedium } from '../primitives/icons/index.tsx'
import { AcceptancePlan } from './DispatchAcceptance.tsx'
import { DispatchAuto, resetAutoMemory } from './DispatchAuto.tsx'
import { changesLeft, DispatchChanges, forgetChanges, renameChanges, resetChangesMemory, takeChanges, type Elsewhere } from './DispatchChanges.tsx'
import type { Acceptance } from '../../shared/acceptance.ts'
import { charterPrefix, committeeFocus, projectBots } from '../../shared/committee.ts'
import { CommitteeProposal, CommitteeRow, CommitteeStrip, DispatchCommittee, openCase, resetCommitteeMemory, useCommittee } from './DispatchCommittee.tsx'
import { EffectView } from './DispatchEffect.tsx'
import { BoardViews, boardPanel, DayRecapView, DecisionsView, daysMemory, resetDaysMemory, type DaysTarget } from './DispatchDays.tsx'
import { Ava, DISPATCH_REFRESH_MS, Markdown, Results, StepAge, Tag, usePolled, usePolledEach, type Follow } from './DispatchParts.tsx'
import { LimitCard, LimitsForm } from './DispatchLimits.tsx'
import { DispatchPreview, forgetPreview, movePreview, previewLeft, previewUnsent, renamePreview, resetPreviewMemory } from './DispatchPreview.tsx'
import { waits } from '../../shared/project-head.ts'
import type { Filled, ProjectBridge, SavedLetter } from '../../shared/project.ts'
import { clearLetter, draftsChanged, draftsUnread, goWord, letterCleared, limitsUnread, onCleared, oweLetters, owedLetters, ProjectNotices, ProjectStrip, RegistryBack, resetProjectMemory, saveDraftsNow, takeOwed, useLifted, useProject, useSavedDrafts } from './DispatchProject.tsx'
import { DispatchProjectRoles } from './DispatchProjectRoles.tsx'
import { ReleaseLivePage, ReleasePlanPage } from './DispatchRelease.tsx'
import { resetRolesMemory } from './DispatchRoles.tsx'
import { StagePage } from './DispatchStage.tsx'
import { AskCard, DispatchThings, Picked, type HaltAsk, type Reveal, type ThingsProps } from './DispatchThings.tsx'
import { PaneSplit } from './PaneSplit.tsx'
import { fitGroups, GROUPS_INSET, readGroupsWidth, writeGroupsWidth } from './monitor/layout.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentKeys, agoText, askCounts, askKey, boardSections, clockText, contextLevel, countText, dayText, dispatchAgents, firstSentence, groupFamily, lastMoveAt, modelName, nativeAsks, plainSteps, projectLabel, rivalsIn, runNow, spanText, stalledMinutes, targetKey, thingLive, tokenSum, tokensText, thingTitle, type BoardRow, type BoardSection } from './monitor/dispatch-view.ts'
import { autoAlert } from './monitor/auto-view.ts'
import type { AsideSay } from './monitor/changes-view.ts'
import { aimNew, ANSWER_GUARD_MS, answerSettled, claim, EMPTY_DRAFT, freshWords, hear, holds, leftFor, locked, markIn, missingFiles, onlyProgress, ownOf, quotedIn, quoteInto, retargeted, retext, seenIn, sendLetter, tidy, undelivered, untouched, type Aim, type Answering, type Attached, type BoardRead, type Draft, type Letter, type Mark, type Pending, type Unsent } from './monitor/draft-view.ts'
import type { BoardMode } from './monitor/days-view.ts'
import type { MonitorSession } from './monitor/model.ts'
import { dismissedSnapshot, subscribeDismissed } from './monitor/dismissed.ts'
import { isHead } from './monitor/project-view.ts'
import { useNotes } from './monitor/notes.ts'
import { nativePoints } from './monitor/stuck.ts'
import { isEscape } from './monitor/keys.ts'
import css from './DispatchPage.module.css'
import things from './DispatchThings.module.css'

export { DISPATCH_REFRESH_MS }
/** 当前群的聊天多久取一次。 */
export const CHAT_REFRESH_MS = 2_000
const TOAST_MS = 6_000

export type Agent = Exclude<GroupSpeaker, 'me'>
/** 点开看细节的那件活；细节还没取到时先用消息里的名字。 */
export type Opened = { id: string; agent: Agent; title: string; /** 从「成效」点开的一整件活：标题跟着那一行，接着派过的写明共几次、合计多久。 */ job?: Pick<EffectJob, 'runs' | 'durationMs'> | undefined }
/** 页面底部的一句话提示；ok 是做成了的，不用报错的颜色。 */
type Toast = { text: string; id: number; ok?: true }
/** 过了显示时间的压缩结果不再画：离开页面期间到点的，回来时不闪一下。 */
const freshNote = (note: Compacted | undefined, now: number) => note && now - note.at < TOAST_MS ? note : undefined
/** 手动压缩刚出的结果，过几秒收起；prior 是点之前那次压缩的时间，用来认出新的那次读回来了没有。 */
export type Compacted = { kind: GroupCompact; at: number; prior?: number | undefined }
/** 一个群里关掉的顶部提示：不再提醒的那几个对话、关掉时列着的群外的活。有新的对话、新派的活才再出现。 */
export type Closed = { readonly rivals?: ReadonlySet<string>; readonly outside?: ReadonlySet<string> }
/** 权限询问最后怎么了：allowed 点了允许这一次；denied 没点允许（点了不允许，或直接打字）；void 询问失效，没有执行。 */
type PermitEnd = 'allowed' | 'denied' | 'void'
/** 每条权限询问的结果；还等着的也先按没允许算，画的时候只看已经不等的。 */
export function permitEnds(messages: readonly GroupMessage[]): ReadonlyMap<string, PermitEnd> {
  const ends = new Map<string, PermitEnd>(), allow = new Map<string, string>()
  for (const message of messages) {
    if (message.kind === 'ask' && message.permit) { ends.set(message.id, 'denied'); allow.set(message.id, message.options?.[0] ?? permitOptions[0]) }
    else if (message.expired !== undefined && ends.has(message.expired)) ends.set(message.expired, 'void')
    else if (message.from === 'me' && message.answer !== undefined && ends.get(message.answer) === 'denied' && sameText(message.text, allow.get(message.answer)!)) ends.set(message.answer, 'allowed')
  }
  return ends
}

/** 看改动、看效果里写的意见发给群里哪件事：打开时就定下，意见也记在它名下。'new' 是新的一件；刚发出去、还没读回来时是那句话的编号，群里记成别的编号时跟着换。at 是第几次打开。 */
type Whom = { readonly key: string; readonly task: string; readonly title?: string | undefined; readonly at: number
  /** 从「更多」进去的：别的事名下还有意见时，这里能去看。 */
  readonly more?: true | undefined }
/** 换页再回来还停在原处。「全部项目」停在哪个视图、小结的日子、决定记录的搜索词和成效的天数记在 DispatchDays 的 daysMemory。 */
const blank = () => ({
  /** 选中的群，没有就是「全部项目」。 */
  key: undefined as string | undefined, focused: undefined as number | undefined, view: 'chat' as 'list' | 'chat',
  /** 「群登记已换回上一份」看过了。 */
  restored: false,
  panel: 'chat' as 'chat' | 'projectRoles' | 'changes' | 'preview' | 'auto' | 'committee' | 'proposal' | 'stage' | 'release' | 'rollback' | 'live', whom: undefined as Whom | undefined, titles: new Map<string, string>(), opened: undefined as Opened | undefined,
  /** 正在另开一件事的群；刚合回或不要了、清单还没读回来的事。 */
  opening: new Set() as ReadonlySet<string>, ended: new Map() as ReadonlyMap<string, 'merged' | 'dropped'>,
  /** 每个群一份草稿；每段对话上一次是只看不改还是动手做。 */
  drafts: new Map() as ReadonlyMap<string, Draft>, looks: new Map() as ReadonlyMap<string, boolean>,
  /** 发出去还没读回来的；没送到、等他放回输入框的；正在回答的那一题。 */
  pending: [] as readonly Pending[], unsent: [] as readonly Unsent[], answering: undefined as Answering | undefined,
  compacting: new Set() as ReadonlySet<string>, compacted: new Map() as ReadonlyMap<string, Compacted>,
  /** 看改动、看效果里发的、不确定有没有送到的：没改过再发时沿用编号，已经送到的不会重复。 */
  asides: [] as readonly Aside[],
  /** 展开了哪些；滚到哪、从哪一块去看的改动或效果；每个群关掉了哪些提示。 */
  folds: new Set() as ReadonlySet<string>, places: new Map<string, { top: number; block?: string | undefined }>(), closed: new Map<string, Closed>(),
  /** 上次看到的聊天和总看板。 */
  chats: new Map<string, GroupChat>(), board: undefined as BoardSnapshot | null | undefined, boardRead: undefined as BoardRead | undefined,
})
interface Aside { readonly id: string; readonly key: string; readonly to: string | undefined; readonly text: string; readonly named: string; readonly files: string }
const memory = blank()
/** 取到的缩略图，换页、重画都不再取。 */
const thumbs = new Map<string, Promise<string | null>>()
/** 缩略图最多记这么多张，多了先丢最久没看的。 */
const THUMB_LIMIT = 200
/** 页面离开后回来的结果也要同步到正在显示的页面。 */
const watchers = new Set<() => void>()
const changed = () => { draftsChanged(memory.drafts); for (const sync of watchers) sync() }
/** 测试之间清掉记住的看法。 */
export function resetDispatchMemory() { Object.assign(memory, blank()); thumbs.clear(); resetAutoMemory(); resetRolesMemory(); resetChangesMemory(); resetPreviewMemory(); resetDaysMemory(); resetCommitteeMemory(); resetProjectMemory() }
/** 界面用的编号换成群里正式的：展开着的还展开，写给它的草稿跟着它。 */
function rename(names: ReadonlyMap<string, string>) {
  if (names.size === 0) return
  const real = (id: string) => { for (const [from, to] of names) if (id.endsWith(from)) return id.slice(0, -from.length) + to; return id }
  memory.folds = new Set([...memory.folds].map(real))
  const moved = (aim: Aim): Aim => names.has(aim.id) ? { ...aim, id: names.get(aim.id)!, ...(aim.task !== undefined && { task: names.get(aim.id)! }) } : aim
  memory.drafts = new Map([...memory.drafts].map(([root, draft]) => [root, { ...draft, aim: draft.aim && moved(draft.aim), left: draft.left?.map(moved) }]))
  for (const [from, to] of names) renameSide(from, to)
}
/** 看改动、看效果里记在 from 名下的，连同正开着的那一页，换到 to 名下。带 key 就只换那个群的（「new」每个群都有）。 */
function renameSide(from: string, to: string, key?: string) {
  renameChanges(from, to, key); renamePreview(from, to, key)
  memory.asides = memory.asides.map(one => one.to === from && (key === undefined || one.key === key) ? { ...one, to } : one)
  if (memory.titles.has(from)) memory.titles.set(to, memory.titles.get(from)!)
  if (memory.whom?.task === from && (key === undefined || memory.whom.key === key)) memory.whom = { ...memory.whom, task: to, title: memory.titles.get(to) }
}
let serial = 0
/** 这句话发出去了、群里还没读到。 */
export const onWay = (id: string) => memory.pending.some(item => item.id === id && item.heard === undefined)

export interface DispatchPageProps {
  bridge: DispatchBridge
  /** 进页面前已经取到的那一份，免得先闪一下空状态。 */
  initial?: GroupsSnapshot | null | undefined
  t: WorkbenchText
  /** 监控台看到的全部对话，用来提示「另有对话也在改这个项目」。 */
  sessions?: readonly MonitorSession[] | undefined
  /** 对话在监控台里显示的名字。 */
  titleOf?: ((session: MonitorSession) => string) | undefined
  /** 打开一段对话。 */
  onOpenSession?: ((session: MonitorSession) => void) | undefined
}

export const AGENTS = dispatchAgents
export const nameOf = (who: GroupSpeaker, t: WorkbenchText) => who === 'me' ? t('dispatch.me') : t(agentKeys[who])
/** 今天的只写几点几分，更早的带上日期。 */
export const stampText = (at: number, now: number, t: WorkbenchText) => { const day = dayText(at, now, t), clock = clockText(at); return day === clock ? clock : `${day} ${clock}` }
/** 给消息里的「@Codex」上那一家的颜色。用浏览器的文字高亮，不动 Markdown 画出来的节点；返回撤销的办法。 */
function markMentions(box: HTMLElement, t: WorkbenchText): () => void {
  if (typeof Highlight === 'undefined' || !CSS.highlights) return () => {}
  const added: [Highlight, Range][] = []
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? ''
    for (const agent of AGENTS) {
      const word = '@' + t(agentKeys[agent]), name = `dispatch-at-${agent}`
      for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
        const range = new Range()
        range.setStart(node, at); range.setEnd(node, at + word.length)
        let mark = CSS.highlights.get(name)
        if (!mark) CSS.highlights.set(name, mark = new Highlight())
        mark.add(range); added.push([mark, range])
      }
    }
  }
  return () => { for (const [mark, range] of added) mark.delete(range) }
}
const sameText = (a: string, b: string) => a.replace(/\s+/gu, ' ').trim() === b.replace(/\s+/gu, ' ').trim()
/** 只发了附件的话，在群清单和缩起的一行里写成「[图片]」「[文件] 名字」「[3 个附件]」。 */
const saidText = (message: Pick<GroupMessage, 'text' | 'files'>, t: WorkbenchText) => {
  const files = message.files ?? []
  if (message.text.trim() || files.length === 0) return message.text
  return files.length > 1 ? t('dispatch.file.many', { n: files.length }) : files[0]!.kind === 'image' ? t('dispatch.file.image') : t('dispatch.file.one', { name: files[0]!.name })
}
/** 群清单里的最后一句：监控台自己算出来的话写「监控台」，不挂在 Claude Code 名下；记下的要求写成「记下了：……」，不写是谁。 */
function lastLine(message: GroupMessage, t: WorkbenchText): { who?: { agent: string; name: string }; text: string } {
  if (message.kind === 'note') return { text: t('dispatch.note', { text: firstSentence(message.text) }) }
  const who = message.kind === 'status' ? { agent: 'monitor', name: t('dispatch.monitor') } : { agent: message.from, name: nameOf(message.from, t) }
  return { who, text: firstSentence(saidText(message, t)) }
}
const sizeText = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/u, '')} MB`
/** 说的话接在原有草稿后面：两边都是英文字母或数字才空一格，中文直接接上。 */
export const joinSpeech = (base: string, heard: string) => !heard ? base : !base || /\s$/u.test(base) || !/[A-Za-z0-9]$/u.test(base) || !/^[A-Za-z0-9]/u.test(heard) ? base + heard : `${base} ${heard}`
export const clipTime = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

/** 图片附件的缩略图：undefined 还在取，null 取不到。 */
function usePreview(bridge: DispatchBridge, id: string | undefined): string | null | undefined {
  const [shown, setShown] = useState<{ id: string | undefined; url: string | null }>()
  useEffect(() => {
    if (id === undefined) return
    let live = true, asked = thumbs.get(id)
    // 看过的挪到最后，超出上限时从最前面丢。
    if (asked) { thumbs.delete(id); thumbs.set(id, asked) }
    if (!asked) {
      asked = bridge.preview(id).catch(() => null)
      thumbs.set(id, asked)
      for (const old of thumbs.keys()) { if (thumbs.size <= THUMB_LIMIT) break; thumbs.delete(old) }
      // 取不到的不记，下次再画时重取。
      void asked.then(url => { if (url === null && thumbs.get(id) === asked) thumbs.delete(id) })
    }
    void asked.then(url => { if (live) setShown({ id, url }) })
    return () => { live = false }
  }, [bridge, id])
  return shown && shown.id === id ? shown.url : undefined
}

export function DispatchPage({ bridge, initial, t, sessions, titleOf, onOpenSession }: DispatchPageProps) {
  // 这一页自己取到过一次群清单，才算清单是新的。
  const [loaded, setLoaded] = useState(false)
  const readGroups = useCallback(() => bridge.groups().then(value => { setLoaded(true); return value }), [bridge])
  /** 现在有没有活在跑；窗口放在旁边时，有才定时取。 */
  const working = useRef(false)
  const follow = useMemo((): Follow | undefined => bridge.onGroupChanged && { on: listener => bridge.onGroupChanged!(listener), working: () => working.current }, [bridge])
  const [snapshot, refreshGroups] = usePolled(readGroups, DISPATCH_REFRESH_MS, initial, follow)
  // 页面离开后才回来的结果（存好的附件、没发出去的话）也要显示出来，所以都记在 memory 里，变了就重画。
  const [, redraw] = useState(0)
  useEffect(() => {
    const sync = () => redraw(n => n + 1)
    watchers.add(sync); sync()
    return () => { watchers.delete(sync) }
  }, [])
  const { ended, opening, drafts, looks, pending, unsent, answering, compacting, compacted, folds, whom } = memory
  const showImage = useCallback((image: string) => bridge.preview(image), [bridge])
  const projects = bridge.project
  /** 项目成立委员会：后台带了才有入口；「立项书」「岗位分工」只在它建的群里有。 */
  const committee = bridge.committee, council = useCommittee(committee)
  const hidden = snapshot?.hidden === true
  // 刚合回、刚说不要的事：清单读回来之前先按收尾了算，输入框和「看改动」马上收起。
  const groups = useMemo(() => (snapshot?.groups ?? []).map(group => { const end = group.thing && thingLive(group.thing) ? ended.get(group.key) : undefined; return end ? { ...group, busy: false, waiting: false, thing: { ...group.thing!, state: end } } : group }), [snapshot, ended]), focus = snapshot?.focus
  /** 左栏只列群；另开的事归在各自的群下面。 */
  const family = useMemo(() => groupFamily(groups), [groups])
  const [picked, setPicked] = useState(memory.key)
  const [view, setView] = useState(memory.view)
  const [panel, setPanel] = useState(memory.panel)
  const [opened, setOpened] = useState(memory.opened)
  const [sayError, setSayError] = useState<ThingsProps['error']>()
  const [confirm, setConfirm] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [haltAsk, setHaltAsk] = useState<HaltAsk>()
  const [halting, setHalting] = useState(false)
  const [dropAsk, setDropAsk] = useState<string>()
  /** 点了删，后台说副本里还有没进项目的：看过名单再点一次才真删。 */
  const [dropLeft, setDropLeft] = useState<DropLeft>()
  const [dropping, setDropping] = useState(false)
  const [toast, setToast] = useState<Toast>()
  const opener = useRef<HTMLElement | null>(null)
  const drawer = useRef<HTMLElement>(null)
  /** 刚建好的项目，等它出现在清单里就切过去。 */
  const wanted = useRef<string>()

  // 没选过群就停在「全部项目」。选的群不在了也回到「全部项目」：
  // 清单还是打开页面时带进来的旧数据、里面没有选过的群时，先不换，等新清单确认它真不在了再换，免得话发到别的群。
  const fresh = loaded
  const all = picked === undefined
  const info = all ? undefined : groups.find(group => group.key === picked)
  const key = info?.key
  /** 点开看改动、看效果的是另开的事时，它所在的群；页面一直按群画，它的事都在同一页。 */
  const root = info && groups.find(group => !group.thing && group.key === (info.thing?.parent ?? info.key))
  const live = (root && family.live.get(root.key)) ?? NO_THINGS, shut = (root && family.closed.get(root.key)) ?? NO_THINGS
  const lost = !all && !info && fresh
  const pickedNow = useRef(picked)
  pickedNow.current = picked
  useEffect(() => { if (!lost) memory.key = picked; memory.view = view; memory.panel = panel; memory.opened = opened }, [picked, lost, view, panel, opened])
  const [reveal, setReveal] = useState<Reveal>()
  /** 从看板、小结、决定记录跳到群里某条消息后，停在这个群期间取聊天一直带着它，再早的那条才不会在下一次取回来时又没了；换群或重新点进来就不带。 */
  const [upto, setUpto] = useState<Reveal>()
  const choose = useCallback((next: string | undefined) => { setPicked(next); setView('chat'); setPanel('chat'); setOpened(undefined); setConfirm(false); setHaltAsk(undefined); setDropAsk(undefined); setReveal(undefined); setUpto(undefined) }, [])
  /** 切过去并停在这段对话那一块上；key 是群的就停在最上面。 */
  const visit = useCallback((next: string) => { choose(next); setReveal({ key: next }) }, [choose])
  /** 「全部项目」停在哪个视图：换群、换页回来都还是它。 */
  const [mode, setModeNow] = useState(daysMemory.mode)
  const setMode = useCallback((next: BoardMode) => { daysMemory.mode = next; setModeNow(next) }, [])
  /** 从通知进委员会时换一个，让那一页按要看的立项重新打开。 */
  const [arrival, setArrival] = useState(0)
  useEffect(() => {
    const target = wanted.current
    // 点了委员会的通知，打开那一次立项；点了群的通知，切到发通知的那个群。
    if (focus && focus.at !== memory.focused && focus.key.startsWith(committeeFocus)) { memory.focused = focus.at; openCase(focus.key.slice(committeeFocus.length)); choose(undefined); setArrival(focus.at); setPanel('committee') }
    else if (focus && focus.at !== memory.focused && groups.some(group => group.key === focus.key)) { memory.focused = focus.at; visit(focus.key) }
    else if (target !== undefined && groups.some(group => group.key === target)) { wanted.current = undefined; choose(target) }
    // 通知里的那个群已经不在清单里：停在清单上，不打开别的群。
    else if (lost || (fresh && focus && focus.at !== memory.focused)) {
      if (focus) memory.focused = focus.at
      choose(undefined)
      setView('list')
    }
  }, [groups, choose, visit, focus, fresh, lost])

  // 总看板：和群清单一样的节奏取；没装派活脚本或取不到时当作空的。
  const readBoard = useCallback(async () => {
    const began = ++serial, value = await bridge.board()
    // 没读到的、比手上还早的，不拿来判断答完了没有。
    if (value && began > (memory.boardRead?.began ?? 0)) memory.boardRead = { began, asks: new Set(value.items.flatMap(item => item.kind === 'ask' && !isHead(item) && item.source.type === 'message' ? [askKey(item)] : [])) }
    return value
  }, [bridge])
  const [polled, refreshBoard] = usePolled(readBoard, DISPATCH_REFRESH_MS, undefined, follow)
  if (polled !== undefined) memory.board = polled
  // 换页回来先显示上次看到的。
  const board = polled ?? memory.board
  /** 刚点过选项的那几个问题（按 askKey 记，连是哪段对话一起）：今天的小结里也先藏起来。 */
  const [answeredAsks, setAnsweredAsks] = useState<ReadonlySet<string>>(new Set())
  const items = useMemo(() => board?.items ?? [], [board])
  const dismissed = useSyncExternalStore(subscribeDismissed, dismissedSnapshot)
  // 和总览、左栏用同一套口径，数字才对得上。
  // 原生待决定落在另开的事的副本里的，算到它所在的群名下。
  const natives = useMemo(() => sessions ? nativeAsks(nativePoints(sessions, {}, Date.now()), groups).map(ask => { const parent = groups.find(group => group.key === ask.project)?.thing?.parent; return parent === undefined ? ask : { ...ask, project: parent } }) : [], [sessions, groups, dismissed])
  const sections = useMemo(() => boardSections(items, natives), [items, natives])
  const asks = useMemo(() => askCounts(items), [items])

  /** 群里原来那段和没收尾的事一起定时取；收尾了的点开才取，取到一次就够。 */
  const wide = useMemo(() => root ? [root.key, ...live.map(item => item.key)] : [], [root, live]), old = shut.filter(item => folds.has(item.key) || item.key === key).map(item => item.key)
  const watched = useRef(wide)
  watched.current = wide
  /** 那段对话还有没读回来的话：先不能回答。聊天没在定时读的，收下之后总看板重新读过就算。 */
  const sending = useCallback((of: string) => memory.pending.some(item => item.key === of && (!item.sent || watched.current.includes(of) || (memory.boardRead?.began ?? 0) < item.sent)), [])
  const readChat = useCallback((of: string) => upto?.key === of && upto.id !== undefined ? bridge.chat(of, upto.id) : bridge.chat(of), [bridge, upto])
  /** 只跟着这个群和它没收尾的事。 */
  const followHere = useMemo((): Follow | undefined => follow && { ...follow, of: key => watched.current.includes(key) }, [follow])
  const [fetched, refreshChat] = usePolledEach(readChat, wide, old, CHAT_REFRESH_MS, followHere)
  // 切群时先显示上次看到的，新的到了再换。
  for (const [of, value] of fetched) if (value) memory.chats.set(of, value)
  const chats = useMemo(() => new Map([...wide, ...shut.map(item => item.key)].flatMap(of => { const known = memory.chats.get(of); return known ? [[of, known]] : [] })), [fetched, wide, shut])
  working.current = pending.length > 0 || groups.some(group => group.busy) || [...chats.values()].some(item => item.outside.some(run => run.state === 'running'))
  const unread = useMemo(() => new Set([...fetched].flatMap(([of, value]) => value === null && !memory.chats.has(of) ? [of] : [])), [fetched])
  const chat = key === undefined ? undefined : memory.chats.get(key)
  // 带着那条消息的 id 取回来的聊天里还是没有它（记录里已经找不到了）：不再等，说一声。
  useEffect(() => {
    const got = reveal && fetched.get(reveal.key)
    if (!got || reveal.id === undefined || upto?.id !== reveal.id || got.messages.some(message => message.id === reveal.id)) return
    setReveal(undefined)
    setToast({ text: t('dispatch.reveal.missing'), id: Date.now() })
  }, [fetched, reveal, upto, t])
  // 自己说的话在群里读回来了，就不再单独显示；另开的事第一句送不到了，原话留在那一块等他放回输入框。画出来之前就换好，不闪两份。
  useLayoutEffect(() => {
    const read = new Map([...fetched].flatMap(([of, value]) => value ? [[of, value] as const] : []))
    // 后台先记下、还没回「收下」的：先认出来，不画两份；写给它的草稿也跟着换到正式的那件。
    const early = hear(memory.pending, read, groups)
    if (early.pending !== memory.pending) { rename(early.names); memory.pending = early.pending; changed() }
    const { left, names } = claim(memory.pending, read)
    const lost = left.flatMap(item => { const why = item.draft && undelivered(item, groups.find(group => group.key === item.key), read.get(item.key)); return why ? [{ item, why }] : [] })
    if (left !== memory.pending || lost.length > 0) {
      rename(names)
      memory.pending = left.filter(item => !lost.some(one => one.item === item))
      memory.unsent = [...memory.unsent, ...lost.map(({ item, why }): Unsent => ({ id: item.id, root: item.root, key: item.key, why: t(`dispatch.unsent.${why}`),
        // 副本没建成的重新另开，建好了的接着发给它；附件已经交出去了，放回来时重新存一份。
        draft: { ...item.draft!, letter: undefined, files: item.draft!.files.map(({ file: _, ...file }) => ({ ...file, owner: '' })), aim: why === 'copy' ? item.draft!.aim : { id: item.key, key: item.key, title: groups.find(group => group.key === item.key)?.thing?.title ?? '', look: item.draft!.aim!.look, seen: [], unread: true } } }))]
      changed()
    }
    const now = memory.answering
    if (now && !now.done && answerSettled(now, wide.includes(now.key) ? read.get(now.key) : undefined, memory.boardRead)) {
      const done: Answering = { ...now, done: true }
      memory.answering = done
      changed()
      setTimeout(() => { if (memory.answering === done) { memory.answering = undefined; changed() } }, ANSWER_GUARD_MS)
    }
  })

  /** 看改动占着聊天的位置：这个群的文件夹是 Git 仓库才有；另开的事建好了、还没收尾时有。 */
  const canChanges = info?.thing ? info.thing.state === 'open' : chat?.repo === true
  const showChanges = panel === 'changes' && info !== undefined && canChanges
  /** 看效果占着聊天的位置：后台有这项能力才有；另开的事建好了、还没收尾时有。 */
  const canPreview = bridge.previews !== undefined && info !== undefined && (!info.thing || info.thing.state === 'open')
  const showPreview = panel === 'preview' && canPreview
  /** 自动开工占着聊天的位置：只有群有，另开的事没有。 */
  const showAuto = panel === 'auto' && info !== undefined && !info.thing
  const showCommittee = panel === 'committee' && committee !== undefined && council !== null
  const founding = root ? council?.cases.find(item => item.approved?.key === root.key && item.proposal) : undefined
  const showProposal = panel === 'proposal' && council != null && founding !== undefined
  /** 立项以后的事：后台有这项能力才读；看结果、上线清单这几页只有委员会立的项目才有。 */
  const [project, refreshProject] = useProject(projects, root?.key)
  useLifted(project, root?.key, useCallback(() => setSayError(now => now?.limit ? undefined : now), []))
  const projectPage = projects && project?.stage && founding && (panel === 'stage' || panel === 'release' || panel === 'rollback' || panel === 'live') ? panel : undefined
  /** 本项目的岗位分工：委员会立的项目才有，后台会改才出现入口。 */
  const setProjectBot = committee?.setProjectBot
  const showProjectRoles = panel === 'projectRoles' && council != null && founding !== undefined && setProjectBot !== undefined
  /** 换了面板后焦点落在哪。画面更新、子部件自己的事都做完再移，只移这一次。 */
  const landing = useRef<string | undefined>(undefined)
  const land = useCallback((selector: string) => { landing.current = selector }, [])
  useEffect(() => {
    const selector = landing.current
    if (!selector) return
    landing.current = undefined
    const spot = page.current?.querySelector<HTMLElement>(selector)
    spot?.focus({ preventScroll: true })
    // 带好字的说话框：光标放在最后，接着往下打。
    if (spot instanceof HTMLTextAreaElement) { spot.setSelectionRange(spot.value.length, spot.value.length); spot.scrollTop = spot.scrollHeight }
  })
  /** 从岗位分工回到群聊（按钮或 Esc）：键盘的位置回到「岗位分工」按钮上。 */
  const leaveProjectRoles = useCallback(() => { setPanel('chat'); land('[data-roles]') }, [land])
  /** 从看结果、上线清单这几页回到群聊：停在最上面，键盘的位置回到顶部那一条上，马上看得到现在到哪一步。 */
  const rootKey = root?.key
  const leavePage = useCallback(() => { if (rootKey !== undefined) memory.places.delete(rootKey); setPanel('chat'); land('[data-project-strip] button') }, [land, rootKey])
  /** 项目建好了：等群出现在清单里就切过去。 */
  const openBuilt = useCallback((built: string) => { wanted.current = built; refreshGroups() }, [refreshGroups])
  // 群页面开着时跟着群清单的节奏读它的自动开工规则：有需要他看、还没看过的结果，入口上带提醒圆点。
  const autoKey = root && panel === 'chat' ? root.key : undefined
  const readAuto = useMemo(() => autoKey === undefined ? undefined : () => bridge.rules(autoKey), [bridge, autoKey])
  const [autoRules] = usePolled(readAuto, DISPATCH_REFRESH_MS, undefined, followHere)

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(undefined), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])
  /** 改这个群的草稿；一个群只有一份。 */
  const setDraft = useCallback((group: string, change: (draft: Draft) => Draft) => {
    const next = new Map(memory.drafts), was = next.get(group) ?? EMPTY_DRAFT, draft = tidy(freshWords(change(was), was), was)
    if (draft) next.set(group, draft); else next.delete(group)
    memory.drafts = next
    changed()
  }, [])
  // 草稿停笔半秒存一次；重开后原样放回输入框，不获焦、不发出。没存上的群在说话框上一直写着。
  const unsaved = useSavedDrafts(projects, drafts, useCallback((saved: string, draft: Draft, files: readonly string[]) => {
    if (memory.drafts.has(saved)) return
    setDraft(saved, () => files.length > 0 ? { ...draft, again: files } : draft)
  }, [setDraft]))
  /** 看改动、看效果里没写完的，不等他点进去就放回来：「更多」里的条数、收尾后移过来的意见都要靠它。 */
  const returned = useNotes(projects)
  // 看结果时替他填的话，那一阶段通过后就不用了：他没改过的清掉（和自己清空一样，没看过的问题还算没看过），改过的留着、在输入框边上说一声。
  const step = project?.stage && (project.stage.state === 'closed' ? Infinity : project.stage.step)
  useEffect(() => {
    if (rootKey === undefined || step === undefined) return
    const draft = memory.drafts.get(rootKey)
    if (draft?.filled?.step !== undefined && draft.filled.step < step && untouched(draft)) setDraft(rootKey, now => ({ ...retext(now, ''), aim: now.aim && { ...now.aim, picked: undefined } }))
  }, [rootKey, step, drafts, setDraft])
  // 项目自己的事变了，左栏的数和群里的话跟着一起变，不等下一轮。
  useEffect(() => projects?.onChange(() => { refreshBoard(); refreshGroups(); refreshChat() }), [projects, refreshBoard, refreshChat, refreshGroups])
  const setPending = useCallback((change: (list: readonly Pending[]) => readonly Pending[]) => { memory.pending = change(memory.pending); changed() }, [])
  const setFold = useCallback((id: string, open: boolean) => { const next = new Set(memory.folds); if (open) next.add(id); else next.delete(id); memory.folds = next; changed() }, [])
  const alert = useCallback((group: string, text: string) => setSayError({ key: group, text }), [])
  /** 拖进来、粘贴、点回形针选的文件都走这里：先排进待发，存好了换成正式的附件。aim 是这时说给谁，草稿还空着就用它定住。 */
  const attach = useCallback((group: string, list: readonly File[], aim: Aim) => {
    const draft = memory.drafts.get(group) ?? EMPTY_DRAFT
    if (list.length === 0 || draft.moving) return
    const fixed = holds(draft) && draft.aim ? draft.aim : aim, owner = fixed.key
    const taken = list.slice(0, Math.max(0, maxGroupFiles - draft.files.length))
    if (taken.length < list.length) alert(group, t('dispatch.attach.tooMany', { max: maxGroupFiles }))
    const max = maxGroupFileBytes / 1024 / 1024
    for (const raw of taken) {
      const name = raw.name || t('dispatch.file.image')
      if (raw.size > maxGroupFileBytes) { alert(group, t('dispatch.attach.tooBig', { name, max })); continue }
      const local = `local:${++serial}`
      setDraft(group, now => ({ ...now, aim: fixed, files: [...now.files, { local, name, size: raw.size, image: raw.type.startsWith('image/'), raw, owner }] }))
      void bridge.attach(owner, raw).catch(() => 'failed' as const).then(result => {
        // 存的时候已经去掉了，就不再放回来，存下的那份也删掉。
        if (!memory.drafts.get(group)?.files.some(item => item.local === local)) { if (typeof result !== 'string') void bridge.discard(owner, result.id).catch(() => false); return }
        if (typeof result === 'string') {
          setDraft(group, now => ({ ...now, files: now.files.filter(item => item.local !== local) }))
          alert(group, t(result === 'too-big' ? 'dispatch.attach.tooBig' : 'dispatch.attach.failed', { name, max }))
          return
        }
        setDraft(group, now => ({ ...now, files: now.files.map(item => item.local === local ? { ...item, name: result.name, size: result.size, image: result.kind === 'image', file: result } : item) }))
      })
    }
  }, [alert, bridge, setDraft, t])
  /** 让这些附件都存在 owner 那段对话名下，缺的重新存；有一个没存上就把新存的删掉，当没换过。 */
  const rehome = useCallback(async (files: readonly Attached[], owner: string): Promise<readonly Attached[] | undefined> => {
    const saved = await Promise.all(files.map(async item => {
      if (item.file && item.owner === owner) return item
      const file = await bridge.attach(owner, item.raw).catch(() => 'failed' as const)
      return typeof file === 'string' ? undefined : { ...item, owner, file }
    }))
    if (saved.every(item => item !== undefined)) return saved
    for (const [index, item] of saved.entries()) if (item && item !== files[index]) void bridge.discard(owner, item.file!.id).catch(() => false)
    return undefined
  }, [bridge])
  /** 换说给谁：字留在原处，上一次没发成的提示收走，它说的是原来那个对象。附件要换一段对话存时，新的全部存好才删旧的。录音、存附件的时候不换。 */
  const retarget = useCallback(async (group: string, aim: Aim) => {
    const draft = memory.drafts.get(group) ?? EMPTY_DRAFT
    if (locked(draft)) return
    setSayError(now => now?.sent && now.key === group ? undefined : now)
    if (draft.files.every(item => item.owner === aim.key)) { setDraft(group, now => ({ ...now, aim, left: leftFor(now, aim) })); return }
    setDraft(group, now => ({ ...now, moving: true }))
    const files = await rehome(draft.files, aim.key)
    setDraft(group, now => files ? { ...retargeted(now, aim, files), left: leftFor(now, aim) } : { ...now, moving: false })
    if (!files) { alert(group, t('dispatch.attach.moveFailed')); return }
    for (const item of draft.files) void bridge.discard(item.owner, item.file!.id).catch(() => false)
  }, [alert, bridge, rehome, setDraft, t])
  /** 去掉待发的附件，已经存下的那份一起删。 */
  const unattach = useCallback((group: string, local: string) => {
    const draft = memory.drafts.get(group), item = draft?.files.find(file => file.local === local)
    if (!item || draft?.moving) return
    setDraft(group, now => ({ ...now, files: now.files.filter(file => file.local !== local) }))
    if (item.file) void bridge.discard(item.owner, item.file.id).catch(() => false)
  }, [bridge, setDraft])
  /** 一个回答交出去了：等它读回来才放开下一题；没交成马上放开。 */
  const answered = useCallback((mine: Answering, ok: boolean) => {
    memory.answering = ok ? { ...mine, sent: ++serial } : undefined
    if (ok) setAnsweredAsks(now => new Set(now).add(askKey({ project: mine.key, source: { id: mine.id } })))
    changed()
  }, [])
  /** 把一句话交出去：先按发出去了画，没交成就撤掉；taken 在后台收下、还没读回来时叫一次。带了题号的，和点选项一样一次只回一题。 */
  const post = useCallback(async (item: Omit<Pending, 'at' | 'sent' | 'known'>, call: () => Promise<{ state: string; key?: string }>, taken?: () => void) => {
    const mine: Answering | undefined = item.answer === undefined ? undefined : { key: item.key, id: item.answer }
    if (mine) memory.answering = mine
    const { id } = item
    setPending(list => [...list, { ...item, key: item.first ? id : item.key, at: Date.now(), sent: 0, known: new Set(memory.chats.get(item.key)?.messages.map(message => message.id)) }])
    // 通道自己断了：后台可能已经收下，再发时要沿用这个编号。
    const result = await call().catch(() => ({ state: 'failed', unsure: true }) as { state: string; key?: string; unsure?: true })
    if (result.state === 'ok') {
      // 另开的事有了正式的 key。
      if (result.key !== undefined) rename(new Map([[id, result.key]]))
      taken?.()
      setPending(list => list.map(one => one.id === id ? { ...one, sent: ++serial, key: result.key ?? one.key } : one))
      refreshChat(); refreshGroups(); refreshBoard()
    } else {
      setPending(list => list.filter(one => one.id !== id))
      // 提示里说的那张卡要马上看得到。
      if (result.state === 'limit') refreshProject()
    }
    if (mine) answered(mine, result.state === 'ok')
    return { state: result.state, unsure: 'unsure' in result }
  }, [answered, refreshBoard, refreshChat, refreshGroups, refreshProject, setPending])
  /** 把这个群的草稿发给定好的那件事；to 是说话框核对过的，能不能发只在那里（checkSend）定，这里只挡住没读回来就连着点的。发送途中新写的、新选的都不动；没发成而输入框已经有了别的，就单独留着。 */
  const say = useCallback(async (group: string, aim: Aim, to: Mark) => {
    const draft = memory.drafts.get(group) ?? EMPTY_DRAFT, text = draft.text.trim(), first = aim.id === '' && aim.apart === true
    if (locked(draft) || memory.pending.some(item => item.id === aim.id) || (!text && (first || draft.files.length === 0)) || text.length > maxGroupText || (first && memory.opening.has(group))) return
    const answer = onlyProgress(draft, aim, memory.chats.get(aim.key)) ? undefined : to.ask
    if (answer !== undefined && (memory.answering || sending(aim.key))) return
    const files = draft.files.map(item => item.file!), ids = files.length > 0 ? files.map(file => file.id) : undefined, kept: Draft = { ...retext(draft, text), aim: aim.here ? aim : draft.aim ?? aim }, own = ownOf(draft), id = draft.letter ?? crypto.randomUUID()
    memory.looks = new Map(memory.looks).set(aim.key, aim.look)
    setSayError(undefined)
    // 从「没发出去」放回来的那几份：这句送到了才清，没送到还欠着。
    const owed = takeOwed(group)
    setDraft(group, () => EMPTY_DRAFT)
    const sent = { id, key: aim.key, root: group, text, ...(files.length > 0 && { files }), ...(aim.look && { look: true as const }), ...(owed.length > 0 && { olds: owed }) }
    const busy = (on: boolean) => { const next = new Set(memory.opening); if (on) next.add(group); else next.delete(group); memory.opening = next; changed() }
    if (first) busy(true)
    const { state, unsure } = first ? await post({ ...sent, first, draft: kept }, () => bridge.openThing(group, text, ids, aim.look, own, id))
      : await post({ ...sent, answer, task: to.task }, async () => ({ state: await sendLetter(bridge, { id, key: aim.key, to, text, files, look: aim.look, own: own === undefined ? 'all' : { text: own } }) }))
    if (first) busy(false)
    if (state === 'ok') { for (const one of owed) clearLetter(projects, group, one); return }
    // 答题的那句后台不存，也没有编号可以沿用。
    const unkept = to.ask !== undefined, lost: Draft = { ...kept, letter: unsure && !unkept ? id : undefined }
    const olds = unkept ? owed : owed.filter(one => one !== id), now = memory.drafts.get(group)
    const why = t((first ? `dispatch.thing.open.${state}` : `dispatch.say.${state}`) as 'dispatch.say.failed')
    if (now) { memory.unsent = [...memory.unsent, { id, root: group, draft: lost, why: (state in listedWhy ? t(listedWhy[state as keyof typeof listedWhy]) : why) + (unkept && projects ? t('dispatch.unsent.unkept') : ''), ...(olds.length > 0 && { olds }), ...(unkept && { unkept }) }]; changed(); return }
    // 后台存着这句：草稿存上以后才能清，中间断电也不会丢。
    setDraft(group, () => lost)
    oweLetters(group, unkept ? olds : [id, ...olds])
    saveDraftsNow()
    setSayError({ key: group, text: why, sent: true, ...(state === 'no-repo' && { here: true as const }), ...(state === 'limit' && { limit: true as const }) })
  }, [bridge, post, projects, sending, setDraft, t])
  /** 从「看改动」「看效果」发的意见、让他们修：named 是他亲手写的话（点名派活只看它）；to 是打开时定下的那件，另开的事按发之前现读的来。不动输入框里的草稿，没发出去的原因交回那一页自己写。 */
  const sendAside = useCallback(async (group: GroupInfo, raw: string, files: readonly GroupFile[], named: string, to: string | undefined): Promise<AsideSay | undefined> => {
    const text = raw.trim(), key = group.key
    if ((!text && files.length === 0) || text.length > maxGroupText) return undefined
    // 群里有事等他定时，自己打的字会被后台当成对那道题的回答，等授权的也会作废：发之前现读一次，有就不发。
    const latest = await bridge.chat(key).catch(() => null)
    if (!latest) return 'failed'
    if (openAsks(latest.messages).size > 0) { refreshChat(); refreshGroups(); return 'held' }
    // 另开的事也指明是哪一件：读完到发出之间才来的题不会被它答掉。
    // 记在刚发出去、还没读回来的那件名下的，等它在群里了再发。
    if (memory.pending.some(item => item.id === to)) return 'failed'
    const mark = group.thing ? markIn(latest) : to === undefined ? undefined : { task: to }
    if (!mark) return 'failed'
    const root = group.thing?.parent ?? key, ids = files.map(file => file.id).join('\n'), names = files.map(file => file.name).join('\n')
    // 重开以后这里不记得了，照后台存着的那份认。
    const unsureId = memory.asides.find(one => one.key === key && one.to === to && one.text === text && one.named === named && one.files === ids)?.id
      ?? project?.letters.find(one => one.unsure && !letterCleared(one.id) && one.key === key && (group.thing !== undefined || one.task === to) && one.text === text && one.named === named && (one.files ?? []).join('\n') === names)?.id
    const id = unsureId ?? crypto.randomUUID(), letter: Letter = { id, key, to: mark, text, files, look: false, own: { text: named } }
    const { state, unsure } = await post({ id, key, root, text, task: mark.task, ...(files.length > 0 && { files }) }, async () => ({ state: await sendLetter(bridge, letter) }),
      // 新的一件成立了：记在「新的一件」名下的跟着它走，不带进再下一件。
      mark.task === 'new' && to !== undefined ? () => { memory.titles.set(id, thingTitle(text)); renameSide(to, id, key) } : undefined)
    memory.asides = memory.asides.filter(one => one.id !== id)
    // 没收下的意见还留在那一页，后台存的那份就不用了；不确定的留着，重开后让他看一眼，再发成了一起清。
    if (unsure) memory.asides = [...memory.asides, { id, key, to, text, named, files: ids }]
    else if (state !== 'ok' || unsureId !== undefined) clearLetter(projects, root, id)
    return state as GroupSay
  }, [bridge, post, project, projects, refreshChat, refreshGroups])
  /** 手动压缩：压的时候和压完的那句话都按群记，切群、换页再回来不串。 */
  const compact = useCallback(async (group: string) => {
    if (memory.compacting.has(group)) return
    const prior = memory.chats.get(group)?.context?.last?.at
    const notes = new Map(memory.compacted)
    notes.delete(group)
    memory.compacting = new Set(memory.compacting).add(group); memory.compacted = notes
    changed()
    const kind = await bridge.compact(group).catch(() => 'failed' as const)
    const left = new Set(memory.compacting)
    left.delete(group)
    memory.compacting = left; memory.compacted = new Map(memory.compacted).set(group, { kind, at: Date.now(), prior })
    changed()
    if (kind === 'ok') { refreshChat(); refreshGroups() }
  }, [bridge, refreshChat, refreshGroups])
  // 压缩结果的那句话显示几秒就收起；在别的群、别的页时到点的，回来也不再显示。
  useEffect(() => {
    if (compacted.size === 0) return
    const prune = () => {
      const kept = new Map([...memory.compacted].filter(([, note]) => Date.now() - note.at < TOAST_MS))
      if (kept.size !== memory.compacted.size) { memory.compacted = kept; changed() }
    }
    const timer = setTimeout(prune, Math.max(0, Math.min(...[...compacted.values()].map(note => note.at)) + TOAST_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [compacted])
  const openFile = useCallback((id: string) => {
    void bridge.openFile(id).catch(() => false).then(ok => { if (!ok) setToast({ text: t('dispatch.file.openFailed'), id: Date.now() }) })
  }, [bridge, t])

  const openResult = useCallback((group: string, message: string, index: number) => {
    void bridge.openResult(group, message, index).catch(() => false).then(ok => { if (!ok) setToast({ text: t('dispatch.result.openFailed'), id: Date.now() }) })
  }, [bridge, t])

  /** 点拍板的选项、允许一步，群里和总看板都走这里：一次只回一题，读回来之前别的都点不动。 */
  const answer = useCallback(async (of: string, id: string, option: string) => {
    if (memory.answering || sending(of)) return
    const mine: Answering = { key: of, id, option }
    memory.answering = mine
    changed()
    const result = await sendLetter(bridge, { key: of, to: { ask: id }, text: option, files: [], look: 'asked', own: 'all' }).catch(() => 'failed' as const)
    answered(mine, result === 'ok')
    if (result !== 'ok') { setToast({ text: t(`dispatch.say.${result}`), id: Date.now() }); return }
    refreshBoard(); refreshGroups(); refreshChat()
  }, [answered, bridge, refreshBoard, refreshChat, refreshGroups, sending, t])

  const closeDrawer = useCallback(() => {
    setOpened(undefined); setConfirm(false)
    const target = opener.current
    opener.current = null
    if (target?.isConnected) target.focus({ preventScroll: true })
  }, [])
  const open = useCallback((next: Opened, event: { currentTarget: HTMLElement }) => {
    opener.current = event.currentTarget
    setConfirm(false)
    // 再点一次同一件就收起。
    setOpened(now => now?.id === next.id ? undefined : next)
  }, [])
  /** 项目状态等他的那一行：去那个群的最上面，那里写着是什么事、点哪里。 */
  const openHead = ({ project: of }: BoardItem) => {
    if (!hasGroup(of)) { choose(undefined); setView('list'); return }
    memory.places.delete(of)
    visit(of)
    land('[data-project-strip] button, [data-limit-card] button')
  }
  /** 总看板、每日小结、决定记录、成效上点一条：派活看细节，群消息切到那个群并滚到那条。 */
  const openItem = (item: DaysTarget, event: { currentTarget: HTMLElement }) => {
    const to = targetKey(item)
    if (!hasGroup(to)) { choose(undefined); setView('list'); return }
    if (item.source.type === 'run') { open({ id: item.source.id, agent: item.from, title: item.text, job: item.job }, event); return }
    choose(to)
    setReveal({ key: to, id: item.source.id })
    setUpto({ key: to, id: item.source.id })
  }
  useEffect(() => { if (opened) drawer.current?.focus({ preventScroll: true }) }, [opened?.id])
  // Esc 一层一层关：先收起两种停下确认，再关滑出栏。
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (!isEscape(event) || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (haltAsk) setHaltAsk(undefined)
      else if (dropAsk) setDropAsk(undefined)
      else if (confirm) setConfirm(false)
      else if (opened) closeDrawer()
      else if (showProjectRoles) leaveProjectRoles()
      else if (projectPage) leavePage()
      else if (showChanges || showPreview || showAuto || showProposal) setPanel('chat')
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [haltAsk, dropAsk, confirm, opened, closeDrawer, showChanges, showPreview, showAuto, showProposal, projectPage, leavePage, showProjectRoles, leaveProjectRoles])

  const stop = async () => {
    if (!opened || stopping) return
    setStopping(true)
    const result = await bridge.stop(opened.id).catch(() => 'failed' as const)
    setStopping(false)
    if (result === 'failed') { setToast({ text: t([...chats.values()].some(item => item.runs.some(run => run.id === opened.id)) ? 'dispatch.stopFailed' : 'dispatch.stopFailedOne'), id: Date.now() }); return }
    setConfirm(false); refreshChat(); refreshGroups(); refreshBoard()
  }
  const halt = async () => {
    if (!haltAsk || halting) return
    setHalting(true)
    const ok = (await Promise.all(haltAsk.keys.map(of => bridge.halt(of).catch(() => false)))).every(Boolean)
    setHalting(false)
    if (!ok) { setToast({ text: t('dispatch.haltFailed'), id: Date.now() }); return }
    setHaltAsk(undefined); refreshChat(); refreshGroups(); refreshBoard()
  }
  /** 记下一件事已经收尾，清单读回来之前页面先按这个画。 */
  const markEnded = useCallback((thing: string, how: 'merged' | 'dropped') => { memory.ended = new Map(memory.ended).set(thing, how); changed() }, [])
  /** 正在按他说的「不要了」删的那件：它的意见一起丢，不移到项目里。 */
  const discarding = useRef<string>()
  // 不是他点「不要了」收尾的（自动开工收掉旧副本、合回了项目）：「看效果」里没发的意见移到项目自己的「看效果」里，「看改动」里的说的是副本里的那几行，移不过去，拼成一段放到项目说话框上面。
  useEffect(() => {
    for (const { key, thing } of groups) if ((thing?.state === 'merged' || thing?.state === 'dropped') && key !== discarding.current) {
      const n = movePreview(key, thing.parent, bridge)
      const says = n > 0 ? [t('dispatch.preview.moved', { title: thing.title, n })] : [], taken = takeChanges(key, t)
      if (taken) {
        const root = groups.find(group => group.key === thing.parent), id = crypto.randomUUID()
        // 存着的那份等放回去的字存上了、发成了，或他说不要了，才删。
        onCleared(id, () => forgetChanges(key))
        memory.unsent = [...memory.unsent, { id, root: thing.parent, moved: key, why: t('dispatch.changes.movedHere', { title: thing.title, n: taken.n }), draft: { text: taken.text, files: [], aside: true, quoted: taken.quoted, aim: aimNew(thing.parent, root?.busy === true || root?.waiting === true, memory.looks.get(thing.parent) ?? root?.look === true, undefined, []) } }]
        says.push(t('dispatch.changes.moved', { title: thing.title, n: taken.n }))
        changed()
      }
      if (says.length > 0) setToast({ text: says.join(''), id: Date.now(), ok: true })
    }
  }, [groups, bridge, t, returned])
  /** 不要这件事了：确认过才到这里。删好了收进下面按天的记录里。 */
  const drop = async (of: string) => {
    const thing = groups.find(group => group.key === of)?.thing
    if (!thing || dropping) return
    setDropping(true)
    discarding.current = of
    const result = await (dropLeft ? bridge.dropThing(of, dropLeft.mark) : bridge.dropThing(of)).catch(() => false)
    const ok = result === true
    if (ok) {
      forgetPreview(of, bridge); forgetChanges(of)
      // 没送到的原话不跟着副本删：移到说话框上面，放回去就是重新开一件。
      memory.unsent = memory.unsent.map(({ key: at, ...item }) => at === undefined ? item : at === of ? { ...item, draft: { ...item.draft, letter: undefined, aim: aimNew(item.root, true, item.draft.aim!.look, undefined, item.draft.aim!.seen) } } : { ...item, key: at })
    }
    discarding.current = undefined
    setDropping(false)
    setDropLeft(typeof result === 'object' ? result : undefined)
    if (typeof result === 'object') return
    if (!ok) { setToast({ text: t(result === 'folder-missing' ? 'dispatch.thing.dropFolderMissing' : 'dispatch.thing.dropFailed'), id: Date.now() }); return }
    markEnded(of, 'dropped')
    setDropAsk(undefined)
    // 等的时候进了它的「看改动」「看效果」：回到群里，不接着打开整个项目的。
    if (pickedNow.current === of) choose(thing.parent)
    setToast({ text: t('dispatch.thing.dropDone', { title: thing.title }), id: Date.now(), ok: true })
    refreshGroups(); refreshBoard()
  }
  /** 一件事合回了项目：它只剩记录可看，还停在它的改动上就回到群里它那一行，写着合到了哪。 */
  const merged = useCallback((thing: string, title: string, branch?: string, check?: 'passed' | 'skipped', project?: string) => {
    markEnded(thing, 'merged')
    // 委员会立的项目，合回后核对过的结果作废：停在最上面那一条。
    if (pickedNow.current === thing) visit(check && project !== undefined ? project : thing)
    const done = check ? `project.check.${check}` as const : 'dispatch.thing.mergeDone' as const
    setToast({ text: branch ? t(`${done}At`, { title, branch }) : t(done, { title }), id: Date.now(), ok: true })
    refreshGroups(); refreshBoard(); refreshChat()
  }, [markEnded, refreshBoard, refreshChat, refreshGroups, visit, t])
  // 群清单的宽度可以拖，记住上次拖到的；双击回到默认。
  const page = useRef<HTMLDivElement>(null)
  const [pageWidth, setPageWidth] = useState(0)
  const [width, setWidth] = useState(readGroupsWidth)
  useLayoutEffect(() => {
    const box = page.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setPageWidth(box.clientWidth))
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  const fit = fitGroups(width, pageWidth)
  const resize = (next: number | undefined) => { const value = next === undefined ? undefined : Math.round(Math.min(fit.max, Math.max(fit.min, next))); setWidth(value); writeGroupsWidth(value) }

  const now = Date.now()
  /** 还没有委员会立的项目。 */
  const registry = snapshot?.registry
  const noProjects = snapshot !== undefined && council !== undefined && family.roots.length === 0 && registry !== 'broken' && registry !== 'unreadable'
  const hasGroup = (project: string) => groups.some(group => group.key === project)
  /** 这个群每件事名下还没发的意见、改好了等他看的，各几条；带 only 就只看那一件。 */
  const elsewhere = (of: string, kind: typeof panel, only?: string): Elsewhere[] => {
    const group = groups.find(item => item.key === of), read = memory.chats.get(of)
    return (kind === 'changes' ? changesLeft(of) : group ? previewLeft(group, read) : []).filter(item => only === undefined || item.id === only)
      .map(item => ({ ...item, title: item.id === 'new' ? t('dispatch.sayTo.new') : firstSentence(read?.tasks.find(task => task.id === item.id)?.goal ?? memory.titles.get(item.id) ?? t('dispatch.block.early'), 20) }))
  }
  /** 整页打开看改动、看效果、自动开工；记下从哪一块去的：回来停在那里，意见也记给它、发给它。从别处进来就给群里还没做完的最近一件，都做完了是新的一件。 */
  const openPanel = (of: string, to: 'changes' | 'preview' | 'auto', from?: { readonly id: string; readonly task?: string | undefined; readonly title?: string | undefined }) => {
    const group = groups.find(item => item.key === of), rootKey = group?.thing?.parent ?? of, read = memory.chats.get(of), newest = read?.tasks[0]
    // 不知道现在是哪件事，写的意见就没处记：读到了再进。
    if (to !== 'auto' && group && !group.thing && !read) { setToast({ text: t(unread.has(of) ? 'dispatch.group.unread' : 'dispatch.group.loading'), id: Date.now() }); return }
    choose(of)
    if (from) memory.places.set(rootKey, { top: memory.places.get(rootKey)?.top ?? 0, block: from.id })
    // 最近一件做完了，它名下还有没发的意见、或有改好了等他看的，仍旧进它那一份。
    // 它名下没有、「新的一件」名下还有没发的，接着写那一份。
    const left = (id: string) => elsewhere(of, to, id).length > 0, own = newest && left(newest.id)
    const at = from?.task !== undefined ? { id: from.task, title: from.title } : newest && (own || (newest.state !== 'done' && !left('new'))) ? { id: newest.id, title: newest.goal } : undefined
    if (at?.title !== undefined) memory.titles.set(at.id, at.title)
    memory.whom = group?.thing ? undefined : { key: of, task: at?.id ?? 'new', title: at?.title, at: ++serial, ...(!from && { more: true as const }) }
    setPanel(to)
  }
  /** 在这一页里换到同一个项目的另一份：这次从哪件事进来的一直记着，换回项目时还是它。 */
  const crossPanel = (of: string, to: 'changes' | 'preview') => {
    const root = groups.find(item => item.key === of)?.thing?.parent ?? of
    if (memory.whom?.key !== root) { openPanel(of, to); return }
    choose(of); setPanel(to)
  }
  const sideTo = whom && whom.key === key ? whom : undefined
  const others = sideTo?.more ? elsewhere(sideTo.key, panel).filter(item => item.id !== sideTo.task) : undefined
  const goElse = (id: string) => { if (sideTo) { memory.whom = { ...sideTo, task: id, title: id === 'new' ? undefined : others?.find(item => item.id === id)?.title, at: ++serial }; changed() } }
  const sideNote = sideTo && (sideTo.title !== undefined ? t('dispatch.panel.to', { title: sideTo.title }) : t('dispatch.panel.toNew'))
  /** 把一段话放进这个群的说话框，由他自己发。to 是说给哪件：另开的事，或这一阶段那件；look 是只看不改。框里他自己写着话就先不放；还是上次替他填的原样就换掉。 */
  const putInBox = (filled: Filled, to?: GroupInfo | 'stage', look = false) => {
    if (!root) return
    const now = memory.drafts.get(root.key) ?? EMPTY_DRAFT
    if (holds(now) && !untouched(now)) { setToast({ text: t('dispatch.accept.hold'), id: Date.now() }); return }
    const task = to === 'stage' ? project?.stage?.task : undefined, title = chats.get(root.key)?.tasks.find(item => item.id === task)?.goal
    const aim: Aim | undefined = task !== undefined ? { id: task, key: root.key, task, ...(title !== undefined && { title }), look, seen: [], picked: true } : to !== 'stage' && to?.thing ? { id: to.key, key: to.key, title: to.thing.title, look, seen: [], unread: true, picked: true } : undefined
    setDraft(root.key, () => ({ ...quoteInto(EMPTY_DRAFT, filled.text), filled, ...(look && { look }), ...(aim && { aim }) }))
    if (to) choose(root.key); else setPanel('chat')
    land('textarea')
  }
  /** 上次关掉时没送到的话，和这次没送到的放在一起。放回去照当时说给谁、是不是只看不改来，不发；已经放回去、还没存上的不再列。 */
  const owed = root && owedLetters(root.key), letters = root && project ? project.letters.filter(({ id }) => !letterCleared(id) && !owed?.has(id) && ![...unsent, ...pending].some(item => item.id === id || item.olds?.includes(id))).map((letter): Unsent =>
    ({ id: letter.id, root: root.key, draft: letterDraft(root.key, letter, letter.key === root.key ? chats.get(root.key)?.tasks.find(task => task.id === letter.task)?.goal : groups.find(group => group.key === letter.key)?.thing?.title), why: t(letter.unsure ? 'project.letter.unsure' : 'project.letter.why'), ...(letter.files?.length && { again: letter.files }) })) : []
  const lostOf = (id: string) => memory.unsent.find(item => item.id === id) ?? letters.find(item => item.id === id)
  /** 这一句在后台存着的那几份。 */
  const kept = ({ id, olds = [], unkept }: Unsent) => unkept ? olds : [id, ...olds]
  /** 没送到的一句放回输入框；输入框里有东西时不放。附件先重新存好再放，没存上就当没放过；等的时候新写的字都留着。 */
  const putBack = async (id: string) => {
    const item = lostOf(id)
    if (!item || holds(memory.drafts.get(item.root) ?? EMPTY_DRAFT)) return
    // 原来说给另开的一件、它已经收尾：附件存到群里，对象由他重新选。
    const was = item.draft.aim, thing = groups.find(group => group.key === was?.key)?.thing, aim = was && thing && !thingLive(thing) ? { ...was, key: item.root } : was
    setSayError(undefined)
    if (item.draft.files.length > 0) setDraft(item.root, now => ({ ...now, moving: true }))
    const files = item.draft.files.length > 0 ? await rehome(item.draft.files, aim!.key) : []
    if (files) memory.unsent = memory.unsent.filter(one => one !== item)
    setDraft(item.root, now => files ? { ...item.draft, files, aim, text: [item.draft.text, now.text].filter(Boolean).join('\n'), again: [...now.again ?? [], ...item.draft.again ?? [], ...item.again ?? []], ...(now.text && { letter: undefined }) } : { ...now, moving: false })
    if (!files) { setToast({ text: t('dispatch.unsent.failed'), id: Date.now() }); return }
    // 草稿存上了，存着的那一份才能清。
    oweLetters(item.root, kept(item))
    saveDraftsNow()
  }
  /** 没送到的话他说不要了：只删这一句。 */
  const dropLost = (id: string) => {
    const item = lostOf(id)
    memory.unsent = memory.unsent.filter(one => one !== item)
    if (item) for (const one of kept(item)) clearLetter(projects, item.root, one)
    changed()
  }
  /** 说话框上的提示：上一次没做成的原因；写着的字没存上、附件要重新放时接着说一声，存上了、放好了自己收走。 */
  const errorFor = (of: string): ThingsProps['error'] => {
    const said = sayError?.key === of ? sayError : undefined, draft = drafts.get(of), files = draft ? missingFiles(draft) : []
    const more = (!draft?.text ? '' : draftsUnread() ? t('project.draft.unread') : unsaved.has(of) ? t('project.draft.unsaved') : '') + (files.length > 0 ? t('project.files.again', { names: files.join('、') }) : '')
    return more ? { ...said, key: of, text: `${said?.text ?? ''}${more}` } : said
  }
  const notices = projects && root && project && <ProjectNotices root={root.key} snapshot={project} bridge={projects} t={t} now={now} />
  const quiet = () => { setOpened(undefined); setConfirm(false); setHaltAsk(undefined); setDropAsk(undefined) }
  const toCommittee = () => { quiet(); setPanel('committee'); setView('chat') }
  /** 从空状态点「前往立项」：按钮跟着那一屏没了，键盘的位置放到委员会的标题上。 */
  const goFound = () => { toCommittee(); land('[data-committee] h2') }
  // 恢复备份的几秒里、恢复到一半停住时，群、立项和看板都还读不到：只写明在做什么，不画点不动的。
  if (registry === 'restoring' || registry === 'halted') return <section className={css.dispatch} data-monitor-region="dispatch" data-view="chat" aria-label={t('dispatch.title')}>
    <div ref={page} className={css.page} data-only=""><div className={css.chat}><div className={css.board}>
      <div className={css.hint} role={registry === 'halted' ? 'alert' : 'status'}><h3>{t(`dispatch.registry.${registry}`)}</h3><p>{t(`dispatch.registry.${registry}Why`)}</p></div></div></div></div>
  </section>
  return <section className={css.dispatch} data-monitor-region="dispatch" data-view={(info || all) && view === 'chat' ? 'chat' : 'list'} aria-label={t('dispatch.title')}>
    <div ref={page} className={css.page} style={pageWidth > 0 ? { '--groups': `${fit.value}px` } as CSSProperties : undefined}>
      <nav className={css.groups} data-none={noProjects ? '' : undefined} aria-label={t('dispatch.groups')}>
        <div className={css.gHead}><h2>{t('dispatch.groups')}</h2></div>
        <ul><li><BoardRowButton sections={sections} loading={board === undefined} current={all && !showCommittee} t={t} onClick={() => choose(undefined)} /></li>
          {committee && council !== null && <li data-committee=""><CommitteeRow snapshot={council} current={showCommittee} t={t} onClick={toCommittee} /></li>}
          {/* 刚发出、后台还没收下的话也算在干活；没送到就跟着撤掉。 */}
          {family.roots.map(group => <li key={group.key}><GroupRow group={pending.some(item => item.root === group.key && (!item.sent || wide.includes(item.key))) ? { ...group, busy: true } : group} asks={asks.get(group.key) ?? 0} current={group.key === (root?.key ?? key) && !showCommittee} now={now} t={t} onClick={() => choose(group.key)} /></li>)}</ul>
        {noProjects && <p className={css.gNone}>{t('dispatch.noProjects.list')}</p>}
      </nav>
      {pageWidth > 0 && <PaneSplit pane="groups" axis="x" label={t('resize.groups')} fit={fit} style={{ left: GROUPS_INSET + fit.value }} onResize={resize} onReset={() => resize(undefined)} />}
      {showCommittee ? <DispatchCommittee key={arrival} bridge={committee} voice={bridge} snapshot={council ?? undefined} t={t} now={now} hasGroup={hasGroup} onBack={() => setView('list')} onOpenGroup={openBuilt} />
        : showProjectRoles ? <DispatchProjectRoles key={founding.id} name={founding.approved?.name ?? founding.proposal?.title ?? ''} bots={projectBots(founding)} models={council.models} t={t}
          off={council.members.filter(member => member.off).map(member => member.agent)} onChange={(kind, choice) => setProjectBot(founding.id, kind, choice)} onBack={leaveProjectRoles} />
        : projectPage && projects && root && project && founding ? (projectPage === 'stage'
          ? <StagePage key={`${root.key}\nstage`} root={root.key} item={founding} snapshot={project} bridge={projects} t={t} now={now} loadImage={showImage} onBack={leavePage} onQuote={filled => putInBox(filled, 'stage')} onThing={key => openPanel(key, 'changes')}
            onChanges={chats.get(root.key)?.repo ? () => openPanel(root.key, 'changes') : undefined} onPreview={bridge.previews ? () => openPanel(root.key, 'preview') : undefined}
            onPassed={says => { leavePage(); setToast({ text: says, id: Date.now(), ok: true }); refreshChat(); refreshGroups() }} />
          : projectPage === 'live' ? <ReleaseLivePage key={`${root.key}\nlive`} root={root.key} snapshot={project} bridge={projects} t={t} now={now} onBack={leavePage} onPage={setPanel} onQuote={text => putInBox({ text, ...(project.stage && { step: project.stage.step }) }, 'stage', true)} onRefresh={refreshProject} />
          : <ReleasePlanPage key={`${root.key}\n${projectPage}`} root={root.key} kind={projectPage} snapshot={project} bridge={projects} t={t} now={now} onBack={leavePage} onLive={() => setPanel('live')} onQuote={text => putInBox({ text, ...(project.stage && { step: project.stage.step }) }, 'stage')} onRefresh={refreshProject} />)
        : showProposal ? <CommitteeProposal key={founding.id} item={founding} models={council.models} t={t} now={now} onBack={() => setPanel('chat')} />
        : info && showChanges ? <DispatchChanges key={`${info.key}\n${sideTo?.at ?? ''}`} group={info} from={sideTo?.task} title={sideTo?.title} others={others} onOther={goElse} chat={chat} bridge={bridge} t={t} now={now} whom={sideNote} onSend={(text, named) => sendAside(info, text, [], named, sideTo?.task)} onBack={() => setPanel('chat')}
          previewUnsent={() => previewUnsent(info.key)} thing={info.thing} onMerged={(branch, check) => merged(info.key, info.thing?.title ?? '', branch, check, project?.stage && root?.key)}
          check={projects && root && { root: root.key, bridge: projects, snapshot: project, onQuote: (text, lead) => putInBox({ text }, lead ? root : info) }} onParent={() => { if (info.thing) crossPanel(info.thing.parent, 'changes') }}
          onAcceptance={task => { setPanel('chat'); setReveal({ key: info.key, accept: task }) }} />
        : info && root && bridge.previews && showPreview ? <DispatchPreview key={`${info.key}\n${sideTo?.at ?? ''}`} group={info} from={sideTo?.task} others={others} onOther={goElse} places={[root, ...live.filter(item => item.thing?.state === 'open')]} chat={chat} previews={bridge.previews} bridge={bridge} t={t} now={now}
          whom={sideNote} onPlace={next => crossPanel(next, 'preview')} onSend={(text, named, files = []) => sendAside(info, text, files, named, sideTo?.task)} onBack={() => setPanel('chat')} onAlert={text => setToast({ text, id: Date.now() })} />
        : info && showAuto ? <DispatchAuto key={info.key} group={info} bridge={bridge} t={t} now={now} thingOf={thing => groups.find(group => group.key === thing)?.thing} onThing={(thing, changes) => { if (changes) openPanel(thing, 'changes'); else visit(thing) }} onBack={() => setPanel('chat')} />
        : info && root ? <DispatchThings key={root.key} root={root} live={live} closed={shut} chats={chats} unread={unread} pending={seenIn(pending, chats)} now={now} t={t} bridge={bridge} openId={opened?.id}
          folds={folds} onFold={setFold} strip={council && founding && projects && project?.stage ? <><ProjectStrip key={root.key} root={root.key} item={founding} models={council.models} snapshot={project} bridge={projects} t={t} now={now} onProposal={() => { quiet(); setPanel('proposal') }} onRoles={setProjectBot && (() => { quiet(); setPanel('projectRoles') })}
            onPage={next => { quiet(); setToast(undefined); setPanel(next) }} onThing={thing => { refreshGroups(); setReveal({ key: thing }) }} />{notices}</>
            : <>{council && founding && (project?.missed ? <p className={css.noStage} role="status">{t(project.away ? 'project.away' : 'project.missed')}</p> : <CommitteeStrip item={founding} models={council.models} t={t} onOpen={() => { quiet(); setPanel('proposal') }} onRoles={setProjectBot && (() => { quiet(); setPanel('projectRoles') })} />)}{notices}</>}
          projects={projects !== undefined} missed={project?.missed === true} asking={project && !project.missed ? waits(project).length : items.filter(item => isHead(item) && item.project === root.key).length} step={step}
          above={projects && project?.limits.hit && <LimitCard root={root.key} limits={project.limits} go={goWord(project, t)} bridge={projects} t={t} onStale={refreshProject} />} limits={projects && project && <LimitsForm root={root.key} limits={project.limits} unread={limitsUnread(project)} bridge={projects} t={t} />}
          rivals={sessions ? rivalsIn(sessions, [root, ...live.filter(item => item.thing?.state === 'open')], now) : NONE} titleOf={titleOf ?? (session => session.title)} onOpenSession={onOpenSession}
          hidden={memory.closed.get(root.key) ?? NOTHING} onHide={change => { memory.closed.set(root.key, { ...memory.closed.get(root.key), ...change }); redraw(n => n + 1) }}
          draft={drafts.get(root.key) ?? EMPTY_DRAFT} looks={looks} unsent={letters.length > 0 ? [...unsent, ...letters] : unsent} opening={opening.has(root.key)} error={errorFor(root.key)} answering={answering}
          onDraft={change => setDraft(root.key, change)} onTyped={() => setSayError(undefined)} onAim={aim => void retarget(root.key, aim)} onAttach={(list, aim) => attach(root.key, list, aim)} onUnattach={local => unattach(root.key, local)} onAlert={text => alert(root.key, text)}
          onSay={(aim, to) => void say(root.key, aim, to)} onPutBack={id => void putBack(id)} onDropLost={projects && dropLost} onAnswer={(of, id, option) => void answer(of, id, option)}
          onOpen={open} onOpenFile={openFile} onOpenResult={openResult} compacting={compacting} compacted={of => freshNote(compacted.get(of), now)} onCompact={of => void compact(of)}
          haltAsk={haltAsk} halting={halting} onHaltAsk={ask => { setDropAsk(undefined); setHaltAsk(ask) }} onHalt={() => void halt()} dropAsk={dropAsk} dropLeft={dropLeft} dropping={dropping} onDropAsk={of => { setHaltAsk(undefined); setDropLeft(undefined); setDropAsk(of) }} onDrop={of => void drop(of)}
          onPanel={openPanel} autoAlert={autoAlert(root.key, autoRules)} onBack={() => setView('list')} place={memory.places.get(root.key)} onPlace={top => { memory.places.set(root.key, { top }) }} reveal={reveal} onReveal={setReveal} onRevealed={() => setReveal(undefined)}
          onJudge={bridge.judge ? async (of, task, criterion, verdict) => { const ok = await bridge.judge!(of, task, criterion, verdict).catch(() => false); refreshChat(); return ok } : undefined} />
        : all ? <Board sections={sections} loading={board === undefined} noGroups={noProjects} hidden={hidden} lost={council?.lost ?? 0} folder={snapshot?.folder ?? ''} projects={projects} registry={registry === 'restored' && memory.restored ? undefined : registry} onRestored={() => { memory.restored = true; changed() }} onCommittee={committee && council ? goFound : undefined}
          groupName={project => groups.find(group => group.key === project)?.name} titleOf={titleOf ?? (session => session.title)}
          now={now} t={t} openId={opened?.id} answering={answering} sending={sending} folds={folds} onFold={setFold} onAnswer={(item, option) => void answer(targetKey(item), item.source.id, option)} onOpenItem={(item, event) => isHead(item) ? openHead(item) : openItem(item, event)}
          onOpenSession={onOpenSession} onBack={() => setView('list')} mode={mode} onMode={setMode}>
          {mode === 'days' ? <DayRecapView bridge={bridge} t={t} now={now} natives={natives} answered={answeredAsks} hasGroup={hasGroup} groupName={project => groups.find(group => group.key === project)?.name} titleOf={titleOf ?? (session => session.title)}
            openId={opened?.id} onOpen={openItem} onOpenSession={onOpenSession} onOpenResult={openResult} />
            : mode === 'decisions' ? <DecisionsView bridge={bridge} t={t} now={now} hasGroup={hasGroup} onOpen={openItem} />
            : mode === 'effect' ? <EffectView bridge={bridge} t={t} openId={opened?.id} onOpen={openItem} /> : null}</Board>
        : <div className={css.chat} data-blank="" />}
    </div>
    {opened && <Drawer key={opened.id} ref_={drawer} opened={opened} live={[...chats.values()].flatMap(item => [...item.runs, ...item.outside]).find(run => run.id === opened.id)} bridge={bridge} follow={follow} t={t} now={now} confirm={confirm} stopping={stopping}
      onConfirm={setConfirm} onStop={() => void stop()} onClose={closeDrawer} />}
    {toast && <p key={toast.id} className={css.toast} data-ok={toast.ok ? '' : undefined} role={toast.ok ? 'status' : 'alert'}>{toast.text}</p>}
  </section>
}

/** 上次没送到的一句放回去的样子：说给当时那件，只看不改照旧；那以后来的题他还没看过。另开的事也沿用编号：副本可能已经建好了，换了编号会再开一件。 */
function letterDraft(root: string, { id, key, text, task, look: only, apart, named, unsure }: SavedLetter, title: string | undefined): Draft {
  const look = only === true
  const aim: Aim | undefined = apart || task === 'new' ? aimNew(root, apart === true, look, true, []) : key === root && task === undefined ? undefined
    : { id: key === root ? task! : key, key, look, seen: [], picked: true, ...(title !== undefined && { title }), ...(task !== undefined ? { task } : { unread: true as const }) }
  return { text, files: [], aim, ...(look && { look }), ...(named !== undefined && { aside: true as const, quoted: quotedIn(text, named) }), ...((unsure || apart) && { letter: id }) }
}
/** 单独列出来的那句，字已经不在输入框里：说「还在框里」「再点发送」的几种换成这几句。 */
const listedWhy = { limit: 'dispatch.unsent.limit', 'not-installed': 'dispatch.unsent.not-installed', 'signed-out': 'dispatch.unsent.signed-out', failed: 'dispatch.unsent.again' } as const
const NONE: readonly MonitorSession[] = []
const NOTHING: Closed = {}
const NO_THINGS: readonly GroupInfo[] = []
export function Busy() { return <span className={css.busy} aria-hidden="true"><i /><i /><i /></span> }
function Src({ agent, t }: { agent: Agent; t: WorkbenchText }) {
  return <span className={css.src} data-agent={agent}><b>{t(agentKeys[agent])}</b></span>
}

/** 群名旁的数字：有几件等你，没答的问题和项目状态里等你定的都算。 */
function AskCount({ n, t }: { n: number; t: WorkbenchText }) {
  return n > 0 ? <span className={css.count} role="img" aria-label={t('dispatch.group.asks', { n })}>{n}</span> : null
}

function GroupRow({ group, asks, current, now, t, onClick }: { group: GroupInfo; asks: number; current: boolean; now: number; t: WorkbenchText; onClick: () => void }) {
  const last = group.last && lastLine(group.last, t)
  return <button type="button" className={css.group} aria-current={current ? 'true' : undefined} title={group.name} onClick={onClick}>
    <span className={css.gAva} aria-hidden="true">{Array.from(group.name.trim())[0]?.toUpperCase() ?? ''}</span>
    <span className={css.gName}><strong>{group.name}</strong><AskCount n={asks} t={t} /></span><time>{group.last ? dayText(group.last.at, now, t) : ''}</time>
    <span className={css.gLast}>{last ? <>{last.who && <b data-agent={last.who.agent}>{last.who.name}</b>}{last.text}</> : t('dispatch.groupEmpty')}</span>
    {/* 总看板还没数出这个群的问题时，先按群清单的标记提示。 */}
    {group.waiting && asks === 0 ? <Tag s="ask">{t('dispatch.groupWaiting')}</Tag> : group.busy && <span className={css.gRun}><Busy />{t('dispatch.groupBusy')}</span>}
  </button>
}

/** 群清单最上面的「全部项目」：一句话说清有几件等你、几件卡住、几件在推进、几件是你点停的。 */
function BoardRowButton({ sections, loading, current, t, onClick }: { sections: readonly BoardSection[]; loading: boolean; current: boolean; t: WorkbenchText; onClick: () => void }) {
  const count = (kind: BoardSection['kind']) => sections.find(section => section.kind === kind)?.rows.length ?? 0
  const ask = count('ask'), blocked = count('blocked'), running = count('running'), stopped = count('stopped')
  const line = [ask && t('dispatch.board.summaryAsk', { ask }), blocked && t('dispatch.board.summaryBlocked', { blocked }), running && t('dispatch.board.summaryRun', { running }), stopped && t('dispatch.board.summaryStopped', { stopped })].filter(Boolean).join(' · ') || t(loading ? 'dispatch.board.loading' : 'dispatch.board.idle')
  return <button type="button" className={css.group} data-all="" aria-current={current ? 'true' : undefined} onClick={onClick}>
    <span className={css.gAva} aria-hidden="true">全</span>
    <span className={css.gName}><strong>{t('dispatch.board')}</strong><AskCount n={ask} t={t} /></span><time />
    <span className={css.gLast}>{line}</span>
  </button>
}

/** 总看板：标题栏切四个视图。「现在」分几段，空的不显示，等你拍板的直接给选项，其余点一下去看细节或那条群消息；每日小结和决定记录在 DispatchDays，成效在 DispatchEffect。 */
function Board({ sections, loading, noGroups, hidden, lost, folder, projects, registry, onRestored, onCommittee, groupName, titleOf, now, t, openId, answering, sending, folds, onFold, onAnswer, onOpenItem, onOpenSession, onBack, mode, onMode, children }: {
  sections: readonly BoardSection[]; loading: boolean; noGroups: boolean
  /** 有原来的群因为不是委员会立的而不再显示。 */ hidden: boolean
  /** 有几份立项记录读不出来、认不出是哪个项目。 */ lost: number
  /** 群登记坏过：已换回上一份的说一声，看过能收起；没有上一份的写明怎么办，folder 是登记所在的文件夹。 */ registry: GroupsSnapshot['registry']; folder: string; onRestored: () => void
  /** 能从备份取回群登记；后台没有这项能力时不给。 */ projects: ProjectBridge | undefined
  /** 去项目成立委员会；没有委员会时不给。 */ onCommittee: (() => void) | undefined
  groupName: (project: string) => string | undefined; titleOf: (session: MonitorSession) => string
  now: number; t: WorkbenchText; openId: string | undefined; answering: Answering | undefined
  /** 那段对话还有没读回来的话：先不能回答。 */
  sending: (key: string) => boolean; folds: ReadonlySet<string>; onFold: (id: string, open: boolean) => void
  onAnswer: (item: BoardItem, option: string) => void; onOpenItem: (item: BoardItem, event: { currentTarget: HTMLElement }) => void
  onOpenSession: ((session: MonitorSession) => void) | undefined; onBack: () => void
  /** 停在哪个视图；不是「现在」时下面画 children。 */
  mode: BoardMode; onMode: (mode: BoardMode) => void; children?: ReactNode
}) {
  const row = (entry: BoardRow) => {
    if (entry.type === 'native') {
      const { session, project } = entry.ask
      const title = titleOf(session) || t('dispatch.rival.untitled'), text = `${title}：${entry.ask.text}`
      const name = (project !== undefined && groupName(project)) || t('dispatch.board.other')
      return <article className={css.bItem} data-kind="ask" data-agent={session.agent}>
        <button type="button" className={css.bMain} aria-label={t('dispatch.board.openSession', { text })} disabled={!onOpenSession} onClick={() => onOpenSession?.(session)}>
          <Ava who={session.agent} small t={t} />
          <span className={css.bTop}><b className={css.bProj}>{name}</b><span className={css.bWho}>{t(agentKeys[session.agent])}</span><time>{agoText(entry.at, now, t)}</time></span>
          <span className={css.bText}>{text}</span>
        </button>
      </article>
    }
    const { item } = entry, head = isHead(item)
    const asked = `board-${item.id}`, off = answering !== undefined || sending(targetKey(item)), picked = answering?.id === item.source.id && !answering.done ? answering.option : undefined
    const from = projectLabel(item)
    const label = item.source.type === 'run' ? t('dispatch.board.openRun', { text: item.text }) : head ? t('project.board.open', { project: from, text: item.text }) : t('dispatch.board.openMessage', { project: from, text: item.text })
    return <article className={css.bItem} data-kind={item.kind} data-agent={head ? 'monitor' : item.from}>
      <button type="button" className={css.bMain} aria-label={label} aria-pressed={item.source.type === 'run' ? openId === item.source.id : undefined} onClick={event => onOpenItem(item, event)}>
        {/* 监控台自己算出来的，不挂在哪一家名下。 */}
        {head ? <span className={css.ava} data-agent="monitor" data-small="" style={{ fontSize: 12 }} aria-hidden="true">{t('dispatch.monitorShort')}</span> : <Ava who={item.from} small t={t} />}
        <span className={css.bTop}><b className={css.bProj}>{from}</b><span className={css.bWho}>{head ? t('dispatch.monitor') : t(agentKeys[item.from])}</span>
          {item.outside && <span className={css.bOut}>{t('dispatch.board.outside')}</span>}<time>{agoText(item.at, now, t)}</time></span>
        {(item.kind !== 'ask' || head) && <span className={css.bText}>{item.text}</span>}
      </button>
      {/* 能在这里直接回答的，问题、选项和背景要和群里一字不差地写全。 */}
      {item.kind === 'ask' && !head && !item.permit && <div className={`${things.card} ${css.bCard}`}><AskCard ask={{ id: item.source.id, text: item.text, options: item.options }} labelOf={option => t('dispatch.board.answer', { project: from, option })}
        asLook={item.look ? true : undefined} marked={false} off={off} picked={picked} folds={folds} onFold={onFold} t={t} onPick={option => onAnswer(item, option)} /></div>}
      {/* 权限询问：要放行的那一步原文也要在这里看全，不能只给按钮。 */}
      {item.kind === 'ask' && item.permit && <><div id={asked} className={css.bAsk}><p className={css.pSay}>{item.text}</p></div><div className={css.bPermit}><PermitAsk permit={item.permit} options={item.options?.length ? item.options : permitOptions} id={asked} disabled={off} t={t}
        labelOf={option => t('dispatch.board.answer', { project: from, option })} note={t('dispatch.permit.onceBoard')} onPick={option => onAnswer(item, option)} /><Picked option={picked} t={t} /></div></>}
    </article>
  }
  return <section className={css.chat} data-board="" aria-label={t('dispatch.board')}>
    <header className={css.cHead}>
      <button type="button" className={css.back} aria-label={t('dispatch.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.board')}</h2>
      <BoardViews mode={mode} t={t} onMode={onMode} />
    </header>
    {registry === 'restored' && <div className={css.rival} role="note"><p>{t('dispatch.registry.restored')}</p>
      <button type="button" className={css.x} aria-label={t('dispatch.registry.close')} title={t('dispatch.registry.close')} onClick={onRestored}><IconCloseOutlineMedium size={10} /></button></div>}
    {mode !== 'now' ? children : <div className={css.board} {...boardPanel('now')}>
      {registry === 'broken' || registry === 'unreadable' ? <div className={css.hint} role="alert"><h3>{t('dispatch.registry.broken')}</h3><p>{t(registry === 'broken' ? 'dispatch.registry.why' : 'dispatch.registry.whyUnreadable')}</p><p>{t('dispatch.registry.find', { folder })}</p>{registry === 'broken' && projects && <RegistryBack bridge={projects} t={t} now={now} />}</div>
        : sections.length > 0 ? sections.map(section => <section key={section.kind} className={css.bSec} data-kind={section.kind} aria-label={t(`dispatch.board.${section.kind}`)}>
        <h3>{t(`dispatch.board.${section.kind}`)}<span>{section.rows.length}</span></h3>
        <ul>{section.rows.map(entry => <li key={entry.id}>{row(entry)}</li>)}</ul>
      </section>)
        : noGroups ? <div className={css.hint} data-empty=""><h3>{t('dispatch.noProjects')}</h3><p>{t('dispatch.noProjects.why')}{hidden && t('dispatch.noProjects.kept')}</p>{lost > 0 && <p>{t('dispatch.committee.lost', { n: lost })}</p>}
          {onCommittee && <div><button type="button" className={css.btn} data-solid="" onClick={onCommittee}>{t('dispatch.noProjects.go')}</button></div>}</div>
        : <div className={css.hint}><p>{t(loading ? 'dispatch.board.loading' : 'dispatch.board.empty')}</p></div>}
    </div>}
  </section>
}

/** 群头下面的提示：别的对话也在改这个项目。只列前两个，标题点了打开那段对话；右上角能关掉。 */
export function Rivals({ rivals, titleOf, onOpen, onClose, now, t }: { rivals: readonly MonitorSession[]; titleOf: (session: MonitorSession) => string; onOpen: ((session: MonitorSession) => void) | undefined
  /** 关掉：这几个对话不再提醒。 */
  onClose: () => void; now: number; t: WorkbenchText }) {
  const one = rivals.length === 1, first = rivals[0]!
  const title = (session: MonitorSession) => {
    const name = titleOf(session) || t('dispatch.rival.untitled')
    return onOpen ? <button type="button" key={session.id} title={t('dispatch.rival.open', { title: name })} onClick={() => onOpen(session)}>{name}</button> : <b key={session.id}>{name}</b>
  }
  const ago = now - lastMoveAt(first)
  return <div className={css.rival} role="note"><p>
    {one ? t('dispatch.rival.one', { agent: t(agentKeys[first.agent]) }) : t('dispatch.rival.many', { n: rivals.length })}
    {rivals.slice(0, 2).map((session, index) => <span key={session.id}>{index > 0 && '、'}「{title(session)}」</span>)}
    {rivals.length > 2 && t('dispatch.rival.more')}
    {one ? t('dispatch.rival.when', { text: t('dispatch.lastMove', { text: ago < 60_000 ? t('dispatch.just') : t('dispatch.ago', { span: spanText(ago, t) }) }) }) : '。'}
    {t(one ? 'dispatch.rival.tail' : 'dispatch.rival.tailMany')}
  </p><button type="button" className={css.x} aria-label={t('dispatch.rival.close')} title={t('dispatch.rival.close')} onClick={onClose}><IconCloseOutlineMedium size={10} /></button></div>
}

/** 「36.3万 / 15万」；没设上限或读不到上限时只写已用多少。 */
const useText = (use: Pick<ContextUse, 'used' | 'limit'>) => use.limit ? `${countText(use.used)} / ${countText(use.limit)}` : countText(use.used)

/** 一件活的上下文用量：快到或超过上限时换提醒色；压缩过就写次数。Codex、Antigravity 的活不能手动压缩。 */
function RunUse({ use, bare, t }: { use: ContextUse; bare?: boolean; t: WorkbenchText }) {
  const level = contextLevel(use), text = bare ? useText(use) : t(use.limit ? 'dispatch.context.use' : 'dispatch.context.useOnly', { used: countText(use.used), limit: countText(use.limit ?? 0) })
  return <>
    <span className={css.use} data-level={level}>{text}{level && <span className={css.hidden}>{t(`dispatch.context.${level}`, { text: '' })}</span>}</span>
    {use.compactions !== undefined && use.compactions > 0 && <span>{t('dispatch.context.compactions', { n: use.compactions })}</span>}
  </>
}

/** 群头上 Claude Code 那段对话的用量和「压缩」。停在用量上（鼠标或键盘）说清这个数是什么、最近一次压缩。 */
export function GroupUse({ context, compacting, compacted, working, now, t, onCompact }: {
  context: GroupContext; compacting: boolean; compacted: Compacted | undefined
  /** Claude Code 正在说话或动手，这时不能压。 */
  working: boolean; now: number; t: WorkbenchText; onCompact: () => void
}) {
  const tip = useId()
  const level = contextLevel(context), last = context.last
  const used = countText(context.used), limit = context.limit > 0 ? countText(context.limit) : undefined
  const plain = t(limit ? 'dispatch.context.use' : 'dispatch.context.useOnly', { used, limit })
  const squeezing = compacting || context.compacting === true
  // 刚压完：新的那次读回来之前先只说压缩好了。
  const short = compacted?.kind === 'ok' ? t('dispatch.compact.ok') : undefined
  const done = short === undefined ? undefined : last && last.at !== compacted?.prior ? t('dispatch.compact.done', { before: countText(last.before), after: countText(last.after) }) : short
  const off = squeezing || working
  return <span className={css.ctx}>
    <span className={css.ctxUse} data-level={level} tabIndex={0} role="group" aria-label={level ? t(`dispatch.context.${level}`, { text: plain }) : plain} aria-describedby={tip}>
      {done ? done === short ? <span>{done}</span> : <><span className={css.ctxDone}>{done}</span><span className={css.ctxDoneShort} aria-hidden="true">{short}</span></> : <><span className={css.ctxWord}>{t('dispatch.context.word')}</span><b>{used}</b>{limit && <span className={css.ctxMax}>/ {limit}</span>}</>}
      {limit && <i className={css.ctxBar} aria-hidden="true"><i style={{ width: `${Math.min(100, Math.round(context.used / context.limit * 100))}%` }} /></i>}
      <span id={tip} className={css.ctxTip} role="tooltip">
        {limit ? t('dispatch.context.tip', { used, limit }) : t('dispatch.context.tipFree', { used })}
        <span>{last ? t(last.auto ? 'dispatch.context.lastAuto' : 'dispatch.context.last', { time: stampText(last.at, now, t), before: countText(last.before), after: countText(last.after) }) : t('dispatch.context.never')}</span>
      </span>
    </span>
    <span className={css.hidden} role="status">{done}</span>
    {/* 不能点时仍让键盘停得上去，好读到为什么。 */}
    <button type="button" className={css.btn} data-quiet="" aria-disabled={off || undefined} title={squeezing ? undefined : t(working ? 'dispatch.compact.wait' : 'dispatch.compact.tip')}
      onClick={() => { if (!off) onCompact() }}>{t(squeezing ? 'dispatch.compacting' : 'dispatch.compact')}</button>
  </span>
}

/** 任务是随手写的纯文本，单个换行也要保留；代码块里的原样。 */
export const hardBreaks = (text: string) => text.split(/(^```[\s\S]*?^```)/mu).map((part, index) => index % 2 ? part : part.replace(/([^\n])\n(?=[^\n])/gu, '$1  \n')).join('')
export type ChatParts = { t: WorkbenchText; now: number; openId: string | undefined; bridge: DispatchBridge; onOpen: (opened: Opened, event: { currentTarget: HTMLElement }) => void; onOpenFile: (id: string) => void
  /** 打开某条消息的第几个成果。 */
  onOpenResult: (message: string, index: number) => void
  /** 按分工消息的编号记：那件事的验收标准跟在这条下面；还能改标准时带 onQuote。 */
  plans?: ReadonlyMap<string, { readonly acceptance: Acceptance; readonly onQuote?: ((text: string) => void) | undefined }>
  /** 去那件事的清单看逐条结果；这一块里没有它的清单时没有。 */
  toAccept?: (task: string) => (() => void) | undefined }

/** 输入框旁的两段切换：这句话是动手做还是只看不改。按下时不抢输入框的焦点；用键盘时左右键换。 */
export function LookPick({ look, disabled, t, onLook }: { look: boolean; disabled: boolean; t: WorkbenchText; onLook: (look: boolean) => void }) {
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    onLook(!look)
    event.currentTarget.querySelector<HTMLElement>(`[data-look="${!look}"]`)?.focus({ preventScroll: true })
  }
  return <div className={css.look} role="radiogroup" aria-label={t('dispatch.look.label')} onKeyDown={keydown}>{[false, true].map(value =>
    <button type="button" key={String(value)} role="radio" aria-checked={look === value} tabIndex={look === value ? 0 : -1} data-look={value} disabled={disabled} title={t(value ? 'dispatch.look.onTip' : 'dispatch.look.offTip')}
      onMouseDown={event => event.preventDefault()} onClick={() => onLook(value)}>{t(value ? 'dispatch.look.on' : 'dispatch.look.off')}</button>)}</div>
}

/** 过程里的一条消息。还等着答的拍板和权限询问不在这里，由那件事的卡片画。 */
export function Message({ message, ended, marked, parts }: { message: GroupMessage
  /** 只有权限询问有：最后怎么了。 */
  ended: PermitEnd | undefined; marked: boolean; parts: ChatParts }) {
  const { t, now } = parts
  const plan = parts.plans?.get(message.id), toAccept = message.accept === undefined ? undefined : parts.toAccept?.(message.accept)
  const who = message.from, time = <time>{stampText(message.at, now, t)}</time>
  const bubble = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => bubble.current ? markMentions(bubble.current, t) : undefined, [message.text, t])
  const anchor = { 'data-msg': message.id, 'data-reveal': marked ? '' : undefined, tabIndex: -1 }
  // 记下的长期要求：居中的一行小字，不算谁说的话。
  if (message.kind === 'note' && message.id.startsWith(charterPrefix)) return <details className={css.charter} {...anchor}>
    <summary><IconChevronRightOutlineMedium size={10} />{t('dispatch.committee.charter')}</summary><p>{message.text}</p></details>
  if (message.kind === 'note') return <p className={css.note} {...anchor} role="note">{t('dispatch.note', { text: message.text })}</p>
  if (who === 'me') return <article className={css.msg} {...anchor} data-mine="" data-agent="me" data-wait={onWay(message.id) ? '' : undefined}>
    <Ava who="me" t={t} /><div className={css.mBody}><p className={css.mWho}>{message.tap ? <b>{t(`project.tap.${message.tap}`)}</b> : <span className={css.hidden}>{t('dispatch.me')}</span>}{message.look && !message.query && <Tag s="look">{t('dispatch.look.on')}</Tag>}{time}</p><div ref={bubble} className={css.bubble}>
      {message.files && message.files.length > 0 && <ul className={css.sent} aria-label={t('dispatch.attach.sent')}>{message.files.map(file => <li key={file.id}><Sent file={file} parts={parts} /></li>)}</ul>}
      {message.text}</div></div></article>
  const kind = message.kind === 'ask' ? 'asked' : message.kind
  /** Claude Code 被权限拦住的一步：原文放代码框，不当 Markdown 画。 */
  const permit = message.kind === 'ask' ? message.permit : undefined
  const run = message.run
  // 监控台自己算出来的话（答进度、用量超线）没有调模型，不用 Claude Code 的头像和名字。
  const monitor = kind === 'status'
  return <article className={css.msg} {...anchor} data-agent={monitor ? 'monitor' : who} data-kind={kind} data-permit={permit ? '' : undefined} data-over={message.over ? '' : undefined}>
    {monitor ? <span className={css.ava} data-agent="monitor" aria-hidden="true">{t('dispatch.monitorShort')}</span> : <Ava who={who} t={t} />}
    <div className={css.mBody}>
      <p className={css.mWho}><b>{monitor ? t('dispatch.monitor') : t(agentKeys[who])}</b>{permit ? <Tag s={kind}>{t(`dispatch.permit.${ended ?? 'denied'}`)}</Tag> : kind !== 'say' && kind !== 'status' && <Tag s={kind}>{t(`dispatch.kind.${kind}`)}</Tag>}{time}</p>
      <div ref={bubble} className={css.bubble} data-more={run ? '' : undefined}>
        <div>{message.kind === 'plan' && message.goal && <p className={css.goal}><b>{t('dispatch.goal')}</b>{message.goal}</p>}
          {permit ? <><p id={`permit-${message.id}`} className={css.pSay}>{message.text}</p><PermitAsk permit={permit} options={undefined} id={`permit-${message.id}`} t={t} /></>
            : <Markdown text={hardBreaks(message.text)} />}
          {message.tasks && message.tasks.length > 0 && <dl className={css.plan}>{message.tasks.map((task, index) =>
            <div key={index} data-agent={task.from}><dt>{task.from === 'claude' ? t('dispatch.self') : t(agentKeys[task.from])}</dt><dd>{task.text}</dd></div>)}</dl>}
        </div>
        {run && <button type="button" className={css.more} aria-pressed={parts.openId === run} onClick={event => parts.onOpen({ id: run, agent: who, title: firstSentence(message.text) }, event)}>{t('dispatch.detail')}<IconChevronRightOutlineMedium size={10} /></button>}
      </div>
      {plan && <AcceptancePlan acceptance={plan.acceptance} t={t} onQuote={plan.onQuote} />}
      {toAccept && <button type="button" className={`${css.btn} ${css.mLook}`} onClick={toAccept}>{t('dispatch.accept.result')}<IconChevronRightOutlineMedium size={10} /></button>}
      {message.results && message.results.length > 0 && <Results results={message.results} onOpen={index => parts.onOpenResult(message.id, index)} t={t} />}
    </div>
  </article>
}

/**
 * 权限询问要做的那一步：工具名和原文。原文放在代码框里按纯文本显示，一个字符都不改，换行和空格照原样；长的在框里滚，底下留一条「下面还有」。
 * 带 options 时是还等着：下面两个按钮一样醒目，不替人选好，也不自动聚焦。不带时是已经答过或失效了：原文折成一行，点了展开。
 */
export function PermitAsk({ permit, options, id, disabled = false, note, labelOf, onPick, t }: {
  permit: GroupPermit; options: readonly string[] | undefined
  /** 那句说明的元素 id，按钮靠它和原文框说清放行的是什么。 */
  id: string; disabled?: boolean
  /** 按钮后面那句话。 */
  note?: string; labelOf?: (option: string) => string; onPick?: (option: string) => void; t: WorkbenchText
}) {
  const box = useRef<HTMLPreElement>(null)
  const waiting = options !== undefined
  const [unfolded, setUnfolded] = useState(false)
  const shown = waiting || unfolded
  /** long 原文比框高；more 下面还有没滚到的。 */
  const [size, setSize] = useState({ long: false, more: false })
  const measure = useCallback(() => {
    const node = box.current
    if (!node) return
    const long = node.scrollHeight > node.clientHeight + 1, more = long && node.scrollHeight - node.scrollTop - node.clientHeight > 4
    setSize(now => now.long === long && now.more === more ? now : { long, more })
  }, [])
  useLayoutEffect(() => {
    measure()
    const node = box.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [measure, permit.detail, shown])
  const step = `${id}-step`, first = permit.detail.split('\n').find(line => line.trim()) ?? ''
  return <>
    <div className={css.permit} data-more={shown && size.more ? '' : undefined}>
      {waiting ? <p className={css.pHead}>{t('dispatch.permit.step')}<b>{permit.tool}</b></p>
        : <button type="button" className={css.pHead} aria-expanded={unfolded} aria-label={`${t(unfolded ? 'dispatch.permit.fold' : 'dispatch.permit.unfold')}（${permit.tool}）`} onClick={() => setUnfolded(!unfolded)}>
          <IconChevronRightOutlineMedium size={10} />{t('dispatch.permit.step')}<b>{permit.tool}</b>{!unfolded && <span>{first}</span>}</button>}
      {/* 原文直接当文字放进去：不过 Markdown，也不认里面的 HTML。能用键盘停上去滚。 */}
      {shown && <pre ref={box} id={step} tabIndex={0} aria-label={t('dispatch.permit.detail', { tool: permit.tool })} onScroll={measure}>{permit.detail}</pre>}
      {shown && size.more && <span className={css.pMore} aria-hidden="true">{t('dispatch.permit.more')}</span>}
    </div>
    {waiting && <p className={css.choices} data-even="">
      {options.map((option, index) => <button type="button" key={index} className={css.btn} disabled={disabled} aria-label={labelOf?.(option)} aria-describedby={`${id} ${step}`} onClick={() => onPick?.(option)}>{option}</button>)}
      <span>{note}</span>{size.long && <span className={css.pLong}>{t('dispatch.permit.long')}</span>}</p>}
  </>
}

/**
 * 花掉的用量：每件事的过程里是这件事三家合计，「更多」里是这个项目今天合计。和上下文用量是两种数：这里带「用了」「今天」两个字、单位前空一格、不带量条。
 * 超过提醒线换警示色；停在上面（鼠标或键盘）说清这个数是什么、各家多少。
 */
export function Spent({ kind, tokens, line, t }: { kind: 'task' | 'day'; tokens: GroupTokens | undefined; line: number; t: WorkbenchText }) {
  const tip = useId()
  const sum = tokenSum(tokens)
  if (sum === undefined || !tokens) return null
  const over = sum > line, text = t(`dispatch.tokens.${kind}`, { n: tokensText(sum) })
  return <span className={css.spent} data-kind={kind} data-over={over ? '' : undefined} tabIndex={0} role="group" aria-label={over ? t('dispatch.tokens.over', { text, line: tokensText(line) }) : text} aria-describedby={tip}>
    {text}
    <span id={tip} className={css.ctxTip} role="tooltip">
      {t(`dispatch.tokens.${kind}Tip`)}{over && t('dispatch.tokens.overTip', { line: tokensText(line) })}
      <span>{AGENTS.filter(agent => (tokens[agent] ?? 0) > 0).map(agent => t('dispatch.tokens.each', { agent: t(agentKeys[agent]), n: tokensText(tokens[agent]!) })).join(' · ')}</span>
    </span>
  </span>
}

/** 发过的一个附件：图片显示缩略图，取不到时和别的文件一样显示成卡片；点了用系统程序打开，脚本、应用这类只在访达里显示。 */
export function Sent({ file, parts }: { file: GroupFile; parts: ChatParts }) {
  const { t } = parts
  const url = usePreview(parts.bridge, file.kind === 'image' ? file.id : undefined)
  const [broken, setBroken] = useState(false)
  const label = t('dispatch.file.open', { name: file.name })
  if (file.kind === 'image' && url !== null && !broken) return <button type="button" className={css.shot} aria-label={label} title={file.name} onClick={() => parts.onOpenFile(file.id)}>
    {url ? <img src={url} alt={file.name} onError={() => setBroken(true)} /> : <span aria-hidden="true" />}</button>
  return <button type="button" className={css.card} aria-label={label} title={file.name} onClick={() => parts.onOpenFile(file.id)}>
    <IconDeliverDocMedium size={16} /><span><b>{file.name}</b><small>{sizeText(file.size)}</small></span></button>
}

/** 输入框上方待发的一个附件：图片是小缩略图，其他文件写名字和大小；还在存的淡一点。 */
export function Waiting({ item, bridge, t, onRemove }: { item: Attached; bridge: DispatchBridge; t: WorkbenchText; onRemove: () => void }) {
  const url = usePreview(bridge, item.image && item.file ? item.file.id : undefined)
  const saving = !item.file
  return <li className={css.chip} data-image={item.image && url ? '' : undefined} data-wait={saving ? '' : undefined} aria-busy={saving} title={item.name}>
    {item.image && url ? <img src={url} alt={item.name} /> : <>
      <IconDeliverDocMedium size={14} /><span><b>{item.name}</b><small>{saving ? t('dispatch.attach.saving') : sizeText(item.size)}</small></span></>}
    <button type="button" className={css.x} aria-label={t('dispatch.attach.remove', { name: item.name })} title={t('dispatch.attach.remove', { name: item.name })} onClick={onRemove}><IconCloseOutlineMedium size={10} /></button>
  </li>
}

/** 正在干的一条：虚线框，内容原地换。Claude Code 自己那条没有细节可看。 */
export function Live({ run, text, stepAt, parts }: { run: Pick<DispatchRun, 'id' | 'title' | 'state' | 'gate' | 'steps' | 'startedAt' | 'lastAt' | 'context'> & { agent: Agent }; text?: string; /** 这一步几点开始。 */ stepAt?: number | undefined; parts: ChatParts }) {
  const { t, now } = parts
  const stalled = stalledMinutes(run, now)
  const openIt = run.id ? (event: { currentTarget: HTMLElement }) => parts.onOpen({ id: run.id, agent: run.agent, title: run.title }, event) : undefined
  return <article className={css.msg} data-agent={run.agent} data-kind="live">
    <Ava who={run.agent} t={t} />
    <div className={css.mBody}>
      <p className={css.mWho}><b>{t(agentKeys[run.agent])}</b><Tag s="live">{t('dispatch.kind.live')}</Tag><time>{t('dispatch.updated', { time: clockText(run.lastAt) })}</time></p>
      <div className={css.bubble} data-live="">
        <p>{text || runNow(run, t) || t('dispatch.now.none')}{stepAt !== undefined && <StepAge key={stepAt} at={stepAt} t={t} />}</p>
        <p className={css.liveFoot}><Busy /><span>{t('dispatch.worked', { span: spanText(now - run.startedAt, t) })}</span>
          {run.context && <RunUse use={run.context} t={t} />}
          {stalled !== undefined && (openIt ? <button type="button" className={css.stall} onClick={openIt}>{t('dispatch.stall', { n: stalled })}</button> : <span className={css.stall}>{t('dispatch.stall', { n: stalled })}</span>)}
          {openIt && <button type="button" className={css.more} aria-pressed={parts.openId === run.id} onClick={openIt}>{t('dispatch.detail')}<IconChevronRightOutlineMedium size={10} /></button>}</p>
      </div>
    </div>
  </article>
}

const runState = { running: 'run', done: 'done', failed: 'error', lost: 'error', stopped: 'stopped' } as const

/** 群外（Claude 桌面普通对话、终端等）派到这个项目的活，可以收起，也可以关掉；点一件看细节。 */
export function Outside({ runs, shown, onToggle, onClose, parts }: { runs: readonly DispatchRun[]; shown: boolean; onToggle: () => void
  /** 关掉现在列着的这些。 */
  onClose: () => void; parts: ChatParts }) {
  const { t, now } = parts
  return <section className={css.outside} data-open={shown ? '' : undefined} aria-label={t('dispatch.outside', { n: runs.length })}>
    <div className={css.oHead}><button type="button" aria-expanded={shown} onClick={onToggle}><IconChevronRightOutlineMedium size={10} />{t('dispatch.outside', { n: runs.length })}</button>
      <button type="button" className={css.x} aria-label={t('dispatch.outside.close')} title={t('dispatch.outside.close')} onClick={onClose}><IconCloseOutlineMedium size={10} /></button></div>
    {shown && <ul>{runs.map(run => {
      const state = runState[run.state], title = run.title || t('dispatch.outside.untitled')
      const reason = state === 'error' ? run.reason ?? (run.state === 'lost' ? 'lost' : undefined) : undefined
      const ended = run.endedAt ?? run.lastAt
      return <li key={run.id}><button type="button" className={css.oRun} data-agent={run.agent} aria-label={t('dispatch.outside.open', { title })} aria-pressed={parts.openId === run.id}
        onClick={event => parts.onOpen({ id: run.id, agent: run.agent, title }, event)}>
        <Ava who={run.agent} small t={t} /><b>{t(agentKeys[run.agent])}</b><span className={css.oTitle}>{title}</span>
        <Tag s={state}>{t(`dispatch.state.${state}`)}</Tag>{reason && <span className={css.oReason}>{t(`dispatch.reason.${reason}`)}</span>}
        <time>{state === 'run' ? t('dispatch.worked', { span: spanText(now - run.startedAt, t) }) : t('dispatch.returned', { time: stampText(ended, now, t) })}</time>
      </button></li>
    })}</ul>}
  </section>
}

function Drawer({ opened, live, bridge, follow, t, now, confirm, stopping, onConfirm, onStop, onClose, ref_ }: {
  opened: Opened; live: DispatchRun | undefined; bridge: DispatchBridge; follow: Follow | undefined; t: WorkbenchText; now: number; confirm: boolean; stopping: boolean
  onConfirm: (on: boolean) => void; onStop: () => void; onClose: () => void; ref_: React.RefObject<HTMLElement>
}) {
  const readDetail = useMemo(() => () => bridge.detail(opened.id), [bridge, opened.id])
  const [fetched] = usePolled<DispatchDetail | null>(readDetail, DISPATCH_REFRESH_MS, undefined, follow)
  // 细节没取到（或这一轮失败）时先用聊天里那一份。
  const lastDetail = useRef<DispatchDetail>()
  if (fetched) lastDetail.current = fetched
  const detail = lastDetail.current
  const run = detail?.run ?? live
  const running = run?.state === 'running'
  const state = run && runState[run.state]
  const agent = run?.agent ?? opened.agent, title = (!opened.job && run?.title) || opened.title, model = run ? modelName(run.model) : ''
  const steps = useMemo(() => run ? [...plainSteps(run.steps, t, true, run.state === 'running')].reverse() : [], [run, t])
  const stalled = run && stalledMinutes(run, now)
  const ended = run && !running ? run.endedAt ?? run.lastAt : undefined
  const time = run ? spanText((ended ?? now) - run.startedAt, t) : ''
  const ago = !run || !running || run.gate || stalled !== undefined ? '' : t('dispatch.lastMove', { text: now - run.lastAt < 60_000 ? t('dispatch.just') : t('dispatch.ago', { span: spanText(now - run.lastAt, t) }) })
  const stopButton = useRef<HTMLButtonElement>(null)
  const confirmBox = useRef<HTMLDivElement>(null)
  const wasConfirm = useRef(false)
  useEffect(() => {
    if (confirm) confirmBox.current?.querySelector<HTMLElement>('button:last-child')?.focus()
    else if (wasConfirm.current) stopButton.current?.focus()
    wasConfirm.current = confirm
  }, [confirm])
  const trail = steps.length > 0 && <ol className={css.trail}>{steps.map((step, index) => <li key={index}><time>{clockText(step.at)}</time><span>{step.text}</span></li>)}</ol>
  const report = !run || running ? null : detail?.report.trim()
    ? <Markdown text={detail.report} />
    : <p className={css.none}>{t(!detail ? 'dispatch.detailLoading' : state === 'error' ? 'dispatch.reportFailed' : state === 'stopped' ? 'dispatch.reportStopped' : 'dispatch.reportNone')}</p>
  return <aside ref={ref_} className={css.drawer} aria-label={t('dispatch.drawer')} tabIndex={-1} data-window-drag-exclude="">
    <header>
      <div><span className={css.cTop}>{state && <Tag s={state}>{t(`dispatch.state.${state}`)}</Tag>}{stalled !== undefined && <span className={css.stall}>{t('dispatch.stall', { n: stalled })}</span>}</span>
        <button type="button" className={css.x} aria-label={t('dispatch.close')} onClick={onClose}><IconCloseOutlineMedium size={12} /></button></div>
      <h2 title={title}>{title}</h2>
      <div className={css.dMeta}><Src agent={agent} t={t} />{model && <span className={css.model}>{model}</span>}</div>
    </header>
    <div className={css.drawerBody}>
      {opened.job?.runs && <p className={css.none}>{t(opened.job.durationMs === undefined ? 'dispatch.job.runs' : 'dispatch.job.runsTime', { n: opened.job.runs, span: spanText(opened.job.durationMs ?? 0, t) })}</p>}
      {!run ? <p className={css.none}>{t(fetched === null ? 'dispatch.detailMissing' : 'dispatch.detailLoading')}</p> : running ? <>
        <section className={css.sec}><h3>{t('dispatch.sec.now')}<span>{ago}</span></h3>
          <p className={css.nowBig}>{runNow(run, t) || t('dispatch.now.none')}</p>
          <p className={css.lFacts}><span>{t('dispatch.spent', { span: time })}</span>{run.files > 0 && <span>{t('dispatch.files', { count: run.files })}</span>}{run.context && <RunUse use={run.context} t={t} />}</p></section>
        {trail && <section className={css.sec}><h3>{t('dispatch.sec.steps')}<span>{t('dispatch.sent', { time: stampText(run.startedAt, now, t) })}</span></h3>{trail}</section>}
      </> : <dl className={css.facts}>
        <dt>{t('dispatch.fact.agent')}</dt><dd><Src agent={agent} t={t} />{model && <span className={css.model}>{model}</span>}</dd>
        <dt>{t('dispatch.fact.time')}</dt><dd><span className={css.span}><span>{t('dispatch.sent', { time: stampText(run.startedAt, now, t) })}</span><i />
          <span>{t('dispatch.returned', { time: stampText(ended!, now, t) })} · {t('dispatch.used', { span: time })}</span></span></dd>
        {run.context && <><dt>{t('dispatch.fact.context')}</dt><dd className={css.lFacts}><RunUse use={run.context} bare t={t} /></dd></>}
      </dl>}
      {report && <section className={css.sec}><h3>{t('dispatch.sec.report')}{ended !== undefined && <span>{stampText(ended, now, t)}</span>}</h3>{report}</section>}
      {run && (!detail || detail.task.trim()) && <section className={css.sec}><h3>{t('dispatch.sec.task')}<span>{t('dispatch.sec.taskBy')}</span></h3>
        {detail ? <Markdown text={hardBreaks(detail.task)} /> : <p className={css.none}>{t('dispatch.detailLoading')}</p>}</section>}
      {run && !running && trail && <section className={css.sec}><h3>{t('dispatch.sec.steps')}</h3>{trail}</section>}
    </div>
    {running && (confirm ? <div ref={confirmBox} className={css.confirm} role="alertdialog" aria-label={t('dispatch.stop')}>
      <p><b>{t('dispatch.stopTitle', { title })}</b>{t('dispatch.stopBody', { agent: t(agentKeys[agent]) })}</p>
      <div><button type="button" className={css.btn} data-danger="" disabled={stopping} onClick={onStop}>{t(stopping ? 'dispatch.stopping' : 'dispatch.stopYes')}</button>
        <button type="button" className={css.btn} disabled={stopping} onClick={() => onConfirm(false)}>{t('dispatch.stopNo')}</button></div>
    </div> : <div className={css.drawerFoot}>
      <button ref={stopButton} type="button" className={`${css.btn} ${css.stop}`} data-quiet="" onClick={() => onConfirm(true)}>{t('dispatch.stop')}</button>
    </div>)}
  </aside>
}
