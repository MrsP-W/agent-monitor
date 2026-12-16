import { currentSessionIssues, type MonitorMessage, type MonitorSession, type MonitorSnapshot } from './model.ts'
import { logRunning } from './running.ts'
import type { sessionIssues } from './stuck.ts'

/** 有待答或出错、续跑还没返回结果的会话都不算做完。同项目的旧会话不进提醒清单，所以直接查每个会话自己的待答。 */
export function unfinishedSessions(issues: ReturnType<typeof sessionIssues>, waiting: ReadonlyMap<string, MonitorMessage>, tasks: MonitorSnapshot['resumeTasks']) {
  return new Set([...issues.map(({ session }) => session.id), ...waiting.keys(),
    ...(tasks ?? []).filter(task => task.endedAt === undefined).map(task => task.sessionId)])
}

/** 从 since 起正常结束一轮的交互会话，新的在前。「做完了」的通知和离开后的汇总用同一条规则。 */
export function finishedSessions(sessions: readonly MonitorSession[], unfinished: ReadonlySet<string>, since: number, now: number) {
  return sessions.flatMap(session => {
    const { completion } = session
    if (!completion || !Number.isFinite(completion.at) || completion.at <= 0 || completion.at < since) return []
    if (session.parentId || session.surface === 'subagent' || (session.agent === 'codex' && session.surface === 'exec') || session.nonInteractive || session.hubDispatched
      || session.awaitingCodexMeta || session.codexEntryUnconfirmed || session.claudeTurnUnconfirmed) return []
    return !unfinished.has(session.id) && !currentSessionIssues(session, now).length && !logRunning(session, now) ? [{ session, completion }] : []
  }).sort((a, b) => b.completion.at - a.completion.at)
}
