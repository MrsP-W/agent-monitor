import { newerSession, questionOptions, sessionDecisionExpired } from '../../../shared/chat-decision.ts'
import { stoppedReasonText, type StoppedInfo } from '../../../shared/failure-text.ts'
import { maxStreams } from '../../../shared/log-slice.ts'
import { nativeLabels, type NativeDecision } from '../../../shared/native-decision.ts'
import { compareLatestOrder, compareWaitingOrder } from '../../../shared/waiting-order.ts'
import { currentSessionIssues } from './model.ts'
import type { ChatTask } from '../../../shared/chat.ts'
import type { MonitorAttention, MonitorConversation, MonitorMessage, MonitorSession } from './model.ts'
import { decisionMessage, matchingAutoloopCards, parseAutoloopAsks, waitingQuestion } from './autoloop-messages.ts'
import { isInteractiveMainSession, latestInteractiveSessions, stoppedFailure } from './finished.ts'
import { streamId, timelineStream, toolsAt } from './stream.ts'
import { failurePoint, isDismissed } from './dismissed.ts'

const at = (s: MonitorSession) => s.lastRecordedAt ?? s.steps.at(-1)?.at ?? s.startedAt

/** 对话栏留着多久以内有动静的会话。 */
export const RECENT_CHAT_MS = 30 * 60_000
/** 给三家各自最新的和正在看的那个留出位置。 */
export const MAX_SHOWN = maxStreams - 4
const OLDER_SHOWN = 3
/** 半小时内没人说话时，多读几个再挑最近说过话的：最近有动静的那个可能只有工具记录。 */
const FALLBACK_READ = 3

type ChatSource = 'all' | MonitorSession['agent']
/** 可以进对话栏的会话，新的在前。子 Agent 的过程算在派它的会话里，不单独列。只随会话清单变，单独算是为了不在每次重画时重排。 */
export function chatSessions(sessions: readonly MonitorSession[], agent: ChatSource) {
  const own = sessions.filter(session => agent === 'all' || session.agent === agent), main = own.filter(isMainSession)
  return (main.length ? main : own).sort((a, b) => at(b) - at(a))
}

/**
 * 对话栏要读哪些会话的正文：最近半小时有动静的；不够时补到最近的几个。
 * 单独看一家时，另外带上它更早的几个。newest 来自 chatSessions。
 */
export function shownSessions(newest: readonly MonitorSession[], now: number, agent: ChatSource) {
  const cut = newest.findIndex(session => now - at(session) >= RECENT_CHAT_MS), recent = cut < 0 ? newest.length : cut
  return newest.slice(0, Math.min(MAX_SHOWN, agent !== 'all' ? recent + OLDER_SHOWN : Math.max(FALLBACK_READ, recent)))
}

/** 最近半小时有动静、因为放不下而没列进对话栏的会话有几个。 */
export function unlistedSessions(newest: readonly MonitorSession[], now: number, shown: readonly string[]) {
  return newest.filter(session => now - at(session) < RECENT_CHAT_MS && !shown.includes(session.id)).length
}

/**
 * 「全部」是一条时间线，只留 since 之后说的话，按每条消息自己的时间算，不看它属于哪个会话。
 * 只在动手、没说话的会话不列工具行，它在顶部有「正在执行」。
 * 这段时间谁都没说话时，留最近说话的那个会话，不留空白。rows 来自 mergedOutput，旧的在前。
 * held 是往下翻着看时已经在屏幕上的行：各会话从其中最早的一行起都留着，后面新来的也接得上。
 */
export function recentOutput(rows: ReturnType<typeof mergedOutput>, since: number, held?: ReadonlySet<string>) {
  const spoke = new Set(rows.flatMap(row => row.order > since && row.entry.kind === 'message' ? [row.sessionId] : []))
  const reading = new Set<string>()
  const kept = rows.filter(row => {
    if (held?.has(row.id)) reading.add(row.sessionId)
    return reading.has(row.sessionId) || (row.order > since && spoke.has(row.sessionId))
  })
  if (kept.length) return kept
  const last = (rows.findLast(row => row.entry.kind === 'message') ?? rows.at(-1))?.sessionId
  return rows.filter(row => row.sessionId === last)
}

/** 下一个会话满半小时、不用再读它正文的时刻。 */
export function nextChatExpiry(sessions: readonly MonitorSession[], now: number) {
  return Math.min(Infinity, ...sessions.map(session => at(session) + RECENT_CHAT_MS).filter(time => time > now))
}

