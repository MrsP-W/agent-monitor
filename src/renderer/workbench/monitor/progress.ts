import { activeAt, childWork, finishedSessions, unfinishedSessions, type FailedSessionIds } from './finished.ts'
import { currentSessionIssues, isMainSession, type MonitorSession, type MonitorSnapshot } from './model.ts'
import type { RunningItem } from './running.ts'
import type { sessionIssues, StuckPoint } from './stuck.ts'

/** 使用者自己开的对话。派出去的活、一次性后台运行都算在开它的那个对话里。 */
const isConversation = (session: MonitorSession) => isMainSession(session) && !(session.agent === 'codex' && session.surface === 'exec')
  && !session.nonInteractive && !session.hubDispatched
/** 没做完就停住的，过了这么久没动静不再列。 */
const QUIET_MS = 24 * 60 * 60_000

/** 等你处理的在前，再是正在做和今天做完的；同一个对话有几件事等着时逐件列，但不再出现在后两组。 */
export function progressRows({ sessions, catalog, running, waiting, issues, waitingMessages, tasks, today, now, failedSessionIds }: {
  sessions: readonly MonitorSession[]
  /** 没按来源和搜索筛过的全部会话，子任务归到哪个对话靠它查。 */ catalog: readonly MonitorSession[]; running: readonly RunningItem[]; waiting: readonly StuckPoint[]
  issues: ReturnType<typeof sessionIssues>; waitingMessages: Parameters<typeof unfinishedSessions>[1]; tasks: MonitorSnapshot['resumeTasks']; now: number
  /** 今天零点。 */ today: number
  failedSessionIds?: FailedSessionIds | undefined
}) {
  const own = new Set(running.map(item => item.session?.id)), children = childWork(catalog, now, failedSessionIds), { busy, unsettled } = children
  waiting = waiting.filter(point => point.kind !== 'stopped' || !own.has(point.session.id))
  const listed = new Set(waiting.flatMap(point => point.session ? [point.session.id] : []))
  const failed = issues.filter(({ session, issue }) => issue.kind === 'error' && isMainSession(session) && !own.has(session.id) && !listed.has(session.id) && listed.add(session.id))
  // 清单没走完、后台还有活（含超两小时改写停着的），或者已开工但这一轮没说结束就没了动静的，都不算做完。
  const unfinished = (session: MonitorSession) => (session.plan || session.background || session.backgroundPending || unsettled.has(session.id)
    || session.openTurnStart !== undefined && !session.completion && (session.prompt || session.steps.length || (session.replyCount ?? 0) > 0 || session.userStarted))
    && activeAt(session) >= now - QUIET_MS && !currentSessionIssues(session, now).length
  const active = sessions.filter(session => !listed.has(session.id) && isConversation(session) && (own.has(session.id) || busy.has(session.id) || unfinished(session)))
    .map(session => ({ session, running: own.has(session.id) || busy.has(session.id), at: Math.max(busy.get(session.id) ?? 0, activeAt(session)) }))
    .sort((a, b) => Number(b.running) - Number(a.running) || b.at - a.at)
  for (const { session } of active) listed.add(session.id)
  const done = finishedSessions(sessions, unfinishedSessions(issues, waitingMessages, tasks), today, now, children, failedSessionIds).filter(({ session }) => !listed.has(session.id))
  return { waiting, failed, active, done }
}

/** 等他定的那句话。只有回合末提问是从整段回复里来的，正文很长，取最后一句问话；没有问号就照原文。 */
export function askedText(point: StuckPoint) {
  if (point.card) return point.card.text || point.card.title
  if (point.kind === 'native') return point.native.questions.map(item => item.question).filter(Boolean).join(' / ') || point.text
  if (point.kind !== 'question') return point.text
  const lines = point.text.split('\n').map(line => line.replace(/^\s*(?:[#>*-]+\s+)+|\*\*/gu, '').trim()).filter(Boolean)
  return lines.findLast(line => /[?？]/u.test(line)) ?? lines.join(' ')
}
