import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { botModels, invalidReview, projectRole, botAccess, botBlocks, projectBots, buildSteps, modelText, canGoWithout, clashes, maxBots, maxName, milestoneDate, nameProblem, schedule, type Bot, type BotChange, type BotChoice, type BotKind, type CommitteeAgent, type CommitteeBridge, type CommitteeCase, type CommitteeSnapshot, type Proposal } from '../../shared/committee.ts'
import { contextLimits, defaultContextLimit, maxGroupFileBytes, maxGroupFiles, maxGroupText, type DispatchBridge, type GroupFile } from '../../shared/dispatch.ts'
import { IconCheckOutlineMedium, IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconCloseOutlineMedium, IconDeliverDocMedium, IconMicrophoneOutlineMedium, IconPaperclipOutlineMedium, IconPlusOutlineMedium, IconStopFillMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { Ava, Tag } from './DispatchParts.tsx'
import { effortText, ROLE_SAVED_MS } from './DispatchRoles.tsx'
import { agentKeys, clockText, countText, dayText, dispatchAgents, firstSentence, keepEffort } from './monitor/dispatch-view.ts'
import { isComposing, isEscape } from './monitor/keys.ts'
import { keepNotes, noteChanged, noteFailed, useNotes, wordOf, wordsOf } from './monitor/notes.ts'
import css from './DispatchPage.module.css'
import own from './DispatchCommittee.module.css'

type Waiting = { local: string; name: string; file?: GroupFile }
/** 一次立项里写了还没交的：追问的回答、项目名、提出修改的字和它是不是开着。 */
interface Unsent { answers: Record<string, string>; others: Record<string, string>; name?: string | undefined; revise?: string | undefined; revising: boolean }
/** 换群、换页再回来还停在原处：正在看哪一份、是不是停在批准前确认、写了一半的想法，还有各次立项没交的（按编号记，互不相干）。 */
const memory: { open?: string | undefined; /** 刚建好、正要进群：进去后焦点放在群头下面那一条上。 */ arriving?: boolean; confirming: boolean; unsent: Map<string, Unsent> } = { confirming: false, unsent: new Map() }
const unsentOf = (id: string): Unsent => memory.unsent.get(id) ?? { answers: {}, others: {}, revising: false }
const answersOf = (id: string) => `answers:${id}` as const, reviseOf = (id: string) => `revise:${id}` as const
/** done 是交上去了、不立项了：马上删掉存着的。 */
const keepUnsent = (id: string, change: Partial<Unsent>, done = false) => { memory.unsent.set(id, { ...unsentOf(id), ...change }); noteChanged(answersOf(id), done); noteChanged(reviseOf(id), done) }
const NO_ANSWERS = { answers: {}, others: {} } satisfies Partial<Unsent>, NO_REVISE = { name: undefined, revise: undefined, revising: false } satisfies Partial<Unsent>
keepNotes('answers', {
  read: id => { const { answers, others } = unsentOf(id); return Object.keys(answers).length > 0 || Object.values(others).some(text => text.trim()) ? { answers, others } : null },
  put: (id, value) => { const now = unsentOf(id); memory.unsent.set(id, { ...now, answers: { ...wordsOf(value.answers), ...now.answers }, others: { ...wordsOf(value.others), ...now.others } }) },
})
// 批准前改过的项目名和修改意见放在一起：都是立项书上还没交的。
keepNotes('revise', {
  read: id => { const { revise, revising, name } = unsentOf(id); return revise?.trim() || name !== undefined ? { ...(revise?.trim() && { text: revise, open: revising }), ...(name !== undefined && { name }) } : null },
  put: (id, value) => { const now = unsentOf(id), text = wordOf(value.text); memory.unsent.set(id, { ...now, name: now.name ?? wordOf(value.name), ...(now.revise === undefined && text?.trim() && { revise: text, revising: value.open === true }) }) },
})
export function resetCommitteeMemory(draft = '') { memory.open = undefined; memory.arriving = false; memory.confirming = false; memory.unsent = new Map(); idea = { draft, files: [], again: [], sending: false, mic: 'off' } }
/** 点了系统通知：下次打开委员会这一页时直接到那一次立项。 */
export function openCase(id: string) { memory.open = id; memory.confirming = false }
let serial = 0

/** 从批准那天（没批准就从今天）起第几天，写成「12月30日」。 */
function dateText(base: number, days: number, t: WorkbenchText) {
  const date = milestoneDate(base, days)
  return t('dispatch.committee.date', { m: date.getMonth() + 1, d: date.getDate() })
}
/** 几点恢复：不是今天就带上日期，本周额度常要等几天。 */
const backText = (at: number, now: number, t: WorkbenchText) => new Date(at).toDateString() === new Date(now).toDateString() ? clockText(at) : `${dateText(at, 0, t)} ${clockText(at)}`
const names = (agents: readonly CommitteeAgent[], t: WorkbenchText) => agents.map(agent => t(agentKeys[agent])).join('、')
const titleOf = (item: CommitteeCase) => item.approved?.name ?? item.proposal?.title ?? firstSentence(item.idea, 24)
const running = (item: CommitteeCase) => item.stage !== 'shelved' && item.stage !== 'started'

/** 委员会的现状。没有委员会的后台不取，也不重画。 */
export function useCommittee(bridge: CommitteeBridge | undefined): CommitteeSnapshot | null | undefined {
  const [snapshot, setSnapshot] = useState<CommitteeSnapshot | null>()
  useEffect(() => {
    if (!bridge) return
    let live = true, asked = 0, shown = 0
    const load = () => { const turn = ++asked; void bridge.read().then(next => { if (live && turn > shown) { shown = turn; setSnapshot(next) } }, () => {}) }
    load()
    const off = bridge.onChange(load)
    return () => { live = false; off() }
  }, [bridge])
  return bridge ? snapshot : null
}

/** 这一次在等哪几家的额度。 */
const outOf = (item: CommitteeCase, snapshot: CommitteeSnapshot | undefined) => snapshot?.members.filter(member => item.missing ? item.missing.includes(member.agent) : member.out) ?? []

/** 左栏「全部项目」下面那一行。 */
export function CommitteeRow({ snapshot, current, t, onClick }: { snapshot: CommitteeSnapshot | undefined; current: boolean; t: WorkbenchText; onClick: () => void }) {
  const cases = snapshot?.cases.filter(running) ?? [], waiting = snapshot?.waiting ?? [], item = cases.find(one => waiting.includes(one.id)) ?? cases[0], count = waiting.length
  const line = () => {
    if (!item) return t('dispatch.committee.idle')
    if (item.revising) return t('dispatch.committee.revising')
    if (item.paused) return t(item.trouble ? 'dispatch.committee.meet.trouble' : 'dispatch.committee.rowPaused')
    if (item.stage === 'preparing') return t('dispatch.committee.rowPreparing')
    if (item.stage === 'meeting') return item.merging ? t('dispatch.committee.rowMerging') : t('dispatch.committee.rowMeeting', { n: item.seats.filter(seat => seat.state === 'done').length })
    if (item.stage === 'waiting' || item.stage === 'short') return t(item.stage === 'short' ? 'dispatch.committee.rowShort' : 'dispatch.committee.rowWaiting', { agent: names(outOf(item, snapshot).map(member => member.agent), t) })
    if (item.stage === 'building') return t(item.build?.broken ? 'dispatch.committee.rowBroken' : 'dispatch.committee.rowBuilding')
    return t(item.stage === 'ready' ? 'dispatch.committee.rowReady' : 'dispatch.committee.rowAsking')
  }
  return <button type="button" className={css.group} data-all="" aria-current={current ? 'true' : undefined} onClick={onClick}>
    <span className={css.gAva} aria-hidden="true">{t('dispatch.committee.short')}</span>
    <span className={css.gName}><strong>{t('dispatch.committee')}</strong>{count > 0 && <span className={css.count} role="img" aria-label={t('dispatch.committee.waitingCount', { n: count })}>{count}</span>}</span><time />
    <span className={css.gLast}>{line()}</span>
  </button>
}

/** 委员会这一页：首页、问几句、开会、立项书、批准前确认、建项目，都占聊天的位置。 */
export function DispatchCommittee({ bridge, voice, snapshot, t, now, hasGroup, onBack, onOpenGroup }: {
  bridge: CommitteeBridge
  /** 说话输入和群聊用同一套。 */
  voice: DispatchBridge
  snapshot: CommitteeSnapshot | undefined; t: WorkbenchText; now: number
  hasGroup: (key: string) => boolean
  /** 窄窗口里回到群清单。 */
  onBack: () => void
  /** 切到建好的群。 */
  onOpenGroup: (key: string) => void
}) {
  const returned = useNotes(voice.project)
  // 立项已经往下走了的，存着的回答、修改意见就不用了。
  useEffect(() => {
    for (const { id, stage } of snapshot?.cases ?? []) {
      const { answers, others, revise, name } = unsentOf(id)
      if (stage !== 'preparing' && stage !== 'asking' && Object.keys(answers).length + Object.keys(others).length > 0) keepUnsent(id, NO_ANSWERS, true)
      if (stage === 'started' && (revise ?? name) !== undefined) keepUnsent(id, NO_REVISE, true)
    }
  }, [snapshot, returned])
  const [open, setOpenNow] = useState(memory.open)
  const [confirming, setConfirmingNow] = useState(memory.confirming)
  const [failed, setFailed] = useState(false)
  const setConfirming = (on: boolean) => { memory.confirming = on; setConfirmingNow(on); setFailed(false) }
  const setOpen = (id: string | undefined) => { memory.open = id; setOpenNow(id); setConfirming(false) }
  /** 做一件事，没做成就说一声。 */
  const act = async (work: Promise<boolean>) => { setFailed(false); const ok = await work.catch(() => false); if (!ok) setFailed(true); return ok }
  const item = snapshot?.cases.find(entry => entry.id === open)
  // 停在确认这一步时关掉了岗位用的助手：退回立项书，先换掉。填好的项目名还在。
  const off = snapshot?.members.filter(member => member.off).map(member => member.agent) ?? [], gone = item?.proposal?.bots.some(bot => off.includes(bot.agent)) === true
  // 现在不能评估、创建项目的原因；stop 还包括同时评估的已经满了。
  const blocked = snapshot?.blocked && t(`dispatch.committee.blocked.${snapshot.blocked}`), stop = blocked ?? (snapshot?.busy ? t('dispatch.committee.busy') : undefined)
  useEffect(() => { if ((gone || blocked) && confirming) setConfirming(false) }, [gone, blocked, confirming])
  const sure = !gone && !blocked && confirming && item?.proposal !== undefined && (item.stage === 'ready' || item.stage === 'shelved')
  const screen = !item ? 'home' : sure ? 'confirm' : item.stage

  // 换了一屏：刚才点的按钮没了，焦点放到这一屏的标题上，键盘接着往下走。人在别处就不抢。
  const title = useRef<HTMLHeadingElement>(null), place = `${screen}:${item?.proposal?.version ?? 0}`, shown = useRef(place)
  useLayoutEffect(() => {
    if (shown.current === place) return
    shown.current = place
    if (document.activeElement === null || document.activeElement === document.body) title.current?.focus({ preventScroll: true })
  }, [place])
  // 看着它建好的才自动进群；中途去了别处，回来看到的是「已开工」。
  const watched = useRef<string>()
  const built = item?.stage === 'started' ? item.approved?.key : undefined
  useEffect(() => {
    if (item?.stage === 'building') watched.current = item.id
    else if (built !== undefined && watched.current === item?.id) { watched.current = undefined; memory.open = undefined; memory.arriving = true; onOpenGroup(built) }
    else if (item?.id !== watched.current) watched.current = undefined
  }, [item?.stage, item?.id, built, onOpenGroup])

  const body = () => {
    if (!snapshot) return <div className={own.body}><p className={own.dim}>{t('dispatch.detailLoading')}</p></div>
    if (!item) return <Home snapshot={snapshot} stop={stop} bridge={bridge} voice={voice} t={t} now={now} onOpen={setOpen} />
    if (item.stage === 'preparing') return <Preparing item={item} stop={stop} t={t} onCarryOn={() => void act(bridge.carryOn(item.id))} />
    if (item.stage === 'asking') return <Questions key={item.id} item={item} stop={stop} returned={returned} t={t} onGo={answers => void act(bridge.meet(item.id, answers)).then(ok => { if (ok) keepUnsent(item.id, NO_ANSWERS, true) })} />
    if (item.stage === 'short' || item.stage === 'waiting') return <Quota item={item} snapshot={snapshot} stop={stop} now={now} t={t} onSettle={how => void act(bridge.settle(item.id, how))} />
    if (item.stage === 'meeting') return <Meeting item={item} stop={stop} t={t} onCarryOn={() => void act(bridge.carryOn(item.id))} />
    if (item.stage === 'building' && item.approved) return <Building item={item} blocked={blocked} t={t} onResume={() => void act(bridge.resume(item.id))} onBack={() => void act(bridge.back(item.id))} />
    if (!item.proposal) return null
    if (sure) return <Confirm item={item} proposal={item.proposal} home={snapshot.home} bridge={bridge} t={t} onBack={() => setConfirming(false)}
      onApprove={async name => {
        watched.current = item.id
        if (await act(bridge.approve(item.id, name, snapshot.home))) setConfirming(false)
        else watched.current = undefined
      }} />
    const key = item.approved?.key
    return <ProposalView item={item} proposal={item.proposal} models={snapshot.models} off={off} t={t} now={now} readOnly={item.stage === 'started'}
      onPick={(dispute, option) => void act(bridge.pick(item.id, dispute, option))} onBot={(kind, change) => act(bridge.setBot(item.id, kind, change))}
      foot={item.stage === 'started' ? key !== undefined && hasGroup(key) && <div className={own.foot}><button type="button" className={css.btn} data-solid="" onClick={() => onOpenGroup(key)}>{t('dispatch.committee.toGroup')}</button></div>
        : focusProblem => <Actions key={item.id} item={item} returned={returned} proposal={item.proposal!} off={off} blocked={blocked} t={t} onProblem={focusProblem} onApprove={() => setConfirming(true)}
            onRevise={text => act(bridge.revise(item.id, text))} onShelve={item.stage === 'ready' ? () => void act(bridge.shelve(item.id)).then(ok => { if (ok) setOpen(undefined) }) : undefined} />} />
  }
  const canDrop = item !== undefined && ['preparing', 'asking', 'short', 'waiting', 'meeting'].includes(item.stage)
  return <section className={css.chat} data-committee={screen} aria-label={t('dispatch.committee')}>
    <header className={css.cHead}>
      {item ? <button type="button" className={css.back} data-always="" aria-label={t(sure ? 'dispatch.committee.confirm.back' : 'dispatch.committee.home')} onClick={() => sure ? setConfirming(false) : setOpen(undefined)}><IconChevronLeftOutlineMedium size={14} /></button>
        : <button type="button" className={css.back} aria-label={t('dispatch.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>}
      <h2 ref={title} tabIndex={-1}>{item ? titleOf(item) : t('dispatch.committee')}</h2>
      {item && <CaseTag item={item} t={t} />}
      {item?.proposal && item.proposal.version > 1 && <span className={css.cDir}>{t('dispatch.committee.version', { n: item.proposal.version })}</span>}
    </header>
    {body()}
    {failed && <p className={css.sayAlert} role="alert">{t('dispatch.committee.failed')}</p>}
    {canDrop && <DropBar t={t} onDrop={() => void act(bridge.drop(item.id)).then(ok => { if (ok) { keepUnsent(item.id, { ...NO_ANSWERS, ...NO_REVISE }, true); memory.unsent.delete(item.id); setOpen(undefined) } })} />}
  </section>
}

/** 群里点「看立项书」：只读的已批准版，占聊天的位置。 */
export function CommitteeProposal({ item, models, t, now, onBack }: { item: CommitteeCase; models: CommitteeSnapshot['models']; t: WorkbenchText; now: number; onBack: () => void }) {
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  return <section className={css.chat} aria-label={t('dispatch.committee.proposal')}>
    <header className={css.cHead}>
      <button ref={back} type="button" className={css.back} data-always="" aria-label={t('dispatch.changes.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.committee.proposal')}</h2><CaseTag item={item} t={t} />
      {item.approved && <span className={css.cDir}>{t('dispatch.committee.approved', { date: dateText(item.approved.at, 0, t) })}</span>}
    </header>
    <ProposalView item={item} proposal={item.proposal!} models={models} t={t} now={now} readOnly />
  </section>
}

/** 群头下面那一条：第几步、哪天给他看，展开是每一步和谁在干。 */
export function CommitteeStrip({ item, models, t, onOpen, onRoles }: { item: CommitteeCase; models: CommitteeSnapshot['models']; t: WorkbenchText; onOpen: () => void; /** 打开本项目的岗位分工；后台没有这项能力时不给。 */ onRoles?: (() => void) | undefined }) {
  const [shown, setShown] = useState(false), list = useId(), toggle = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (memory.arriving) { memory.arriving = false; if (document.activeElement === null || document.activeElement === document.body) toggle.current?.focus({ preventScroll: true }) } }, [])
  const proposal = item.proposal, approved = item.approved
  if (!proposal || !approved) return null
  const step = proposal.milestones[approved.step], plan = schedule(proposal, item.picks)
  if (!step) return null
  const dateOf = (milestone: Proposal['milestones'][number]) => dateText(approved.at, plan.days[proposal.milestones.indexOf(milestone)]!, t)
  return <section className={`${css.outside} ${own.strip}`} data-open={shown ? '' : undefined} aria-label={t('dispatch.committee.proposal')}>
    <div className={css.oHead}>
      <button ref={toggle} type="button" aria-expanded={shown} aria-controls={list} onClick={() => setShown(!shown)}><IconChevronRightOutlineMedium size={10} />
        <span className={css.oTitle}>{t('dispatch.committee.strip', { n: approved.step + 1, total: proposal.milestones.length, title: step.title })}</span>
        <span className={own.stripDate}>{t('dispatch.committee.strip.next', { date: dateOf(step) })}</span></button>
      {onRoles && <button type="button" className={css.btn} data-quiet="" data-roles="" onClick={onRoles}>{t('dispatch.committee.bots')}</button>}
      <button type="button" className={css.btn} data-quiet="" onClick={onOpen}>{t('dispatch.committee.strip.open')}</button>
    </div>
    {shown && <div id={list} className={own.stripBody}>
      <ol>{proposal.milestones.map((milestone, index) => <li key={milestone.id} data-state={index < approved.step ? 'done' : index === approved.step ? 'doing' : 'todo'}>
        <Mark state={index < approved.step ? 'done' : index === approved.step ? 'doing' : 'todo'} /><span>{milestone.title}</span><time>{dateOf(milestone)}</time></li>)}</ol>
      <ul>{projectBots(item).map(bot => <li key={bot.kind} data-agent={bot.agent}><Ava who={bot.agent} small t={t} /><b>{bot.name}</b><span>{modelText(models, bot)}</span></li>)}</ul>
    </div>}
  </section>
}

/** 做好了打勾，正在做是实心块，还没做是空框，断了是叉；旁边都另有文字。 */
function Mark({ state }: { state: 'done' | 'doing' | 'todo' | 'broken' }) {
  return <i className={own.mark} data-state={state} aria-hidden="true">{state === 'done' ? <IconCheckOutlineMedium size={10} /> : state === 'broken' ? <IconCloseOutlineMedium size={10} /> : null}</i>
}
const stageTags = { preparing: 'live', asking: 'ask', short: 'ask', waiting: 'live', meeting: 'live', ready: 'ask', shelved: 'stopped', building: 'live', started: 'report' } as const
function CaseTag({ item, t }: { item: CommitteeCase; t: WorkbenchText }) {
  if (item.revising) return <Tag s="live">{t('dispatch.committee.stage.revising')}</Tag>
  if (item.paused) return <Tag s="ask">{t('dispatch.committee.stage.paused')}</Tag>
  return item.build?.broken ? <Tag s="failed">{t('dispatch.committee.stage.broken')}</Tag> : <Tag s={stageTags[item.stage]}>{t(`dispatch.committee.stage.${item.stage}`)}</Tag>
}

/** 这一版刚改的地方。 */
function Changed({ on, t }: { on: boolean | undefined; t: WorkbenchText }) { return on ? <> <Tag s="plan">{t('dispatch.committee.changed')}</Tag></> : null }

function Home({ snapshot, stop, bridge, voice, t, now, onOpen }: { snapshot: CommitteeSnapshot; stop: string | undefined; bridge: CommitteeBridge; voice: DispatchBridge; t: WorkbenchText; now: number; onOpen: (id: string) => void }) {
  const current = snapshot.cases.filter(running), past = snapshot.cases.filter(item => !running(item))
  const list = (title: string, items: readonly CommitteeCase[]) => items.length > 0 && <section className={css.bSec} aria-label={title}>
    <h3>{title}</h3>
    <ul>{items.map(item => <li key={item.id}><button type="button" className={own.past} onClick={() => onOpen(item.id)}>
      <span className={own.pastTop}><strong>{titleOf(item)}</strong><CaseTag item={item} t={t} /></span><time>{dayText(item.at, now, t)}</time>
      {item.proposal && <span className={own.pastText}>{item.proposal.reason}</span>}</button></li>)}</ul>
  </section>
  return <div className={own.body}>
    {!!snapshot.lost && <p className={own.lost} role="note">{t('dispatch.committee.lost', { n: snapshot.lost })}</p>}
    {list(t('dispatch.committee.now'), current)}
    <p className={own.lead}>{t('dispatch.committee.intro')}</p>
    <IdeaBox bridge={bridge} voice={voice} stop={stop} t={t} onBegun={onOpen} />
    <ul className={own.members} aria-label={t('dispatch.committee.members')}>{snapshot.members.map(member => <li key={member.agent} data-agent={member.agent}>
      <Ava who={member.agent} t={t} /><span><b>{t(agentKeys[member.agent])}</b><small>{member.model}</small><small data-off={member.out || member.off ? '' : undefined}>{member.off ? t('dispatch.committee.off') : !member.out ? t('dispatch.committee.canJoin') : member.backAt === undefined ? t('dispatch.committee.outUnknown') : t('dispatch.committee.backAt', { time: backText(member.backAt, now, t) })}</small></span></li>)}</ul>
    {list(t('dispatch.committee.past'), past)}
  </div>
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
    if (idea.draft || idea.files.length > 0 || (!text.trim() && again.length === 0)) return
    setIdea({ draft: text, again })
  },
})
const setDraft = (draft: string) => setIdea({ draft })
const setError = (error: string | undefined) => setIdea({ error })
const setFiles = (change: (files: readonly Waiting[]) => readonly Waiting[]) => setIdea({ files: change(idea.files) })

