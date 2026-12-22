import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { dayTokenLine, maxGroupFileBytes, maxGroupFiles, maxGroupText, maxThings, lookOf, openAsks, permitOptions, taskTokenLine, type BoardItem, type BoardSnapshot, type ContextUse, type DispatchBridge, type DispatchDetail, type DispatchRun, type GroupChat, type GroupCompact, type GroupContext, type GroupFile, type GroupInfo, type GroupMessage, type GroupPermit, type GroupResult, type GroupSpeaker, type GroupSay, type GroupsSnapshot, type GroupTask, type GroupTokens } from '../../shared/dispatch.ts'
import { IconAlarmClockOutlineMedium, IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconCloseOutlineMedium, IconDeliverDocMedium, IconEyeOutlineMedium, IconFilesDiffOutlineMedium, IconMicrophoneOutlineMedium, IconPaperclipOutlineMedium, IconPlusOutlineMedium, IconStopFillMedium } from '../primitives/icons/index.tsx'
import { AcceptancePlan, AcceptanceSum, DispatchAcceptance } from './DispatchAcceptance.tsx'
import { DispatchAuto, resetAutoMemory } from './DispatchAuto.tsx'
import { DispatchChanges, pendingNotes, resetChangesMemory, unsentChanges } from './DispatchChanges.tsx'
import type { Acceptance } from '../../shared/acceptance.ts'
import { currentTask, taskParts } from '../../shared/group-tasks.ts'
import { charterPrefix, committeeFocus, projectBots } from '../../shared/committee.ts'
import { CommitteeProposal, CommitteeRow, CommitteeStrip, DispatchCommittee, openCase, resetCommitteeMemory, useCommittee } from './DispatchCommittee.tsx'
import { EffectView } from './DispatchEffect.tsx'
import { BoardViews, boardPanel, DayRecapView, DecisionsView, daysMemory, resetDaysMemory, type DaysTarget } from './DispatchDays.tsx'
import { Ava, DISPATCH_REFRESH_MS, Markdown, Results, Tag, usePolled } from './DispatchParts.tsx'
import { DispatchPreview, forgetPreview, movePreview, previewUnsent, previewWaits, resetPreviewMemory } from './DispatchPreview.tsx'
import { DispatchProjectRoles } from './DispatchProjectRoles.tsx'
import { resetRolesMemory } from './DispatchRoles.tsx'
import { PaneSplit } from './PaneSplit.tsx'
import { fitGroups, GROUPS_INSET, readGroupsWidth, writeGroupsWidth } from './monitor/layout.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentKeys, agoText, askCounts, askKey, boardSections, busyThings, cardOpen, clockText, contextLevel, countText, dayText, dispatchAgents, firstSentence, folderName, groupFamily, groupTurns, lastMoveAt, modelName, nativeAsks, nowText, outsideOpen, plainSteps, projectLabel, rivalSessions, spanText, stalledMinutes, targetKey, taskTag, thingLive, thingLook, tokenSum, tokensText, type BoardRow, type BoardSection, type CardChoice, type GroupTurn, type ThingLook } from './monitor/dispatch-view.ts'
import { autoAlert } from './monitor/auto-view.ts'
import type { AsideSay } from './monitor/changes-view.ts'
import type { BoardMode } from './monitor/days-view.ts'
import type { MonitorSession } from './monitor/model.ts'
import { dismissedSnapshot, subscribeDismissed } from './monitor/dismissed.ts'
import { nativePoints } from './monitor/stuck.ts'
import css from './DispatchPage.module.css'

export { DISPATCH_REFRESH_MS }
/** 当前群的聊天多久取一次。 */
export const CHAT_REFRESH_MS = 2_000
const TOAST_MS = 6_000
/** 离底部这么近算在看最新的，新消息来了跟着滚。 */
const NEAR_BOTTOM = 80

type Agent = Exclude<GroupSpeaker, 'me'>
/** 点开看细节的那件活；细节还没取到时先用消息里的名字。 */
type Opened = { id: string; agent: Agent; title: string }
/** 已经显示出来、还没在群里读回来的那句话。 */
type Pending = { id: string; key: string; text: string; at: number; sent: boolean; answer?: string | undefined; files?: readonly GroupFile[] | undefined; look?: true | undefined
  /** 另开一件事的第一句：切到那件事之前，先留在写它的那一页上。 */
  from?: string | undefined }
/** 「另开一件事」还没发出去时，草稿、附件、录音记在这个名下，不和群聊的混在一起。真实的 key 是 cg-、dir:、thing: 开头的，不会和它重名。 */
const newThingKey = (parent: string) => `new:${parent}`
/** 页面底部的一句话提示；ok 是做成了的，不用报错的颜色。 */
type Toast = { text: string; id: number; ok?: true }
/** 输入框上方待发的一个附件；还在存的没有 file。 */
type Attached = { local: string; name: string; size: number; image: boolean; file?: GroupFile }
/** 过了显示时间的压缩结果不再画：离开页面期间到点的，回来时不闪一下。 */
const freshNote = (note: Compacted | undefined, now: number) => note && now - note.at < TOAST_MS ? note : undefined
/** 手动压缩刚出的结果，过几秒收起；prior 是点之前那次压缩的时间，用来认出新的那次读回来了没有。 */
type Compacted = { kind: GroupCompact; at: number; prior?: number | undefined }
/** 一个群里关掉的顶部提示：不再提醒的那几个对话、收走的那件事的任务卡、关掉时列着的群外的活。有新的对话、新的事、新派的活才再出现。 */
type Closed = { readonly rivals?: ReadonlySet<string>; readonly task?: string; readonly outside?: ReadonlySet<string> }
/** 权限询问最后怎么了：allowed 点了允许这一次；denied 没点允许（点了不允许，或直接打字）；void 询问失效，没有执行。 */
type PermitEnd = 'allowed' | 'denied' | 'void'
/** 每条权限询问的结果；还等着的也先按没允许算，画的时候只看已经不等的。 */
function permitEnds(messages: readonly GroupMessage[]): ReadonlyMap<string, PermitEnd> {
  const ends = new Map<string, PermitEnd>(), allow = new Map<string, string>()
  for (const message of messages) {
    if (message.kind === 'ask' && message.permit) { ends.set(message.id, 'denied'); allow.set(message.id, message.options?.[0] ?? permitOptions[0]) }
    else if (message.expired !== undefined && ends.has(message.expired)) ends.set(message.expired, 'void')
    else if (message.from === 'me' && message.answer !== undefined && ends.get(message.answer) === 'denied' && sameText(message.text, allow.get(message.answer)!)) ends.set(message.answer, 'allowed')
  }
  return ends
}

/** 换页再回来还停在原处（是不是正在写「另开一件事」的第一句、哪些群正在开、刚合回或不要了还没在清单里读回来的事；「全部项目」停在哪个视图、小结的日子、决定记录的搜索词和成效的天数记在 DispatchDays 的 daysMemory）：选中的群（没有就是「全部项目」）、是不是开着分工页或看改动、点开的活、每个群没发出去的草稿和附件、在页面里切过的「只看不改」还是「动手做」、哪些群正在压缩和刚压缩的结果、每个群的任务卡是展开还是收起、每个群关掉了哪些顶部提示、上次看到的聊天、总看板和分工、哪些角色还在存。 */
const memory: { key?: string | undefined; composing?: string | undefined; opening: ReadonlySet<string>; ended: ReadonlyMap<string, 'merged' | 'dropped'>; focused?: number | undefined; view: 'list' | 'chat'; panel: 'chat' | 'projectRoles' | 'changes' | 'preview' | 'auto' | 'committee' | 'proposal'; opened?: Opened | undefined; drafts: ReadonlyMap<string, string>; speaking: ReadonlySet<string>; files: ReadonlyMap<string, readonly Attached[]>; looks: ReadonlyMap<string, boolean>; compacting: ReadonlySet<string>; compacted: ReadonlyMap<string, Compacted>; cards: Map<string, CardChoice & { current?: string | undefined }>; closed: Map<string, Closed>; chats: Map<string, GroupChat>; board?: BoardSnapshot | null | undefined } = { opening: new Set(), ended: new Map(), view: 'chat', panel: 'chat', drafts: new Map(), speaking: new Set(), files: new Map(), looks: new Map(), compacting: new Set(), compacted: new Map(), cards: new Map(), closed: new Map(), chats: new Map() }
/** 取到的缩略图，换页、重画都不再取。 */
const thumbs = new Map<string, Promise<string | null>>()
/** 缩略图最多记这么多张，多了先丢最久没看的。 */
const THUMB_LIMIT = 200
/** 页面离开后回来的结果也要同步到正在显示的页面。 */
const watchers = new Set<() => void>()
const changed = () => { for (const sync of watchers) sync() }
/** 测试之间清掉记住的看法。 */
export function resetDispatchMemory() { memory.key = undefined; memory.composing = undefined; memory.opening = new Set(); memory.ended = new Map(); memory.focused = undefined; memory.view = 'chat'; memory.panel = 'chat'; resetAutoMemory(); resetRolesMemory(); memory.opened = undefined; memory.drafts = new Map(); memory.speaking = new Set(); memory.files = new Map(); memory.looks = new Map(); memory.compacting = new Set(); memory.compacted = new Map(); memory.cards = new Map(); memory.closed = new Map(); memory.chats = new Map(); memory.board = undefined; thumbs.clear(); resetChangesMemory(); resetPreviewMemory(); resetDaysMemory(); resetCommitteeMemory() }
let serial = 0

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
/** 总看板里点开一条要跳到的那条群消息。 */
type Reveal = { key: string; id: string }

