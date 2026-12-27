import { ACTIVITY_SLOT_MS, RECENT_MS, groupRecentEvents, activitySlots, isProcessErrorStep, recentTotals, recentWindowStart, terminalErrorStepIds, type RecordedEvent } from './events.ts'
import type { MonitorAgent, MonitorSession } from './model.ts'

type Summary = ReturnType<typeof recentTotals> & { paths: Set<string> }
type Groups = ReturnType<typeof groupRecentEvents>
const GROUP_LIMIT = 40
const DETAIL_LIMIT = 30

// 同一毫秒里，活动图保留日志顺序，事件栏则把后写的组放在前面。
function project(session: MonitorSession) {
  const timed = session.steps.filter(step => step.at > 0 && Number.isFinite(step.at)).map(step => ({ session, step }))
    .sort((a, b) => b.step.at - a.step.at)
  const recorded = timed.some(item => item.step.atRecorded === false) ? timed.filter(item => item.step.atRecorded !== false) : timed
  let groupStart = -1, start = -1, end = -1, groups: Groups | undefined
  let summary: Summary
  return {
    recorded,
    groups() { return groups ??= groupRecentEvents(timed.slice(groupStart), GROUP_LIMIT) },
    list(now: number) {
      const timedFirst = through(timed, now)
      const first = through(recorded, now), after = through(recorded, recentWindowStart(now))
      if (groupStart !== timedFirst) {
        groups = undefined
        groupStart = timedFirst
      }
      if (start !== first || end !== after) {
        const paths = new Set<string>()
        summary = { ...recentTotals(recorded.slice(first, after), now, paths), paths }
        start = first
        end = after
      }
      const arrival = Math.min(
        timedFirst ? timed[timedFirst - 1]!.step.at : Infinity,
        first ? recorded[first - 1]!.step.at : Infinity,
      )
      const expiry = after > first ? recorded[after - 1]!.step.at + RECENT_MS : Infinity
      return { latest: timed[timedFirst]?.step.at, summary, next: Math.min(arrival, expiry) }
    },
  }
}

function through(events: readonly RecordedEvent[], now: number) {
  let low = 0, high = events.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (events[mid]!.step.at > now) low = mid + 1
    else high = mid
  }
  return low
}

// 快照复用未变的会话对象；替换或移除会话后，两处共用的排序和分组一起释放。
const views = new WeakMap<MonitorSession, ReturnType<typeof project>>()
function view(session: MonitorSession) {
  let result = views.get(session)
  if (!result) views.set(session, result = project(session))
  return result
}

// 各会话内已经有序，排不到前面的整段都不用合并。
function include<T>(rows: T[], items: readonly T[], start: number, end: number, limit: number, at: (row: T) => number) {
  let pos = 0
  for (let i = start; i < end; i++) {
    const item = items[i]!, time = at(item)
    if (rows.length === limit && time <= at(rows[limit - 1]!)) return
    while (pos < rows.length && time <= at(rows[pos]!)) pos++
    rows.splice(pos++, 0, item)
    if (rows.length > limit) rows.pop()
  }
}
const groupTime = (group: Groups[number]) => group.records[0].step.at
const time = (event: RecordedEvent) => event.step.at

export function createEventList() {
  let visible: Groups = []
  const paths = new Map<string, number>()
  const previous = new Map<MonitorSession, Summary>()
  function adjust(files: Set<string>, delta: number) {
    for (const file of files) {
      const n = (paths.get(file) ?? 0) + delta
      if (n) paths.set(file, n)
      else paths.delete(file)
    }
  }
  return (sessions: readonly MonitorSession[], now: number) => {
    const shown = new Set(sessions)
    for (const [session, summary] of previous) if (!shown.has(session)) {
      adjust(summary.paths, -1)
      previous.delete(session)
    }
    // 每个有记录的会话至少占一组。最新一步都排不到前 40 的会话，无需展开分组。
    const candidates: { index: number; at: number }[] = []
    let steps = 0, errors = 0, next = Infinity
    for (let i = sessions.length - 1; i >= 0; i--) {
      const session = sessions[i]!, part = view(session).list(now)
      if (part.latest !== undefined && (candidates.length < GROUP_LIMIT || part.latest > candidates[GROUP_LIMIT - 1]!.at)) {
        let pos = candidates.length
        while (pos && candidates[pos - 1]!.at < part.latest) pos--
        candidates.splice(pos, 0, { index: i, at: part.latest })
        if (candidates.length > GROUP_LIMIT) candidates.pop()
      }
      const old = previous.get(session)
      if (old !== part.summary) {
        if (old) adjust(old.paths, -1)
        adjust(part.summary.paths, 1)
        previous.set(session, part.summary)
      }
      next = Math.min(next, part.next)
      steps += part.summary.steps
      errors += part.summary.errors
    }
    const groups: Groups = []
    for (const { index } of candidates.sort((a, b) => b.index - a.index)) {
      const items = view(sessions[index]!).groups()
      include(groups, items, 0, items.length, GROUP_LIMIT, groupTime)
    }
    if (groups.length !== visible.length || groups.some((group, i) => group !== visible[i])) visible = groups
    return { groups: visible, next, totals: { steps, errors, files: paths.size } }
  }
}

