import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { DispatchBridge, EffectAgentSummary, EffectDays, EffectJob, EffectPassCount, EffectSnapshot } from '../../shared/dispatch.ts'
import { boardPanel, daysMemory, type DaysTarget } from './DispatchDays.tsx'
import { Ava, Tag } from './DispatchParts.tsx'
import { useForeground } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { effectAgents, effectDays, effectEmpty, effectTag, passPercent, sinceDay } from './monitor/days-view.ts'
import { agentKeys, spanText, tokensText } from './monitor/dispatch-view.ts'
import { sourcesNow, watchSources } from './monitor/sources.ts'
import css from './DispatchPage.module.css'

/** 「全部项目」看板的成效视图：Codex 和 Antigravity 写代码的活做得怎么样、费不费、返不返工。 */

/** 成效多久取一次：主进程自己也存 30 秒。 */
export const EFFECT_REFRESH_MS = 30_000

/** 近 7 天｜近 30 天：两段连在一起，选中的一段涂实，方向键换。 */
function DaysSwitch({ days, t, onDays, selected }: { days: EffectDays; t: WorkbenchText; onDays: (days: EffectDays) => void; selected?: RefObject<HTMLButtonElement> }) {
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const next = days === 7 ? 30 : 7
    onDays(next)
    event.currentTarget.querySelector<HTMLElement>(`[data-days="${next}"]`)?.focus({ preventScroll: true })
  }
  return <div className={css.look} role="radiogroup" aria-label={t('dispatch.effect.period')} onKeyDown={keydown}>{effectDays.map(n =>
    <button ref={days === n ? selected : null} type="button" key={n} role="radio" aria-checked={days === n} tabIndex={days === n ? 0 : -1} data-days={n} onClick={() => onDays(n)}>{t('dispatch.effect.days', { n })}</button>)}</div>
}

