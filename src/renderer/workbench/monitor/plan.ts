import type { MonitorAgent, MonitorPlanItem } from './model.ts'

export const CLAUDE_UPDATE_PLAN = 'mcp__ccd_turn__update_plan'
export const CLAUDE_WRAP_UP = 'mcp__ccd_turn__wrap_up'

const PLAN_MAX_ITEMS = 12
const PLAN_MAX_TEXT = 200
const PLAN_OP_CAP = 500
const PLAN_OP_TAIL_KEEP = 50
const PLAN_ID_CAP = 5000
const OWNER_PREFIX = /^(codex|antigravity|gemini|claude\s+code)\s*[:：]\s*/iu

type PlanStatus = MonitorPlanItem['status']

type PlanOp =
  | {
      readonly kind: 'update'
      readonly id: string
      readonly offset: number
      readonly at: number
      readonly items?: readonly MonitorPlanItem[]
      readonly advance?: true
      readonly done?: readonly number[]
      readonly start?: number
    }
  | {
      readonly kind: 'wrap_up'
      readonly id: string
      readonly offset: number
      readonly at: number
    }

/** 增量维护的拆活清单状态，保留操作记录以便在 tool_result 失败或日志缺口时精确回退。 */
export interface ClaudePlanState {
  ops: PlanOp[]
  seenIds: Set<string>
  failedIds: Set<string>
  items?: readonly MonitorPlanItem[] | undefined
  at?: number | undefined
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function timeOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? value : 0
  if (typeof value !== 'string' || value === '') return 0
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) || parsed <= 0 ? 0 : parsed
}

function trimOldest(set: Set<string>, cap: number): void {
  while (set.size > cap) {
    const oldest = set.keys().next()
    if (oldest.done) break
    set.delete(oldest.value)
  }
}

function isPlanStatus(value: unknown): value is PlanStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed'
}

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function parseOwnerAndText(raw: string): { owner: MonitorAgent; text: string } | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const match = OWNER_PREFIX.exec(trimmed)
  if (!match) return { owner: 'claude', text: trimmed.slice(0, PLAN_MAX_TEXT) }
  const tag = match[1]!.toLowerCase()
  const owner: MonitorAgent = tag === 'codex'
    ? 'codex'
    : tag === 'antigravity' || tag === 'gemini'
      ? 'antigravity'
      : 'claude'
  const body = trimmed.slice(match[0].length).trim()
  if (!body) return undefined
  return { owner, text: body.slice(0, PLAN_MAX_TEXT) }
}

function parseItems(raw: unknown): readonly MonitorPlanItem[] | undefined {
  let parsed = raw
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { return undefined }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined
  const items: MonitorPlanItem[] = []
  for (const entry of parsed) {
    const item = recordOf(entry)
    if (!item || typeof item.content !== 'string' || !isPlanStatus(item.status)) return undefined
    const parsedText = parseOwnerAndText(item.content)
    if (!parsedText) return undefined
    if (items.length < PLAN_MAX_ITEMS) {
      items.push({ text: parsedText.text, owner: parsedText.owner, status: item.status })
    }
  }
  return items
}

function parseUpdatePlan(input: unknown, id: string, offset: number, at: number): PlanOp | undefined {
  const body = recordOf(input)
  if (!body) return undefined

  let items: readonly MonitorPlanItem[] | undefined
  if (body.items !== undefined) {
    items = parseItems(body.items)
    if (!items) return undefined
  }

  let advance: true | undefined
  if (body.advance !== undefined) {
    if (typeof body.advance !== 'boolean') return undefined
    if (body.advance) advance = true
  }

  let done: number[] | undefined
  if (body.done !== undefined) {
    if (!Array.isArray(body.done)) return undefined
    const indices: number[] = []
    for (const entry of body.done) {
      const index = parsePositiveInt(entry)
      if (index === undefined) return undefined
      indices.push(index)
    }
    if (indices.length > 0) done = indices
  }

  let start: number | undefined
  if (body.start !== undefined) {
    start = parsePositiveInt(body.start)
    if (start === undefined) return undefined
  }

  if (!items && !advance && !done && start === undefined) return undefined
  return {
    kind: 'update',
    id,
    offset,
    at,
    ...(items && { items }),
    ...(advance && { advance }),
    ...(done && { done }),
    ...(start !== undefined && { start }),
  }
}

function createClaudePlanState(): ClaudePlanState {
  return { ops: [], seenIds: new Set(), failedIds: new Set() }
}

function compactPlanOps(state: ClaudePlanState): void {
  if (state.ops.length <= PLAN_OP_CAP) return
  // 较早的操作合成一份清单；留出尾部给尚未到达的失败回执回退。位置取最早的一条，日志缺口落在其中时整份作废。
  const early = state.ops.slice(0, -PLAN_OP_TAIL_KEEP)
  const { items, at } = replay(early, state.failedIds)
  const first = early[0]!
  state.ops = [...(items ? [{ kind: 'update' as const, id: `merged:${first.id}`, offset: first.offset, at: at ?? 0, items }] : []), ...state.ops.slice(-PLAN_OP_TAIL_KEEP)]
}

