import { posts } from '../../shared/room-posts.ts'
import { forwardRef, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { botModels, currentStage, daysSince, doneText, waitText, formatText, invalidReview, projectRole, botAccess, botBlocks, buildSteps, modelText, canAddNote, canGoWithout, clashes, committeeAgents, docsNewer, releaseLine, costText, handoffFiles, maxBots, maxName, maxNote, maxNotes, maxResearch, milestoneDate, onlyMerge, nameProblem, openingText, progressSections, projectBots, projectWait, releases, underway, schedule, type Bot, type BotChange, type BotChoice, type BotKind, type CommitteeAgent, type CommitteeBridge, type CommitteeCase, type CommitteeSnapshot, type CommitteeView, type ProjectProgress, type ProjectStage, type Proposal, type Release, type Trial } from '../../shared/committee.ts'
import { openingSentence } from '../../shared/sentence.ts'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText, type DispatchBridge, type GroupFile } from '../../shared/dispatch.ts'
import { IconCheckOutlineMedium, IconCloseOutlineMedium, IconDeliverDocMedium, IconMicrophoneOutlineMedium, IconPanelLeftOutlineMedium, IconPaperclipOutlineMedium, IconPlusOutlineMedium, IconStopFillMedium } from '../primitives/icons/index.tsx'
import { writeClipboard } from '../primitives/clipboard.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { Ava, Markdown, sameDispatchData, Tag } from './DispatchParts.tsx'
import { effortText, ROLE_SAVED_MS } from './DispatchRoles.tsx'
import { agentKeys, clockText, dispatchAgents, firstSentence, keepEffort, spanText, stampText } from './monitor/dispatch-view.ts'
import { isComposing, isEscape } from './monitor/keys.ts'
import { noteGone, joinOld, keepNotes, noteChanged, noteFailed, noteMoved, useNotes, wordOf, wordsOf } from './monitor/notes.ts'
import css from './DispatchPage.module.css'
import { stretch, useAppear, bringIntoView } from '../motion.ts'
import own from './DispatchCommittee.module.css'

type Waiting = { local: string; name: string; file?: GroupFile }
/** 一次立项里写了还没交的：追问的回答、改过的调研问题和查法、补充说明、项目名、提出修改的字和它是不是开着。 */
interface Unsent { answers: Record<string, string>; others: Record<string, string>; question?: string | undefined; deep?: boolean | undefined; note?: string | undefined; /** 正在交的那句补充：框里已经清空，存着的等后台收下了才删，中间断电也不丢。 */ handing?: string | undefined; name?: string | undefined; release?: Release | undefined; revise?: string | undefined; revising: boolean }
/** 各次立项没交的，按编号记，互不相干；换页再回来还在。 */
const memory: { unsent: Map<string, Unsent> } = { unsent: new Map() }
/** 正在看哪一份、是不是停在批准前确认：清单和右边那一页共用，换页再回来还停在原处。open 空着是还没选过，null 是新立项。 */
interface Shown { open?: string | null | undefined; confirming: boolean }
let shown: Shown = { confirming: false }
const shownViews = new Set<() => void>()
const watchShown = (view: () => void) => { shownViews.add(view); return () => { shownViews.delete(view) } }
const setShown = (next: Shown) => { shown = next; for (const view of shownViews) view() }
/** 打开一份立项，null 是新立项。清单里点的、点了系统提醒的都走这里。 */
export function openCase(id: string | null) { setShown({ open: id, confirming: false }) }
const setConfirming = (confirming: boolean) => setShown({ ...shown, confirming })
/** 现在该看哪一份：没选过就看清单上的第一份，一份也没有就写新想法。 */
export function useOpenCase(snapshot: CommitteeSnapshot | undefined): string | null | undefined {
  const { open } = useSyncExternalStore(watchShown, () => shown), first = snapshot && (listCases(snapshot)[0]?.items[0]?.id ?? null)
  // 定下来就不再跟着清单换顺序；一份也没有时先不定。
  useEffect(() => { if (open === undefined && first) openCase(first) }, [open, first])
  return open === undefined ? first : open
}
const unsentOf = (id: string): Unsent => memory.unsent.get(id) ?? { answers: {}, others: {}, revising: false }
const answersOf = (id: string) => `answers:${id}` as const, reviseOf = (id: string) => `revise:${id}` as const, noteOf = (id: string) => `note:${id}` as const
/** done 是交上去了、不立项了：马上删掉存着的。 */
const keepUnsent = (id: string, change: Partial<Unsent>, done = false) => { memory.unsent.set(id, { ...unsentOf(id), ...change }); for (const place of [answersOf(id), noteOf(id), reviseOf(id)]) noteChanged(place, done); for (const view of unsentViews) view() }
/** 回答和要查的问题正在交的立项：记着是在哪一步交的；交完以前不收新的改动，也不再交一次，免得后写的跟着清掉。交成了的（handed）等页面读到它离开了那一步才放开：换页回来先拿到的可能还是旧的样子。 */
const handing = new Map<string, CommitteeCase['stage']>(), handed = new Set<string>()
/** 没交成的补充可能在换页以后才放回来，正开着的那个输入框也要跟着更新。 */
const unsentViews = new Set<() => void>()
const watchUnsent = (view: () => void) => { unsentViews.add(view); return () => { unsentViews.delete(view) } }
const NO_ANSWERS = { answers: {}, others: {} } satisfies Partial<Unsent>, NO_LOOKUP = { question: undefined, deep: undefined } satisfies Partial<Unsent>, NO_NOTE = { note: undefined, handing: undefined } satisfies Partial<Unsent>, NO_REVISE = { name: undefined, revise: undefined, revising: false } satisfies Partial<Unsent>
/** 调研的问题或查法改过。 */
const askEdited = ({ question, deep }: Unsent) => question !== undefined || deep !== undefined
keepNotes('answers', {
  read: id => { const now = unsentOf(id), { answers, others, question, deep } = now; return Object.keys(answers).length > 0 || Object.values(others).some(text => text.trim()) || askEdited(now) ? { answers, others, ...(question !== undefined && { question }), ...(deep !== undefined && { deep }) } : null },
  put: (id, value) => { const now = unsentOf(id); memory.unsent.set(id, { ...now, question: wordOf(value.question) === undefined ? now.question : joinOld(wordOf(value.question)!, now.question), deep: now.deep ?? (typeof value.deep === 'boolean' ? value.deep : undefined), answers: { ...wordsOf(value.answers), ...now.answers }, others: { ...now.others, ...Object.fromEntries(Object.entries(wordsOf(value.others)).map(([key, text]) => [key, joinOld(text, now.others[key])])) } }) },
})
/** 没交成的在前，这期间又写的接在后面。 */
const joinNotes = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join('\n')
keepNotes('note', {
  read: id => { const { note, handing } = unsentOf(id), text = joinNotes(handing, note); return text.trim() ? { text } : null },
  put: (id, value) => { const now = unsentOf(id); memory.unsent.set(id, { ...now, note: joinOld(wordOf(value.text), now.note) || undefined }) },
})
/** 写了没交的补充，立项书已经写好了：接到「提出修改」里，打开给他看。 */
function noteToRevise({ id, reviseKept }: CommitteeCase, note: string) {
  const now = unsentOf(id)
  memory.unsent.set(id, { ...now, ...NO_NOTE, revise: [now.revise ?? reviseKept, note.trim()].filter(Boolean).join('\n'), revising: true })
  noteMoved(noteOf(id), reviseOf(id))
}
// 批准前改过的项目名和修改意见放在一起：都是立项书上还没交的。
keepNotes('revise', {
  read: id => { const { revise, revising, name, release } = unsentOf(id); return revise?.trim() || name !== undefined || release !== undefined ? { ...(revise?.trim() && { text: revise, open: revising }), ...(name !== undefined && { name }), ...(release !== undefined && { release }) } : null },
  put: (id, value) => { const now = unsentOf(id), text = wordOf(value.text); memory.unsent.set(id, { ...now, name: now.name ?? wordOf(value.name), release: now.release ?? releases.find(way => way === value.release), ...(text?.trim() && { revise: joinOld(text, now.revise), revising: now.revising || value.open === true }) }) },
})
export function resetCommitteeMemory(draft = '') { setShown({ confirming: false }); memory.unsent = new Map(); handing.clear(); handed.clear(); idea = { draft, files: [], again: [], sending: false, mic: 'off' } }
/** 点了底下「还有几样没做」：滚到第一处还没做的，光标也放过去。 */
function goTo(target: HTMLElement | null | undefined) {
  bringIntoView(target, 'center')
  target?.focus({ preventScroll: true })
}

let serial = 0

/** 从批准那天（没批准就从今天）起第几天，写成「12月30日」。 */
function dateText(base: number, days: number, t: WorkbenchText) {
  const date = milestoneDate(base, days)
  return t('dispatch.committee.date', { m: date.getMonth() + 1, d: date.getDate() })
}
/** 几点恢复：不是今天就带上日期，本周额度常要等几天。 */
const backText = (at: number, now: number, t: WorkbenchText) => new Date(at).toDateString() === new Date(now).toDateString() ? clockText(at) : `${dateText(at, 0, t)} ${clockText(at)}`
const names = (agents: readonly CommitteeAgent[], t: WorkbenchText) => agents.map(agent => t(agentKeys[agent])).join('、')
export const titleOf = (item: CommitteeCase) => item.approved?.name ?? item.proposal?.title ?? firstSentence(item.idea)
/** 各家都评估完了，只差汇总。汇总停在半路、汇总那家额度用完时，后台不再标 merging，照席位认。 */
const assessed = (item: CommitteeCase) => item.merging === true || (item.seats.length > 0 && item.seats.every(seat => seat.state !== 'reading'))
/** 资料查完了（或没查成），等着自动开始评估：多半是名额满了，也可能是工具暂时不能用。 */
const queued = (item: CommitteeCase) => item.stage === 'researching' && item.research?.state !== 'running'

/** 左栏的几段：等他处理的在前，其次进行中、已立项的、搁置的；空的不出现。 */
export function listCases({ cases, waiting }: CommitteeSnapshot) {
  const kindOf = (item: CommitteeCase) => waiting.includes(item.id) ? 'waiting' : item.stage === 'started' ? 'done' : item.stage === 'shelved' ? 'shelved' : 'running'
  // 等他处理的和菜单栏排得一样，等得最久的在前。
  const inOrder = [...cases].sort((a, b) => waiting.indexOf(a.id) - waiting.indexOf(b.id))
  return (['waiting', 'running', 'done', 'shelved'] as const).map(kind => ({ kind, items: (kind === 'waiting' ? inOrder : cases).filter(item => kindOf(item) === kind) })).filter(group => group.items.length > 0)
}
/** 交接到哪一步：还没交过、打开过但没看到会话、已经接手。没认出会话、进度文档却动过的，也是接手了。 */
const handoffOf = (item: CommitteeCase) => { const handoff = item.approved?.handoff; return !handoff ? 'ready' : handoff.session === undefined && !(item.progress && underway(item.progress)) ? 'sent' : 'taken' }

/** 立项的现状。没有这项能力的后台不取，也不重画。 */
export function useCommittee(bridge: CommitteeBridge | undefined): CommitteeSnapshot | null | undefined {
  const [snapshot, setSnapshot] = useState<CommitteeSnapshot | null>()
  useEffect(() => {
    if (!bridge) return
    let live = true, asked = 0, shown = 0
    const load = () => { const turn = ++asked; void bridge.read().then(next => { if (live && turn > shown) { shown = turn; setSnapshot(old => sameDispatchData(old, next) ? old : next) } }, () => {}) }
    load()
    const off = bridge.onChange(load)
    // 他去 Claude 里发了开场白再回来，或者刚才没读成：回到窗口时再读一次。
    window.addEventListener('focus', load)
    return () => { live = false; off(); window.removeEventListener('focus', load) }
  }, [bridge])
  return bridge ? snapshot : null
}

/** 这一次在等哪几家的额度。 */
const outOf = (item: CommitteeCase, snapshot: CommitteeSnapshot | undefined) => snapshot?.members.filter(member => item.missing ? item.missing.includes(member.agent) : member.out) ?? []

/** 现成的办法试到哪了。 */
const trialState = ({ until, enough }: NonNullable<CommitteeCase['trying']>, now: number) => enough ? 'enough' : until <= now ? 'due' : 'on'

/** 清单里每一份下面那句：现在到哪了。 */
export function caseLine(item: CommitteeCase, snapshot: CommitteeSnapshot, t: WorkbenchText, now = Date.now()): string {
  if (item.reviseWaiting) return t('dispatch.committee.reviseWaiting', { agent: names(item.reviseWaiting, t) })
  if (item.revising) return t('dispatch.committee.revising')
  if (item.paused) {
    if (item.stage === 'scoping') return t('dispatch.committee.research.paused')
    if (item.stage === 'preparing') return t(item.trouble ? 'dispatch.committee.ask.trouble' : 'dispatch.committee.ask.paused')
    return t(assessed(item) ? item.trouble ? 'dispatch.committee.meet.mergeTrouble' : 'dispatch.committee.rowMergePaused' : item.trouble ? 'dispatch.committee.meet.trouble' : 'dispatch.committee.rowPaused')
  }
  switch (item.stage) {
    case 'preparing': return t('dispatch.committee.rowPreparing')
    case 'asking': return item.questions.length > 0 ? t('dispatch.committee.ask.title', { n: item.questions.length }) : t('dispatch.committee.ask.titleStart')
    case 'scoping': return t('dispatch.committee.rowScoping')
    case 'confirming': return t('dispatch.committee.rowConfirming')
    case 'researching': return t(!queued(item) ? 'dispatch.committee.rowResearching' : item.research?.state === 'done' ? 'dispatch.committee.rowResearched' : item.research?.state === 'failed' ? 'dispatch.committee.rowResearchFailed' : 'dispatch.committee.rowQueued')
    case 'waiting': return t('dispatch.committee.rowWaiting', { agent: names(outOf(item, snapshot).map(member => member.agent), t) })
    case 'meeting': return assessed(item) ? t('dispatch.committee.rowMerging') : t('dispatch.committee.rowMeeting', { n: item.seats.filter(seat => seat.state === 'done').length })
    case 'ready': return t('dispatch.committee.rowReady')
    case 'shelved': return item.trying ? t(`dispatch.committee.trial.row.${trialState(item.trying, now)}`, { date: dateText(item.trying.until, 0, t) }) : t('dispatch.committee.rowShelved')
    case 'building': return t(item.build?.broken ? 'dispatch.committee.rowBroken' : 'dispatch.committee.rowBuilding')
    case 'started': { const progress = progressOf(item), line = progress && progressLine(progress, now, t); if (line) return line }
      return t(item.folderGone ? 'dispatch.committee.handoff.gone' : ({ ready: 'dispatch.committee.rowStarted', sent: 'dispatch.committee.rowSent', taken: 'dispatch.committee.rowTaken' } as const)[handoffOf(item)])
  }
}

