import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode, type UIEvent } from 'react'
import type { BoardItem, DayRecap, Decision, DecisionsSnapshot, DispatchBridge, EffectDays, EffectJob, EffectSnapshot, GroupSpeaker, RecapDone, RecapTodo, ThingRef } from '../../shared/dispatch.ts'
import { IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconSearchOutlineMedium } from '../primitives/icons/index.tsx'
import { Ava, DISPATCH_REFRESH_MS, Markdown, Results, Tag, usePolled } from './DispatchParts.tsx'
import { useForeground } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { boardModes, dayKey, dayTitle, decisionDays, decisionProjects, doneGroups, filterDecisions, longQuestion, todoGroups, whenText, type BoardMode, type TodoRow } from './monitor/days-view.ts'
import { agentKeys, askKey, clockText, firstSentence, projectLabel, targetKey, type NativeAsk } from './monitor/dispatch-view.ts'
import type { MonitorSession } from './monitor/model.ts'
import { sourcesNow, watchSources } from './monitor/sources.ts'
import css from './DispatchPage.module.css'

/** 「全部项目」看板的每日小结和决定记录两个视图，加上四个视图共用的标签页和记忆；成效在 DispatchEffect。 */

/** 决定记录多久取一次：比看板慢，切到这个视图时另取一次新的。 */
export const DECISIONS_REFRESH_MS = 30_000
/** 决定记录先显示这么多条，往下再一批一批加。 */
export const DECISIONS_PAGE = 50
/** 离底部这么近就接着显示下一批。 */
const NEAR_END = 240
const TODAY = 'today'

type Agent = Exclude<GroupSpeaker, 'me'>
/** 点一条要去的地方：派活看细节，群消息跳到群里那条。text 是细节栏先用的标题。 */
/** 点开一条去哪：带 thing 的去那件事的对话，不带的去群聊。 */
export type DaysTarget = Pick<BoardItem, 'project' | 'source'> & { thing?: ThingRef | undefined; from: Agent; text: string; job?: Pick<EffectJob, 'runs' | 'durationMs'> }

/**
 * 小结和成效连着设置里开着哪几家助手一起记（monitor/sources.ts），开关变了不显示之前的。
 * 换页再回来还停在原处：看板停在哪个视图、小结看的是哪天（没有就是今天）、看过的每一天的小结（今天记在 today 下）、
 * 决定记录的搜索词和筛的项目、上次读到的决定记录、
 * 成效看的天数和两种天数各自上次读到的。
 */
export const daysMemory: { mode: BoardMode; day?: string | undefined; recaps: Map<string, DayRecap>; /** 每次取小结记一号，各天只留最后问的那次。 */ turn: number; kept: Map<string, number>; query: string; project?: string | undefined; decisions?: DecisionsSnapshot | null | undefined; effectDays: EffectDays; effects: Map<string, { turn: number; snapshot: EffectSnapshot }> } = { mode: 'now', recaps: new Map(), turn: 0, kept: new Map(), query: '', effectDays: 7, effects: new Map() }
/** 测试之间清掉记住的看法。 */
export function resetDaysMemory() { daysMemory.mode = 'now'; daysMemory.day = undefined; daysMemory.recaps = new Map(); daysMemory.kept = new Map(); daysMemory.query = ''; daysMemory.project = undefined; daysMemory.decisions = undefined; daysMemory.effectDays = 7; daysMemory.effects = new Map() }

/** 标签页和它下面那块内容互相指着用的 id。 */
const tabId = (mode: BoardMode) => `dispatch-board-tab-${mode}`
export const BOARD_PANEL = 'dispatch-board-panel'
export const boardPanel = (mode: BoardMode) => ({ id: BOARD_PANEL, role: 'tabpanel', 'aria-labelledby': tabId(mode) }) as const

/** 看板标题栏的四个视图。用键盘时左右键换，Home、End 到两头。 */
export function BoardViews({ mode, t, onMode }: { mode: BoardMode; t: WorkbenchText; onMode: (mode: BoardMode) => void }) {
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = boardModes.indexOf(mode), last = boardModes.length - 1
    const to = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (at + 1) % boardModes.length : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (at + last) % boardModes.length : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1
    if (to < 0) return
    event.preventDefault()
    const next = boardModes[to]!
    onMode(next)
    event.currentTarget.querySelector<HTMLElement>(`#${tabId(next)}`)?.focus({ preventScroll: true })
  }
  return <div className={css.views} role="tablist" aria-label={t('dispatch.views')} onKeyDown={keydown}>{boardModes.map(item =>
    <button type="button" key={item} id={tabId(item)} role="tab" aria-selected={mode === item} aria-controls={BOARD_PANEL} tabIndex={mode === item ? 0 : -1} onClick={() => onMode(item)}>{t(`dispatch.views.${item}`)}</button>)}</div>
}

