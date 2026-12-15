import { ACTIVITY_MS } from '../../../shared/generation-process.ts'
import { currentSessionIssues } from './model.ts'
import type { MonitorAgent, MonitorSession, MonitorSnapshot } from './model.ts'

function waitingForDecision(session: MonitorSession, now: number) {
  return currentSessionIssues(session, now).some(issue => issue.kind === 'approval')
}

function logRunningUntil(session: MonitorSession, now: number) {
  if (session.openTurnStart === undefined && session.status !== 'running') return 0
  if (waitingForDecision(session, now)) return 0
  const step = session.steps.at(-1)
  const last = session.activityAt ?? session.lastRecordedAt ?? (step?.atRecorded === false ? undefined : step?.at) ?? session.startedAt
  return last > 0 && last <= now ? last + ACTIVITY_MS : 0
}

export function logRunning(session: MonitorSession, now: number) {
  return logRunningUntil(session, now) > now
}

export type RunningItem = { agent: MonitorAgent; session: MonitorSession; pid?: never } |
  { agent: MonitorAgent; pid: number; cwd?: string; title?: string; session?: never }

export function runningActivity(sessions: readonly MonitorSession[], processes: MonitorSnapshot['processes'], now: number,
  tasks: MonitorSnapshot['resumeTasks'] = []) {
  const counts = { codex: 0, antigravity: 0, claude: 0 }
  const items: RunningItem[] = []
  const ids = new Set<string>()
  const activeTasks = tasks.filter(task => task.endedAt === undefined && (task.phase === 'starting' || task.phase === 'sent'))
  const executing = new Set<string>()
  const byPid = new Map(activeTasks.map(task => [task.pid, task]))
  const byId = new Map(sessions.map(session => [session.id, session]))
  for (const task of activeTasks) {
    const session = byId.get(task.sessionId)
    if (session && !waitingForDecision(session, now)) executing.add(session.id)
  }
  for (const agent of Object.keys(counts) as MonitorAgent[]) {
    for (const worker of processes?.[agent] ?? []) {
      if (!worker.busy || worker.kind === 'desktop') continue
      const task = byPid.get(worker.pid)
      const sessionId = task?.agent === agent ? task.sessionId : worker.sessionId
      if (sessionId && byId.get(sessionId)?.agent === agent) executing.add(sessionId)
      else {
        const { pid, cwd, title } = worker
        items.push({ agent, pid, ...(cwd !== undefined && { cwd }), ...(title !== undefined && { title }) })
        counts[agent]++
      }
    }
  }
  let nextChange = Infinity
  for (const session of sessions) {
    if (!executing.has(session.id)) {
      const until = logRunningUntil(session, now)
      if (until <= now) continue
      nextChange = Math.min(nextChange, until)
    }
    ids.add(session.id)
    items.push({ agent: session.agent, session })
    counts[session.agent]++
  }
  return { counts, items, ids, nextChange }
}