/** 说想法的输入框：样子和群聊的一样，字多所以单独占一行。 */
function IdeaBox({ bridge, voice, stop, t, onBegun }: { bridge: CommitteeBridge; voice: DispatchBridge; /** 现在不能开始的原因。 */ stop: string | undefined; t: WorkbenchText; onBegun: (id: string) => void }) {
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
    onBegun(id)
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

function Questions({ item, stop, returned, t, onGo }: { item: CommitteeCase; stop: string | undefined; /** 放回过几次：变了就重新取一次写着的。 */ returned: number; t: WorkbenchText; onGo: (answers: Record<string, string>) => void }) {
  const [{ answers, others }, setSaid] = useState(() => unsentOf(item.id))
  useEffect(() => setSaid(unsentOf(item.id)), [item.id, returned])
  const lost = noteFailed(answersOf(item.id)) && Object.keys(answers).length + Object.keys(others).length > 0
  /** 选一项就清掉手写的，手写的不动选过的；每一下都记着，换页再回来还在。 */
  const say = (id: string, change: { option?: string; other: string }) => {
    const now = unsentOf(item.id)
    keepUnsent(item.id, { others: { ...now.others, [id]: change.other }, ...(change.option !== undefined && { answers: { ...now.answers, [id]: change.option } }) })
    setSaid(unsentOf(item.id))
  }
  const any = t('dispatch.committee.ask.any')
  const go = () => onGo(Object.fromEntries(item.questions.flatMap(({ id, options }) => { const said = others[id]?.trim() || options.find(option => option === answers[id]); return said && said !== any ? [[id, said]] : [] })))
  return <>
    <div className={own.body}>
      <h3 className={own.title}>{t('dispatch.committee.ask.title', { n: item.questions.length })}</h3>
      {item.questions.map(question => <fieldset key={question.id} className={own.question}>
        <legend>{question.text}</legend>
        <div className={own.picks}>
          {[...question.options, any].map(option => <label key={option} className={own.pick}>
            <input type="radio" name={`${item.id}:${question.id}`} checked={!others[question.id]?.trim() && answers[question.id] === option}
              onChange={() => say(question.id, { option, other: '' })} />{option}</label>)}
          <input type="text" className={own.input} maxLength={200} value={others[question.id] ?? ''} placeholder={t('dispatch.committee.ask.other')} aria-label={t('dispatch.committee.ask.otherLabel', { question: question.text })}
            onChange={event => say(question.id, { other: event.target.value })} />
        </div>
      </fieldset>)}
      <div className={own.actions}><button type="button" className={css.btn} data-solid="" disabled={stop !== undefined} onClick={go}>{t('dispatch.committee.ask.go')}</button><span className={own.dim}>{stop ?? t('dispatch.committee.ask.note')}</span></div>
      {lost && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}
    </div>
  </>
}

function Quota({ item, snapshot, stop, now, t, onSettle }: { item: CommitteeCase; snapshot: CommitteeSnapshot; stop: string | undefined; now: number; t: WorkbenchText; onSettle: (how: 'wait' | 'without') => void }) {
  const out = outOf(item, snapshot), waiting = item.stage === 'waiting', without = canGoWithout(item)
  const agent = names(out.map(member => member.agent), t), back = Math.max(...out.map(member => member.backAt ?? NaN)), known = Number.isFinite(back)
  // 脚本说额度用完时，用量里不一定读得到恢复时间。
  const time = known ? backText(back, now, t) : ''
  return <div className={own.body} role="status">
    <h3 className={own.title}>{t(known ? waiting ? 'dispatch.committee.quota.waiting' : 'dispatch.committee.quota.title' : waiting ? 'dispatch.committee.quota.waitingUnknown' : 'dispatch.committee.quota.titleUnknown', { agent, time })}</h3>
    <p className={own.text}>{t(waiting ? 'dispatch.committee.quota.waitingBody' : without ? 'dispatch.committee.quota.body' : 'dispatch.committee.quota.only', { agent })}</p>
    <div className={own.actions}>
      {!waiting && <button type="button" className={css.btn} data-solid="" onClick={() => onSettle('wait')}>{t('dispatch.committee.quota.wait')}</button>}
      {without && <button type="button" className={css.btn} disabled={stop !== undefined} onClick={() => onSettle('without')}>{t('dispatch.committee.quota.without')}</button>}
      {without && stop && <span className={own.dim}>{stop}</span>}
    </div>
  </div>
}

/** 还没有问题可答：正在整理，或者停在半路等他点继续。 */
function Preparing({ item, stop, t, onCarryOn }: { item: CommitteeCase; stop: string | undefined; t: WorkbenchText; onCarryOn: () => void }) {
  return <div className={own.body}>
    <h3 className={own.title} role="status">{t(item.paused ? item.trouble ? 'dispatch.committee.ask.trouble' : 'dispatch.committee.ask.paused' : 'dispatch.committee.ask.preparing')}</h3>
    <p className={own.text}>{t(item.paused ? 'dispatch.committee.ask.pausedNote' : 'dispatch.committee.ask.preparingNote')}</p>
    {item.paused && <div className={own.actions}><button type="button" className={css.btn} data-solid="" disabled={stop !== undefined} onClick={onCarryOn}>{t('dispatch.committee.ask.carryOn')}</button>{stop && <span className={own.dim}>{stop}</span>}</div>}
  </div>
}

function Meeting({ item, stop, t, onCarryOn }: { item: CommitteeCase; stop: string | undefined; t: WorkbenchText; onCarryOn: () => void }) {
  const two = item.seats.some(seat => seat.state === 'absent')
  return <div className={own.body}>
    <h3 className={own.title} role="status">{t(item.paused ? item.trouble ? 'dispatch.committee.meet.trouble' : 'dispatch.committee.meet.paused' : item.merging ? 'dispatch.committee.meet.merge' : two ? 'dispatch.committee.meet.titleTwo' : 'dispatch.committee.meet.title', { agent: t(agentKeys[item.merger]) })}</h3>
    <p className={own.text}>{t(item.paused ? item.trouble ? 'dispatch.committee.meet.troubleNote' : 'dispatch.committee.meet.pausedNote' : 'dispatch.committee.meet.note')}</p>
    {item.paused && <div className={own.actions}><button type="button" className={css.btn} data-solid="" disabled={stop !== undefined} onClick={onCarryOn}>{t('dispatch.committee.meet.carryOn')}</button>{stop && <span className={own.dim}>{stop}</span>}</div>}
    <ul className={own.seats}>
      {item.seats.map(seat => <li key={seat.agent} data-agent={seat.agent} data-state={item.paused && seat.state === 'reading' ? 'todo' : seat.state}><Ava who={seat.agent} t={t} />
        <span><b>{t(agentKeys[seat.agent])}</b><small>{seat.model}</small></span>
        <em>{seat.state !== 'absent' && <Mark state={seat.state === 'done' ? 'done' : item.paused ? 'todo' : 'doing'} />}{t(item.paused && seat.state === 'reading' ? 'dispatch.committee.meet.unfinished' : `dispatch.committee.meet.${seat.state}`)}</em></li>)}
      <li data-agent={item.merger} data-state={item.merging ? 'reading' : 'todo'}><Ava who={item.merger} t={t} />
        <span><b>{t(agentKeys[item.merger])}</b><small>{t('dispatch.committee.meet.mergeRow')}</small></span>
        <em><Mark state={item.merging ? 'doing' : 'todo'} />{t(item.merging ? 'dispatch.committee.meet.merging' : 'dispatch.committee.meet.mergeWait')}</em></li>
    </ul>
  </div>
}

/** 收起一层以后，把焦点放回打开它的那个按钮。 */
function useReturn(entry: { current: HTMLButtonElement | null }, shut: () => void) {
  const back = useRef(false)
  useLayoutEffect(() => { if (back.current && entry.current) { back.current = false; entry.current.focus({ preventScroll: true }) } })
  return () => { back.current = true; shut() }
}

/** 「不立项了」和它的确认，停在底部。 */
function DropBar({ t, onDrop }: { t: WorkbenchText; onDrop: () => void }) {
  const [ask, setAsk] = useState(false), box = useRef<HTMLDivElement>(null), entry = useRef<HTMLButtonElement>(null)
  // 焦点先落在「接着来」上，免得一下回车就丢了；收起后放回原来的按钮。
  useEffect(() => { if (ask) box.current?.querySelector<HTMLElement>('button:last-child')?.focus() }, [ask])
  const close = useReturn(entry, () => setAsk(false))
  if (!ask) return <div className={own.foot}><button ref={entry} type="button" className={css.btn} data-quiet="" onClick={() => setAsk(true)}>{t('dispatch.committee.drop')}</button></div>
  return <div ref={box} className={css.confirm} role="alertdialog" aria-label={t('dispatch.committee.drop')} onKeyDown={event => { if (isEscape(event)) { event.preventDefault(); close() } }}>
    <p><b>{t('dispatch.committee.drop.title')}</b>{t('dispatch.committee.drop.body')}</p>
    <div><button type="button" className={css.btn} data-danger="" onClick={onDrop}>{t('dispatch.committee.drop')}</button><button type="button" className={css.btn} onClick={close}>{t('dispatch.committee.drop.no')}</button></div>
  </div>
}

export type ChangeBot = (kind: BotKind, change: BotChange) => Promise<boolean>
/** 立项书：先是结论和四个数，再是要他定的，细节往下排。 */
function ProposalView({ item, proposal, models, off = [], t, now, readOnly, onPick, onBot, foot }: {
  item: CommitteeCase; proposal: Proposal; models: CommitteeSnapshot['models']; /** 设置里关掉的助手。 */ off?: readonly CommitteeAgent[]; t: WorkbenchText; now: number
  /** 已批准的只看不改。 */
  readOnly?: boolean
  onPick?: (dispute: string, option: string) => void; onBot?: ChangeBot
  /** 底部固定的那一条；要能带人去还没定好的地方，所以可以是函数。 */
  foot?: ReactNode | ((focusProblem: () => void) => ReactNode)
}) {
  const [opinions, setOpinions] = useState(false), body = useRef<HTMLDivElement>(null), opinionsId = useId()
  // 出了新的一版：回到最上面，先看改了什么。
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0 }, [proposal.version])
  const plan = schedule(proposal, item.picks), base = item.approved?.at ?? now
  // 第一句是结论，单独突出；理由按正文排。
  const [, verdict, why] = /^([^。！？]*[。！？]?)(.*)$/su.exec(proposal.reason)!
  const focusProblem = () => {
    const open = proposal.disputes.find(dispute => item.picks[dispute.id] === undefined)
    const kind = proposal.bots.find(bot => off.includes(bot.agent))?.kind ?? 'review'
    const target = body.current?.querySelector<HTMLElement>(open ? `[data-dispute="${open.id}"] input` : `[data-bot="${kind}"] select`)
    target?.scrollIntoView({ block: 'center' })
    target?.focus({ preventScroll: true })
  }
  /** 批准以后就不再标哪里改过。 */
  const fresh = !readOnly
  const lines = (list: readonly { text: string; changed?: true }[]) => <ul>{list.map(line => <li key={line.text}>{line.text}<Changed t={t} on={fresh && line.changed} /></li>)}</ul>
  return <>
    <div ref={body} className={own.body} aria-busy={item.revising}>
      {proposal.absent.length > 0 && <p className={own.absent} role="note">{t('dispatch.committee.absent', { agents: names(proposal.absent, t) })}</p>}
      <section className={own.top}>
        <div className={own.verdict}><Tag s={proposal.verdict === 'do' ? 'report' : 'plan'}>{t(`dispatch.committee.verdict.${proposal.verdict}`)}</Tag><strong>{verdict}</strong>{why && <p>{why}</p>}</div>
        <dl className={own.figures} aria-live="polite">
          <div><dt>{t('dispatch.committee.smooth')}<Changed t={t} on={fresh && proposal.days.changed} /></dt><dd>{dateText(base, plan.smooth, t)}</dd></div>
          <div><dt>{t('dispatch.committee.steady')}<Changed t={t} on={fresh && proposal.days.changed} /></dt><dd>{dateText(base, plan.steady, t)}</dd></div>
          <div><dt>{t('dispatch.committee.cost')}</dt><dd>{plan.cost > 0 ? t('dispatch.committee.yuan', { n: plan.cost }) : t('dispatch.committee.free')}</dd></div>
          <div className={own.risk}><dt>{t('dispatch.committee.risk')}</dt><dd>{proposal.risk}</dd></div>
        </dl>
        {proposal.changes.length > 0 && !readOnly && <div className={own.changes} role="status"><b>{t('dispatch.committee.changes', { n: proposal.changes.length })}</b><ul>{proposal.changes.map(change => <li key={change}>{change}</li>)}</ul></div>}
      </section>
      {proposal.disputes.map(dispute => <fieldset key={dispute.id} className={own.dispute} data-dispute={dispute.id} data-open={item.picks[dispute.id] === undefined ? '' : undefined}>
        <legend><b>{t(item.picks[dispute.id] === undefined ? 'dispatch.committee.decide' : 'dispatch.committee.decided')}</b>{dispute.question}</legend>
        {dispute.options.map(option => <label key={option.id} className={own.option}>
          <input type="radio" name={`${item.id}:${dispute.id}`} checked={item.picks[dispute.id] === option.id} disabled={readOnly || item.revising} onChange={() => onPick?.(dispute.id, option.id)} />
          <span><strong>{option.title}{option.recommended && <Tag s="plan">{t('dispatch.committee.recommended')}</Tag>}</strong><span>{option.effect}</span><small>{t('dispatch.committee.by', { agents: names(option.by, t) })}</small></span></label>)}
      </fieldset>)}
      <section className={css.bSec}>
        <h3>{t('dispatch.committee.scope')}</h3>
        <dl className={own.scope}>
          <dt>{t('dispatch.committee.goal')}</dt><dd>{proposal.goal}</dd>
          <dt>{t('dispatch.committee.done')}</dt><dd>{lines(proposal.done)}</dd>
          <dt>{t('dispatch.committee.skip')}</dt><dd>{proposal.skip.join('、')}</dd>
          <dt>{t('dispatch.committee.deliver')}</dt><dd>{proposal.deliver.join('、')}</dd>
          {item.answers.length > 0 && <><dt>{t('dispatch.committee.said')}</dt><dd>{item.answers.join('、')}</dd></>}
        </dl>
      </section>
      <section className={css.bSec}>
        <h3>{t('dispatch.committee.steps')}<span>{proposal.milestones.length}</span></h3>
        <ol className={own.steps}>{proposal.milestones.map((step, index) => <li key={step.id}>
          <time>{dateText(base, plan.days[index]!, t)}</time>
          <div>
            <strong>{index + 1}. {step.title}<Changed t={t} on={fresh && step.changed} /></strong>
            <p><b>{t('dispatch.committee.see')}</b>{step.see}</p>
            <div className={own.criteria}><b>{t('dispatch.committee.pass')}</b>
              <ol>{step.pass.map(text => <li key={text}>{text}</li>)}</ol>
            </div>
            {plan.waits[index] && <p><b>{t('dispatch.committee.wait')}</b>{t('dispatch.committee.waitDays', { n: plan.waits[index].days, why: plan.waits[index].why })}</p>}
          </div>
        </li>)}</ol>
      </section>
      <section className={css.bSec}>
        <h3>{t('dispatch.committee.risks')}<span>{proposal.risks.length}</span></h3>
        <dl className={own.risks}>{proposal.risks.map(risk => <div key={risk.text}><dt>{risk.text}</dt><dd>{risk.plan}</dd></div>)}</dl>
      </section>
      <Bots key={proposal.version} proposal={proposal} models={models} off={off} t={t} past={item.approved?.bots !== undefined} readOnly={readOnly === true} locked={item.revising === true} onBot={onBot} />
      <section className={own.opinions} data-open={opinions ? '' : undefined}>
        <button type="button" aria-expanded={opinions} aria-controls={opinionsId} onClick={() => setOpinions(!opinions)}><IconChevronRightOutlineMedium size={10} />{t(proposal.absent.length > 0 ? 'dispatch.committee.opinionsTwo' : 'dispatch.committee.opinions')}</button>
        {opinions && <ul id={opinionsId}>{proposal.opinions.map(opinion => <li key={opinion.agent} data-agent={opinion.agent}><Ava who={opinion.agent} small t={t} /><div><b>{t(agentKeys[opinion.agent])}</b><p>{opinion.text}</p></div></li>)}</ul>}
      </section>
    </div>
    {typeof foot === 'function' ? foot(focusProblem) : foot}
  </>
}

