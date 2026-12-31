import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { DayUsage, ProjectUsage } from '../../shared/project-usage.ts'
import { IconChevronRightOutlineMedium } from '../primitives/icons/index.tsx'
import { useForeground, useToday } from './foreground.ts'
import { agentKey, dispatchSources } from './MonitorSettings.tsx'
import { tokenCount, usageLocale } from './UsageRail.tsx'
import type { SessionTitle, WorkbenchText } from './WorkbenchShell.tsx'
import { dayTotals, projectNames, projectRows, topSessions, type ProjectRow, type ProjectSession, type UsagePeriod } from './monitor/project-usage.ts'
import type { MonitorAgent, MonitorSession } from './monitor/model.ts'
import { Appear, useSlide } from '../motion.ts'
import css from './WorkbenchShell.module.css'

const REFRESH_MS = 60_000
const SESSION_STEP = 10
const TOP_SESSIONS = 10
/** 从会话返回时停在原来看的地方。只记看法，不留用量数字，免得授权撤销后还显示旧目录。 */
let view: { period: UsagePeriod; open?: string | undefined } = { period: 'today' }

export function ProjectUsagePage({ read, catalog, agents, t, titlesOf, onOpen }: {
  read: () => Promise<ProjectUsage | null>; catalog: readonly MonitorSession[]; agents: readonly MonitorAgent[]; t: WorkbenchText
  /** 一起列出的会话各叫什么；同名的带上什么时候开始。 */
  titlesOf: (sessions: readonly MonitorSession[]) => ReadonlyMap<string, SessionTitle>; onOpen: (session: MonitorSession) => void
}) {
  const [latest, setUsage] = useState<ProjectUsage & { today: number }>()
  const [failed, setFailed] = useState(false)
  const [period, setPeriod] = useState(view.period)
  const [open, setOpen] = useState(view.open)
  const [reloadTurn, setReloadTurn] = useState(0)
  useEffect(() => { view = { period, open } }, [period, open])
  // 过了零点或换了时区，昨天的数字不能当今天的看；当场重新统计，窗口不在最前面也一样。
  const today = useToday(), outdated = latest !== undefined && (latest.today !== today || latest.at < today), usage = outdated ? undefined : latest
  const [limit, setLimit] = useState(SESSION_STEP)
  const foreground = useForeground(), periods = useSlide<HTMLDivElement>('[aria-pressed="true"]')
  const active = foreground || outdated
  useEffect(() => {
    if (!active) return
    let live = true
    const refresh = () => read().catch(() => null).then(next => {
      if (!live) return
      // 统计不出来可能是目录授权失效，不留旧数字。
      setUsage(next ? { ...next, today } : undefined)
      setFailed(!next)
    })
    void refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [read, active, agents, reloadTurn, today])
  const rows = useMemo(() => usage ? projectRows(usage, catalog, agents, period) : [], [usage, catalog, agents, period])
  const names = useMemo(() => projectNames(rows), [rows])
  const shown = dispatchSources.filter(agent => agents.includes(agent))
  /** 右边的榜列到和左边的项目一样高：一行放一到三条，看右边现在排成几列。 */
  const projects = useRef<HTMLUListElement>(null), sessions = useRef<HTMLUListElement>(null), [topLimit, setTopLimit] = useState(TOP_SESSIONS)
  const listed = rows.length > 0, hasTop = rows.some(row => row.sessions.length > 0)
  useLayoutEffect(() => {
    const left = projects.current, right = sessions.current
    if (!left || !right || typeof ResizeObserver === 'undefined') return
    // 右边增减条数只会改变高度，不改变宽度；只在左边高度、右边宽度或排法变化时重算，防止来回跳。
    let last: { leftHeight: number; rightWidth: number; beside: boolean; columns: number } | undefined
    const observer = new ResizeObserver(() => {
      const items = [...right.children].map(item => item.getBoundingClientRect()), first = items[0], lastItem = items.at(-1)
      if (!first || !lastItem) return
      const columns = items.filter(item => item.top === first.top).length
      const height = (lastItem.bottom - first.top) / Math.ceil(items.length / columns)
      if (!(height > 0) || columns === 0) return
      const leftHeight = left.offsetHeight, rightWidth = Math.round(right.getBoundingClientRect().width)
      // 窄窗口里两份上下排，不用一样高。
      const beside = first.left > left.getBoundingClientRect().right
      if (last && last.leftHeight === leftHeight && last.rightWidth === rightWidth && last.beside === beside && last.columns === columns) return
      last = { leftHeight, rightWidth, beside, columns }
      const wanted = beside ? Math.max(TOP_SESSIONS, Math.round(leftHeight / height) * columns) : TOP_SESSIONS
      // 键盘焦点正停在榜里某一条上时，缩短清单不能把它删掉，至少留到那一条。
      const active = document.activeElement
      const focused = active ? [...right.children].findIndex(item => item.contains(active)) : -1
      setTopLimit(focused >= 0 ? Math.max(wanted, focused + 1) : wanted)
    })
    observer.observe(left)
    observer.observe(right)
    return () => observer.disconnect()
  }, [listed, hasTop])
  const top = useMemo(() => topSessions(rows, topLimit), [rows, topLimit])
  // 点开的项目和右边的榜放在一起取名，同一个会话两边写得一样；没列出来的不算，免得几千个会话都取一遍名字。
  const titles = titlesOf([...rows.find(row => row.key === open)?.sessions ?? [], ...top].map(item => item.session))
  const locale = usageLocale(document.documentElement.lang)
  const total = rows.reduce((sum, row) => sum + row.tokens, 0)
  const count = (tokens: number) => <Tokens text={tokenCount(tokens, locale)} help={t('monitor.usageTokensHelp')} />
  const rowName = (row: ProjectRow) => row.kind === 'project' ? names.get(row.key)! : t(`usage.${row.kind}`)
  const [totalLabel = '', totalTail = ''] = t('usage.total', { n: '\u0001' }).split('\u0001')
  return <section className={css.projectUsage} data-page="" data-monitor-region="usage">
    <div className={css.projectBody}>
      {usage && <DayChart days={usage.days} agents={shown} t={t} locale={locale} />}
      <div className={css.projectHead}>
        <div ref={periods} role="group" aria-label={t('usage.period')}>{(['today', 'week'] as const).map(value =>
          <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)}>{t(`usage.${value}`)}</button>)}</div>
        <span className={css.projectLegend}>{shown.map(agent => <span key={agent} className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b>
          {usage && count(rows.reduce((sum, row) => sum + (row.agents[agent] ?? 0), 0))}</span>)}</span>
        {usage && <p className={css.projectTotal}>{totalLabel}{count(total)}{totalTail}</p>}
      </div>
      {(listed || usage?.partial) && <p className={css.projectNote}>{listed && t('usage.note')}{usage?.partial && t('usage.partial')}</p>}
      {listed ? <div className={css.projectPanes}>
          <section className={css.projectPane} aria-label={t('usage.projects')}>
            <h3>{t('usage.projects')}</h3>
            <ul ref={projects} className={css.projectList}>{rows.map(row => {
              const expanded = open === row.key
              const name = rowName(row)
              // 带上一级的名字，上一级淡一些，一眼先看到项目自己的名字。
              const cut = row.kind === 'project' ? name.lastIndexOf('/') + 1 : 0
              const used = dispatchSources.filter(agent => row.agents[agent])
              return <li key={row.key} data-open={expanded || undefined}>
                <button type="button" className={css.projectRow} aria-expanded={expanded} title={row.path || undefined} onClick={() => { setOpen(expanded ? undefined : row.key); setLimit(SESSION_STEP) }}>
                  <IconChevronRightOutlineMedium size={12} />
                  <span><strong>{cut > 0 && <span>{name.slice(0, cut)}</span>}{name.slice(cut)}</strong>
                    <small>{t('usage.sessionsCount', { count: row.sessions.length + row.others.count })}</small></span>
                  <Bar width={row.tokens / rows[0]!.tokens} parts={used.map(agent => [agent, row.agents[agent]!])} />
                  {count(row.tokens)}<Share part={row.tokens} whole={total} />
                </button>
                <Appear on={expanded} look="fold" className={css.projectSessions}>{expanded && <>
                  {used.length > 1 && <p className={css.projectSplit}>{used.map(agent => <span key={agent} className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b>{count(row.agents[agent]!)}</span>)}</p>}
                  {row.sessions.slice(0, limit).map(item => <button type="button" className={css.projectRow} key={item.key} onClick={() => onOpen(item.session)}>
                    <SessionName item={item} title={titles.get(item.session.id)!} t={t} />
                    <Bar width={item.tokens / row.tokens} parts={[[item.agent, 1]]} />
                    {count(item.tokens)}<Share part={item.tokens} whole={row.tokens} />
                  </button>)}
                  {row.others.count > 0 && <p className={css.projectRow}><span className={css.projectOthers}>{t('usage.others', { count: row.others.count })}</span>{count(row.others.tokens)}<Share part={row.others.tokens} whole={row.tokens} /></p>}
                  {row.sessions.length > limit && <button type="button" className={css.projectMore} onClick={() => setLimit(limit + SESSION_STEP)}>{t('monitor.sessionListMore', { count: row.sessions.length - limit })}</button>}
                </>}</Appear>
              </li>
            })}</ul>
          </section>
          {top.length > 0 && <section className={css.projectPane} aria-label={t('usage.topSessions')}>
            <h3>{t('usage.topSessions')}</h3>
            <ul ref={sessions} className={css.projectList}>{top.map(item => <li key={item.row.key + item.key}>
              <button type="button" className={css.projectRow} onClick={() => onOpen(item.session)}>
                <SessionName item={item} title={titles.get(item.session.id)!} project={rowName(item.row)} t={t} />
                <Bar width={item.tokens / top[0]!.tokens} parts={[[item.agent, 1]]} />
                {count(item.tokens)}<Share part={item.tokens} whole={total} />
              </button>
            </li>)}</ul>
          </section>}
      </div> : <div className={css.projectEmpty}>
        {failed && <p role="alert">{t('usage.failed')}</p>}
        {!usage && !failed && <p role="status">{t('usage.loading')}</p>}
        {usage && <p>{t(period === 'today' ? 'usage.emptyToday' : 'usage.emptyWeek')}</p>}
        {failed && <button type="button" className={css.settingsButton} onClick={() => { setFailed(false); setReloadTurn(n => n + 1) }}>{t('usage.retry')}</button>}
        {usage && period === 'today' && <button type="button" className={css.settingsButton} onClick={() => setPeriod('week')}>{t('usage.viewWeek')}</button>}
      </div>}
    </div>
  </section>
}

