import { finishedSessions, unfinishedSessions } from './finished.ts'
import { isMainSession, type MonitorSession, type MonitorSnapshot } from './model.ts'
import type { RunningItem } from './running.ts'
import type { sessionIssues, StuckPoint } from './stuck.ts'

/** 使用者自己开的对话。派出去的活、一次性后台运行都算在开它的那个对话里。 */
const isConversation = (session: MonitorSession) => isMainSession(session) && !(session.agent === 'codex' && session.surface === 'exec')
  && !session.nonInteractive && !session.hubDispatched
const lastAt = (session: MonitorSession) => session.activityAt || session.lastRecordedAt || session.startedAt

/** 等你处理的在前，再是正在做和今天做完的；同一个对话有几件事等着时逐件列，但不再出现在后两组。 */
export function progressRows({ sessions, running, waiting, issues, waitingMessages, tasks, today, now }: {
  sessions: readonly MonitorSession[]; running: readonly RunningItem[]; waiting: readonly StuckPoint[]
  issues: ReturnType<typeof sessionIssues>; waitingMessages: Parameters<typeof unfinishedSessions>[1]; tasks: MonitorSnapshot['resumeTasks']; now: number
  /** 今天零点。 */ today: number
}) {
  const listed = new Set(waiting.flatMap(point => point.session ? [point.session.id] : []))
  const ids = new Set(running.map(item => item.session?.id))
  const failed = issues.filter(({ session, issue }) => issue.kind === 'error' && !ids.has(session.id) && !listed.has(session.id) && listed.add(session.id))
  // 清单没走完就停住的，多半在等后台的活，照样算正在做，不算做完。
  const active = sessions.filter(session => !listed.has(session.id) && isConversation(session) && (ids.has(session.id) || session.plan && lastAt(session) >= today))
    .map(session => ({ session, running: ids.has(session.id), at: lastAt(session) }))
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
  const lines = point.text.split('\n').map(line => line.replace(/^[\s#>*-]+|\*\*/gu, '').trim()).filter(Boolean)
  return lines.findLast(line => /[?？]/u.test(line)) ?? lines.join(' ')
}