/** 岗位分工：每个岗位负责什么、由哪家助手、用哪个模型；可以换模型和深度，立项书里还能加、去掉。总负责只能换 Claude 的型号。立项书和开工后的项目共用。 */
export function Bots({ proposal, models, off, t, readOnly, locked, fixed = false, past = false, onBot }: { proposal: Pick<Proposal, 'bots' | 'spares' | 'version'>; models: CommitteeSnapshot['models']; off: readonly CommitteeAgent[]; t: WorkbenchText; readOnly: boolean; /** 正在改立项书，先不让动。 */ locked: boolean
  /** 项目已经开工：岗位不增减，标题由外面写；功能开发和审查不能选成同一家；总负责多一个本项目的上限；存没存上写在刚改的那一行。 */ fixed?: boolean
  /** 开工后在群里改过分工：立项书里这一段是批准时的记录，标题写明。 */ past?: boolean; onBot: ChangeBot | undefined }) {
  // 存好再取回来要几秒，这期间先按他刚选的显示；接着换深度也要用新选的模型。
  const [picked, setPicked] = useState<Partial<Record<BotKind, BotChoice>>>({})
  const drop = (gone: (kind: BotKind) => boolean) => setPicked(now => Object.fromEntries(Object.entries(now).filter(([kind]) => !gone(kind as BotKind))))
  useEffect(() => drop(kind => { const saved = proposal.bots.find(bot => bot.kind === kind), want = picked[kind]; return !saved || !want || saved.agent === want.agent && saved.model === want.model && saved.effort === want.effort && (want.context === undefined || saved.context === want.context) }), [proposal])
  /** 开工后的项目：刚改的那一行存上了没有。「已保存」过一会儿收起，没存上的一直留到下次改。 */
  const [note, setNote] = useState<{ kind: BotKind; ok: boolean }>()
  useEffect(() => {
    if (!note?.ok) return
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
    void onBot?.(kind, want).then(ok => { if (!ok) drop(name => name === kind); if (fixed) setNote({ kind, ok }) })
  }
  const valueOf = (agent: CommitteeAgent, id: string) => id || 'default:' + agent
  const pickModel = (bot: Bot, value: string) => {
    for (const agent of dispatchAgents) {
      const model = botModels(models, bot.kind, agent).find(m => valueOf(agent, m.id) === value)
      if (model) return change(bot, { agent, model: model.id, effort: keepEffort(model.efforts, projectRole(bot) ? bot.effort : '') })
    }
  }
  const remove = (bot: Bot) => { void onBot?.(bot.kind, 'remove'); list.current?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true }) }
  /** 「Codex · GPT Astra · 思考 深」：哪家助手、哪个模型、想多深，用字写全。 */
  const who = (bot: Bot) => `${t(agentKeys[bot.agent])} · ${modelText(models, bot)}${projectRole(bot) && bot.effort ? ` · ${t('dispatch.roleEffortShort')} ${effortText(bot.effort, t)}` : ''}`
  return <section ref={list} className={css.bSec}>
    {!fixed && <h3 tabIndex={-1}>{t(past ? 'dispatch.committee.bots.past' : 'dispatch.committee.bots')}<span>{bots.length}</span></h3>}
    <ul className={own.bots} data-fixed={fixed ? '' : undefined}>{bots.map(bot => {
      const blocks = botBlocks(bots, bot.kind, off, fixed), pool = bot.kind === 'lead' ? ['claude'] as const : dispatchAgents
      const id = projectRole(bot) ? bot.model : '', value = valueOf(bot.agent, id)
      const known = botModels(models, bot.kind, bot.agent).find(model => model.id === id)
      const gone = off.includes(bot.agent), bad = gone || invalidReview(bot) || clash && (bot.kind === 'backend' || bot.kind === 'review')
      /** 现在这家关掉了，别家也一家都选不了：不叫人换模型，叫人先去设置里打开。 */
      const stuck = pool.every(agent => blocks[agent] !== undefined || botModels(models, bot.kind, agent).length === 0)
      const goneText = bot.kind === 'lead' ? t('dispatch.committee.bots.gone.lead') : stuck ? t(fixed ? 'dispatch.projectRoles.gone.none' : 'dispatch.committee.bots.gone.none')
        : t(fixed ? 'dispatch.projectRoles.gone' : 'dispatch.committee.bots.gone', { agent: t(agentKeys[bot.agent]) })
      const access = botAccess(bot), limit = fixed && bot.kind === 'lead' ? bot.context ?? defaultContextLimit : undefined
      // 现有的上限不在可选的几档里也照样显示在框里。
      const limits = limit === undefined || (contextLimits as readonly number[]).includes(limit) ? contextLimits : [limit, ...contextLimits]
      return <li key={bot.kind} data-bot={bot.kind} data-agent={bot.agent}>
        <Ava who={bot.agent} small t={t} />
        <div><h4>{bot.name}{!readOnly && !fixed && bot.changed && <span data-changed=""><Changed t={t} on /></span>}{!(fixed && access === 'own') && <span>{t(`dispatch.committee.bots.${access}`)}</span>}
          {fixed && <span role="status">{note?.kind === bot.kind && note.ok && <Tag s="done">{t('dispatch.roleSaved')}</Tag>}</span>}</h4>
          {fixed && <p className={own.who} data-who="">{who(bot)}</p>}<p>{bot.duty}</p></div>
        {readOnly ? <p className={own.fixed}>{who(bot)}</p> : <div className={own.botPick}>
          <select className={css.pick} disabled={locked} value={value} aria-label={t('dispatch.roleModelLabel', { role: bot.name })} aria-invalid={bad || undefined} aria-describedby={gone ? `${noteId}-${bot.kind}` : bad ? noteId : undefined} onChange={event => pickModel(bot, event.target.value)}>
            {!known && <option value={value} disabled>{invalidReview(bot) ? t('dispatch.committee.needReviewModel') : modelText(models, bot)}</option>}
            {pool.map(agent => { const why = blocks[agent]
              return <optgroup key={agent} disabled={why !== undefined} label={why ? t(`dispatch.committee.bots.blocked.${why}`, { agent: t(agentKeys[agent]) }) : t(agentKeys[agent])}>{botModels(models, bot.kind, agent).map(model => <option key={model.id} value={valueOf(agent, model.id)}>{model.name}</option>)}</optgroup> })}
          </select>
          {known && known.efforts.length > 0 && <label className={css.pick}><span aria-hidden="true">{t('dispatch.roleEffortShort')}</span>
            <select disabled={locked} value={bot.effort} aria-label={t('dispatch.roleEffortLabel', { role: bot.name })} onChange={event => change(bot, { effort: event.target.value })}>{known.efforts.map(id => <option key={id} value={id}>{effortText(id, t)}</option>)}</select></label>}
          {limit !== undefined && <label className={css.pick} data-slot="context"><span aria-hidden="true">{t('dispatch.roleContextShort')}</span>
            <select disabled={locked} value={limit} aria-label={t('dispatch.roleContextLabel', { role: bot.name })} aria-describedby={`${noteId}-limit`} onChange={event => change(bot, { context: Number(event.target.value) })}>
              {limits.map(value => <option key={value} value={value}>{value > 0 ? countText(value) : t('dispatch.roleContext.none')}</option>)}</select></label>}
          {bot.kind !== 'lead' && !fixed && <button type="button" className={css.x} disabled={locked} aria-label={t('dispatch.committee.bots.remove', { name: bot.name })} title={t('dispatch.committee.bots.remove', { name: bot.name })} onClick={() => remove(bot)}><IconCloseOutlineMedium size={12} /></button>}
        </div>}
        {limit !== undefined && <p id={`${noteId}-limit`} className={own.limit}>{t('dispatch.projectRoles.limit')}</p>}
        {note?.kind === bot.kind && !note.ok && <p className={own.alert} role="alert">{t('dispatch.projectRoles.failed', { role: bot.name })}</p>}
        {gone && !readOnly && <p id={`${noteId}-${bot.kind}`} className={own.alert} role="alert">{goneText}</p>}
        {clash && bot.kind === 'review' && <p id={noteId} className={own.alert} role="alert">{t('dispatch.committee.bots.clash')}</p>}
      </li>
    })}</ul>
    {!readOnly && !fixed && (bots.length >= maxBots ? <p className={own.dim}>{t('dispatch.committee.bots.full', { n: maxBots })}</p>
      : spares.length > 0 && <div className={own.spares} role="group" aria-label={t('dispatch.committee.bots.add')}><span className={own.dim}>{t('dispatch.committee.bots.add')}</span>
        {spares.map(bot => <button type="button" key={bot.kind} className={css.btn} data-quiet="" disabled={locked} title={bot.duty} onClick={() => void onBot?.(bot.kind, 'add')}><IconPlusOutlineMedium size={12} />{bot.name}</button>)}</div>)}
  </section>
}

