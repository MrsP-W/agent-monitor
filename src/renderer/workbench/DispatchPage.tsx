import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { maxIdeaLength, type DispatchBridge, type DispatchDetail, type DispatchSnapshot } from '../../shared/dispatch.ts'
import type { OpenSession } from '../../shared/native-decision.ts'
import { IconChevronRightOutlineMedium, IconCloseOutlineMedium, IconFolderCloseMedium, IconPlusOutlineMedium, IconRightUpOutlineMedium } from '../primitives/icons/index.tsx'
import { MarkdownDelegateProvider } from '../primitives/markdown/MarkdownDelegate.tsx'
import { MarkdownText, type MarkdownLabels } from '../primitives/markdown/MarkdownText.tsx'
import { useModalLayer } from '../primitives/useModalLayer.ts'
import { useForeground } from './foreground.ts'
import { agentKey } from './MonitorSettings.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import {
  clockText, dispatchView, plainSteps, nowText, spanText, stalledMinutes, stateCounts,
  type DispatchColumn, type DispatchItem, type DispatchProject, type DispatchView, type ItemState, type ProjectState, type SessionNeed,
} from './monitor/dispatch-view.ts'
import type { MonitorAgent, MonitorSession, MonitorUsageSnapshot } from './monitor/model.ts'
import css from './DispatchPage.module.css'

export const DISPATCH_REFRESH_MS = 5_000
const TOAST_MS = 6_000
const markdownLabels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }

type Where = { kind: 'home' } | { kind: 'agent'; agent: MonitorAgent } | { kind: 'project'; key: string }
/** 换页再回来还停在原处；写了一半的想法和选好的目录也留着。字母牌记在这里，刷新时不跳。 */
const memory: { where: Where; idea: string; folder: string; letters: ReadonlyMap<string, string> } = { where: { kind: 'home' }, idea: '', folder: '', letters: new Map() }
/** 测试之间清掉记住的看法。 */
export function resetDispatchMemory() { memory.where = { kind: 'home' }; memory.idea = ''; memory.folder = ''; memory.letters = new Map() }

export interface DispatchPageProps {
  bridge: DispatchBridge
  /** 进页面前已经取到的那一份，免得先闪一下空状态。 */
  initial?: DispatchSnapshot | null | undefined
  sessions: readonly MonitorSession[]
  running: ReadonlySet<string>
  needs: readonly SessionNeed[]
  agents: readonly MonitorAgent[]
  usage?: MonitorUsageSnapshot | undefined
  t: WorkbenchText
  nameOf: (session: MonitorSession) => string
  /** 跳回对话所在的窗口；宿主做不到时改为在监控台里打开这段对话。 */
  openSession?: OpenSession | undefined
  onOpen: (session: MonitorSession) => void
}

/** 页面打开且窗口可见时每 5 秒取一次；取失败留着上次的。 */
function usePolled<T>(read: (() => Promise<T>) | undefined, initial?: T): [T | undefined, () => void] {
  const [value, setValue] = useState<{ read: typeof read; value: T | undefined }>({ read, value: initial })
  const foreground = useForeground()
  const refresh = useRef(() => {})
  useEffect(() => {
    if (!read || !foreground) return
    let live = true, asked = 0, shown = 0
    // 定时和手动刷新可能重叠，晚到的旧结果不盖掉新的。
    const load = () => { const turn = ++asked; void read().then(next => { if (live && turn > shown) { shown = turn; setValue({ read, value: next }) } }, () => {}) }
    refresh.current = load
    load()
    const timer = setInterval(load, DISPATCH_REFRESH_MS)
    return () => { live = false; clearInterval(timer); refresh.current = () => {} }
  }, [read, foreground])
  return [value.read === read ? value.value : undefined, useCallback(() => refresh.current(), [])]
}