/** 交给 Claude 以后的项目进度。 */
const progressOf = (item: CommitteeCase) => item.stage === 'started' && !item.folderGone && handoffOf(item) === 'taken' ? item.progress : undefined
/** 做到第几个阶段，页面顶上和清单都用这一句。 */
function stageText({ stages }: ProjectProgress, stage: ProjectStage | undefined, t: WorkbenchText) {
  if (!stage) return t('dispatch.committee.go.done', { total: stages.length })
  return stage.state === '未开始' ? t(stages.some(({ state }) => state !== '未开始') ? 'dispatch.committee.go.notYet' : 'dispatch.committee.go.fresh', { n: stage.n }) : t('dispatch.committee.go.doing', { n: stage.n, total: stages.length })
}
/** 清单上的一句：做到第几阶段，或者在等他。认不出阶段、也没写等他的，没有这一句。 */
function progressLine(progress: ProjectProgress, now: number, t: WorkbenchText) {
  const stage = currentStage(progress), wait = projectWait(progress), days = daysSince(wait?.since, now), n = stage?.n ?? 0
  if (wait && 'stage' in wait) return t('dispatch.committee.go.check', { n })
  if (wait) return days > 0 ? t('dispatch.committee.go.waited', { days }) : stage ? t('dispatch.committee.go.waiting', { n }) : t('dispatch.committee.go.waitingOnly')
  if (!progress.stages.length) return
  if (!stage && progress.left?.length) return t('dispatch.committee.go.doneLeft', { left: progress.left.length })
  return stageText(progress, stage, t)
}
/** 总览「等你处理」里的一行：停下来等他的项目。 */
export function projectRow(item: CommitteeCase, now: number, t: WorkbenchText) {
  const wait = item.progress && projectWait(item.progress)
  if (!wait || item.stage !== 'started') return
  return { id: item.id, title: titleOf(item), days: daysSince(wait.since, now), session: item.approved?.handoff?.session,
    text: 'stage' in wait ? t('dispatch.committee.go.check', { n: wait.stage.n }) : wait.items.length > 1 ? t('dispatch.committee.go.awaitMany', { n: wait.items.length }) : wait.items[0]!.text }
}

/** 选中的那一份立项：走到哪一步就显示哪一步；没选中的就是写新想法。 */
export function DispatchCommittee({ bridge, voice, snapshot, t, now, open, list }: {
  bridge: CommitteeBridge
  /** 说话输入用的那一份。 */
  voice: DispatchBridge
  snapshot: CommitteeSnapshot | undefined; t: WorkbenchText; now: number
  /** 正在看哪一份，null 是新立项。 */
  open: string | null | undefined
  /** 立项清单收起来了，或窗口窄成了抽屉：这里放打开它的按钮。 */
  list?: ReactNode
}) {
  /** moved 是把没交的补充移进「提出修改」几次：和放回来一样，要重新取一次写着的。 */
  const [failed, setFailed] = useState<false | 'failed' | 'research.refused'>(false), [moved, setMoved] = useState(0), returned = useNotes(voice.project) + moved
  // 立项已经往下走了的，存着的回答、要查的问题、修改意见就不用了。
  useEffect(() => {
    for (const item of snapshot?.cases ?? []) {
      const { id, stage } = item, unsent = unsentOf(id), { answers, others, note, name, release } = unsent
      const before = stage === 'preparing' || stage === 'asking', asks = before || stage === 'scoping' || stage === 'confirming' || stage === 'shelved' && !item.proposal
      if (!before && Object.keys(answers).length + Object.keys(others).length > 0) keepUnsent(id, NO_ANSWERS, true)
      if (!asks && askEdited(unsent)) keepUnsent(id, NO_LOOKUP, true)
      // 修改意见留着：可能是批准还没返回时刚写的，改立项书时还用得上。
      if (stage === 'started' && (name ?? note ?? release) !== undefined) keepUnsent(id, { ...NO_NOTE, name: undefined, release: undefined }, true)
      else if ((stage === 'ready' || stage === 'shelved' && item.proposal) && !item.revising && note?.trim()) { noteToRevise(item, note); setMoved(n => n + 1) }
    }
  }, [snapshot, returned, failed])
  useEffect(() => {
    if (snapshot) for (const id of handed) if (snapshot.cases.find(item => item.id === id)?.stage !== handing.get(id)) { handing.delete(id); handed.delete(id) }
  }, [snapshot])
  const { confirming } = useSyncExternalStore(watchShown, () => shown)
  useEffect(() => setFailed(false), [open, confirming])
  const latest = useRef(open)
  latest.current = open
  /** 做一件事，没做成就说一声。已经换到别的立项的不说，免得算到那一份头上。 */
  const act = async (work: Promise<boolean>, says: 'failed' | 'research.refused' = 'failed') => { const from = latest.current; setFailed(false); const ok = await work.catch(() => false); if (!ok && latest.current === from) setFailed(says); return ok }
  /** 交上去的回答和要查的问题：交完以前不再收新的，没交成就放开。 */
  const hand = ({ id, stage }: CommitteeCase, work: () => Promise<boolean>, done: Partial<Unsent>, says?: 'research.refused') => {
    if (handing.has(id)) return
    handing.set(id, stage)
    void act(work(), says).then(ok => { if (!ok) { handing.delete(id); return } handed.add(id); keepUnsent(id, done, true) })
  }
  const item = snapshot?.cases.find(entry => entry.id === open)
  // 停在确认这一步时关掉了岗位用的助手：退回立项书，先换掉。填好的项目名还在。
  const off = snapshot?.members.filter(member => member.off).map(member => member.agent) ?? [], gone = item?.proposal?.bots.some(bot => off.includes(bot.agent)) === true
  // 现在不能评估、创建项目的原因；stop 还包括同时评估的已经满了。
  const blocked = snapshot?.blocked && t(`dispatch.committee.blocked.${snapshot.blocked}`), stop = blocked ?? (snapshot?.busy ? t('dispatch.committee.busy') : undefined)
  useEffect(() => { if ((gone || blocked) && confirming) setConfirming(false) }, [gone, blocked, confirming])
  const sure = !gone && !blocked && confirming && item?.proposal !== undefined && (item.stage === 'ready' || item.stage === 'shelved')
  const screen = !item ? 'home' : sure ? 'confirm' : item.stage

  // 换了一屏：刚才点的按钮没了，焦点放到这一屏的标题上，键盘接着往下走。人在别处就不抢。
  const title = useRef<HTMLHeadingElement>(null), place = `${screen}:${screen === 'researching' ? item?.research?.state : item?.proposal?.version ?? 0}`, last = useRef(place)
  useLayoutEffect(() => {
    if (last.current === place) return
    last.current = place
    if (document.activeElement === null || document.activeElement === document.body) title.current?.focus({ preventScroll: true })
  }, [place])

  const drop = (shelved: boolean) => { if (item) void act(bridge.drop(item.id, shelved)).then(ok => { if (ok) { keepUnsent(item.id, { ...NO_ANSWERS, ...NO_LOOKUP, ...NO_NOTE, ...NO_REVISE }, true); memory.unsent.delete(item.id); for (const place of [answersOf(item.id), noteOf(item.id), reviseOf(item.id)]) noteGone(place); if (latest.current === item.id) { if (shelved) openCase(null); else setShown({ confirming: false }) } } }) }
  const body = () => {
    if (!snapshot) return <div className={own.body}><p className={own.dim}>{t('dispatch.detailLoading')}</p></div>
    if (!item) return <Home snapshot={snapshot} stop={stop} bridge={bridge} voice={voice} t={t} now={now} />
    const carryOn = () => void act(bridge.carryOn(item.id))
    const shelve = () => void act(bridge.shelve(item.id))
    if (item.stage === 'preparing' || item.stage === 'scoping') return <Preparing item={item} snapshot={snapshot} stop={stop} now={now} t={t} onCarryOn={carryOn} />
    if (item.stage === 'asking') return <Questions key={item.id} item={item} snapshot={snapshot} stop={stop} now={now} returned={returned} t={t} onGo={answers => hand(item, () => bridge.meet(item.id, answers), NO_ANSWERS)} />
    if (item.stage === 'confirming') return <Lookup key={item.id} item={item} snapshot={snapshot} blocked={blocked} now={now} returned={returned} t={t} onShelve={shelve}
      onGo={research => hand(item, () => bridge.lookup(item.id, research), NO_LOOKUP, ...(research ? ['research.refused' as const] : []))} />
    if (item.stage === 'researching') return <Researching item={item} snapshot={snapshot} blocked={blocked} now={now} t={t} onCarryOn={carryOn} />
    if (item.stage === 'waiting') return <Quota item={item} snapshot={snapshot} stop={stop} now={now} t={t} onSettle={how => void act(bridge.settle(item.id, how))} />
    if (item.stage === 'meeting') return <Meeting item={item} snapshot={snapshot} stop={stop} now={now} t={t} onCarryOn={carryOn} />
    if (item.stage === 'building' && item.approved) return <Building item={item} models={snapshot.models} blocked={blocked} now={now} t={t} onResume={() => void act(bridge.resume(item.id))} onBack={() => void act(bridge.back(item.id))} />
    if (!item.proposal) return <Shelved item={item} snapshot={snapshot} blocked={blocked} now={now} t={t} onCarryOn={carryOn} />
    if (sure) return <Confirm key={item.id} item={item} proposal={item.proposal} home={snapshot.home} models={snapshot.models} bridge={bridge} now={now} t={t} onBack={() => setConfirming(false)}
      onApprove={async (name, release) => { if (await act(bridge.approve(item.id, name, snapshot.home, release))) setConfirming(false) }} />
    if (item.stage === 'started') return <ProposalView key={item.id} item={item} proposal={item.proposal} t={t} now={now}
      lead={<Handoff item={item} bridge={bridge} models={snapshot.models} off={off} now={now} t={t} onBack={() => void act(bridge.back(item.id))} />} />
    return <ProposalView key={item.id} item={item} proposal={item.proposal} models={snapshot.models} off={off} t={t} now={now}
      onPick={(dispute, option) => void act(bridge.pick(item.id, dispute, option))} onBot={(kind, change) => act(bridge.setBot(item.id, kind, change)).then(ok => ok ? 'ok' : 'failed')}
      foot={focusProblem => <div><Actions key={item.id} item={item} returned={returned} proposal={item.proposal!} off={off} blocked={blocked} now={now} t={t} onProblem={focusProblem} onApprove={() => setConfirming(true)} onTry={how => void act(bridge.tryFirst(item.id, how))}
        onRevise={text => act(bridge.revise(item.id, text))} onStay={() => void act(bridge.settle(item.id, 'without'))} onShelve={item.stage === 'ready' ? shelve : undefined} onDrop={item.stage === 'shelved' ? () => drop(true) : undefined} /></div>} />
  }
  return <section className={css.chat} data-committee={screen} aria-label={item ? titleOf(item) : t('dispatch.list.new')}>
    <header className={`${css.cHead} ${own.head}`}>
      {list}
      <h2 ref={title} tabIndex={-1}>{item ? titleOf(item) : t('dispatch.list.new')}</h2>
      {item && <CaseTag item={item} now={now} t={t} />}
      {item?.proposal && item.proposal.version > 1 && <span className={css.cDir}>{t('dispatch.committee.version', { n: item.proposal.version })}</span>}
    </header>
    {body()}
    {failed && (failed === 'failed' || item?.stage === 'confirming') && <p className={css.sayAlert} role="alert">{t(`dispatch.committee.${failed}`)}</p>}
    {item?.stage === 'shelved' && !item.proposal && <DropBar key={`delete:${item.id}`} saved t={t} onDrop={() => drop(true)} />}
    {item && canAddNote(item.stage) && <DropBar key={`drop:${item.id}`} t={t} onDrop={() => drop(false)}>
      <NoteBox key={item.id} item={item} t={t} onNote={text => { keepUnsent(item.id, { note: undefined, handing: text }); return act(bridge.note(item.id, text).catch(() => false).then(ok => {
        keepUnsent(item.id, { handing: undefined, ...(!ok && { note: joinNotes(text, unsentOf(item.id).note) }) }, ok)
        return ok
      })) }} /></DropBar>}
  </section>
}

/** 做好了打勾，正在做是实心块，还没做是空框，断了是叉；旁边都另有文字。 */
function Mark({ state }: { state: 'done' | 'doing' | 'todo' | 'broken' }) {
  return <i key={state} className={own.mark} data-appear="" data-state={state} aria-hidden="true">{state === 'done' ? <IconCheckOutlineMedium size={10} /> : state === 'broken' ? <IconCloseOutlineMedium size={10} /> : null}</i>
}
const stageTags = { preparing: 'live', asking: 'ask', scoping: 'live', confirming: 'ask', researching: 'live', waiting: 'live', meeting: 'live', ready: 'ask', shelved: 'stopped', building: 'live' } as const
const handoffTags = { ready: ['ask', 'toHand'], sent: ['ask', 'sent'], taken: ['report', 'taken'] } as const
function CaseTag({ item, now, t }: { item: CommitteeCase; now: number; t: WorkbenchText }) {
  if (item.revising) return <Tag s="live">{t(item.reviseWaiting ? 'dispatch.committee.stage.waiting' : 'dispatch.committee.stage.revising')}</Tag>
  if (item.paused) return <Tag s="ask">{t('dispatch.committee.stage.paused')}</Tag>
  if (queued(item)) return <Tag s="live">{t('dispatch.committee.stage.queued')}</Tag>
  if (item.trying) { const state = trialState(item.trying, now); return <Tag s={({ on: 'stopped', due: 'ask', enough: 'report' } as const)[state]}>{t(`dispatch.committee.trial.tag.${state}`)}</Tag> }
  if (item.stage === 'started' && item.folderGone) return <Tag s="failed">{t('dispatch.committee.stage.gone')}</Tag>
  const progress = progressOf(item)
  if (progress && projectWait(progress)) return <Tag s="ask">{t('dispatch.committee.stage.await')}</Tag>
  if (item.stage === 'started') { const [s, text] = handoffTags[handoffOf(item)]; return <Tag s={s}>{t(`dispatch.committee.stage.${text}`)}</Tag> }
  return item.build?.broken ? <Tag s="failed">{t('dispatch.committee.stage.broken')}</Tag> : <Tag s={stageTags[item.stage]}>{t(`dispatch.committee.stage.${item.stage}`)}</Tag>
}

/** 这一版刚改的地方。 */
function Changed({ on, t }: { on: boolean | undefined; t: WorkbenchText }) { return on ? <> <Tag s="plan">{t('dispatch.committee.changed')}</Tag></> : null }

/** 中间圆点用不换行空格粘在前一段后面，折行时从下一段开头。 */
const DOT = '\u00A0· '