/** 立项书底部：批准、改一下、先放着。还有没定的时，点批准带他过去。 */
function Actions({ item, returned, proposal, off, blocked, t, onProblem, onApprove, onRevise, onShelve }: {
  item: CommitteeCase; /** 放回过几次：变了就重新取一次写着的。 */ returned: number; proposal: Proposal; off: readonly CommitteeAgent[]; blocked: string | undefined; t: WorkbenchText; onProblem: () => void; onApprove: () => void; onRevise: (text: string) => Promise<boolean>; onShelve: (() => void) | undefined
}) {
  const [{ revising: editing, revise: text = item.reviseKept ?? '' }, setDraft] = useState(() => unsentOf(item.id)), back = useRef(editing), whyId = useId(), entry = useRef<HTMLButtonElement>(null)
  // 放回来的那一框不抢焦点。
  const shown = useRef(returned)
  useEffect(() => { if (shown.current === returned) return; shown.current = returned; back.current = true; setDraft(unsentOf(item.id)) }, [item.id, returned])
  const left = proposal.disputes.filter(dispute => item.picks[dispute.id] === undefined).length
  const why = left > 0 ? t('dispatch.committee.needPick', { n: left }) : proposal.bots.some(bot => off.includes(bot.agent)) ? t('dispatch.committee.needAgent') : clashes(proposal.bots) ? t('dispatch.committee.needSwap') : proposal.bots.some(invalidReview) ? t('dispatch.committee.needReviewModel') : undefined
  const write = (change: Partial<Unsent>, done = false) => { keepUnsent(item.id, change, done); setDraft(unsentOf(item.id)) }
  const close = useReturn(entry, () => write({ revising: false }))
  if (item.revising) return <div className={own.foot}><p className={own.dim} role="status">{t('dispatch.committee.revising')}</p></div>
  if (editing) return <form className={own.foot} onKeyDown={event => { if (isEscape(event)) { event.preventDefault(); close() } }}
    onSubmit={event => { event.preventDefault(); const said = text.trim(); if (said) void onRevise(said).then(ok => { if (ok) write({ revise: undefined, revising: false }, true) }) }}>
    <input type="text" className={own.input} autoFocus={!back.current} maxLength={500} value={text} aria-label={t('dispatch.committee.revise.label')} placeholder={t('dispatch.committee.revise.placeholder')} onChange={event => write({ revise: event.target.value })} />
    <button type="submit" className={css.btn} data-solid="" disabled={!text.trim() || blocked !== undefined}>{t('dispatch.committee.revise.go')}</button>
    <button type="button" className={css.btn} data-quiet="" onClick={close}>{t('dispatch.committee.revise.no')}</button>
    {noteFailed(reviseOf(item.id)) && text.trim() && <p className={`${own.alert} ${own.lost}`} role="alert">{t('dispatch.notes.lost')}</p>}
  </form>
  return <div className={own.foot}>
    {item.reviseFailed && <p className={own.dim} role="alert">{t('dispatch.committee.reviseFailed')}</p>}
    {blocked && <p className={own.dim} role="status">{blocked}</p>}
    <button type="button" className={css.btn} data-solid="" disabled={blocked !== undefined} aria-disabled={why !== undefined || undefined} aria-describedby={why ? whyId : undefined} onClick={() => why ? onProblem() : onApprove()}>{t('dispatch.committee.approve')}</button>
    <button ref={entry} type="button" className={css.btn} disabled={blocked !== undefined} onClick={() => { back.current = false; write({ revising: true, ...(!unsentOf(item.id).revise && { revise: item.reviseKept }) }) }}>{t('dispatch.committee.revise')}</button>
    {onShelve && <button type="button" className={css.btn} data-quiet="" onClick={onShelve}>{t('dispatch.committee.shelve')}</button>}
    {!blocked && why && <button type="button" id={whyId} className={own.why} onClick={onProblem}>{why}</button>}
  </div>
}