export function DispatchPage({ bridge, initial, sessions, running, needs, agents, usage, t, nameOf, openSession, onOpen }: DispatchPageProps) {
  const readState = useCallback(() => bridge.state(), [bridge])
  const [snapshot, refresh] = usePolled(readState, initial)
  const [where, setWhere] = useState(memory.where)
  const [openKey, setOpenKey] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [creating, setCreating] = useState(false)
  const [toast, setToast] = useState<{ text: string; alert: boolean; id: number }>()
  const opener = useRef<HTMLElement | null>(null)
  const drawer = useRef<HTMLElement>(null)
  useEffect(() => { memory.where = where }, [where])
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(undefined), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])
  const say = useCallback((text: string, alert = false) => setToast({ text, alert, id: Date.now() }), [])

  const view = useMemo(() => dispatchView({ now: Date.now(), snapshot, sessions, running, needs, agents, usage, letters: memory.letters, nameOf, t }),
    [snapshot, sessions, running, needs, agents, usage, nameOf, t])
  memory.letters = view.letters
  const now = Date.now()
  const projectOf = (item: DispatchItem) => view.projects.find(project => project.key === item.projectKey)
  const items = useMemo(() => [...view.columns.flatMap(column => [...column.items, ...column.done]), ...view.projects.flatMap(project => project.items)], [view])
  const openItem = openKey === undefined ? undefined : items.find(item => item.key === openKey)
  // 点开的活从清单里消失（过了 24 小时），栏也跟着收起。
  useEffect(() => { if (openKey !== undefined && !openItem && snapshot !== undefined) { setOpenKey(undefined); setConfirm(false) } }, [openKey, openItem, snapshot])
  // 点进去的项目或助手不在了，就回首页。
  const shown: Where = where.kind === 'project' && !view.projects.some(project => project.key === where.key) ? { kind: 'home' }
    : where.kind === 'agent' && !view.columns.some(column => column.agent === where.agent) ? { kind: 'home' } : where

  const closeDrawer = useCallback(() => {
    setOpenKey(undefined); setConfirm(false)
    const target = opener.current
    opener.current = null
    if (target?.isConnected) target.focus({ preventScroll: true })
  }, [])
  const open = (item: DispatchItem, event: { currentTarget: HTMLElement }) => {
    // 再点一次选中的那张就收起。
    if (openKey === item.key) { opener.current = event.currentTarget; closeDrawer(); return }
    opener.current = event.currentTarget
    setConfirm(false); setOpenKey(item.key)
  }
  useEffect(() => { if (openKey !== undefined) drawer.current?.focus({ preventScroll: true }) }, [openKey])
  const go = (next: Where) => { setOpenKey(undefined); setConfirm(false); setWhere(next) }
  // Esc 一层一层关：先收起停下确认，再关滑出栏，最后从点进去的那一页回首页。新项目弹层自己管 Esc。
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || creating || event.metaKey || event.ctrlKey || event.altKey) return
      if (confirm) setConfirm(false)
      else if (openKey !== undefined) closeDrawer()
      else if (shown.kind !== 'home') setWhere({ kind: 'home' })
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [confirm, openKey, shown.kind, creating, closeDrawer])

  const jump = async (session: MonitorSession, need?: SessionNeed) => {
    if (!openSession) { onOpen(session); return }
    const result = await openSession(session.id, ...(need?.decisionId ? [need.decisionId] : [])).catch(() => undefined)
    if (result?.ok) return
    if (result?.reason === 'decision-resolved') say(t('dispatch.openResolved'))
    else say(t('dispatch.openMissing', { agent: t(agentKey(session.agent)) }), true)
  }
  const stop = async (item: DispatchItem) => {
    if (!item.run || stopping) return
    setStopping(true)
    const result = await bridge.stop(item.run.id).catch(() => 'failed' as const)
    setStopping(false)
    if (result === 'failed') { say(t('dispatch.stopFailed'), true); return }
    setConfirm(false)
    refresh()
  }

  const parts: Parts = { t, now, view, projectOf, openKey, open, go, jump }
  const count = (n: number, key: Parameters<WorkbenchText>[0], need = false) => <p className={css.count} data-need={need || undefined}><b>{n}</b>{t(key)}</p>
  const newButton = <button type="button" className={css.btn} data-solid="" onClick={() => setCreating(true)}><IconPlusOutlineMedium size={12} />{t('dispatch.new')}</button>
  const empty = view.projects.length === 0
  return <section className={css.dispatch} data-monitor-region="dispatch" aria-label={t('dispatch.title')}>
    <div className={css.page}>
      {shown.kind === 'home' && <>
        <div className={css.head}>
          {empty ? count(0, 'dispatch.count.none') : <>
            {view.counts.need > 0 && count(view.counts.need, 'dispatch.count.need', true)}
            {count(view.counts.run, 'dispatch.count.run')}
            {view.counts.idle > 0 && count(view.counts.idle, 'dispatch.count.idle')}
            {count(view.counts.done, 'dispatch.count.done')}
          </>}
          <div className={css.acts}>{newButton}</div>
        </div>
        {empty ? <EmptyState view={view} t={t} action={newButton} /> : <>
          {view.needs.length > 0 && <section className={css.need} aria-label={t('dispatch.need')}>
            <header><strong>{t('dispatch.need')}</strong><span>{t('dispatch.needCount', { count: view.needs.length })}</span></header>
            <ul>{view.needs.map(project => {
              const need = project.need!
              return <li key={project.key}>
                <Tag state={need.kind} t={t} />
                <ProjectButton project={project} parts={parts} />
                <p title={needText(need, t)}>{needText(need, t)}</p>
                <time>{need.at === null ? '' : t(need.kind === 'wait' ? 'dispatch.waited' : 'dispatch.halted', { span: spanText(now - need.at, t) })}</time>
                <JumpButton session={project.session!} need={need} parts={parts} />
              </li>
            })}</ul>
          </section>}
          <div className={css.legend}><span>{t('dispatch.projects')}</span>{view.projects.map(project =>
            <button type="button" key={project.key} aria-label={t('dispatch.projectOpen', { name: project.name })} title={project.name} onClick={() => go({ kind: 'project', key: project.key })}>
              <Pm project={project} />{project.plan.length > 0 && project.state !== 'done' && <Segs project={project} t={t} />}
              <b>{project.state === 'done' ? t('dispatch.state.done') : project.plan.length ? `${project.done}/${project.plan.length}` : t(`dispatch.state.${project.state}`)}</b>
            </button>)}</div>
          <div className={css.cols} style={{ '--n': view.columns.length } as CSSProperties}>{view.columns.map(column => <Column key={column.agent} column={column} parts={parts} />)}</div>
        </>}
      </>}
      {shown.kind === 'agent' && <AgentPage agent={shown.agent} parts={parts} />}
      {shown.kind === 'project' && <ProjectPage projectKey={shown.key} parts={parts} />}
    </div>
    {openItem && <Drawer key={openItem.key} ref_={drawer} item={openItem} bridge={bridge} parts={parts} confirm={confirm} stopping={stopping}
      onConfirm={setConfirm} onStop={() => void stop(openItem)} onClose={closeDrawer} />}
    {creating && <NewSheet bridge={bridge} t={t} onClose={() => setCreating(false)} onStarted={() => { setCreating(false); say(t('dispatch.new.started')) }} />}
    {toast && <p key={toast.id} className={css.toast} role={toast.alert ? 'alert' : 'status'}>{toast.text}</p>}
  </section>
}