/** Take one recent transcript per enabled source. Recorded activity outranks session creation time. */
export function recentSessions(sessions: readonly MonitorSession[]) {
  const latest = new Map<MonitorSession['agent'], MonitorSession>()
  for (const session of sessions) {
    const prior = latest.get(session.agent)
    if (!prior || at(session) > at(prior)) latest.set(session.agent, session)
  }
  return [...latest.values()]
}

export type HubCard = import('./model.ts').AutoloopCard & { serviceId: string }
export type HubOwner = { session: MonitorSession; message: MonitorMessage; origin: string }
export type StuckPoint = {
  key: string
  sourceCwd?: string | undefined
  session?: MonitorSession
  at: number | null
  text: string
  messageId?: string
  approval?: NonNullable<MonitorSession['attention']>
  decisionId?: string
  callId?: string
  card?: HubCard
  origin?: string
  options?: readonly string[]
} & ({ kind: 'native'; native: NativeDecision; session: MonitorSession; decisionId: string } |
  { kind: 'stopped'; native?: never; session: MonitorSession; decisionId: string; stopped: StoppedInfo; failure: MonitorAttention; /** 同一个项目里有更新的会话，只能回原会话接着做。 */ older?: true } |
  { kind: 'question' | 'request'; native?: never })

/** 跨菜单栏、左栏、调度中心与事件菜单共用的稳定排序标识，保证同一时刻决出同一件。 */
export function pointSortKey(point: StuckPoint): string {
  if (point.card) return 'autoloop:' + String(point.card.id).padStart(12, '0')
  if (point.kind === 'native') return 'native:' + point.session.id + ':' + point.decisionId
  if (point.kind === 'stopped') return 'stopped:' + point.session.id + ':' + point.decisionId
  if (point.kind === 'question') return 'question:' + (point.session?.id ?? '') + ':' + (point.decisionId ?? point.key)
  return point.key
}

export function sessionRequests(sessions: readonly MonitorSession[], views: Readonly<Record<string, MonitorConversation>>,
  cards: readonly HubCard[], bindings: ReadonlyMap<string, string | null> = new Map(), retired?: ReadonlyMap<string, HubCard | null>,
  services?: ReadonlyMap<string, string>, onlineService?: string | null) {
  const waitingMessages = new Map<string, MonitorMessage>()
  const candidates = new Map<HubCard, HubOwner[]>()
  const owners = new Map<HubCard, HubOwner | null>()
  const newBindings = new Map<string, string | null>()
  for (const session of sessions) {
    const message = session.decisionMessage === undefined
      ? views[session.id]?.messages.reduce<MonitorMessage | undefined>(decisionMessage, undefined) : session.decisionMessage
    if (!message) continue
    if (waitingQuestion(session, message)) waitingMessages.set(session.id, message)
    for (const [index, ask] of (parseAutoloopAsks(message.text)?.asks ?? []).entries()) {
      const origin = JSON.stringify([session.id, message.id, index])
      if (retired?.has(origin)) continue
      const matches = matchingAutoloopCards(ask, cards, message.at)
      if (matches.length > 1 && !bindings.has(origin)) newBindings.set(origin, null)
      for (const card of matches) {
        const sources = candidates.get(card) ?? []
        sources.push({ session, message, origin })
        candidates.set(card, sources)
        if (matches.length > 1) owners.set(card, null)
      }
    }
  }
  // A later user message can remove a candidate, but cannot establish who created the open card.
  const servicePrefix = 'shared:' + JSON.stringify(onlineService) + ':'
  const active = new Set<string>()
  for (const card of cards) {
    const key = 'shared:' + JSON.stringify(card.serviceId) + ':' + card.id
    active.add(key)
    if (bindings.has(key) || (candidates.get(card)?.length ?? 0) > 1) {
      owners.set(card, null)
      if (!bindings.has(key)) newBindings.set(key, null)
    }
  }
  const closedBindings = onlineService ? [...bindings.keys()].filter(key => key.startsWith(servicePrefix) && !active.has(key)) : []
  for (const [card, sources] of candidates) {
    const source = sources[0]!
    const bound = bindings.get(source.origin)
    const identity = JSON.stringify([card.id, card.digest])
    const service = services?.get(source.origin)
    if (sources.length !== 1 || owners.has(card) || (service !== undefined && service !== card.serviceId) || (bound !== undefined && bound !== identity)) {
      owners.set(card, null)
      continue
    }
    owners.set(card, source)
    if (bound === undefined) newBindings.set(source.origin, identity)
  }
  return { waitingMessages, owners, newBindings, closedBindings }
}