/** 近 7 天一天一根柱子，按各家颜色叠起来，正下方写各家多少。 */
function DayChart({ days, agents, t, locale }: { days: readonly DayUsage[]; agents: readonly MonitorAgent[]; t: WorkbenchText; locale: string | undefined }) {
  const totals = dayTotals(days, agents), most = Math.max(...totals.map(({ tokens }) => tokens))
  if (!(most > 0)) return null
  const date = (at: number, index: number) => {
    const day = new Date(at), weekday = index === days.length - 1 ? t('usage.today') : day.toLocaleDateString(locale, { weekday: 'short' })
    return `${day.getMonth() + 1}/${day.getDate()} ${weekday}`
  }
  return <section className={css.dayChart} aria-label={t('usage.days')}>
    <h3>{t('usage.days')}</h3>
    <div className={css.dayBars}>{totals.map(({ day, tokens }, index) => {
      const used = agents.filter(agent => day[agent])
      return <div key={day.at} role="img" data-day-bar=""
        aria-label={[`${date(day.at, index)} ${t('usage.total', { n: tokenCount(tokens, locale) })}（${t('monitor.usageTokensHelp')}）`, ...used.map(agent => `${t(agentKey(agent))} ${tokenCount(day[agent]!, locale)}`)].join('，')}>
        <span><Tokens text={tokenCount(tokens, locale)} help={t('monitor.usageTokensHelp')} />
          <span className={css.dayBar} style={{ '--day-part': tokens / most } as CSSProperties}>{used.map(agent => <i key={agent} data-agent={agent} style={{ flexGrow: day[agent] }} />)}</span></span>
        <small>{date(day.at, index)}</small>
        {/* 各家固定一行，这天没用的写 0：几天左右看都对得齐。 */}
        <span className={css.dayParts}>{used.length > 0 ? agents.map(agent => <span key={agent}><span className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b></span><Tokens text={tokenCount(day[agent] ?? 0, locale)} help={t('monitor.usageTokensHelp')} /></span>) : t('usage.noRecord')}</span>
      </div>
    })}</div>
  </section>
}

