import type { ProjectUsage, SessionUsage } from '../../../shared/project-usage.ts'
import type { MonitorAgent, MonitorSession } from './model.ts'

export type UsagePeriod = 'today' | 'week'
export interface ProjectSession { key: string; agent: MonitorAgent; tokens: number; session: MonitorSession }
export interface ProjectRow {
  key: string
  kind: 'project' | 'temporary' | 'unknown'
  path: string
  tokens: number
  agents: Partial<Record<MonitorAgent, number>>
  sessions: ProjectSession[]
  /** 已归档或较早、会话清单里没有的会话。 */
  others: { count: number; tokens: number }
}

const COPY_DIR = /^(.+\/\.agent-monitor\/copies\/[^/]+)\/([^/]+)(?:\/(.*))?$/u
const isCopyPath = (cwd: string) => COPY_DIR.test(cwd)

/** 工作树和工具的隐藏目录算在所属项目里，例如 项目/.claude/worktrees/甲 算「项目」。 */
export function projectPath(cwd: string): string {
  const copy = COPY_DIR.exec(cwd)
  if (copy) {
    const [, root, folder, rest] = copy
    if (!rest) return `${root}/${folder}`
    const sub = rest.split('/').filter(Boolean)
    const hidden = sub.findIndex(part => part.startsWith('.'))
    const kept = hidden < 0 ? sub : sub.slice(0, hidden)
    return kept.length ? `${root}/${folder}/${kept.join('/')}` : `${root}/${folder}`
  }
  const parts = cwd.split('/').filter(Boolean)
  const hidden = parts.findIndex(part => part.startsWith('.'))
  // 个人目录下的隐藏目录自己就是项目，不把整个个人目录算成一个项目。
  const keep = hidden < 0 ? parts.length : parts[0] === 'Users' && hidden <= 2 ? hidden + 1 : Math.max(1, hidden)
  return '/' + parts.slice(0, keep).join('/')
}

const temporary = (cwd: string) => /^\/(?:private\/)?(?:tmp|var)(?:\/|$)/u.test(cwd)

/** 把逐会话用量按项目归拢。子代理并到主会话。 */
export function projectRows(usage: ProjectUsage, catalog: readonly MonitorSession[], agents: readonly MonitorAgent[], period: UsagePeriod): ProjectRow[] {
  const byId = new Map(catalog.map(session => [session.id, session]))
  const antigravity = new Map(catalog.flatMap(session => {
    const id = session.agent === 'antigravity' ? /^([^:]+:).*\/brain\/([^/]+)\//u.exec(session.id) : undefined
    return id ? [[id[1]! + id[2]!, session] as const] : []
  }))
  const owner = (item: SessionUsage) => {
    const own = item.agent === 'antigravity' ? antigravity.get(item.id) : byId.get(item.id)
    let session = own
    for (const seen = new Set<string>(); session?.parentId && !seen.has(session.id);) {
      seen.add(session.id)
      const parent = byId.get(session.parentId)
      if (!parent) break
      session = parent
    }
    return { session, child: session !== own }
  }
  const usageCwd = new Map<string, string>()
  const byFolder = new Map<string, string | null>()
  const registerProject = (raw: string | undefined) => {
    if (!raw || temporary(raw) || isCopyPath(raw)) return
    const path = projectPath(raw)
    const folder = path.split('/').filter(Boolean).at(-1)
    if (!folder) return
    const prior = byFolder.get(folder)
    if (prior === undefined) byFolder.set(folder, path)
    else if (prior !== path) byFolder.set(folder, null)
  }
  for (const item of usage.sessions) {
    registerProject(item.cwd)
    const own = item.agent === 'antigravity' ? antigravity.get(item.id) : byId.get(item.id)
    if (own && item.cwd) usageCwd.set(own.id, item.cwd)
  }
  for (const session of catalog) registerProject(session.cwd)
  const rows = new Map<string, ProjectRow>()
  for (const item of usage.sessions) {
    const tokens = item[period]
    if (!tokens || !agents.includes(item.agent)) continue
    const { session, child } = owner(item)
    const mappedSessionCwd = session && usageCwd.get(session.id)
    const sessionCwd = session?.cwd
      ? (isCopyPath(session.cwd) && mappedSessionCwd && !isCopyPath(mappedSessionCwd) ? mappedSessionCwd : session.cwd)
      : mappedSessionCwd
    // 子代理可能在临时目录里干活，用量跟着主会话的项目走；主会话目录仍在副本里时，优先采用已还原的原项目目录。
    const preferParent = child && sessionCwd && (!isCopyPath(sessionCwd) || !item.cwd || isCopyPath(item.cwd) || temporary(item.cwd))
    const cwd = (preferParent ? sessionCwd : '') || item.cwd || sessionCwd || ''
    const kind = !cwd ? 'unknown' : temporary(cwd) ? 'temporary' : 'project'
    const copy = kind === 'project' ? COPY_DIR.exec(cwd) : null
    const path = kind !== 'project' ? '' : (copy && byFolder.get(copy[2]!)) || projectPath(cwd)
    const key = kind + ':' + path
    let row = rows.get(key)
    if (!row) rows.set(key, row = { key, kind, path, tokens: 0, agents: {}, sessions: [], others: { count: 0, tokens: 0 } })
    row.tokens += tokens
    row.agents[item.agent] = (row.agents[item.agent] ?? 0) + tokens
    const existing = session && row.sessions.find(other => other.key === session.id)
    if (existing) existing.tokens += tokens
    else if (session) row.sessions.push({ key: session.id, agent: session.agent, tokens, session })
    else { row.others.count++; row.others.tokens += tokens }
  }
  for (const row of rows.values()) row.sessions.sort((a, b) => b.tokens - a.tokens)
  return [...rows.values()].sort((a, b) => b.tokens - a.tokens)
}

/** 项目显示最后一级目录名；重名时带上一级。 */
export function projectNames(rows: readonly ProjectRow[]): ReadonlyMap<string, string> {
  const tail = (path: string, n: number) => path.split('/').filter(Boolean).slice(-n).join('/')
  const counts = new Map<string, number>()
  for (const row of rows) if (row.kind === 'project') counts.set(tail(row.path, 1), (counts.get(tail(row.path, 1)) ?? 0) + 1)
  return new Map(rows.filter(row => row.kind === 'project').map(row => [row.key, tail(row.path, counts.get(tail(row.path, 1))! > 1 ? 2 : 1)]))
}
