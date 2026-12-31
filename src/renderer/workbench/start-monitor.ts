import { deepEqual } from '../../shared/cosmokit/types.ts'
import { foregroundSnapshot, subscribeForeground } from './foreground.ts'
import { sessionDecisionExpired, sessionDecisionLifetime } from '../../shared/chat-decision.ts'
import { attentionLimit } from '../../shared/native-decision.ts'
import { openingSentence } from '../../shared/sentence.ts'
import { safeToolText } from './monitor/tool-text.ts'
import { runningActivity } from './monitor/running.ts'
import { createStore } from 'zustand/vanilla'
import { sessionIssues, sessionRequests, stuckPoints, type StuckPoint } from './monitor/stuck.ts'
import type { ChatTask } from '../../shared/chat.ts'
import { EMPTY_MONITOR, type MonitorAgent, type MonitorBridge, type MonitorConversation, type MonitorSnapshot, type MonitorUsageSnapshot } from './monitor/model.ts'
import { tickReader } from './monitor/tail.ts'
import { createConversationCursor, type ConversationCursor, pollConversation } from './monitor/conversation.ts'
import { quotaSampleTime } from './monitor/parse.ts'
import { codexSessionHome, revokedCodexSession } from '../../shared/codex-records.ts'
import { equalFields } from './monitor/equal.ts'
import { subscribeDismissed } from './monitor/dismissed.ts'
import { stoppedDecisionText, stoppedReasonText } from '../../shared/failure-text.ts'
import { finishedSessions, stoppedSessions, unfinishedSessions } from './monitor/finished.ts'
import { logUsage, pollMonitor, type LogCursor, type PollCache } from './monitor/poll.ts'
export { zh } from './locales/workbench.ts'

const COMPLETION_WINDOW_MS = 10 * 60_000
const COMPLETION_LIMIT = 50
const unread: MonitorUsageSnapshot = { codex: { state: 'error' }, claude: { state: 'error' }, antigravity: { state: 'error' } }
/** 用量还没数完时，答完隔多久再问；每次问本身最多等它 5 秒。 */
const RECOUNT_MS = 1_000

function trayProject(cwd: string): string {
  const name = cwd.split(/[/\\]/u).findLast(part => part.length > 0) ?? ''
  return Array.from(safeToolText(name.replace(/\p{Cc}/gu, '').trim())).slice(0, 40).join('')
}

function traySummary(text: string | undefined, firstSentence: boolean): string | undefined {
  if (!text) return undefined
  const safe = safeToolText(text)
  const line = firstSentence
    ? safe.split(/\r?\n|\r/u).map(part => part.replace(/\p{Cc}/gu, ' ').trim()).find(Boolean) ?? ''
    : safe.replace(/\p{Cc}/gu, ' ').trim()
  if (!line) return undefined
  const picked = firstSentence ? openingSentence(line, /[。！？?!]|\.(?=\s|$)/gu) : line
  const clean = picked.replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim()
  return clean ? Array.from(clean).slice(0, 60).join('').trim() || undefined : undefined
}

function desktopBridge(): MonitorBridge | undefined {
  const desktop = (globalThis as typeof globalThis & { dshDesktop?: { generationMonitor?: MonitorBridge } }).dshDesktop
  return desktop?.generationMonitor
}

function usageWhileRefreshing(previous: MonitorUsageSnapshot, sample: MonitorUsageSnapshot): MonitorUsageSnapshot {
  // API 额度每次都按本次读到的为准，文件删了就不再沿用旧卡。
  const { antigravity, apiCredits: _old, counting: _counting, ...widgets } = previous
  const result = { ...widgets, ...sample }
  // 快照仍在等授权时，主进程也可能已取得当前账号的 agy 额度。
  if (!antigravity) return result
  const { quotas, cost, daily, observedAt, tokenObservedAt, tokenScope, tokens } = antigravity
  if (!antigravity.groupedQuotas && !quotas?.length && !cost && !daily?.length && tokenScope !== 'last30days') return result
  const keepQuotas = !sample.antigravity?.quotas
  result.antigravity = {
    ...sample.antigravity,
    ...(keepQuotas && antigravity.groupedQuotas && { groupedQuotas: true }),
    ...(keepQuotas && quotas && { quotas }),
    ...(keepQuotas && observedAt !== undefined && { observedAt }),
    ...(cost && { cost }),
    ...(daily && { daily }),
    ...(tokenObservedAt !== undefined && { tokenObservedAt }),
    ...(tokenScope === 'last30days' && tokens !== undefined && { tokens, tokenScope, partial: antigravity.partial ?? false }),
  }
  return result
}