type Range = { start: number; end: number }

// 只记当前筛选内的会话。时间向前走或回拨时，按格子的绝对时刻增减，先前交给界面的格子不再修改。
export function createEventActivity() {
  let previous = new Map<MonitorSession, Range>()
  const slots = new Map<number, Map<MonitorAgent, { steps: number; errors: number }>>()
  function change(session: MonitorSession, { start, end }: Range, delta: number) {
    const events = view(session).recorded
    const terminalIds = terminalErrorStepIds(session)
    for (let i = start; i < end; i++) {
      const step = events[i]!.step, at = Math.floor(step.at / ACTIVITY_SLOT_MS) * ACTIVITY_SLOT_MS
      let slot = slots.get(at)
      if (!slot) slots.set(at, slot = new Map())
      let value = slot.get(session.agent)
      if (!value) slot.set(session.agent, value = { steps: 0, errors: 0 })
      value.steps += delta
      if (isProcessErrorStep(session, step, terminalIds)) value.errors += delta
      if (!value.steps) slot.delete(session.agent)
      if (!slot.size) slots.delete(at)
    }
  }
  return (catalog: readonly MonitorSession[], shown: ReadonlySet<string>, filter: MonitorAgent | 'all',
    order: readonly MonitorAgent[], now: number) => {
    const recent: RecordedEvent[] = [], fresh: RecordedEvent[] = []
    const last: Partial<Record<MonitorAgent, number>> = {}
    let next = Infinity, count = 0
    const current = new Map<MonitorSession, Range>()
    const from = recentWindowStart(now)
    for (const session of catalog) {
      const { agent } = session, events = view(session).recorded
      const start = through(events, now), latest = events[start]
      if (latest) last[agent] = Math.max(last[agent] ?? 0, latest.step.at)
      // 被筛选挡住的记录也进已见基线，切换回来才不会误报成新记录。
      for (let i = start; i < events.length && now - events[i]!.step.at < 60_000; i++) fresh.push(events[i]!)
      if (filter !== 'all' && agent !== filter) continue
      if (start) next = Math.min(next, events[start - 1]!.step.at)
      const end = through(events, from)
      if (start === end) continue
      next = Math.min(next, events[end - 1]!.step.at + RECENT_MS)
      if (shown.has(session.id)) {
        count += end - start
        include(recent, events, start, end, DETAIL_LIMIT, time)
      }
      const old = previous.get(session)
      if (old && old.start === start && old.end === end) current.set(session, old)
      else {
        const range = { start, end }
        change(session, range, 1)
        current.set(session, range)
      }
    }
    for (const [session, range] of previous) if (current.get(session) !== range) change(session, range, -1)
    previous = current
    const activity = activitySlots(order, now)
    const addSlotValues = (target: typeof activity[number], values: Map<MonitorAgent, { steps: number; errors: number }> | undefined) => {
      if (!values) return
      order.forEach((agent, i) => {
        const part = values.get(agent)
        if (part) { target.counts[i] = (target.counts[i] ?? 0) + part.steps; target.errors += part.errors }
      })
    }
    // 窗口前端不足半分钟的部分并入最早一格，确保事件栏与活动图在任意时刻总数完全一致。
    if (activity[0]) addSlotValues(activity[0], slots.get(activity[0].at - ACTIVITY_SLOT_MS))
    for (const slot of activity) addSlotValues(slot, slots.get(slot.at))
    if (current.size) next = Math.min(next, activity[0]!.at + RECENT_MS)
    fresh.sort((a, b) => b.step.at - a.step.at)
    return { activity, recent, fresh, count, next, last }
  }
}