/** 切天数时没读到的显示加载中，读过的立刻显示；晚回来的旧结果只记到它自己那个天数下，不换掉正在看的。 */
export function EffectView({ bridge, t, openId, onOpen }: {
  bridge: DispatchBridge; t: WorkbenchText; openId: string | undefined
  onOpen: (target: DaysTarget, event: { currentTarget: HTMLElement }) => void
}) {
  const [days, setDays] = useState(daysMemory.effectDays)
  const [status, setStatus] = useState<{ days: EffectDays; failed: boolean; turn: number }>()
  const [again, setAgain] = useState(0)
  const selectedDay = useRef<HTMLButtonElement>(null)
  const foreground = useForeground()
  const sources = useSyncExternalStore(watchSources, sourcesNow), slot = `${sources}\n${days}`
  useEffect(() => {
    if (!foreground) return
    let live = true, shown = 0
    const load = () => {
      const turn = ++daysMemory.turn
      void bridge.effect(days).catch(() => null).then(next => {
        if (next && turn > (daysMemory.effects.get(slot)?.turn ?? 0)) daysMemory.effects.set(slot, { turn, snapshot: next })
        if (!live || turn <= shown) return
        shown = turn
        setStatus({ days, failed: !next, turn })
      })
    }
    load()
    const timer = setInterval(load, EFFECT_REFRESH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [bridge, days, slot, foreground, again])

  const current = daysMemory.effects.get(slot)?.snapshot
  const failed = !current && status?.days === days && status.failed
  const loading = !current && !failed
  const pick = (next: EffectDays) => { daysMemory.effectDays = next; setDays(next) }

  return <div className={css.dPanel} {...boardPanel('effect')}>
    <div className={css.dBar}><DaysSwitch days={days} t={t} onDays={pick} selected={selectedDay} />
      <span className={css.hidden} role="status">{loading ? t('dispatch.board.loading') : ''}</span></div>
    <div className={css.board}>
      {current === undefined ? <div className={css.hint}>{failed ? <><p>{t('dispatch.effect.failed')}</p><div><button type="button" className={css.btn} onClick={() => { setStatus(undefined); setAgain(n => n + 1); selectedDay.current?.focus({ preventScroll: true }) }}>{t('dispatch.days.retry')}</button></div></> : <p>{t('dispatch.board.loading')}</p>}</div>
        : effectEmpty(current) ? <div className={css.hint}><p>{t('dispatch.effect.empty', { n: current.days })}</p></div>
        : <EffectBody snapshot={current} t={t} openId={openId} onOpen={onOpen} />}
    </div>
  </div>
}

function EffectBody({ snapshot, t, openId, onOpen }: { snapshot: EffectSnapshot; t: WorkbenchText; openId: string | undefined; onOpen: (target: DaysTarget, event: { currentTarget: HTMLElement }) => void }) {
  const { agents, reviews, top } = snapshot
  const none = <span className={css.eNone}>{t('dispatch.effect.none')}</span>
  const count = (n: number) => t('dispatch.effect.count', { n })
  const pass = (value: EffectPassCount) => {
    if (value.total === 0) return none
    const percent = passPercent(value), text = t('dispatch.effect.pass', { total: value.total, passed: value.passed })
    return percent === undefined ? text : <>{percent}%<small>{text}</small></>
  }
  const rows: { key: 'jobs' | 'unfinished' | 'reworked' | 'check' | 'review' | 'tokens' | 'time'; cell: (agent: EffectAgentSummary) => ReactNode }[] = [
    { key: 'jobs', cell: agent => count(agent.jobs) },
    { key: 'unfinished', cell: agent => count(agent.unfinished) },
    { key: 'reworked', cell: agent => count(agent.reworked) },
    { key: 'check', cell: agent => pass(agent.checkFirstPass) },
    { key: 'review', cell: agent => pass(agent.reviewFirstPass) },
    { key: 'tokens', cell: agent => agent.medianTokens === undefined ? none : tokensText(agent.medianTokens) },
    { key: 'time', cell: agent => agent.medianDurationMs === undefined ? none : spanText(agent.medianDurationMs, t) },
  ]
  const most = Math.max(1, ...top.map(job => job.tokens ?? 0))
  const row = (job: EffectJob) => {
    const title = job.title || t('dispatch.effect.untitled')
    return <article className={css.bItem} data-agent={job.agent}>
      <button type="button" className={`${css.bMain} ${css.dMain}`} aria-label={t('dispatch.board.openRun', { text: title })} aria-pressed={openId === job.id}
        onClick={event => onOpen({ project: job.project, from: job.agent, source: { type: 'run', id: job.id }, text: title, job }, event)}>
        <Ava who={job.agent} small t={t} /><span className={css.dBody}>
          <span className={css.bTop}><b className={css.bProj}>{job.projectName || t('dispatch.board.other')}</b><span className={css.bWho}>{t(agentKeys[job.agent])}</span>
            <Tag s={effectTag[job.result]}>{t(`dispatch.effect.result.${job.result}`)}</Tag></span>
          <span className={css.dGoal}>{title}</span>
          <span className={css.eUse}><i aria-hidden="true"><i style={{ width: `${(job.tokens ?? 0) / most * 100}%` }} /></i>
            <b>{job.tokens === undefined ? t('dispatch.effect.none') : tokensText(job.tokens)}</b><span>{job.rework > 0 ? t('dispatch.effect.rework', { n: job.rework }) : t('dispatch.effect.noRework')}</span></span></span>
      </button>
    </article>
  }
  return <>
    <section className={css.bSec} data-kind="effect" aria-label={t('dispatch.effect.compare')}>
      <h3>{t('dispatch.effect.compare')}</h3>
      <table className={css.eTable}>
        <thead><tr><td />{effectAgents.map(agent => <th key={agent} scope="col" data-agent={agent}><span><Ava who={agent} small t={t} />{t(agentKeys[agent])}</span></th>)}</tr></thead>
        <tbody>{rows.map(item => <tr key={item.key}><th scope="row">{t(`dispatch.effect.row.${item.key}`)}</th>{effectAgents.map(agent => <td key={agent}>{item.cell(agents[agent])}</td>)}</tr>)}</tbody>
      </table>
      <p className={css.eNote}>{sinceDay(snapshot, t)}</p>
    </section>
    <section className={css.bSec} data-kind="effect" aria-label={t('dispatch.effect.reviews')}>
      <h3>{t('dispatch.effect.reviews')}</h3>
      <p className={css.eSay}>{reviews.total === 0 ? t('dispatch.effect.reviewsNone') : reviews.blocked === 0 ? t('dispatch.effect.reviewsClean', { n: reviews.total }) : t('dispatch.effect.reviewsFound', { n: reviews.total, blocked: reviews.blocked })}</p>
    </section>
    {top.length > 0 && <section className={css.bSec} data-kind="effect" aria-label={t('dispatch.effect.top')}>
      <h3>{t('dispatch.effect.top')}</h3>
      <ul>{top.map(job => <li key={job.id}>{row(job)}</li>)}</ul>
    </section>}
  </>
}
