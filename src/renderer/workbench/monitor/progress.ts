import { finishedSessions, unfinishedSessions } from './finished.ts'
import { currentSessionIssues, isMainSession, type MonitorSession, type MonitorSnapshot } from './model.ts'
import type { RunningItem } from './running.ts'
import type { sessionIssues, StuckPoint } from './stuck.ts'

/** 使用者自己开的对话。派出去的活、一次性后台运行都算在开它的那个对话里。 */
const isConversation = (session: MonitorSession) => isMainSession(session) && !(session.agent === 'codex' && session.surface === 'exec')
  && !session.nonInteractive && !session.hubDispatched
/** 没做完就停住的，过了这么久没动静不再列。 */
const QUIET_MS = 24 * 60 * 60_000
const lastAt = (session: MonitorSession) => session.activityAt || session.lastRecordedAt || session.startedAt

/** 等你处理的在前，再是正在做和今天做完的；同一个对话有几件事等着时逐件列，但不再出现在后两组。 */
export function progressRows({ sessions, running, waiting, issues, waitingMessages, tasks, today, now }: {
  sessions: readonly MonitorSession[]; running: readonly RunningItem[]; waiting: readonly StuckPoint[]
  issues: ReturnType<typeof sessionIssues>; waitingMessages: Parameters<typeof unfinishedSessions>[1]; tasks: MonitorSnapshot['resumeTasks']; now: number
  /** 今天零点。 */ today: number
}) {
  const byId = new Map(sessions.map(session => [session.id, session]))
  const root = (session: MonitorSession) => {
    const seen = new Set<string>()
    for (let parent; session.parentId && !seen.has(session.id) && (parent = byId.get(session.parentId)); session = parent) seen.add(session.id)
    return session
  }
  // 子任务在跑，就是开它的那个对话在跑。
  const ids = new Map<string, number>()
  for (const { session } of running) if (session) { const { id } = root(session); ids.set(id, Math.max(ids.get(id) ?? 0, lastAt(session))) }
  waiting = waiting.filter(point => point.kind !== 'stopped' || !ids.has(point.session.id))
  const listed = new Set(waiting.flatMap(point => point.session ? [point.session.id] : []))
  const failed = issues.filter(({ session, issue }) => issue.kind === 'error' && isMainSession(session) && !ids.has(session.id) && !listed.has(session.id) && listed.add(session.id))
  // 清单没走完、后台还有活，或者这一轮没说结束就没了动静的，都不算做完。
  const unfinished = (session: MonitorSession) => (session.plan || session.background || session.openTurnStart !== undefined && !session.completion)
    && lastAt(session) >= now - QUIET_MS && !currentSessionIssues(session, now).length
  const active = sessions.filter(session => !listed.has(session.id) && isConversation(session) && (ids.has(session.id) || unfinished(session)))
    .map(session => ({ session, running: ids.has(session.id), at: Math.max(ids.get(session.id) ?? 0, lastAt(session)) }))
    .sort((a, b) => Number(b.running) - Number(a.running) || b.at - a.at)
  for (const { session } of active) listed.add(session.id)
  const done = finishedSessions(sessions, unfinishedSessions(issues, waitingMessages, tasks), today, now).filter(({ session }) => !listed.has(session.id))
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
