import { useLayoutEffect, useState, type MutableRefObject } from 'react'
import { agentKey } from './MonitorSettings.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import type { MonitorSession } from './monitor/model.ts'
import type { AwayItem, AwayPeriod } from './monitor/away.ts'
import { safeToolText } from './monitor/tool-text.ts'
import { useAppear } from '../motion.ts'
import css from './WorkbenchShell.module.css'

const FIRST_ROWS = 5

/** 离开一阵再回来时，先说这段时间里等你、出错和做完的事。点一条就看那个会话。 */
export function AwaySummary({ period, items, shown, t, time, nameOf, projectOf, onOpen, onDismiss }: {
  period: AwayPeriod; items: readonly AwayItem[]; shown: MutableRefObject<boolean>; t: WorkbenchText
  time: (at: number) => string; nameOf: (session: MonitorSession) => string; projectOf: (session: MonitorSession) => string
  onOpen: (item: AwayItem) => void; onDismiss: () => void
}) {
  const [all, setAll] = useState(false), box = useAppear<HTMLElement>('fold')
  useLayoutEffect(() => { if (items.length) shown.current = true }, [shown, period, items.length])
  if (!items.length) return null
  const counts = (['waiting', 'error', 'done'] as const).flatMap(state => {
    const count = items.filter(item => item.state === state).length
    return count ? [t(`away.count.${state}`, { count })] : []
  })
  const rows = all ? items : items.slice(0, FIRST_ROWS)
  return <section ref={box} data-appear="" className={css.away} data-monitor-region="away" aria-label={t('away.title')}>
    <header><strong>{t('away.title')}</strong><span>{t('away.range', { from: time(period[0]!.from), to: time(period.at(-1)!.to) })}</span><span>{counts.join(' · ')}</span>
      <button type="button" onClick={onDismiss}>{t('away.dismiss')}</button></header>
    <ul>{rows.map(item => {
      const { session, point } = item
      const title = session ? nameOf(session) : safeToolText(point?.card?.title ?? '')
      const project = session && projectOf(session)
      return <li key={item.key}><button type="button" onClick={() => onOpen(item)}>
        <em data-state={item.state}>{t(`away.state.${item.state}`)}</em>
        <span className={css.sourceLabel} data-agent={session?.agent}><b>{session ? t(agentKey(session.agent)) : t('away.hub')}</b></span>
        <span className={css.awayTitle}><span>{title}</span>{project && project !== title && <span>{project}</span>}</span>
        <time>{time(item.at)}</time>
      </button></li>
    })}</ul>
    {items.length > rows.length && <button type="button" className={css.stuckLink} onClick={() => setAll(true)}>{t('away.more', { count: items.length - rows.length })}</button>}
  </section>
}