/** 不能点时仍让键盘停得上去：翻到头那一下焦点不会丢。 */
function StepButton({ label, off, onClick, children, ref_ }: { label: string; off: boolean; onClick: () => void; children: ReactNode; ref_?: React.RefObject<HTMLButtonElement> }) {
  return <button ref={ref_} type="button" className={css.dStep} aria-label={label} title={label} aria-disabled={off || undefined} onClick={() => { if (!off) onClick() }}>{children}</button>
}

/**
 * 每日小结：打开是今天，左右翻到前后有记录的日子。今天跟着看板的节奏定时取，以前的日子翻到时取一次。
 * 切日子时新的没到先留着旧内容（淡一点）；只认最后点的那天，晚回来的旧结果只记下来，不换掉正在看的。
 * 这里只看不答：点一条去看细节或群里那条。
 */
export function DayRecapView({ bridge, t, now, natives, answered, hasGroup, groupName, titleOf, openId, onOpen, onOpenSession, onOpenResult }: {
  bridge: DispatchBridge; t: WorkbenchText; now: number
  /** 三家对话里原生的「等你决定」，只在看今天时并进待办。 */
  natives: readonly NativeAsk[]
  /** 在「现在」里刚点过选项的那几个问题（消息 id），今天先不列。 */
  /** 刚点过选项的问题，按 askKey 记。 */
  answered: ReadonlySet<string>
  hasGroup: (project: string) => boolean; groupName: (project: string) => string | undefined; titleOf: (session: MonitorSession) => string
  openId: string | undefined; onOpen: (target: DaysTarget, event: { currentTarget: HTMLElement }) => void
  onOpenSession: ((session: MonitorSession) => void) | undefined; onOpenResult: (project: string, message: string, index: number) => void
}) {
  /** 要看的那天；没有就是今天。 */
  const [want, setWant] = useState(daysMemory.day)
  const key = want ?? TODAY, sources = useSyncExternalStore(watchSources, sourcesNow), slot = `${sources}\n${key}`
  const [status, setStatus] = useState<{ key: string; state: 'ok' | 'failed'; turn: number }>()
  const [again, setAgain] = useState(0)
  const foreground = useForeground()
  useEffect(() => {
    if (!foreground) return
    let live = true, shown = 0
    const load = () => {
      const turn = ++daysMemory.turn
      void (want === undefined ? bridge.recap() : bridge.recap(want)).catch(() => null).then(next => {
        // 已经翻到别的日子才回来的：记下来，下次翻到时先用，不动正在看的那天。
        if (next && turn > (daysMemory.kept.get(slot) ?? 0)) { daysMemory.kept.set(slot, turn); daysMemory.recaps.set(slot, next) }
        if (!live || turn <= shown) return
        shown = turn
        setStatus({ key, state: next ? 'ok' : 'failed', turn })
      })
    }
    load()
    if (want !== undefined) return () => { live = false }
    const timer = setInterval(load, DISPATCH_REFRESH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [bridge, want, key, slot, foreground, again])

  const current = daysMemory.recaps.get(slot)
  /** 最近一次显示出来的那天，新的没到时先留着；失败后清掉，重试时不冒出另一天的内容。 */
  const last = useRef<{ key: string; recap: DayRecap }>()
  const state = current ? 'ok' : status?.key === key ? status.state : 'loading'
  if (current) last.current = { key, recap: current }
  else if (state === 'failed') last.current = undefined
  const shown = current ? { key, recap: current } : state === 'loading' ? last.current : undefined
  const stale = shown !== undefined && shown.key !== key
  const recap = shown?.recap, today = shown?.key === TODAY

  const go = (day: string | undefined) => { const next = day === undefined || day === dayKey(Date.now()) ? undefined : day; daysMemory.day = next; setWant(next) }
  // 前后有没有，只按要看的这天自己的小结说了算；还没读到时先不能翻。
  const older = current?.older, newer = want === undefined ? undefined : current?.newer
  const olderButton = useRef<HTMLButtonElement>(null)
  const title = dayTitle(want ?? dayKey(now), now, t)

  const heads = useId()
  const done = recap?.done ?? []
  const todo = useMemo(() => todoGroups((recap?.todo ?? []).filter(item => !(today && item.kind === 'ask' && item.source.type === 'message' && answered.has(askKey(item)))), today ? natives : []), [recap, today, natives, answered])
  const todoCount = todo.reduce((sum, group) => sum + group.rows.length, 0)
  const day = recap?.day ?? dayKey(now)

  const main = (target: DaysTarget, projectName: string, body: ReactNode) => {
    const run = target.source.type === 'run'
    const label = run ? t('dispatch.board.openRun', { text: target.text }) : t('dispatch.board.openMessage', { project: projectName, text: target.text })
    return <button type="button" className={`${css.bMain} ${css.dMain}`} aria-label={label} aria-pressed={run ? openId === target.source.id : undefined} disabled={!run && !hasGroup(targetKey(target))} onClick={event => onOpen(target, event)}>
      <Ava who={target.from} small t={t} /><span className={css.dBody}>{body}</span></button>
  }
  const outside = (item: RecapDone | RecapTodo) => item.outside && <span className={css.bOut}>{t('dispatch.board.outside')}</span>
  const doneRow = (item: RecapDone) => <article className={css.bItem} data-kind="done" data-agent={item.from}>
    {main({ project: item.project, thing: item.thing, from: item.from, source: item.source, text: item.goal }, projectLabel(item), <>
      {item.thing && <span className={css.bTop}><b className={css.bProj}>{projectLabel(item)}</b></span>}
      <span className={css.dTop}><b className={css.dGoal}>{item.goal}</b>{outside(item)}<time>{whenText(item.at, day, t)}</time></span>
      {item.text && <span className={css.bText}>{item.text}</span>}</>)}
    {item.results.length > 0 && <div className={css.dRes}><Results results={item.results} onOpen={index => { const result = item.results[index]!; onOpenResult(targetKey(item), result.message, result.index) }} t={t} /></div>}
  </article>
  const todoRow = (row: TodoRow) => {
    if (row.type === 'native') {
      const { session, project } = row.ask
      const text = `${titleOf(session) || t('dispatch.rival.untitled')}：${row.ask.text}`
      const name = (project !== undefined && groupName(project)) || t('dispatch.board.other')
      return <article className={css.bItem} data-kind="ask" data-agent={session.agent}>
        <button type="button" className={`${css.bMain} ${css.dMain}`} aria-label={t('dispatch.board.openSession', { text })} disabled={!onOpenSession} onClick={() => onOpenSession?.(session)}>
          <Ava who={session.agent} small t={t} /><span className={css.dBody}>
            <span className={css.bTop}><b className={css.bProj}>{name}</b><span className={css.bWho}>{t(agentKeys[session.agent])}</span><time>{whenText(row.at, day, t)}</time></span>
            <span className={css.bText}>{text}</span></span>
        </button>
      </article>
    }
    const { item } = row
    return <article className={css.bItem} data-kind={item.kind} data-agent={item.from} data-settled={item.settled ? '' : undefined}>
      {main({ project: item.project, thing: item.thing, from: item.from, source: item.source, text: item.goal }, projectLabel(item), <>
        <span className={css.bTop}><b className={css.bProj}>{projectLabel(item)}</b><span className={css.bWho}>{t(agentKeys[item.from])}</span>{outside(item)}
          {item.settled && <Tag s="done">{t('dispatch.days.settled')}</Tag>}<time>{whenText(item.at, day, t)}</time></span>
        <span className={css.dGoal}>{item.goal}</span>
        {item.text && <span className={css.bText}>{item.text}</span>}</>)}
    </article>
  }
  const doneTitle = t(today ? 'dispatch.days.done.today' : 'dispatch.days.done.past'), todoTitle = t(today ? 'dispatch.days.todo.today' : 'dispatch.days.todo.past')
  return <div className={css.dPanel} {...boardPanel('days')}>
    <div className={css.dBar}>
      <StepButton ref_={olderButton} label={t('dispatch.days.older')} off={older === undefined} onClick={() => go(older)}><IconChevronLeftOutlineMedium size={14} /></StepButton>
      <StepButton label={t('dispatch.days.newer')} off={newer === undefined} onClick={() => go(newer)}><IconChevronRightOutlineMedium size={14} /></StepButton>
      <h3 aria-live="polite">{title}</h3>
      {/* 按钮跟着一起没了：焦点交给还在的「更早的一天」。 */}
      {want !== undefined && <button type="button" className={css.btn} data-quiet="" onClick={() => { go(undefined); olderButton.current?.focus({ preventScroll: true }) }}>{t('dispatch.days.backToday')}</button>}
      <span className={css.hidden} role="status">{state === 'loading' ? t('dispatch.board.loading') : ''}</span>
    </div>
    <div className={css.board} aria-busy={stale || undefined}>
      {!recap ? <div className={css.hint}>{state === 'failed' ? <><p>{t('dispatch.days.failed')}</p><div><button type="button" className={css.btn} onClick={() => { setStatus(undefined); setAgain(n => n + 1) }}>{t('dispatch.days.retry')}</button></div></> : <p>{t('dispatch.board.loading')}</p>}</div>
        : done.length === 0 && todoCount === 0 ? <div className={css.hint}><p>{t(today ? 'dispatch.days.empty.today' : 'dispatch.days.empty.past')}</p></div> : <>
          {done.length > 0 && <section className={css.bSec} data-kind="done" aria-label={doneTitle}>
            <h3>{doneTitle}<span>{done.length}</span></h3>
            {doneGroups(done).map((group, index) => <div key={group.project} className={css.dSub} role="group" aria-labelledby={`${heads}d${index}`}>
              <h4 id={`${heads}d${index}`}>{group.projectName}<span>{group.items.length}</span></h4>
              <ul>{group.items.map(item => <li key={item.id}>{doneRow(item)}</li>)}</ul></div>)}
          </section>}
          {todoCount > 0 && <section className={css.bSec} data-kind="todo" aria-label={todoTitle}>
            <h3>{todoTitle}<span>{todoCount}</span></h3>
            {todo.map(group => <div key={group.kind} className={css.dSub} data-kind={group.kind} role="group" aria-labelledby={`${heads}t${group.kind}`}>
              <h4 id={`${heads}t${group.kind}`}>{t(`dispatch.days.kind.${group.kind}`)}<span>{group.rows.length}</span></h4>
              <ul>{group.rows.map(row => <li key={row.id}>{todoRow(row)}</li>)}</ul></div>)}
          </section>}
        </>}
    </div>
  </div>
}

/**
 * 决定记录：全部项目里定过的事，按日期分组，新的在前。顶上能按词搜、按项目筛，搜的是全部，不只是已经显示出来的那些。
 * 点一条跳到群里那条消息。
 */
export function DecisionsView({ bridge, t, now, hasGroup, onOpen }: {
  bridge: DispatchBridge; t: WorkbenchText; now: number; hasGroup: (project: string) => boolean
  onOpen: (target: DaysTarget, event: { currentTarget: HTMLElement }) => void
}) {
  const read = useCallback(() => bridge.decisions(), [bridge])
  const [polled] = usePolled(read, DECISIONS_REFRESH_MS)
  if (polled !== undefined) daysMemory.decisions = polled
  // 换页回来先显示上次读到的。
  const snapshot = polled ?? daysMemory.decisions
  const [query, setQuery] = useState(daysMemory.query)
  const [project, setProject] = useState(daysMemory.project)
  const [limit, setLimit] = useState(DECISIONS_PAGE)
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set())
  const all = useMemo(() => snapshot?.items ?? [], [snapshot])
  const projects = useMemo(() => decisionProjects(all), [all])
  // 筛的那个项目已经没有记录了，就当没筛。
  const picked = projects.some(item => item.key === project) ? project : undefined
  const found = useMemo(() => filterDecisions(all, query, picked), [all, query, picked])
  /** 每天只画还在这一批里的那几条，标题上的数是这一天搜到的全部。 */
  const days = useMemo(() => { let room = limit; return decisionDays(found).map(group => { const shown = group.items.slice(0, room); room -= shown.length; return { day: group.day, total: group.items.length, items: shown } }).filter(group => group.items.length > 0) }, [found, limit])
  const rest = Math.max(0, found.length - limit)
  const search = (text: string) => { daysMemory.query = text; setQuery(text); setLimit(DECISIONS_PAGE) }
  const pick = (next: string | undefined) => { daysMemory.project = next; setProject(next); setLimit(DECISIONS_PAGE) }
  const more = () => setLimit(count => count + DECISIONS_PAGE)
  const scrolled = (event: UIEvent<HTMLDivElement>) => { const box = event.currentTarget; if (rest > 0 && box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END) more() }
  const toggle = (id: string) => setUnfolded(now => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next })
  const filtering = query.trim() !== '' || picked !== undefined

  const entry = (item: Decision) => {
    const id = `${item.id}:${item.at}`, question = item.question?.trim() ?? ''
    const long = longQuestion(question), open = unfolded.has(id)
    const reachable = hasGroup(targetKey(item))
    const go = (event: { currentTarget: HTMLElement }) => onOpen({ project: item.project, thing: item.thing, from: item.from, source: { type: 'message', id: item.id }, text: question || item.choice }, event)
    // 点问题、回答也一样跳过去；按钮、链接、原文框和正在选字时不跳。键盘走最上面那个按钮。
    const anywhere = (event: MouseEvent<HTMLElement>) => { if (reachable && !(event.target as Element).closest('button, a, pre') && !window.getSelection()?.toString()) go(event) }
    return <article className={css.bItem} data-kind={item.kind} data-agent={item.from} data-go={reachable ? '' : undefined} onClick={anywhere}>
      <button type="button" className={`${css.bMain} ${css.dMain}`} aria-label={t('dispatch.board.openMessage', { project: projectLabel(item), text: firstSentence(question || item.choice) })} disabled={!reachable} onClick={go}>
        <Ava who={item.from} small t={t} /><span className={css.dBody}>
          <span className={css.bTop}><b className={css.bProj}>{projectLabel(item)}</b>
            {item.kind === 'permit' && <Tag s="plan">{t('dispatch.decisions.permit')}</Tag>}{item.kind === 'note' && <Tag s="summary">{t('dispatch.decisions.note')}</Tag>}<time>{clockText(item.at)}</time></span></span>
      </button>
      {question && <div className={css.dQ} data-fold={long && !open ? '' : undefined}>{item.kind === 'permit' ? <p className={css.pSay}>{question}</p> : <Markdown text={question} />}</div>}
      {question && long && <button type="button" className={`${css.more} ${css.dMore}`} aria-expanded={open} onClick={() => toggle(id)}>{t(open ? 'dispatch.decisions.fold' : 'dispatch.decisions.unfold')}</button>}
      {/* 当时要做的那一步：原文直接当文字放进去，不过 Markdown，也不认里面的 HTML。能用键盘停上去滚。 */}
      {item.permit && <div className={`${css.permit} ${css.dPermit}`}><p className={css.pHead}>{t('dispatch.permit.step')}<b>{item.permit.tool}</b></p>
        <pre tabIndex={0} aria-label={t('dispatch.permit.detail', { tool: item.permit.tool })}>{item.permit.detail}</pre></div>}
      <p className={css.dAns}>{item.kind !== 'note' && <b>{t('dispatch.decisions.answer')}</b>}<span>{item.choice}</span></p>
    </article>
  }
  return <div className={css.dPanel} {...boardPanel('decisions')}>
    <div className={css.dBar}>
      <label className={css.dSearch}><IconSearchOutlineMedium size={14} />
        <input type="search" aria-label={t('dispatch.decisions.search')} placeholder={t('dispatch.decisions.searchHint')} value={query} onChange={event => search(event.target.value)} /></label>
      {projects.length > 1 && <select className={css.pick} aria-label={t('dispatch.decisions.project')} value={picked ?? ''} onChange={event => pick(event.target.value || undefined)}>
        <option value="">{t('dispatch.board')}</option>{projects.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}</select>}
      <span className={css.hidden} role="status">{filtering && snapshot !== undefined ? t('dispatch.decisions.found', { n: found.length }) : ''}</span>
    </div>
    <div className={css.board} onScroll={scrolled}>
      {days.length === 0 ? <div className={css.hint}><p>{t(snapshot === undefined ? 'dispatch.board.loading' : all.length === 0 ? 'dispatch.decisions.empty' : 'dispatch.decisions.none')}</p></div> : <>
        {days.map(group => { const title = dayTitle(group.day, now, t); return <section key={group.day} className={css.bSec} data-kind="day" aria-label={title}>
          <h3>{title}<span>{group.total}</span></h3>
          <ul>{group.items.map(item => <li key={`${item.id}:${item.at}`}>{entry(item)}</li>)}</ul>
        </section> })}
        {rest > 0 && <div className={css.dRest}><button type="button" className={css.btn} data-quiet="" onClick={more}>{t('dispatch.decisions.more', { n: rest })}</button></div>}
      </>}
    </div>
  </div>
}