/** 新立项：写想法的框、提交以后的流程和三位委员。 */
function Home({ snapshot, stop, bridge, voice, t, now }: { snapshot: CommitteeSnapshot; stop: string | undefined; bridge: CommitteeBridge; voice: DispatchBridge; t: WorkbenchText; now: number }) {
  return <div className={own.body}><div className={own.flow}>
    <div className={own.start}>
      <IdeaBox bridge={bridge} voice={voice} stop={stop} t={t} />
      <section className={css.bSec}><h3>{t('dispatch.committee.flow')}</h3>
        <ol className={own.will}>{(['ask', 'research', 'meet', 'read', 'handoff'] as const).map(step => <li key={step}><span>{t(`dispatch.committee.flow.${step}`)}<small>{t(`dispatch.committee.flow.${step}Note`)}</small></span></li>)}</ol></section>
    </div>
    <ul className={own.members} aria-label={t('dispatch.committee.members')}>{snapshot.members.map(member => <li key={member.agent} data-agent={member.agent}>
      <Ava who={member.agent} t={t} /><span><b>{t(agentKeys[member.agent])}</b><small>{member.model}</small><small data-off={member.out || member.off ? '' : undefined}>{member.off ? t('dispatch.committee.off') : !member.out ? t('dispatch.committee.canJoin') : member.backAt === undefined ? t('dispatch.committee.outUnknown') : t('dispatch.committee.backAt', { time: backText(member.backAt, now, t) })}</small></span></li>)}</ul>
  </div></div>
}

/** 首页写到一半的想法。传附件、说话、提交都可能在换页以后才有结果，所以放在页面外面，回来的那一页也跟着更新。 */
interface Idea { draft: string; files: readonly Waiting[]; /** 重开前放过的附件，只剩名字，要重新放。 */ again: readonly string[]; sending: boolean; mic: 'off' | 'starting' | 'on' | 'closing'; error?: string | undefined }
let idea: Idea = { draft: '', files: [], again: [], sending: false, mic: 'off' }
const ideaViews = new Set<() => void>()
const watchIdea = (view: () => void) => { ideaViews.add(view); return () => { ideaViews.delete(view) } }
const setIdea = (change: Partial<Idea>, done = false) => { idea = { ...idea, ...change }; noteChanged('idea', done); for (const view of ideaViews) view() }
keepNotes('idea', {
  read: () => { const files = [...idea.files.map(file => file.name), ...idea.again]; return idea.draft.trim() || files.length > 0 ? { text: idea.draft, files } : null },
  put: (_, value) => {
    const text = wordOf(value.text) ?? '', again = Array.isArray(value.files) ? value.files.filter(name => typeof name === 'string') : []
    if (!text.trim() && again.length === 0) return
    setIdea({ draft: joinOld(text, idea.draft), again: [...idea.again, ...again] })
  },
})
const setDraft = (draft: string) => setIdea({ draft })
const setError = (error: string | undefined) => setIdea({ error })
const setFiles = (change: (files: readonly Waiting[]) => readonly Waiting[]) => setIdea({ files: change(idea.files) })

/** 说想法的输入框：字多，单独占一行。 */
function IdeaBox({ bridge, voice, stop, t }: { bridge: CommitteeBridge; voice: DispatchBridge; /** 现在不能开始的原因。 */ stop: string | undefined; t: WorkbenchText }) {
  const { draft, files, again, sending, mic, error } = useSyncExternalStore(watchIdea, () => idea), lost = noteFailed('idea') && (draft.trim() !== '' || files.length > 0)
  const input = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null)
  // 离开时把提示收掉，回来不再看到旧的；离开后才出的错，回来还能看到。
  useEffect(() => () => setError(undefined), [])
  const speech = useSpeech(voice, t)
  const attach = (list: readonly File[]) => {
    if (sending) return
    const taken = list.slice(0, Math.max(0, maxGroupFiles - idea.files.length)), max = maxGroupFileBytes / 1024 / 1024
    setError(taken.length < list.length ? t('dispatch.attach.tooMany', { max: maxGroupFiles }) : undefined)
    for (const file of taken) {
      if (file.size > maxGroupFileBytes) { setError(t('dispatch.attach.tooBig', { name: file.name, max })); continue }
      const local = `idea:${++serial}`
      setFiles(now => [...now, { local, name: file.name }]); setIdea({ again: idea.again.filter(name => name !== file.name) })
      void bridge.attach(file).catch(() => 'failed' as const).then(saved => {
        if (typeof saved === 'string') { setFiles(now => now.filter(item => item.local !== local)); setError(t(saved === 'too-big' ? 'dispatch.attach.tooBig' : 'dispatch.attach.failed', { name: file.name, max })) }
        else if (idea.files.some(item => item.local === local)) setFiles(now => now.map(item => item.local === local ? { ...item, file: saved } : item))
        else void bridge.discard(saved.id).catch(() => false)
      })
    }
  }
  const remove = (item: Waiting) => { setFiles(now => now.filter(other => other.local !== item.local)); if (item.file) void bridge.discard(item.file.id).catch(() => false); input.current?.focus({ preventScroll: true }) }
  const length = draft.trim().length, tooLong = length > maxGroupText
  const ready = length > 0 && !tooLong && !sending && mic === 'off' && files.every(item => item.file)
  const submit = async () => {
    if (!ready || stop) return
    setIdea({ sending: true, error: undefined })
    const id = await bridge.begin(draft.trim(), files.map(item => item.file!.id)).catch(() => null)
    if (id === null) { setIdea({ sending: false, error: t('dispatch.committee.failed') }); return }
    setIdea({ sending: false, draft: '', files: [], again: [] }, true)
    // 等的时候已经去看别的立项了，就不拉回来。
    if (!shown.open) openCase(id)
  }
  const keydown = (event: KeyboardEvent) => { if (event.key === 'Enter' && !event.shiftKey && !isComposing(event)) { event.preventDefault(); void submit() } }
  const alert = tooLong ? t('dispatch.say.tooLong', { max: maxGroupText, n: length }) : error
  return <div>
    <form className={`${css.composer} ${own.idea}`} onSubmit={event => { event.preventDefault(); void submit() }}
      onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); attach(Array.from(event.dataTransfer.files)) }}>
      {files.length > 0 && <ul className={css.tray} aria-label={t('dispatch.attach.list')}>{files.map(item => <li key={item.local} className={css.chip} data-wait={item.file ? undefined : ''}><IconDeliverDocMedium size={14} /><span><b>{item.name}</b></span>
        <button type="button" className={css.x} aria-label={t('dispatch.attach.remove', { name: item.name })} onClick={() => remove(item)}><IconCloseOutlineMedium size={10} /></button></li>)}</ul>}
      <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={event => { attach(Array.from(event.target.files ?? [])); event.target.value = '' }} />
      <textarea ref={input} rows={3} aria-label={t('dispatch.committee.idea')} placeholder={t(mic === 'on' ? 'dispatch.mic.placeholder' : 'dispatch.committee.placeholder')} value={draft} readOnly={sending || mic !== 'off'}
        onChange={event => { setIdea({ draft: event.target.value, error: undefined, ...(!event.target.value && { again: [] }) }) }} onKeyDown={keydown} onPaste={event => { const list = Array.from(event.clipboardData.files); if (list.length > 0 && !event.clipboardData.types.includes('text/html')) { event.preventDefault(); attach(list) } }} />
      <button type="button" className={css.tool} aria-label={t('dispatch.attach')} title={t('dispatch.attach')} disabled={sending || files.length >= maxGroupFiles} onClick={() => picker.current?.click()}><IconPaperclipOutlineMedium size={16} /></button>
      {mic === 'on'
        ? <button type="button" className={css.tool} data-on="" aria-label={t('dispatch.mic.stop')} title={t('dispatch.mic.stop')} onClick={() => void speech.stop()}><IconStopFillMedium size={12} /></button>
        : <button type="button" className={css.tool} aria-label={t('dispatch.mic.start')} title={t('dispatch.mic.start')} disabled={sending || mic !== 'off'} onClick={() => void speech.start()}><IconMicrophoneOutlineMedium size={16} /></button>}
      <button type="submit" className={css.btn} data-solid="" disabled={!ready || stop !== undefined}>{t('dispatch.committee.begin')}<kbd aria-hidden="true">↵</kbd></button>
    </form>
    {alert ? <p className={own.alert} role="alert">{alert}</p> : stop && <p className={own.alert} role="status">{stop}</p>}
    {again.length > 0 && <p className={own.alert} role="status">{t('project.files.again', { names: again.join('、') })}</p>}
    {lost && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}
  </div>
}

/** 说话输入：边说边出字，接在原来写的后面；停下或离开这一页就收尾。 */
function useSpeech(voice: DispatchBridge, t: WorkbenchText) {
  const live = useRef<{ base: string; heard: string; off: () => void } | null>(null), alive = useRef(true)
  const stop = useCallback(async () => {
    const now = live.current
    if (!now) return
    live.current = null; now.off()
    // 收尾要等一会儿，这期间换页回来也不能改字或提交，免得被最后这段盖掉。
    setIdea({ mic: 'closing' })
    const heard = await voice.stopListening().catch(() => 'failed' as const)
    setIdea({ mic: 'off', draft: now.base + (heard === 'failed' ? now.heard : heard.text || now.heard) })
  }, [voice])
  const start = async () => {
    const now = { base: idea.draft, heard: '', off: () => {} }
    setIdea({ mic: 'starting' })
    now.off = voice.onHearing((text, done) => { if (done) { void stop(); return } now.heard = text; setDraft(now.base + text) })
    const result = await voice.listen().catch(() => 'failed' as const)
    if (result !== 'ok') { now.off(); setIdea({ mic: 'off', error: t(`dispatch.mic.${result}`) }); return }
    live.current = now
    if (alive.current) setIdea({ mic: 'on' }); else void stop()
  }
  useEffect(() => { alive.current = true; return () => { alive.current = false; void stop() } }, [stop])
  return { start, stop }
}

/** 每一步共用的两栏：左边是这一步要看、要做的，右边是资料；窄了资料排到下面，整页一起滚。 */
function Desk({ side, wide, children }: { side: ReactNode; /** 右边内容多、大窗口里再分两列；不写就是左边字少的几步，两栏分得匀一点。 */ wide?: boolean; children: ReactNode }) {
  return <div className={own.desk} data-wide={wide ? '' : undefined} data-even={wide ? undefined : ''}><div className={own.body}><div className={own.flow}>{children}</div></div><aside className={own.side}>{side}</aside></div>
}

const flow = ['answer', 'research', 'assess', 'read', 'build', 'handoff'] as const
/** 整个立项走到第几步。 */
function Flow({ at, t }: { at: typeof flow[number]; t: WorkbenchText }) {
  const current = flow.indexOf(at)
  return <ol aria-label={t('dispatch.committee.flow.label')}>{flow.map((step, index) => { const state = index < current ? 'done' : index === current ? 'doing' : 'todo'
    return <li key={step} data-state={state} aria-current={state === 'doing' ? 'step' : undefined}><Mark state={state} />{t(`dispatch.committee.step.${step}`)}</li> })}</ol>
}
/** 这一步的标题、已经用了多久，和走到第几步。 */
function Lead({ item, at, title, note, steps, since = item.since, now, t }: { item: CommitteeCase; at: typeof flow[number]; title: string; note?: string | undefined; /** 开工以后换成项目自己的几个阶段。 */ steps?: ReactNode; since?: number | undefined; now: number; t: WorkbenchText }) {
  return <header className={own.lead}>
    <div><h3 className={own.title} role="status">{title}</h3>{since !== undefined && <span>{t('dispatch.committee.spent', { span: spanText(now - since, t) })}</span>}</div>
    {steps ?? <Flow at={at} t={t} />}
    {note && <p className={own.text}>{note}</p>}
  </header>
}

/** 收着时放不放得下看实际宽度，放得下就不出现按钮。 */
function useFold<T extends HTMLElement>(text: string, t: WorkbenchText) {
  const [open, setOpen] = useState(false), [cut, setCut] = useState(false), box = useRef<T>(null), id = useId()
  useLayoutEffect(() => {
    const node = box.current
    if (!node || open) return
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, open])
  return { open, setOpen, cut, box, id, more: cut && <button type="button" className={css.more} aria-expanded={open} aria-controls={id} onClick={() => stretch(box.current, () => setOpen(!open))}>{t(open ? 'dispatch.decisions.fold' : 'dispatch.decisions.unfold')}</button> }
}
/** 字多的先收着，点开看全文。 */
function Long({ text, t }: { text: string; t: WorkbenchText }) {
  const { open, box, id, more } = useFold<HTMLParagraphElement>(text, t)
  return <><p ref={box} id={id} className={own.long} data-fold={open ? undefined : ''}>{open ? text : text.replace(/\n\s*\n/gu, '\n')}</p>{more}</>
}
/** 委员的总结：一句一条，全部列出来。引号、括号里的句号不断开。 */
const pointsOf = (text: string) => text.split(/\n+/u).flatMap(line => {
  const points: string[] = []
  for (let rest = line.trim(); rest;) { const point = openingSentence(rest, /[。！？!?]|\.(?=\s|$)/gu); points.push(point); rest = rest.slice(point.length).trim() }
  return points
})
const Points = ({ text }: { text: string }) => <ol className={own.points}>{pointsOf(text).map((point, index) => <li key={index}>{point}</li>)}</ol>
/** 查到的资料：按 Markdown 排，来源可以点开。收着时用键盘走到了看不见的链接，就整段展开。 */
function Report({ text, t }: { text: string; t: WorkbenchText }) {
  const { open, setOpen, cut, box, id, more } = useFold<HTMLDivElement>(text, t)
  const show = () => { flushSync(() => setOpen(true)); bringIntoView(document.activeElement) }
  return <><div ref={box} id={id} className={own.report} data-fold={open ? undefined : ''} data-cut={cut && !open ? '' : undefined} onKeyUp={event => { if (event.key === 'Tab' && cut && !open) { event.currentTarget.scrollTop = 0; show() } }} onScroll={event => { if (!open && event.target === event.currentTarget) { event.currentTarget.scrollTop = 0; show() } }}><Markdown text={text} links /></div>{more}</>
}

/** 评估前查资料的结果：查到的全文，或者为什么没查成。跳过的、还在查的不写。 */
function Findings({ research, t }: { research: CommitteeCase['research']; t: WorkbenchText }) {
  if (research?.state !== 'done' && research?.state !== 'failed') return null
  return <><h4>{t('dispatch.committee.research.found')}</h4>
    <div className={own.asked}><Long text={research.question} t={t} /></div>
    {research.state === 'done' ? <Report text={research.text ?? ''} t={t} />
      : <div className={own.missed}><b>{t('dispatch.committee.research.failed')}</b><p>{t(`dispatch.committee.research.why.${research.why ?? 'other'}`)}</p></div>}</>
}

