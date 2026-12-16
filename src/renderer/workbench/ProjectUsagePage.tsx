import { useEffect, useMemo, useState } from 'react'
import type { ProjectUsage } from '../../shared/project-usage.ts'
import { useForeground } from './foreground.ts'
import { agentKey, dispatchSources } from './MonitorSettings.tsx'
import { tokenCount, usageLocale } from './UsageRail.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { projectNames, projectRows, type UsagePeriod } from './monitor/project-usage.ts'
import type { MonitorAgent, MonitorSession } from './monitor/model.ts'
import css from './WorkbenchShell.module.css'

const REFRESH_MS = 60_000
const SESSION_STEP = 10
/** 从会话返回时停在原来看的地方。只记看法，不留用量数字，免得授权撤销后还显示旧目录。 */
let view: { period: UsagePeriod; open?: string | undefined } = { period: 'today' }
const today = (at: number) => new Date(at).toDateString() === new Date().toDateString()

export function ProjectUsagePage({ read, catalog, agents, t, nameOf, onOpen }: {
  read: () => Promise<ProjectUsage | null>; catalog: readonly MonitorSession[]; agents: readonly MonitorAgent[]; t: WorkbenchText
  nameOf: (session: MonitorSession) => string; onOpen: (session: MonitorSession) => void
}) {
  const [latest, setUsage] = useState<ProjectUsage>()
  const [failed, setFailed] = useState(false)
  const [period, setPeriod] = useState(view.period)
  const [open, setOpen] = useState(view.open)
  useEffect(() => { view = { period, open } }, [period, open])
  // 过了零点，昨天的数字不能当今天的看。
  const usage = latest && today(latest.at) ? latest : undefined
  const [limit, setLimit] = useState(SESSION_STEP)
  const foreground = useForeground()
  useEffect(() => {
    if (!foreground) return
    let live = true
    const refresh = () => read().catch(() => null).then(next => {
      if (!live) return
      // 统计不出来可能是目录授权失效，不留旧数字。
      setUsage(next ?? undefined)
      setFailed(!next)
    })
    void refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [read, foreground, agents])
  const rows = useMemo(() => usage ? projectRows(usage, catalog, agents, period) : [], [usage, catalog, agents, period])
  const names = useMemo(() => projectNames(rows), [rows])
  const locale = usageLocale(document.documentElement.lang)
  const total = rows.reduce((sum, row) => sum + row.tokens, 0)
  const largest = rows[0]?.tokens ?? 0
  const share = (tokens: number) => {
    const percent = tokens / total * 100
    return percent < 1 ? '<1%' : `${Math.round(percent)}%`
  }
  return <section className={css.projectUsage} data-monitor-region="usage">
    <div className={css.projectHead}>
      <div role="group" aria-label={t('usage.period')}>{(['today', 'week'] as const).map(value =>
        <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)}>{t(`usage.${value}`)}</button>)}</div>
      {usage && <strong>{t('usage.total', { n: tokenCount(total, locale) })}</strong>}
      <span className={css.projectLegend}>{dispatchSources.filter(agent => agents.includes(agent)).map(agent => <span key={agent} className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b></span>)}</span>
    </div>
    <p className={css.sourcesNote}>{t('usage.note')}{usage?.partial && t('usage.partial')}</p>
    {failed && <p role="alert" className={css.sourcesNote}>{t('usage.failed')}</p>}
    {!usage ? !failed && <p role="status" className={css.sourcesNote}>{t('usage.loading')}</p>
      : !rows.length ? <p className={css.sourcesNote}>{t(period === 'today' ? 'usage.emptyToday' : 'usage.emptyWeek')}</p>
        : <ul className={css.projectList}>{rows.map(row => {
          const expanded = open === row.key
          const name = row.kind === 'project' ? names.get(row.key)! : t(`usage.${row.kind}`)
          return <li key={row.key}>
            <button type="button" className={css.projectRow} aria-expanded={expanded} title={row.path || undefined} onClick={() => { setOpen(expanded ? undefined : row.key); setLimit(SESSION_STEP) }}>
              <strong><span aria-hidden="true">{expanded ? '▾' : '▸'}</span>{name}</strong>
              <span className={css.projectBar} aria-hidden="true">{dispatchSources.map(agent => row.agents[agent]
                ? <i key={agent} data-agent={agent} style={{ width: `${row.agents[agent]! / largest * 100}%` }} /> : null)}</span>
              <span>{tokenCount(row.tokens, locale)}</span><span>{share(row.tokens)}</span>
            </button>
            {expanded && <div className={css.projectSessions}>
              {Object.keys(row.agents).length > 1 && <p><span className={css.awayTitle}>{dispatchSources.filter(agent => row.agents[agent]).map(agent => `${t(agentKey(agent))} ${tokenCount(row.agents[agent]!, locale)}`).join(' · ')}</span></p>}
              {row.sessions.slice(0, limit).map(item => <button type="button" key={item.key} onClick={() => onOpen(item.session)}>
                <span className={css.sourceLabel} data-agent={item.agent}><b>{t(agentKey(item.agent))}</b></span>
                <span className={css.awayTitle}>{nameOf(item.session)}</span><span>{tokenCount(item.tokens, locale)}</span>
              </button>)}
              {row.sessions.length > limit && <button type="button" onClick={() => setLimit(limit + SESSION_STEP)}><span className={css.awayTitle}>{t('monitor.sessionListMore', { count: row.sessions.length - limit })}</span></button>}
              {row.others.count > 0 && <p><span className={css.awayTitle}>{t('usage.others', { count: row.others.count })}</span><span>{tokenCount(row.others.tokens, locale)}</span></p>}
            </div>}
          </li>
        })}</ul>}
  </section>
}