type Parts = {
  t: WorkbenchText; now: number; view: DispatchView; openKey: string | undefined
  projectOf: (item: DispatchItem) => DispatchProject | undefined
  open: (item: DispatchItem, event: { currentTarget: HTMLElement }) => void
  go: (where: Where) => void
  jump: (session: MonitorSession, need?: SessionNeed) => Promise<void>
}

const needText = (need: SessionNeed, t: WorkbenchText) => {
  const text = need.text.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? ''
  return need.kind === 'wait' ? text ? t('dispatch.asks', { text }) : t('dispatch.asksBare') : text || t('dispatch.errorBare')
}
const stateKey = (state: ItemState | ProjectState) => `dispatch.state.${state}` as const
/** 回车和空格也能点开卡片；卡片里的按钮自己处理。 */
const pressable = (act: (event: { currentTarget: HTMLElement }) => void) => ({
  role: 'button', tabIndex: 0,
  onClick: (event: MouseEvent<HTMLElement>) => act(event),
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault(); act(event)
  },
})
const inner = (act: () => void) => (event: MouseEvent) => { event.stopPropagation(); act() }

function Tag({ state, ended, t }: { state: ItemState | ProjectState; ended?: DispatchItem['ended']; t: WorkbenchText }) {
  const label = state === 'done' && ended ? t(ended === 'failed' ? 'dispatch.state.error' : 'dispatch.state.stopped') : t(stateKey(state))
  return <span className={css.tag} data-s={state} data-ended={state === 'done' ? ended : undefined}>{label}</span>
}
function Pm({ project, bare }: { project: DispatchProject; bare?: boolean }) {
  return <span className={css.pm} data-v={(project.letter.charCodeAt(project.letter.length - 1) - 65) % 3} data-done={project.state === 'done' ? '' : undefined}><i>{project.letter}</i>{!bare && <span>{project.name}</span>}</span>
}
function ProjectButton({ project, parts }: { project: DispatchProject; parts: Parts }) {
  return <button type="button" className={css.pmBtn} title={project.name} aria-label={parts.t('dispatch.projectOpen', { name: project.name })}
    onClick={inner(() => parts.go({ kind: 'project', key: project.key }))}><Pm project={project} /></button>
}
function Segs({ project, t }: { project: DispatchProject; t: WorkbenchText }) {
  return <span className={css.segs} role="img" data-many={project.plan.length > 12 ? '' : undefined} aria-label={t('dispatch.progressLabel', { states: project.plan.map(state => t(stateKey(state))).join('、') })}>
    {project.plan.map((state, index) => <i key={index} data-s={state} />)}</span>
}
function Gauge({ left }: { left: number }) {
  return <span className={css.gauge} data-low={left < 30 ? '' : undefined} aria-hidden="true"><i style={{ width: `${left}%` }} /></span>
}
function Src({ agent, t }: { agent: MonitorAgent; t: WorkbenchText }) {
  return <span className={css.src} data-agent={agent}><b>{t(agentKey(agent))}</b></span>
}
function UTag({ column, t }: { column: Pick<DispatchColumn, 'agent' | 'no'>; t: WorkbenchText }) {
  return <span className={css.uTag} data-agent={column.agent}>{column.no} — {t(agentKey(column.agent))}</span>
}
function JumpButton({ session, need, state, parts }: { session: MonitorSession; need?: SessionNeed | undefined; state?: ItemState; parts: Parts }) {
  const kind = need?.kind ?? (state === 'wait' || state === 'error' ? state : undefined)
  return <button type="button" className={css.btn} data-solid="" onClick={inner(() => void parts.jump(session, need))}>
    {parts.t(kind === 'wait' ? 'dispatch.answer' : kind === 'error' ? 'dispatch.look' : 'dispatch.back')}<IconRightUpOutlineMedium size={12} /></button>
}
const loadText = (items: readonly DispatchItem[], t: WorkbenchText, done = false) =>
  stateCounts(items).filter(entry => done || entry.state !== 'done').map(entry => `${t(entry.state === 'done' ? 'dispatch.ended' : stateKey(entry.state))} ${entry.count}`).join(' · ') || t('dispatch.idle')