/** 本次立项：他交上来的想法、附件、回答和补充，还有评估前查到的资料。 */
function Brief({ item, now, t }: { item: CommitteeCase; now: number; t: WorkbenchText }) {
  return <section className={`${css.bSec} ${own.brief}`}>
    <h3>{t('dispatch.committee.brief')}</h3>
    <h4>{t('dispatch.committee.idea')}</h4><Long text={item.idea} t={t} />
    {item.files.length > 0 && <><h4>{t('dispatch.committee.brief.files')}</h4><ul className={own.files}>{item.files.map((name, index) => <li key={index}><IconDeliverDocMedium size={14} /><span>{name}</span></li>)}</ul></>}
    {item.questions.length > 0 && item.stage !== 'asking' && <><h4>{t('dispatch.committee.brief.replies')}</h4>
      <dl className={own.replies}>{item.questions.map(({ id, text }) => <div key={id}><dt>{text}</dt><dd data-none={item.replies[id] ? undefined : ''}>{item.replies[id] ?? t('dispatch.committee.ask.any')}</dd></div>)}</dl></>}
    <Findings research={item.research} t={t} />
    {!!item.notes?.length && <><h4>{t('dispatch.committee.brief.notes')}</h4><ul className={own.notes}>{item.notes.map((note, index) => <li key={index}><time>{stampText(note.at, now, t)}</time><p>{note.text}</p></li>)}</ul></>}
  </section>
}

/** 意见里除了结论和原话以外的几段：费用和岗位极短，另排一行；其余四段分两列按内容高低排紧。 */
const viewMeta = ['cost', 'bots'] as const
const viewLeft = ['scope', 'steps'] as const
const viewRight = ['risks', 'answers'] as const
const viewParts = ['scope', 'steps', 'risks', 'cost', 'bots', 'answers'] as const
function ViewPart({ part, view, fold = false, asked, t }: { part: typeof viewParts[number]; view: CommitteeView; /** 几家并排时长的先收着，短的那栏不会空一大片。 */ fold?: boolean; /** 问过他问题；没问过时，最后一段写的是判断依据。 */ asked: boolean; t: WorkbenchText }) {
  const items = part === 'steps' ? view.milestones : part === 'risks' ? view.risks : part === 'bots' ? view.bots : undefined, List = part === 'steps' ? 'ol' : 'ul', said = part === 'scope' ? view.scope : part === 'answers' ? view.answers : undefined
  return <div className={own.part} data-part={part}><h4>{t(part === 'answers' && !asked ? 'dispatch.committee.view.basis' : `dispatch.committee.view.${part}`)}</h4>
    {items ? <List>{items.map((text, index) => <li key={index}>{text}</li>)}</List> : said && fold ? <Long text={said} t={t} /> : <p>{said ?? costText(view.cost)}</p>}</div>
}
const Verdict = ({ of, t }: { of: Proposal['verdict']; t: WorkbenchText }) => <Tag s={of === 'do' ? 'report' : 'plan'}>{t(`dispatch.committee.verdict.${of}`)}</Tag>

/** 各位委员的意见：已交回的排在前面展开，没交回的只占一行并排。还没分好席位时，照现在能参加的列。 */
function Views({ item, snapshot, now, t }: { item: CommitteeCase; snapshot: CommitteeSnapshot; now: number; t: WorkbenchText }) {
  const quota = item.stage === 'waiting'
  const seats = item.seats.length > 0 ? item.seats : snapshot.members.filter(member => !member.off).map(({ agent, model }) => ({ agent, model, state: 'reading' as const, took: undefined }))
  const here = seats.filter(seat => seat.state !== 'absent'), absent = seats.filter(seat => seat.state === 'absent')
  const statusOf = (seat: typeof here[number]): { mark: 'done' | 'doing' | 'todo'; text: string } => {
    if (seat.state === 'done') return { mark: 'done', text: seat.took === undefined ? t('dispatch.committee.meet.done') : t('dispatch.committee.meet.took', { span: spanText(seat.took, t) }) }
    const member = snapshot.members.find(one => one.agent === seat.agent)
    if (quota && item.missing?.includes(seat.agent)) return { mark: 'todo', text: t('dispatch.committee.meet.out') }
    if (item.stage !== 'meeting') return { mark: 'todo', text: quota || !member?.out ? t('dispatch.committee.meet.todo') : member.backAt === undefined ? t('dispatch.committee.outUnknown') : t('dispatch.committee.backAt', { time: backText(member.backAt, now, t) }) }
    return item.paused ? { mark: 'todo', text: t('dispatch.committee.meet.unfinished') } : { mark: 'doing', text: t('dispatch.committee.meet.reading') }
  }
  const done = here.filter(seat => Boolean(item.views[seat.agent])), pending = here.filter(seat => !item.views[seat.agent])
  const head = (seat: typeof here[number], verdict?: Proposal['verdict']) => { const { mark, text } = statusOf(seat); return <header><Ava who={seat.agent} t={t} /><span><b>{t(agentKeys[seat.agent])}</b><small>{seat.model}</small></span><em><Mark state={mark} />{text}</em>{verdict && <Verdict of={verdict} t={t} />}</header> }
  return <section className={css.bSec}>
    <h3>{t('dispatch.committee.views')}</h3>
    <div className={own.views} data-n={here.length} data-done={done.length}>
      {done.map(seat => {
        const view = item.views[seat.agent]!, { mark } = statusOf(seat)
        return <article key={seat.agent} data-agent={seat.agent} data-state={mark} aria-label={t(agentKeys[seat.agent])}>
          {head(seat, view.verdict)}
          <Points text={view.opinion} />
          <div className={own.viewMeta}>{viewMeta.map(part => <ViewPart key={part} part={part} view={view} asked={item.questions.length > 0} t={t} />)}</div>
          <div className={own.viewGrid}>
            <div className={own.viewCol}>{viewLeft.map(part => <ViewPart key={part} part={part} view={view} fold asked={item.questions.length > 0} t={t} />)}</div>
            <div className={own.viewCol}>{viewRight.map(part => <ViewPart key={part} part={part} view={view} fold asked={item.questions.length > 0} t={t} />)}</div>
          </div>
        </article>
      })}
      {pending.length > 0 && <div className={own.pendingRow} data-n={pending.length}>{pending.map(seat => {
        const { mark } = statusOf(seat)
        return <article key={seat.agent} data-agent={seat.agent} data-state={mark} data-pending="" aria-label={t(agentKeys[seat.agent])}>{head(seat)}</article>
      })}</div>}
    </div>
    {absent.length > 0 && <p className={own.dim}>{t('dispatch.committee.views.absent', { agents: names(absent.map(seat => seat.agent), t) })}</p>}
  </section>
}

/** 上次写了一半的回答和要查的问题：放回来以后重新取一次。 */
function useAnswers(id: string, returned: number) {
  const [said, setSaid] = useState(() => unsentOf(id))
  useEffect(() => setSaid(unsentOf(id)), [id, returned])
  /** 每一下都记着，换页再回来还在；正在交的不收。 */
  const write = (change: Partial<Unsent>) => { if (handing.has(id)) return; keepUnsent(id, change); setSaid(unsentOf(id)) }
  return [said, write] as const
}