function isMainSession(session: MonitorSession) {
  return session.surface !== 'subagent' && !session.parentId
}

function questionSessions(sessions: readonly MonitorSession[], waiting: ReadonlyMap<string, MonitorMessage>) {
  const declarations: MonitorSession[] = []
  const newest = new Map<string, MonitorSession>()
  const group = (s: MonitorSession) => JSON.stringify([s.agent, s.cwd || s.id])
  for (const session of sessions) {
    if (!isMainSession(session)) continue
    if (session.nonInteractive) {
      // 一次性运行的明确待办独立列出，保留同项目的交互末问。
      if (waiting.has(session.id)) declarations.push(session)
      continue
    }
    if (session.agent === 'codex' && session.surface === 'exec') continue
    const previous = newest.get(group(session))
    if (!previous || newerSession(session, previous)) newest.set(group(session), session)
  }
  return [...newest.values(), ...declarations]
}

export function nativePoints(sessions: readonly MonitorSession[], views: Readonly<Record<string, MonitorConversation>>, now: number, hidden?: StuckPoint[]) {
  const points: StuckPoint[] = []
  if (!sessions.some(s => s.attention?.kind === 'approval' || s.attentions?.some(issue => issue.kind === 'approval'))) return points
  for (const session of sessions) {
    if (!isMainSession(session) || session.claudeTurnUnconfirmed) continue
    for (const issue of currentSessionIssues(session, now)) {
      if (issue.kind !== 'approval') continue
      const at = issue.timeRecorded === false ? null : issue.at
      const decisionId = issue.id ?? 'approval:' + (issue.stepId ?? issue.at)
      const callId = issue.callId ?? decisionId.replace(/^approval:/u, '')
      const tool = views[session.id]?.messages.findLast(m => m.kind === 'call' && m.callId === callId)
      const native = issue.native ?? { kind: 'permission', questions: [] }
      const point: StuckPoint = { key: JSON.stringify([session.id, decisionId]), kind: 'native', native, decisionId, callId, session, at, sourceCwd: issue.sourceCwd,
        text: native.questions[0]?.question || nativeLabels[native.kind], approval: issue, ...(tool && { messageId: tool.id }) }
      ;(isDismissed(point) ? hidden : points)?.push(point)
    }
  }
  return points
}

function stoppedCardPoint(session: MonitorSession, failure: MonitorAttention): Extract<StuckPoint, { kind: 'stopped' }> {
  const at = failure.timeRecorded === false || !(failure.at > 0) ? null : failure.at
  return {
    key: JSON.stringify([session.id, 'stopped', failure.id]),
    kind: 'stopped',
    session,
    decisionId: failure.id,
    at,
    sourceCwd: failure.sourceCwd,
    text: stoppedReasonText(failure.stopped!),
    stopped: failure.stopped!,
    failure,
  }
}