/** 做了多久：在做的算到现在，结束的算到结束。 */
function spent(item: DispatchItem, now: number, t: WorkbenchText) {
  return item.startedAt === undefined ? '' : spanText((item.endedAt ?? now) - item.startedAt, t)
}
/** 最后一次有动静是什么时候；等你和出错的写等了多久、停了多久。 */
function agoText(item: DispatchItem, now: number, t: WorkbenchText) {
  if (item.state === 'wait') return item.need?.at == null ? '' : t('dispatch.waited', { span: spanText(now - item.need.at, t) })
  if (item.state === 'error' || item.state === 'stopped') { const at = item.endedAt ?? item.need?.at; return at == null ? '' : t('dispatch.halted', { span: spanText(now - at, t) }) }
  if (item.state !== 'run' || item.stalled !== undefined || item.lastAt === undefined) return ''
  return now - item.lastAt < 60_000 ? t('dispatch.just') : t('dispatch.ago', { span: spanText(now - item.lastAt, t) })
}
const stallNote = (item: DispatchItem, t: WorkbenchText) => item.stalled === undefined ? null : <span className={css.stall}>{t('dispatch.stall', { n: item.stalled })}</span>
const itemLabel = (item: DispatchItem, t: WorkbenchText) => t('dispatch.itemOpen', { state: t(stateKey(item.state)), title: item.title })

function Card({ item, parts }: { item: DispatchItem; parts: Parts }) {
  const { t, now } = parts
  const project = parts.projectOf(item)
  const current = parts.openKey === item.key ? 'true' as const : undefined
  if (item.state === 'queue') return <div className={css.card} data-s="queue" aria-current={current} aria-label={itemLabel(item, t)} title={item.title} {...pressable(event => parts.open(item, event))}>
    <Tag state="queue" t={t} /><strong>{item.title}</strong>{project && <Pm project={project} bare />}</div>
  return <div className={css.card} data-s={item.state} aria-current={current} aria-label={itemLabel(item, t)} {...pressable(event => parts.open(item, event))}>
    <span className={css.cTop}><Tag state={item.state} t={t} />{stallNote(item, t)}</span><time>{spent(item, now, t)}</time>
    <strong title={item.title}>{item.title}</strong>
    <span className={css.note} title={item.now}>{item.now}</span><span className={css.ago}>{agoText(item, now, t)}</span>
    {project ? <ProjectButton project={project} parts={parts} /> : <span />}<span className={css.model}>{item.model}</span>
  </div>
}

function Column({ column, parts }: { column: DispatchColumn; parts: Parts }) {
  const { t } = parts
  const name = t(agentKey(column.agent))
  const enter = () => parts.go({ kind: 'agent', agent: column.agent })
  return <section className={css.col} aria-label={name}>
    <button type="button" className={css.colHead} aria-label={t('dispatch.agentOpen', { name })} onClick={enter}>
      <span className={css.chRow}><UTag column={column} t={t} /><span>{loadText(column.items, t)}<IconChevronRightOutlineMedium size={11} /></span></span>
      {column.left !== undefined && <span className={css.left}><span>{t('dispatch.weekLeft')}</span><Gauge left={column.left} /><b>{column.left}%</b></span>}
    </button>
    {column.items.length ? column.items.map(item => <Card key={item.key} item={item} parts={parts} />) : <p className={css.colIdle}>{t('dispatch.idle')}</p>}
    <button type="button" className={css.colDone} onClick={enter}><span>{t('dispatch.doneToday')}</span><span>{t('dispatch.rows', { count: column.done.length })}</span></button>
  </section>
}

