import type { StoppedInfo } from './failure-text.ts'

export type NativeKind = 'question' | 'plan' | 'permission'
export interface NativeQuestion {
  question: string
  header: string
  multiSelect: boolean
  options: readonly { label: string; description: string }[]
}
export interface NativeDecision {
  kind: NativeKind
  questions: readonly NativeQuestion[]
}

export const nativeLabels = {
  question: '等你选择', plan: '等你确认计划', permission: '等你批准',
} as const

export type OpenSession = (sessionId: string, decisionId?: string) => Promise<
  { ok: true } | { ok: false; reason: 'invalid' | 'missing-session' | 'missing-window' | 'open-failed' | 'non-desktop-home' | 'duplicate-session' | 'unverified-catalog' | 'decision-resolved' | 'terminal-tab' }
>

export const attentionLimit = 4096
export const attentionSources = ['codex', 'antigravity', 'claude'] as const
export type AttentionSource = typeof attentionSources[number]
export type FailedSessions = Record<AttentionSource, string[] | 'overflow'>

export function addFailedSession(groups: FailedSessions, id: string): void {
  const source = sessionSource(id)
  if (!source) return
  const group = groups[source]
  if (group === 'overflow') return
  if (group.length === attentionLimit) groups[source] = 'overflow'
  else group.push(id)
}

export function limitFailedSessions(groups: FailedSessions): void {
  const size = (source: AttentionSource) => groups[source] === 'overflow' ? 0 : groups[source].length
  const sources = [...attentionSources].sort((a, b) => size(b) - size(a))
  let total = sources.reduce((sum, source) => sum + size(source), 0)
  for (const source of sources) {
    if (total <= attentionLimit) break
    total -= size(source)
    groups[source] = 'overflow'
  }
}

export type DiscoveryHealth = Record<AttentionSource, 'ok' | 'missing' | 'error'> & { failedSessionIds?: readonly string[] }

export function sessionSource(id: string): AttentionSource | undefined {
  const split = id.indexOf(':')
  if (split < 1) return
  const product = id.slice(0, split)
  if (product === 'antigravity-cli') return 'antigravity'
  if (product === 'codex' || product === 'claude' || product === 'antigravity') return product
}

export function shortSessionId(id: string): string | undefined {
  return id.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/giu)?.at(-1)?.slice(-8)
}

/** 去掉日志改写次数，只留文件本身的身份。 */
export const physicalIdentity = (identity: string) => identity.replace(/^(\d+:\d+):\d+$/u, '$1')

/** 清单、静默基线和托盘共用同一条记录及块位置。 */
export function attentionRecord(id?: string) {
  const match = /^(?:(?:approval|failure):)?(.*):((?:assistant|question|plan|permission|error):byte:(\d+):\d+)$/u.exec(id ?? '')
  if (match) return { identity: match[1]!, position: match[2]!, offset: Number(match[3]) }
}

export interface SessionAttentionReport {
  recordContent?: string
  project: string
  sessionId: string
  issueId?: string
  stepId?: string
  source: AttentionSource
  kind: 'error' | 'approval'
  nativeKind?: NativeKind
  stopped?: StoppedInfo
  question?: string
  summary?: string
  timeRecorded?: boolean
  at: number
}

export interface SessionCompletionReport {
  sessionId: string
  source: AttentionSource
  project: string
  at: number
  stopped?: StoppedInfo
}

export interface SessionFocus {
  sessionId: string
  stepId?: string
  issueId?: string
  at?: number
  openFailed?: true
  /** 打开整个会话的最新对话，不定位到某一条。 */
  whole?: true
}
