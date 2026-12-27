import { roomLogDelay, type RoomActivity } from '../../../shared/rooms.ts'
import { currentSessionIssues, isMainSession, type MonitorSnapshot } from '../monitor/model.ts'
import type { LogCursor } from '../monitor/poll.ts'

/** 子会话跟着派它的主会话走，群里不接收标题、消息和步骤。 */
export function roomActivity(snapshot: MonitorSnapshot, cursors: ReadonlyMap<string, Pick<LogCursor, 'draft'>>, running: ReadonlySet<string>,
  seats?: ReadonlySet<string>) {
  if (seats?.size === 0) return []
  const now = Date.now()
  const byId = new Map(snapshot.sessions.map(s => [s.id, s]))
  const terminal = new Set(Object.values(snapshot.processes ?? {}).flat().filter(p => p.terminal).map(p => p.sessionId))
  const tasks = new Map(snapshot.resumeTasks?.map(task => [task.sessionId, task]))
  const rows = new Map<string, RoomActivity>()
  for (const item of snapshot.sessions) {
    let root = item
    if (root.parentId) {
      const seen = new Set<string>()
      while (root.parentId && !seen.has(root.id)) {
        seen.add(root.id)
        const parent = byId.get(root.parentId)
        if (!parent || parent.agent !== item.agent) break
        root = parent
      }
    }
    if (!isMainSession(root)) continue
    const draft = cursors.get(root.id.slice(root.id.indexOf(':') + 1))?.draft
    if (!draft || draft.id !== root.id) continue
    const session = root.agent === 'antigravity' ? /\/brain\/([^/]+)\//u.exec(root.id)?.[1] : draft.metaId
    if (!session || seats && !seats.has(session.toLowerCase())) continue
    const at = item.activityAt || item.lastRecordedAt || item.startedAt
    const task = tasks.get(root.id)
    if (!at || task && (!task.endedAt || at <= task.endedAt + roomLogDelay)) continue
    let row = rows.get(root.id)
    if (!row) {
      const surface = draft.codexTurnSurface ?? root.surface
      const place = terminal.has(root.id) ? 'cli'
        : root.agent === 'claude' && (draft.claudeNextStepIds?.size || surface === 'desktop') ? 'claude'
        : root.agent === 'codex' && surface === 'desktop' && draft.sawMeta && !root.codexEntryUnconfirmed ? 'chatgpt'
        // Claude 的记录默认标成命令行，只有终端进程能证明是从那里接着做的。
        : surface === 'exec' || surface === 'cli' && root.agent !== 'claude' ? 'cli' : 'other'
      row = { agent: root.agent, session, id: root.id, place, at, runningAt: 0 }
      rows.set(root.id, row)
    }
    row.at = Math.max(row.at, at)
    // 总览三分钟后会收起执行标记。回合没有结束时，群里仍要等满十分钟。
    if (running.has(item.id) || item.openTurnStart !== undefined && !currentSessionIssues(item, now).some(issue => issue.kind === 'approval')) {
      row.runningAt = Math.max(row.runningAt, at)
    }
  }
  return [...rows.values()]
}
