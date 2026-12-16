import { useEffect, useMemo, useState } from 'react'
import type { ProjectUsage } from '../../shared/project-usage.ts'
import { IconChevronRightOutlineMedium } from '../primitives/icons/index.tsx'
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
  const count = (tokens: number) => <Tokens text={tokenCount(tokens, locale)} />
  const [totalLabel = '', totalTail = ''] = t('usage.total', { n: '\u0001' }).split('\u0001')
  return <section className={css.projectUsage} data-monitor-region="usage">
    <div className={css.projectHead}>
      <div role="group" aria-label={t('usage.period')}>{(['today', 'week'] as const).map(value =>
        <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)}>{t(`usage.${value}`)}</button>)}</div>
      <span className={css.projectLegend}>{dispatchSources.filter(agent => agents.includes(agent)).map(agent => <span key={agent} className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b></span>)}</span>
      {usage && <p className={css.projectTotal}>{totalLabel}{count(total)}{totalTail}</p>}
    </div>
    <p className={css.projectNote}>{t('usage.note')}{usage?.partial && t('usage.partial')}</p>
    {failed && <p role="alert" className={css.projectNote}>{t('usage.failed')}</p>}
    {!usage ? !failed && <p role="status" className={css.projectNote}>{t('usage.loading')}</p>
      : !rows.length ? <p className={css.projectNote}>{t(period === 'today' ? 'usage.emptyToday' : 'usage.emptyWeek')}</p>
        : <ul className={css.projectList}>{rows.map(row => {
          const expanded = open === row.key
          const name = row.kind === 'project' ? names.get(row.key)! : t(`usage.${row.kind}`)
          // 带上一级的名字，上一级淡一些，一眼先看到项目自己的名字。
          const cut = row.kind === 'project' ? name.lastIndexOf('/') + 1 : 0
          const used = dispatchSources.filter(agent => row.agents[agent])
          return <li key={row.key} data-open={expanded || undefined}>
            <button type="button" className={css.projectRow} aria-expanded={expanded} title={row.path || undefined} onClick={() => { setOpen(expanded ? undefined : row.key); setLimit(SESSION_STEP) }}>
              <IconChevronRightOutlineMedium size={12} />
              <strong>{cut > 0 && <span>{name.slice(0, cut)}</span>}{name.slice(cut)}</strong>
              <span className={css.projectBar} aria-hidden="true"><span style={{ width: `${row.tokens / largest * 100}%` }}>{used.map(agent =>
                <i key={agent} data-agent={agent} style={{ flexGrow: row.agents[agent]! }} />)}</span></span>
              {count(row.tokens)}<span className={css.projectShare}>{share(row.tokens)}</span>
            </button>
            {expanded && <div className={css.projectSessions}>
              {used.length > 1 && <p className={css.projectSplit}>{used.map(agent => <span key={agent} className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b>{count(row.agents[agent]!)}</span>)}</p>}
              {row.sessions.slice(0, limit).map(item => <button type="button" key={item.key} onClick={() => onOpen(item.session)}>
                <span className={css.sourceLabel} data-agent={item.agent}><b>{t(agentKey(item.agent))}</b></span>
                <span className={css.awayTitle}>{nameOf(item.session)}</span>{count(item.tokens)}
              </button>)}
              {row.sessions.length > limit && <button type="button" className={css.projectMore} onClick={() => setLimit(limit + SESSION_STEP)}>{t('monitor.sessionListMore', { count: row.sessions.length - limit })}</button>}
              {row.others.count > 0 && <p><span className={css.awayTitle}>{t('usage.others', { count: row.others.count })}</span>{count(row.others.tokens)}</p>}
            </div>}
          </li>
        })}</ul>}
  </section>
}

/** 数字和单位分开排：数字用等宽字对齐，单位小一号。 */
function Tokens({ text }: { text: string }) {
  const [, digits = text, unit = ''] = /^(.*\d)(\D*)$/u.exec(text) ?? []
  return <span className={css.projectTokens}>{digits}{unit && <i>{unit}</i>}</span>
}