export function stuckPoints(sessions: readonly MonitorSession[], waiting: ReadonlyMap<string, MonitorMessage>,
  owners: ReadonlyMap<HubCard, HubOwner | null>, cards: readonly HubCard[],
  views: Readonly<Record<string, MonitorConversation>>, records: Readonly<Record<string, { origin?: string | undefined }>> = {}, now = Date.now(),
  /** 收下点过「不用处理」而没列出的卡。 */ hidden?: StuckPoint[], tasks: readonly ChatTask[] = []): StuckPoint[] {
  const points: StuckPoint[] = []
  points.push(...nativePoints(sessions, views, now, hidden))
  const hasStopped = sessions.some(session => session.status === 'error' && (session.attention?.stopped !== undefined || session.attentions?.some(issue => issue.stopped !== undefined) === true))
  if (hasStopped) {
    const latestTask = new Map<string, ChatTask>()
    for (const task of tasks) {
      const prior = latestTask.get(task.sessionId)
      if (!prior || task.startedAt >= prior.startedAt) latestTask.set(task.sessionId, task)
    }
    const latestInteractive = latestInteractiveSessions(sessions)
    for (const session of sessions) {
      const failure = stoppedFailure(session, now, latestTask.get(session.id))
      if (!failure?.stopped) continue
      const point = { ...stoppedCardPoint(session, failure), ...(!latestInteractive.has(session.id) && { older: true as const }) }
      ;(isDismissed(point) ? hidden : points)?.push(point)
    }
  }
  for (const session of waiting.size ? questionSessions(sessions, waiting) : []) {
    // 核实来源和原始位置后才建立可操作的末问卡。
    if (session.codexEntryUnconfirmed || session.claudeTurnUnconfirmed) continue
    const message = waiting.get(session.id)
    const hasNative = currentSessionIssues(session, now).some(issue => issue.kind === 'approval')
    if (message && !hasNative && !sessionDecisionExpired(message.at, now) && waitingQuestion(session, message)) {
      const decisionId = session.decisionMessage?.id ?? message.id
      const point: StuckPoint = { key: JSON.stringify([session.id, 'question', decisionId]), decisionId, kind: 'question',
        session, sourceCwd: message.sourceCwd, messageId: message.id, at: message.at, text: message.text, options: questionOptions(message.text) }
      ;(isDismissed(point) ? hidden : points)?.push(point)
    }
  }
  for (const card of cards) {
    const key = JSON.stringify([card.serviceId, card.id, card.version, card.digest])
    const owner = owners.get(card)
    const savedOrigin = owner === null ? undefined : records[key]?.origin
    const [savedSessionId, messageId, index] = savedOrigin ? JSON.parse(savedOrigin) : []
    const session = owner?.session ?? sessions.find(item => item.id === savedSessionId)
    const saved = savedOrigin && session ? views[session.id]?.messages.find(m => m.id === messageId && m.role === 'assistant') : undefined
    const ask = saved && parseAutoloopAsks(saved.text)?.asks[index]
    const source = owner?.message ?? (saved && ask && matchingAutoloopCards(ask, [card], saved.at).length ? saved : undefined)
    points.push({ key, kind: 'request', card, sourceCwd: source?.sourceCwd,
      ...(session && { session }), ...(owner && { messageId: owner.message.id }),
      ...(owner && { origin: owner.origin }),
      at: card.createdAt, text: [card.title, card.text].filter(Boolean).join('\n') })
  }
  return points.sort((a, b) => compareWaitingOrder({ at: a.at, key: pointSortKey(a) }, { at: b.at, key: pointSortKey(b) }))
}