function EmptyState({ view, t, action }: { view: DispatchView; t: WorkbenchText; action: ReactNode }) {
  return <>
    {view.columns.length > 0 && <div className={css.trio} style={{ '--n': view.columns.length } as CSSProperties}>{view.columns.map(column => <div key={column.agent}>
      <UTag column={column} t={t} /><span className={css.load}>{t('dispatch.idle')}</span>
      {column.left !== undefined && <><Gauge left={column.left} /><span className={css.trioLeft}>{t('dispatch.weekLeft')} <b>{column.left}%</b></span></>}
    </div>)}</div>}
    <div className={css.empty}>
      <h2>{t('dispatch.empty.title')}</h2>
      <p>{t('dispatch.empty.body')}</p>
      {action}
      <ol className={css.steps}>{(['step1', 'step2', 'step3'] as const).map((key, index) => <li key={key}><b>{index + 1}</b>{t(`dispatch.empty.${key}`)}</li>)}</ol>
    </div>
  </>
}

/** 一件正在处理的活：此刻在干什么、做了多久、动过几个文件、最后动静，右边是最近三步。 */
function LiveBlock({ item, parts, showProject }: { item: DispatchItem; parts: Parts; showProject: boolean }) {
  const { t, now } = parts
  const project = parts.projectOf(item)
  const steps = [...item.steps].reverse()
  const ago = agoText(item, now, t)
  const time = spent(item, now, t)
  return <article className={css.live} data-s={item.state} aria-current={parts.openKey === item.key ? 'true' : undefined} aria-label={itemLabel(item, t)} {...pressable(event => parts.open(item, event))}>
    <div>
      <div className={css.lTop}><Tag state={item.state} t={t} />{stallNote(item, t)}<strong title={item.title}>{item.title}</strong>
        {item.need && item.session && <JumpButton session={item.session} need={item.need} parts={parts} />}</div>
      {item.now && <p className={css.lNow}>{item.now}</p>}
      <p className={css.lFacts}>
        {showProject ? project && <ProjectButton project={project} parts={parts} /> : <><Src agent={item.agent} t={t} />{item.model && <span>{item.model}</span>}</>}
        {time && <span>{t(item.endedAt === undefined ? 'dispatch.spent' : 'dispatch.used', { span: time })}</span>}
        {item.files !== undefined && <span>{t('dispatch.files', { count: item.files })}</span>}
        {ago && <span>{item.state === 'run' ? t('dispatch.lastMove', { text: ago }) : ago}</span>}
      </p>
    </div>
    {steps.length > 0 && <ol className={css.lSteps}>
      {steps.slice(0, 3).map((step, index) => <li key={index}><time>{clockText(step.at)}</time><span title={step.text}>{step.text}</span></li>)}
      {steps.length > 3 && <li className={css.more}>{t('dispatch.moreSteps', { count: steps.length - 3 })}</li>}
    </ol>}
  </article>
}
function MiniRow({ item, parts, showProject }: { item: DispatchItem; parts: Parts; showProject: boolean }) {
  const { t } = parts
  const project = parts.projectOf(item)
  const time = spent(item, item.endedAt ?? parts.now, t)
  const when = item.state === 'queue' ? t('dispatch.notSent')
    : [item.endedAt !== undefined && item.run && t('dispatch.returned', { time: clockText(item.endedAt) }), time && t('dispatch.used', { span: time })].filter(Boolean).join(' · ')
  return <li><button type="button" className={css.mini} aria-current={parts.openKey === item.key ? 'true' : undefined} onClick={event => parts.open(item, event)}>
    <Tag state={item.state} ended={item.ended} t={t} /><span title={item.title}>{item.title}</span>
    {showProject ? project ? <Pm project={project} /> : <span /> : <span className={css.model}>{item.model}</span>}
    <span className={css.tDur}>{when}</span>
  </button></li>
}
const LIVE: readonly ItemState[] = ['wait', 'error', 'run', 'stopped']
function Lives({ items, parts, showProject }: { items: readonly DispatchItem[]; parts: Parts; showProject: boolean }) {
  return items.length ? <div className={css.lives}>{items.map(item => <LiveBlock key={item.key} item={item} parts={parts} showProject={showProject} />)}</div> : null
}
function Minis({ items, parts, showProject }: { items: readonly DispatchItem[]; parts: Parts; showProject: boolean }) {
  return items.length ? <ul className={css.minis}>{items.map(item => <MiniRow key={item.key} item={item} parts={parts} showProject={showProject} />)}</ul> : null
}
function DetailNav({ label, tabs, right, parts }: { label: string; tabs: ReactNode; right?: ReactNode; parts: Parts }) {
  return <div className={`${css.head} ${css.nav}`}>
    <button type="button" className={`${css.btn} ${css.back}`} onClick={() => parts.go({ kind: 'home' })}><IconChevronRightOutlineMedium size={12} />{parts.t('dispatch.title')}</button>
    <div className={css.tabs} role="group" aria-label={label}>{tabs}</div>
    {right && <div className={css.acts}>{right}</div>}
  </div>
}

