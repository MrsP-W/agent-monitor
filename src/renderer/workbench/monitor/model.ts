import type { DiscoveryHealth, SessionFocus, SessionAttentionReport, SessionCompletionReport } from '../../../shared/native-decision.ts'
import type { ApiCredit } from '../../../shared/api-credits.ts'
import type { GenerationProcesses } from '../../../shared/generation-process.ts'
import type { LogSlice } from '../../../shared/log-slice.ts'
/**
 * 只读查看 Codex、Antigravity 和 Claude Code 的本地代码生成日志。
 * 三款产品的会话即使编号相同也分别展示。
 */
import { sessionDecisionExpired } from '../../../shared/chat-decision.ts'

/** Which product wrote the session. */
export type MonitorAgent = 'codex' | 'antigravity' | 'claude'

/** Where that product was running. */
export type MonitorSurface = 'desktop' | 'exec' | 'subagent' | 'app' | 'cli'

/** One trace row. */
export type MonitorAction = 'read' | 'command' | 'write' | 'edit'

/** Whether a session or step is still moving. */
export type MonitorStatus = 'running' | 'done' | 'error' | 'unknown'

/** One read, command, write, or edit. */
export interface MonitorStep {
  /** 写入这条记录时的工作目录。 */
  readonly sourceCwd?: string
  /** Stable identity inside the session. */
  readonly id: string
  /** Unix epoch milliseconds. */
  readonly at: number
  /** False when the source did not provide a timestamp. */
  readonly atRecorded?: boolean
  /** What the row shows. */
  readonly action: MonitorAction
  /** File path or command text. */
  readonly label: string
  /** 文件工具未记录路径时，label 是界面上的动作占位文案。 */
  readonly labelIsPlaceholder?: true
  readonly callId?: string
  /** Shell source retained even when a command is classified as a file operation. */
  readonly command?: string
  /** 助手自己写的一句说明：这条命令在做什么。Claude 的命令会带；认不出原因的报错也用它带上原文。界面优先显示它。 */
  readonly note?: string
  /** Step lifecycle. */
  readonly status: MonitorStatus
  /** 这一步导致该轮会话出错停下；会话后续重新开工后仍保留此标记，不再算进「过程中报错」。 */
  readonly terminalError?: true
}

/** A file written or edited during the session. */
export interface MonitorFile {
  /** Path as recorded by the agent. */
  readonly path: string
  /** Last path segment. */
  readonly name: string
  /** Current text, empty until a read succeeds. */
  readonly content: string
  /** The file changed a few seconds ago, or its write is still running. */
  readonly fresh: boolean
  /** Whether the latest touch created or edited it. */
  readonly action: 'write' | 'edit'
  /** Unix epoch milliseconds of the latest touch. */
  readonly at: number
}

/** Text the session read, or the file text before an edit. */
export interface MonitorRead {
  /** Path from the log. The label uses only the final filename. */
  readonly path: string
  /** Final filename. */
  readonly name: string
  /** Read result or pre-edit text captured from the log. */
  readonly content: string
  /** Unix epoch milliseconds of the read, when the log has one. */
  readonly at?: number
}

/** One unresolved issue; id remains stable while the same issue is pending. */
export interface MonitorAttention {
  /** 写入这条记录时的工作目录。 */
  readonly sourceCwd?: string
  readonly callId?: string
  readonly id: string
  readonly kind: 'error' | 'approval'
  readonly at: number
  readonly stepId?: string
  readonly timeRecorded?: boolean
  readonly step?: MonitorStep
  readonly label?: string
  readonly native?: import('../../../shared/native-decision.ts').NativeDecision
  readonly stopped?: import('../../../shared/failure-text.ts').StoppedInfo
}

export function currentSessionIssues(session: MonitorSession, now: number) {
  const issues = session.attentions ?? (session.attention ? [session.attention] : [])
  return issues.filter(issue => issue.timeRecorded === false || !sessionDecisionExpired(issue.at, now))
}