function Questions({ item, snapshot, stop, now, returned, t, onGo }: { item: CommitteeCase; snapshot: CommitteeSnapshot; /** 不能往下走的原因，包括名额满了。 */ stop: string | undefined; now: number; /** 放回过几次：变了就重新取一次写着的。 */ returned: number; t: WorkbenchText; onGo: (answers: Record<string, string>) => void }) {
  const [{ answers, others }, write] = useAnswers(item.id, returned)
  const lost = noteFailed(answersOf(item.id)) && Object.keys(answers).length + Object.keys(others).length > 0
  /** 选一项就清掉手写的，手写的不动选过的。 */
  const say = (id: string, change: { option?: string; other: string }) => {
    const now = unsentOf(item.id)
    write({ others: { ...now.others, [id]: change.other }, ...(change.option !== undefined && { answers: { ...now.answers, [id]: change.option } }) })
  }
  const any = t('dispatch.committee.ask.any'), count = item.questions.length, note = stop ?? (count > 0 ? t('dispatch.committee.ask.note') : undefined)
  const go = () => onGo(Object.fromEntries(item.questions.flatMap(({ id, options }) => { const said = others[id]?.trim() || options.find(option => option === answers[id]); return said && said !== any ? [[id, said]] : [] })))
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at="answer" title={count > 0 ? t('dispatch.committee.ask.title', { n: count }) : t('dispatch.committee.ask.titleStart')} now={now} t={t} />
    {count > 0 && <div className={own.questions} data-n={count}>{item.questions.map(question => <fieldset key={question.id} className={own.question}>
      <legend>{question.text}</legend>
      <div className={own.picks}>
        {[...question.options, any].map(option => <label key={option} className={own.pick}>
          <input type="radio" name={`${item.id}:${question.id}`} checked={!others[question.id]?.trim() && answers[question.id] === option}
            onChange={() => say(question.id, { option, other: '' })} />{option}</label>)}
        <input type="text" className={own.input} maxLength={200} value={others[question.id] ?? ''} placeholder={t('dispatch.committee.ask.other')} aria-label={t('dispatch.committee.ask.otherLabel', { question: question.text })}
          onChange={event => say(question.id, { other: event.target.value })} />
      </div>
    </fieldset>)}</div>}
    <div className={own.actions}><button type="button" className={css.btn} data-solid="" disabled={stop !== undefined} onClick={go}>{t(count > 0 ? 'dispatch.committee.ask.go' : 'dispatch.committee.ask.start')}</button>
      {note && <span className={own.dim}>{note}</span>}
      {lost && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}</div>
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

/** 确认要查什么、查多深，或者不查。 */
function Lookup({ item, snapshot, blocked, now, returned, t, onGo, onShelve }: { item: CommitteeCase; snapshot: CommitteeSnapshot; blocked: string | undefined; now: number; returned: number; t: WorkbenchText; /** null 是不查。 */ onGo: (research: { question: string; deep: boolean } | null) => void; onShelve: () => void }) {
  const [said, write] = useAnswers(item.id, returned), tellId = useId()
  const question = (said.question ?? item.research?.question ?? '').replace(/\r\n?/gu, '\n'), deep = said.deep ?? item.research?.deep ?? false
  const lost = noteFailed(answersOf(item.id)) && askEdited(said)
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at="research" title={t('dispatch.committee.research.confirm')} note={t('dispatch.committee.research.confirmNote')} now={now} t={t} />
    <section className={own.lookup} aria-label={t('dispatch.committee.research.confirm')}>
      <textarea rows={2} className={own.query} maxLength={maxResearch} value={question} aria-label={t('dispatch.committee.research.question')} aria-describedby={tellId} onChange={event => write({ question: event.target.value })} />
      <p id={tellId} className={own.dim}>{t('dispatch.committee.research.private')}</p>
      <div className={own.picks} role="radiogroup" aria-label={t('dispatch.committee.research.how')}>{([false, true] as const).map(way => <label key={String(way)} className={own.pick}>
        <input type="radio" name={`${item.id}:research`} checked={deep === way} onChange={() => write({ deep: way })} />{t(way ? 'dispatch.committee.research.deep' : 'dispatch.committee.research.quick')}</label>)}</div>
    </section>
    <div className={own.actions}><button type="button" className={css.btn} data-solid="" disabled={blocked !== undefined || !question.trim()} onClick={() => { const text = question.trim(); if (text !== question) write({ question: text }); onGo({ question: text, deep }) }}>{t('dispatch.committee.research.go')}</button>
      <button type="button" className={css.btn} disabled={blocked !== undefined} onClick={() => onGo(null)}>{t('dispatch.committee.research.skip')}</button>
      <button type="button" className={css.btn} data-quiet="" onClick={onShelve}>{t('dispatch.committee.shelve')}</button>
      {blocked && <span className={own.dim}>{blocked}</span>}
      {lost && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}</div>
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

/** 立项书写好以前就搁置了的：接着原来的步骤。 */
function Shelved({ item, snapshot, blocked, now, t, onCarryOn }: { item: CommitteeCase; snapshot: CommitteeSnapshot; blocked: string | undefined; now: number; t: WorkbenchText; onCarryOn: () => void }) {
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at="research" title={t('dispatch.committee.research.shelved')} note={t('dispatch.committee.research.shelvedNote')} now={now} t={t} />
    <CarryOn label={t('dispatch.committee.research.unshelve')} stop={blocked} onClick={onCarryOn} />
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

/** 评估前查资料：正在查时可以不等；查完了没有空位，就等着自动评估。 */
function Researching({ item, snapshot, blocked, now, t, onCarryOn }: { item: CommitteeCase; snapshot: CommitteeSnapshot; blocked: string | undefined; now: number; t: WorkbenchText; onCarryOn: () => void }) {
  const { research } = item, done = queued(item)
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at={done ? 'assess' : 'research'} title={t(!done ? 'dispatch.committee.research.running' : research?.state === 'done' ? 'dispatch.committee.research.queued' : research?.state === 'failed' ? 'dispatch.committee.research.queuedFailed' : 'dispatch.committee.research.queuedSkipped')} since={done ? undefined : research?.at}
      note={done ? blocked ?? t('dispatch.committee.research.queuedNote') : t(research?.deep ? 'dispatch.committee.research.deepNote' : 'dispatch.committee.research.quickNote')} now={now} t={t} />
    {!done && research && <><section className={css.bSec}><h3>{t('dispatch.committee.research.question')}</h3><div className={own.asking}><Long text={research.question} t={t} /></div></section>
      <div className={own.actions}><button type="button" className={css.btn} onClick={onCarryOn}>{t('dispatch.committee.research.stop')}</button></div></>}
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

/** 从开始评估到立项书写好，通常要几分钟；和 meet.note 里写的一致。 */
const MEET_MS = [5 * 60_000, 20 * 60_000] as const
function Quota({ item, snapshot, stop, now, t, onSettle }: { item: CommitteeCase; snapshot: CommitteeSnapshot; stop: string | undefined; now: number; t: WorkbenchText; onSettle: (how: 'without') => void }) {
  const out = outOf(item, snapshot), without = canGoWithout(item, snapshot.members.filter(member => member.off).map(member => member.agent))
  const missing = item.missing ?? out.map(member => member.agent), agent = names(missing, t)
  // 已经交回意见的不算缺席，只是要换一家汇总。
  const lack = missing.filter(one => !onlyMerge(item, [one])), swap = onlyMerge(item, missing)
  // 还没分席位就用完的，停在准备问题那一步。
  const at = assessed(item) ? 'merge' : item.seats.length > 0 ? 'assess' : item.resume ? 'scope' : 'confirm', asking = at === 'confirm' || at === 'scope'
  // 脚本说额度用完时，用量里不一定读得到恢复时间。
  const back = Math.max(...out.map(member => member.backAt ?? NaN)), known = Number.isFinite(back), time = known ? backText(back, now, t) : ''
  const readyBy = (start: number) => t('dispatch.committee.quota.range', { from: backText(start + MEET_MS[0], now, t), to: clockText(start + MEET_MS[1]) })
  const ends = at !== 'assess' ? t(`dispatch.committee.quota.after.${at}`) : known ? readyBy(Math.max(back, now)) : t('dispatch.committee.quota.after')
  const other = swap ? 'byCodex' : 'without'
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at={!asking ? 'assess' : item.resume || item.questions.length > 0 ? 'research' : 'answer'} title={t('dispatch.committee.quota.waiting', { agent })}
      {...(at === 'merge' && { note: t('dispatch.committee.quota.mergeNote') })} now={now} t={t} />
    <ol className={own.line}>
      <li data-state="doing"><time>{t('dispatch.committee.quota.now')}</time><p>{t('dispatch.committee.quota.lineWait', { agent })}</p></li>
      <li><time>{known ? time : t('dispatch.committee.quota.unknown')}</time><p>{t(`dispatch.committee.quota.lineStart.${at}`)}</p></li>
      <li><time>{ends}</time><p>{t(at === 'confirm' ? 'dispatch.committee.quota.lineAsk' : at === 'scope' ? 'dispatch.committee.quota.lineScope' : 'dispatch.committee.quota.lineEnd')}</p></li>
    </ol>
    {without && <div className={own.actions}><button type="button" className={css.btn} disabled={stop !== undefined} onClick={() => onSettle('without')}>{t(`dispatch.committee.quota.${other}Go`)}</button><span className={own.dim}>{stop ?? t(`dispatch.committee.quota.${other}Note`, { agent: names(lack, t) })}</span></div>}
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

/** 停在半路时的那一颗「继续」，现在接不下去就写明原因。 */
const CarryOn = forwardRef<HTMLButtonElement, { label: string; stop: string | undefined; onClick: () => void }>(function CarryOn({ label, stop, onClick }, ref) {
  return <div className={own.actions}><button ref={ref} type="button" className={css.btn} data-solid="" disabled={stop !== undefined} onClick={onClick}>{label}</button>{stop && <span className={own.dim}>{stop}</span>}</div>
})

/** 正在整理要问的、要查的问题，或者停在半路等他点继续。 */
function Preparing({ item, snapshot, stop, now, t, onCarryOn }: { item: CommitteeCase; snapshot: CommitteeSnapshot; stop: string | undefined; now: number; t: WorkbenchText; onCarryOn: () => void }) {
  const lookup = item.stage === 'scoping'
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at={lookup ? 'research' : 'answer'} title={t(lookup ? item.paused ? 'dispatch.committee.research.paused' : 'dispatch.committee.research.scoping' : item.paused ? item.trouble ? 'dispatch.committee.ask.trouble' : 'dispatch.committee.ask.paused' : 'dispatch.committee.ask.preparing')}
      note={t(lookup ? item.paused ? 'dispatch.committee.research.pausedNote' : 'dispatch.committee.research.scopingNote' : item.paused ? 'dispatch.committee.ask.pausedNote' : 'dispatch.committee.ask.preparingNote')} now={now} t={t} />
    {item.paused && <CarryOn label={t('dispatch.committee.ask.carryOn')} stop={stop} onClick={onCarryOn} />}
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

function Meeting({ item, snapshot, stop, now, t, onCarryOn }: { item: CommitteeCase; snapshot: CommitteeSnapshot; stop: string | undefined; now: number; t: WorkbenchText; onCarryOn: () => void }) {
  const two = item.seats.some(seat => seat.state === 'absent'), merge = assessed(item), halted = item.trouble ? merge ? 'mergeTrouble' : 'trouble' : merge ? 'mergePaused' : 'paused'
  return <Desk side={<Brief item={item} now={now} t={t} />}>
    <Lead item={item} at="assess" title={t(item.paused ? `dispatch.committee.meet.${halted}` : merge ? 'dispatch.committee.meet.merge' : two ? 'dispatch.committee.meet.titleTwo' : 'dispatch.committee.meet.title', { agent: t(agentKeys[item.merger]) })}
      note={t(item.paused ? `dispatch.committee.meet.${halted}Note` : merge ? 'dispatch.committee.meet.mergeNote' : 'dispatch.committee.meet.note')} now={now} t={t} />
    {item.paused && <CarryOn label={t(merge ? 'dispatch.committee.meet.carryOnMerge' : 'dispatch.committee.meet.carryOn')} stop={stop} onClick={onCarryOn} />}
    <Views item={item} snapshot={snapshot} now={now} t={t} />
  </Desk>
}

/** 一句话的输入框：字多自己长高，回车交、Shift+回车换行，选词时的回车不算。 */
function SayLine({ value, label, placeholder, note, disabled, focus, onChange, onSend }: { value: string; label: string; placeholder: string; /** 说明这一框的那几句的编号。 */ note: string; disabled?: boolean; focus?: boolean; onChange: (text: string) => void; onSend: () => void }) {
  return <textarea rows={1} className={own.say} autoFocus={focus} maxLength={maxNote} value={value} disabled={disabled} aria-label={label} aria-describedby={note} placeholder={placeholder} onChange={event => onChange(event.target.value)}
    onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !isComposing(event)) { event.preventDefault(); onSend() } }} />
}

/** 两段拼在一起可能超过后台收的字数：交之前就写明，不让他点了才失败。 */
const TooLong = ({ text, id, t }: { text: string; id: string; t: WorkbenchText }) => text.length > maxNote ? <p id={id} className={own.alert} role="alert">{t('dispatch.committee.tooLong', { max: maxNote, n: text.length })}</p> : null

/** 立项书写好以前随时能补充一句。 */
function NoteBox({ item, t, onNote }: { item: CommitteeCase; t: WorkbenchText; /** 没交成由外面把字放回来：那时可能已经换了一页。 */ onNote: (text: string) => Promise<boolean> }) {
  const text = useSyncExternalStore(watchUnsent, () => unsentOf(item.id).note ?? ''), [sending, setSending] = useState(false), hintId = useId(), longId = useId()
  const write = (note: string) => keepUnsent(item.id, { note: note || undefined })
  const full = (item.notes?.length ?? 0) >= maxNotes, said = text.trim(), ready = said !== '' && said.length <= maxNote && !full && !sending
  const hint = full ? t('dispatch.committee.note.full', { n: maxNotes }) : t(item.merging ? 'dispatch.committee.note.merging' : assessed(item) ? 'dispatch.committee.note.after' : item.stage !== 'meeting' ? 'dispatch.committee.note.before' : item.paused ? 'dispatch.committee.note.paused' : 'dispatch.committee.note.during')
  const send = () => {
    if (!ready) return
    // 后台停下旧的那次汇总要一两秒，外面先把框清空。
    setSending(true)
    void onNote(said).then(() => setSending(false))
  }
  return <form className={own.note} onSubmit={event => { event.preventDefault(); send() }}>
    <SayLine value={text} label={t('dispatch.committee.brief.notes')} placeholder={t('dispatch.committee.note.placeholder')} note={`${longId} ${hintId}`} disabled={full} onChange={write} onSend={send} />
    <button type="submit" className={css.btn} data-solid="" disabled={!ready} aria-describedby={hintId}>{t('dispatch.committee.note.go')}</button>
    <TooLong text={said} id={longId} t={t} />
    <p id={hintId} className={own.dim}>{hint}</p>
    {noteFailed(noteOf(item.id)) && said && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}
  </form>
}

/** 收起一层以后，把焦点放回打开它的那个按钮。 */
function useReturn(entry: { current: HTMLButtonElement | null }, shut: () => void) {
  const back = useRef(false)
  useLayoutEffect(() => { if (back.current && entry.current) { back.current = false; entry.current.focus({ preventScroll: true }) } })
  return () => { back.current = true; shut() }
}

/** 底部那一条：左边是补充说明，右边是「取消立项」；点了先确认，确认占整条。 */
function DropBar({ t, saved, onDrop, children }: { t: WorkbenchText; saved?: boolean; onDrop: () => void; children?: ReactNode }) {
  const [ask, setAsk] = useState(false), entry = useRef<HTMLButtonElement>(null), close = useReturn(entry, () => setAsk(false)), box = useRef<HTMLDivElement>(null), shown = useAppear<HTMLDivElement>('fold', { ref: box })
  // 外面这一层一直在，确认框收起时才有地方播完。
  return <div>{ask ? <DropAsk box={box} shown={shown} t={t} saved={saved} onDrop={onDrop} onClose={close} /> : <div className={own.foot}>{children}<button ref={entry} type="button" className={css.btn} data-quiet="" onClick={() => setAsk(true)}>{t(saved ? 'dispatch.committee.delete' : 'dispatch.committee.drop')}</button></div>}</div>
}

/** 删之前再问一遍。saved 是已搁置的，说法和正在立项的不同。 */
function DropAsk({ box, shown, t, saved, onDrop, onClose }: { /** 收起后又马上打开要接着原来的影子，所以由一直在的外层拿着。 */ box: RefObject<HTMLDivElement>; shown: (node: HTMLDivElement | null) => void; t: WorkbenchText; saved: boolean | undefined; onDrop: () => void; onClose: () => void }) {
  const key = saved ? 'dispatch.committee.delete' as const : 'dispatch.committee.drop' as const
  // 焦点先落在不删的那个上，免得一下回车就丢了；收起后放回原来的按钮。
  useEffect(() => { box.current?.querySelector<HTMLElement>('button')?.focus() }, [])
  return <div ref={shown} className={css.confirm} role="alertdialog" aria-label={t(key)} onKeyDown={event => { if (isEscape(event)) { event.preventDefault(); onClose() } }}>
    <p><b>{t(`${key}.title`)}</b>{t(`${key}.body`)}</p>
    {/* 「留着」排在前面，双击入口落到的也是它；连着点出来的不算确认。 */}
    <div><button type="button" className={css.btn} onClick={onClose}>{t(`${key}.no`)}</button><button type="button" className={css.btn} data-danger="" onClick={event => { if (event.detail < 2) onDrop() }}>{t(key)}</button></div>
  </div>
}

/** edited 是那份文档他自己改过，没有覆盖。 */
export type ChangeBot = (kind: BotKind, change: BotChange) => Promise<'ok' | 'edited' | 'failed'>
/** 一位委员的完整意见卡片，供宽侧栏两列共用。 */
function OpinionCard({ agent, view, model, asked, t }: { agent: CommitteeAgent; view: CommitteeView; model: string | undefined; asked: boolean; t: WorkbenchText }) {
  return <article data-agent={agent} aria-label={t(agentKeys[agent])}>
    <header><Ava who={agent} t={t} /><span><b>{t(agentKeys[agent])}</b>{model && <small>{model}</small>}</span><Verdict of={view.verdict} t={t} /></header>
    <Points text={view.opinion} />
    <div className={own.viewMeta}>{viewMeta.map(part => <ViewPart key={part} part={part} view={view} asked={asked} t={t} />)}</div>
    <div className={own.opinionParts}>
      <div className={own.viewCol}>{viewLeft.map(part => <ViewPart key={part} part={part} view={view} asked={asked} t={t} />)}</div>
      <div className={own.viewCol}>{viewRight.map(part => <ViewPart key={part} part={part} view={view} asked={asked} t={t} />)}</div>
    </div>
  </article>
}

/** 立项书、确认和创建页右边：够宽就分两列，前两家在中栏、第三家续到右栏顶并让出标题位。有项目进度时，中栏放进度和本次立项，意见整份放右栏，标题和卡片不拆开。 */
function WideSide({ track, item, now, t }: { track?: ReactNode | undefined; item: CommitteeCase; now: number; t: WorkbenchText }) {
  const said = committeeAgents.flatMap(agent => { const view = item.views[agent]; return view ? [{ agent, view, model: item.seats.find(seat => seat.agent === agent)?.model }] : [] })
  const first = track ? said : said.slice(0, 2), rest = said.slice(first.length), asked = item.questions.length > 0
  const brief = <Brief item={item} now={now} t={t} />
  const views = first.length > 0 && <div className={own.sideCol}><section className={css.bSec}>
    <h3>{t('dispatch.committee.views')}</h3>
    <div className={own.opinions} data-n={said.length}>{first.map(one => <OpinionCard key={one.agent} {...one} asked={asked} t={t} />)}</div>
  </section></div>
  if (track) return <div className={own.sideCols}><div className={own.sideCol}>{track}{brief}</div>{views}</div>
  return <div className={own.sideCols}>
    {views}
    <div className={own.sideCol}>
      {rest.length > 0 && <div className={own.opinions} data-continued="">
        {rest.map(one => <OpinionCard key={one.agent} {...one} asked={asked} t={t} />)}
      </div>}
      {brief}
    </div>
  </div>
}

/** 已立项的：分几个阶段、各在哪天交付。 */
function Track({ item, proposal, t }: { item: CommitteeCase; proposal: Proposal; t: WorkbenchText }) {
  const approved = item.approved!, plan = schedule(proposal, item.picks)
  return <section className={css.bSec}>
    <h3>{t('dispatch.committee.track')}</h3>
    <ol className={own.track}>{proposal.milestones.map((milestone, index) => <li key={milestone.id}><span>{milestone.title}</span>
      <small>{t('dispatch.committee.strip.next', { date: dateText(approved.at, plan.days[index]!, t) })}</small></li>)}</ol>
  </section>
}

/** 日期从哪天算：批准以后从那天起；退回来改的，重新批准时会重新算，先按今天。 */
const baseOf = (item: CommitteeCase, now: number) => item.stage === 'building' || item.stage === 'started' ? item.approved?.at ?? now : now

/** 预计和最晚哪天完成、每月多少钱。 */
function Figures({ proposal, picks, base, fresh = false, t }: { proposal: Proposal; picks: CommitteeCase['picks']; base: number; /** 标出这一版改过的。 */ fresh?: boolean; t: WorkbenchText }) {
  const plan = schedule(proposal, picks), changed = fresh ? proposal.days.changed : undefined
  return <dl className={own.figures} aria-live="polite">
    <div><dt>{t('dispatch.committee.smooth')}<Changed t={t} on={changed} /></dt><dd>{dateText(base, plan.smooth, t)}</dd></div>
    <div><dt>{t('dispatch.committee.steady')}<Changed t={t} on={changed} /></dt><dd>{dateText(base, plan.steady, t)}</dd></div>
    <div><dt>{t('dispatch.committee.cost')}</dt><dd>{costText(plan.cost)}</dd></div>
  </dl>
}

/** 「Codex · GPT Astra · 思考 深」：哪家助手、哪个模型、想多深，用字写全。 */
const whoText = (models: CommitteeSnapshot['models'], bot: Bot, t: WorkbenchText) => `${t(agentKeys[bot.agent])}${DOT}${modelText(models, bot)}${projectRole(bot) && bot.effort ? `${DOT}${t('dispatch.roleEffortShort')} ${effortText(bot.effort, t)}` : ''}`

/** 一个阶段：日期和下面几个标签在同一列，名称和内容在另一列。 */
function Step({ proposal, picks, index, base, fresh = false, t }: { proposal: Proposal; picks: CommitteeCase['picks']; index: number; base: number; /** 标出这一版改过的。 */ fresh?: boolean; t: WorkbenchText }) {
  const step = proposal.milestones[index]!, { days, waits } = schedule(proposal, picks), wait = waits[index]
  return <li>
    <div className={own.stepHead}><time>{dateText(base, days[index]!, t)}</time><strong>{index + 1}. {step.title}<Changed t={t} on={fresh && step.changed} /></strong></div>
    <div className={own.see}><b>{t('dispatch.committee.see')}</b><p>{step.see}</p></div>
    <div className={own.criteria}><b>{t('dispatch.committee.pass')}</b>
      <ol>{step.pass.map(text => <li key={text}>{text}</li>)}</ol>
    </div>
    {wait && <div className={own.see}><b>{t('dispatch.committee.wait')}</b><p>{t('dispatch.committee.waitDays', { n: wait.days, why: wait.why })}</p></div>}
  </li>
}
/** 做成什么样算成、哪些不做、最后交什么。 */
function Scope({ proposal, fresh = false, t }: { proposal: Proposal; /** 标出这一版改过的。 */ fresh?: boolean; t: WorkbenchText }) {
  const lines = (list: readonly { text: string; changed?: true }[]) => <ul>{list.map(line => <li key={line.text}>{line.text}<Changed t={t} on={fresh && line.changed} /></li>)}</ul>
  return <section className={css.bSec}>
    <h3>{t('dispatch.committee.scope')}</h3>
    <dl className={own.scope}>
      <div><dt>{t('dispatch.committee.goal')}</dt><dd>{proposal.goal}</dd></div>
      <div><dt>{t('dispatch.committee.done')}</dt><dd>{lines(proposal.done)}</dd></div>
      <div><dt>{t('dispatch.committee.skip')}</dt><dd>{lines(proposal.skip.map(text => ({ text })))}</dd></div>
      <div><dt>{t('dispatch.committee.deliver')}</dt><dd>{lines(proposal.deliver.map(text => ({ text })))}</dd></div>
    </dl>
  </section>
}
/** 批准前确认、创建时与操作步骤并排的第一阶段。 */
const FirstStep = ({ item, proposal, now, t }: { item: CommitteeCase; proposal: Proposal; now: number; t: WorkbenchText }) => <section className={css.bSec}>
  <h3>{t('dispatch.committee.first')}</h3>
  <ol className={own.steps}><Step proposal={proposal} picks={item.picks} index={0} base={baseOf(item, now)} t={t} /></ol>
</section>

/** 批准前确认、创建时展示立项书里定下的几样，不用退回去翻。 */
function Summary({ item, proposal, models, now, t }: { item: CommitteeCase; proposal: Proposal; models: CommitteeSnapshot['models']; now: number; t: WorkbenchText }) {
  const base = baseOf(item, now), plan = schedule(proposal, item.picks)
  const picked = proposal.disputes.flatMap(({ id, question, options }) => { const option = options.find(one => one.id === item.picks[id]); return option ? [{ id, question, title: option.title }] : [] })
  return <section className={`${css.bSec} ${own.brief}`}>
    <h3>{t('dispatch.committee.summary')}</h3>
    <Figures proposal={proposal} picks={item.picks} base={base} t={t} />
    {picked.length > 0 && <><h4>{t('dispatch.committee.decided')}</h4><dl className={own.replies}>{picked.map(({ id, question, title }) => <div key={id}><dt>{question}</dt><dd>{title}</dd></div>)}</dl></>}
    <div className={own.summarySplit}>
      <div><h4>{t('dispatch.committee.steps')}</h4>
        <ol className={own.dates}>{proposal.milestones.map((step, index) => <li key={step.id}><time>{dateText(base, plan.days[index]!, t)}</time><span>{step.title}</span></li>)}</ol></div>
      <div><h4>{t('dispatch.committee.bots')}</h4>
        <ul className={own.crew}>{proposal.bots.map(bot => <li key={bot.kind} data-agent={bot.agent}><Ava who={bot.agent} small t={t} /><b>{bot.name}</b><small>{whoText(models, bot, t)}</small></li>)}<li><span aria-hidden="true">G</span><b>{posts.research.name}</b><small>Gemini</small></li></ul></div>
    </div>
  </section>
}

/** 立项书：先是结论和三个数，再是要他定的，细节往下排；右边是各家的意见和本次立项的资料。 */
function ProposalView({ item, proposal, models, off = [], t, now, lead, onPick, onBot, foot }: {
  item: CommitteeCase; proposal: Proposal; models?: CommitteeSnapshot['models']; /** 设置里关掉的助手。 */ off?: readonly CommitteeAgent[]; t: WorkbenchText; now: number
  /** 已经立项的：最上面放交接和岗位，立项书只看不改。 */
  lead?: ReactNode
  onPick?: (dispute: string, option: string) => void; onBot?: ChangeBot
  /** 底部固定的那一条；要能带人去还没定好的地方。 */
  foot?: (focusProblem: () => void) => ReactNode
}) {
  const desk = useRef<HTMLDivElement>(null)
  // 出了新的一版：回到最上面，先看改了什么。
  useLayoutEffect(() => { if (desk.current) for (const box of [desk.current, ...desk.current.children]) box.scrollTop = 0 }, [proposal.version, item.trying?.until])
  const base = baseOf(item, now)
  // 第一句是结论，单独突出；理由按正文排。
  const [, verdict, why] = /^([^。！？]*[。！？]?)(.*)$/su.exec(proposal.reason)!
  const focusProblem = () => {
    const open = proposal.disputes.find(dispute => !item.picks[dispute.id])
    if (open) { goTo(desk.current?.querySelector<HTMLElement>(`[data-dispute="${open.id}"] input`)); return }
    const kind = proposal.bots.find(bot => off.includes(bot.agent))?.kind ?? proposal.bots.find(bot => bot.kind === 'review' || bot.kind === 'backend' || bot.kind === 'routine')?.kind
    goTo(desk.current?.querySelector<HTMLElement>(`[data-bot="${kind}"] select`))
  }
  /** 批准以后就不再标哪里改过。 */
  const readOnly = lead !== undefined, fresh = !readOnly
  return <>
    <div ref={desk} className={own.desk} data-wide=""><div className={own.body} aria-busy={item.revising}><div className={own.flow}>
      {lead ?? <header className={own.lead}><Flow at="read" t={t} /></header>}
      {proposal.absent.length > 0 && <p className={own.absent} role="note">{t('dispatch.committee.absent', { agents: names(proposal.absent, t) })}</p>}
      <section className={own.top}>
        <div className={own.verdict}><Verdict of={proposal.verdict} t={t} /><strong>{verdict}</strong>{why && <p>{why}</p>}
          <p className={own.risk}><b>{t('dispatch.committee.risk')}</b>{proposal.risk}</p></div>
        <Figures proposal={proposal} picks={item.picks} base={base} fresh={fresh} t={t} />
        {proposal.changes.length > 0 && fresh && <div className={own.changes} role="status"><b>{t('dispatch.committee.changes', { n: proposal.changes.length })}</b><ul>{proposal.changes.map(change => <li key={change}>{change}</li>)}</ul></div>}
      </section>
      {(item.tried || proposal.trial && !item.approved) && <TryFirst trial={proposal.trial} item={item} now={now} t={t} />}
      {proposal.disputes.map(dispute => readOnly ? <p key={dispute.id} className={own.settled}><b>{t('dispatch.committee.decided')}</b><span>{dispute.question}</span><strong>{dispute.options.find(option => option.id === item.picks[dispute.id])?.title}</strong>
          <small>{t('dispatch.committee.unpicked', { titles: dispute.options.filter(option => option.id !== item.picks[dispute.id]).map(option => option.title).join('、') })}</small></p>
        : <fieldset key={dispute.id} className={own.dispute} data-dispute={dispute.id}>
          <legend><b>{t(!item.picks[dispute.id] ? 'dispatch.committee.decide' : dispute.options.some(option => option.recommended && option.id === item.picks[dispute.id]) && !item.chosen?.includes(dispute.id) ? 'dispatch.committee.byDefault' : 'dispatch.committee.chosen')}</b>{dispute.question}</legend>
          <div className={own.options} data-n={dispute.options.length}>{dispute.options.map(option => { const then = schedule(proposal, { ...item.picks, [dispute.id]: option.id })
            return <label key={option.id} className={own.option}>
              <input type="radio" name={`${item.id}:${dispute.id}`} checked={item.picks[dispute.id] === option.id} disabled={item.revising} onChange={() => onPick?.(dispute.id, option.id)}
                // 点已经默认选中的那个，也算他亲手选的，往后不跟着推荐变。
                onClick={() => { if (item.chosen && item.picks[dispute.id] === option.id && !item.chosen.includes(dispute.id)) onPick?.(dispute.id, option.id) }} />
              <span><strong>{option.title}{option.recommended && <Tag s="plan">{t('dispatch.committee.recommended')}</Tag>}</strong><span>{option.effect}</span>
                <span className={own.then}><span>{t('dispatch.committee.then', { smooth: dateText(base, then.smooth, t), steady: dateText(base, then.steady, t) })}</span><span>{t('dispatch.committee.pastCost', { cost: costText(then.cost) })}</span></span>
                <small>{t('dispatch.committee.by', { agents: names(option.by, t) })}</small></span></label> })}</div>
        </fieldset>)}
      <Scope proposal={proposal} fresh={fresh} t={t} />
      <section className={css.bSec}>
        <h3>{t('dispatch.committee.steps')}<span>{proposal.milestones.length}</span></h3>
        <ol className={own.steps}>{proposal.milestones.map((step, index) => <Step key={step.id} proposal={proposal} picks={item.picks} index={index} base={base} fresh={fresh} t={t} />)}</ol>
      </section>
      <section className={css.bSec}>
        <h3>{t('dispatch.committee.risks')}<span>{proposal.risks.length}</span></h3>
        <dl className={own.risks}>{proposal.risks.map(risk => <div key={risk.text}><dt>{risk.text}</dt><dd>{risk.plan}</dd></div>)}</dl>
      </section>
      {models && <Bots key={proposal.version} proposal={proposal} models={models} off={off} t={t} locked={item.revising === true} onBot={onBot} />}
    </div></div><aside className={own.side}>
      <WideSide track={readOnly ? <Track item={item} proposal={proposal} t={t} /> : undefined} item={item} now={now} t={t} />
    </aside></div>
    {foot?.(focusProblem)}
  </>
}

/** 岗位分工：每个岗位负责什么、由哪家助手、用哪个模型；可以换模型和深度，立项书里还能加、去掉。总负责只能换 Claude 的型号。立项书和文档写好以后共用。 */
export function Bots({ proposal, models, off, t, locked, fixed = false, onBot }: { proposal: Pick<Proposal, 'bots' | 'spares' | 'version'>; models: CommitteeSnapshot['models']; off: readonly CommitteeAgent[]; t: WorkbenchText; /** 正在改立项书，先不让动。 */ locked: boolean
  /** 文档已经写好：岗位不增减；每种开发都要有人能审；存没存上写在刚改的那一行。 */ fixed?: boolean
  onBot: ChangeBot | undefined }) {
  // 存好再取回来要几秒，这期间先按他刚选的显示；接着换深度也要用新选的模型。
  const [picked, setPicked] = useState<Partial<Record<BotKind, BotChoice>>>({})
  const drop = (gone: (kind: BotKind) => boolean) => setPicked(now => Object.fromEntries(Object.entries(now).filter(([kind]) => !gone(kind as BotKind))))
  useEffect(() => drop(kind => { const saved = proposal.bots.find(bot => bot.kind === kind), want = picked[kind]; return !saved || !want || saved.agent === want.agent && saved.model === want.model && saved.effort === want.effort }), [proposal])
  /** 文档写好以后：刚改的那一行存上了没有。「已保存」过一会儿收起，没存上的一直留到下次改。 */
  const [note, setNote] = useState<{ kind: BotKind; result: 'ok' | 'edited' | 'failed' }>()
  useEffect(() => {
    if (note?.result !== 'ok') return
    const timer = setTimeout(() => setNote(undefined), ROLE_SAVED_MS)
    return () => clearTimeout(timer)
  }, [note])
  const bots = proposal.bots.map(bot => {
    const choice = picked[bot.kind]
    if (!choice) return bot
    const { modelName, ...rest } = bot
    return { ...rest, ...choice }
  })
  const { spares } = proposal, clash = clashes(bots), noteId = useId(), list = useRef<HTMLElement>(null)
  const change = ({ kind, agent, model, effort }: Bot, next: Partial<BotChoice>) => {
    const want = { agent, model, effort, ...next }
    setPicked(now => ({ ...now, [kind]: want }))
    if (fixed) setNote(undefined)
    void onBot?.(kind, want).then(result => { if (result !== 'ok') drop(name => name === kind); if (fixed) setNote({ kind, result }) })
  }
  const valueOf = (agent: CommitteeAgent, id: string) => id || 'default:' + agent
  const pickModel = (bot: Bot, value: string) => {
    for (const agent of dispatchAgents) {
      const model = botModels(models, bot.kind, agent).find(m => valueOf(agent, m.id) === value)
      if (model) return change(bot, { agent, model: model.id, effort: keepEffort(model.efforts, projectRole(bot) ? bot.effort : '') })
    }
  }
  const remove = (bot: Bot) => { void onBot?.(bot.kind, 'remove'); list.current?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true }) }
  return <section ref={list} className={css.bSec}>
    <h3 tabIndex={-1}>{t('dispatch.committee.bots')}<span>{bots.length + 1}</span></h3>
    <ul className={own.bots} data-fixed={fixed ? '' : undefined}>{bots.map(bot => {
      const blocks = botBlocks(bots, bot.kind, off, fixed), pool = bot.kind === 'lead' || bot.kind === 'review' ? [posts[bot.kind].agent] : dispatchAgents
      const id = projectRole(bot) ? bot.model : '', value = valueOf(bot.agent, id)
      const known = botModels(models, bot.kind, bot.agent).find(model => model.id === id)
      const gone = off.includes(bot.agent), bad = gone || invalidReview(bot) || clash && (bot.kind === 'backend' || bot.kind === 'routine' || bot.kind === 'review')
      /** 现在这家关掉了，别家也一家都选不了：不叫人换模型，叫人先去设置里打开。 */
      const stuck = pool.every(agent => blocks[agent] !== undefined || botModels(models, bot.kind, agent).length === 0)
      const goneText = bot.kind === 'lead' ? t('dispatch.committee.bots.gone.lead') : stuck ? t(fixed ? 'dispatch.projectRoles.gone.none' : 'dispatch.committee.bots.gone.none')
        : t(fixed ? 'dispatch.projectRoles.gone' : 'dispatch.committee.bots.gone', { agent: t(agentKeys[bot.agent]) })
      const access = botAccess(bot)
      return <li key={bot.kind} data-bot={bot.kind} data-agent={bot.agent}>
        <Ava who={bot.agent} small t={t} />
        <div><h4>{bot.name}{!fixed && bot.changed && <span data-changed=""><Changed t={t} on /></span>}{!(fixed && access === 'own') && <span>{t(`dispatch.committee.bots.${access}`)}</span>}
          {fixed && <span role="status">{note?.kind === bot.kind && note.result === 'ok' && <Tag s="done">{t('dispatch.roleSaved')}</Tag>}</span>}</h4>
          {fixed && <p className={own.who} data-who="">{whoText(models, bot, t)}</p>}<p>{bot.duty}</p></div>
        <div className={own.botPick}>
          <select className={css.pick} disabled={locked} value={value} aria-label={t('dispatch.roleModelLabel', { role: bot.name })} aria-invalid={bad || undefined} aria-describedby={gone ? `${noteId}-${bot.kind}` : bad ? noteId : undefined} onChange={event => pickModel(bot, event.target.value)}>
            {!known && <option value={value} disabled>{invalidReview(bot) ? t('dispatch.committee.needReviewModel') : modelText(models, bot)}</option>}
            {pool.map(agent => { const why = blocks[agent]
              return <optgroup key={agent} disabled={why !== undefined} label={why ? t(`dispatch.committee.bots.blocked.${why}`, { agent: t(agentKeys[agent]) }) : t(agentKeys[agent])}>{botModels(models, bot.kind, agent).map(model => <option key={model.id} value={valueOf(agent, model.id)}>{model.name}</option>)}</optgroup> })}
          </select>
          {known && known.efforts.length > 0 && <label className={css.pick}><span aria-hidden="true">{t('dispatch.roleEffortShort')}</span>
            <select disabled={locked} value={bot.effort} aria-label={t('dispatch.roleEffortLabel', { role: bot.name })} onChange={event => change(bot, { effort: event.target.value })}>{known.efforts.map(id => <option key={id} value={id}>{effortText(id, t)}</option>)}</select></label>}
          {bot.kind !== 'lead' && !fixed && <button type="button" className={css.x} disabled={locked} aria-label={t('dispatch.committee.bots.remove', { name: bot.name })} title={t('dispatch.committee.bots.remove', { name: bot.name })} onClick={() => remove(bot)}><IconCloseOutlineMedium size={12} /></button>}
        </div>
        {note?.kind === bot.kind && note.result !== 'ok' && <p className={own.alert} role="alert">{t(`dispatch.projectRoles.${note.result}`, { role: bot.name })}</p>}
        {gone && <p id={`${noteId}-${bot.kind}`} className={own.alert} role="alert">{goneText}</p>}
      </li>
    })}<li><span aria-hidden="true">G</span><div><h4>{posts.research.name}</h4><p>{posts.research.duty}</p></div><p className={own.fixed}>Gemini</p></li></ul>
    {clash && <p id={noteId} className={own.alert} role="alert">{t('dispatch.committee.bots.clash')}</p>}
    {!fixed && (bots.length >= maxBots ? <p className={own.dim}>{t('dispatch.committee.bots.full', { n: maxBots + 1 })}</p>
      : spares.length > 0 && <div className={own.spares} role="group" aria-label={t('dispatch.committee.bots.add')}><span className={own.dim}>{t('dispatch.committee.bots.add')}</span>
        {spares.map(bot => <button type="button" key={bot.kind} className={css.btn} data-quiet="" disabled={locked || off.includes(posts[bot.kind].agent)} title={bot.duty} onClick={() => void onBot?.(bot.kind, 'add')}><IconPlusOutlineMedium size={12} />{bot.name}</button>)}</div>)}
  </section>
}

/** 可能已经够用的现成办法：怎么试、看什么、试成什么样就不用做。 */
function TryFirst({ trial, item, now, t }: { trial: Trial | undefined; item: CommitteeCase; now: number; t: WorkbenchText }) {
  const { trying, tried } = item, state = trying && trialState(trying, now)
  // 试过的写当时试的那个，新一版立项书可能换了别的办法。
  if (tried) return <section className={`${css.bSec} ${own.trial}`}><h3>{t('dispatch.committee.trial')}</h3><p className={own.trialTool}><strong>{tried.tool}</strong><span>{t('dispatch.committee.trial.tried')}</span></p></section>
  return trial && <section className={`${css.bSec} ${own.trial}`} data-state={state}>
    <h3>{t('dispatch.committee.trial')}</h3>
    <p className={own.trialTool}><strong>{trial.tool}</strong><span>{state ? t(`dispatch.committee.trial.${state}`, { date: dateText(trying!.until, 0, t) }) : t('dispatch.committee.trial.offer', { n: trial.days, cost: costText(trial.cost) })}</span></p>
    <div className={own.trialParts}>
      <div><h4>{t('dispatch.committee.trial.steps')}</h4><ol>{trial.steps.map(step => <li key={step}>{step}</li>)}</ol></div>
      <div><h4>{t('dispatch.committee.trial.look')}</h4><ul>{trial.look.map(point => <li key={point}>{point}</li>)}</ul></div>
    </div>
    <p>{t('dispatch.committee.trial.enoughWhen', { text: trial.enough })}</p>
  </section>
}

/** 立项书底部：批准、提出修改、搁置。还有没定的时，点批准带他过去。 */
function Actions({ item, returned, proposal, off, blocked, now, t, onProblem, onApprove, onTry, onRevise, onStay, onShelve, onDrop }: {
  /** 搁置了的才能删。 */ onDrop: (() => void) | undefined;
  item: CommitteeCase; /** 放回过几次：变了就重新取一次写着的。 */ returned: number; proposal: Proposal; off: readonly CommitteeAgent[]; blocked: string | undefined; now: number; t: WorkbenchText; onProblem: () => void; onApprove: () => void; onTry: (how: Parameters<CommitteeBridge['tryFirst']>[1]) => void; onRevise: (text: string) => Promise<boolean>; onStay: () => void; onShelve: (() => void) | undefined
}) {
  const [{ revising: editing, revise: text = item.reviseKept ?? '' }, setDraft] = useState(() => unsentOf(item.id)), back = useRef(editing), [sending, setSending] = useState(false), whyId = useId(), longId = useId(), entry = useRef<HTMLButtonElement>(null)
  // 放回来的那一框不抢焦点。
  const shown = useRef(returned)
  useEffect(() => { if (shown.current === returned) return; shown.current = returned; back.current = true; setDraft(unsentOf(item.id)) }, [item.id, returned])
  const open = proposal.disputes.filter(dispute => !item.picks[dispute.id]).length
  const why = open ? t('dispatch.committee.needPick', { n: open }) : proposal.bots.some(bot => off.includes(bot.agent)) ? t('dispatch.committee.needAgent') : clashes(proposal.bots) ? t('dispatch.committee.needSwap') : proposal.bots.some(invalidReview) ? t('dispatch.committee.needReviewModel') : undefined
  const write = (change: Partial<Unsent>, done = false) => { keepUnsent(item.id, change, done); setDraft(unsentOf(item.id)) }
  const close = useReturn(entry, () => write({ revising: false }))
  const [dropping, setDropping] = useState(false), dropEntry = useRef<HTMLButtonElement>(null), keep = useReturn(dropEntry, () => setDropping(false)), dropBox = useRef<HTMLDivElement>(null), dropShown = useAppear<HTMLDivElement>('fold', { ref: dropBox })
  const remove = onDrop && <button ref={dropEntry} type="button" className={css.btn} data-quiet="" onClick={() => setDropping(true)}>{t('dispatch.committee.delete')}</button>
  const said = text.trim(), sayable = said !== '' && said.length <= maxNote && blocked === undefined && !sending
  const revise = async () => {
    if (!sayable) return
    setSending(true)
    const ok = await onRevise(said)
    setSending(false)
    // 交的时候换过页又接着写的，留着。
    if (ok && (unsentOf(item.id).revise ?? said).trim() === said) write({ revise: undefined, revising: false }, true)
  }
  if (item.reviseWaiting) return <div className={own.foot}><p className={own.dim} role="status">{t('dispatch.committee.reviseWaiting', { agent: names(item.reviseWaiting, t) })}</p><button type="button" className={css.btn} onClick={onStay}>{t('dispatch.committee.reviseStay')}</button></div>
  if (item.revising) return <div className={own.foot}><p className={own.dim} role="status">{t('dispatch.committee.revising')}</p>{item.since !== undefined && <span className={own.dim}>{t('dispatch.committee.spent', { span: spanText(now - item.since, t) })}</span>}</div>
  if (dropping && onDrop) return <DropAsk box={dropBox} shown={dropShown} saved t={t} onDrop={onDrop} onClose={keep} />
  if (editing) return <form className={own.foot} onKeyDown={event => { if (isEscape(event)) { event.preventDefault(); close() } }}
    onSubmit={event => { event.preventDefault(); void revise() }}>
    <SayLine focus={!back.current} value={text} label={t('dispatch.committee.revise.label')} placeholder={t('dispatch.committee.revise.placeholder')} note={longId} disabled={sending} onChange={value => write({ revise: value })} onSend={() => void revise()} />
    <button type="submit" className={css.btn} data-solid="" disabled={!sayable}>{t('dispatch.committee.revise.go')}</button>
    <button type="button" className={css.btn} data-quiet="" onClick={close}>{t('dispatch.committee.revise.no')}</button>
    <TooLong text={said} id={longId} t={t} />
    {noteFailed(reviseOf(item.id)) && said && <p className={`${own.alert} ${own.lost}`} role="alert">{t('dispatch.notes.lost')}</p>}
  </form>
  if (item.trying) {
    const state = trialState(item.trying, now)
    return <div className={own.foot}>
      {state !== 'enough' && <button type="button" className={css.btn} data-solid={state === 'due' ? '' : undefined} onClick={() => onTry('enough')}>{t('dispatch.committee.trial.go.enough')}</button>}
      <button type="button" className={css.btn} onClick={() => onTry('short')}>{t(state === 'enough' ? 'dispatch.committee.trial.go.reopen' : 'dispatch.committee.trial.go.short')}</button>
      {state === 'due' && <button type="button" className={css.btn} data-quiet="" onClick={() => onTry('more')}>{t('dispatch.committee.trial.go.more')}</button>}
      {remove}
    </div>
  }
  const trial = item.tried || item.approved ? undefined : proposal.trial
  return <div className={own.foot}>
    {item.reviseFailed && <p className={own.dim} role="alert">{t('dispatch.committee.reviseFailed')}</p>}
    {item.approved && <p className={own.dim}>{t(item.folderGone ? 'dispatch.committee.folderGone' : 'dispatch.committee.reopened')}</p>}
    {blocked && <p className={own.dim} role="status">{blocked}</p>}
    {trial && <button type="button" className={css.btn} data-solid="" onClick={() => onTry('start')}>{t('dispatch.committee.trial.go.start', { n: trial.days })}</button>}
    <button type="button" className={css.btn} data-solid={trial ? undefined : ''} disabled={blocked !== undefined} aria-disabled={why !== undefined || undefined} aria-describedby={why ? whyId : undefined} onClick={() => why ? onProblem() : onApprove()}>{t('dispatch.committee.approve')}</button>
    {!blocked && why && <button type="button" id={whyId} className={own.why} onClick={onProblem}>{why}</button>}
    <button ref={entry} type="button" className={css.btn} disabled={blocked !== undefined} onClick={() => { back.current = false; write({ revising: true, ...(!unsentOf(item.id).revise && { revise: item.reviseKept }) }) }}>{t('dispatch.committee.revise')}</button>
    {onShelve && <button type="button" className={css.btn} data-quiet="" onClick={onShelve}>{t('dispatch.committee.shelve')}</button>}
    {remove}
  </div>
}

function Confirm({ item, proposal, home, models, bridge, now, t, onBack, onApprove }: { item: CommitteeCase; proposal: Proposal; home: string; models: CommitteeSnapshot['models']; bridge: CommitteeBridge; now: number; t: WorkbenchText; onBack: () => void; onApprove: (name: string, release: Release) => Promise<void> }) {
  // 文件夹已经建过的，名字就是那个文件夹，不再改。
  const made = item.folderGone ? undefined : item.approved, [name, setNameNow] = useState(made?.name ?? unsentOf(item.id).name ?? item.approved?.name ?? proposal.title), [taken, setTaken] = useState<string>(), [sending, setSending] = useState(false), [release, setRelease] = useState<Release>(unsentOf(item.id).release ?? item.release ?? item.approved?.release ?? (item.approved ? 'ask' : 'auto'))
  const noteId = useId(), inputId = useId(), input = useRef<HTMLInputElement>(null)
  const setName = (next: string) => { keepUnsent(item.id, { name: next }); setNameNow(next) }
  const problem = made ? undefined : nameProblem(name)
  useEffect(() => {
    if (problem || made) return
    let live = true
    void bridge.checkName(name, item.id).then(result => { if (live) setTaken(result === 'taken' ? name : undefined) }, () => {})
    return () => { live = false }
  }, [bridge, home, item.id, name, problem, made])
  const note = problem ? t(`dispatch.committee.name.${problem}`, { n: maxName }) : taken === name ? t('dispatch.committee.name.taken', { name }) : undefined
  const approve = async () => {
    if (note !== undefined) { input.current?.focus(); return }
    if (sending) return
    setSending(true)
    // 点的那一下再查一次，免得刚好有人建了同名的。
    if (!made && await bridge.checkName(name, item.id).catch(() => 'ok' as const) === 'taken') { setTaken(name); input.current?.focus() }
    else await onApprove(name, release)
    setSending(false)
  }
  return <form className={own.wrap} onSubmit={event => { event.preventDefault(); void approve() }}>
    <Desk wide side={<WideSide item={item} now={now} t={t} />}>
      <Lead item={item} at="read" title={t('dispatch.committee.confirm.title')} now={now} t={t} />
      <div className={own.name}><label htmlFor={inputId}>{t('dispatch.committee.confirm.name')}</label>
        <input ref={input} id={inputId} type="text" className={own.input} readOnly={made !== undefined || sending} value={name} aria-invalid={note !== undefined || undefined} aria-describedby={note ? noteId : undefined} autoComplete="off" spellCheck={false} onChange={event => setName(event.target.value)}
          // 改完名字按回车不直接批准，下面还有上线方式要选。
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} />
        {note && <p id={noteId} className={own.alert} role="alert">{note}</p>}
        {noteFailed(reviseOf(item.id)) && unsentOf(item.id).name !== undefined && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}
        <span>{t('dispatch.committee.confirm.place')}</span><p className={own.path}>{made?.dir ?? `${home}/${problem ? '…' : name}`}</p></div>
      <fieldset className={own.dispute}>
        <legend>{t('dispatch.committee.release')}</legend>
        <div className={own.options}>{releases.map(way => <label key={way} className={own.option}>
          <input type="radio" name={`release:${item.id}`} checked={release === way} disabled={sending} onChange={() => { keepUnsent(item.id, { release: way }); setRelease(way) }} />
          <span><strong>{t(`dispatch.committee.release.${way}`)}</strong><span>{t(`dispatch.committee.release.${way}.note`)}</span></span></label>)}</div>
      </fieldset>
      <div className={own.pair}>
        <section className={css.bSec}><h3>{t('dispatch.committee.confirm.will')}</h3><ol className={own.will}>{buildSteps.map(step => <li key={step}>{t(`dispatch.committee.build.${step}`)}</li>)}</ol></section>
        <FirstStep item={item} proposal={proposal} now={now} t={t} />
      </div>
      <p className={`${own.text} ${own.later}`}>{t(made ? 'dispatch.committee.confirm.again' : 'dispatch.committee.confirm.later')}</p>
      <div className={own.rest}><Summary item={item} proposal={proposal} models={models} now={now} t={t} /><Scope proposal={proposal} t={t} /></div>
    </Desk>
    <div className={own.foot}><button type="submit" className={css.btn} data-solid="" aria-disabled={note !== undefined || sending || undefined} aria-describedby={note ? noteId : undefined}>{t('dispatch.committee.approve')}</button>
      <button type="button" className={css.btn} onClick={onBack}>{t('dispatch.committee.confirm.back')}</button></div>
  </form>
}