const AGENTS = dispatchAgents
const nameOf = (who: GroupSpeaker, t: WorkbenchText) => who === 'me' ? t('dispatch.me') : t(agentKeys[who])
/** 今天的只写几点几分，更早的带上日期。 */
const stampText = (at: number, now: number, t: WorkbenchText) => { const day = dayText(at, now, t), clock = clockText(at); return day === clock ? clock : `${day} ${clock}` }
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
const sameFiles = (a: readonly GroupFile[] = [], b: readonly GroupFile[] = []) => a.map(file => file.name).join('\n') === b.map(file => file.name).join('\n')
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
const joinSpeech = (base: string, heard: string) => !heard ? base : !base || /\s$/u.test(base) || !/[A-Za-z0-9]$/u.test(base) || !/^[A-Za-z0-9]/u.test(heard) ? base + heard : `${base} ${heard}`
const clipTime = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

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
  const [snapshot, refreshGroups] = usePolled(readGroups, DISPATCH_REFRESH_MS, initial)
  const [ended, setEnded] = useState(memory.ended)
  // 刚合回、刚说不要的事：清单读回来之前先按收尾了算，输入框和「看改动」马上收起。
  /** 项目成立委员会：后台带了才有入口；「看立项书」只在它建的群里有。 */
  const committee = bridge.committee, council = useCommittee(committee)
  const hidden = snapshot?.hidden === true
  const groups = useMemo(() => (snapshot?.groups ?? []).map(group => { const end = group.thing && thingLive(group.thing) ? ended.get(group.key) : undefined; return end ? { ...group, busy: false, waiting: false, thing: { ...group.thing!, state: end } } : group }), [snapshot, ended]), focus = snapshot?.focus
  /** 左栏只列群；另开的事归在各自的群下面。 */
  const family = useMemo(() => groupFamily(groups), [groups])
  const [picked, setPicked] = useState(memory.key)
  /** 正在写「另开一件事」第一句的那个群。 */
  const [composing, setComposing] = useState(memory.composing)
  const [opening, setOpening] = useState(memory.opening)
  const [view, setView] = useState(memory.view)
  const [panel, setPanel] = useState(memory.panel)
  const [opened, setOpened] = useState(memory.opened)
  const [drafts, setDrafts] = useState(memory.drafts)
  const [speaking, setSpeakingNow] = useState(memory.speaking)
  const [attached, setAttached] = useState(memory.files)
  const [looks, setLooks] = useState(memory.looks)
  const [compacting, setCompacting] = useState(memory.compacting)
  const [compacted, setCompacted] = useState(memory.compacted)
  // 页面离开后才回来的结果（存好的附件、发送失败放回的草稿和附件）也要显示出来，发送只取看得见的那份。
  useEffect(() => {
    const sync = () => { setEnded(memory.ended); setOpening(memory.opening); setDrafts(memory.drafts); setSpeakingNow(memory.speaking); setAttached(memory.files); setLooks(memory.looks); setCompacting(memory.compacting); setCompacted(memory.compacted) }
    watchers.add(sync); sync()
    return () => { watchers.delete(sync) }
  }, [])
  const [pending, setPending] = useState<readonly Pending[]>([])
  const [sayError, setSayError] = useState<{ key: string; text: string }>()
  const [confirm, setConfirm] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [haltAsk, setHaltAsk] = useState(false)
  const [halting, setHalting] = useState(false)
  const [dropAsk, setDropAsk] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [toast, setToast] = useState<Toast>()
  const opener = useRef<HTMLElement | null>(null)
  const drawer = useRef<HTMLElement>(null)
  /** 刚加的文件夹，等它出现在清单里就切过去。 */
  const wanted = useRef<string>()
  /** wanted 是另开的事时，记下是从哪个群的「另开一件事」发出去的。 */
  const wantedFrom = useRef<string>()

  // 没选过群就停在「全部项目」。选的群不在了也回到「全部项目」：
  // 清单还是打开页面时带进来的旧数据、里面没有选过的群时，先不换，等新清单确认它真不在了再换，免得话发到别的群。
  const fresh = loaded
  const all = picked === undefined
  const info = all ? undefined : groups.find(group => group.key === picked)
  const key = info?.key
  /** 正在看的是另开的事时，它所在的群；看群聊时就是群自己。 */
  const root = info && groups.find(group => !group.thing && group.key === (info.thing?.parent ?? info.key))
  const live = root ? family.live.get(root.key) ?? [] : [], shut = root ? family.closed.get(root.key) ?? [] : []
  const lost = !all && !info && fresh
  /** 正在写这个群另开一件事的第一句。 */
  const fresher = composing !== undefined && root !== undefined && root.key === composing && panel === 'chat'
  const composingNow = useRef<string>()
  composingNow.current = fresher ? composing : undefined
  const pickedNow = useRef(picked)
  pickedNow.current = picked
  useEffect(() => { if (!lost) memory.key = picked; memory.composing = composing; memory.view = view; memory.panel = panel; memory.opened = opened }, [picked, composing, lost, view, panel, opened])
  const [reveal, setReveal] = useState<Reveal>()
  /** 从看板、小结、决定记录跳到群里某条消息后，停在这个群期间取聊天一直带着它，再早的那条才不会在下一次取回来时又没了；换群或重新点进来就不带。 */
  const [upto, setUpto] = useState<Reveal>()
  const choose = useCallback((next: string | undefined) => { setPicked(next); setComposing(undefined); setView('chat'); setPanel('chat'); setOpened(undefined); setConfirm(false); setHaltAsk(false); setDropAsk(false); setReveal(undefined); setUpto(undefined) }, [])
  /** 「全部项目」停在哪个视图：换群、换页回来都还是它。 */
  const [mode, setModeNow] = useState(daysMemory.mode)
  const setMode = useCallback((next: BoardMode) => { daysMemory.mode = next; setModeNow(next) }, [])
  /** 从通知进委员会时换一个，让那一页按要看的立项重新打开。 */
  const [visit, setVisit] = useState(0)
  useEffect(() => {
    const target = wanted.current
    // 点了委员会的通知，打开那一次立项；点了群的通知，切到发通知的那个群。
    if (focus && focus.at !== memory.focused && focus.key.startsWith(committeeFocus)) { memory.focused = focus.at; openCase(focus.key.slice(committeeFocus.length)); choose(undefined); setVisit(focus.at); setPanel('committee') }
    else if (focus && focus.at !== memory.focused && groups.some(group => group.key === focus.key)) { memory.focused = focus.at; choose(focus.key) }
    else if (target !== undefined && wantedFrom.current !== undefined && composingNow.current !== wantedFrom.current) {
      // 另开的事建好了，但清单回来前他已经去看别的了：不拉回来，第一句也不再留在写它的那一页。
      wanted.current = undefined; wantedFrom.current = undefined
      setPending(list => list.some(item => item.key === target && item.from !== undefined) ? list.map(item => item.key === target ? { ...item, from: undefined } : item) : list)
    }
    else if (target !== undefined && groups.some(group => group.key === target)) {
      wanted.current = undefined; wantedFrom.current = undefined; choose(target)
      // 另开的事的第一句跟着过去，不再留在写它的那一页。
      setPending(list => list.some(item => item.key === target && item.from !== undefined) ? list.map(item => item.key === target ? { ...item, from: undefined } : item) : list)
    }
    else if (lost || (fresh && focus && focus.at !== memory.focused)) {
      if (focus) memory.focused = focus.at
      choose(undefined)
      setView('list')
    }
  }, [groups, choose, focus, fresh, lost, fresher, composing])

  // 总看板：和群清单一样的节奏取；没装派活脚本或取不到时当作空的。点过选项的先藏起来，不等下一轮。
  const readBoard = useCallback(() => bridge.board(), [bridge])
  const [polled, refreshBoard] = usePolled(readBoard, DISPATCH_REFRESH_MS)
  if (polled !== undefined) memory.board = polled
  // 换页回来先显示上次看到的。
  const board = polled ?? memory.board
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set())
  /** 刚点过选项的那几个问题（按 askKey 记，连是哪段对话一起）：今天的小结里也先藏起来。 */
  const [answeredAsks, setAnsweredAsks] = useState<ReadonlySet<string>>(new Set())
  const [answering, setAnswering] = useState<string>()
  const items = useMemo(() => (board?.items ?? []).filter(item => !answered.has(item.id)), [board, answered])
  const dismissed = useSyncExternalStore(subscribeDismissed, dismissedSnapshot)
  // 和总览、左栏用同一套口径，数字才对得上。
  // 原生待决定落在另开的事的副本里的，算到它所在的群名下。
  const natives = useMemo(() => sessions ? nativeAsks(nativePoints(sessions, {}, Date.now()), groups).map(ask => { const parent = groups.find(group => group.key === ask.project)?.thing?.parent; return parent === undefined ? ask : { ...ask, project: parent } }) : [], [sessions, groups, dismissed])
  const sections = useMemo(() => boardSections(items, natives), [items, natives])
  const asks = useMemo(() => askCounts(items), [items])

  const uptoId = upto !== undefined && upto.key === key ? upto.id : undefined
  const readChat = useMemo(() => key === undefined ? undefined : uptoId === undefined ? () => bridge.chat(key) : () => bridge.chat(key, uptoId), [bridge, key, uptoId])
  const [fetched, refreshChat] = usePolled(readChat, CHAT_REFRESH_MS)
  if (fetched && fetched.key === key) memory.chats.set(fetched.key, fetched)
  // 切群时先显示上次看到的，新的到了再换。
  const chat = key === undefined ? undefined : memory.chats.get(key)
  // 自己说的话在群里读回来了，就不再单独显示。
  // 带着那条消息的 id 取回来的聊天里还是没有它（记录里已经找不到了）：不再等，说一声。
  useEffect(() => {
    if (!reveal || !fetched || fetched.key !== reveal.key || uptoId !== reveal.id || fetched.messages.some(message => message.id === reveal.id)) return
    setReveal(undefined)
    setToast({ text: t('dispatch.reveal.missing'), id: Date.now() })
  }, [fetched, reveal, uptoId, t])
  useEffect(() => {
    if (!fetched) return
    setPending(list => { const next = list.filter(item => !(item.sent && item.key === fetched.key && fetched.messages.some(message => message.from === 'me' && sameText(message.text, item.text) && sameFiles(message.files, item.files)))); return next.length === list.length ? list : next })
  }, [fetched])

  /** 看改动占着聊天的位置：这个群的文件夹是 Git 仓库才有；另开的事建好了、还没收尾时有。 */
  const canChanges = info?.thing ? info.thing.state === 'open' : chat?.repo === true
  const showChanges = panel === 'changes' && info !== undefined && canChanges
  /** 看效果占着聊天的位置：后台有这项能力才有；另开的事建好了、还没收尾时有。 */
  const canPreview = bridge.previews !== undefined && info !== undefined && (!info.thing || info.thing.state === 'open')
  const showPreview = panel === 'preview' && canPreview && !fresher
  /** 自动开工占着聊天的位置：只有群有，另开的事没有。 */
  const showAuto = panel === 'auto' && info !== undefined && !info.thing && !fresher
  const showCommittee = panel === 'committee' && committee !== undefined && council !== null
  const founding = info && !info.thing ? council?.cases.find(item => item.approved?.key === info.key && item.proposal) : undefined
  const showProposal = panel === 'proposal' && council != null && founding !== undefined
  /** 本项目的岗位分工：委员会立的项目才有，后台会改才出现入口。 */
  const setProjectBot = committee?.setProjectBot
  const showProjectRoles = panel === 'projectRoles' && council != null && founding !== undefined && setProjectBot !== undefined
  /** 换了右边这一屏、刚才点的按钮没了：等新的一屏画出来，把键盘的位置放到指定的地方。 */
  /** 换了面板后焦点落在哪。画面更新、子部件自己的事都做完再移，只移这一次。 */
  const landing = useRef<string | undefined>(undefined)
  const land = useCallback((selector: string) => { landing.current = selector }, [])
  useEffect(() => {
    const selector = landing.current
    if (!selector) return
    landing.current = undefined
    page.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
  })
  /** 从岗位分工回到群聊（按钮或 Esc）：键盘的位置回到「岗位分工」按钮上。 */
  const leaveProjectRoles = useCallback(() => { setPanel('chat'); land('[data-roles]') }, [land])
  /** 项目建好了：等群出现在清单里就切过去。 */
  const openBuilt = useCallback((built: string) => { wanted.current = built; wantedFrom.current = undefined; refreshGroups() }, [refreshGroups])
  // 群聊开着时跟着群清单的节奏读它的自动开工规则：有需要他看、还没看过的结果，入口上带提醒圆点。
  const autoKey = info && !info.thing && !fresher && !showAuto && panel === 'chat' ? info.key : undefined
  const readAuto = useMemo(() => autoKey === undefined ? undefined : () => bridge.rules(autoKey), [bridge, autoKey])
  const [autoRules] = usePolled(readAuto, DISPATCH_REFRESH_MS)

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(undefined), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])
  const setDraft = useCallback((group: string, change: (text: string) => string) => {
    const next = new Map(memory.drafts), text = change(next.get(group) ?? '')
    if (text) next.set(group, text); else next.delete(group)
    memory.drafts = next
    changed()
  }, [])

  /** 哪些群在录音或等最终文字：切走再切回来也记得，这期间那个群不能改、不能发。 */
  const setSpeaking = useCallback((group: string, on: boolean) => {
    const next = new Set(memory.speaking)
    if (on) next.add(group); else next.delete(group)
    memory.speaking = next
    changed()
  }, [])
  /** 录音只换自己写在草稿末尾的那段；发送失败放回前面的旧话不动。 */
  const setSpeech = useCallback((group: string, tail: string, next: string) => {
    setDraft(group, now => now.endsWith(tail) ? now.slice(0, now.length - tail.length) + next : now)
  }, [setDraft])

  const setFiles = useCallback((group: string, change: (files: readonly Attached[]) => readonly Attached[]) => {
    const next = new Map(memory.files), files = change(next.get(group) ?? [])
    if (files.length) next.set(group, files); else next.delete(group)
    memory.files = next
    changed()
  }, [])
  /** 这个群接下来说的话是只看不改还是动手做：在页面里切过就照切的，没切过照群里上一次的。 */
  const setLook = useCallback((group: string, look: boolean) => {
    memory.looks = new Map(memory.looks).set(group, look)
    changed()
  }, [])
  const alert = useCallback((group: string, text: string) => setSayError({ key: group, text }), [])
  /** 拖进来、粘贴、点回形针选的文件都走这里：先排进待发，存好了换成正式的附件。 */
  const attach = useCallback((group: string, list: readonly File[], owner = group) => {
    if (list.length === 0) return
    const room = maxGroupFiles - (memory.files.get(group)?.length ?? 0), taken = list.slice(0, Math.max(0, room))
    if (taken.length < list.length) alert(group, t('dispatch.attach.tooMany', { max: maxGroupFiles }))
    const max = maxGroupFileBytes / 1024 / 1024
    for (const file of taken) {
      const name = file.name || t('dispatch.file.image')
      if (file.size > maxGroupFileBytes) { alert(group, t('dispatch.attach.tooBig', { name, max })); continue }
      const local = `local:${++serial}`
      setFiles(group, now => [...now, { local, name, size: file.size, image: file.type.startsWith('image/') }])
      void bridge.attach(owner, file).catch(() => 'failed' as const).then(result => {
        // 存的时候已经去掉了，就不再放回来，存下的那份也删掉。
        if (!memory.files.get(group)?.some(item => item.local === local)) { if (typeof result !== 'string') void bridge.discard(owner, result.id).catch(() => false); return }
        if (typeof result === 'string') {
          setFiles(group, now => now.filter(item => item.local !== local))
          alert(group, t(result === 'too-big' ? 'dispatch.attach.tooBig' : 'dispatch.attach.failed', { name, max }))
          return
        }
        setFiles(group, now => now.map(item => item.local === local ? { ...item, name: result.name, size: result.size, image: result.kind === 'image', file: result } : item))
      })
    }
  }, [alert, bridge, setFiles, t])

  /** aside 是从「看改动」「看效果」发的（意见、让他们修），值是随它带的附件和他亲手写的话（点名派活只看它）：不带也不清输入框里的草稿和附件，没发出去的原因交回那一页自己写。 */
  const send = useCallback(async (group: string, raw: string, look: boolean, answer?: string, aside?: { readonly files: readonly GroupFile[]; readonly named: string }): Promise<AsideSay | undefined> => {
    const text = raw.trim(), typed = answer === undefined && !aside
    // 点拍板选项只回那一句，不带待发的附件。
    const waiting = typed ? memory.files.get(group) ?? [] : []
    if (waiting.some(item => !item.file)) return undefined
    const files = aside?.files ?? waiting.map(item => item.file!)
    if ((!text && files.length === 0) || text.length > maxGroupText) return undefined
    // 群里有事等他定时，自己打的字会被后台当成对那道题的回答，等授权的也会作废：发之前现读一次，有就不发。
    if (aside) {
      const latest = await bridge.chat(group).catch(() => null)
      if (!latest) return 'failed'
      if (openAsks(latest.messages).size > 0) { refreshChat(); refreshGroups(); return 'held' }
    }
    const id = `pending:${++serial}`
    setPending(list => [...list, { id, key: group, text, at: Date.now(), sent: false, answer, ...(files.length > 0 && { files }), ...(typed && look && { look }) }])
    setSayError(undefined)
    if (typed) { setDraft(group, () => ''); setFiles(group, () => []) }
    // 点拍板选项时后台照问那一题时的来，不用带这边选的。
    const said = typed || aside ? bridge.say(group, text, undefined, files.length > 0 ? files.map(file => file.id) : undefined, look, ...(aside ? [aside.named] : [])) : bridge.say(group, text, answer)
    const result = await said.catch(() => 'failed' as const)
    if (result === 'ok') { setPending(list => list.map(item => item.id === id ? { ...item, sent: true } : item)); refreshChat(); refreshGroups(); refreshBoard(); return result }
    setPending(list => list.filter(item => item.id !== id))
    if (aside) return result
    // 发的时候又写了新的，旧的放回前面，都不丢；附件也一样。
    if (typed) {
      // 正在录音时也空一行，免得接下来听到的字和退回的话连成一句。
      if (text) setDraft(group, now => now.trim() || memory.speaking.has(group) ? `${text}\n${now}` : text)
      if (waiting.length) setFiles(group, now => [...waiting, ...now])
    }
    setSayError({ key: group, text: t(`dispatch.say.${result}`) })
    return result
  }, [bridge, refreshBoard, refreshChat, refreshGroups, setDraft, setFiles, t])
  /** 另开一件事：把第一句话（连同附件）交出去，开成了就切到那件事；没开成，话和附件放回来并说原因。 */
  const openThing = useCallback(async (parent: string, raw: string, look: boolean) => {
    const slot = newThingKey(parent), text = raw.trim()
    const waiting = memory.files.get(slot) ?? []
    if (memory.opening.has(parent) || waiting.some(item => !item.file) || !text || text.length > maxGroupText) return
    const files = waiting.map(item => item.file!)
    const id = `pending:${++serial}`
    setPending(list => [...list, { id, key: slot, text, at: Date.now(), sent: false, ...(files.length > 0 && { files }), ...(look && { look }) }])
    setSayError(undefined)
    setDraft(slot, () => ''); setFiles(slot, () => [])
    memory.opening = new Set(memory.opening).add(parent)
    changed()
    const result = await bridge.openThing(parent, text, files.length > 0 ? files.map(file => file.id) : undefined, look).catch(() => ({ state: 'failed' as const }))
    const still = new Set(memory.opening)
    still.delete(parent)
    memory.opening = still
    changed()
    if (result.state === 'ok') {
      // 还停在写这一句的页面上才切过去；已经去看别的了就不拉回来。
      const stay = composingNow.current === parent
      setPending(list => list.map(item => item.id === id ? { ...item, key: result.key, from: stay ? slot : undefined, sent: true } : item))
      if (stay) { wanted.current = result.key; wantedFrom.current = parent }
      refreshGroups(); refreshBoard()
      return
    }
    setPending(list => list.filter(item => item.id !== id))
    setDraft(slot, now => now.trim() || memory.speaking.has(slot) ? `${text}\n${now}` : text)
    if (waiting.length) setFiles(slot, now => [...waiting, ...now])
    setSayError({ key: slot, text: t(`dispatch.thing.open.${result.state}`) })
  }, [bridge, refreshBoard, refreshGroups, setDraft, setFiles, t])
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
  /** 去掉待发的附件，已经存下的那份一起删。 */
  const unattach = useCallback((group: string, local: string, owner = group) => {
    const saved = memory.files.get(group)?.find(item => item.local === local)?.file
    setFiles(group, now => now.filter(item => item.local !== local))
    if (saved) void bridge.discard(owner, saved.id).catch(() => false)
  }, [bridge, setFiles])
  const openFile = useCallback((id: string) => {
    void bridge.openFile(id).catch(() => false).then(ok => { if (!ok) setToast({ text: t('dispatch.file.openFailed'), id: Date.now() }) })
  }, [bridge, t])

  const openResult = useCallback((group: string, message: string, index: number) => {
    void bridge.openResult(group, message, index).catch(() => false).then(ok => { if (!ok) setToast({ text: t('dispatch.result.openFailed'), id: Date.now() }) })
  }, [bridge, t])

  /** 在总看板上直接点拍板的选项：只回那一题。 */
  const answerBusy = useRef(false)
  const answer = async (item: BoardItem, option: string) => {
    // 同一下连点两次时状态还没来得及变，另记一份立刻生效的。
    if (answering !== undefined || answerBusy.current) return
    answerBusy.current = true
    setAnswering(item.id)
    const result = await bridge.say(targetKey(item), option, item.source.id).catch(() => 'failed' as const)
    answerBusy.current = false
    setAnswering(undefined)
    if (result !== 'ok') { setToast({ text: t(`dispatch.say.${result}`), id: Date.now() }); return }
    setAnswered(now => new Set(now).add(item.id))
    setAnsweredAsks(now => new Set(now).add(askKey(item)))
    refreshBoard(); refreshGroups(); refreshChat()
  }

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
  /** 总看板、每日小结、决定记录、成效上点一条：派活看细节，群消息切到那个群并滚到那条。 */
  const openItem = (item: DaysTarget, event: { currentTarget: HTMLElement }) => {
    const to = targetKey(item)
    if (!hasGroup(to)) { choose(undefined); setView('list'); return }
    if (item.source.type === 'run') { open({ id: item.source.id, agent: item.from, title: item.text }, event); return }
    choose(to)
    setReveal({ key: to, id: item.source.id })
    setUpto({ key: to, id: item.source.id })
  }
  useEffect(() => { if (opened) drawer.current?.focus({ preventScroll: true }) }, [opened?.id])
  // Esc 一层一层关：先收起两种停下确认，再关滑出栏。
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (haltAsk) setHaltAsk(false)
      else if (dropAsk) setDropAsk(false)
      else if (confirm) setConfirm(false)
      else if (opened) closeDrawer()
      else if (showProjectRoles) leaveProjectRoles()
      else if (showChanges || showPreview || showAuto || showProposal) setPanel('chat')
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [haltAsk, dropAsk, confirm, opened, closeDrawer, showChanges, showPreview, showAuto, showProposal, showProjectRoles, leaveProjectRoles])

  const stop = async () => {
    if (!opened || stopping) return
    setStopping(true)
    const result = await bridge.stop(opened.id).catch(() => 'failed' as const)
    setStopping(false)
    if (result === 'failed') { setToast({ text: t(chat?.runs.some(run => run.id === opened.id) ? 'dispatch.stopFailed' : 'dispatch.stopFailedOne'), id: Date.now() }); return }
    setConfirm(false); refreshChat(); refreshGroups(); refreshBoard()
  }
  const halt = async () => {
    if (key === undefined || halting) return
    setHalting(true)
    const ok = await bridge.halt(key).catch(() => false)
    setHalting(false)
    if (!ok) { setToast({ text: t('dispatch.haltFailed'), id: Date.now() }); return }
    setHaltAsk(false); refreshChat(); refreshGroups(); refreshBoard()
  }
  /** 记下一件事已经收尾，清单读回来之前页面先按这个画。 */
  const markEnded = useCallback((thing: string, how: 'merged' | 'dropped') => { memory.ended = new Map(memory.ended).set(thing, how); changed() }, [])
  /** 正在按他说的「不要了」删的那件：它的意见一起丢，不移到项目里。 */
  const discarding = useRef<string>()
  // 不是他点「不要了」收尾的（自动开工收掉旧副本、合回了项目），没发的意见移到项目自己的「看效果」里。
  useEffect(() => {
    for (const { key, thing } of groups) if ((thing?.state === 'merged' || thing?.state === 'dropped') && key !== discarding.current) {
      const n = movePreview(key, thing.parent, bridge)
      if (n > 0) setToast({ text: t('dispatch.preview.moved', { title: thing.title, n }), id: Date.now(), ok: true })
    }
  }, [groups, bridge, t])
  /** 不要这件事了：确认过才到这里。删好了回到群聊。 */
  const drop = async () => {
    const thing = info?.thing
    if (!info || !thing || dropping) return
    setDropping(true)
    discarding.current = info.key
    const ok = await bridge.dropThing(info.key).catch(() => false)
    if (ok) forgetPreview(info.key, bridge)
    discarding.current = undefined
    setDropping(false)
    if (!ok) { setToast({ text: t('dispatch.thing.dropFailed'), id: Date.now() }); return }
    markEnded(info.key, 'dropped')
    setDropAsk(false)
    if (pickedNow.current === info.key) choose(thing.parent)
    setToast({ text: t('dispatch.thing.dropDone', { title: thing.title }), id: Date.now(), ok: true })
    refreshGroups(); refreshBoard()
  }
  /** 一件事合回了项目：它只剩记录可看，还停在它上面就回到它的对话，那里写着合到了哪。 */
  const merged = useCallback((thing: string, title: string) => {
    markEnded(thing, 'merged')
    if (pickedNow.current === thing) setPanel('chat')
    setToast({ text: t('dispatch.thing.mergeDone', { title }), id: Date.now(), ok: true })
    refreshGroups(); refreshBoard(); refreshChat()
  }, [markEnded, refreshBoard, refreshChat, refreshGroups, t])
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
  const noProjects = snapshot !== undefined && council !== undefined && family.roots.length === 0
  const hasGroup = (project: string) => groups.some(group => group.key === project)
  const quiet = () => { setOpened(undefined); setConfirm(false); setHaltAsk(false); setDropAsk(false) }
  const toCommittee = () => { quiet(); setPanel('committee'); setView('chat') }
  /** 从空状态点「前往立项」：按钮跟着那一屏没了，键盘的位置放到委员会的标题上。 */
  const goFound = () => { toCommittee(); land('[data-committee] h2') }
  return <section className={css.dispatch} data-monitor-region="dispatch" data-view={(info || all) && view === 'chat' ? 'chat' : 'list'} aria-label={t('dispatch.title')}>
    <div ref={page} className={css.page} style={pageWidth > 0 ? { '--groups': `${fit.value}px` } as CSSProperties : undefined}>
      <nav className={css.groups} data-none={noProjects ? '' : undefined} aria-label={t('dispatch.groups')}>
        <div className={css.gHead}><h2>{t('dispatch.groups')}</h2></div>
        <ul><li><BoardRowButton sections={sections} loading={board === undefined} current={all && !showCommittee} t={t} onClick={() => choose(undefined)} /></li>
          {committee && council !== null && <li data-committee=""><CommitteeRow snapshot={council} current={showCommittee} t={t} onClick={toCommittee} /></li>}
          {family.roots.map(group => <li key={group.key}><GroupRow group={group} asks={asks.get(group.key) ?? 0} current={group.key === (root?.key ?? key) && !showCommittee} now={now} t={t} onClick={() => choose(group.key)} /></li>)}</ul>
        {noProjects && <p className={css.gNone}>{t('dispatch.noProjects.list')}</p>}
      </nav>
      {pageWidth > 0 && <PaneSplit pane="groups" axis="x" label={t('resize.groups')} fit={fit} style={{ left: GROUPS_INSET + fit.value }} onResize={resize} onReset={() => resize(undefined)} />}
      {showCommittee ? <DispatchCommittee key={visit} bridge={committee} voice={bridge} snapshot={council ?? undefined} t={t} now={now} hasGroup={hasGroup} onBack={() => setView('list')} onOpenGroup={openBuilt} />
        : showProjectRoles ? <DispatchProjectRoles key={founding.id} name={founding.approved?.name ?? founding.proposal?.title ?? ''} bots={projectBots(founding)} models={council.models} t={t}
          off={council.members.filter(member => member.off).map(member => member.agent)} onChange={(kind, choice) => setProjectBot(founding.id, kind, choice)} onBack={leaveProjectRoles} />
        : showProposal ? <CommitteeProposal key={founding.id} item={founding} models={council.models} t={t} now={now} onBack={() => setPanel('chat')} />
        : info && showChanges ? <DispatchChanges key={info.key} group={info} chat={chat} bridge={bridge} t={t} now={now} onSend={(text, named) => send(info.key, text, false, undefined, { files: [], named })} onBack={() => setPanel('chat')}
          onAcceptance={id => { const task = chat?.tasks.find(row => row.id === id); if (task) { memory.cards.set(info.key, { id: task.id, done: task.state === 'done', open: true, current: currentTask(chat, info.key)?.id }); const shut = memory.closed.get(info.key); if (shut?.task) memory.closed.set(info.key, { ...shut, task: '' }) } setPanel('chat') }}
          previewUnsent={() => previewUnsent(info.key)} thing={info.thing} onMerged={() => merged(info.key, info.thing?.title ?? '')} onParent={() => { if (info.thing) { choose(info.thing.parent); setPanel('changes') } }} />
        : info && root && bridge.previews && showPreview ? <DispatchPreview key={info.key} group={info} places={[root, ...live.filter(item => item.thing?.state === 'open')]} chat={chat} previews={bridge.previews} bridge={bridge} t={t} now={now}
          onPlace={next => { choose(next); setPanel('preview') }} onSend={(text, named, files = []) => send(info.key, text, false, undefined, { files, named })} onBack={() => setPanel('chat')} onAlert={text => setToast({ text, id: Date.now() })} />
        : info && showAuto ? <DispatchAuto key={info.key} group={info} bridge={bridge} t={t} now={now} thingOf={thing => groups.find(group => group.key === thing)?.thing} onThing={(thing, changes) => { choose(thing); if (changes) setPanel('changes') }} onBack={() => setPanel('chat')} />
        : info && root && fresher ? (slot => <Chat key={slot} info={{ key: slot, name: root.name, dir: root.dir, busy: false, waiting: false }} chat={BLANK} pending={pending.filter(item => item.key === slot || item.from === slot)} draft={drafts.get(slot) ?? ''} files={attached.get(slot) ?? []} error={sayError?.key === slot ? sayError.text : undefined}
        openId={opened?.id} haltAsk={false} halting={false} now={now} t={t} bridge={bridge} rivals={NONE} titleOf={titleOf ?? (session => session.title)} onOpenSession={onOpenSession}
        newThing={{ opening: opening.has(root.key), blocked: busyThings(root, live) >= maxThings ? t('dispatch.thing.new.full', { n: maxThings }) : memory.chats.has(root.key) && memory.chats.get(root.key)!.repo !== true && live.length === 0 ? t('dispatch.thing.new.no-repo') : undefined }}
        bar={<ThingsBar root={root} live={live} closed={shut} current={info.key} fresh now={now} t={t} onPick={choose} onDropAsk={undefined} />}
        onNewThing={() => setComposing(undefined)}
        sayTo={t('dispatch.thing.sayToNew')}
        onDraft={text => { setDraft(slot, () => text); setSayError(undefined) }}
        speaking={speaking.has(slot)} onSpeaking={on => setSpeaking(slot, on)} onSpeech={(tail, next) => setSpeech(slot, tail, next)} look={looks.get(slot) ?? false} onLook={look => setLook(slot, look)}
        onSend={async text => { await openThing(root.key, text, looks.get(slot) ?? false); return undefined }} onOpen={open} onOpenFile={openFile} onOpenResult={() => {}}
        onAttach={list => attach(slot, list, root.key)} onUnattach={local => unattach(slot, local, root.key)} onAlert={text => alert(slot, text)}
        compacting={false} compacted={undefined} onCompact={() => {}} onHaltAsk={() => {}} onHalt={() => {}} onBack={() => setView('list')} onChanges={undefined}
        reveal={undefined} onRevealed={() => {}} />)(newThingKey(root.key))
        : info ? <Chat key={info.key} info={info} chat={chat} pending={pending.filter(item => item.key === info.key)} draft={drafts.get(info.key) ?? ''} files={attached.get(info.key) ?? []} error={sayError?.key === info.key ? sayError.text : undefined}
        openId={opened?.id} haltAsk={haltAsk} halting={halting} now={now} t={t} bridge={bridge}
        rivals={sessions ? rivalSessions(sessions, info.thing ? info : { dir: info.dir, sessions: [...info.sessions ?? [], ...live.flatMap(item => item.sessions ?? [])] }, now) : NONE} titleOf={titleOf ?? (session => session.title)} onOpenSession={onOpenSession}
        bar={<>{council && founding && <CommitteeStrip item={founding} models={council.models} t={t} onOpen={() => { quiet(); setPanel('proposal') }} onRoles={setProjectBot && (() => { quiet(); setPanel('projectRoles') })} />}
          {root && (live.length > 0 || shut.length > 0) && <ThingsBar root={root} live={live} closed={shut} current={info.key} now={now} t={t} onPick={choose} onDropAsk={info.thing && thingLive(info.thing) ? () => { quiet(); setDropAsk(true) } : undefined} />}</>}
        sayTo={info.thing ? t('dispatch.thing.sayTo', { title: info.thing.title }) : live.length > 0 ? t('dispatch.thing.sayToMain') : undefined}
        onNewThing={root ? () => { quiet(); setComposing(root.key) } : undefined} onMain={info.thing ? () => choose(info.thing!.parent) : undefined}
        dropAsk={dropAsk} dropping={dropping} onDropAsk={setDropAsk} onDrop={() => void drop()}
        onDraft={text => { setDraft(info.key, () => text); setSayError(undefined) }}
        speaking={speaking.has(info.key)} onSpeaking={on => setSpeaking(info.key, on)} onSpeech={(tail, next) => setSpeech(info.key, tail, next)} look={looks.get(info.key) ?? info.look === true} onLook={look => setLook(info.key, look)} onSend={(text, answer) => send(info.key, text, looks.get(info.key) ?? info.look === true, answer)} onOpen={open} onOpenFile={openFile} onOpenResult={(message, index) => openResult(info.key, message, index)}
        onJudge={bridge.judge ? async (task, criterion, verdict) => { const ok = await bridge.judge!(info.key, task, criterion, verdict).catch(() => false); refreshChat(); return ok } : undefined}
        onAttach={list => attach(info.key, list)} onUnattach={local => unattach(info.key, local)} onAlert={text => alert(info.key, text)}
        compacting={compacting.has(info.key)} compacted={freshNote(compacted.get(info.key), now)} onCompact={() => void compact(info.key)}
        onHaltAsk={on => { if (on) setDropAsk(false); setHaltAsk(on) }} onHalt={() => void halt()} onBack={() => setView('list')} onChanges={canChanges ? () => { setPanel('changes'); quiet() } : undefined} onPreview={canPreview ? () => { setPanel('preview'); quiet() } : undefined} onAuto={info.thing ? undefined : () => { setPanel('auto'); quiet() }} autoAlert={autoAlert(info.key, autoRules)}
        reveal={reveal?.key === info.key ? reveal.id : undefined} onRevealed={() => setReveal(undefined)} />
        : all ? <Board sections={sections} loading={board === undefined} noGroups={noProjects} hidden={hidden} onCommittee={committee && council ? goFound : undefined}
          groupName={project => groups.find(group => group.key === project)?.name} titleOf={titleOf ?? (session => session.title)}
          now={now} t={t} openId={opened?.id} answering={answering} onAnswer={(item, option) => void answer(item, option)} onOpenItem={openItem}
          onOpenSession={onOpenSession} onBack={() => setView('list')} mode={mode} onMode={setMode}>
          {mode === 'days' ? <DayRecapView bridge={bridge} t={t} now={now} natives={natives} answered={answeredAsks} hasGroup={hasGroup} groupName={project => groups.find(group => group.key === project)?.name} titleOf={titleOf ?? (session => session.title)}
            openId={opened?.id} onOpen={openItem} onOpenSession={onOpenSession} onOpenResult={openResult} />
            : mode === 'decisions' ? <DecisionsView bridge={bridge} t={t} now={now} hasGroup={hasGroup} onOpen={openItem} />
            : mode === 'effect' ? <EffectView bridge={bridge} t={t} openId={opened?.id} onOpen={openItem} /> : null}</Board>
        : <div className={css.chat} data-blank="" />}
    </div>
    {opened && <Drawer key={opened.id} ref_={drawer} opened={opened} live={chat?.runs.find(run => run.id === opened.id) ?? chat?.outside?.find(run => run.id === opened.id)} bridge={bridge} t={t} now={now} confirm={confirm} stopping={stopping}
      onConfirm={setConfirm} onStop={() => void stop()} onClose={closeDrawer} />}
    {toast && <p key={toast.id} className={css.toast} data-ok={toast.ok ? '' : undefined} role={toast.ok ? 'status' : 'alert'}>{toast.text}</p>}
  </section>
}