/** Menu and tray share explicit terminal failures and the same session questions as the deck. */
export function sessionIssues(sessions: readonly MonitorSession[], points: readonly StuckPoint[], tasks: readonly ChatTask[], now: number,
  hidden?: (readonly [sessionId: string, issueId: string])[]) {
  const latest = new Map<string, ChatTask>()
  for (const task of tasks) {
    const prior = latest.get(task.sessionId)
    if (!prior || task.startedAt >= prior.startedAt) latest.set(task.sessionId, task)
  }
  const approvals = new Set(points.map(point => point.approval))
  const stoppedPoints = new Map(points.filter((p): p is Extract<StuckPoint, { kind: 'stopped' }> => p.kind === 'stopped').map(p => [p.session.id + '\u0000' + p.decisionId, p]))
  const questions = new Map(points.filter(p => p.kind === 'question').map(p => [p.session?.id, p]))
  type Issue = NonNullable<MonitorSession['attention']>
  const items: { session: MonitorSession; category: string; issue: Issue }[] = []
  function add(session: MonitorSession, category: string, issue: Issue) {
    items.push({ session, category, issue })
  }
  for (const session of sessions) {
    const task = latest.get(session.id)
    const current = currentSessionIssues(session, now)
    const hasNative = current.some(issue => issue.kind === 'approval')
    for (const issue of current) {
      if (issue.kind === 'approval') {
        if (approvals.has(issue)) add(session, issue.native?.kind ?? 'approval', issue)
      } else if (issue.stopped !== undefined && !hasNative && isInteractiveMainSession(session)) {
        // 交互主会话的一轮中断归入「等你处理」，不能再同时落入「关注」。
        const point = issue.id ? stoppedPoints.get(session.id + '\u0000' + issue.id) : undefined
        if (point) add(session, 'stopped', { ...point.failure, kind: 'approval', stopped: point.stopped })
        else if (issue.id && isDismissed(stoppedCardPoint(session, { ...issue, id: issue.id }))) hidden?.push([session.id, issue.id])
      } else if (!(task?.phase === 'done' && !task.exitCode && !task.signal && (task.endedAt ?? 0) > issue.at)) {
        add(session, issue.label ?? '会话错误', issue)
      }
    }
    const at = task?.endedAt
    if (task && at !== undefined && !sessionDecisionExpired(at, now) && (task.error === 'timeout' || task.exitCode || task.signal ||
      (task.phase === 'failed' && (task.delivered || ['signed-out', 'quota', 'launch'].includes(task.error ?? '')))) &&
      at > (session.successAt ?? 0)) {
      const [category, label = category]: [string, string?] =
        task.signal ? ['续跑异常终止', '续跑异常终止 · ' + task.signal]
        : task.error === 'timeout' ? ['会话超时', '续跑超时']
        : task.error === 'quota' ? ['额度不足']
        : task.error === 'signed-out' ? ['需要登录']
        : ['会话错误', '续跑失败']
      // 续跑又停下的，日志里那一次已经列在「等你处理」，不再另算一条出错。
      if (!points.some(p => p.kind === 'stopped' && p.session.id === session.id && (p.at ?? 0) >= task.startedAt)) add(session, category, { id: task.requestId, kind: 'error', at, label })
    }
    const point = questions.get(session.id)
    if (point?.decisionId) add(session, 'question', { id: point.decisionId, kind: 'approval', at: point.at ?? session.startedAt, ...(point.at === null && { timeRecorded: false }), label: '等你回答' })
  }
  const seen = new Set<string>()
  const issueTime = (issue: Issue) => issue.timeRecorded === false || !(issue.at > 0) ? null : issue.at
  const issueSortKey = (session: MonitorSession, issue: Issue, category: string) =>
    issue.kind === 'approval'
      ? (issue.native ? 'native:' : issue.stopped ? 'stopped:' : 'question:') + session.id + ':' + (issue.id ?? category)
      : 'error:' + session.id + ':' + (issue.id ?? issue.stepId ?? category)
  // 同一会话同一类错误先按最新优先去重，只保留最新一条；随后等待项按等得最久在前、出错项按最新在前排序。
  const deduped = items.sort((a, b) => compareLatestOrder(
    { at: issueTime(a.issue), key: issueSortKey(a.session, a.issue, a.category) },
    { at: issueTime(b.issue), key: issueSortKey(b.session, b.issue, b.category) },
  )).filter(({ session, category, issue }) => {
    if (issue.kind === 'approval') return true
    const key = JSON.stringify([session.id, category])
    if (seen.has(key)) return false
    seen.add(key)
    // 去重以后再看有没有点过「不用处理」，免得消掉这次又露出同一会话更早的那次。
    if (!isDismissed(failurePoint(session, issue))) return true
    if (issue.id !== undefined) hidden?.push([session.id, issue.id])
    return false
  })
  return deduped.sort((a, b) => {
    if (a.issue.kind !== b.issue.kind) return a.issue.kind === 'approval' ? -1 : 1
    const keyA = issueSortKey(a.session, a.issue, a.category)
    const keyB = issueSortKey(b.session, b.issue, b.category)
    return a.issue.kind === 'approval'
      ? compareWaitingOrder({ at: issueTime(a.issue), key: keyA }, { at: issueTime(b.issue), key: keyB })
      : compareLatestOrder({ at: issueTime(a.issue), key: keyA }, { at: issueTime(b.issue), key: keyB })
  })
}

export function streamRowId(sessionId: string, id: string) {
  return encodeURIComponent(sessionId) + '#' + encodeURIComponent(id)
}

const timelines = new WeakMap<readonly MonitorMessage[], ReturnType<typeof timelineStream>>()
export function mergedOutput(views: readonly MonitorConversation[]) {
  const rows = views.flatMap(view => {
    let preceding = -Infinity
    let entries = timelines.get(view.messages)
    if (!entries) {
      entries = timelineStream(view.messages)
      timelines.set(view.messages, entries)
    }
    return entries.map(entry => {
      const at = entry.kind === 'message' ? entry.message.at : toolsAt(entry.items)
      if (at !== null && Number.isFinite(at)) preceding = at
      return { sessionId: view.sessionId, entry, id: streamRowId(view.sessionId, streamId(entry)), order: preceding }
    })
  })
  return rows.sort((a, b) => a.order - b.order)
}