function Building({ item, models, blocked, now, t, onResume, onBack }: { onBack: () => void; item: CommitteeCase; models: CommitteeSnapshot['models']; blocked: string | undefined; now: number; t: WorkbenchText; onResume: () => void }) {
  const done = item.build?.done ?? 0, broken = item.build?.broken, { name, dir } = item.approved!, resume = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (broken && (document.activeElement === document.body || document.activeElement?.tagName === 'H2')) resume.current?.focus({ preventScroll: true }) }, [broken])
  return <Desk wide side={<WideSide item={item} now={now} t={t} />}>
    <Lead item={item} at="build" title={t(done >= buildSteps.length ? 'dispatch.committee.build.ready' : broken ? 'dispatch.committee.build.stopped' : 'dispatch.committee.build.title', { name })} now={now} t={t} />
    {broken && <div className={own.broken}>
      <div role="alert"><p>{t('dispatch.committee.build.broken', { n: done + 1, done })}</p><p>{item.build?.detail ?? t(`dispatch.committee.build.reason.${broken}`)}</p></div>
      <CarryOn ref={resume} label={t('dispatch.committee.build.resume')} stop={blocked} onClick={onResume} />
    </div>}
    <div className={own.pair}>
      <ol className={own.build}>{buildSteps.map((step, index) => {
        const state = index < done ? 'done' : index > done ? 'todo' : broken ? 'broken' : 'doing'
        return <li key={step} data-state={state}><Mark state={state} /><span>{t(`dispatch.committee.build.${step}`)}</span><em>{t(`dispatch.committee.build.state.${state}`)}</em></li>
      })}</ol>
      {item.proposal && <FirstStep item={item} proposal={item.proposal} now={now} t={t} />}
    </div>
    <dl className={own.place}><dt>{t('dispatch.committee.confirm.place')}</dt><dd className={own.path}>{dir}</dd></dl>
    {broken && <div className={own.keep}><button type="button" className={css.btn} onClick={onBack}>{t('dispatch.committee.build.back')}</button><p>{t('dispatch.committee.build.keep')}</p></div>}
    {item.proposal && <div className={own.rest}><Summary item={item} proposal={item.proposal} models={models} now={now} t={t} /><Scope proposal={item.proposal} t={t} /></div>}
  </Desk>
}

