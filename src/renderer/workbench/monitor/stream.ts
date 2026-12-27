import type { MonitorMessage, MonitorSession } from './model.ts'
import { outputBody } from './autoloop-messages.ts'
import { fileToolTarget, toolAction } from './parse.ts'
import { searchToolLabelParts } from '../vendor/t3code/toolActivity.ts'

export type ToolActivity = { call?: MonitorMessage; result?: MonitorMessage }
export type StreamEntry = { kind: 'message'; message: MonitorMessage; position: number } | { kind: 'tools'; id: string; ownerId?: string; items: ToolActivity[]; position: number }

/** Pair each recorded result to one preceding call in this session, never by tool name. */
export function groupStream(messages: readonly MonitorMessage[]): StreamEntry[] {
  const entries: StreamEntry[] = []
  const pending = new Map<string, ToolActivity[]>()
  const owners = new WeakMap<ToolActivity, Extract<StreamEntry, { kind: 'tools' }>>()
  let group: Extract<StreamEntry, { kind: 'tools' }> | undefined
  let ownerId: string | undefined
  for (const [position, message] of messages.entries()) {
    if (message.startsTurn) {
      ownerId = undefined
      group = undefined
    }
    if (message.role !== 'tool') {
      group = undefined
      if (outputBody(message) === '') {
        if (message.role === 'user') ownerId = undefined
        continue
      }
      ownerId = message.id
      entries.push({ kind: 'message', message, position })
      continue
    }
    if (message.kind === 'result' && message.callId) {
      const waiting = pending.get(message.callId)
      const matched = waiting?.length === 1 ? waiting.shift() : undefined
      if (matched) {
        matched.result = message
        const owner = owners.get(matched)
        if (owner) owner.position = position
        continue
      }
    }
    if (!group) { group = { kind: 'tools', id: message.id, ...(ownerId !== undefined && { ownerId }), items: [], position }; entries.push(group) }
    const item: ToolActivity = message.kind === 'result' ? { result: message } : { call: message }
    group.items.push(item)
    owners.set(item, group)
    group.position = position
    if (item.call?.callId) {
      const queue = pending.get(item.call.callId) ?? []
      queue.push(item); pending.set(item.call.callId, queue)
    }
  }
  return entries
}

/** 工具先按原始块顺序分组。显示时将同一通知折到首块，分别挂回各块的工具组。 */
function foldNotificationRows(entries: StreamEntry[]): StreamEntry[] {
  const first = new Map<number, Extract<StreamEntry, { kind: 'message' }>>()
  const owners = new Map<string, string>()
  return entries.filter(entry => {
    if (entry.kind === 'tools') {
      if (entry.ownerId !== undefined) entry.ownerId = owners.get(entry.ownerId) ?? entry.ownerId
      return true
    }
    const offset = entry.message.notificationOffset
    if (offset === undefined) return true
    const row = first.get(offset)
    if (!row) {
      first.set(offset, entry)
      return true
    }
    row.message = { ...row.message, text: row.message.text + '\n' + entry.message.text }
    owners.set(entry.message.id, row.message.id)
    return false
  })
}