/** 依次重放操作。做完的步骤记下第一次做完的时间，后面再更新清单也不变。 */
function replay(ops: readonly PlanOp[], failedIds: ReadonlySet<string>): { items: MonitorPlanItem[] | undefined; at: number | undefined } {
  let items: MonitorPlanItem[] | undefined
  let at: number | undefined

  for (const op of ops) {
    if (failedIds.has(op.id)) continue
    const finish = (item: MonitorPlanItem): MonitorPlanItem => item.status === 'completed' ? item : { ...item, status: 'completed', ...(op.at > 0 && { doneAt: op.at }) }
    if (op.kind === 'wrap_up') {
      if (!items) continue
      items = items.map(finish)
      if (op.at > 0) at = op.at
      continue
    }
    if (op.items) {
      const before = items
      items = op.items.map(item => {
        if (item.status !== 'completed' || item.doneAt !== undefined) return { ...item }
        const doneAt = before?.find(old => old.text === item.text && old.owner === item.owner && old.status === 'completed')?.doneAt ?? op.at
        return { ...item, ...(doneAt > 0 && { doneAt }) }
      })
    } else if (!items) {
      // 只看到增量更新而没看到前面的整份 items 时，不猜测清单内容。
      continue
    }

    const next = op.items ? items : items.map(item => ({ ...item }))
    let lastInProgress = -1
    if (op.advance) {
      for (let i = 0; i < next.length; i++) {
        if (next[i]!.status === 'in_progress') {
          lastInProgress = i
          next[i] = finish(next[i]!)
        }
      }
    }
    if (op.done) {
      for (const number of op.done) {
        const index = number - 1
        if (index >= 0 && index < next.length) {
          next[index] = finish(next[index]!)
        }
      }
    }
    if (op.start !== undefined) {
      const index = op.start - 1
      if (index >= 0 && index < next.length) {
        const { doneAt: _, ...open } = next[index]!
        next[index] = { ...open, status: 'in_progress' }
      }
    } else if (op.advance) {
      for (let i = lastInProgress + 1; i < next.length; i++) {
        if (next[i]!.status === 'pending') {
          next[i] = { ...next[i]!, status: 'in_progress' }
          break
        }
      }
    }
    items = next
    if (op.at > 0) at = op.at
  }

  return { items, at: items ? at : undefined }
}

function recomputePlan(state: ClaudePlanState): void {
  Object.assign(state, replay(state.ops, state.failedIds))
}

/** 丢弃日志缺口之前（含缺口位置）的清单记录，保留缺口之后重新建立的清单。 */
export function clearClaudePlanBefore(state: ClaudePlanState | undefined, gap: number): void {
  if (!state || gap < 0) return
  const kept = state.ops.filter(op => op.offset > gap)
  if (kept.length === state.ops.length) return
  state.ops = kept
  recomputePlan(state)
}

/** 观察单条 Claude 主对话日志记录，更新拆活清单与失败回退状态。 */
export function observeClaudePlan(
  holder: { claudePlan?: ClaudePlanState },
  value: Record<string, unknown>,
  offset: number,
): void {
  const message = recordOf(value.message)
  const content = message?.content
  if (!Array.isArray(content)) return

  if (value.type === 'user') {
    const state = holder.claudePlan
    if (!state || state.ops.length === 0) return
    let changed = false
    for (const item of content) {
      const block = recordOf(item)
      if (!block || block.type !== 'tool_result' || block.is_error !== true) continue
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
      if (!id || state.failedIds.has(id)) continue
      if (!state.ops.some(op => op.id === id)) continue
      state.failedIds.add(id)
      trimOldest(state.failedIds, PLAN_ID_CAP)
      changed = true
    }
    if (changed) recomputePlan(state)
    return
  }

  if (value.type !== 'assistant') return

  let at: number | undefined
  let changed = false
  for (const [index, item] of content.entries()) {
    const block = recordOf(item)
    if (!block || block.type !== 'tool_use') continue
    if (block.name !== CLAUDE_UPDATE_PLAN && block.name !== CLAUDE_WRAP_UP) continue

    const id = typeof block.id === 'string' && block.id ? block.id : `byte:${offset}:${index}`
    if (block.name === CLAUDE_WRAP_UP) {
      const state = holder.claudePlan
      // 尚未见过任何 update_plan 时，wrap_up 不产生清单。
      if (!state || state.ops.length === 0 || state.seenIds.has(id)) continue
      at ??= timeOf(value.timestamp ?? value.time ?? value.created_at ?? recordOf(value.payload)?.timestamp)
      state.seenIds.add(id)
      trimOldest(state.seenIds, PLAN_ID_CAP)
      state.ops.push({ kind: 'wrap_up', id, offset, at })
      changed = true
      continue
    }

    const existing = holder.claudePlan
    if (existing?.seenIds.has(id)) continue
    at ??= timeOf(value.timestamp ?? value.time ?? value.created_at ?? recordOf(value.payload)?.timestamp)
    const op = parseUpdatePlan(block.input, id, offset, at)
    if (!op) continue
    const state = existing ?? (holder.claudePlan = createClaudePlanState())
    state.seenIds.add(id)
    trimOldest(state.seenIds, PLAN_ID_CAP)
    state.ops.push(op)
    changed = true
  }

  if (changed && holder.claudePlan) {
    compactPlanOps(holder.claudePlan)
    recomputePlan(holder.claudePlan)
  }
}