/** One local agent session, including a nested subagent. */
export interface MonitorSession {
  readonly logVersion?: string
  /** Product-scoped identity. */
  readonly id: string
  /** Codex or Antigravity. */
  readonly agent: MonitorAgent
  /** Desktop, exec, subagent, app, or CLI. */
  readonly surface: MonitorSurface
  /** 入口待确认，原生选择题和回合末提问暂缓上报托盘。 */
  readonly awaitingCodexMeta?: true
  readonly codexEntryUnconfirmed?: true
  readonly claudeTurnUnconfirmed?: true
  /** First user request, or a short fallback. */
  readonly title: string
  /** Working directory, possibly empty. */
  readonly cwd: string
  /** 连续日志中核实的会话授权目录。 */
  readonly verifiedCwd?: string
  /** Unix epoch milliseconds. */
  readonly startedAt: number
  /** Session lifecycle. */
  readonly status: MonitorStatus
  /** The user request shown above the trace. */
  readonly prompt: string
  /** Actionable evidence: unresolved failure or a pending explicit question. */
  readonly attention?: Omit<MonitorAttention, 'id'> & { readonly id?: string }
  readonly attentions?: readonly MonitorAttention[]
  /** Count of distinct visible assistant messages observed in this transcript. */
  readonly replyCount?: number
  /** 本回合由中台派活，通过中台请求提醒。 */
  readonly hubDispatched?: true
  /** 本回合由非交互命令发送。 */
  readonly nonInteractive?: true
  /** 扫描到的最后一条待答线索。null 表示扫描已清除旧线索。 */
  readonly decisionMessage?: MonitorMessage | null
  /** Changes observed after the transcript was first discovered. */
  readonly liveActivityCount?: number
  readonly successAt?: number
  /** 最近一轮明确结束的时间（正常完成、失败、中止或退出），供子任务判定是否早于主对话停下。 */
  readonly endedAt?: number
  /** 最近一轮正常结束的时间和目录。在跑、中止、失败、拒答或截断时没有。 */
  readonly completion?: { readonly at: number; readonly sourceCwd?: string }
  /** 助手自己列的步骤清单，还没走完时才有；current 是手上这一步，at 是从几点开始的，没记时间时是 0。 */
  readonly plan?: { readonly steps: readonly { readonly text: string; readonly done: boolean }[]; readonly current: number; readonly at: number }
  /** 停下来等派到后台的活，两小时内显示「在等后台的活」，这时不带 completion。 */
  readonly background?: true
  /** 派到后台的活还没回来（不受两小时显示时限影响），用于保持未完成并在进度列表里继续列为停着。 */
  readonly backgroundPending?: true
  /** 已有真实用户输入（含仅发图片）开过工，供进度列表区分真正开工的会话与空壳日志。 */
  readonly userStarted?: true
  /** 这一轮的结果：助手收尾时报的小结，没写时是最后那段话的头一行。他下一次说话前都算数。 */
  readonly recap?: string
  readonly activityAt?: number
  readonly lastRecordedAt?: number
  /** Parent session id when this row is a subagent. */
  readonly parentId?: string
  /** Trace rows, oldest first, capped. */
  readonly steps: readonly MonitorStep[]
  /** Index where the open turn began in steps. Negative when earlier steps of this turn were evicted. */
  readonly openTurnStart?: number
  /** Files touched by write or edit steps. */
  readonly files: readonly MonitorFile[]
  /** Read results and pre-edit text. Omitted when the log has none. */
  readonly reads?: readonly MonitorRead[]
}

/** 使用者自己开的会话。子代理归在开它的会话里，数会话时不算。 */
export const isMainSession = (session: Pick<MonitorSession, 'parentId' | 'surface'>): boolean => session.parentId === undefined && session.surface !== 'subagent'

/** 每家有几个会话，不含子代理。 */
export function mainSessionCounts(sessions: readonly MonitorSession[]): Record<MonitorAgent, number> {
  const counts = { codex: 0, antigravity: 0, claude: 0 }
  for (const session of sessions) if (isMainSession(session)) counts[session.agent]++
  return counts
}