/** 一组工具最近一次有动静的时间：回执可能不按调用的先后回来，也可能没记时间。都没记时是 null。 */
export function toolsAt(items: readonly ToolActivity[]): number | null {
  const recorded = items.flatMap(item => [item.call?.at, item.result?.at]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return recorded.length ? Math.max(...recorded) : null
}

/** Reading order, oldest first: log positions decide; recorded times refine only the dated positions. */
export function timelineStream(messages: readonly MonitorMessage[]): StreamEntry[] {
  const rows = foldNotificationRows(groupStream(messages)).map(entry => {
    const at = entry.kind === 'message' ? entry.message.at : toolsAt(entry.items)
    return { entry, at: Number.isFinite(at) ? at : null }
  }).sort((a, b) => a.entry.position - b.entry.position)
  const dated = rows.filter(row => row.at !== null).sort((a, b) => a.at! - b.at! || a.entry.position - b.entry.position)
  let next = 0
  return rows.map(row => row.at === null ? row.entry : dated[next++]!.entry)
}

/**
 * Which step of the current turn a tool is running, or undefined when none is.
 * The log reader keeps steps in call order, even when a result updates its event time.
 */
export function runningToolStep(session: Pick<MonitorSession, 'openTurnStart' | 'steps'> | undefined): number | undefined {
  if (session?.openTurnStart === undefined) return undefined
  const running = session.steps.findLastIndex(step => step.status === 'running')
  if (running >= 0 && running >= session.openTurnStart) return running - session.openTurnStart + 1
}

export type StreamArrival = { count: number; fadeIds: readonly string[] }
export const NO_ARRIVAL: StreamArrival = { count: 0, fadeIds: [] }
const ARRIVAL_CAP = 8

/** Identity of one rendered stream entry. */
export function streamId(entry: StreamEntry): string {
  return entry.kind === 'tools' ? entry.id : entry.message.id
}

/** Snapshot the log identities before grouping or display sorting changes their positions. */
export function streamIdentities(messages: readonly MonitorMessage[]) {
  return {
    messageIds: new Set(messages.map(message => message.id)),
    callIds: new Set(messages.flatMap(message => message.kind === 'call' && message.callId ? [message.callId] : [])),
  }
}

/**
 * Compare raw message IDs in log order, before tool pairing or display sorting can move a row.
 * Messages before the first retained record are newly revealed history. A new call can join an existing group without creating a row.
 */
export function streamArrival(messages: readonly MonitorMessage[], rowIds: ReadonlySet<string>, known: ReturnType<typeof streamIdentities> | undefined): StreamArrival {
  if (!known?.messageIds.size) return NO_ARRIVAL
  let retained = false
  let count = 0
  const fadeIds: string[] = []
  const newCalls = new Set<string>()
  for (const { id, kind, callId } of messages) {
    if (known.messageIds.has(id)) { retained = true; continue }
    if (!retained || (!rowIds.has(id) && kind !== 'call')) continue
    if (kind === 'call' && callId) {
      if (known.callIds.has(callId) || newCalls.has(callId)) continue
      newCalls.add(callId)
    }
    count++
    if (count <= ARRIVAL_CAP && rowIds.has(id)) fadeIds.push(id)
  }
  return count ? { count, fadeIds: count <= ARRIVAL_CAP ? fadeIds : [] } : NO_ARRIVAL
}

/** Short, evidence-based failure line for the closed activity group. */
export function failurePreview(text: string): string {
  const exit = /^(?:Chunk ID: [^\r\n]+\r?\n)?(?:Wall time: [^\r\n]+\r?\n)?Process exited with code (\d+)/u.exec(text)?.[1]
  const wrapperExit = /^Script failed with exit code (\d+)(?:\r?\n|$)/u.exec(text)?.[1]
  const line = text.split(/\r?\n/u).find(value => value.trim() && !/^(?:Chunk ID:|Wall time:|Process exited|Script (?:failed|completed)|Output:|\{|\})/iu.test(value.trim()))?.trim()
  return [exit === undefined && wrapperExit === undefined ? '' : `exit ${exit ?? wrapperExit}`, line ?? ''].filter(Boolean).join(' · ').slice(0, 160)
}

/** A compact name or command for a tool row without changing the stored data. */
function preview(full: string): { text: string; path: boolean; full?: string } {
  const line = full.split(/[\r\n]/u, 1)[0] ?? ''
  const text = Array.from(line).slice(0, 100).join('')
  return { text, path: false, ...(text !== full && { full }) }
}

export function toolSummary(message: MonitorMessage | undefined): { text: string; path: boolean; full?: string } {
  if (!message) return { text: '', path: false }
  try {
    const value: unknown = JSON.parse(message.text)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const fields = value as Record<string, unknown>
      if (/grep|glob|search/iu.test(message.toolName ?? '')) {
        const { query, glob, target } = searchToolLabelParts(fields)
        const label = [query ?? glob, target].filter(Boolean).join(' · ')
        if (label) return preview(label)
      }
      const action = toolAction(message.toolName ?? '')
      if (action === 'read' || action === 'edit' || action === 'write') {
        const target = fileToolTarget(action, fields)
        return target.path && /^[a-z][a-z\d+.-]*:\/\//iu.test(target.text) ? preview(target.text) : target
      }
      for (const key of ['command', 'cmd', 'file_path', 'path', 'TargetFile', 'AbsolutePath', 'url', 'uri']) {
        const value = fields[key]
        if (typeof value !== 'string') continue
        const path = ['file_path', 'path', 'TargetFile', 'AbsolutePath'].includes(key) && !/^[a-z][a-z\d+.-]*:\/\//iu.test(value.trim())
        return path ? { text: value, path } : preview(value)
      }
    }
  } catch { /* The input can be plain text. */ }
  return preview(message.text)
}
