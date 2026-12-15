import type { MonitorMessage, MonitorSession } from './model.ts'
export type SearchHit = { session: MonitorSession; kind: 'session' | 'step' | 'file' | 'message'; key: string; text: string; at?: number; messageId?: string; tool?: boolean }
/** Search only data already loaded into the local renderer; no extra log is read. */
export function searchMonitor(sessions: readonly MonitorSession[], loaded: Readonly<Record<string, readonly MonitorMessage[]>>, query: string): SearchHit[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return []
  const hit = (value: string) => value.toLocaleLowerCase().includes(needle)
  const results: { item: SearchHit; priority: number }[] = []
  for (const session of sessions) {
    if ([session.title, session.cwd, session.prompt].some(hit)) results.push({ priority: 3, item: { session, kind: 'session', key: session.id, text: session.title || session.prompt } })
    for (const file of session.files) if (hit(file.path)) results.push({ priority: 0, item: { session, kind: 'file', key: file.path, text: file.path } })
    for (const message of loaded[session.id] ?? []) if ((message.role === 'assistant' || message.role === 'tool') && (hit(message.text) || hit(message.toolName ?? ''))) results.push({ priority: 1, item: { session, kind: 'message', key: message.id, text: message.text, ...(message.at !== null ? { at: message.at } : {}), messageId: message.id, ...(message.role === 'tool' ? { tool: true } : {}) } })
    const latest = new Map<string, typeof session.steps[number]>()
    for (const step of session.steps) if (hit(step.label)) {
      const key = `${step.action}\u0000${step.label}`
      if (!latest.has(key) || latest.get(key)!.at <= step.at) latest.set(key, step)
    }
    for (const step of latest.values()) results.push({ priority: step.action === 'command' ? 0 : 2, item: { session, kind: 'step', key: step.id, text: step.label, at: step.at } })
  }
  return results.sort((a, b) => a.priority - b.priority || (b.item.at ?? b.item.session.startedAt) - (a.item.at ?? a.item.session.startedAt)).slice(0, 30).map(result => result.item)
}