/** 本地会话中可见的消息或工具记录。 */
export interface MonitorMessage {
  /** 写入这条记录时的工作目录。 */
  readonly sourceCwd?: string
  readonly startsTurn?: true
  /** 通知所属记录的字节起点，渲染时将同一记录的通知文本折成一行。 */
  readonly notificationOffset?: number
  readonly id: string
  readonly role: 'user' | 'assistant' | 'tool'
  readonly kind?: 'call' | 'result'
  readonly toolName?: string | undefined
  readonly callId?: string | undefined
  readonly status?: 'error' | 'done' | 'running' | undefined
  readonly text: string
  readonly at: number | null
}

/** Message window for one local session. */
export interface MonitorConversation {
  readonly sessionId: string
  readonly messages: readonly MonitorMessage[]
  readonly limited: boolean
  /** This read failed. Messages retain the last successful window for this file identity. */
  readonly error?: boolean
}

/** An observed provider limit; a missing reading is never interpreted as zero. */
export interface MonitorQuota { readonly group?: 'Gemini' | 'Claude/GPT'; readonly usedPercent: number; readonly observedAt: number; readonly windowMinutes?: number; readonly resetsAt?: number; readonly source: 'codexbar' | 'codex-log'; readonly label?: string }
/** Local usage is a measured subset, not a provider invoice. */
export interface MonitorUsageSource {
  /** Ascending local days from CodexBar, at most thirty and never later than the day of the read. */
  readonly daily?: readonly { readonly dayKey: string; readonly tokens?: number; readonly costUSD?: number }[]
  readonly tokens?: number
  readonly tokenScope?: 'observed' | 'last30days'
  readonly tokenObservedAt?: number
  /** Tokens measured locally for the local day `todayKey`. A lower bound: logs and databases miss what they did not record. */
  readonly todayTokens?: number
  readonly todayKey?: string
  readonly latestTokenAt?: number
  readonly partial?: boolean
  /** 用量和金额没算全，只能当下限看：缺派活那份、那份是旧的，或有的日子只有其中一项。 */
  readonly incomplete?: true
  readonly observedAt?: number
  readonly groupedQuotas?: true
  readonly creditsRemaining?: number
  readonly creditsObservedAt?: number
  readonly quotas?: readonly MonitorQuota[]
  readonly cost?: { readonly amount: number; readonly currency: string; readonly kind: 'estimate' | 'billed' } & (
    { readonly scope: 'today'; readonly dayKey: string } | { readonly scope: 'session' | 'last30days' }
  )
  readonly state?: 'ok' | 'missing' | 'error'
}
export type MonitorUsageSnapshot = Partial<Record<MonitorAgent, MonitorUsageSource>> & {
  readonly lastLogQuotaAt?: number
  readonly widgetQuotaAt?: number
  readonly widgetState?: 'loading' | 'pending' | 'not-installed'
  readonly widgetUpdatedAt?: number
  readonly apiCredits?: readonly ApiCredit[]
  /** 派活的 Codex 用量第一次还没数完：过几秒再问一次。 */
  readonly counting?: true
}

/** The page's current local picture. */
export type MonitorSourceStatus = 'ok' | 'missing' | 'error' | 'unchecked'
export interface MonitorSourceHealth {
  readonly status: MonitorSourceStatus
  readonly lastSuccess?: Pick<import('zustand/vanilla').StoreApi<number | undefined>, 'getState' | 'subscribe'>
  readonly lastActivity?: number
  /** 日志检查或读取失败时，保留目录本身的扫描状态供托盘逐会话更新。 */
  readonly directoryStatus?: MonitorSourceStatus
}

