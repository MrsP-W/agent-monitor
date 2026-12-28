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

/** Codex 子任务可以很久没输出，超过这么久才不再当成在跑。Claude 的子任务由主对话记着有没有回来。 */
const CHILD_QUIET_MS = 2 * 60 * 60_000
export const activeAt = (session: MonitorSession) => session.activityAt || session.lastRecordedAt || session.startedAt

/** 子任务还没做完的主对话，和子任务最近一次动静。 */
export function busyParents(sessions: readonly MonitorSession[], now: number): ReadonlyMap<string, number> {
  const byId = new Map(sessions.map(session => [session.id, session])), busy = new Map<string, number>()
  for (const child of sessions) {
    if (!child.parentId) continue
    const open = child.agent === 'codex' && child.openTurnStart !== undefined && !child.completion && child.status !== 'error' && activeAt(child) > now - CHILD_QUIET_MS
    if (!open && !logRunning(child, now)) continue
    const seen = new Set<string>()
    for (let id: string | undefined = child.parentId; id && !seen.has(id); id = byId.get(id)?.parentId) {
      seen.add(id)
      busy.set(id, Math.max(busy.get(id) ?? 0, activeAt(child)))
    }
  }
  return busy
}

/** 从 since 起正常结束一轮、子任务也都回来了的交互会话，新的在前。「做完了」的通知、离开后的汇总和进度用同一条规则。 */
export function finishedSessions(sessions: readonly MonitorSession[], unfinished: ReadonlySet<string>, since: number, now: number, busy = busyParents(sessions, now)) {
  return sessions.flatMap(session => {
    const { completion } = session
    if (!completion || !Number.isFinite(completion.at) || completion.at <= 0 || completion.at < since) return []
    if (!isInteractiveMainSession(session)) return []
    return !unfinished.has(session.id) && !busy.has(session.id) && !currentSessionIssues(session, now).length && !logRunning(session, now) ? [{ session, completion }] : []
  }).sort((a, b) => b.completion.at - a.completion.at)
}