function Confirm({ item, proposal, home, bridge, t, onBack, onApprove }: { item: CommitteeCase; proposal: Proposal; home: string; bridge: CommitteeBridge; t: WorkbenchText; onBack: () => void; onApprove: (name: string) => Promise<void> }) {
  const [name, setNameNow] = useState(unsentOf(item.id).name ?? proposal.title), [taken, setTaken] = useState<string>(), [sending, setSending] = useState(false)
  const noteId = useId(), inputId = useId(), input = useRef<HTMLInputElement>(null)
  const setName = (next: string) => { keepUnsent(item.id, { name: next }); setNameNow(next) }
  const problem = nameProblem(name)
  useEffect(() => {
    if (problem) return
    let live = true
    void bridge.checkName(name, item.id).then(result => { if (live) setTaken(result === 'taken' ? name : undefined) }, () => {})
    return () => { live = false }
  }, [bridge, home, item.id, name, problem])
  const note = problem ? t(`dispatch.committee.name.${problem}`, { n: maxName }) : taken === name ? t('dispatch.committee.name.taken', { name }) : undefined
  const approve = async () => {
    if (note !== undefined) { input.current?.focus(); return }
    if (sending) return
    setSending(true)
    // 点的那一下再查一次，免得刚好有人建了同名的。
    if (await bridge.checkName(name, item.id).catch(() => 'ok' as const) === 'taken') { setTaken(name); input.current?.focus() }
    else await onApprove(name)
    setSending(false)
  }
  return <form className={own.wrap} onSubmit={event => { event.preventDefault(); void approve() }}>
    <div className={own.body}>
      <h3 className={own.title}>{t('dispatch.committee.confirm.title')}</h3>
      <div className={own.name}><label htmlFor={inputId}>{t('dispatch.committee.confirm.name')}</label>
        <input ref={input} id={inputId} type="text" className={own.input} value={name} aria-invalid={note !== undefined || undefined} aria-describedby={note ? noteId : undefined} autoComplete="off" spellCheck={false} onChange={event => setName(event.target.value)} />
        {note && <p id={noteId} className={own.alert} role="alert">{note}</p>}
        {noteFailed(reviseOf(item.id)) && unsentOf(item.id).name !== undefined && <p className={own.alert} role="alert">{t('dispatch.notes.lost')}</p>}
        <span>{t('dispatch.committee.confirm.place')}</span><p className={own.path}>{home}/{problem ? '…' : name}</p></div>
      <section className={css.bSec}><h3>{t('dispatch.committee.confirm.will')}</h3><ol className={own.will}>{buildSteps.map(step => <li key={step}>{t(`dispatch.committee.build.${step}`)}</li>)}</ol></section>
      <p className={own.text}>{t('dispatch.committee.confirm.later')}</p>
    </div>
    <div className={own.foot}><button type="submit" className={css.btn} data-solid="" aria-disabled={note !== undefined || sending || undefined} aria-describedby={note ? noteId : undefined}>{t('dispatch.committee.approve')}</button>
      <button type="button" className={css.btn} onClick={onBack}>{t('dispatch.committee.confirm.back')}</button></div>
  </form>
}