/** 「另开一件事」那一页没有聊天记录，也没有别的对话可提醒。 */
const BLANK: GroupChat = { key: '', messages: [], runs: [], outside: [], tasks: [] }
const NONE: readonly MonitorSession[] = []

function Busy() { return <span className={css.busy} aria-hidden="true"><i /><i /><i /></span> }
function Src({ agent, t }: { agent: Agent; t: WorkbenchText }) {
  return <span className={css.src} data-agent={agent}><b>{t(agentKeys[agent])}</b></span>
}

/** 群名旁的数字：有几个问题等你拍板。 */
function AskCount({ n, t }: { n: number; t: WorkbenchText }) {
  return n > 0 ? <span className={css.count} role="img" aria-label={t('dispatch.groupAsks', { n })}>{n}</span> : null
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

/** 群清单最上面的「全部项目」：一句话说清有几件等你、几件卡住、几件在推进。 */
function BoardRowButton({ sections, loading, current, t, onClick }: { sections: readonly BoardSection[]; loading: boolean; current: boolean; t: WorkbenchText; onClick: () => void }) {
  const count = (kind: BoardSection['kind']) => sections.find(section => section.kind === kind)?.rows.length ?? 0
  const ask = count('ask'), blocked = count('blocked'), running = count('running')
  const line = [ask && t('dispatch.board.summaryAsk', { ask }), blocked && t('dispatch.board.summaryBlocked', { blocked }), running && t('dispatch.board.summaryRun', { running })].filter(Boolean).join(' · ') || t(loading ? 'dispatch.board.loading' : 'dispatch.board.idle')
  return <button type="button" className={css.group} data-all="" aria-current={current ? 'true' : undefined} onClick={onClick}>
    <span className={css.gAva} aria-hidden="true">全</span>
    <span className={css.gName}><strong>{t('dispatch.board')}</strong><AskCount n={ask} t={t} /></span><time />
    <span className={css.gLast}>{line}</span>
  </button>
}

/** 总看板：标题栏切四个视图。「现在」是四段，空的不显示，等你拍板的直接给选项，其余点一下去看细节或那条群消息；每日小结和决定记录在 DispatchDays，成效在 DispatchEffect。 */
function Board({ sections, loading, noGroups, hidden, onCommittee, groupName, titleOf, now, t, openId, answering, onAnswer, onOpenItem, onOpenSession, onBack, mode, onMode, children }: {
  sections: readonly BoardSection[]; loading: boolean; noGroups: boolean
  /** 有原来的群因为不是委员会立的而不再显示。 */ hidden: boolean
  /** 去项目成立委员会；没有委员会时不给。 */ onCommittee: (() => void) | undefined
  groupName: (project: string) => string | undefined; titleOf: (session: MonitorSession) => string
  now: number; t: WorkbenchText; openId: string | undefined; answering: string | undefined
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
    const { item } = entry
    const asked = `board-${item.id}`
    const from = projectLabel(item)
    const label = item.source.type === 'run' ? t('dispatch.board.openRun', { text: item.text }) : t('dispatch.board.openMessage', { project: from, text: item.text })
    return <article className={css.bItem} data-kind={item.kind} data-agent={item.from}>
      <button type="button" className={css.bMain} aria-label={label} aria-pressed={item.source.type === 'run' ? openId === item.source.id : undefined} onClick={event => onOpenItem(item, event)}>
        <Ava who={item.from} small t={t} />
        <span className={css.bTop}><b className={css.bProj}>{from}</b><span className={css.bWho}>{t(agentKeys[item.from])}</span>
          {item.outside && <span className={css.bOut}>{t('dispatch.board.outside')}</span>}<time>{agoText(item.at, now, t)}</time></span>
        {item.kind !== 'ask' && <span className={css.bText}>{item.text}</span>}
      </button>
      {/* 能在这里直接回答的，问题要和群里一字不差地写全，不能只写精简过的一句。 */}
      {item.kind === 'ask' && <div id={asked} className={css.bAsk}>{item.permit ? <p className={css.pSay}>{item.text}</p> : <Markdown text={item.text} />}</div>}
      {/* 权限询问：要放行的那一步原文也要在这里看全，不能只给按钮。 */}
      {item.kind === 'ask' && item.permit && <div className={css.bPermit}><PermitAsk permit={item.permit} options={item.options?.length ? item.options : permitOptions} id={asked} disabled={answering !== undefined} t={t}
        labelOf={option => t('dispatch.board.answer', { project: from, option })} note={t('dispatch.permit.onceBoard')} onPick={option => onAnswer(item, option)} /></div>}
      {item.kind === 'ask' && !item.permit && item.options && item.options.length > 0 && <p className={css.choices}>
        {item.options.map((option, index) => <button type="button" key={index} className={css.btn} data-solid={index === 0 ? '' : undefined} disabled={answering !== undefined}
          aria-label={t('dispatch.board.answer', { project: from, option })} aria-describedby={item.look ? `${asked} look-${asked}` : asked} onClick={() => onAnswer(item, option)}>{option}</button>)}</p>}
      {item.look && !item.permit && item.options && item.options.length > 0 && <p className={css.asLook} id={`look-${asked}`}>{t('dispatch.look.askOn')}</p>}
    </article>
  }
  return <section className={css.chat} data-board="" aria-label={t('dispatch.board')}>
    <header className={css.cHead}>
      <button type="button" className={css.back} aria-label={t('dispatch.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.board')}</h2>
      <BoardViews mode={mode} t={t} onMode={onMode} />
    </header>
    {mode !== 'now' ? children : <div className={css.board} {...boardPanel('now')}>
      {sections.length > 0 ? sections.map(section => <section key={section.kind} className={css.bSec} data-kind={section.kind} aria-label={t(`dispatch.board.${section.kind}`)}>
        <h3>{t(`dispatch.board.${section.kind}`)}<span>{section.rows.length}</span></h3>
        <ul>{section.rows.map(entry => <li key={entry.id}>{row(entry)}</li>)}</ul>
      </section>)
        : noGroups ? <div className={css.hint} data-empty=""><h3>{t('dispatch.noProjects')}</h3><p>{t('dispatch.noProjects.why')}{hidden && t('dispatch.noProjects.kept')}</p>
          {onCommittee && <div><button type="button" className={css.btn} data-solid="" onClick={onCommittee}>{t('dispatch.noProjects.go')}</button></div>}</div>
        : <div className={css.hint}><p>{t(loading ? 'dispatch.board.loading' : 'dispatch.board.empty')}</p></div>}
    </div>}
  </section>
}

/** 群头下面的提示：别的对话也在改这个项目。只列前两个，标题点了打开那段对话；右上角能关掉。 */
function Rivals({ rivals, titleOf, onOpen, onClose, now, t }: { rivals: readonly MonitorSession[]; titleOf: (session: MonitorSession) => string; onOpen: ((session: MonitorSession) => void) | undefined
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
function GroupUse({ context, compacting, compacted, working, now, t, onCompact }: {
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
const hardBreaks = (text: string) => text.split(/(^```[\s\S]*?^```)/mu).map((part, index) => index % 2 ? part : part.replace(/([^\n])\n(?=[^\n])/gu, '$1  \n')).join('')
type ChatParts = { t: WorkbenchText; now: number; openId: string | undefined; bridge: DispatchBridge; onOpen: (opened: Opened, event: { currentTarget: HTMLElement }) => void; onSend: (text: string, answer?: string) => Promise<AsideSay | undefined>; onOpenFile: (id: string) => void
  /** 点这道拍板题的选项会按哪个来，和输入框旁现在选的不一样时才有：true 只看不改，false 动手做。 */
  askLook: (ask: GroupMessage) => boolean | undefined
  /** 打开「看效果」；带了时，最近一条总结或汇报末尾也有入口。 */
  onPreview?: (() => void) | undefined
  /** 打开某条消息的第几个成果。 */
  onOpenResult: (message: string, index: number) => void
  /** 把一句话放进输入框，不发出去。 */
  onQuote: (text: string) => void
  /** 现在这件事的验收标准：plan 是它最近一条分工消息的 id，标准跟在那条下面；open 展开任务卡看逐条结果。 */
  accept: ReadonlyMap<string, { acceptance: Acceptance; editable: boolean; open: () => void }>
  /** 总指挥给一条没法核对的标准下结论；后台没有这项能力时不带。 */
  onJudge?: ((task: string, criterion: string, verdict: 'met' | 'unmet') => Promise<boolean>) | undefined }

function Chat({ info, chat, pending, draft, files, error, look, onLook, openId, haltAsk, halting, now, t, bridge, rivals, titleOf, onOpenSession, speaking, compacting, compacted, onDraft, onSpeaking, onSpeech, onSend, onOpen, onOpenFile, onOpenResult, onJudge, onAttach, onUnattach, onAlert, onCompact, onHaltAsk, onHalt, onBack, onChanges, onPreview, onAuto, autoAlert: autoDot = false, reveal, onRevealed, bar, sayTo, newThing, onNewThing, onMain, dropAsk = false, dropping = false, onDropAsk, onDrop }: {
  /** 群头下面那一排「同时在做的事」；没有另开的事时不带。 */
  bar?: ReactNode
  /** 输入框上写的「对哪件事说」；群里只有群聊一段时不带。 */
  sayTo?: string | undefined
  /** 这一页是在写「另开一件事」的第一句：opening 正在开；blocked 是现在不能开的原因。 */
  newThing?: { opening: boolean; blocked: string | undefined } | undefined
  /** 点「另开一件事」；正在写第一句时再点就是不开了。 */
  onNewThing?: (() => void) | undefined
  /** 从另开的事回到群聊。 */
  onMain?: (() => void) | undefined
  /** 「不要了」的确认。 */
  dropAsk?: boolean; dropping?: boolean; onDropAsk?: (on: boolean) => void; onDrop?: () => void
  info: GroupInfo; chat: GroupChat | undefined; pending: readonly Pending[]; draft: string; files: readonly Attached[]; error: string | undefined
  /** 接下来说的话是不是只看不改。 */
  look: boolean; onLook: (look: boolean) => void
  /** 另外在改这个项目的对话，最近有动静的在前。 */
  rivals: readonly MonitorSession[]; titleOf: (session: MonitorSession) => string; onOpenSession: ((session: MonitorSession) => void) | undefined
  openId: string | undefined; haltAsk: boolean; halting: boolean; now: number; t: WorkbenchText; bridge: DispatchBridge
  speaking: boolean; onDraft: (text: string) => void; onSpeaking: (on: boolean) => void
  /** 把录音写在草稿末尾的 tail 换成 next。 */
  onSpeech: (tail: string, next: string) => void; onSend: ChatParts['onSend']; onOpen: ChatParts['onOpen']; onOpenFile: ChatParts['onOpenFile']; onOpenResult: ChatParts['onOpenResult']; onJudge?: ChatParts['onJudge']
  onAttach: (files: readonly File[]) => void; onUnattach: (local: string) => void; onAlert: (text: string) => void
  /** 这里点了压缩还没返回；压完的结果显示几秒。 */
  compacting: boolean; compacted: Compacted | undefined; onCompact: () => void
  onHaltAsk: (on: boolean) => void; onHalt: () => void; onBack: () => void
  /** 打开「看改动」；现在没有改动可看时不带。 */
  onChanges: (() => void) | undefined
  /** 打开「看效果」；没有这项能力时不带。 */
  onPreview?: (() => void) | undefined
  /** 自动开工的入口：只有群聊有。 */
  onAuto?: (() => void) | undefined
  /** 自动开工有需要他看、还没看过的结果。 */
  autoAlert?: boolean
  /** 从总看板点过来的那条消息：滚到它、上一层颜色，找到后告诉外面一声。 */
  reveal: string | undefined; onRevealed: () => void
}) {
  /** 这个群在「看改动」里写了还没发出去的意见有几条。 */
  const unsent = pendingNotes(info.key).length, unsentId = useId(), autoDotId = useId(), waitsId = useId()
  /** 「看效果」里还没发的，和改好了等他看一眼的意见。 */
  const waits = previewWaits(info, chat)
  /** 两处加起来没发出去的意见，写了一半的也算：不要这件事时会一起丢。 */
  const unsaid = unsentChanges(info.key) + previewUnsent(info.key)
  const messages = useMemo<readonly GroupMessage[]>(() => [...chat?.messages ?? [], ...pending.map(item => ({ id: item.id, at: item.at, from: 'me' as const, kind: 'say' as const, text: item.text, ...(item.answer !== undefined && { answer: item.answer }), ...(item.files && { files: [...item.files] }), ...(item.look && { look: item.look }) }))], [chat, pending])
  const turns = useMemo(() => groupTurns(messages), [messages])
  /** 还没回的拍板问题才给按钮。 */
  const open = useMemo(() => openAsks(messages), [messages])
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set())
  const runs = chat?.runs ?? [], claude = chat?.claude
  const busy = info.busy || runs.length > 0 || !!claude || currentTask(chat, info.key)?.acceptance?.items.some(item => item.state === 'checking') === true
  const empty = messages.length === 0 && !busy && (chat !== undefined || !info.last)
  /** 另开的事：已经合回或不要了的只看记录；没建成的也说不了话；正在准备的先不能发。 */
  const thing = info.thing
  const ended = thing?.state === 'merged' || thing?.state === 'dropped' ? thing.state : undefined
  const silent = ended !== undefined || thing?.state === 'failed', preparing = thing?.state === 'preparing'
  const fullName = thing ? `${info.name} · ${thing.title}` : info.name
  const sayToId = useId(), sayNoteId = useId()
  // 点选项照问那一题时的来：只在和输入框旁现在选的不一样时说一声。
  const said = chat?.messages
  const askLook = useCallback((ask: GroupMessage) => { const asked = lookOf(said ?? [], ask); return asked === look ? undefined : asked }, [said, look])
  /** 「看效果」看的总是现在的样子，所以入口只放在最近一条总结或汇报上。 */
  const latestDone = onPreview && messages.findLast(message => message.kind === 'summary' || message.kind === 'report')?.id

  const feed = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const stick = useRef(true)
  const [fresh, setFresh] = useState(false)
  const toBottom = useCallback(() => { const box = feed.current; if (box) box.scrollTop = box.scrollHeight; stick.current = true; setFresh(false) }, [])
  const scrolled = () => { const box = feed.current!; stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM; if (stick.current) setFresh(false) }
  const lastId = chat?.messages.at(-1)?.id, lastFrom = chat?.messages.at(-1)?.from, mine = pending.length
  const liveMark = runs.map(run => `${run.id}:${run.lastAt}`).join() + (claude ? `:${claude.lastAt}` : '')
  const seen = useRef({ lastId, mine })
  // 自己刚说了话、或本来就在看最新的，滚到底；往上翻着看时不动，只提示有新消息。
  useLayoutEffect(() => {
    const prior = seen.current
    seen.current = { lastId, mine }
    if (mine > prior.mine || stick.current) toBottom()
    else if (lastId !== prior.lastId && lastFrom !== 'me') setFresh(true)
  }, [lastId, lastFrom, mine, liveMark, toBottom])
  // 任务卡展开、收起会改变消息列表的高度：本来在看最新的，就还停在最底下。
  useLayoutEffect(() => {
    const box = feed.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { if (stick.current) box.scrollTop = box.scrollHeight })
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const box = input.current
    if (!box) return
    box.style.height = 'auto'
    box.style.height = `${box.scrollHeight}px`
  }, [draft])
  useEffect(() => { if (empty) input.current?.focus({ preventScroll: true }) }, [empty])
  // 从总看板点过来，或在任务卡上点了「卡在哪」「之前的事」：那条在缩起的旧事里就先展开，再滚过去并把焦点放上去。
  const [marked, setMarked] = useState<string>()
  const [jump, setJump] = useState<string>()
  const target = jump ?? reveal
  useLayoutEffect(() => {
    if (target === undefined || chat === undefined) return
    const fold = turns.find(turn => turn.fold && turn.messages.some(message => message.id === target))
    if (fold && !unfolded.has(fold.key)) { setUnfolded(now => new Set(now).add(fold.key)); return }
    const node = [...feed.current?.querySelectorAll<HTMLElement>('[data-msg]') ?? []].find(item => item.dataset.msg === target)
    // 手上这份聊天还没有那条（先显示的是上次看到的），等新的取回来再找；任务卡上点的那条一定是手上这份里的，找不到就算了。
    if (!node) { if (!messages.some(message => message.id === target)) { if (jump !== undefined) setJump(undefined); return } }
    else {
      // 只滚消息列表，把那条放到中间，比列表还高就从头看起。scrollIntoView 会连外面的框一起推走，底下空出一块。
      const box = feed.current!, view = box.getBoundingClientRect(), row = node.getBoundingClientRect()
      box.scrollTop += row.top - view.top - Math.max(0, (view.height - row.height) / 2)
      stick.current = false
      node.focus({ preventScroll: true })
      setMarked(target)
    }
    if (jump !== undefined) setJump(undefined)
    else onRevealed()
  }, [target, jump, chat, messages, turns, unfolded, onRevealed])
  useEffect(() => {
    if (marked === undefined) return
    const timer = setTimeout(() => setMarked(undefined), TOAST_MS)
    return () => clearTimeout(timer)
  }, [marked])
  /** 顶部三样提示关掉了哪些：按群记，切群、换页回来仍关着。 */
  const [closed, setClosed] = useState<Closed>(() => memory.closed.get(info.key) ?? {})
  /** 关掉或放回之后焦点去哪：chip 群头的「看这件事」，card 任务卡的标题，input 输入框。 */
  const refocus = useRef<'chip' | 'card' | 'input'>()
  const whole = useRef<HTMLElement>(null), chip = useRef<HTMLButtonElement>(null)
  const close = (change: Closed, focus: 'chip' | 'card' | 'input') => { const next = { ...closed, ...change }; memory.closed.set(info.key, next); setClosed(next); refocus.current = focus }
  // 被点的按钮跟着提示一起没了：把焦点交给接下来最可能用的地方，不让它掉回页面开头。
  useLayoutEffect(() => {
    const to = refocus.current
    if (!to) return
    refocus.current = undefined
    const next = to === 'chip' ? chip.current : to === 'card' ? whole.current?.querySelector<HTMLElement>('[data-task-goal]') : undefined
    ;(next ?? input.current)?.focus({ preventScroll: true })
  })
  /** 关掉之后才出现的对话照常提醒。 */
  const newRivals = rivals.filter(session => !closed.rivals?.has(session.id))
  /** 群外的活：关掉时列着的不再列，之后新派的才出现。 */
  const outside = (chat?.outside ?? []).filter(run => !closed.outside?.has(run.id))
  const tasks = chat?.tasks ?? [], current = currentTask(chat, info.key)
  const [history, setHistory] = useState<{ id: string; current: string } | undefined>(() => {
    const opened = memory.cards.get(info.key)
    if (opened?.current && opened.current !== opened.id) return { id: opened.id, current: opened.current }
  })
  const task = (history && history.current === current?.id && tasks.find(row => row.id === history.id)) || current
  const [choice, setChoice] = useState(() => memory.cards.get(info.key))
  // 做完了、又做起来了：之前手动展开或收起的就作废，下次变回来也不再用。
  const stale = task && choice && (choice.id !== task.id || choice.done !== (task.state === 'done'))
  useEffect(() => { if (stale) { memory.cards.delete(info.key); setChoice(undefined) } }, [stale, info.key])
  const cardShown = task ? cardOpen(task, choice) : false
  const toggleCard = () => { if (!task) return; if (task !== current) { setHistory(undefined); return } const next = { id: task.id, done: task.state === 'done', open: !cardShown }; memory.cards.set(info.key, next); setChoice(next) }
  /** 整张卡收走了，群头留一个小按钮能放回来；记的是这件事，换了新的事卡片照常出现。 */
  const cardHidden = task !== undefined && closed.task === task.id
  /** 收走时也得看得出这件事在等人。 */
  const cardAlarm = task && (task.state === 'waiting' || task.state === 'blocked') ? task.state : undefined
  const known = useMemo(() => new Set(messages.map(message => message.id)), [messages])
  /** 放进输入框：原来写了字就接在后面另起一行；焦点交给输入框，光标在最后。 */
  const quoted = useRef(false)
  const quote = (text: string) => {
    onDraft(draft.trim() ? `${draft.replace(/\s+$/u, '')}\n${text}` : text)
    quoted.current = true
  }
  useEffect(() => {
    const box = input.current
    if (!quoted.current || !box) return
    quoted.current = false
    box.focus({ preventScroll: true })
    box.setSelectionRange(box.value.length, box.value.length)
    box.scrollTop = box.scrollHeight
  }, [draft])
  const plans = useMemo(() => new Map(taskParts(messages).map(part =>
    [part.id, part.messages.findLast(message => message.kind === 'plan')?.id])), [messages])
  const accept = new Map<string, { acceptance: Acceptance; editable: boolean; open: () => void }>()
  for (const row of tasks) {
    if (!row.acceptance || !current) continue
    const open = () => {
      const next = { id: row.id, done: row.state === 'done', open: true }
      setHistory(row === current ? undefined : { id: row.id, current: current.id })
      memory.cards.set(info.key, next)
      setChoice(next)
      close({ task: '' }, 'card')
    }
    const entry = { acceptance: row.acceptance, editable: row === current && !silent && row.state !== 'done', open }
    accept.set(row.id, entry)
    const plan = plans.get(row.id)
    if (plan) accept.set(plan, entry)
  }
  const parts: ChatParts = { t, now, openId, bridge, onOpen, onSend, onOpenFile, onOpenResult, askLook, onPreview, onQuote: quote,
    // 他刚下了结论：就算这下全做到了，卡片也先不自己收起，结果留在眼前。
    onJudge: onJudge && (async (id, criterion, verdict) => { const ok = await onJudge(id, criterion, verdict); if (ok && task?.id === id) { const next = { id, done: task.state === 'done', open: true }; memory.cards.set(info.key, next); setChoice(next) } return ok }),
    accept }
  const ends = useMemo(() => permitEnds(messages), [messages])
  const [outsideShown, setOutsideShown] = useState<boolean>()
  const outsideIsOpen = outsideShown ?? outsideOpen(outside)
  const haltBox = useRef<HTMLDivElement>(null)
  useEffect(() => { if (haltAsk) haltBox.current?.querySelector<HTMLElement>('button:last-child')?.focus() }, [haltAsk])
  // 「不要了」的确认：焦点先落在「先留着」上，免得一下回车就删了。
  const dropBox = useRef<HTMLDivElement>(null)
  useEffect(() => { if (dropAsk) dropBox.current?.querySelector<HTMLElement>('button:last-child')?.focus() }, [dropAsk])

  /** 正在打的「@」：从哪到哪、清单里选中第几个。 */
  const [mention, setMention] = useState<{ start: number; end: number; pick: number }>()
  const options = mention ? AGENTS.filter(agent => t(agentKeys[agent]).toLowerCase().startsWith(draft.slice(mention.start + 1, mention.end).toLowerCase())) : []
  const caretTo = useRef<number>()
  useLayoutEffect(() => {
    if (caretTo.current === undefined) return
    input.current?.setSelectionRange(caretTo.current, caretTo.current)
    caretTo.current = undefined
  }, [draft])
  /** 把「@名字 」写进输入框，换掉从 start 到 end 的字。 */
  const name = (agent: Agent, start: number, end: number, spaced = false) => {
    // 从头部点进来的，前面紧挨着字就先空一格；自己打的「@」照原样。
    const lead = spaced && start > 0 && !/\s/u.test(draft[start - 1]!) ? ' ' : '', word = `${lead}@${t(agentKeys[agent])} `
    onDraft(draft.slice(0, start) + word + draft.slice(end))
    caretTo.current = start + word.length
    setMention(undefined)
    input.current?.focus({ preventScroll: true })
  }
  const typed = (value: string, caret: number) => {
    onDraft(value)
    const found = /@[^\s@]*$/u.exec(value.slice(0, caret))
    setMention(found ? { start: found.index, end: caret, pick: 0 } : undefined)
  }

  /** 话筒：开始听时记下原有草稿，边说边出的字接在它后面。 */
  const [hearing, setHearing] = useState<number>()
  const [starting, setStarting] = useState(false)
  // 点了停止、最终文字还没回来：这时也不许改，免得回来的字盖掉新写的。
  const [closing, setClosing] = useState(false)
  const voice = useRef<{ base: string; heard: string; tail: string; on: boolean; off: () => void } | null>(null)
  const alive = useRef(true)
  const latest = useRef({ onSpeaking, onSpeech, onAlert, t })
  latest.current = { onSpeaking, onSpeech, onAlert, t }
  const [caretEnd, setCaretEnd] = useState(0)
  useLayoutEffect(() => {
    const box = input.current
    if (!caretEnd || !box) return
    box.focus({ preventScroll: true })
    box.setSelectionRange(box.value.length, box.value.length)
  }, [caretEnd])
  const listen = async () => {
    if (starting || voice.current || speaking) return
    const base = draft, state = { base, heard: '', tail: '', on: true, off: () => {} }
    setStarting(true)
    onSpeaking(true)
    // 先订阅再开始听，开头几个字不漏。
    state.off = bridge.onHearing((text, done) => {
      if (!state.on) return
      if (done) { void finish(); return }
      const tail = joinSpeech(base, text).slice(base.length)
      latest.current.onSpeech(state.tail, tail)
      state.heard = text; state.tail = tail
    })
    const result = await bridge.listen().catch(() => 'failed' as const)
    if (result !== 'ok' || !alive.current) { state.on = false; state.off() }
    if (!alive.current) {
      const { onSpeaking: done, onSpeech: write } = latest.current
      if (result === 'ok') {
        void bridge.stopListening().catch(() => 'failed' as const).then(heard => {
          // 启动时已经切走：照常留下听到的字，取不回最终文字就留中间那段。
          if (heard !== 'failed') write(state.tail, joinSpeech(base, heard.text || state.heard).slice(base.length))
          done(false)
        })
      }
      else { write(state.tail, ''); done(false) }
      return
    }
    setStarting(false)
    if (result !== 'ok') { onSpeech(state.tail, ''); onSpeaking(false); onAlert(t(`dispatch.mic.${result}`)); return }
    voice.current = state
    setHearing(Date.now())
  }
  const finish = useCallback(async () => {
    const state = voice.current
    if (!state) return
    voice.current = null
    state.on = false
    state.off()
    if (alive.current) { setHearing(undefined); setClosing(true) }
    const heard = await bridge.stopListening().catch(() => 'failed' as const)
    if (alive.current) setClosing(false)
    const { onSpeaking: done, onSpeech: write, onAlert: warn, t: text } = latest.current
    // 停不下来或出错时，已经显示的字照样留着。
    if (heard === 'failed') { if (alive.current) warn(text('dispatch.mic.failed')) }
    else write(state.tail, joinSpeech(state.base, heard.text || state.heard).slice(state.base.length))
    done(false)
    if (alive.current) setCaretEnd(n => n + 1)
  }, [bridge])
  // 切群、离开页面时停下，听到的字留在原来那个群的草稿里。
  useEffect(() => { alive.current = true; return () => { alive.current = false; void finish() } }, [finish])
  const [, setClock] = useState(0)
  useEffect(() => {
    if (hearing === undefined) return
    const timer = setInterval(() => setClock(n => n + 1), 1000)
    // 录音中按 Esc 先停录音，比页面上一层层关的那套先收到。
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      event.preventDefault()
      void finish()
    }
    document.addEventListener('keydown', keydown, true)
    return () => { clearInterval(timer); document.removeEventListener('keydown', keydown, true) }
  }, [hearing, finish])

  /** 附件：回形针、拖进来、粘贴截图。 */
  const picker = useRef<HTMLInputElement>(null)
  const [drop, setDrop] = useState(false)
  // 收尾了、没建成的事不收附件。
  const carries = (event: DragEvent) => !silent && Array.from(event.dataTransfer?.types ?? []).includes('Files')
  const dragOver = (event: DragEvent<HTMLElement>) => { if (!carries(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDrop(true) }
  const dragLeave = (event: DragEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(false) }
  const dropped = (event: DragEvent<HTMLElement>) => { if (!carries(event)) return; event.preventDefault(); setDrop(false); onAttach(Array.from(event.dataTransfer.files)); input.current?.focus({ preventScroll: true }) }
  const pasted = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const list = Array.from(event.clipboardData.files)
    // 从网页、表格里复制的内容常常同时带图和字，这时照常贴字。
    if (list.length === 0 || event.clipboardData.types.includes('text/html')) return
    event.preventDefault()
    onAttach(list)
  }

  /** 超长时不发也不截，全文留在输入框里；附件还在存或在听的时候先不发。 */
  const length = draft.trim().length, tooLong = length > maxGroupText
  const saving = files.some(item => !item.file)
  // 录音中、等最终文字（包括切走前没等完的那次）时都锁住，免得回来的字盖掉新写的。
  const locked = speaking || hearing !== undefined || starting || closing
  /** 发不了的原因里要一直写着的那句：副本还在准备，或者现在不能另开。 */
  const sayNote = preparing ? t('dispatch.thing.preparing') : newThing?.blocked
  const canSend = (length > 0 || files.length > 0) && !tooLong && !saving && !locked && sayNote === undefined && !(newThing && (newThing.opening || length === 0))
  const submit = () => { if (!canSend) return; void onSend(draft); setMention(undefined); input.current?.focus({ preventScroll: true }) }
  const keydown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法选词时的回车只是上屏，不算发送，也不算选人。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (options.length > 0 && mention) {
      const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      if (move) setMention({ ...mention, pick: (mention.pick + move + options.length) % options.length })
      else if (event.key === 'Enter' || event.key === 'Tab') name(options[mention.pick] ?? options[0]!, mention.start, mention.end)
      else if (event.key === 'Escape') setMention(undefined)
      else return
      event.preventDefault()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    event.preventDefault()
    submit()
  }
  const toggle = (key: string) => setUnfolded(now => { const next = new Set(now); if (!next.delete(key)) next.add(key); return next })
  const body = (turn: GroupTurn) => turn.messages.map(message => <Message key={message.id} message={message} asking={!silent && open.has(message.id)} ended={silent && open.has(message.id) ? 'void' : ends.get(message.id)} marked={marked === message.id} latest={latestDone === message.id} parts={parts} />)

  return <section ref={whole} className={css.chat} aria-label={fullName} onDragEnter={dragOver} onDragOver={dragOver} onDragLeave={dragLeave} onDrop={dropped}>
    <header className={css.cHead}>
      <button type="button" className={css.back} aria-label={t('dispatch.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2 title={info.dir}>{info.name}</h2>{thing?.auto !== undefined && <Tag s="live">{t('dispatch.thing.auto')}</Tag>}{!thing && folderName(info.dir) !== info.name && <span className={css.cDir} title={info.dir}>{folderName(info.dir)}</span>}
      {onChanges && <button type="button" className={css.btn} data-quiet="" data-changes="" aria-label={t('dispatch.changes')} aria-describedby={unsent > 0 ? unsentId : undefined} title={t('dispatch.changes')} onClick={onChanges}><IconFilesDiffOutlineMedium size={12} /><span>{t('dispatch.changes')}</span>
        {/* 写了意见还没发就回了群聊：在入口上留个数，免得忘了。 */}
        {unsent > 0 && <b id={unsentId} className={css.count} role="img" aria-label={t('dispatch.changes.pending', { n: unsent })}>{unsent}</b>}</button>}
      {onPreview && <button type="button" className={css.btn} data-quiet="" data-changes="" data-preview="" aria-label={t('dispatch.preview')} aria-describedby={waits ? waitsId : undefined} title={t('dispatch.preview')} onClick={onPreview}><IconEyeOutlineMedium size={12} /><span>{t('dispatch.preview')}</span>
        {waits && <b id={waitsId} className={css.count} role="img" aria-label={t(waits.check ? 'dispatch.preview.toCheck' : 'dispatch.preview.pending', { n: waits.n })}>{waits.n}</b>}</button>}
      {onAuto && <button type="button" className={css.btn} data-quiet="" data-thing="" aria-label={t('dispatch.auto')} aria-describedby={autoDot ? autoDotId : undefined} title={t('dispatch.auto')} data-alert={autoDot ? '' : undefined} onClick={onAuto}>{autoDot && <i aria-hidden="true" />}<IconAlarmClockOutlineMedium size={12} /><span>{t('dispatch.auto')}</span>{autoDot && <b id={autoDotId} className={css.hidden}>{t('dispatch.auto.alert')}</b>}</button>}
      {onNewThing && <button type="button" className={css.btn} data-quiet="" data-thing="" aria-label={t('dispatch.thing.new')} aria-pressed={newThing !== undefined} title={t('dispatch.thing.new')} onClick={onNewThing}><IconPlusOutlineMedium size={12} /><span>{t('dispatch.thing.new')}</span></button>}
      {cardHidden && <button ref={chip} type="button" className={css.btn} data-quiet="" data-card="" data-state={cardAlarm} title={t('dispatch.task.showTip', { goal: task.goal })} onClick={() => close({ task: '' }, 'card')}>
        {cardAlarm && <i aria-hidden="true" />}{t('dispatch.task.show')}{cardAlarm && <span className={css.hidden}>{t('dispatch.task.showState', { state: t(`dispatch.task.state.${cardAlarm}`) })}</span>}</button>}
      {!silent && <span className={css.members} role="group" aria-label={t('dispatch.members')}>
        {AGENTS.map(agent => <button type="button" key={agent} title={t('dispatch.mentionTip', { agent: t(agentKeys[agent]) })} disabled={locked}
          onClick={() => { const box = input.current; name(agent, box?.selectionStart ?? draft.length, box?.selectionEnd ?? draft.length, true) }}>
          <Ava who={agent} small t={t} /><span className={css.mName}>{t(agentKeys[agent])}</span></button>)}
        <span title={t('dispatch.me')}><Ava who="me" small t={t} /><span className={css.mName}>{t('dispatch.me')}</span></span></span>}
      <Spent kind="day" tokens={chat?.today} line={dayTokenLine} t={t} />
      {chat?.context && !silent && <GroupUse context={chat.context} compacting={compacting} compacted={compacted} working={!!claude} now={now} t={t} onCompact={onCompact} />}
      {busy && <button type="button" className={css.btn} data-quiet="" onClick={() => onHaltAsk(true)}>{t('dispatch.halt')}</button>}
    </header>
    {haltAsk && busy && <div ref={haltBox} className={css.confirm} role="alertdialog" aria-label={t('dispatch.halt')}>
      <p><b>{t('dispatch.haltTitle', { name: fullName })}</b>{t('dispatch.haltBody')}</p>
      <div><button type="button" className={css.btn} data-danger="" disabled={halting} onClick={onHalt}>{t(halting ? 'dispatch.stopping' : 'dispatch.halt')}</button>
        <button type="button" className={css.btn} disabled={halting} onClick={() => onHaltAsk(false)}>{t('dispatch.stopNo')}</button></div>
    </div>}
    {bar}
    {dropAsk && thing && ended === undefined && <div ref={dropBox} className={css.confirm} role="alertdialog" aria-label={t('dispatch.thing.dropLabel', { title: thing.title })}>
      <p><b>{t('dispatch.thing.dropTitle', { title: thing.title })}</b>{t('dispatch.thing.dropBody')}{unsaid > 0 && t('dispatch.thing.dropNotes', { n: unsaid })}</p>
      <div><button type="button" className={css.btn} data-danger="" disabled={dropping} onClick={onDrop}>{t(dropping ? 'dispatch.thing.dropping' : 'dispatch.thing.dropYes')}</button>
        <button type="button" className={css.btn} disabled={dropping} onClick={() => onDropAsk?.(false)}>{t('dispatch.thing.dropNo')}</button></div>
    </div>}
    {chat?.context && compacted && compacted.kind !== 'ok' && <p className={css.ctxNote} data-quiet={compacted.kind === 'small' ? '' : undefined} role={compacted.kind === 'small' ? 'status' : 'alert'}>{t(`dispatch.compact.${compacted.kind}`)}</p>}
    {newRivals.length > 0 && <Rivals rivals={newRivals} titleOf={titleOf} onOpen={onOpenSession} onClose={() => close({ rivals: new Set([...closed.rivals ?? [], ...rivals.map(session => session.id)]) }, 'input')} now={now} t={t} />}
    {outside.length > 0 && <Outside runs={outside} shown={outsideIsOpen} onToggle={() => setOutsideShown(!outsideIsOpen)} onClose={() => close({ outside: new Set([...closed.outside ?? [], ...(chat?.outside ?? []).map(run => run.id)]) }, 'input')} parts={parts} />}
    {task && !cardHidden && <TaskCard key={task.id} task={task} tasks={tasks} shown={cardShown} known={known} onToggle={toggleCard} onHide={() => task !== current ? setHistory(undefined) : close({ task: task.id }, 'chip')} onReveal={setJump} parts={parts} />}
    <div className={css.feedWrap}>
      <div ref={feed} className={css.feed} onScroll={scrolled}>
        {empty && newThing ? <div className={css.hint}><h3>{t('dispatch.thing.new')}</h3><p>{t('dispatch.thing.new.body')}</p><p>{t('dispatch.thing.new.from')}</p></div>
          : empty && !thing ? <div className={css.hint}><h3>{t('dispatch.empty.title')}</h3><p>{t('dispatch.empty.body')}</p></div> : <div className={css.flow}>
          {turns.map(turn => {
            if (!turn.fold) return body(turn)
            const { say, summary } = turn.fold, shown = unfolded.has(turn.key)
            return <div key={turn.key} className={css.old} data-open={shown ? '' : undefined}>
              <button type="button" aria-expanded={shown} onClick={() => toggle(turn.key)}>
                <IconChevronRightOutlineMedium size={10} /><time>{stampText(say.at, now, t)}</time>
                {shown ? <span className={css.oSay}>{t('dispatch.fold.close')}</span> : <>
                  <span className={css.oSay}>{t('dispatch.fold.say', { text: firstSentence(saidText(say, t), 40) })}</span><Tag s="summary">{t('dispatch.kind.summary')}</Tag>
                  <span className={css.oSum}><b data-agent={summary.from}>{nameOf(summary.from, t)}</b>{firstSentence(summary.text)}</span><time>{clockText(summary.at)}</time></>}
              </button>
              {shown && body(turn)}
            </div>
          })}
          {runs.map(run => <Live key={run.id} run={run} parts={parts} />)}
          {claude && <Live key="claude" run={{ id: '', agent: 'claude', title: '', state: 'running', steps: [], startedAt: claude.startedAt, lastAt: claude.lastAt }} text={claude.text} parts={parts} />}
        </div>}
      </div>
      {fresh && <button type="button" className={css.fresh} onClick={toBottom}>{t('dispatch.fresh')}<IconChevronRightOutlineMedium size={10} /></button>}
    </div>
    {(tooLong || error) && <p className={css.sayAlert} role="alert">{tooLong ? t('dispatch.say.tooLong', { max: maxGroupText, n: length }) : error}</p>}
    {sayNote !== undefined && <p id={sayNoteId} className={css.sayAlert} data-s="wait" role="status">{sayNote}</p>}
    {silent ? <div className={css.endNote} role="note"><p>{t(ended ? `dispatch.thing.${ended}` : 'dispatch.thing.failed')}</p>{onMain && <button type="button" className={css.btn} onClick={onMain}>{t('dispatch.thing.toMain')}</button>}</div>
    : <form className={css.composer} data-look={look ? '' : undefined} data-drop={drop ? '' : undefined} onSubmit={event => { event.preventDefault(); submit() }}>
      {options.length > 0 && mention && <ul className={css.at} role="listbox" aria-label={t('dispatch.mention')}>{options.map((agent, index) =>
        // 按下时不让输入框失去焦点。
        <li key={agent} role="option" aria-selected={index === mention.pick} data-agent={agent} onMouseDown={event => { event.preventDefault(); name(agent, mention.start, mention.end) }}>
          <Ava who={agent} small t={t} />@{t(agentKeys[agent])}</li>)}</ul>}
      {thing?.auto !== undefined && <p className={css.autoNote} role="note">{t('dispatch.thing.autoNote')}</p>}
      {sayTo !== undefined && <p id={sayToId} className={css.sayTo}>{sayTo}</p>}
      {drop && <p className={css.dropHint} aria-hidden="true">{t('dispatch.attach.drop')}</p>}
      {files.length > 0 && <ul className={css.tray} aria-label={t('dispatch.attach.list')}>{files.map(item =>
        <Waiting key={item.local} item={item} bridge={bridge} t={t} onRemove={() => { onUnattach(item.local); input.current?.focus({ preventScroll: true }) }} />)}</ul>}
      <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={event => { onAttach(Array.from(event.target.files ?? [])); event.target.value = '' }} />
      <button type="button" className={css.tool} aria-label={t('dispatch.attach')} title={t('dispatch.attach')} disabled={files.length >= maxGroupFiles} onClick={() => picker.current?.click()}><IconPaperclipOutlineMedium size={16} /></button>
      <textarea ref={input} rows={1} aria-label={t('dispatch.say.label')} aria-describedby={sayTo !== undefined ? sayToId : undefined} aria-autocomplete="list" placeholder={t(hearing !== undefined ? 'dispatch.mic.placeholder' : look ? 'dispatch.look.placeholder' : newThing ? 'dispatch.thing.new.placeholder' : 'dispatch.say.placeholder')} value={draft} readOnly={locked}
        onChange={event => typed(event.target.value, event.target.selectionStart)} onKeyDown={keydown} onPaste={pasted} onBlur={() => setMention(undefined)} />
      {hearing !== undefined
        ? <button type="button" className={css.tool} data-on="" aria-label={t('dispatch.mic.stop')} title={t('dispatch.mic.stop')} onClick={() => void finish()}><IconStopFillMedium size={12} /><time>{clipTime(Date.now() - hearing)}</time></button>
        : <button type="button" className={css.tool} aria-label={t('dispatch.mic.start')} title={t('dispatch.mic.start')} disabled={locked} onClick={() => void listen()}><IconMicrophoneOutlineMedium size={16} /></button>}
      <LookPick look={look} t={t} onLook={onLook} />
      <button type="submit" className={css.btn} data-solid="" disabled={!canSend} aria-describedby={sayNote !== undefined ? sayNoteId : undefined} title={saving ? t('dispatch.attach.saving') : newThing && length === 0 && files.length > 0 ? t('dispatch.thing.new.needText') : undefined}>{t(newThing?.opening ? 'dispatch.thing.opening' : 'dispatch.say.send')}<kbd aria-hidden="true">↵</kbd></button>
    </form>}
  </section>
}

/** 状态牌沿用已有的几种样子，不另起颜色。 */
const THING_TAG: Record<Exclude<ThingLook, 'busy'>, string> = { preparing: 'live', ask: 'ask', done: 'report', idle: 'stopped', failed: 'failed', merged: 'done', dropped: 'summary' }
/** 另开的一件事的状态牌：靠文字和样式区分，不只靠颜色。 */
function ThingState({ look, t }: { look: ThingLook; t: WorkbenchText }) {
  const text = t(`dispatch.thing.state.${look}`)
  return look === 'busy' ? <span className={css.gRun}><Busy />{text}</span> : <Tag s={THING_TAG[look]}>{text}</Tag>
}

/**
 * 群头下面那一排：群聊一直在最前，后面是每件没收尾的事和它的状态，点一下切过去。已合回和不要了的收在「已收尾」里，点开只看记录。
 * 正在看的是一件没收尾的事时，右边有「不要了」。
 */
function ThingsBar({ root, live, closed, current, fresh, now, t, onPick, onDropAsk }: {
  /** 群自己（busy、waiting 只算群聊那一段）。 */
  root: GroupInfo; live: readonly GroupInfo[]; closed: readonly GroupInfo[]
  /** 正在看的那段对话的 key。 */
  current: string
  /** 正在写「另开一件事」的第一句：排在最后，前面的都不算选中。 */
  fresh?: boolean; now: number; t: WorkbenchText; onPick: (key: string) => void; onDropAsk: (() => void) | undefined
}) {
  const viewing = closed.some(item => item.key === current)
  const [open, setOpen] = useState(false)
  // 正在看的就是一件收尾了的事：清单一直开着，看得到自己在哪。
  const shown = open || viewing
  const mine = (key: string) => !fresh && key === current ? 'true' as const : undefined
  const chip = (item: GroupInfo, old = false) => {
    const thing = item.thing!, look = thingLook({ ...item, thing })
    return <li key={item.key}><button type="button" className={css.thing} data-old={old ? '' : undefined} aria-current={mine(item.key)} aria-label={t(thing.auto !== undefined ? 'dispatch.thing.pickAuto' : 'dispatch.thing.pick', { title: thing.title, state: t(`dispatch.thing.state.${look}`) })} title={thing.title} onClick={() => onPick(item.key)}>
      <b>{thing.title}</b>{thing.auto !== undefined && <Tag s="live">{t('dispatch.thing.auto')}</Tag>}<ThingState look={look} t={t} />{old && <time>{stampText(thing.closedAt ?? thing.openedAt, now, t)}</time>}</button></li>
  }
  const dropping = live.find(item => item.key === current)?.thing
  return <nav className={css.things} aria-label={t('dispatch.things')}>
    <ul>
      <li><button type="button" className={css.thing} aria-current={mine(root.key)} onClick={() => onPick(root.key)}><b>{t('dispatch.thing.main')}</b>
        {root.waiting ? <Tag s="ask">{t('dispatch.groupWaiting')}</Tag> : root.busy && <span className={css.gRun}><Busy />{t('dispatch.groupBusy')}</span>}</button></li>
      {live.map(item => chip(item))}
      {fresh && <li><span className={css.thing} data-new="" aria-current="true"><b>{t('dispatch.thing.new')}</b></span></li>}
    </ul>
    {closed.length > 0 && <button type="button" className={css.more} aria-expanded={shown} onClick={() => setOpen(!shown)}>{t('dispatch.thing.closed', { n: closed.length })}</button>}
    {onDropAsk && dropping && <button type="button" className={css.btn} data-quiet="" aria-label={t('dispatch.thing.dropLabel', { title: dropping.title })} onClick={onDropAsk}>{t('dispatch.thing.drop')}</button>}
    {shown && <ul className={css.thingsOld} aria-label={t('dispatch.thing.closedList')}>{closed.map(item => chip(item, true))}</ul>}
  </nav>
}

/** 输入框旁的两段切换：这句话是动手做还是只看不改。按下时不抢输入框的焦点；用键盘时左右键换。 */
function LookPick({ look, t, onLook }: { look: boolean; t: WorkbenchText; onLook: (look: boolean) => void }) {
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    onLook(!look)
    event.currentTarget.querySelector<HTMLElement>(`[data-look="${!look}"]`)?.focus({ preventScroll: true })
  }
  return <div className={css.look} role="radiogroup" aria-label={t('dispatch.look.label')} onKeyDown={keydown}>{[false, true].map(value =>
    <button type="button" key={String(value)} role="radio" aria-checked={look === value} tabIndex={look === value ? 0 : -1} data-look={value} title={t(value ? 'dispatch.look.onTip' : 'dispatch.look.offTip')}
      onMouseDown={event => event.preventDefault()} onClick={() => onLook(value)}>{t(value ? 'dispatch.look.on' : 'dispatch.look.off')}</button>)}</div>
}

function Message({ message, asking, ended, marked, latest, parts }: { message: GroupMessage; asking: boolean
  /** 是最近一条总结或汇报：末尾带「看效果」。 */
  latest: boolean
  /** 只有权限询问有：最后怎么了。 */
  ended?: PermitEnd | undefined; marked: boolean; parts: ChatParts }) {
  const { t, now } = parts
  const accept = parts.accept.get(message.accept ?? message.id)
  /** 权限询问点过一下就不能再点，免得连点放行两次；没发出去再放开。 */
  const [picked, setPicked] = useState(false), pickedNow = useRef(false)
  const pick = (option: string) => {
    if (pickedNow.current) return
    pickedNow.current = true; setPicked(true)
    void parts.onSend(option, message.id).then(result => result === 'ok', () => false).then(ok => { if (!ok) { pickedNow.current = false; setPicked(false) } })
  }
  const who = message.from, time = <time>{stampText(message.at, now, t)}</time>
  const bubble = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => bubble.current ? markMentions(bubble.current, t) : undefined, [message.text, t])
  const anchor = { 'data-msg': message.id, 'data-reveal': marked ? '' : undefined, tabIndex: -1 }
  // 记下的长期要求：居中的一行小字，不算谁说的话。
  if (message.kind === 'note' && message.id.startsWith(charterPrefix)) return <details className={css.charter} {...anchor}>
    <summary><IconChevronRightOutlineMedium size={10} />{t('dispatch.committee.charter')}</summary><p>{message.text}</p></details>
  if (message.kind === 'note') return <p className={css.note} {...anchor} role="note">{t('dispatch.note', { text: message.text })}</p>
  if (who === 'me') return <article className={css.msg} {...anchor} data-mine="" data-agent="me" data-wait={message.id.startsWith('pending:') ? '' : undefined}>
    <Ava who="me" t={t} /><div className={css.mBody}><p className={css.mWho}><span className={css.hidden}>{t('dispatch.me')}</span>{message.look && !message.query && <Tag s="look">{t('dispatch.look.on')}</Tag>}{time}</p><div ref={bubble} className={css.bubble}>
      {message.files && message.files.length > 0 && <ul className={css.sent} aria-label={t('dispatch.attach.sent')}>{message.files.map(file => <li key={file.id}><Sent file={file} parts={parts} /></li>)}</ul>}
      {message.text}</div></div></article>
  const kind = message.kind === 'ask' && !asking ? 'asked' : message.kind
  /** Claude Code 被权限拦住的一步：原文放代码框，不当 Markdown 画；点选项不分只看还是动手，不写那句说明。 */
  const permit = message.kind === 'ask' ? message.permit : undefined
  const choosing = !permit && asking && message.options !== undefined && message.options.length > 0
  const asLook = choosing ? parts.askLook(message) : undefined, lookNote = `look-${message.id}`
  const run = message.run
  // 监控台自己算出来的话（答进度、用量超线）没有调模型，不用 Claude Code 的头像和名字。
  const monitor = kind === 'status'
  return <article className={css.msg} {...anchor} data-agent={monitor ? 'monitor' : who} data-kind={kind} data-permit={permit ? '' : undefined} data-over={message.over ? '' : undefined}>
    {monitor ? <span className={css.ava} data-agent="monitor" aria-hidden="true">{t('dispatch.monitorShort')}</span> : <Ava who={who} t={t} />}
    <div className={css.mBody}>
      <p className={css.mWho}><b>{monitor ? t('dispatch.monitor') : t(agentKeys[who])}</b>{permit ? <Tag s={kind}>{t(`dispatch.permit.${asking ? 'wait' : ended ?? 'denied'}`)}</Tag> : kind !== 'say' && kind !== 'status' && <Tag s={kind}>{t(`dispatch.kind.${kind}`)}</Tag>}{time}</p>
      <div ref={bubble} className={css.bubble} data-more={run ? '' : undefined}>
        <div>{message.kind === 'plan' && message.goal && <p className={css.goal}><b>{t('dispatch.goal')}</b>{message.goal}</p>}
          {permit ? <><p id={`permit-${message.id}`} className={css.pSay}>{message.text}</p>
            <PermitAsk permit={permit} options={asking ? message.options?.length ? message.options : permitOptions : undefined} id={`permit-${message.id}`} disabled={picked} t={t} note={t('dispatch.permit.once')} onPick={pick} /></>
            : <Markdown text={hardBreaks(message.text)} />}
          {message.tasks && message.tasks.length > 0 && <dl className={css.plan}>{message.tasks.map((task, index) =>
            <div key={index} data-agent={task.from}><dt>{task.from === 'claude' ? t('dispatch.self') : t(agentKeys[task.from])}</dt><dd>{task.text}</dd></div>)}</dl>}
          {choosing && <p className={css.choices}>
            {message.options!.map((option, index) => <button type="button" key={index} className={css.btn} data-solid={index === 0 ? '' : undefined} aria-describedby={asLook === undefined ? undefined : lookNote} onClick={() => void parts.onSend(option, message.id)}>{option}</button>)}
            <span>{t('dispatch.orReply')}</span></p>}
          {asLook !== undefined && <p id={lookNote} className={css.asLook}>{t(asLook ? 'dispatch.look.askOn' : 'dispatch.look.askOff')}</p>}
        </div>
        {run && <button type="button" className={css.more} aria-pressed={parts.openId === run} onClick={event => parts.onOpen({ id: run, agent: who, title: firstSentence(message.text) }, event)}>{t('dispatch.detail')}<IconChevronRightOutlineMedium size={10} /></button>}
      </div>
      {accept && message.kind === 'plan' && <AcceptancePlan acceptance={accept.acceptance} t={t} onEdit={accept.editable ? () => parts.onQuote(t('dispatch.accept.editText')) : undefined} />}
      {message.accept !== undefined && accept && <button type="button" className={`${css.btn} ${css.mLook}`} onClick={accept.open}>{t('dispatch.accept.result')}<IconChevronRightOutlineMedium size={10} /></button>}
      {message.results && message.results.length > 0 && <Results results={message.results} onOpen={index => parts.onOpenResult(message.id, index)} t={t} />}
      {latest && parts.onPreview && <button type="button" className={`${css.btn} ${css.mLook}`} onClick={parts.onPreview}><IconEyeOutlineMedium size={12} />{t('dispatch.preview')}</button>}
    </div>
  </article>
}

/**
 * 权限询问要做的那一步：工具名和原文。原文放在代码框里按纯文本显示，一个字符都不改，换行和空格照原样；长的在框里滚，底下留一条「下面还有」。
 * 带 options 时是还等着：下面两个按钮一样醒目，不替人选好，也不自动聚焦。不带时是已经答过或失效了：原文折成一行，点了展开。
 */
function PermitAsk({ permit, options, id, disabled, note, labelOf, onPick, t }: {
  permit: GroupPermit; options: readonly string[] | undefined
  /** 那句说明的元素 id，按钮靠它和原文框说清放行的是什么。 */
  id: string; disabled: boolean
  /** 按钮后面那句话。 */
  note: string; labelOf?: (option: string) => string; onPick: (option: string) => void; t: WorkbenchText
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
      {options.map((option, index) => <button type="button" key={index} className={css.btn} disabled={disabled} aria-label={labelOf?.(option)} aria-describedby={`${id} ${step}`} onClick={() => onPick(option)}>{option}</button>)}
      <span>{note}</span>{size.long && <span className={css.pLong}>{t('dispatch.permit.long')}</span>}</p>}
  </>
}

/**
 * 花掉的用量：任务卡上是这件事三家合计，群头上是这个项目今天合计。和上下文用量是两种数：这里带「用了」「今天」两个字、单位前空一格、不带量条。
 * 超过提醒线换警示色；停在上面（鼠标或键盘）说清这个数是什么、各家多少。
 */
function Spent({ kind, tokens, line, t }: { kind: 'task' | 'day'; tokens: GroupTokens | undefined; line: number; t: WorkbenchText }) {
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

/**
 * 任务卡：固定在消息上方，不跟着滚。一行是目标和状态；展开是最新要求、做到哪、卡在哪、成果。
 * 右边「之前的事」列出更早的几件，点一条回到那件事开头的消息；最右的关闭把整张卡收走，群头的「看这件事」再放回来。
 */
function TaskCard({ task, tasks, shown, known, onToggle, onHide, onReveal, parts }: {
  task: GroupTask; tasks: readonly GroupTask[]; shown: boolean
  /** 手上这份聊天里有的消息；开头那条已经不在里面的旧事点不了。 */
  known: ReadonlySet<string>; onToggle: () => void
  /** 整张卡收走，把地方让给对话。 */
  onHide: () => void; onReveal: (message: string) => void; parts: ChatParts
}) {
  const { t, now } = parts
  const past = tasks.filter(row => row.id !== task.id), blocked = task.blocked, accept = task.acceptance
  /** 还有没做到或没法核对的，就不写「做完了」，旁边的进度已经说清差几条。 */
  const left = accept?.items.some(item => item.state === 'unmet' || item.state === 'unsure') === true
  const loadImage = useCallback((image: string) => parts.bridge.preview(image), [parts.bridge]), judge = parts.onJudge
  const steps = <><dt>{t('dispatch.task.steps')}</dt>
        <dd>{task.steps.length > 0 ? <ul className={css.tSteps}>{task.steps.map((step, index) => <li key={index} data-agent={step.from} data-state={step.state}>
          <Ava who={step.from} small t={t} /><span><span className={css.hidden}>{t(agentKeys[step.from])}：</span>{step.text}</span>
          <b>{step.state === 'running' && <Busy />}{t(`dispatch.task.step.${step.state}`)}</b></li>)}</ul> : t(`dispatch.task.bare.${task.state}`)}</dd>
        {task.results.length > 0 && <><dt>{t('dispatch.results')}</dt><dd>
          <Results results={task.results} onOpen={index => { const result = task.results[index]!; parts.onOpenResult(result.message, result.index) }} t={t} /></dd></>}</>
  const [pastShown, setPastShown] = useState(false)
  const listed = pastShown && past.length > 0
  return <section className={css.task} data-open={shown ? '' : undefined} data-state={task.state} aria-label={t('dispatch.task')}>
    <header className={css.tHead}>
      <button type="button" className={css.tGoal} data-task-goal="" aria-expanded={shown} title={task.goal} onClick={onToggle}><IconChevronRightOutlineMedium size={10} /><strong>{task.goal}</strong></button>
      {!(left && task.state === 'done') && <Tag s={taskTag[task.state]}>{t(`dispatch.task.state.${task.state}`)}</Tag>}
      {accept && <span className={css.tSum}><AcceptanceSum acceptance={accept} t={t} /></span>}
      <Spent kind="task" tokens={task.tokens} line={taskTokenLine} t={t} />
      {past.length > 0 && <button type="button" className={css.btn} data-quiet="" aria-expanded={listed} onClick={() => setPastShown(!listed)}>{t('dispatch.task.past')}</button>}
      <button type="button" className={css.x} aria-label={t('dispatch.task.hide')} title={t('dispatch.task.hide')} onClick={onHide}><IconCloseOutlineMedium size={10} /></button>
    </header>
    {/* 看之前的事时把地方让给清单，标题行仍是现在这件。 */}
    {(shown || listed) && <div className={css.tBody}>
      {shown && !listed && <><dl className={css.tFacts} data-top={accept ? '' : undefined}>
        {/* 卡住的地方最要紧，排在最前，卡片矮的时候也不用滚就看得到。 */}
        {blocked && <><dt>{t('dispatch.task.blocked')}</dt><dd>
          <button type="button" className={css.tBlock} aria-label={t('dispatch.task.reveal', { text: firstSentence(blocked.text, 120) })} disabled={!known.has(blocked.message)} onClick={() => onReveal(blocked.message)}>
            <span>{firstSentence(blocked.text, 120)}</span><IconChevronRightOutlineMedium size={10} /></button></dd></>}
        {task.latest && <><dt>{t('dispatch.task.latest')}</dt><dd className={css.tLatest} title={task.latest.text}>{task.latest.text}</dd></>}
        {!accept && steps}</dl>
      {/* 做到什么算完：独立的一块，排在最新要求后、做到哪前。 */}
      {accept && <><div className={css.tAccept}><DispatchAcceptance acceptance={accept} t={t} loadImage={loadImage} onQuote={parts.onQuote} editable={parts.accept.get(task.id)?.editable === true} bare
        onJudge={judge && ((criterion, verdict) => judge(task.id, criterion, verdict))} /></div>
        <dl className={css.tFacts} data-rest="">{steps}</dl></>}</>}
      {listed && <ul className={css.tPast} aria-label={t('dispatch.task.past')}>{past.map(item => {
        const gone = !known.has(item.id), used = tokenSum(item.tokens)
        return <li key={item.id}><button type="button" className={css.tOld} disabled={gone} title={gone ? t('dispatch.task.pastGone') : undefined} onClick={() => onReveal(item.id)}>
          <span className={css.tOldTop}><strong>{item.goal}</strong><Tag s={taskTag[item.state]}>{t(`dispatch.task.state.${item.state}`)}</Tag></span><time>{stampText(item.lastAt, now, t)}</time>
          {item.summary && <span className={css.tOldSum}>{firstSentence(item.summary)}</span>}
          {used !== undefined && <span className={css.tOldUse} data-over={used > taskTokenLine ? '' : undefined}>{t('dispatch.tokens.task', { n: tokensText(used) })}</span>}
        </button></li>
      })}</ul>}
    </div>}
  </section>
}

/** 发过的一个附件：图片显示缩略图，取不到时和别的文件一样显示成卡片；点了用系统程序打开。 */
function Sent({ file, parts }: { file: GroupFile; parts: ChatParts }) {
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
function Waiting({ item, bridge, t, onRemove }: { item: Attached; bridge: DispatchBridge; t: WorkbenchText; onRemove: () => void }) {
  const url = usePreview(bridge, item.image && item.file ? item.file.id : undefined)
  const saving = !item.file
  return <li className={css.chip} data-image={item.image && url ? '' : undefined} data-wait={saving ? '' : undefined} aria-busy={saving} title={item.name}>
    {item.image && url ? <img src={url} alt={item.name} /> : <>
      <IconDeliverDocMedium size={14} /><span><b>{item.name}</b><small>{saving ? t('dispatch.attach.saving') : sizeText(item.size)}</small></span></>}
    <button type="button" className={css.x} aria-label={t('dispatch.attach.remove', { name: item.name })} title={t('dispatch.attach.remove', { name: item.name })} onClick={onRemove}><IconCloseOutlineMedium size={10} /></button>
  </li>
}

/** 正在干的一条：虚线框，内容原地换。Claude Code 自己那条没有细节可看。 */
function Live({ run, text, parts }: { run: Pick<DispatchRun, 'id' | 'title' | 'state' | 'steps' | 'startedAt' | 'lastAt' | 'context'> & { agent: Agent }; text?: string; parts: ChatParts }) {
  const { t, now } = parts
  const stalled = stalledMinutes(run, now)
  const openIt = run.id ? (event: { currentTarget: HTMLElement }) => parts.onOpen({ id: run.id, agent: run.agent, title: run.title }, event) : undefined
  return <article className={css.msg} data-agent={run.agent} data-kind="live">
    <Ava who={run.agent} t={t} />
    <div className={css.mBody}>
      <p className={css.mWho}><b>{t(agentKeys[run.agent])}</b><Tag s="live">{t('dispatch.kind.live')}</Tag><time>{t('dispatch.updated', { time: clockText(run.lastAt) })}</time></p>
      <div className={css.bubble} data-live="">
        <p>{text || nowText(run.steps, t) || t('dispatch.now.none')}</p>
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
function Outside({ runs, shown, onToggle, onClose, parts }: { runs: readonly DispatchRun[]; shown: boolean; onToggle: () => void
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
        <time>{state === 'run' ? t('dispatch.worked', { span: spanText(now - run.startedAt, t) }) : t('dispatch.returned', { time: clockText(ended) })}</time>
      </button></li>
    })}</ul>}
  </section>
}

function Drawer({ opened, live, bridge, t, now, confirm, stopping, onConfirm, onStop, onClose, ref_ }: {
  opened: Opened; live: DispatchRun | undefined; bridge: DispatchBridge; t: WorkbenchText; now: number; confirm: boolean; stopping: boolean
  onConfirm: (on: boolean) => void; onStop: () => void; onClose: () => void; ref_: React.RefObject<HTMLElement>
}) {
  const readDetail = useMemo(() => () => bridge.detail(opened.id), [bridge, opened.id])
  const [fetched] = usePolled<DispatchDetail | null>(readDetail, DISPATCH_REFRESH_MS)
  // 细节没取到（或这一轮失败）时先用聊天里那一份。
  const lastDetail = useRef<DispatchDetail>()
  if (fetched) lastDetail.current = fetched
  const detail = lastDetail.current
  const run = detail?.run ?? live
  const running = run?.state === 'running'
  const state = run && runState[run.state]
  const agent = run?.agent ?? opened.agent, title = run?.title || opened.title, model = run ? modelName(run.model) : ''
  const steps = useMemo(() => run ? [...plainSteps(run.steps, t, true, run.state === 'running')].reverse() : [], [run, t])
  const stalled = run && stalledMinutes(run, now)
  const ended = run && !running ? run.endedAt ?? run.lastAt : undefined
  const time = run ? spanText((ended ?? now) - run.startedAt, t) : ''
  const ago = !run || !running || stalled !== undefined ? '' : t('dispatch.lastMove', { text: now - run.lastAt < 60_000 ? t('dispatch.just') : t('dispatch.ago', { span: spanText(now - run.lastAt, t) }) })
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
      {!run ? <p className={css.none}>{t(fetched === null ? 'dispatch.detailMissing' : 'dispatch.detailLoading')}</p> : running ? <>
        <section className={css.sec}><h3>{t('dispatch.sec.now')}<span>{ago}</span></h3>
          <p className={css.nowBig}>{nowText(run.steps, t) || t('dispatch.now.none')}</p>
          <p className={css.lFacts}><span>{t('dispatch.spent', { span: time })}</span>{run.files > 0 && <span>{t('dispatch.files', { count: run.files })}</span>}{run.context && <RunUse use={run.context} t={t} />}</p></section>
        {trail && <section className={css.sec}><h3>{t('dispatch.sec.steps')}<span>{t('dispatch.sent', { time: clockText(run.startedAt) })}</span></h3>{trail}</section>}
      </> : <dl className={css.facts}>
        <dt>{t('dispatch.fact.agent')}</dt><dd><Src agent={agent} t={t} />{model && <span className={css.model}>{model}</span>}</dd>
        <dt>{t('dispatch.fact.time')}</dt><dd><span className={css.span}><span>{t('dispatch.sent', { time: clockText(run.startedAt) })}</span><i />
          <span>{t('dispatch.returned', { time: clockText(ended!) })} · {t('dispatch.used', { span: time })}</span></span></dd>
        {run.context && <><dt>{t('dispatch.fact.context')}</dt><dd className={css.lFacts}><RunUse use={run.context} bare t={t} /></dd></>}
      </dl>}
      {report && <section className={css.sec}><h3>{t('dispatch.sec.report')}{ended !== undefined && <span>{clockText(ended)}</span>}</h3>{report}</section>}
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