function AgentPage({ agent, parts }: { agent: MonitorAgent; parts: Parts }) {
  const { t, view } = parts
  const column = view.columns.find(item => item.agent === agent)!
  const live = column.items.filter(item => LIVE.includes(item.state))
  const queue = column.items.filter(item => item.state === 'queue')
  return <div data-dispatch-detail="agent">
    <DetailNav parts={parts} label={t('dispatch.tabs.agents')} tabs={view.columns.map(item =>
      <button type="button" key={item.agent} aria-pressed={item.agent === agent} onClick={() => parts.go({ kind: 'agent', agent: item.agent })}>{item.no} {t(agentKey(item.agent))}</button>)} />
    <p className={css.sum}><span className={css.name}>{t(agentKey(agent))}</span><span>{loadText(column.items, t)}</span><span>{t('dispatch.doneToday')} {t('dispatch.rows', { count: column.done.length })}</span>
      {column.left !== undefined && <span className={css.quota} role="img" aria-label={t('dispatch.weekLeftLabel', { n: column.left })}><span>{t('dispatch.weekLeft')}</span><Gauge left={column.left} /><b>{column.left}%</b></span>}</p>
    <section className={css.grp}>{live.length ? <Lives items={live} parts={parts} showProject /> : <p className={css.idle}>{t('dispatch.idleAgent')}</p>}</section>
    {queue.length > 0 && <section className={css.grp}><h3 className={css.grpHead}><strong>{t('dispatch.queue')}</strong><span>{t('dispatch.rows', { count: queue.length })}</span></h3><Minis items={queue} parts={parts} showProject /></section>}
    {column.done.length > 0 && <section className={css.grp}><h3 className={css.grpHead}><strong>{t('dispatch.doneToday')}</strong><span>{t('dispatch.rows', { count: column.done.length })}</span></h3><Minis items={column.done} parts={parts} showProject /></section>}
  </div>
}

function ProjectPage({ projectKey, parts }: { projectKey: string; parts: Parts }) {
  const { t, view } = parts
  const project = view.projects.find(item => item.key === projectKey)!
  return <div data-dispatch-detail="project">
    <DetailNav parts={parts} label={t('dispatch.tabs.projects')} tabs={view.projects.map(item =>
      <button type="button" key={item.key} title={item.name} aria-pressed={item.key === projectKey} onClick={() => parts.go({ kind: 'project', key: item.key })}>{item.letter} {item.name}</button>)}
      right={project.session && <JumpButton session={project.session} need={project.need} parts={parts} />} />
    <p className={css.sum}><span className={css.name} title={project.name}>{project.name}</span>{project.dir && <span>{project.dir}</span>}<Tag state={project.state} t={t} />
      {project.plan.length > 0 && <><Segs project={project} t={t} /><span>{t('dispatch.progress', { done: project.done, total: project.plan.length })}</span></>}</p>
    {view.columns.map(column => {
      const mine = project.items.filter(item => item.agent === column.agent)
      return <section className={css.grp} key={column.agent}>
        <h3 className={css.grpHead}><UTag column={column} t={t} />{mine.length > 0 && <span>{loadText(mine, t, true)}</span>}</h3>
        {mine.length ? <><Lives items={mine.filter(item => LIVE.includes(item.state))} parts={parts} showProject={false} /><Minis items={mine.filter(item => !LIVE.includes(item.state))} parts={parts} showProject={false} /></>
          : <p className={css.idle}>{t('dispatch.noWork')}</p>}
      </section>
    })}
  </div>
}

/** 任务是随手写的纯文本，单个换行也要保留；代码块里的原样。 */
const hardBreaks = (text: string) => text.split(/(^```[\s\S]*?^```)/mu).map((part, index) => index % 2 ? part : part.replace(/([^\n])\n(?=[^\n])/gu, '$1  \n')).join('')
/** 任务和回报是 Markdown 纯文本。外层不给打开链接的能力，链接和图片都只当文字显示。 */
function Markdown({ text }: { text: string }) {
  return <MarkdownDelegateProvider><div className={css.md}><MarkdownText text={text} labels={markdownLabels} variant="compact" omitHtml readOnly /></div></MarkdownDelegateProvider>
}