/** 项目分几个阶段、做到第几个。名称照进度文档里写的：改过立项书、文档还没跟上时，两边可能不一样。 */
function Stages({ progress, t }: { progress: ProjectProgress; t: WorkbenchText }) {
  const current = currentStage(progress)
  return <ol className={own.stages} aria-label={t('dispatch.committee.go.label')}>{progress.stages.map((stage, index) => { const state = stage.state === '已验收' ? 'done' : stage.state === '未开始' ? 'todo' : 'doing'
    return <li key={index} data-state={state} aria-current={stage === current ? 'step' : undefined}><Mark state={state} />{stage.title}</li> })}</ol>
}
/** 停下来等他的事：做完一个阶段等验收，或者要他动手。 */
function Await({ progress, now, busy, reply, onDone, t }: { progress: ProjectProgress; now: number; busy: boolean
  /** 点过「办好了」以后怎么样了，要写给他看的那句。 */
  reply: string | undefined; onDone: (text: string) => void; t: WorkbenchText }) {
  const wait = projectWait(progress)
  if (!wait) return null
  const since = (day: string | undefined) => { const days = daysSince(day, now); return days > 0 && t('dispatch.committee.go.since', { date: dateText(now, -days, t), days }) }
  // 按哪件事认按钮，不按第几个：刷新时少了一件，焦点不会落到另一件的按钮上。
  const ok = (text: string) => <button key={text} type="button" className={css.btn} disabled={busy} aria-label={t('dispatch.committee.go.okLabel', { text })} onClick={() => onDone(text)}>{t('dispatch.committee.go.ok')}</button>
  const list = (items: readonly { text: string; since?: string; check?: true }[]) => <ul>{items.map(({ text, since: day, check }, index) => <li key={waitText({ text, ...day && { since: day } }) + items.slice(0, index).filter(one => one.text === text && one.since === day).length}><span>{text}{since(day) && <small>{since(day)}</small>}</span>{!check && ok(waitText({ text, ...day && { since: day } }))}</li>)}</ul>
  const note = <span role="status">{reply ?? t('dispatch.committee.go.awaitNote')}</span>
  if ('stage' in wait) {
    const { n, checks } = wait.stage
    const also = [...progress.stages.flatMap(stage => stage.state === '等验收' && stage !== wait.stage ? [{ check: true as const, text: t('dispatch.committee.go.check', { n: stage.n }), ...(stage.done && { since: stage.done }) }] : []), ...progress.waits ?? []]
    return <section className={own.await}><b role="status">{t('dispatch.committee.go.check', { n })}</b>
      <p>{since(wait.stage.done)}{checks && t('dispatch.committee.go.checks', { total: checks.passed + checks.open + checks.dropped, parts: (['passed', 'open', 'dropped'] as const).flatMap(kind => checks[kind] ? [t(`dispatch.committee.go.checks.${kind}`, { n: checks[kind] })] : []).join('，') })}{t('dispatch.committee.go.checkNote')}</p>
      {also.length > 0 && <><p>{t('dispatch.committee.go.also')}</p>{list(also)}{progress.waits?.length ? <p>{note}</p> : null}</>}</section>
  }
  const [first] = wait.items, many = wait.items.length > 1
  return <section className={own.await}><b role="status">{many ? t('dispatch.committee.go.awaitMany', { n: wait.items.length }) : t('dispatch.committee.go.await', { text: first!.text })}</b>
    {many && list(wait.items)}
    <p>{!many && since(first!.since)}{note}</p>{!many && <div>{ok(waitText(first!))}</div>}</section>
}
/** 没了结的事：一直列到做完，或者他说不做了。 */
function Left({ left, t }: { left: NonNullable<ProjectProgress['left']>; t: WorkbenchText }) {
  return <section className={css.bSec}><h3>{t('dispatch.committee.go.left', { n: left.length })}</h3>
    <ul className={own.left}>{left.map(({ text, from, plan }, index) => <li key={index}><span>{text}{from !== undefined && <small>{t('dispatch.committee.go.from', { n: from })}</small>}</span>{plan && <em>{plan}</em>}</li>)}</ul></section>
}

