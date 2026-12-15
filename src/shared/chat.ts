/** 能从监控台发指令的 Agent。Antigravity 只读。 */
export type ChatAgent = 'codex' | 'claude'

/**
 * 目标会话不能接着说的原因。
 * running：日志显示本轮未结束；open-elsewhere：终端等其他窗口正开着这个会话；
 * read-only：Antigravity 等只读来源；subagent：子代理会话；missing：日志、目录或身份核对不上；unknown：状态读不准。
 */
export type ChatBlockReason = 'running' | 'open-elsewhere' | 'read-only' | 'subagent' | 'missing' | 'unknown'

/** Agent 不能用的原因：没找到命令行、没登录、登录方式不是本机订阅。 */
export type ChatAgentProblem = 'not-installed' | 'signed-out' | 'unsupported-login'

export interface ChatAgentState {
  readonly agent: ChatAgent
  readonly available: boolean
  readonly problem?: ChatAgentProblem
}

export interface ChatTarget {
  /** 界面里的会话 ID（产品:日志路径）。 */
  readonly sessionId: string
  /** 只读来源时为 null。 */
  readonly agent: ChatAgent | null
  readonly canResume: boolean
  readonly problem?: ChatAgentProblem
  readonly reason?: ChatBlockReason
}

/**
 * starting：子进程已启动、尚未确认收到；sent：已发出、等待回复；done：本轮结束；
 * failed：失败；cancelled：已停止；unknown：投递或执行结果无法确认，不会自动重发。
 */
export type ChatPhase = 'starting' | 'sent' | 'done' | 'failed' | 'cancelled' | 'unknown'

export type ChatError =
  | 'busy' | 'open-elsewhere' | 'not-installed' | 'signed-out' | 'quota' | 'permission'
  | 'stale' | 'multiple-approvals' | 'duplicate-session' | 'unsupported-login' | 'timeout' | 'launch' | 'invalid' | 'missing' | 'quitting'

export interface ChatTask {
  readonly taskId: string
  readonly requestId: string
  readonly mode: 'resume'
  readonly agent: ChatAgent
  readonly sessionId: string
  readonly pid?: number
  readonly delivered?: true
  readonly phase: ChatPhase
  readonly error?: ChatError
  readonly startedAt: number
  readonly signal?: string
  readonly exitCode?: number
  readonly endedAt?: number
}

export interface ChatState {
  readonly agents: readonly ChatAgentState[]
  /** 批量探测返回的会话状态，与传入 ID 顺序一致。 */
  readonly targets?: readonly ChatTarget[]
  /** 单个 ID 的探测结果。 */
  readonly target?: ChatTarget
  /** 本应用启动、仍在跑或最近结束的任务。 */
  readonly tasks: readonly ChatTask[]
}

export type ChatDecision = { readonly kind: 'question'; readonly id: string; readonly at: number | null; readonly digest: string }
export type ChatSendRequest = { readonly requestId: string; readonly mode: 'resume'; readonly sessionId: string; readonly decision: ChatDecision; readonly choice: 'continue' | number }
export type ChatSendResult = { readonly ok: true; readonly task: ChatTask } | { readonly ok: false; readonly error: ChatError }

/** 正文上限（UTF-8 字节）。 */
export const CHAT_TEXT_LIMIT = 32 * 1024

/** 暴露给窗口的 `window.dshDesktop.generationMonitor.chat`。 */
export interface ChatBridge {
  state(sessionId?: string | readonly string[]): Promise<ChatState>
  send(request: ChatSendRequest): Promise<ChatSendResult>
  /** 任务状态变化时推送，返回取消订阅函数。 */
  subscribe(listener: (task: ChatTask) => void): () => void
}