/** 会话名在上，哪一家、哪个项目在下；够宽时排成相邻两列。同名的再写什么时候开始。 */
function SessionName({ item, title: { long: title, started }, project, t }: { item: ProjectSession; title: SessionTitle; project?: string; t: WorkbenchText }) {
  return <span className={css.projectSession} title={title}><span className={css.projectSessionTitle}>{title}</span>
    <span className={css.sourceLabel} data-agent={item.agent}><b>{t(agentKey(item.agent))}</b>{project !== undefined && <span>{project}</span>}{started && <span data-started="">{started}</span>}</span></span>
}

/** width 是占满格的几成，parts 按各家的用量分段。 */
function Bar({ width, parts }: { width: number; parts: readonly (readonly [MonitorAgent, number])[] }) {
  return <span className={css.projectBar} aria-hidden="true"><span style={{ width: `${width * 100}%` }}>{parts.map(([agent, tokens]) => <i key={agent} data-agent={agent} style={{ flexGrow: tokens }} />)}</span></span>
}

function Share({ part, whole }: { part: number; whole: number }) {
  const percent = part / whole * 100
  return <span className={css.projectShare}>{percent < 1 ? '<1%' : `${Math.round(percent)}%`}</span>
}

/** 数字和单位分开排：数字用等宽字对齐，单位小一号。 */
function Tokens({ text, help }: { text: string; help?: string }) {
  const [, digits = text, unit = ''] = /^(.*\d)(\D*)$/u.exec(text) ?? []
  const label = help ? `${text}（${help}）` : undefined
  return <span className={css.projectTokens} title={label} aria-label={label}>{digits}{unit && <i>{unit}</i>}</span>
}
