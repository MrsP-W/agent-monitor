import { recordId } from '../../../shared/chat-decision.ts'
import { humanText } from './fold.ts'
import { isInternal } from './prompt-tags.ts'
import type { MonitorBridge, MonitorMessage } from './model.ts'
import { DirectoryHistory, firstCwd, type SourceDirectories } from './source-cwd.ts'
import { MiddleScan } from './tail.ts'

export function antigravityUserInput(row: Record<string, unknown>) {
  const source = typeof row.source === 'string' ? row.source.toUpperCase() : ''
  const type = typeof row.type === 'string' ? row.type.toUpperCase() : ''
  if (source === 'MODEL') return type === 'USER_INPUT'
  if (!source) return type === 'USER' || type === 'USER_INPUT'
  return (source === 'USER' || source.startsWith('USER_')) && (type === '' || type === 'USER' || type === 'USER_INPUT')
}

function hiddenAntigravityUser(text: string) {
  return isInternal(text) || (text.trimStart().startsWith('<') && !humanText(text, 'antigravity').trim())
}

/** 扫描和对话板块使用相同的消息来源、正文块和时间。 */
export function antigravityChatMessage(row: Record<string, unknown>, identity: string, offset: number, at: number | null,
  hiddenUser = hiddenAntigravityUser): MonitorMessage | undefined {
  const type = typeof row.type === 'string' ? row.type.toUpperCase() : ''
  const user = row.source === 'USER' || row.source === 'USER_EXPLICIT' || !row.source
  const role = (user && ['', 'USER', 'USER_INPUT'].includes(type)) || (row.source === 'MODEL' && type === 'USER_INPUT')
    ? 'user' : row.source === 'MODEL' && ['ASSISTANT', 'MESSAGE', 'PLANNER_RESPONSE'].includes(type) ? 'assistant' : undefined
  const calls = row.tool_calls ?? row.toolCalls
  if (!role || (type !== 'PLANNER_RESPONSE' && Array.isArray(calls) && calls.length)) return undefined
  const text = typeof row.content === 'string' ? row.content : Array.isArray(row.content)
    ? row.content.flatMap(part => part && typeof part.text === 'string'
      && (!part.type || ['text', 'input_text', 'output_text'].includes(part.type)) ? [part.text] : []).filter(Boolean).join('\n') : ''
  if (!text.trim() || (role === 'user' ? hiddenUser(text) : isInternal(text))) return undefined
  return { id: recordId(identity, offset, role), role, text, at }
}

export function antigravityCwd(row: Record<string, unknown>): string | undefined {
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata as Record<string, unknown> : undefined
  let hasCwd = false
  for (const fields of [row, metadata]) {
    if (!fields) continue
    for (const cwd of [fields.cwd, fields.working_directory, fields.workingDirectory]) {
      if (typeof cwd === 'string' && cwd.startsWith('/')) return cwd
      if (cwd !== undefined) hasCwd = true
    }
  }
  return hasCwd ? '' : undefined
}

function antigravityTime(row: Record<string, unknown>) {
  const time = row.created_at ?? row.timestamp
  const ms = typeof time === 'string' ? Date.parse(time) : time
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : null
}

function antigravityCallId(call: {id?: unknown; call_id?: unknown} | null | undefined): string | undefined {
  if (typeof call?.id === 'string' && call.id) return call.id
  if (typeof call?.call_id === 'string' && call.call_id) return call.call_id
}

export function antigravityToolIds(key: string, index: number, call: Record<string, unknown>) {
  const id = `${key}:tool:${index}`
  return {id, callId: antigravityCallId(call) ?? id}
}

/** 同一步骤的状态更新和重放共用首次记录的位置。 */
export class AntigravitySteps {
  private readonly first = new Map<string, {offset: number; at: number | null; cwd: string; key: string; step: number | undefined}>()
  private latestUser = -1
  private readonly untimedUsers = new Set<number>()
  private readonly firstPrintInput = new Map<number, number>()
  private readonly scan = new MiddleScan(0)
  private readonly directories = new DirectoryHistory()
  private continuing = false