export interface MonitorSnapshot {
  /** Newest sessions first. */
  readonly sessions: readonly MonitorSession[]
  readonly usage?: MonitorUsageSnapshot
  readonly failedSessionIds?: readonly string[]
  readonly pendingQuestionSessionIds?: readonly string[]
  readonly resumeTasks?: readonly import('../../../shared/chat.ts').ChatTask[]
  readonly ready?: boolean
  /** Running sessions plus executing workers without a linked session. */
  readonly running: number
  readonly conversations?: Readonly<Record<string, MonitorConversation>>
  readonly health?: Readonly<Record<MonitorAgent, MonitorSourceHealth>>
  readonly processes?: GenerationProcesses | null
}

/** Snapshot used before the first successful read. */
export const EMPTY_MONITOR: MonitorSnapshot = { sessions: [], running: 0 }

/** Maximum number of recent messages and Codex occurrence identities retained per conversation. */
export const MONITOR_MESSAGE_CAP = 400

/** 放不下时先丢最旧的工具记录，留住提问和回复；说的话本身就放不下时，最近的工具记录仍留这么多条。 */
export const MONITOR_KEPT_TOOLS = 100

/** How much of one log file a single read may pull. */
export const MONITOR_READ_MAX = 1_500_000

/** How much of a generated source file the page may show. */
export const MONITOR_FILE_MAX = 120_000

/** A listed log the host is willing to read. */
export interface MonitorLog {
  /** Absolute path of a JSONL log. */
  readonly path: string
  /** Product that owns the file. */
  readonly product: 'codex' | 'antigravity' | 'antigravity-cli' | 'claude'
  /** Opaque generation marker changes when the discovered file is replaced. */
  readonly identity: string
  readonly cursorRevision?: number
  readonly printDispatchTimes?: readonly number[]
  readonly size: number
  readonly stamp: string
}

/** Host file bridge. Every method is read-only and already path-filtered. */
export interface MonitorBridge {
  chat?: import('../../../shared/chat.ts').ChatBridge
  usage(): Promise<MonitorUsageSnapshot | null>
  reportAttention?(items: readonly SessionAttentionReport[], health: Record<MonitorAgent, MonitorSourceStatus>, failedSessionIds: readonly string[], pendingQuestionSessionIds?: readonly string[], completions?: readonly SessionCompletionReport[], dismissed?: readonly (readonly [sessionId: string, issueId: string])[]): Promise<boolean>
  onAttentionFocus?(listener: (item: SessionFocus) => void): () => void
  health?(): Promise<DiscoveryHealth | null>
  projectUsage?(): Promise<import('../../../shared/project-usage.ts').ProjectUsage | null>
  /** 立项和默认分工；没有这项能力的宿主不提供。 */
  dispatch?: import('../../../shared/dispatch.ts').DispatchBridge
  processes?(): Promise<GenerationProcesses | null>
  /** JSONL logs worth tailing. */
  files(): Promise<readonly MonitorLog[]>
  /**
   * Read bytes from a log as text.
   * @param path - log path returned by {@link MonitorBridge.files}.
   * @param offset - byte offset.
   * @param max - maximum bytes.
   * A growing slice reports the size before the read in sizeBeforeGrowth. Its bytes can advance the cursor independently.
   * @returns 以完整 UTF-8 字符结尾的原始字节和描述符版本； or null when the slice is unavailable or a concurrent rewrite invalidates it.
   */
  read(path: string, offset: number, max: number): Promise<LogSlice | null>
  /**
   * Read a generated source file.
   * @param path - project path named by a write or edit.
   * @param max - maximum characters.
   * @returns text, or null when the file cannot be read.
   */
  readText(path: string, max: number): Promise<string | null>
  /**
   * Hear that a watched log directory changed.
   * @param listener - called after a filesystem event.
   * @returns unsubscribe.
   */
  subscribe(listener: (revokedCodexHomes?: readonly string[]) => void): () => void
}

export type { AutoloopCard, AutoloopDecision, AutoloopSnapshot, AutoloopAnswerResult, AutoloopBridge } from '../../../shared/autoloop.ts'
export type { ApiCredit, ApiCreditProvider, ApiCreditState } from '../../../shared/api-credits.ts'