function Drawer({ item, bridge, parts, confirm, stopping, onConfirm, onStop, onClose, ref_ }: {
  item: DispatchItem; bridge: DispatchBridge; parts: Parts; confirm: boolean; stopping: boolean
  onConfirm: (on: boolean) => void; onStop: () => void; onClose: () => void; ref_: React.RefObject<HTMLElement>
}) {
  const { t, now } = parts
  const id = item.run?.id
  const readDetail = useMemo(() => id === undefined ? undefined : () => bridge.detail(id), [bridge, id])
  const [fetched] = usePolled<DispatchDetail | null>(readDetail)
  // 详情没取到（或这一轮失败）时先用清单里那一份。
  const lastDetail = useRef<DispatchDetail>()
  if (fetched) lastDetail.current = fetched
  const detail = lastDetail.current
  const run = detail?.run ?? item.run
  const steps = useMemo(() => run ? plainSteps(run.steps, t, true, run.state === 'running') : item.steps, [run, item.steps, t])
  const nowLine = run ? nowText(run.steps, t, run.state === 'running') || item.now : item.now
  const stalled = run ? stalledMinutes(run, now) : item.stalled
  const shownItem = { ...item, stalled }
  const project = parts.projectOf(item)
  const live = LIVE.includes(item.state)
  const ago = agoText(shownItem, now, t)
  const time = spent(item, now, t)
  const agentName = t(agentKey(item.agent))
  const canStop = item.state === 'run' && !!item.run && item.agent !== 'claude'
  const stopButton = useRef<HTMLButtonElement>(null)
  const confirmBox = useRef<HTMLDivElement>(null)
  const wasConfirm = useRef(false)
  useEffect(() => {
    if (confirm) confirmBox.current?.querySelector<HTMLElement>('button:last-child')?.focus()
    else if (wasConfirm.current) stopButton.current?.focus()
    wasConfirm.current = confirm
  }, [confirm])
  const report = !item.run || item.state === 'run' ? null : detail?.report.trim()
    ? <Markdown text={detail.report} />
    : <p className={css.none}>{t(!detail ? 'dispatch.detailLoading' : item.ended === 'failed' ? 'dispatch.reportFailed' : item.ended === 'stopped' ? 'dispatch.reportStopped' : 'dispatch.reportNone')}</p>
  return <aside ref={ref_} className={css.drawer} aria-label={t('dispatch.drawer')} tabIndex={-1}>
    <header>
      <div><span className={css.cTop}><Tag state={item.state} ended={item.ended} t={t} />{stallNote(shownItem, t)}</span>
        <button type="button" className={css.x} aria-label={t('dispatch.close')} onClick={onClose}><IconCloseOutlineMedium size={12} /></button></div>
      <h2 title={item.title}>{item.title}</h2>
      <div className={css.dMeta}>{project && <ProjectButton project={project} parts={parts} />}<Src agent={item.agent} t={t} />{item.model && <span className={css.model}>{item.model}</span>}</div>
    </header>
    <div className={css.drawerBody}>
      {live ? <>
        <section className={css.sec}><h3>{t('dispatch.sec.now')}<span>{item.state === 'run' && ago ? t('dispatch.lastMove', { text: ago }) : ago}</span></h3>
          {nowLine && <p className={css.nowBig}>{nowLine}</p>}
          <p className={css.lFacts}>{time && <span>{t(item.endedAt === undefined ? 'dispatch.spent' : 'dispatch.used', { span: time })}</span>}{!!(run?.files ?? item.files) && <span>{t('dispatch.files', { count: run?.files ?? item.files })}</span>}</p></section>
        {steps.length > 0 && <section className={css.sec}><h3>{t('dispatch.sec.steps')}{item.run && <span>{t('dispatch.sec.stepsSince', { time: clockText(item.run.startedAt) })}</span>}</h3>
          <ol className={css.trail}>{[...steps].reverse().map((step, index) => <li key={index}><time>{clockText(step.at)}</time><span>{step.text}</span></li>)}</ol></section>}
      </> : <dl className={css.facts}>
        {project && <><dt>{t('dispatch.fact.project')}</dt><dd><Pm project={project} /></dd></>}
        <dt>{t('dispatch.fact.agent')}</dt><dd><Src agent={item.agent} t={t} />{item.model && <span className={css.model}>{item.model}</span>}</dd>
        {(item.state === 'queue' || item.startedAt !== undefined) && <><dt>{t('dispatch.fact.time')}</dt><dd>{item.state === 'queue' ? <span>{t('dispatch.notSent')}</span>
          : <span className={css.span}><span>{t('dispatch.sent', { time: clockText(item.startedAt!) })}</span><i />
            <span>{[item.endedAt !== undefined && t('dispatch.returned', { time: clockText(item.endedAt) }), time && t('dispatch.used', { span: time })].filter(Boolean).join(' · ')}</span></span>}</dd></>}
      </dl>}
      {report && <section className={css.sec}><h3>{t('dispatch.sec.report')}{item.endedAt !== undefined && <span>{clockText(item.endedAt)}</span>}</h3>{report}</section>}
      {item.run && (!detail || detail.task.trim()) && <section className={css.sec}><h3>{t('dispatch.sec.task')}{item.run.session && <span>{t('dispatch.sec.taskBy')}</span>}</h3>
        {detail ? <Markdown text={hardBreaks(detail.task)} /> : <p className={css.none}>{t('dispatch.detailLoading')}</p>}</section>}
      {!live && item.run && steps.length > 0 && <section className={css.sec}><h3>{t('dispatch.sec.steps')}</h3>
        <ol className={css.trail}>{[...steps].reverse().map((step, index) => <li key={index}><time>{clockText(step.at)}</time><span>{step.text}</span></li>)}</ol></section>}
    </div>
    {confirm && canStop ? <div ref={confirmBox} className={css.confirm} role="alertdialog" aria-label={t('dispatch.stop')}>
      <p><b>{t('dispatch.stopTitle', { title: item.title })}</b>{t('dispatch.stopBody', { agent: agentName })}</p>
      <div><button type="button" className={css.btn} data-danger="" disabled={stopping} onClick={onStop}>{t(stopping ? 'dispatch.stopping' : 'dispatch.stopYes')}</button>
        <button type="button" className={css.btn} disabled={stopping} onClick={() => onConfirm(false)}>{t('dispatch.stopNo')}</button></div>
    </div> : (item.session || canStop) && <div className={css.drawerFoot}>
      {item.session && <JumpButton session={item.session} need={item.need} parts={parts} />}
      {canStop && <button ref={stopButton} type="button" className={`${css.btn} ${css.stop}`} data-quiet="" onClick={() => onConfirm(true)}>{t('dispatch.stop')}</button>}
    </div>}
  </aside>
}