function Building({ item, blocked, t, onResume, onBack }: { onBack: () => void; item: CommitteeCase; blocked: string | undefined; t: WorkbenchText; onResume: () => void }) {
  const done = item.build?.done ?? 0, broken = item.build?.broken, name = item.approved!.name, resume = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (broken && (document.activeElement === document.body || document.activeElement?.tagName === 'H2')) resume.current?.focus({ preventScroll: true }) }, [broken])
  return <div className={own.body}>
    <h3 className={own.title} role="status">{t(done >= buildSteps.length ? 'dispatch.committee.build.ready' : broken ? 'dispatch.committee.build.stopped' : 'dispatch.committee.build.title', { name })}</h3>
    <ol className={own.build}>{buildSteps.map((step, index) => {
      const state = index < done ? 'done' : index > done ? 'todo' : broken ? 'broken' : 'doing'
      return <li key={step} data-state={state}><Mark state={state} /><span>{t(`dispatch.committee.build.${step}`)}</span><em>{t(`dispatch.committee.build.state.${state}`)}</em></li>
    })}</ol>
    {broken && <><div className={own.alert} role="alert">
      <p>{t('dispatch.committee.build.broken', { n: done + 1, done })}</p>
      <p>{t(`dispatch.committee.build.reason.${broken}`)}</p>
      <p>{t('dispatch.committee.build.keep')}</p>
    </div>
      <div className={own.actions}><button type="button" className={css.btn} onClick={onBack}>{t('dispatch.committee.build.back')}</button>
        <button ref={resume} type="button" className={css.btn} data-solid="" disabled={blocked !== undefined} onClick={onResume}>{t('dispatch.committee.build.resume')}</button>{blocked && <span className={own.dim}>{blocked}</span>}</div></>}
  </div>
}