  constructor(private readonly printDispatchTimes?: readonly number[]) {}

  get nonInteractive() {
    return this.printDispatchTimes?.some(at => this.firstPrintInput.get(at) === this.latestUser) ?? false
  }

  get readingPrefix() { return this.continuing }

  cwdBeforeTail(offset: number) {
    return offset <= this.scan.position ? this.directories.before(offset) : ''
  }

  private index(row: Record<string, unknown>, offset: number, cwd: string, evidence?: string) {
    const origin = this.origin(row, offset, cwd, evidence)
    if (!this.printDispatchTimes?.length) return origin
    const start = origin?.offset ?? offset
    // 缺口后仍推进最近输入；同一步稍后才补时间时，绑定到原始位置。
    if (this.untimedUsers.has(start) || antigravityChatMessage(row, '', start, null)?.role === 'user') {
      this.latestUser = Math.max(this.latestUser, start)
      const at = origin?.at ?? antigravityTime(row)
      if (at === null) this.untimedUsers.add(start)
      else {
        this.untimedUsers.delete(start)
        for (const sent of this.printDispatchTimes) {
          if (at >= sent - 1000 && at < sent + 10_000 && start < (this.firstPrintInput.get(sent) ?? Infinity)) {
            this.firstPrintInput.set(sent, start)
          }
        }
      }
    }
    return origin
  }

  observe(sources: SourceDirectories, row: Record<string, unknown>, offset: number) {
    sources.observe(antigravityCwd(row))
    const origin = this.index(row, offset, sources.record, sources.explicit)
    sources.record = origin?.cwd ?? ''
    if (!sources.record) sources.explicit = ''
    if (origin && this.first.has(origin.key)) sources.message(origin.key, origin.offset)
    return origin
  }

  private origin(row: Record<string, unknown>, offset: number, cwd: string, evidence = antigravityCwd(row)) {
    const at = antigravityTime(row)
    const step = typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index) ? row.step_index : undefined
    const key = step === undefined ? 'byte:' + offset : 'step:' + step
    const keys = step === undefined ? [] : [key]
    const calls = row.tool_calls ?? row.toolCalls
    if (Array.isArray(calls)) for (const call of calls) {
      const id = antigravityCallId(call)
      if (id) keys.push('call:' + id)
    }
    const entry = {offset, at, cwd, step, key}
    if (!keys.length) return entry
    const origins = keys.map(id => this.first.get(id))
    const first = origins.reduce((oldest, item) => item && (!oldest || item.offset < oldest.offset) ? item : oldest, undefined)
    if (Math.min(first?.offset ?? offset, offset) >= this.scan.verifiedBefore) return
    const origin = first && first.offset <= offset ? first : entry
    origin.cwd = firstCwd(origin.cwd, evidence)
    // 同一记录拼入其他来源的调用时，整组题目没有可共同授权的目录。
    if (origins.some(item => item && item.cwd !== origin.cwd) || (first && first.key !== key && cwd !== first.cwd
      && keys.some((id, i) => id.startsWith('call:') && !origins[i]))) origin.cwd = ''
    origin.at ??= at
    this.first.set(origin.key, origin)
    for (const id of keys) this.first.set(id, origin)
    return origin
  }

  /** 跳读前只为省略的记录建立步骤索引，正文仍取自可见窗口。 */
  async indexBefore(bridge: Pick<MonitorBridge, 'read'>, path: string, end: number, tail: { size: number; version: string }) {
    const status = await this.scan.read(bridge, path, end, tail, (line, offset) => {
      let row
      try { row = JSON.parse(line) } catch { return }
      if (!row || typeof row !== 'object') return
      const evidence = antigravityCwd(row)
      if (evidence !== undefined) this.directories.add(offset, evidence)
      this.index(row, offset, this.directories.before(offset + 1), evidence)
    }, this.continuing, offset => this.directories.add(offset, ''))
    this.continuing = status === 'limited' || status === 'pending'
    return status
  }
}