function NewSheet({ bridge, t, onClose, onStarted }: { bridge: DispatchBridge; t: WorkbenchText; onClose: () => void; onStarted: () => void }) {
  const dialog = useRef<HTMLDivElement>(null)
  const [idea, setIdea] = useState(memory.idea)
  const [folder, setFolder] = useState(memory.folder)
  const [busy, setBusy] = useState<'pick' | 'start'>()
  const [failed, setFailed] = useState(false)
  useEffect(() => { memory.idea = idea; memory.folder = folder }, [idea, folder])
  // 正在打开时不能改也不能关，免得后写的字没送到就被清掉。
  const starting = busy === 'start'
  const close = () => { if (!starting) onClose() }
  useModalLayer(dialog, true, close)
  const pick = async () => {
    if (busy) return
    setBusy('pick')
    const picked = await bridge.pickFolder().catch(() => null)
    setBusy(undefined)
    if (picked) { setFolder(picked); setFailed(false) }
  }
  const start = async () => {
    if (busy || !idea.trim() || !folder) return
    setBusy('start'); setFailed(false)
    const ok = await bridge.start(idea.trim(), folder).catch(() => false)
    setBusy(undefined)
    if (!ok) { setFailed(true); return }
    memory.idea = ''
    setIdea('')
    onStarted()
  }
  const left = maxIdeaLength - idea.length
  return <div className={css.veil} onMouseDown={event => { if (event.target === event.currentTarget) close() }}>
    <div ref={dialog} className={css.sheet} role="dialog" aria-modal="true" aria-label={t('dispatch.new')}>
      <header><h2>{t('dispatch.new')}</h2><button type="button" className={css.x} aria-label={t('dispatch.close')} disabled={starting} onClick={close}><IconCloseOutlineMedium size={12} /></button></header>
      <div className={css.sheetBody}>
        <textarea className={css.idea} data-modal-autofocus="" aria-label={t('dispatch.new.idea')} placeholder={t('dispatch.new.placeholder')} maxLength={maxIdeaLength} readOnly={starting} value={idea}
          onChange={event => { setIdea(event.target.value.slice(0, maxIdeaLength)); setFailed(false) }} />
        {left <= 200 && <p className={css.ideaLeft}>{t('dispatch.new.left', { count: left })}</p>}
        <div className={css.dir}><IconFolderCloseMedium size={15} /><span title={folder || undefined} data-none={folder ? undefined : ''}>{folder ? <bdi>{folder}</bdi> : t('dispatch.new.noFolder')}</span>
          <button type="button" className={css.btn} data-quiet={folder ? '' : undefined} disabled={!!busy} onClick={() => void pick()}>{t(folder ? 'dispatch.new.repick' : 'dispatch.new.pick')}</button></div>
        <div className={css.go}><button type="button" className={css.btn} data-solid="" disabled={!!busy || !idea.trim() || !folder} onClick={() => void start()}>{t('dispatch.new.start')}<IconRightUpOutlineMedium size={12} /></button>
          <p>{t('dispatch.new.hint')}</p></div>
        {failed && <p className={css.sheetAlert} role="alert">{t('dispatch.new.failed')}</p>}
      </div>
    </div>
  </div>
}
