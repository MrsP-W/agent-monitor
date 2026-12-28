import { newerSession } from '../../../shared/chat-decision.ts'
import type { ChatTask } from '../../../shared/chat.ts'
import { currentSessionIssues, type MonitorAttention, type MonitorMessage, type MonitorSession, type MonitorSnapshot } from './model.ts'
import { logRunning } from './running.ts'
import type { sessionIssues } from './stuck.ts'

/** 交互主会话：和「做完了」通知的范围一致，排除子任务、codex exec、非交互命令、中台派活和未确认入口。 */
export function isInteractiveMainSession(session: MonitorSession): boolean {
  return !session.parentId && session.surface !== 'subagent'
    && !(session.agent === 'codex' && session.surface === 'exec')
    && !session.nonInteractive && !session.hubDispatched
    && !session.awaitingCodexMeta && !session.codexEntryUnconfirmed && !session.claudeTurnUnconfirmed
}

/** 每个项目每家助手只保留最新一个交互主会话，与主进程续跑核对同项目更新会话的口径一致。 */
export function latestInteractiveSessions(sessions: readonly MonitorSession[]): Set<string> {
  const newest = new Map<string, MonitorSession>()
  const group = (session: MonitorSession) => JSON.stringify([session.agent, session.cwd || session.id])
  for (const session of sessions) {
    if (session.parentId || session.surface === 'subagent' || session.nonInteractive || (session.agent === 'codex' && session.surface === 'exec')) continue
    const previous = newest.get(group(session))
    if (!previous || newerSession(session, previous)) newest.set(group(session), session)
  }
  return new Set([...newest.values()].map(session => session.id))
}

/** 这一轮因 failTurn 中断停下的记录；有待处理的原生卡、已恢复运行或已续跑成功时返回 undefined。 */
export function stoppedFailure(session: MonitorSession, now: number, task?: ChatTask): MonitorAttention | undefined {
  if (!isInteractiveMainSession(session) || logRunning(session, now)) return
  const issues = currentSessionIssues(session, now)
  if (issues.some(issue => issue.kind === 'approval')) return
  const failure = issues.find(issue => issue.kind === 'error' && issue.stopped !== undefined)
  if (!failure?.id) return
  // 已经点了继续，还在跑。
  if (task && task.endedAt === undefined && task.startedAt > failure.at && task.phase !== 'failed' && task.phase !== 'cancelled') return
  if (task?.phase === 'done' && !task.exitCode && !task.signal && (task.endedAt ?? 0) > failure.at) return
  return { ...failure, id: failure.id }
}

/** 从 since 起因一轮中断停下的交互主会话，新的在前。 */
export function stoppedSessions(
  sessions: readonly MonitorSession[],
  tasks: MonitorSnapshot['resumeTasks'],
  since: number,
  now: number,
  excluded?: ReadonlySet<string>,
) {
  const hasStopped = sessions.some(session => session.status === 'error' && (session.attention?.stopped !== undefined || session.attentions?.some(issue => issue.stopped !== undefined) === true))
  if (!hasStopped) return []
  const latestTask = new Map<string, ChatTask>()
  for (const task of tasks ?? []) {
    const prior = latestTask.get(task.sessionId)
    if (!prior || task.startedAt >= prior.startedAt) latestTask.set(task.sessionId, task)
  }
  return sessions.flatMap(session => {
    if (excluded?.has(session.id)) return []
    const issue = stoppedFailure(session, now, latestTask.get(session.id))
    if (!issue?.stopped || issue.timeRecorded === false || !Number.isFinite(issue.at) || issue.at <= 0 || issue.at < since) return []
    return [{ session, issue, stopped: issue.stopped }]
  }).sort((a, b) => b.issue.at - a.issue.at)
}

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
    if (!isInteractiveMainSession(session)) return []
    return !unfinished.has(session.id) && !currentSessionIssues(session, now).length && !logRunning(session, now) ? [{ session, completion }] : []
  }).sort((a, b) => b.completion.at - a.completion.at)
}
