import { newerSession, questionOptions, sessionDecisionExpired } from '../../../shared/chat-decision.ts'
import { nativeLabels, type NativeDecision } from '../../../shared/native-decision.ts'
import { currentSessionIssues } from './model.ts'
import type { ChatTask } from '../../../shared/chat.ts'
import type { MonitorConversation, MonitorMessage, MonitorSession } from './model.ts'
import { decisionMessage, matchingAutoloopCards, parseAutoloopAsks, waitingQuestion } from './autoloop-messages.ts'
import { streamId, timelineStream } from './stream.ts'
import { isDismissed } from './dismissed.ts'

/** Take one recent transcript per enabled source. Recorded activity outranks session creation time. */
export function recentSessions(sessions: readonly MonitorSession[]) {
  const latest = new Map<MonitorSession['agent'], MonitorSession>()
  const at = (s: MonitorSession) => s.lastRecordedAt ?? s.steps.at(-1)?.at ?? s.startedAt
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
  { kind: 'question' | 'request'; native?: never })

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

export function stuckPoints(sessions: readonly MonitorSession[], waiting: ReadonlyMap<string, MonitorMessage>,
  owners: ReadonlyMap<HubCard, HubOwner | null>, cards: readonly HubCard[],
  views: Readonly<Record<string, MonitorConversation>>, records: Readonly<Record<string, { origin?: string | undefined }>> = {}, now = Date.now(),
  /** 收下点过「不用处理」而没列出的卡。 */ hidden?: StuckPoint[]): StuckPoint[] {
  const points: StuckPoint[] = []
  points.push(...nativePoints(sessions, views, now, hidden))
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
  return points.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity))
}

/** Menu and tray share explicit terminal failures and the same session questions as the deck. */
export function sessionIssues(sessions: readonly MonitorSession[], points: readonly StuckPoint[], tasks: readonly ChatTask[], now: number) {
  const latest = new Map<string, ChatTask>()
  for (const task of tasks) {
    const prior = latest.get(task.sessionId)
    if (!prior || task.startedAt >= prior.startedAt) latest.set(task.sessionId, task)
  }
  const approvals = new Set(points.map(point => point.approval))
  const questions = new Map(points.filter(p => p.kind === 'question').map(p => [p.session?.id, p]))
  type Issue = NonNullable<MonitorSession['attention']>
  const items: { session: MonitorSession; category: string; issue: Issue }[] = []
  function add(session: MonitorSession, category: string, issue: Issue) {
    items.push({ session, category, issue })
  }
  for (const session of sessions) {
    const task = latest.get(session.id)
    for (const issue of currentSessionIssues(session, now)) {
      if (issue.kind === 'approval') {
        if (approvals.has(issue)) add(session, issue.native?.kind ?? 'approval', issue)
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
      add(session, category, { id: task.requestId, kind: 'error', at, label })
    }
    const point = questions.get(session.id)
    if (point?.decisionId) add(session, 'question', { id: point.decisionId, kind: 'approval', at: point.at ?? session.startedAt, ...(point.at === null && { timeRecorded: false }), label: '等你回答' })
  }
  const seen = new Set<string>()
  return items.sort((a, b) => b.issue.at - a.issue.at).filter(({ session, category, issue }) => {
    if (issue.kind === 'approval') return true
    const key = JSON.stringify([session.id, category])
    if (seen.has(key)) return false
    seen.add(key)
    return true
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
      const at = entry.kind === 'message' ? entry.message.at : Math.max(...entry.items.map(item => Math.max(item.call?.at ?? -Infinity, item.result?.at ?? -Infinity)))
      if (at !== null && Number.isFinite(at)) preceding = at
      return { sessionId: view.sessionId, entry, id: streamRowId(view.sessionId, streamId(entry)), order: preceding }
    })
  })
  return rows.sort((a, b) => a.order - b.order)
}
