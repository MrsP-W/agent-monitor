import { useRef, type ReactElement, type ReactNode } from 'react'
import { Glide } from '../motion.ts'
import { agentKey } from './MonitorSettings.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import type { MonitorSession } from './monitor/model.ts'
import { MinuteText } from './monitor/minute.ts'
import { askedText, type progressRows } from './monitor/progress.ts'
import type { StuckPoint } from './monitor/stuck.ts'
import { safeToolText } from './monitor/tool-text.ts'
import css from './ProgressList.module.css'

type Rows = ReturnType<typeof progressRows>
type Name = { title: string; long: string; started?: string; project?: string }

function elapsed(ms: number, t: WorkbenchText) {
  const minutes = Math.floor(ms / 60_000)
  return minutes < 60 ? t('monitor.elapsed.minutes', { n: minutes }) : t('monitor.elapsed.hours', { n: Math.floor(minutes / 60) })
}

/** 每个对话做到哪一步：等你处理的在最前，做完的写结果。步骤和结果是助手自己在对话里报的。 */
export function ProgressList({ rows, view, ready, now, t, empty, nameOf, clock, onPoint, onFailed, onSession, projects, onProject }: {
  rows: Rows; /** 筛选和搜索的范围。 */ view: string; /** 已经读进来了；刚读进来的那一下整份出现，不逐条动。 */ ready: boolean; now: number; t: WorkbenchText; empty: string; nameOf: (session: MonitorSession) => Name; clock: (at: number) => string
  onPoint: (point: StuckPoint) => void; onFailed: (row: Rows['failed'][number]) => void; onSession: (session: MonitorSession) => void
  /** 立项开工以后停下来等他的项目。 */ projects: readonly { id: string; title: string; text: string; days: number }[]; onProject: (id: string) => void
}) {
  const list = useRef<HTMLDivElement>(null), used = new Set<string>()
  const row = (key: string, session: MonitorSession | undefined, title: string | undefined, side: ReactNode, line: ReactNode, open: () => void, state?: 'ask' | 'error') => {
    const name = session && nameOf(session)
    // 同一个对话从「正在做」挪到「做完的」，认得出是同一条，才能滑过去。
    const glide = session && !used.has(session.id) ? session.id : key
    used.add(glide)
    return <li key={key} data-glide={glide} data-agent={session?.agent}><button type="button" className={css.row} onClick={open}>
      <span className={css.head}><i className={css.mark} aria-hidden="true" /><b title={name?.long}>{name?.title ?? title}</b>{(name?.project || name?.started) && <small>{[name.project, name.started].filter(Boolean).join(' · ')}</small>}<span className={css.side}>{side}</span></span>
      {line && <span className={css.line} data-state={state}>{line}</span>}
    </button></li>
  }
  const step = ({ plan }: MonitorSession) => plan && t('progress.step', { n: plan.current + 1, total: plan.steps.length })
  const groups: [string, ReactNode[]][] = [
    [t('monitor.attention'), [...rows.waiting.map(point => row(point.key, point.session, safeToolText(point.card?.title ?? ''),
      point.at !== null && point.at > 0 && <MinuteText now={now} format={at => at - point.at! < 60_000 ? t('progress.waitNew') : t(point.kind === 'stopped' ? 'progress.stopped' : 'progress.waited', { time: elapsed(at - point.at!, t) })} />,
      safeToolText(askedText(point)), () => onPoint(point), 'ask')), ...projects.map(({ id, title, text, days }) => row('case:' + id, undefined, title, days > 0 && t('progress.waitedDays', { n: days }), text, () => onProject(id), 'ask')), ...rows.failed.map(item => row('error:' + item.session.id, item.session, undefined, item.issue.timeRecorded !== false && item.issue.at > 0 && clock(item.issue.at),
      safeToolText(item.issue.label ?? t('monitor.latestError')), () => onFailed(item), 'error'))]],
    [t('progress.active'), rows.active.map(({ session, running, at: last }) => row(session.id, session, undefined, step(session) ?? t(agentKey(session.agent)), <>
      {session.plan && <span className={css.bar} aria-hidden="true">{session.plan.steps.map((step, index) => <i key={index} data-step={index === session.plan!.current ? 'now' : step.done ? 'done' : undefined} />)}</span>}
      <span className={css.doing}>{session.plan && <span className={css.now}>{safeToolText(session.plan.steps[session.plan.current]!.text)}</span>}
      <span className={css.when}><MinuteText now={now} format={at => {
        const heard = at - last < 60_000 ? t('monitor.runOutputJust') : t('monitor.runOutputAgo', { time: elapsed(at - last, t) })
        const quiet = t(running ? 'progress.running' : session.background ? 'progress.background' : 'progress.idle', { heard })
        if (!running || !session.plan) return quiet
        const spent = at - session.plan.at
        return session.plan.at <= 0 ? quiet : spent < 60_000 ? t('progress.stepNew') : t('progress.stepFor', { time: elapsed(spent, t) })
      }} /></span></span></>, () => onSession(session)))],
    [t('progress.done'), rows.done.map(({ session, completion }) => row(session.id, session, undefined, clock(completion.at), session.recap && safeToolText(session.recap), () => onSession(session)))],
  ]
  return <Glide within={list} view={view} ready={ready} order={groups.map(([, items]) => items.map(item => (item as ReactElement).key).join('\n')).join('\n\n')}>{groups.every(([, items]) => !items.length) ? <p className={css.none} data-appear="">{empty}</p> : <div ref={list} className={css.list}>{groups.map(([title, items]) => items.length > 0 && <section key={title} aria-label={title}><h4>{title}{title !== t('monitor.attention') && <span key={items.length} data-tick="">{items.length}</span>}</h4><ul>{items}</ul></section>)}</div>}</Glide>
}
