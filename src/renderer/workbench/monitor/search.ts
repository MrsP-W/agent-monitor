import type { MonitorMessage, MonitorSession } from './model.ts'
import { safeToolText } from './tool-text.ts'
export type SearchHit = { session: MonitorSession; kind: 'session' | 'step' | 'file' | 'message'; key: string; text: string; at?: number; messageId?: string; tool?: boolean }
/** Search only data already loaded into the local renderer; no extra log is read. 返回全部命中，要显示的由 {@link shownHits} 挑。 */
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
  return results.sort((a, b) => a.priority - b.priority || (b.item.at ?? b.item.session.startedAt) - (a.item.at ?? a.item.session.startedAt)).map(result => result.item)
}

const SHOWN_HITS = 30
/** 会话和回复各先留这么多条，命令和文件再多也挤不掉它们。 */
const KEPT_HITS = 10

/** 挑出要显示的命中：会话、回复和其余的各留名额，没用完的按原来的次序让给别的。 */
export function shownHits(hits: readonly SearchHit[]): SearchHit[] {
  const kindOf = (hit: SearchHit) => hit.kind === 'session' ? 'session' : hit.kind === 'message' && !hit.tool ? 'reply' : 'other'
  const kept = new Set((['session', 'reply', 'other'] as const).flatMap(kind => hits.filter(hit => kindOf(hit) === kind).slice(0, KEPT_HITS)))
  for (const hit of hits) {
    if (kept.size >= SHOWN_HITS) break
    kept.add(hit)
  }
  return hits.filter(hit => kept.has(hit))
}

/** 工具的输入存成 JSON。给人看时只留里面的值，不带括号、字段名和转义；太长被截断、读不成 JSON 的照原文写。密钥先去掉再拆，拆完字段名没了就认不出来。 */
function readable(raw: string): string {
  const text = safeToolText(raw, Infinity)
  let value: unknown = text
  if (/^\s*[[{]/u.test(text)) try { value = JSON.parse(text) } catch { /* 照原文写。 */ }
  const words: string[] = []
  const collect = (item: unknown): void => {
    if (typeof item === 'object' && item !== null) Object.values(item).forEach(collect)
    else if (item !== null && item !== '') words.push(String(item))
  }
  collect(value)
  return safeToolText(words.join(' · ').replace(/\s+/gu, ' ').trim(), Infinity)
}

/** 命中处前面留几个字，整段一共写几个字。 */
const SNIPPET_BEFORE = 28, SNIPPET_LENGTH = 110

/** 结果里显示的一小段：命中的字和它前后的内容，截掉的地方写省略号。正文里没有（命中的是工具名或目录）就从头写，不标。 */
export function searchSnippet(text: string, query: string): readonly [before: string, match: string, after: string] {
  const plain = readable(text), needle = query.trim(), at = plain.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase())
  const from = Math.max(0, at - SNIPPET_BEFORE), end = at < 0 ? 0 : at + needle.length, to = Math.max(end, from + SNIPPET_LENGTH)
  const tail = plain.slice(end, to) + (to < plain.length ? '…' : '')
  return at < 0 ? [tail, '', ''] : [(from ? '…' : '') + plain.slice(from, at), plain.slice(at, end), tail]
}