/**
 * 桥接可用时轮询 Codex、Antigravity 和 Claude Code 的本地日志。
 * @param publish - receive each snapshot.
 * @returns stop the poll.
 */
export function startMonitor(publish: (snapshot: MonitorSnapshot) => void): () => void {
  const bridge = desktopBridge()
  if (bridge === undefined) return () => {}
  let cursors = new Map<string, LogCursor>()
  let cache: PollCache = {}
  let continuation: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let retriedStale = false
  let running = false
  let requested = false
  let selected: { sessionId: string; path: string } | undefined
  let streamIds: readonly string[] = []
  const conversations = new Map<string, { cursor: ConversationCursor; source: LogCursor }>()
  let processes: NonNullable<MonitorSnapshot['processes']> | null = null
  let hostUsage: MonitorUsageSnapshot = { widgetState: 'loading' }
  const quotaByHome = new Map<string, number>()
  let usagePending = false; let nextUsage = 0
  let recount: ReturnType<typeof setTimeout> | undefined
  let rescan = false
  /** 移除过几回记录目录；移除前问的用量，回来了也不用。 */
  let removals = 0
  let usageVisible = typeof document !== 'undefined' && document.documentElement.dataset.visible === 'true'
  let runningTimer: ReturnType<typeof setTimeout> | undefined
  let nextRunningChange = Infinity
  const withUsage = (snapshot: MonitorSnapshot): MonitorSnapshot => {
    const agents = ['codex', 'antigravity', 'claude'] as const
    let widgetQuotaAt = 0
    const usage = Object.fromEntries(agents.map((agent) => {
      const host = hostUsage[agent]; const logs = snapshot.usage?.[agent]
      const hostTime = host?.quotas?.[0]?.observedAt ?? 0; const logTime = logs?.quotas?.[0]?.observedAt ?? 0
      for (const quota of host?.quotas ?? []) widgetQuotaAt = Math.max(widgetQuotaAt, quota.observedAt)
      const preferWidget = host?.tokenScope === 'last30days' && host.tokens !== undefined
      return [agent, { ...host, ...logs,
        ...(preferWidget ? {
          tokens: host.tokens, tokenScope: host.tokenScope, tokenObservedAt: host.tokenObservedAt, partial: host.partial,
        } : {}),
        ...(hostTime > logTime ? { quotas: host?.quotas } : {}) }]
    })) as NonNullable<MonitorSnapshot['usage']>
    const activity = runningActivity(snapshot.sessions, processes, Date.now(), snapshot.resumeTasks)
    nextRunningChange = activity.nextChange
    clearTimeout(runningTimer)
    if (Number.isFinite(nextRunningChange) && foregroundSnapshot()) {
      runningTimer = setTimeout(() => { if (latestSnapshot) present(latestSnapshot) }, Math.min(2_147_483_647, nextRunningChange - Date.now()))
    }
    return { ...snapshot, processes, running: activity.items.length, usage: {
      ...hostUsage, ...usage, ...(widgetQuotaAt && { widgetQuotaAt }), ...(quotaByHome.size && { lastLogQuotaAt: Math.max(...quotaByHome.values()) }),
    } }
  }
  let presented: MonitorSnapshot | undefined
  const present = (snapshot: MonitorSnapshot) => {
    if (stopped) return
    const merged = withUsage(snapshot)
    const next = presented?.usage && deepEqual(merged.usage, presented.usage, true)
      ? { ...merged, usage: presented.usage } : merged
    if (presented && equalFields(presented, next)) return
    presented = next
    publish(next)
  }
  // 本地库命中缓存时只更新采样时刻，过期提醒仍按每个额度和快照自己的观测时间核对。
  const usageData = (sample: MonitorUsageSnapshot) => sample.antigravity
    ? { ...sample, antigravity: { ...sample.antigravity, observedAt: undefined } } : sample
  const sampleUsage = (): void => {
    if (!bridge.usage || usagePending || (!rescan && Date.now() < nextUsage)) return
    rescan = false
    usagePending = true; nextUsage = Date.now() + 30_000
    const asked = removals
    clearTimeout(recount)
    void bridge.usage().catch(() => null).then((answer) => {
      if (asked !== removals) return
      const value = answer ?? unread
      // 还在数的，数完马上显示：不等下一轮，窗口不在最前面时也一样。
      if (value.counting && !stopped) recount = setTimeout(() => { if (usageVisible) { rescan = true; sampleUsage() } }, RECOUNT_MS)
      const next: MonitorUsageSnapshot = value.widgetState === 'pending' ? usageWhileRefreshing(hostUsage, value) : value
      if (deepEqual(usageData(next), usageData(hostUsage), true)) {
        if (!stopped && typeof window !== 'undefined') window.dispatchEvent(new Event('monitor-usage-sampled'))
        return
      }
      hostUsage = next
      if (latestSnapshot) present(latestSnapshot)
    }).finally(() => {
      usagePending = false
      if (!stopped && rescan) sampleUsage()
    })
  }
  const onUsageVisible = () => {
    const visible = document.documentElement.dataset.visible === 'true'
    if (visible === usageVisible) return
    usageVisible = visible
    rescan = visible
    if (visible) sampleUsage()
  }
  let latestSnapshot: MonitorSnapshot | undefined
  const tasks = new Map<string, ChatTask>()
  const successTime = () => createStore<number | undefined>(() => undefined)
  const lastSuccess = { codex: successTime(), claude: successTime(), antigravity: successTime() }
  let processPending = false
  let nextProcessSample = 0
  let processTimer: ReturnType<typeof setTimeout> | undefined
  const processesVisible = () => typeof document !== 'undefined' && document.documentElement.dataset.visible === 'true'
  let visible = processesVisible()
  let lastReport: { snapshot: MonitorSnapshot; until: number; args: Parameters<NonNullable<MonitorBridge['reportAttention']>> } | undefined
  const publishCurrent = (snapshot: MonitorSnapshot, reportAttention = true) => {
    for (const { draft } of cursors.values()) {
      const at = quotaSampleTime(draft.quota)
      const home = codexSessionHome(draft.id)
      if (at !== undefined && home !== undefined && at > (quotaByHome.get(home) ?? 0)) quotaByHome.set(home, at)
    }
    const previous = latestSnapshot?.sessions
    if (previous && previous.length === snapshot.sessions.length
      && snapshot.sessions.every((session, index) => session === previous[index])) {
      snapshot = { ...snapshot, sessions: previous }
    }
    // 先收到的任务可能早于首轮清单。已结束的只在会话确实退出清单或提醒过期时清理。
    if (tasks.size) {
      const now = Date.now()
      const removed = previous && previous !== snapshot.sessions ? new Set(previous.map(session => session.id)) : undefined
      if (removed) for (const session of snapshot.sessions) removed.delete(session.id)
      let current: Set<string> | undefined
      for (const [id, task] of tasks) {
        if (task.endedAt === undefined) continue
        if (!removed?.has(id)) {
          if (!sessionDecisionExpired(task.endedAt, now)) continue
          // 成功续跑还会解除缺少时间的旧错误，不能让它在一天后重新出现。
          if (task.phase === 'done') {
            current ??= new Set(snapshot.sessions.map(session => session.id))
            if (current.has(id)) continue
          }
        }
        tasks.delete(id)
      }
    }
    const resumeTasks = [...tasks.values()]
    snapshot = { ...snapshot, resumeTasks: latestSnapshot?.resumeTasks && equalFields(latestSnapshot.resumeTasks, resumeTasks) ? latestSnapshot.resumeTasks : resumeTasks }
    if (latestSnapshot) {
      for (const key of ['health', 'failedSessionIds', 'pendingQuestionSessionIds', 'usage'] as const) {
        if (snapshot[key] !== latestSnapshot[key] && JSON.stringify(snapshot[key]) === JSON.stringify(latestSnapshot[key])) {
          snapshot = { ...snapshot, [key]: latestSnapshot[key] }
        }
      }
    }
    if (latestSnapshot && equalFields(snapshot, latestSnapshot)) {
      snapshot = latestSnapshot
      if (Date.now() >= nextRunningChange) present(snapshot)
    } else {
      latestSnapshot = snapshot
      present(snapshot)
    }
    if (!stopped) {
      if (!reportAttention) return
      const now = Date.now()
      if (lastReport?.snapshot === snapshot && now < lastReport.until) return bridge.reportAttention?.(...lastReport.args).catch(() => {})
      const views = snapshot.conversations ?? {}
      const requests = sessionRequests(snapshot.sessions, views, [])
      const hidden: StuckPoint[] = [], hiddenErrors: (readonly [string, string])[] = []
      const points = stuckPoints(snapshot.sessions, requests.waitingMessages, requests.owners, [], views, {}, now, hidden, snapshot.resumeTasks ?? [])
      // Native decisions are listed in full by the tray, so ordinary reminders never crowd them out of the capped report.
      const ranked = sessionIssues(snapshot.sessions, points, snapshot.resumeTasks ?? [], now, hiddenErrors)
        .filter(({ session, category }) => {
          if (category !== 'question') return true
          return !session.awaitingCodexMeta && !session.codexEntryUnconfirmed && !session.claudeTurnUnconfirmed
        })
      const questions = new Map(points.filter(point => point.kind === 'question').map(point => [point.session?.id, point]))
      // 托盘上报有条数上限，超限时优先保留最新的原生卡和等待项，避免被旧卡挤掉新到的提醒；主进程再按统一顺序排。
      const latestFirst = [...ranked].sort((a, b) => (b.issue.at ?? -1) - (a.issue.at ?? -1))
      const issues = [
        ...latestFirst.filter(entry => entry.issue.native),
        ...latestFirst.filter(entry => !entry.issue.native && entry.issue.kind === 'approval'),
        ...latestFirst.filter(entry => entry.issue.kind !== 'approval'),
      ].slice(0, attentionLimit).map(({ session, issue }) => {
        const isStopped = issue.kind === 'approval' && issue.stopped !== undefined
        const summary = issue.native ? undefined
          : isStopped ? traySummary(stoppedReasonText(issue.stopped!), false)
          : traySummary(issue.kind === 'approval' ? questions.get(session.id)?.text : issue.label, issue.kind === 'approval')
        return {
          ...(issue.id?.includes(':byte:') && { recordContent: JSON.stringify(isStopped ? stoppedDecisionText(issue.stopped!)
            : issue.native?.questions ?? (issue.kind === 'approval' ? questions.get(session.id)?.text : issue.label) ?? '') }),
          project: trayProject((issue.native || issue.kind === 'error' || isStopped ? issue.sourceCwd : questions.get(session.id)?.sourceCwd) || session.cwd),
          sessionId: session.id, source: session.agent, kind: issue.kind, at: issue.at,
          ...(issue.timeRecorded === false && { timeRecorded: false }),
          ...(issue.native && { nativeKind: issue.native.kind, question: Array.from(issue.native.questions[0]?.question ?? '').slice(0, 60).join('') }),
          ...(isStopped && { stopped: issue.stopped }),
          ...(summary && { summary }),
          ...(issue.id && { issueId: issue.id }), ...(issue.stepId && { stepId: issue.stepId }),
        }
      })
      const hiddenStoppedIds = new Set(hidden.filter((point): point is Extract<StuckPoint, { kind: 'stopped' }> => point.kind === 'stopped').map(point => point.session.id))
      const completions = [
        ...finishedSessions(snapshot.sessions, unfinishedSessions(ranked, requests.waitingMessages, snapshot.resumeTasks), now - COMPLETION_WINDOW_MS, now, undefined, snapshot.failedSessionIds)
          .map(({ session, completion }) => ({
            sessionId: session.id,
            source: session.agent,
            project: trayProject(completion.sourceCwd || session.cwd),
            at: completion.at,
          })),
        ...stoppedSessions(snapshot.sessions, snapshot.resumeTasks, now - COMPLETION_WINDOW_MS, now, hiddenStoppedIds)
          .map(({ session, issue, stopped }) => ({
            sessionId: session.id,
            source: session.agent,
            project: trayProject(issue.sourceCwd || session.cwd),
            at: issue.at,
            stopped,
          })),
      ].sort((a, b) => b.at - a.at).slice(0, COMPLETION_LIMIT)
      const status = (agent: MonitorAgent) => {
        const source = snapshot.health?.[agent]
        return source?.directoryStatus ?? source?.status ?? 'unchecked'
      }
      const health = { codex: status('codex'), antigravity: status('antigravity'), claude: status('claude') }
      const issueUntil = issues.reduce((end, issue) => issue.timeRecorded === false || issue.at <= 0 ? end : Math.min(end, issue.at + sessionDecisionLifetime + 1), Infinity)
      const until = completions.reduce((end, item) => Math.min(end, item.at + COMPLETION_WINDOW_MS + 1), issueUntil)
      lastReport = { snapshot, until, args: [issues, health, snapshot.failedSessionIds ?? [], snapshot.pendingQuestionSessionIds, completions,
        [...hidden.map(point => [point.session!.id, point.decisionId!] as const), ...hiddenErrors].slice(0, attentionLimit)] }
      return bridge.reportAttention?.(...lastReport.args).catch(() => {})
    }
  }
  const presentProcesses = (value: typeof processes): void => {
    if (JSON.stringify(processes) === JSON.stringify(value)) return
    processes = value
    present(latestSnapshot ?? EMPTY_MONITOR)
  }
  const sampleProcesses = (): void => {
    if (!visible || !bridge.processes || processPending || Date.now() < nextProcessSample) return
    clearTimeout(processTimer)
    processPending = true
    nextProcessSample = Infinity
    void bridge.processes().catch(() => null).then((value) => {
      // 隐藏期间作废的请求即使在再次显示后返回，也不能恢复旧进程。
      if (!stopped && visible && nextProcessSample !== 0) presentProcesses(value)
    }).finally(() => {
      processPending = false
      if (stopped || !visible) return
      if (nextProcessSample === 0) { sampleProcesses(); return }
      nextProcessSample = Date.now() + 3000
      processTimer = setTimeout(sampleProcesses, 5000)
    })
  }
  const onVisible = (): void => {
    const shown = processesVisible()
    if (visible === shown) return
    visible = shown
    nextProcessSample = 0
    if (shown) sampleProcesses()
    else {
      clearTimeout(processTimer)
      presentProcesses(null)
    }
  }
  const emptyMessages: MonitorConversation['messages'] = []
  const failedConversation = (id: string, cursor?: ConversationCursor) => ({
    sessionId: id, messages: cursor?.messages ?? emptyMessages, limited: cursor?.limited ?? false, error: true,
  })
  const stableViews = (views: Record<string, MonitorConversation>) => {
    const previous = latestSnapshot?.conversations
    if (!previous) return views
    for (const [id, view] of Object.entries(views)) {
      const old = previous[id]
      if (old && equalFields(old, view)) views[id] = old
    }
    return equalFields(previous, views) ? previous : views
  }
  const tick = (): void => {
    clearTimeout(continuation)
    sampleProcesses()
    if (running) { requested = true; return }
    running = true
    sampleUsage()
    const current = cursors
    // 概要和对话详情在本轮共用读到的字节，同一段日志只向主进程要一次。
    const tickRead = { ...bridge, ...tickReader(bridge, path => streamIds.some(id => id.slice(id.indexOf(':') + 1) === path)) }
    void pollMonitor(tickRead, current, Date.now(), selected, cache).then(async (snapshot) => {
      if (stopped || current !== cursors) return
      const health = snapshot.health
      if (health) {
        const checked = (agent: MonitorAgent) => {
          const clock = lastSuccess[agent]
          if (health[agent].status === 'ok') clock.setState(Date.now())
          return { ...health[agent], lastSuccess: clock }
        }
        snapshot = { ...snapshot, health: { codex: checked('codex'), claude: checked('claude'), antigravity: checked('antigravity') } }
      }
      let moreConversation = false
      const views: Record<string, MonitorConversation> = {}
      for (const id of conversations.keys()) if (!streamIds.includes(id)) conversations.delete(id)
      for (const id of streamIds) {
        const cursor = cursors.get(id.slice(id.indexOf(':') + 1))
        if (cursor?.draft.id !== id) { conversations.delete(id); continue }
        let state = conversations.get(id)
        const sameIdentity = state?.source.observed.identity === cursor.observed.identity
        const priorState = sameIdentity ? state : undefined
        if (!state || state.source !== cursor) {
          const reader = createConversationCursor(id, cursor.observed)
          state = { cursor: reader, source: cursor }
          conversations.set(id, state)
        }
        const offset = state.cursor.offset
        const restarting = state.cursor.restart
        let conversation = cursor.readFailed
          ? failedConversation(id, state.cursor)
          : await pollConversation(tickRead, state.cursor, cursor.observed, cursor.windowHistory, cursor.draft.agSteps, cursor.claudeWindow)
        if (current !== cursors) return
        if (conversation.error) {
          if (priorState && priorState !== state) {
            conversations.set(id, priorState)
            conversation = { ...conversation, messages: priorState.cursor.messages, limited: priorState.cursor.limited }
          }
        }
        const reader = state.cursor
        const readingTail = !reader.completed && reader.offset > offset && reader.offset < cursor.observed.size
        const readingPrefix = reader.claudePrefix?.continuing || cursor.draft.agSteps?.readingPrefix
        const restartRequested = reader.restart && (!conversation.error || !restarting)
        if (restartRequested || (!conversation.error && (readingPrefix || readingTail))) moreConversation = true
        views[id] = conversation
      }
      const result = await publishCurrent({ ...snapshot, ready: true, conversations: stableViews(views) })
      if (stopped || current !== cursors || !foregroundSnapshot()) return
      let next = cache.last?.continueReading || moreConversation ? 1500 : Infinity
      for (const { draft } of current.values()) {
        if (!draft.codexEntryScan && draft.published?.session.awaitingCodexMeta && draft.codexMetaMissingSince !== undefined) {
          next = Math.min(next, Math.max(1, draft.codexMetaMissingSince + 10_000 - Date.now()))
        }
      }
      if (result === false && !retriedStale) next = Math.min(next, 1500)
      retriedStale = result === false
      if (Number.isFinite(next)) continuation = setTimeout(tick, next)
    }).catch((_error: unknown) => {
      if (current !== cursors) return
      const previous = latestSnapshot ?? EMPTY_MONITOR
      const health = Object.fromEntries((['codex', 'antigravity', 'claude'] as const).map(agent => [agent, { ...previous.health?.[agent], directoryStatus: 'error' as const, status: 'error' as const }])) as NonNullable<MonitorSnapshot['health']>
      const views = Object.fromEntries(streamIds.map(id => [id, failedConversation(id, conversations.get(id)?.cursor)]))
      return publishCurrent({ ...previous, health, failedSessionIds: [], pendingQuestionSessionIds: [], conversations: stableViews(views) })
    }).finally(() => {
      running = false
      if (!stopped && requested) { requested = false; tick() }
    })
  }
  const onSelection = (event: Event): void => {
    const next = (event as CustomEvent<{ sessionId: string; path: string } | undefined>).detail
    if (next?.sessionId === selected?.sessionId && next?.path === selected?.path) return
    selected = next
    tick()
  }
  const onStreams = (event: Event): void => {
    const next = (event as CustomEvent<readonly string[]>).detail
    if (equalFields(streamIds, next)) return
    streamIds = next
    tick()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('monitor-visible', onUsageVisible)
    window.addEventListener('monitor-visible', onVisible)
    window.addEventListener('dsh:monitor-streams', onStreams)
    window.addEventListener('dsh:monitor-file-selected', onSelection)
  }
  const stopDismissed = typeof window === 'undefined' ? undefined : subscribeDismissed(() => {
    lastReport = undefined
    if (latestSnapshot) void publishCurrent(latestSnapshot)
  })
  const stopTasks = bridge.chat?.subscribe(task => {
    const previous = tasks.get(task.sessionId)
    if (previous && equalFields(previous, task)) return
    tasks.set(task.sessionId, task)
    tick()
  })
  if (bridge.chat) void bridge.chat.state().then(state => {
    if (stopped) return
    for (const task of state.tasks) {
      const current = tasks.get(task.sessionId)
      if (!current || task.startedAt > current.startedAt) tasks.set(task.sessionId, task)
    }
    if (tasks.size) tick()
  }).catch(() => {})
  const stopAttention = bridge.onAttentionFocus?.(item => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: item })))
  const unsubscribe = bridge.subscribe(revoked => {
    if (revoked) {
      for (const home of revoked) quotaByHome.delete(home)
      // 目录增减后左栏用量马上重读，不等下一轮；移除了的，旧合计里可能有它那份，先不显示。
      if (revoked.length) removals++
      if (revoked.length && hostUsage.codex) {
        const { tokens: _tokens, tokenScope: _scope, tokenObservedAt: _at, cost: _cost, daily: _daily, incomplete: _incomplete, ...rest } = hostUsage.codex
        hostUsage = { ...hostUsage, codex: rest }
      }
      rescan = true
      sampleUsage()
      const removed = (id: string) => revokedCodexSession(id, revoked)
      // 目录清单已更换，在途扫描只可修改旧的游标表。
      cache = {}
      lastReport = undefined
      cursors = new Map([...cursors].filter(([, cursor]) => !removed(cursor.draft.id)))
      for (const id of conversations.keys()) if (removed(id)) conversations.delete(id)
      for (const id of tasks.keys()) if (removed(id)) tasks.delete(id)
      if (revoked.length && latestSnapshot) {
        const sessions = latestSnapshot.sessions.filter(session => !removed(session.id))
        const views = Object.entries(latestSnapshot.conversations ?? {}).filter(([id]) => !removed(id))
        const usage = logUsage([...cursors.values()].map(cursor => cursor.draft), Date.now())
        publishCurrent({ ...latestSnapshot, sessions, conversations: Object.fromEntries(views), usage,
          failedSessionIds: latestSnapshot.failedSessionIds?.filter(id => !removed(id)) ?? [],
          pendingQuestionSessionIds: latestSnapshot.pendingQuestionSessionIds?.filter(id => !removed(id)) ?? [],
        }, false)
      }
    }
    tick()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const reschedule = () => {
    clearTimeout(timer)
    tick()
    if (foregroundSnapshot()) {
      // 切回前台时沿用下一次额度采样时间，避免重新计时又推迟一轮。
      const remaining = nextUsage - Date.now()
      timer = setTimeout(reschedule, remaining > 0 ? Math.min(remaining, 30_000) : 30_000)
    }
  }
  const stopForeground = typeof window === 'undefined' ? undefined : subscribeForeground(() => {
    clearTimeout(runningTimer)
    if (foregroundSnapshot() && latestSnapshot) present(latestSnapshot)
    reschedule()
  })
  reschedule()
  return () => {
    stopped = true
    clearTimeout(processTimer)
    clearTimeout(runningTimer)
    clearTimeout(continuation)
    clearTimeout(recount)
    if (typeof window !== 'undefined') {
      window.removeEventListener('monitor-visible', onUsageVisible)
      window.removeEventListener('monitor-visible', onVisible)
      window.removeEventListener('dsh:monitor-streams', onStreams)
      window.removeEventListener('dsh:monitor-file-selected', onSelection)
    }
    clearTimeout(timer)
    stopForeground?.()
    stopTasks?.()
    stopDismissed?.()
    stopAttention?.()
    unsubscribe()
  }
}
