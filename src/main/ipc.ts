import type { DiscoveryHealth, SessionFocus, SessionAttentionReport, SessionCompletionReport } from '../shared/native-decision.ts'
import type { ChatBridge } from '../shared/chat.ts'
import type { AutoloopBridge } from '../shared/autoloop.ts'
import type { ApiCredit } from '../shared/api-credits.ts'
export type { ApiCredit, ApiCreditProvider, ApiCreditState } from '../shared/api-credits.ts'
export type { AutoloopCard, AutoloopDecision, AutoloopSnapshot, AutoloopAnswerResult } from '../shared/autoloop.ts'

/** Plain usage snapshot shared across the preload boundary. */
export interface LocalQuota { group?: 'Gemini' | 'Claude/GPT'; usedPercent: number; observedAt: number; windowMinutes?: number; resetsAt?: number; source: 'codexbar'; label?: string }
type LocalCost = { amount: number; currency: string; kind: 'estimate' } & (
  { scope: 'today'; dayKey: string } | { scope: 'last30days' }
)
/** One local calendar day of provider usage. A day carries tokens, an estimated cost, or both. */
export interface LocalDailyUsage { dayKey: string; tokens?: number; costUSD?: number }
/** `incomplete`：用量和金额没算全，只能当下限看：缺派活那份、那份是旧的，或有的日子只有其中一项。 */
export interface LocalUsage { incomplete?: true; groupedQuotas?: true; creditsRemaining?: number; creditsObservedAt?: number; daily?: LocalDailyUsage[]; tokens?: number; tokenScope?: 'observed' | 'last30days'; tokenObservedAt?: number; todayTokens?: number; todayKey?: string; latestTokenAt?: number; partial?: boolean; observedAt?: number; quotas?: LocalQuota[]; cost?: LocalCost; state?: 'ok' | 'missing' | 'error' }
export type LocalUsageSnapshot = Partial<Record<'codex' | 'antigravity' | 'claude', LocalUsage>> & { widgetState?: 'pending' | 'not-installed'; widgetUpdatedAt?: number; apiCredits?: ApiCredit[];
  /** 派活的 Codex 用量第一次还没数完，左栏先显示少的那份。 */
  counting?: true }
/** Persistent standalone monitor switches. Every switch starts enabled. */
export type MonitorSwitch = 'error' | 'approval' | 'keepInTray' | 'codex' | 'claude' | 'antigravity'
export interface ExplainSettings { enabled: boolean; projects: string[]; sensitiveWords: string[]; monthTokens: number; monthLimit: number; month: string }
export type ExplainKeySource = 'own' | 'harness'
export type ExplainKeyArgs = [] | ['select', ExplainKeySource] | ['save', string] | ['delete']
export type ExplainKeyStatus = { source: ExplainKeySource; readable: boolean; ownSaved: boolean; harnessInstalled: boolean }
export type ExplainKeyResult = { ok: true; status: ExplainKeyStatus } | { ok: false; reason: 'invalidKey' | 'keySettings' }
export type ExplainAction = 'read' | 'edit' | 'write' | 'command' | 'other'
export interface ExplainQuestion {
  question: string
  options: { label: string; description?: string; multi?: boolean }[]
}
export interface ExplainActivity {
  sequence: ExplainAction[]
  failureCount: number
  lastFailed: boolean
  consecutiveFailures: boolean
  sameTypeRetry: boolean
  idleMinutes: number
}
export type ExplainRequest =
  | { kind: 'card'; cwd: string; parts: { questions: ExplainQuestion[] } }
  | { kind: 'activity'; cwd: string; parts: ExplainActivity }
export type ExplainResult = { ok: true; text: string; cached: boolean } |
  { ok: false; reason: 'off' | 'project' | 'sensitive' | 'budget' | 'network' | 'ownKey' | 'harnessKey' | 'keyRejected' | 'keyChanged' | 'quota' | 'timeout' | 'invalid' | 'busy' }
export type MonitorOption = 'quota' | 'done' | 'openAtLogin' | 'float'
export interface LocalMonitorSettings { explain: ExplainSettings; invalidCodexHomes?: readonly string[]; extraCodexHomes: readonly string[]; version: string; disabled: readonly MonitorSwitch[]; options: { /** 没装派活脚本时没有这一项。 */ float?: boolean; quota: boolean; done: boolean; openAtLogin: 'on' | 'off' | 'needs-approval' }; settingsFileDamaged?: boolean }
export type AddExplainProjectResult = LocalMonitorSettings | { ok: false; reason: 'sensitive' | 'project' }

export interface LocalInstallations { harness: boolean; assistantExecutable: boolean }

export interface MonitorProductApi {
  installations(): Promise<LocalInstallations | null>
  readonly generationMonitor?: {
    explain(request: ExplainRequest): Promise<ExplainResult>
    settings?: {
      explainKey(...args: ExplainKeyArgs): Promise<ExplainKeyResult>
      setExplain(enabled: boolean): Promise<LocalMonitorSettings>
      addExplainProject(cwd: string): Promise<AddExplainProjectResult>
      removeExplainProject(cwd: string): Promise<LocalMonitorSettings>
      addExplainWord(word: string): Promise<LocalMonitorSettings>
      removeExplainWord(word: string): Promise<LocalMonitorSettings>
      addCodexHome(): Promise<LocalMonitorSettings>
      removeCodexHome(path: string): Promise<LocalMonitorSettings>
      get(): Promise<LocalMonitorSettings>
      set(key: MonitorSwitch, enabled: boolean): Promise<LocalMonitorSettings>
      setOption(name: MonitorOption, enabled: boolean): Promise<LocalMonitorSettings>
    }
    openSession?: import('../shared/native-decision.ts').OpenSession
    chat?: ChatBridge
    autoloop?: AutoloopBridge
    dispatch?: import('../shared/dispatch.ts').DispatchBridge
    reportUsageAlerts: import('../shared/usage-alerts.ts').ReportUsageAlerts
    reportAttention(items: readonly SessionAttentionReport[], health: Record<'codex' | 'antigravity' | 'claude', 'ok' | 'missing' | 'error' | 'unchecked'>, failedSessionIds: readonly string[], pendingQuestionSessionIds?: readonly string[], completions?: readonly SessionCompletionReport[], dismissed?: readonly (readonly [sessionId: string, issueId: string])[]): Promise<boolean>
    onAttentionFocus(listener: (item: SessionFocus) => void): () => void
    health(): Promise<DiscoveryHealth | null>
    usage(): Promise<LocalUsageSnapshot | null>
    projectUsage(): Promise<import('../shared/project-usage.ts').ProjectUsage | null>
    processes(): Promise<import('../shared/generation-process.ts').GenerationProcesses | null>
    files(): Promise<readonly import('./listing-delta.ts').ListedLog[]>
    read(path: string, offset: number, max: number): Promise<import('../shared/log-slice.ts').LogSlice | null>
    readText(path: string, max: number): Promise<string | null>
    subscribe(listener: (revokedCodexHomes?: readonly string[]) => void): () => void
  }
}