/** 文档写好以后：交给 Claude、看写了哪几份、换岗位、回去改立项书。 */
function Handoff({ item, bridge, models, off, now, t, onBack }: { item: CommitteeCase; bridge: CommitteeBridge; models: CommitteeSnapshot['models']; off: readonly CommitteeAgent[]; now: number; t: WorkbenchText; onBack: () => void }) {
  const { id } = item, approved = item.approved!, state = handoffOf(item), { kept = [] } = approved
  const [opening, setOpening] = useState(false), [failed, setFailed] = useState<'open' | 'folder'>(), [copied, setCopied] = useState<boolean>(), alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // 复制走以后不再提醒，这一次的提示留着让他看到。
  const updated = docsNewer(approved), tell = state === 'taken' && (updated || copied !== undefined)
  const text = openingText(approved, updated || tell), stuck = failed === 'open' && state !== 'taken'
  // 项目进度读得出来的，页面顶上换成项目自己的阶段。老格式的文档请 Claude 补上那两栏。
  const progress = progressOf(item), begun = progress && progress.stages.length > 0
  const missing = progress && Object.entries(progressSections).flatMap(([key, title]) => progress[key as keyof typeof progressSections] ? [] : [`「${title}」`]).join('和')
  const [sent, setSent] = useState<boolean>(), [reply, setReply] = useState<string>()
  // 在等他的事变了，说明 Claude 已经改过文档，「已经复制好」那句就过时了。
  const waits = JSON.stringify(item.progress?.waits)
  useEffect(() => setReply(undefined), [waits])
  const open = async (item?: string) => {
    setOpening(true); setFailed(undefined); setCopied(undefined); setReply(undefined)
    const name = approved.name
    // 没复制成就不打开：剪贴板里还是别的内容，过去了容易粘错。
    if (item !== undefined && !await writeClipboard(doneText(name, item))) { if (alive.current) { setOpening(false); setReply(t('dispatch.committee.go.okFailed')) } return }
    if (!alive.current) return
    const result = await (item === undefined ? bridge.handoff(id) : bridge.handoff(id, item)).catch(() => 'failed' as const)
    if (!alive.current) return
    if (item !== undefined && result !== 'failed') setReply(t(({ opened: 'dispatch.committee.go.okOpened', existing: 'dispatch.committee.go.okCopied', tab: 'dispatch.committee.go.okTab' } as const)[result], { name }))
    setOpening(false)
    if (result === 'failed') setFailed('open')
  }
  const folder = async () => { setFailed(undefined); if (!await bridge.openFolder(id).catch(() => false) && alive.current) setFailed('folder') }
  const copy = async () => { setReply(undefined); const ok = await writeClipboard(text); if (alive.current) setCopied(ok); if (ok && tell) await bridge.told(id).catch(() => false) }
  const staff = async (...[kind, change]: Parameters<ChangeBot>) => {
    if (typeof change === 'string') return 'failed'
    const result = await bridge.setProjectBot(id, kind, change).catch(() => 'failed' as const)
    if (result === 'ok' && alive.current) setCopied(undefined)
    return result
  }
  // 文件夹没了，里面的文档和分工也就没了，只留重新批准这条路。
  if (item.folderGone) return <>
    <Lead item={item} at="handoff" title={t('dispatch.committee.handoff.gone')} note={t('dispatch.committee.handoff.goneNote')} now={now} t={t} />
    <div className={own.actions}><button type="button" className={css.btn} data-solid="" onClick={onBack}>{t('dispatch.committee.handoff.back')}</button></div>
  </>
  const docs = [[handoffFiles.product, 'product'], [handoffFiles.staff, 'staff'], [handoffFiles.progress, 'progress'], ...(item.research?.state === 'done' ? [[handoffFiles.research, 'research'] as const] : []), ['AGENTS.md', 'rules']] as const
  return <>
    {begun ? <Lead item={item} at="handoff" title={stageText(progress, currentStage(progress), t)} steps={<Stages progress={progress} t={t} />}
      now={now} t={t} />
      : <Lead item={item} at="handoff" title={t(`dispatch.committee.handoff.${state}`)} note={t(`dispatch.committee.handoff.${state}Note`)} now={now} t={t} />}
    {progress && <Await progress={progress} now={now} busy={opening} reply={reply} onDone={text => void open(text)} t={t} />}
    <div className={own.actions}>
      <button type="button" className={css.btn} data-solid="" disabled={opening} onClick={() => void open()}>{t(({ ready: 'dispatch.committee.handoff.go', sent: 'dispatch.committee.handoff.again', taken: 'dispatch.committee.handoff.open' } as const)[state])}</button>
      <button type="button" className={css.btn} onClick={() => void folder()}>{t('dispatch.committee.handoff.folder')}</button>
      <button type="button" className={css.btn} data-quiet="" onClick={onBack}>{t('dispatch.committee.handoff.back')}</button>
    </div>
    {failed === 'folder' && <p className={own.alert} role="alert">{t('dispatch.committee.handoff.folderFailed')}</p>}
    {(failed === 'open' || tell) && <section className={own.pass} data-failed={failed === 'open' ? '' : undefined}>
      <div role={failed === 'open' ? 'alert' : 'status'}><b>{t(failed === 'open' ? 'dispatch.committee.handoff.failed' : 'dispatch.committee.handoff.updated')}</b>
        <p>{t(stuck ? 'dispatch.committee.handoff.failedNote' : failed === 'open' ? 'dispatch.committee.handoff.failedTaken' : 'dispatch.committee.handoff.updatedNote')}</p></div>
      {(stuck || tell) && <><blockquote>{text}</blockquote>
        <div className={own.actions}><button type="button" className={css.btn} onClick={() => void copy()}>{t(stuck ? 'dispatch.committee.handoff.copy' : 'dispatch.committee.handoff.copyUpdated')}</button>
          <span role="status" className={own.dim}>{copied !== undefined && t(copied ? 'dispatch.committee.handoff.copied' : 'dispatch.committee.handoff.copyFailed')}</span></div></>}
    </section>}
    {progress?.left && progress.left.length > 0 && <Left left={progress.left} t={t} />}
    {progress && (!begun || missing) && !updated && failed !== 'open' && <><section className={own.pass}>
      <div><b>{begun ? t('dispatch.committee.go.old', { names: missing! }) : t(progress.raw === undefined ? 'dispatch.committee.go.none' : 'dispatch.committee.go.unread')}</b><p>{t('dispatch.committee.go.oldNote')}</p></div>
      <blockquote className={own.formatText}>{formatText}</blockquote>
      <div className={own.actions}><button type="button" className={css.btn} onClick={() => { setReply(undefined); void writeClipboard(formatText).then(ok => { if (alive.current) setSent(ok) }) }}>{t('dispatch.committee.handoff.copyUpdated')}</button>
        <span role="status" className={own.dim}>{sent !== undefined && t(sent ? 'dispatch.committee.handoff.copied' : 'dispatch.committee.handoff.copyFailed')}</span></div>
    </section>
    {progress.raw && <section className={css.bSec}><h3>{t('dispatch.committee.go.raw')}</h3><p className={own.raw}>{progress.raw}</p></section>}</>}
    <section className={css.bSec}><h3>{t('dispatch.committee.docs')}</h3>
      <dl className={own.docs}>{docs.map(([name, key]) => <div key={name}><dt>{name}</dt><dd>{t(`dispatch.committee.docs.${key}`)}</dd></div>)}</dl>
      {kept.length > 0 && <p className={own.keptNote} role="note">{t('dispatch.committee.docs.kept', { files: kept.map(name => `「${name}」`).join('、') })}</p>}
      {approved.release && kept.includes('AGENTS.md') && <p className={own.keptNote} role="note">{t('dispatch.committee.docs.release')}<br />{releaseLine(approved.release)}</p>}
    </section>
    <Bots fixed proposal={{ ...item.proposal!, bots: [...projectBots(item)] }} models={models} off={off} t={t} locked={false} onBot={staff} />
  </>
}
