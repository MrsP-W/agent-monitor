import { firstCwd } from './source-cwd.ts'
import type { ExplainAction, ExplainActivity, ExplainQuestion } from '../../../main/ipc.ts'
import { nativeLabels } from '../../../shared/native-decision.ts'
import { waitingDeclaration } from './autoloop-messages.ts'
import { splitCodexReply } from './fold.ts'
import type { MonitorConversation, MonitorSession } from './model.ts'
import { originalNativeQuestion, toolAction } from './parse.ts'
import type { StuckPoint } from './stuck.ts'

function promptOf(point: StuckPoint) {
  if (point.card) return point.card.text
  if (point.kind !== 'question') return point.text
  const reply = (point.session?.agent === 'codex' ? splitCodexReply(point.text)?.body : undefined) ?? point.text
  const text = reply.trim()
  if (waitingDeclaration(text)) return text.split('\n', 1)[0]!
  // 末问卡的来源是整条助手回复，只取末尾的问题句。
  if (/[？?]$/u.test(text)) {
    const end = text.at(-1)!
    return (text.slice(0, -1).split(/[。！？?\n]|[.!]\s+/u).at(-1) ?? '').trimStart() + end
  }
  return ''
}

export function cardExplainParts(point: StuckPoint): {questions: ExplainQuestion[]} | undefined {
  if (point.kind === 'stopped') return
  if (point.card?.incompleteQuestion || point.card?.kind === 'notice') return
  if (point.kind === 'native' && point.native.questions.length) {
    const {native} = point
    // 计划卡把待审计划正文放在展示用 question 内，解读只取批准提示。
    if (native.kind === 'plan') return {questions: [{question: nativeLabels.plan, options: []}]}
    return {questions: native.questions.map(originalNativeQuestion).map(q => ({
      question: q.question || nativeLabels[native.kind],
      options: q.options.map(o => ({label: o.label, description: o.description, multi: q.multiSelect})),
    }))}
  }
  const options = (point.card?.options ?? point.options ?? []).map(label => ({label}))
  const question = promptOf(point)
  if (question.trim()) return {questions: [{question, options}]}
}

interface LocalStep { sourceCwd: string | undefined; action: ExplainAction; at: number; recordedAt: number; failed: boolean }

export function activityExplainSnapshot(session: MonitorSession, view: MonitorConversation | undefined, now: number): {
  cwd: string
  parts: ExplainActivity
  lastActivityAt: number
  unavailable?: 'unverifiedCwd' | 'noActivity'
} {
  const steps: LocalStep[] = []
  const calls = new Map<string, LocalStep>()
  const unlinked = new Map<string, LocalStep[]>()
  for (const step of session.steps) {
    const action = step.command !== undefined ? 'command' : step.action
    const recordedAt = step.atRecorded === false ? 0 : step.at
    const call = step.callId && calls.get(step.callId)
    if (call) {
      call.sourceCwd = firstCwd(call.sourceCwd, step.sourceCwd)
      call.at = Math.max(call.at, step.at)
      if (step.sourceCwd) call.recordedAt = Math.max(call.recordedAt, recordedAt)
      call.failed ||= step.status === 'error'
      continue
    }
    const row = {sourceCwd: step.sourceCwd, action, at: step.at, recordedAt, failed: step.status === 'error'}
    steps.push(row)
    if (step.callId) calls.set(step.callId, row)
    else {
      const key = action + ':' + step.at
      const group = unlinked.get(key) ?? []
      group.push(row)
      unlinked.set(key, group)
    }
  }
  const messages = view?.messages ?? []
  for (const m of messages) {
    if (m.kind !== 'call') continue
    const name = m.toolName ?? ''
    const action = toolAction(name) ?? toolAction(name.split('.').at(-1)!) ?? 'other'
    const at = m.at ?? 0
    const prior = (m.callId && calls.get(m.callId)) || unlinked.get(action + ':' + at)?.pop()
    const row = prior ?? {action, at, recordedAt: 0, sourceCwd: m.sourceCwd, failed: false}
    if (prior) row.sourceCwd = firstCwd(row.sourceCwd, m.sourceCwd)
    if (!prior) steps.push(row)
    if (m.sourceCwd) row.recordedAt = Math.max(at, row.recordedAt)
    row.at = Math.max(at, row.at)
    row.failed ||= m.status === 'error'
    if (m.callId) calls.set(m.callId, row)
  }
  for (const m of messages) {
    if (m.kind !== 'result' || !m.callId) continue
    const row = calls.get(m.callId)
    if (!row) continue
    row.sourceCwd = firstCwd(row.sourceCwd, m.sourceCwd)
    if (m.status) row.failed = m.status === 'error'
    if (m.sourceCwd) row.recordedAt = Math.max(row.recordedAt, m.at ?? 0)
    row.at = Math.max(row.at, m.at ?? 0)
  }
  const recent = steps.sort((a, b) => a.at - b.at).slice(-12)
  const cwd = recent.length ? recent.at(-1)?.sourceCwd ?? '' : session.verifiedCwd ?? ''
  const verified = cwd ? recent.filter(step => step.sourceCwd === cwd) : []
  const last = verified.at(-1), previous = verified.at(-2)
  // 缺少步骤时间时，只从同一已核实目录的消息或步骤取时间。
  let latest = last?.recordedAt ?? 0
  if (cwd && latest <= 0) {
    for (const m of [...messages, session.decisionMessage]) {
      if (m?.sourceCwd !== cwd) continue
      const linked = m.callId && calls.get(m.callId)
      if (!linked || linked.sourceCwd === cwd) latest = Math.max(latest, m.at ?? 0)
    }
    for (const step of steps) if (step.sourceCwd === cwd) latest = Math.max(latest, step.recordedAt)
  }
  const parts: ExplainActivity = {
    sequence: verified.map(s => s.action), idleMinutes: latest > 0 ? Math.max(0, Math.floor((now - latest) / 60_000)) : 0,
    failureCount: verified.filter(s => s.failed).length, lastFailed: !!last?.failed,
    consecutiveFailures: !!previous?.failed && !!last?.failed, sameTypeRetry: !!previous?.failed && previous.action === last?.action,
  }
  const hasData = Boolean(last || latest > 0)
  const unavailable = !cwd ? 'unverifiedCwd' as const : !hasData ? 'noActivity' as const : undefined
  return {cwd: hasData ? cwd : '', parts, lastActivityAt: latest, ...(unavailable ? {unavailable} : {})}
}
