import { SourceDirectories } from './source-cwd.ts'
export { codexSurface } from './codex-conversation.ts'
import { antigravityChatMessage, antigravityToolIds, antigravityCwd, antigravityUserInput, AntigravitySteps } from './antigravity-steps.ts'
import { recordId, sessionDecisionExpired, sessionDecisionLifetime } from '../../../shared/chat-decision.ts'
import { logRunning } from './running.ts'
import { ACTIVITY_MS } from '../../../shared/generation-process.ts'
import { nativeLabels, type NativeKind, type NativeQuestion } from '../../../shared/native-decision.ts'
import { safeToolText } from './tool-text.ts'
import { classifyUserText } from '../vendor/agent-timeline/claude.mjs'
import { decisionMessage, decisionUpdate, parseAutoloopAsks } from './autoloop-messages.ts'
import { acceptsCodexHeader, codexSurface, codexHeaderMetadata, CodexMessageOccurrences } from './codex-conversation.ts'
import { hiddenCodexPrompt, isContextDump, isInternal, questionReply } from './prompt-tags.ts'
import { claudeUserBlock, explicitTitleText, humanText, visibleUserText, withoutAttachmentHeader } from './fold.ts'
import { equalFields } from './equal.ts'
import { describeFailure, type FailureEvidence } from './failure.ts'
import { lineBreak, logLineBytes } from './tail.ts'
import type {
  MonitorAction,
  MonitorAgent,
  MonitorAttention,
  MonitorFile,
  MonitorLog,
  MonitorMessage,
  MonitorSession,
  MonitorStatus,
  MonitorStep,
  MonitorSurface,
} from './model.ts'

export type LogSource = Pick<MonitorLog, 'product' | 'path' | 'identity' | 'printDispatchTimes'>

type CodexCall = { callId: string; wrapper?: boolean }

/** Mutable session accumulated from one log. */
export interface LogDraft {
  identity: string
  logVersion?: string
  /** Product-scoped id, stable for the file. */
  id: string
  agent: MonitorAgent
  surface: MonitorSurface
  title: string
  cwd: string
  sources: SourceDirectories
  startedAt: number
  status: MonitorStatus
  prompt: string
  claudeTurnUnconfirmed?: true
  claudeSurfaceUnconfirmed?: true
  claudeRecordPending?: true
  skippingRecord?: true
  /** 原始首条提问只判一次派活，独立于展示用的首条正文。 */
  sawDispatchPrompt?: true
  hubDispatched?: boolean | undefined
  nonInteractive?: boolean
  claudeInteractive?: true
  /** 调用位置决定卡号和时效，同编号的展示回执决定是否列卡。 */
  claudeNextStep?: {
    issue: MonitorAttention
    offset: number
    shown: boolean
    turnEnded: boolean
    messages: Set<string>
    nextTurnOffset?: number
  }
  claudeNextStepIds?: Set<string>
  plan?: MonitorSession['plan']
  /** 他后来又说了话、清单还没动过：这一轮要是就这么结束，说明已经换了事，旧清单不再算数。 */
  planStale?: boolean
  /** 换了事以后旧清单先收起来，助手再动它才重新显示。 */
  planHidden?: boolean
  /** 派到后台、还没说结束的活：各自开始的时间和写在哪。 */
  background?: Map<string, { at: number; offset: number }>
  /** 后台有一件回来了，助手下一次开口就是接着做。 */
  backgroundBack?: true
  /** 后台还有活就先停下的，记停下的时间；助手回来接着做之前都算在等。 */
  waitingAt?: number
  /** 进入后台等待那条记录的字节位置，中间有跳读缺口时用来判断等待还作不作数。 */
  waitingOffset?: number
  recap?: string
  /** 这一轮最近一段正文，没写收尾小结时拿它当结果。 */
  reply?: string
  /** 已经算过的清单和收尾调用，重复写入的不再算一遍。 */
  progressCalls?: Set<string>
  /** 清单和小结最近一次整份写下的位置，中间有读不到的记录时用来判断还作不作数。 */
  progressOffset?: number
  claudeCwdOffset?: number
  claudeUserOffset?: number
  codexUserTurn?: string | number
  /** 最近一条 Codex 真人输入的正文、已见层位与标识信息，用来区分新输入与完成后跨层补写。 */
  codexLastUser?: { text: string; layers: number; hasId: boolean; turn?: string | number }
  /** Codex session id used only to nest subagents. */
  metaId: string
  /** Parent Codex session id from the log, not yet resolved. */
  parentMetaId: string
  /** 首条会话元数据确定线程身份，同线程续跑时可以更换入口。 */
  sawMeta: boolean
  /** 首次跳读是否查完可能含有入口变更的区段。 */
  codexEntryScan?: 'complete' | 'limited' | 'pending'
  historyHeader?: { metadata: NonNullable<ReturnType<typeof codexHeaderMetadata>>; end: number }
  codexMetaMissingSince?: number
  /** 最近一次同线程会话头对应的入口，决定这一轮的原生选择题能否回答。 */
  codexTurnSurface?: MonitorSurface
  steps: MonitorStep[]
  files: MonitorFile[]
  reads: { path: string; name: string; content: string; at: number }[]
  /** An explicit thread name from the log. A later prompt must not replace it. */
  titleLocked: boolean
  terminal: boolean
  pendingTools: Map<string, string>
  /** Command metadata for visible Codex steps. Standalone end events have no linked call ID. */
  codexCalls: Map<string, CodexCall>
  replaying?: boolean
  pendingApprovals: Map<string, MonitorAttention>
  /** Synchronous Codex calls can finish with a tool result. An async acknowledgement keeps the card open. */
  syncQuestions: Set<string>
  /** Async calls awaiting acknowledgement or user reply. Only accepted calls appear in pendingApprovals. */
  asyncQuestions: Map<string, MonitorAttention>
  planMessageId?: string
  failedSteps: Set<number>
  closedThroughStep?: number
  /** 等你处理只记录会话明确的终态失败（含超时、登录、额度）。工具退出码只进入事件记录。
   * 批准和回合末问题由卡点提供；监控台续跑采用主进程实际返回的终态。 */
  failure?: MonitorAttention
  successAt?: number
  /** 最近一轮明确结束的时间（正常完成、失败、中止或退出），仅在日志记了时间时保存。 */
  endedAt?: number
  /** 已有真实用户输入（含仅发图片）开过工。 */
  userStarted?: true
  /** 这一轮怎么结束的：正常结束记时间和目录，中止、失败、拒答或截断记 null，还没结束不记。 */
  completion?: MonitorSession['completion'] | null
  currentTimeRecorded: boolean
  pendingExecWrappers: Set<string>
  turnStart: number
  replyIds: Set<string>
  replyCount: number
  decision?: MonitorMessage | undefined
  decisionPosition?: number
  liveActivityCount: number
  agSteps?: AntigravitySteps
  codexReplies?: CodexMessageOccurrences
  userTurnIds: Set<string>
  activityAt?: number
  lastActivity: number
  lastRecordedAt: number
  /** 未显式指定读取位置时，记录下一条 Codex 消息的字节位置。 */
  nextByte?: number
  /** Sequence across incremental reads, for stable event identities. */
  nextSequence: number
  /** Original values of steps changed or evicted while folding the current record. */
  priorSteps: Map<string, MonitorStep | undefined>
  published?: { session: MonitorSession; sequence: number; from: number; until: number }
  /** Most recent correlated Claude tool result. */
  lastToolOutcome: MonitorStatus
  usageTokens?: number
  usageAt?: number
  quota?: { usedPercent: number; observedAt: number; windowMinutes?: number; resetsAt?: number }[]
  claudeUsage: Map<string, { tokens: number; at: number }>
}


const FRESH_FILE_MS = 20_000
const STEP_CAP = 80
/** 命令说明最多留多少字，一行放得下。 */
const STEP_NOTE_MAX = 80
const READ_BINS = new Set(['cat', 'head', 'tail', 'bat', 'less', 'sed'])

/**
 * Evict the first inserted key after a monitor log cache exceeds its limit.
 * @param entries - call, message or usage cache. Empty caches stay empty.
 */
export function deleteOldestKey<K>(entries: Map<K, unknown> | Set<K>): void {
  const oldest = entries.keys().next()
  if (!oldest.done) entries.delete(oldest.value)
}

/**
 * @param windows - quotas from a single Codex usage event.
 * @returns their common observation time, or undefined when there are no windows.
 */
export function quotaSampleTime(windows: LogDraft['quota']): number | undefined {
  return windows?.[0]?.observedAt
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  // 只读解析出的字段，同一行会从多处取值。
  return value as Record<string, unknown>
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function timeOf(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value === '') return fallback
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? fallback : parsed
}

/** 各家日志记时间用的字段不一样。 */
const rowTime = (row: Record<string, unknown>) => row.timestamp ?? row.time ?? row.created_at ?? record(row.payload)?.timestamp

function fileName(path: string): string {
  const parts = path.split(/[/\\]/u).filter(part => part !== '')
  return parts.at(-1) ?? path
}

function looksLikePath(token: string): boolean {
  return token !== '' && !token.startsWith('-') && (token.includes('/') || token.includes('.'))
}

/** Classify a shell command as a read, a write, or a plain command. */
export function classifyCommand(command: string): { action: MonitorAction; label: string } {
  const trimmed = command.trim()
  const redirect = /(?:^|[\s;])>{1,2}\s*([^\s;|&]+)/u.exec(trimmed)
  const target = redirect?.[1]?.replace(/^["']|["']$/gu, '')
  if (target !== undefined && target !== '/dev/null' && looksLikePath(target)) return { action: 'write', label: target }
  const tokens = trimmed.split(/\s+/u).filter(token => token !== '')
  const bin = fileName(tokens[0] ?? '')
  const file = tokens.find((token, index) => index > 0 && looksLikePath(token) && !token.includes('>') && token !== '/dev/null')
  if (READ_BINS.has(bin) && file !== undefined) return { action: 'read', label: file }
  return { action: 'command', label: trimmed.slice(0, 160) }
}

function commandText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.filter((item): item is string => typeof item === 'string').join(' ')
}

const SHELL_COMMAND_PREFIX = /^(?:\S*\/)?(?:sh|bash|zsh)\s+-l?c\s+/u

export function normalizedCodexCommand(value: unknown): string {
  let command = commandText(value).trim()
  if (Array.isArray(value)) {
    // In argv the script is already unquoted. Extra arguments can affect its result.
    if (value.length !== 3 || SHELL_COMMAND_PREFIX.exec(command)?.[0].trimEnd() !== commandText(value.slice(0, 2))) return command
    command = textOf(value[2]).trim()
  }
  for (let prefix = SHELL_COMMAND_PREFIX.exec(command); prefix; prefix = SHELL_COMMAND_PREFIX.exec(command)) {
    const script = command.slice(prefix[0].length)
    if (script.startsWith("'") || script.startsWith('"')) {
      const quoted = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")$/su.exec(script)
      if (!quoted) return command
      command = (quoted[1] ?? quoted[2]!.replace(/\\(["\\$`])|\\\n/gu, '$1')).trim()
    } else command = script
  }
  return command
}

/** Only call for agent-level error records, never tool output or assistant prose. */
function openTurn(draft: LogDraft) {
  draft.terminal = false
  delete draft.completion
  delete draft.endedAt
  delete draft.waitingAt
  delete draft.waitingOffset
  delete draft.backgroundBack
}

/** 报错以后又出现这些，说明它自己接着做了，不算停下。 */
const carriesOn = new Set(['user_message', 'user', 'item_started', 'item_completed', 'reasoning', 'agent_reasoning', 'agent_message',
  'function_call', 'custom_tool_call', 'tool_call', 'exec_command_begin'])
function goOn(draft: LogDraft) {
  if (!draft.failure) return
  delete draft.failure
  openTurn(draft)
}

function failTurn(draft: LogDraft, at: number, offset: number, evidence: FailureEvidence, position = offset) {
  const { label, raw, stopped } = describeFailure(evidence, draft.currentTimeRecorded ? at : undefined)
  const id = recordId(draft.identity, offset, 'error'), earlier = draft.failure
  draft.decision = undefined
  draft.decisionPosition = position
  clearUnacknowledgedQuestions(draft)
  draft.terminal = true
  draft.completion = null
  if (draft.currentTimeRecorded) draft.endedAt = at
  else delete draft.endedAt
  draft.status = 'error'
  pushStep(draft, { id, at, action: 'command', label, status: 'error', terminalError: true, ...(raw && { note: `${label}：${raw}` }) })
  // 同一轮接连写下几条报错算同一次停下，只提醒一次；先写明的原因和恢复时间留着。
  if (earlier) {
    if (earlier.stopped?.reason === 'error' || (earlier.stopped?.resetsAt === undefined && stopped.resetsAt !== undefined)) draft.failure = { ...earlier, label, stopped }
    return
  }
  draft.failure = { id: 'failure:' + id, kind: 'error', at, stepId: id, label, timeRecorded: draft.currentTimeRecorded, stopped,
    ...(draft.sources.record && { sourceCwd: draft.sources.record }) }
}

/** 同一轮可能先后写下两条结束记录，以第一条为准。 */
function completeTurn(draft: LogDraft, at: number, normal = true) {
  delete draft.failure
  clearUnacknowledgedQuestions(draft)
  draft.terminal = true
  draft.status = 'done'
  if (draft.currentTimeRecorded) draft.successAt = at
  // 仍在等后台任务（尚未收到真实助手内容重开回合）时，任何收尾记录都不能给完成资格，也不覆盖停下时间。
  if (draft.waitingAt !== undefined) {
    draft.completion = null
    if (draft.endedAt === undefined && draft.currentTimeRecorded) draft.endedAt = at
    return
  }
  if (draft.completion === undefined) {
    // 活还在后台、也没写收尾小结，只是停下来等，不算做完；两小时只影响界面显示，不改变未完成。
    if (!draft.recap && draft.background?.size) draft.waitingAt = at
    if (draft.currentTimeRecorded) draft.endedAt = at
    else delete draft.endedAt
    draft.completion = draft.waitingAt === undefined && normal && draft.currentTimeRecorded && !(draft.agent === 'codex' && draft.codexTurnSurface === 'exec')
      ? { at, ...(draft.sources.record && { sourceCwd: draft.sources.record }) } : null
  }
}

function sameActivity(previous: MonitorStep | undefined, step: MonitorStep): boolean {
  return previous?.status === step.status && previous.action === step.action && previous.label === step.label &&
    previous.callId === step.callId && previous.labelIsPlaceholder === step.labelIsPlaceholder && previous.command === step.command && previous.note === step.note && previous.terminalError === step.terminalError
}

function rememberPriorStep(draft: LogDraft, id: string, previous: MonitorStep | undefined): void {
  if (!draft.priorSteps.has(id)) draft.priorSteps.set(id, previous)
}

function storeStep(draft: LogDraft, step: MonitorStep, existing: number): void {
  const previous = draft.steps[existing]
  if (!sameActivity(previous, step)) rememberPriorStep(draft, step.id, previous)
  if (existing >= 0) draft.steps[existing] = step
  else draft.steps.push(step)
}

function pushStep(draft: LogDraft, step: MonitorStep, call?: CodexCall): void {
  const sourceCwd = step.callId ? draft.sources.call(step.callId, 0).cwd : draft.sources.record
  step = { atRecorded: draft.currentTimeRecorded, ...(sourceCwd && {sourceCwd}), ...step }
  if (call && draft.agent === 'codex') draft.codexCalls.set(step.id, call)
  storeStep(draft, step, draft.steps.findIndex(item => item.id === step.id))
  if (draft.steps.length > STEP_CAP) {
    const removed = draft.steps.length - STEP_CAP
    for (const evicted of draft.steps.splice(0, removed)) {
      draft.codexCalls.delete(evicted.id)
      rememberPriorStep(draft, evicted.id, evicted)
    }
    draft.turnStart -= removed
  }
  if (step.labelIsPlaceholder || (step.action !== 'write' && step.action !== 'edit')) return
  const next: MonitorFile = {
    path: step.label,
    name: fileName(step.label),
    content: '',
    fresh: step.status === 'running',
    action: step.action,
    at: step.at,
  }
  const current = draft.files.find(item => item.path === step.label)
  if (current === undefined) draft.files.push(next)
  else {
    const index = draft.files.indexOf(current)
    draft.files[index] = { ...current, ...next, content: current.content }
  }
}

function rememberContent(draft: LogDraft, path: string, content: string): void {
  const file = draft.files.find(item => item.path === path)
  if (file === undefined || content === '') return
  const index = draft.files.indexOf(file)
  draft.files[index] = { ...file, content }
}

export function toolAction(name: string): MonitorAction | undefined {
  const normalized = name.toLowerCase()
  if (normalized === 'read_file' || normalized === 'read' || normalized === 'view_file' || normalized === 'grep_search' || normalized === 'list_dir') return 'read'
  if (normalized === 'run_command' || normalized === 'shell' || normalized === 'exec' || normalized === 'bash'
    || normalized === 'local_shell' || normalized === 'exec_command' || normalized === 'container.exec') return 'command'
  if (normalized === 'write_file' || normalized === 'write_to_file' || normalized === 'write') return 'write'
  if (normalized === 'edit_file' || normalized === 'replace_file_content' || normalized === 'multi_replace_file_content'
    || normalized === 'edit' || normalized === 'apply_patch') return 'edit'
  return undefined
}

function argPath(args: Record<string, unknown>): string {
  return textOf(args.Path) || textOf(args.path) || textOf(args.AbsolutePath) || textOf(args.TargetFile)
    || textOf(args.file_path) || textOf(args.filePath) || textOf(args.target_file) || textOf(args.SearchPath) || textOf(args.DirectoryPath)
}

export function fileToolTarget(action: 'read' | 'edit' | 'write', args: Record<string, unknown>) {
  const path = argPath(args)
  if (path && path !== 'null') return { text: path, path: true }
  return { text: action === 'read' ? '读取文件' : action === 'edit' ? '编辑文件' : '写入文件', path: false }
}

function argContent(args: Record<string, unknown>): string {
  return textOf(args.Content) || textOf(args.content) || textOf(args.contents) || textOf(args.new_string)
}

function firstFilled(read: (key: string) => string, keys: readonly string[]): string {
  for (const key of keys) {
    const value = read(key)
    if (value !== '') return value
  }
  return ''
}

function argOld(args: Record<string, unknown>): string {
  return firstFilled(key => textOf(args[key]), ['old_string', 'old_content'])
}

function clipText(value: string): string {
  return value.length > 80_000 ? value.slice(0, 80_000) : value
}

function outputText(value: unknown): string {
  if (typeof value === 'string') return value
  const body = record(value)
  if (body === undefined) return ''
  return firstFilled(key => textOf(body[key]), ['text', 'content', 'output'])
}

function readPreview(content: string) {
  let preview = content
  if (content.length > 96) {
    // 旧预览先截原文再折叠空白，凑满第 97 个码元就能确定省略号。
    let line = ''
    for (const [word] of clipText(content).matchAll(/\S{1,97}/gu)) {
      line += (line ? ' ' : '') + word
      if (line.length > 96) break
    }
    // 空字符串会让详情表直接跳过这一行。
    preview = line.length > 96 ? line.slice(0, 96) + '…' : line || ' '
  }
  // 切片可能引用整条记录，按原 UTF-16 码元复制也能保留截在代理对中间的结果。
  return preview.split('').join('')
}

function rememberRead(draft: LogDraft, path: string, content: string, at: number): void {
  if (content === '') return
  const next = { path, name: fileName(path), content: readPreview(content), at }
  const index = draft.reads.findIndex(item => item.path === path)
  if (index >= 0) draft.reads[index] = next
  else draft.reads.push(next)
}

function blockText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      const text = blockText(item)
      if (text !== '') parts.push(text)
    }
    return parts.join('\n')
  }
  const body = record(value)
  if (body === undefined) return ''
  return firstFilled(key => textOf(body[key]), ['text', 'message'])
}

function isLogFile(name: string): boolean {
  return /\.jsonl$/iu.test(name) || /^rollout-/iu.test(name)
}

export function isOnlyPath(value: string): boolean {
  return !/[\s<>]/u.test(value) && (value.includes('/') || value.includes('\\'))
}

/** How many characters of a conversation name the monitor shows. */
export const CONVERSATION_TITLE_MAX = 24

/** 本机的完整路径，第一组是最后一段。只认系统里真有的开头，“手机/桌面/平板”和标签里的斜杠不算。 */
const FULL_PATH = /(?<![\w./~-])(?:~|\/(?:Users|home|root|private|tmp|var|opt|etc|usr|Applications|Volumes|Library))(?:\/[^\s/<>，。；：、（）()「」'"`]+)*\/([^\s/<>，。；：、（）()「」'"`]+)\/?/gu

/**
 * 取标题的第一句话，最多显示 max 个字符；截短了末尾写「…」，不让人以为话就说到这里。
 */
export function abbreviateConversation(text: string, max = CONVERSATION_TITLE_MAX): string {
  // 先去掉密钥再截短，截到一半的网址密码就认不出来了。
  const safe = safeToolText(text.slice(0, 4000))
  // 完整路径只留最后一段：标题只有二十来个字，路径会把真正要说的事全挤掉。
  const flat = safe.replace(FULL_PATH, '$1').replace(/\s+/gu, ' ').trim()
  if (flat === '') return ''
  const end = flat.search(/[。！？；]/u)
  const clause = end > 0 ? flat.slice(0, end) : flat
  if (clause.length <= max) return clause
  return clause.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

/** 取第一行有效名称，跳过路径、日志名和工作目录名。 */
function titleFrom(text: string, cwd: string): string {
  const folder = fileName(cwd)
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (isLogFile(line)) continue
    if (isOnlyPath(line)) continue
    if (folder !== '' && line === folder) continue
    const title = abbreviateConversation(line)
    if (title !== '') return title
  }
  return ''
}

function promptTitle(text: string, cwd: string, agent: MonitorAgent): string {
  const plain = agent === 'codex' ? text : text.replace(/<\/?[A-Za-z_][\w:-]*>/gu, '\n')
  // Codex 附件提问只用请求正文命名，显式会话名不按提问格式拆分。
  const attachmentHeader = /^\s*# Files mentioned by the user:[ \t]*(?:\r?\n|$)/iu
  const requestHeader = /^## My request:[ \t]*(?:\r?\n|$)/imu
  return titleFrom(attachmentHeader.test(plain) ? plain.split(requestHeader).slice(1).join('\n') : plain, cwd)
}

function conversationTitle(payload: Record<string, unknown>): string {
  return firstFilled(key => textOf(payload[key]), ['title', 'name', 'thread_name', 'thread_title'])
}

const INJECTED_PROVENANCE = new Set(['developer_instructions', 'skills', 'agents_md', 'harness', 'tool'])

/** True when the message is a person, or the log does not say otherwise. */
function authoredByUser(payload: Record<string, unknown>): boolean {
  const meta = record(payload.internal_chat_message_metadata_passthrough)
  const items = meta?.content_item_metadata
  if (!Array.isArray(items)) return true
  let marked = false
  for (const item of items) {
    const type = textOf(record(record(item)?.provenance)?.type)
    if (type === '') continue
    marked = true
    if (!INJECTED_PROVENANCE.has(type)) return true
  }
  return !marked
}

function lockTitle(draft: LogDraft, text: string): void {
  const title = titleFrom(explicitTitleText(text, draft.agent), draft.cwd)
  if (title === '') return
  draft.title = title
  draft.titleLocked = true
}

const HUB_DISPATCH = /^(?:本轮通过后台 codex exec 运行[^\r\n]*\r?\n\s*)?Agent\s*自动化中台按规则「[^」\r\n]+」把这件活派给你/u

function rememberUser(draft: LogDraft, message: string): void {
  if (draft.agent !== 'claude' && !draft.sawDispatchPrompt) {
    const raw = message.trim()
    if (raw && !isContextDump(raw)) {
      draft.hubDispatched ??= HUB_DISPATCH.test(raw)
      draft.sawDispatchPrompt = true
    }
  }
  rememberPrompt(draft, message)
}

function rememberPrompt(draft: LogDraft, message: string): void {
  if (draft.prompt !== '') return
  const text = humanText(message, draft.agent)
  if (text === '' || (draft.agent !== 'codex' && isContextDump(text))) return
  storePrompt(draft, text)
}

function storePrompt(draft: LogDraft, text: string, title = promptTitle(text, draft.cwd, draft.agent)): void {
  draft.prompt = clipText(text)
  if (!draft.titleLocked && title !== '') draft.title = title
}

function addTool(
  draft: LogDraft, name: string, args: Record<string, unknown>, at: number, status: MonitorStatus, id: string, captured = '',
  call?: CodexCall,
): void {
  const callId = call?.callId
  const action = toolAction(name)
  if (action === undefined) return
  if (action === 'command') {
    const command = commandText(args.command) || textOf(args.cmd) || textOf(args.Command)
    const classified = classifyCommand(command === '' ? name : command)
    const note = textOf(args.description).replace(/\s+/gu, ' ').trim().slice(0, STEP_NOTE_MAX)
    pushStep(draft, { id, at, ...(callId && {callId}), action: classified.action, label: classified.label, ...(command && { command }), ...(note && { note }), status }, call)
    return
  }
  const target = fileToolTarget(action, args)
  const path = target.text
  pushStep(draft, { id, at, ...(callId && {callId}), action, label: path, status, ...(!target.path && { labelIsPlaceholder: true }) }, call)
  if (!target.path) return
  if (action === 'read') {
    const readText = argContent(args)
    rememberRead(draft, path, readText !== '' ? readText : captured, at)
  }
  if (action === 'edit') rememberRead(draft, path, argOld(args), at)

}

function parentFromMeta(payload: Record<string, unknown>): string {
  const direct = textOf(payload.parent_thread_id)
  const source = record(payload.source)
  const subagent = record(source?.subagent)
  const spawn = record(subagent?.thread_spawn)
  return textOf(spawn?.parent_thread_id) || direct
}

function codexCallStep(draft: LogDraft, callId: string): MonitorStep | undefined {
  return callId ? draft.steps.findLast(step => draft.codexCalls.get(step.id)?.callId === callId) : undefined
}

function applyCodexMeta(draft: LogDraft, payload: Record<string, unknown>, offset: number): void {
  const id = textOf(payload.id) || textOf(payload.session_id)
  const surface = codexSurface(payload)
  if (draft.sawMeta) {
    if (!acceptsCodexHeader({id: draft.metaId, surface: draft.surface}, id, surface)) return
    delete draft.codexUserTurn
    if (surface === 'desktop' && draft.hubDispatched) {
      draft.hubDispatched = false
      // 交互入口先于新提问到达，不能重报旧派活回合的问题。中台回执仍供请求认领。
      if (draft.decision && !parseAutoloopAsks(draft.decision.text)) {
        draft.decision = undefined
        draft.decisionPosition = offset
      }
    }
    draft.codexTurnSurface = surface
    if (draft.surface === 'exec') draft.surface = surface
    return
  }
  draft.sawMeta = true
  draft.codexTurnSurface = surface
  if (surface === 'exec') {
    // 首个会话头可能晚于选择题。同步和已确认、待确认的异步调用都归属这次入口。
    for (const [key, issue] of draft.pendingApprovals) if (issue.native?.kind === 'question') draft.pendingApprovals.delete(key)
    draft.syncQuestions.clear()
    draft.asyncQuestions.clear()
  }
  draft.metaId = id
  lockTitle(draft, conversationTitle(payload))
  const parent = parentFromMeta(payload)
  if (parent !== '' && parent !== draft.metaId) draft.parentMetaId = parent
  draft.surface = surface
}

function imageOnlyPrompt(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.content) && payload.content.some(item => record(item)?.type === 'input_image')
    && !blockText(payload.content).trim()
}

function codexLayerBit(value: Record<string, unknown>, payload: Record<string, unknown>): number {
  if (value.type === 'response_item') return 1
  if (payload.type === 'item_completed') return 2
  return 4
}

function codexRecordMeta(payload: Record<string, unknown>) {
  const item = record(payload.item)
  const id = firstFilled(key => textOf(payload[key]), ['item_id', 'message_id', 'id']) || textOf(item?.id)
  const turn = textOf(payload.turn_id) || textOf(record(payload.internal_chat_message_metadata_passthrough)?.turn_id)
  return { id, turn }
}

/** Codex 纯图片真人输入：确认是新输入且非重放/补写时清掉上一轮完成记录；无标识且分不清是否跨层补写时保持现状。 */
function reopenCodexImageInput(draft: LogDraft, value: Record<string, unknown>, payload: Record<string, unknown>): void {
  const bit = codexLayerBit(value, payload)
  const { id, turn } = codexRecordMeta(payload)
  const last = draft.codexLastUser
  if (id) {
    const key = `codex-img:${id}`
    if (draft.userTurnIds.has(key)) {
      if (last) last.layers |= bit
      return
    }
    draft.userTurnIds.add(key)
    if (draft.userTurnIds.size > 1000) deleteOldestKey(draft.userTurnIds)
  }
  const sameTurnCrossLayer = !!turn && last?.text === '' && last.turn === turn && !(last.layers & bit)
  if (sameTurnCrossLayer) {
    last.layers |= bit
    return
  }
  const sameTurnDuplicate = !!turn && last?.text === '' && last.turn === turn && !id
  if (sameTurnDuplicate) return
  if (!id && !turn && last?.text === '' && !(last.layers & bit)) {
    // 同一轮未结束时的跨层配对，或上一轮正常完成后缺少标识、无法区分补写与新发的跨层记录，均保持现状。
    if (!draft.terminal || (draft.completion && !last.hasId && typeof last.turn !== 'string')) {
      last.layers |= bit
      return
    }
  }
  delete draft.failure
  openTurn(draft)
  draft.turnStart = draft.steps.length
  draft.codexLastUser = { text: '', layers: bit, hasId: !!id, ...(turn && { turn }) }
}

function applyCodex(draft: LogDraft, value: Record<string, unknown>, at: number, sequence: number, offset: number): void {
  const payload = record(value.payload) ?? value
  const kind = textOf(payload.type) || textOf(value.type)
  if (kind === 'session_meta') {
    applyCodexMeta(draft, payload, offset)
    return
  }
  if (kind === 'task_started' || kind === 'turn_started' || kind === 'turn.started') {
    draft.decision = undefined
    draft.decisionPosition = offset
    draft.turnStart = draft.steps.length
    delete draft.failure
    delete draft.codexLastUser
    clearUnacknowledgedQuestions(draft)
    openTurn(draft)
    draft.status = 'running'
    return
  }
  if (kind === 'thread_name_updated') {
    lockTitle(draft, firstFilled(key => textOf(payload[key]), ['thread_name', 'name']))
    return
  }
  if (carriesOn.has(kind) || (kind === 'error' && (payload.will_retry === true || payload.willRetry === true))
    || (kind === 'message' && textOf(payload.role) === 'assistant')) goOn(draft)
  if (kind === 'user_message' || kind === 'user') {
    const text = firstFilled(key => blockText(payload[key]), ['message', 'content', 'text', 'text_elements'])
    const hasImages = (Array.isArray(payload.images) && payload.images.length > 0) || (Array.isArray(payload.local_images) && payload.local_images.length > 0)
    if (text.trim() !== '' || hasImages) {
      draft.userStarted = true
    }
    if (text.trim() === '' && hasImages) {
      reopenCodexImageInput(draft, value, payload)
      draft.pendingApprovals.clear()
      clearUnacknowledgedQuestions(draft)
    }
    rememberUser(draft, text)
    return
  }
  if (kind === 'item_completed') {
    const item = record(payload.item)
    if (item !== undefined && textOf(item.type) === 'UserMessage') {
      const text = firstFilled(key => blockText(item[key]), ['content', 'text'])
      if (text.trim() !== '') draft.userStarted = true
      rememberUser(draft, text)
    }
    return
  }
  if (kind === 'message' && textOf(payload.role) === 'user' && authoredByUser(payload)) {
    const text = blockText(payload.content)
    const replies = questionReply(text)
    goOn(draft)
    if (replies) {
      draft.userStarted = true
      rememberPrompt(draft, text)
      for (const reply of replies) {
        const item = parseJson(textOf(record(reply)?.questionItemId))
        if (Array.isArray(item) && ['request_user_input', 'request_user_input_async'].includes(item[0])) {
          draft.pendingApprovals.delete(item[1])
          draft.syncQuestions.delete(item[1])
          draft.asyncQuestions.delete(item[1])
        }
      }
      return
    }
    if (imageOnlyPrompt(payload)) {
      draft.userStarted = true
      if (draft.hubDispatched) {
        draft.hubDispatched = false
        draft.decision = undefined
        draft.decisionPosition = offset
      }
      reopenCodexImageInput(draft, value, payload)
      draft.pendingApprovals.clear()
      clearUnacknowledgedQuestions(draft)
    } else if (text.trim() !== '') {
      draft.userStarted = true
    }
    rememberUser(draft, text)
    return
  }
  const status = textOf(payload.status).toLowerCase()
  if (kind === 'error' && (payload.will_retry === true || payload.willRetry === true)) {
    clearUnacceptedAsync(draft)
    return
  }
  const ended = ['task_complete', 'turn_complete', 'turn.completed', 'turn_aborted', 'shutdown'].includes(kind)
  const reason = textOf(payload.reason)
  const interrupted = /^(?:user_)?interrupt(?:ed)?$/iu.test(reason)
  const abortedStatus = ['cancelled', 'canceled', 'interrupted', 'aborted'].includes(status)
  const exitFailed = typeof payload.exit_code === 'number' && payload.exit_code !== 0
  if (kind === 'turn.failed' || kind === 'turn_failed' || kind === 'error' || kind === 'turn_timeout'
    || (ended && !interrupted && !abortedStatus && (exitFailed || !!payload.error || ['error', 'failed', 'timeout', 'timed_out'].includes(status)
      || /timeout|timed.out/iu.test(reason)))) {
    // 最后一段回复也在这条记录里，它不是报错，不拿来判断原因。
    failTurn(draft, at, offset, { codes: [kind, status, payload.code, payload.codex_error_info, payload.codexErrorInfo],
      errors: [payload.error, payload.message, payload.reason] })
    return
  }
  const aborted = kind === 'turn_aborted' || (ended && kind !== 'shutdown' && (interrupted || abortedStatus))
  if (aborted || kind === 'shutdown') {
    clearUnacknowledgedQuestions(draft)
    if (aborted) delete draft.failure
    draft.decision = undefined
    draft.terminal = true
    draft.status = draft.failure || aborted ? 'error' : 'done'
    // 做完后退出不改这一轮的结果，中途退出或被取消打断不算做完，并记下真实的结束时间。
    if (aborted || draft.completion === undefined) {
      draft.completion = null
      if (draft.currentTimeRecorded) draft.endedAt = at
      else delete draft.endedAt
    }
    if (aborted && kind !== 'turn_aborted') draft.turnStart = draft.steps.length
    return
  }
  if (kind === 'task_complete' || kind === 'turn_complete' || kind === 'turn.completed') {
    completeTurn(draft, at)
    draft.turnStart = draft.steps.length
    return
  }
  if (kind === 'exec_command_end' || kind === 'command_execution' || kind === 'CommandExecution') {
    const status = textOf(payload.status).toLowerCase()
    if (status === 'running') return
    const callId = textOf(payload.call_id)
    const step = codexCallStep(draft, callId)
    const command = commandText(payload.command)
    if (command === '' && !step) return
    const failed = status === 'failed' || status === 'error' || (payload.exit_code !== undefined && payload.exit_code !== 0)
    const wrapper = step && draft.codexCalls.get(step.id)?.wrapper
    const classified = step && (wrapper || step.action !== 'command' || command === '') ? step : classifyCommand(command)
    const read = wrapper ? classifyCommand(normalizedCodexCommand(payload.command)) : classified
    if (read.action === 'read') {
      const stdout = firstFilled(key => outputText(payload[key]), ['stdout', 'aggregated_output', 'output'])
      rememberRead(draft, read.label, stdout, at)
    }
    // Keep the first recorded shell command with its wrapper. Only the wrapper's own output can complete it.
    const rawCommand = step?.command || command
    if (wrapper) {
      if (!draft.pendingExecWrappers.has(callId)) return
      if (!failed) {
        if (!step.command && command) storeStep(draft, { ...step, command }, draft.steps.indexOf(step))
        return
      }
    }
    const keepError = payload.exit_code === undefined && step?.status === 'error'
    const previousTime = draft.currentTimeRecorded ? undefined : step
    pushStep(draft, {
      id: step?.id ?? `${draft.id}:${sequence}`, at: previousTime?.at ?? at, ...(callId && {callId}),
      atRecorded: previousTime?.atRecorded ?? draft.currentTimeRecorded,
      action: classified.action, label: classified.label, ...(rawCommand && { command: rawCommand }),
      ...(step?.labelIsPlaceholder && { labelIsPlaceholder: true }), ...(step?.note && { note: step.note }),
      status: failed || keepError ? 'error' : 'done',
    })
    return
  }
  if (kind === 'patch_apply_end' || kind === 'file_change' || kind === 'FileChange') {
    const changes = record(payload.changes) ?? record(payload.files)
    if (changes === undefined) return
    const callId = textOf(payload.call_id)
    for (const [path, change] of Object.entries(changes)) {
      const body = record(change)
      const changeType = textOf(body?.type)
      const action: MonitorAction = changeType === 'update' || changeType === 'modify' ? 'edit' : 'write'
      pushStep(draft, { id: `${draft.id}:${sequence}:${path}`, at, action, label: path, status: 'done',
        ...(callId && {callId}) })
      rememberContent(draft, path, textOf(body?.content))
    }
    return
  }
  if (new Set(['function_call_output', 'custom_tool_call_output', 'tool_result']).has(kind)) {
    const output = firstFilled(key => outputText(payload[key]), ['output', 'content', 'result'])
    const callId = textOf(payload.call_id) || textOf(payload.tool_call_id)
    const pending = draft.asyncQuestions.get(textOf(payload.call_id))
    const acknowledgement = () => record(parseJson(output)) ?? record(payload.output)
    if (kind === 'function_call_output' && pending) {
      const ack = acknowledgement()
      if (ack?.accepted === true && !ack.error && payload.is_error !== true) draft.pendingApprovals.set(callId, pending)
      else {
        draft.asyncQuestions.delete(callId)
        draft.pendingApprovals.delete(callId)
      }
    }
    if (draft.syncQuestions.delete(callId)) {
      if (acknowledgement()?.accepted !== true) draft.pendingApprovals.delete(callId)
    }
    const wrapped = draft.pendingExecWrappers.has(callId)
    const blocks = Array.isArray(payload.output) ? payload.output.flatMap((item) => {
      const block = record(item)
      return block?.type === 'input_text' && typeof block.text === 'string' ? [block.text] : []
    }) : []
    const header = blocks[0] ?? ''
    const wrapperStarted = wrapped && /^Script (?:completed|failed)(?:\b|\s)/u.test(header)
    const structured = wrapperStarted ? blocks.slice(1).map(item => record(parseJson(item))).find(item =>
      item && typeof item.chunk_id === 'string' && typeof item.wall_time_seconds === 'number'
      && Number.isInteger(item.exit_code) && typeof item.output === 'string') : undefined
    const wrapperStatus = wrapperStarted && /^Script failed(?:\b|\s)/u.test(header)
      ? 'error' : structured ? (structured.exit_code === 0 ? 'done' : 'error') : undefined
    const linked = draft.pendingTools.get(callId)
    const stepIndex = linked === undefined ? -1 : draft.steps.findIndex(step => step.id === linked)
    const exit = /^(?:Chunk ID: [^\r\n]+\r?\n)?(?:Wall time: [^\r\n]+\r?\n)?Process exited with code (\d+)(?:\r?\n|$)/u.exec(output)
    const status = wrapperStatus ?? (exit && (Number(exit[1]) === 0 ? 'done' : 'error'))
    const step = draft.steps[stepIndex]
    if (step !== undefined && status) {
      storeStep(draft, { ...step, at, atRecorded: draft.currentTimeRecorded, status }, stepIndex)
      draft.pendingTools.delete(callId)
      draft.pendingExecWrappers.delete(callId)
    }
    if (output !== '') {
      const source = codexCallStep(draft, callId) ?? draft.steps.findLast(item => item.action === 'read')
      if (source?.action === 'read') rememberRead(draft, source.label, output, at)
    }
    return
  }
  if (kind === 'function_call' || kind === 'custom_tool_call' || kind === 'tool_call') {
    const name = textOf(payload.name)
    const raw = payload.arguments ?? payload.input ?? payload.args
    const args = typeof raw === 'string' ? record(parseJson(raw)) ?? {} : record(raw) ?? {}
    const callId = textOf(payload.call_id)
    const stepId = `${draft.id}:${sequence}`
    if (name === 'request_user_input' || name === 'request_user_input_async') {
      if (draft.codexTurnSurface === 'exec') {
        draft.decision = undefined
      } else {
        const id = callId || 'byte:' + offset
        storeNative(draft, id, offset, 0, at, 'question', nativeQuestions(args.questions),
          name === 'request_user_input_async' ? draft.asyncQuestions : draft.pendingApprovals)
        if (name === 'request_user_input') draft.syncQuestions.add(id)
      }
    }
    const wrapper = kind === 'custom_tool_call' && name === 'exec' && callId !== ''
    const tracked = (name === 'exec_command' || wrapper) && callId !== ''
    const call = callId ? {
      callId, wrapper,
    } : undefined
    if (wrapper) { pushStep(draft, { id: stepId, at, callId, action: 'command', label: '执行工具', status: 'running' }, call); draft.pendingExecWrappers.add(callId) }
    else addTool(draft, name, args, at, tracked ? 'running' : 'done', stepId, '', call)
    if (tracked && draft.codexCalls.has(stepId)) draft.pendingTools.set(callId, stepId)
  }
}

function closeAntigravityQuestions(draft: LogDraft, position?: number) {
  if (position !== undefined) draft.closedThroughStep = Math.max(draft.closedThroughStep ?? -1, position)
  for (const id of draft.pendingApprovals.keys()) {
    const step = id.startsWith('step:') ? Number(id.slice(5)) : undefined
    if (position !== undefined && step !== undefined && step > position) continue
    draft.pendingApprovals.delete(id)
    if (step !== undefined) draft.closedThroughStep = Math.max(draft.closedThroughStep ?? -1, step)
  }
}

function applyAntigravity(draft: LogDraft, value: Record<string, unknown>, at: number, sequence: number, offset: number): void {
  const explicit = antigravityCwd(value)
  draft.cwd = explicit ?? draft.cwd
  const source = textOf(value.source).toUpperCase()
  const typeName = textOf(value.type).toUpperCase()
  lockTitle(draft, conversationTitle(value))
  const indexed = Number.isSafeInteger(value.step_index)
  const origin = draft.agSteps!.observe(draft.sources, value, offset)
  const position = origin?.step ?? (indexed ? Number(value.step_index) : sequence)
  const chat = antigravityChatMessage(value, draft.identity, origin?.offset ?? offset, origin?.at ?? null)
  if (chat) {
    recordDecision(draft, position, draft.sources.bind({...chat, ...(draft.sources.record && {sourceCwd: draft.sources.record})}))
    if (origin === undefined && draft.decisionPosition === position) draft.decision = undefined
  }
  if (antigravityUserInput(value)) {
    closeAntigravityQuestions(draft, indexed ? position : undefined)
    const humanText = typeof value.content === 'string' ? value.content.trim() : Array.isArray(value.content) ? value.content.map((item) => { const part = record(item); return part && (!part.type || ['text', 'input_text'].includes(textOf(part.type))) ? textOf(part.text) : '' }).join('\n').trim() : ''
    const hasMedia = Array.isArray(value.content) && value.content.some(item => record(item) !== undefined)
    const hasInput = humanText !== '' || hasMedia
    if (hasInput) draft.userStarted = true
    const key = Number.isSafeInteger(value.step_index) ? `step:${String(value.step_index)}` : `record:${sequence}`
    const replayed = draft.userTurnIds.has(key) || (origin !== undefined && origin.offset < offset)
    if (hasInput && !replayed) {
      if (humanText !== '' && chat?.role === 'user' && position >= (draft.decisionPosition ?? -1)) draft.hubDispatched = HUB_DISPATCH.test(humanText)
      else if (humanText === '' && position >= (draft.decisionPosition ?? -1)) draft.hubDispatched = false
      draft.userTurnIds.add(key); draft.turnStart = draft.steps.length; openTurn(draft); delete draft.failure
      if (draft.userTurnIds.size > 1000) deleteOldestKey(draft.userTurnIds)
    }
    rememberUser(draft, humanText)
  }
  const statusText = textOf(value.status).toUpperCase()
  const status: MonitorStatus = statusText === 'RUNNING' ? 'running' : statusText === 'ERROR' ? 'error' : 'done'
  if (status === 'running') draft.status = 'running'
  const calls = value.tool_calls ?? value.toolCalls
  const hasTools = Array.isArray(calls) && calls.length > 0
  const modelReply = source === 'MODEL' && ['PLANNER_RESPONSE', 'ASSISTANT', 'MESSAGE'].includes(typeName)
  const failedQuestion = indexed && (draft.pendingApprovals.has('step:' + position) || draft.failedSteps.has(position))
  if (indexed && (status === 'error' || typeName === 'ERROR')) {
    draft.failedSteps.add(position)
    draft.pendingApprovals.delete('step:' + position)
  }
  if (modelReply && status === 'error') {
    for (const id of draft.pendingApprovals.keys()) if (id.startsWith('byte:')) draft.pendingApprovals.delete(id)
  }
  const turnFailed = ['TURN_FAILED', 'TURN_TIMEOUT'].includes(typeName) || (typeName === 'ERROR' && !failedQuestion)
  if (turnFailed || typeName === 'ERROR' ||
    (modelReply && status === 'error' && (!hasTools || value.error || blockText(value.content)))) {
    if (turnFailed || (!hasTools && !failedQuestion)) closeAntigravityQuestions(draft, indexed ? position : undefined)
    const said = blockText(value.content)
    failTurn(draft, at, offset, { codes: [typeName], errors: [value.error, modelReply ? '' : said], ...(modelReply && { reply: said }) }, position)
    return
  }
  if (hasTools || status === 'running') {
    delete draft.failure
    openTurn(draft)
  }
  if (chat?.role === 'assistant' && ['', 'DONE', 'COMPLETED'].includes(statusText) && !hasTools) completeTurn(draft, at)
  if (!Array.isArray(calls)) return
  const questions: NativeQuestion[] = []
  let asked = false
  calls.forEach((call, index) => {
    const body = record(call)
    if (body === undefined) return
    const name = textOf(body.name) || textOf(body.tool)
    const args = record(body.args) ?? record(body.arguments) ?? body
    if (modelReply && typeName === 'PLANNER_RESPONSE' && name === 'ask_question' && status !== 'error') {
      asked = true
      questions.push(...nativeQuestions(args.questions))
    }
    const captured = firstFilled(key => textOf(body[key]), ['result', 'output'])
    const identity = origin?.key ?? 'byte:' + offset
    const {callId} = antigravityToolIds(identity, index, body)
    addTool(draft, name, args, at, status, `${draft.id}:${identity}:${index}`, captured, {callId})
  })
  if (asked && origin !== undefined && (!indexed || (!draft.failedSteps.has(position) && position > (draft.closedThroughStep ?? -1)))) {
    storeNative(draft, origin.key, origin.offset, 0, origin.at ?? at, 'question', questions, draft.pendingApprovals, origin.at !== null)
  }
}

/** 后台通知到达后系统补写的无回复占位记录：不开新回合、不记完成、不清待答、不解除等待。带错误标记的是真报错，不跳过。 */
function isSyntheticPlaceholder(row: Record<string, unknown>): boolean {
  if (row.type !== 'assistant' || row.isApiErrorMessage === true || textOf(row.error) !== '') return false
  const message = record(row.message)
  if (message?.model !== '<synthetic>') return false
  const content = message.content
  return !(Array.isArray(content) && content.some(item => textOf(record(item)?.type) === 'tool_use'))
}

/** 只有真实助手产出（非 synthetic、非报错，且含文字、思考或工具调用）才能在后台通知后重开回合。 */
function hasRealClaudeAssistantContent(row: Record<string, unknown>): boolean {
  if (row.type !== 'assistant' || row.isApiErrorMessage === true || textOf(row.error) !== '') return false
  const message = record(row.message)
  if (message?.model === '<synthetic>') return false
  const content = message?.content
  return Array.isArray(content) && content.some(block => ['thinking', 'tool_use', 'text'].includes(textOf(record(block)?.type)))
}

export function claudeTurnEnded(row: Record<string, unknown>) {
  if (isSyntheticPlaceholder(row)) return false
  return row.type === 'result' || (row.type === 'system' && row.subtype === 'turn_duration') ||
    (row.type === 'assistant' && ['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(textOf(record(row.message)?.stop_reason)))
}

/** 只用真正的用户输入判定回合归属，跳读核对与完整解析共用。 */
export function claudeUserDispatch(value: Record<string, unknown>): boolean | undefined {
  if (value.type !== 'user' || value.isMeta || value.isCompactSummary) return
  const origin = record(value.origin)?.kind
  if (value.turnOrigin !== 'human' && origin !== 'human'
    && (origin === 'task-notification' || origin === 'peer' || value.turnOrigin === 'task_notification' || value.turnOrigin === 'peer')) return
  const content = record(value.message)?.content
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  for (const item of blocks) {
    const block = record(item)
    if (block?.type === 'image' || block?.type === 'document' || block?.type === 'audio') return false
    const text = textOf(block?.text)
    if (block?.type !== 'text' || !text.trim() || isInternal(text) || text.trimStart().startsWith('<ci-monitor-event>')) continue
    const kind = classifyUserText(text, { isMeta: false }).kind
    if (kind === 'command' && /<command-name>\s*\//u.test(text)) return false
    if (kind === 'prompt') return HUB_DISPATCH.test(text.trimStart())
  }
}

function claudeStartsWork(kind: unknown, content: unknown) {
  return kind === 'api-request' || (kind === 'assistant' && Array.isArray(content) &&
    content.some(block => ['thinking', 'tool_use', 'text'].includes(textOf(record(block)?.type))))
}

export const CLAUDE_WRAP_UP = 'mcp__ccd_turn__wrap_up'
export const CLAUDE_PLAN = 'mcp__ccd_turn__update_plan'

/** 步骤清单、后台等待和收尾结果。头、中、尾分段读与完整读共用这套规则。 */
export function observeClaudeProgress(draft: LogDraft, row: Record<string, unknown>, turn: ReturnType<typeof observeClaudeTurn>, offset: number): { backgroundStarted: boolean; resumedFromWait: boolean } {
  if (turn === 'replay' || draft.surface === 'subagent' || isSyntheticPlaceholder(row)) return { backgroundStarted: false, resumedFromWait: false }
  if (turn === 'user') {
    delete draft.recap
    delete draft.reply
    draft.planStale = true
    if (draft.waitingAt !== undefined) {
      delete draft.waitingAt
      delete draft.waitingOffset
      delete draft.backgroundBack
      draft.terminal = false
      delete draft.completion
    }
  }
  const backgroundStarted = observeBackground(draft, row, offset)
  if (backgroundStarted && draft.waitingAt !== undefined) {
    delete draft.waitingAt
    delete draft.waitingOffset
    delete draft.backgroundBack
    draft.terminal = false
    delete draft.completion
  }
  let resumedFromWait = false
  if (hasRealClaudeAssistantContent(row) && draft.waitingAt !== undefined) {
    delete draft.waitingAt
    delete draft.waitingOffset
    delete draft.backgroundBack
    resumedFromWait = true
  }
  const message = record(row.message), content = message?.content
  // 系统替助手补的占位回复不是它说的话。
  if (row.type === 'assistant' && Array.isArray(content) && message?.model !== '<synthetic>') for (const block of content) {
    if (block?.type === 'text' && textOf(block.text).trim()) draft.reply = textOf(block.text).trim().slice(0, 400)
    if (block?.type !== 'tool_use' || (block.name !== CLAUDE_WRAP_UP && block.name !== CLAUDE_PLAN)) continue
    const callId = textOf(block.id), calls = draft.progressCalls ??= new Set()
    if (callId && calls.has(callId)) continue
    if (callId) calls.add(callId)
    const input = record(block.input)
    if (block.name === CLAUDE_WRAP_UP) {
      delete draft.plan
      draft.recap = textOf(input?.recap).trim()
      // 只提问、没写结果的不算收尾，后台的活还在等。
      if (draft.recap) {
        delete draft.background
        delete draft.waitingAt
        delete draft.waitingOffset
        delete draft.backgroundBack
      }
      draft.progressOffset = offset
    }
    if (block.name !== CLAUDE_PLAN || !input) continue
    const at = timeOf(rowTime(row), 0), before = draft.plan
    if (Array.isArray(input.items)) {
      const items = input.items.map(item => ({ text: textOf(item?.content).trim(), status: item?.status })).filter(item => item.text)
      setPlan(draft, items.map(({ text, status }) => ({ text, done: status === 'completed' })), items.findIndex(item => item.status === 'in_progress'), at,
        // 重写清单时手上还是同一步，就接着算时间。
        // 有几步同名时，位置也没变才算同一步。
        current => before?.steps[before.current]!.text === items[current]!.text
          && (current === before.current || items.filter(item => item.text === items[current]!.text).length === 1))
      delete draft.recap
      draft.progressOffset = offset
    } else if (before) {
      const size = before.steps.length
      const finished = new Set<number>()
      if (Array.isArray(input.done)) for (const item of input.done) {
        if (typeof item === 'number' && Number.isInteger(item) && item >= 1 && item <= size) finished.add(item)
      }
      if (input.advance === true) finished.add(before.current + 1)
      const validStart = typeof input.start === 'number' && Number.isInteger(input.start) && input.start >= 1 && input.start <= size ? input.start - 1 : undefined
      // 空 done 或编号全无效时不视为有效推进，避免把换话题后已隐藏的旧清单误拉回来。
      if (!finished.size && validStart === undefined) continue
      setPlan(draft, before.steps.map((step, index) => finished.has(index + 1) ? { ...step, done: true } : step),
        validStart ?? (finished.has(before.current + 1) ? -1 : before.current), at, current => current === before.current)
    }
  }
  if (draft.planStale && claudeTurnEnded(row)) draft.planHidden = true
  const failed = (row.type === 'result' && (row.is_error === true || textOf(row.subtype).startsWith('error')))
    || (row.type === 'assistant' && (row.isApiErrorMessage === true || textOf(row.error) !== ''))
  if (!failed && claudeTurnEnded(row) && draft.waitingAt === undefined && !draft.recap && draft.background?.size) {
    draft.waitingAt = timeOf(rowTime(row), draft.lastActivity)
    draft.waitingOffset = offset
    draft.terminal = true
    draft.completion ??= null
  }
  return { backgroundStarted, resumedFromWait }
}

/** 只有明确终态才解除后台等待，避免把 running 等中途状态当成结束。 */
const BACKGROUND_DONE = new Set(['completed', 'failed', 'killed', 'stopped'])

function combineNotificationText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length === 0) return undefined
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item)
      continue
    }
    const block = record(item)
    if (!block || (block.type !== undefined && block.type !== 'text') || typeof block.text !== 'string') return undefined
    parts.push(block.text)
  }
  return parts.join('\n')
}

/** 校验整条消息是否全部由边界完整且无嵌套的 <task-notification> 块组成（user 来源允许尾随 <system-reminder> 段）。 */
function extractNotificationBodies(text: string, allowTrailingReminder: boolean): string[] | undefined {
  const bodies: string[] = []
  let sawReminder = false
  let pos = 0
  const len = text.length
  const readBlock = (tag: 'task-notification' | 'system-reminder'): string | undefined => {
    const open = new RegExp(`^<${tag}(?:\\s[^<>]*)?>`, 'iu').exec(text.slice(pos))
    if (!open) return undefined
    const bodyStart = pos + open[0].length
    const closeRe = new RegExp(`</${tag}>`, 'giu')
    closeRe.lastIndex = bodyStart
    const close = closeRe.exec(text)
    if (!close) return undefined
    const body = text.slice(bodyStart, close.index)
    // 块内不允许再套同一种开标签。
    if (new RegExp(`<${tag}(?:\\s|>)`, 'iu').test(body)) return undefined
    pos = close.index + close[0].length
    return body
  }
  while (pos < len) {
    while (pos < len && /\s/u.test(text[pos]!)) pos++
    if (pos >= len) break
    if (!sawReminder) {
      const body = readBlock('task-notification')
      if (body !== undefined) {
        bodies.push(body)
        continue
      }
    }
    if (allowTrailingReminder && bodies.length > 0) {
      const reminder = readBlock('system-reminder')
      if (reminder !== undefined) {
        sawReminder = true
        continue
      }
    }
    return undefined
  }
  return bodies.length > 0 ? bodies : undefined
}

/** 只读 <task-notification> 自身顶层的 <task-id> 和 <status>，跳过 <result> 等子标签里的全部内容。 */
function readTopLevelTaskStatus(body: string): { id?: string; status?: string } {
  let id: string | undefined
  let status: string | undefined
  let pos = 0
  const openRe = /<([A-Za-z][\w-]*)(?:\s[^<>]*)?(\/?)>/gu
  while (pos < body.length) {
    openRe.lastIndex = pos
    const open = openRe.exec(body)
    if (!open) break
    const tag = open[1]!.toLowerCase()
    const selfClosing = open[2] === '/'
    const contentStart = open.index + open[0].length
    if (selfClosing) {
      pos = contentStart
      continue
    }
    const pairRe = new RegExp(`<(/?)${tag}(?:\\s[^<>]*)?(\\/?)>`, 'giu')
    pairRe.lastIndex = contentStart
    let depth = 1
    let closeStart = -1
    let closeEnd = -1
    let hit = pairRe.exec(body)
    while (hit) {
      if (hit[1] === '/') depth--
      else if (hit[2] !== '/') depth++
      if (depth === 0) {
        closeStart = hit.index
        closeEnd = hit.index + hit[0].length
        break
      }
      hit = pairRe.exec(body)
    }
    if (closeStart < 0) break
    const inner = body.slice(contentStart, closeStart)
    pos = closeEnd
    if (tag === 'task-id' && id === undefined && !inner.includes('<')) id = inner.trim()
    else if (tag === 'status' && status === undefined && !inner.includes('<')) status = inner.trim().toLowerCase()
  }
  return { ...(id && { id }), ...(status && { status }) }
}

/** 派到后台的命令和子代理，结束时会另来一条带同一编号的通知。返回本条记录是否新派了后台任务。 */
function observeBackground(draft: LogDraft, row: Record<string, unknown>, offset: number): boolean {
  const result = record(row.toolUseResult)
  const id = textOf(result?.backgroundTaskId) || (result?.status === 'async_launched' ? textOf(result.agentId) || textOf(result.taskId) : '')
  const started = id !== ''
  if (started) {
    // 新后台任务启动后，上一轮 wrap_up 留下的小结失效，不能让本轮提前算完；没记启动时间存 0，发布时回退停下时间。
    delete draft.recap
    ;(draft.background ??= new Map()).set(id, { at: timeOf(rowTime(row), 0), offset })
  }
  if (!draft.background?.size) return started
  const originKind = record(row.origin)?.kind
  // 真人来源优先，一律不当成系统后台通知。
  if (row.turnOrigin === 'human' || originKind === 'human') return started
  let content: unknown
  let allowTrailingReminder = false
  if (row.type === 'queue-operation' && (row.operation === 'enqueue' || row.operation === 'remove')) {
    content = row.content
  } else if (row.type === 'attachment') {
    const att = record(row.attachment)
    const attOrigin = record(att?.origin)?.kind
    if (att?.type === 'queued_command' && attOrigin !== 'human' && (att.commandMode === 'task-notification' || attOrigin === 'task-notification')) {
      content = att.prompt
    }
  } else if (row.type === 'user' && (row.turnOrigin === 'task_notification' || originKind === 'task-notification')) {
    content = record(row.message)?.content
    allowTrailingReminder = true
  }
  if (content === undefined) return started
  const full = combineNotificationText(content)
  if (full === undefined) return started
  const bodies = extractNotificationBodies(full, allowTrailingReminder)
  if (!bodies) return started
  for (const body of bodies) {
    const { id: done, status } = readTopLevelTaskStatus(body)
    if (done && status && BACKGROUND_DONE.has(status) && draft.background.delete(done) && draft.waitingAt !== undefined) draft.backgroundBack = true
  }
  return started
}
/** 少数后台的活没有结束通知（比如一直开着的预览），过了这么久就不再当成在等它。 */
const BACKGROUND_MS = 2 * 60 * 60_000

function setPlan(draft: LogDraft, steps: NonNullable<MonitorSession['plan']>['steps'], wanted: number, at: number, same: (current: number) => boolean) {
  const current = steps[wanted] ? wanted : steps.findIndex(step => !step.done), before = draft.plan
  if (current < 0) { delete draft.plan; return }
  draft.planStale = false
  delete draft.planHidden
  draft.plan = { steps, current, at: before && same(current) ? before.at : at }
}

/** 没写收尾小结时，取最后那段话的头一行。 */
const firstLine = (text: string) => text.split('\n').map(line => line.replace(/^\s*(?:[#>*-]+\s+)+|\*\*|`/gu, '').trim()).find(Boolean)

export function inClaudeNextStepTurn(draft: LogDraft, offset?: number): boolean {
  const step = draft.claudeNextStep
  return !!step && (step.nextTurnOffset === undefined || (offset !== undefined && offset < step.nextTurnOffset))
}

function claudeMessageKey(row: Record<string, unknown>, message: Record<string, unknown>) {
  // 同一模型消息可能按不同内容块分行写入；无编号时用原始时间和内容识别原样重放。
  return JSON.stringify([message.id ?? row.uuid ?? row.timestamp, message.content])
}

export type Speaker = 'user' | 'assistant'

/** 最后一句提问或回复从哪个字节开始，没有时是 -1。记在来源表里，跟着它从概要交给对话，对话不用把前文再读一遍。 */
export function saidAt(sources: SourceDirectories, role: Speaker | 'turn') {
  return sources.origin('said:' + role, -1).offset
}

function markSaid(sources: SourceDirectories, role: Speaker | 'turn', offset: number) {
  const said = sources.origin('said:' + role, -1)
  said.offset = Math.max(said.offset, offset)
}

function markClaudeSaid(sources: SourceDirectories, value: Record<string, unknown>, offset: number) {
  if (value.isMeta || (value.type !== 'user' && value.type !== 'assistant')) return
  const content = record(value.message)?.content
  const texts = typeof content === 'string' ? [content] : Array.isArray(content)
    ? content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text as string] : []) : []
  if (value.type === 'assistant') {
    if (texts.some(text => text.trim() && !isInternal(text))) markSaid(sources, 'assistant', offset)
    return
  }
  if (claudeUserDispatch(value) !== undefined) markSaid(sources, 'turn', offset)
  if (!value.isCompactSummary && texts.some(text => {
    const part = claudeUserBlock(text, value.turnOrigin, record(value.origin)?.kind)
    return part && !part.notification
  })) markSaid(sources, 'user', offset)
}

/** @param origin - 同一句话分几种写法各记一次时，第一份的位置。 */
export function markCodexSaid(sources: SourceDirectories, value: Record<string, unknown>, origin: number) {
  if (!['message', 'user_message', 'agent_message', 'item_completed'].includes(textOf(record(value.payload)?.type))) return
  // 带提示前缀的提问只在对话里认，用空的记录单独认这一条。
  const said = new CodexMessageOccurrences().observe(value, 0, origin, 'conversation')
  if (!said) return
  if (said.role === 'assistant' ? !isInternal(said.text)
    : visibleUserText(withoutAttachmentHeader(said.text), hiddenCodexPrompt, 'codex') !== undefined) markSaid(sources, said.role as Speaker, origin)
}

/** 概要、历史扫描和对话用相同的消息与调用编号核实来源。 */
export function observeClaudeSource(sources: SourceDirectories, value: Record<string, unknown>, offset: number) {
  markClaudeSaid(sources, value, offset)
  sources.observe(value.cwd)
  const message = record(value.message)
  const id = textOf(message?.id) || textOf(value.uuid)
  if (id) sources.message('message:' + id, offset)
  if (Array.isArray(message?.content)) for (const [index, block] of message.content.entries()) {
    const callId = block?.type === 'tool_use' ? block.id : block?.type === 'tool_result' ? block.tool_use_id : undefined
    if (typeof callId === 'string' && callId) sources.call(callId, offset, index)
  }
}

/** 完整解析与跳读共用相同的回合、回执和重放判定。 */
export function observeClaudeTurn(state: LogDraft, value: Record<string, unknown>, offset: number): 'user' | 'replay' | undefined {
  if (isSyntheticPlaceholder(value)) {
    if (value.cwd !== undefined) {
      state.cwd = textOf(value.cwd)
      state.claudeCwdOffset = offset
    }
    return
  }
  observeClaudeSource(state.sources, value, offset)
  if (value.cwd !== undefined) {
    state.cwd = textOf(value.cwd)
    state.claudeCwdOffset = offset
  }
  if (value.isSidechain === true) {
    state.surface = 'subagent'
    delete state.claudeSurfaceUnconfirmed
  }
  const dispatch = claudeUserDispatch(value)
  const entrypoint = textOf(value.entrypoint)
  if (dispatch !== undefined || (value.type === 'assistant' && entrypoint)) {
    const sdk = entrypoint.startsWith('sdk-')
    if (!sdk || value.turnOrigin === 'human') state.claudeInteractive = true
    state.nonInteractive = !state.claudeInteractive && sdk
  }
  if (dispatch !== undefined) {
    state.claudeUserOffset = offset
    state.hubDispatched = dispatch
    delete state.claudeTurnUnconfirmed
    delete state.claudeNextStep
    return 'user'
  }
  if (state.surface === 'subagent') return
  const message = record(value.message)
  const content = message?.content
  const pending = state.claudeNextStep
  let replay = false
  if (pending) {
    let key: string | undefined
    if (value.type === 'assistant' && message && Array.isArray(content)) {
      key = claudeMessageKey(value, message)
      const repeatedCalls = content.length > 0 && content.every(block => block?.type === 'tool_use'
        && block.name === CLAUDE_WRAP_UP && state.claudeNextStepIds?.has(block.id))
      replay = repeatedCalls || pending.messages.has(key)
    }
    if (!replay && pending.nextTurnOffset === undefined && pending.turnEnded && claudeStartsWork(value.type, content)) pending.nextTurnOffset = offset
    if (key && pending.nextTurnOffset === undefined) pending.messages.add(key)
    if (!replay && claudeTurnEnded(value)) pending.turnEnded = true
  }
  if (!message || !Array.isArray(content)) return
  if (value.type === 'user' && pending) {
    for (const block of content) {
      if (block?.type !== 'tool_result' || block.tool_use_id !== pending.issue.callId) continue
      if (block.is_error === true) {
        delete state.claudeNextStep
        break
      }
      pending.shown = true
    }
  }
  if (value.type !== 'assistant') return
  for (const [index, block] of content.entries()) {
    if (block?.type !== 'tool_use' || block.name !== CLAUDE_WRAP_UP) continue
    const ask = textOf(block.input?.ask).trim()
    if (!ask) continue
    const id = textOf(block.id) || `byte:${offset}:${index}`
    const seen = state.claudeNextStepIds ??= new Set()
    if (seen.has(id) && pending?.issue.callId !== id) continue
    seen.add(id)
    const actions: unknown = block.input.actions
    const labels = Array.isArray(actions) ? actions.map(action => ({ label: textOf(action?.label).trim(), description: textOf(action?.description) })) : []
    const questions = nativeQuestions([{ question: ask, options: labels }])
    const at = timeOf(rowTime(value), 0)
    const issue = nativeAttention(state, id, offset, index, at, 'question', questions, at > 0)
    if (pending?.issue.callId === id) pending.issue = issue
    else state.claudeNextStep = { issue, offset, shown: false, turnEnded: claudeTurnEnded(value), messages: new Set([claudeMessageKey(value, message)]) }
  }
  if (replay) return 'replay'
}

function rememberClaudePrompt(draft: LogDraft, row: Record<string, unknown>, content: unknown): void {
  if (draft.prompt) return
  const items = Array.isArray(content) ? content : [{ type: 'text', text: content }]
  const questions: string[] = []
  const pastes: string[] = []
  let hasPaste = false
  for (const item of items) {
    if (item?.type !== 'text' || typeof item.text !== 'string') continue
    const block = claudeUserBlock(item.text, row.turnOrigin, record(row.origin)?.kind)
    if (!block || block.notification) continue
    const note = block.note
    if (note?.wrapped) {
      hasPaste = true
      if (!note.prompt) {
        if (note.body) pastes.push(note.body)
        continue
      }
    }
    const question = note?.prompt ?? note?.body ?? block.text.trim()
    if (question && !isContextDump(question)) questions.push(question)
  }
  // 同一条记录有时把粘贴和提问写入不同文本块，收齐后再选首问。
  if (questions.length) storePrompt(draft, hasPaste ? questions.join('\n') : questions[0]!)
  else if (pastes.length) {
    const text = pastes.join('\n')
    // 纯粘贴消息的第一行也可以是路径或命令示例，直接用内文命名。
    storePrompt(draft, text, abbreviateConversation(text.trimStart().split('\n', 1)[0]!))
  }
}

function applyClaude(draft: LogDraft, value: Record<string, unknown>, at: number, offset: number): void {
  const message = record(value.message)
  const content = message?.content
  const kind = textOf(value.type)
  if (kind === 'custom-title') lockTitle(draft, textOf(value.customTitle))
  const turn = observeClaudeTurn(draft, value, offset)
  if (isSyntheticPlaceholder(value)) return
  const { backgroundStarted, resumedFromWait } = observeClaudeProgress(draft, value, turn, offset)
  if (turn === 'replay') return
  const humanUser = turn === 'user'
  const messageId = textOf(message?.id)
  const failedResult = kind === 'result' && (value.is_error === true || textOf(value.subtype).startsWith('error'))
  if (failedResult || humanUser || (kind === 'assistant' && !value.isMeta && (!messageId || messageId !== draft.planMessageId))) {
    for (const [id, issue] of draft.pendingApprovals) if (issue.native?.kind === 'plan') draft.pendingApprovals.delete(id)
  }
  if (humanUser) {
    draft.userStarted = true
    draft.decision = undefined
    openTurn(draft); draft.turnStart = draft.steps.length; delete draft.failure
  } else if (backgroundStarted && draft.terminal) {
    // 无真人输入且日志缺少前置 tool_use 时，新后台任务回执也视为开启了新一轮。
    openTurn(draft); draft.turnStart = draft.steps.length; delete draft.failure
  }
  const ended = claudeTurnEnded(value)
  const apiError = kind === 'assistant' && (value.isApiErrorMessage === true || !!textOf(value.error))
  // 后台等待期间只有真实助手内容才重开回合；非等待状态仍允许桌面钩子或后续工具调用在无用户输入时开启回合。
  if (resumedFromWait) {
    openTurn(draft)
    draft.turnStart = draft.steps.length
    delete draft.failure
  } else if (draft.waitingAt === undefined && draft.terminal && !ended && !(apiError && draft.failure) && claudeStartsWork(kind, content)) {
    openTurn(draft)
    draft.turnStart = draft.steps.length
    delete draft.failure
  }
  if (failedResult || apiError) {
    failTurn(draft, at, offset, { codes: [value.subtype], errors: [value.error, blockText(content), value.errors], reply: textOf(value.result) })
    return
  }
  if (kind === 'assistant' && draft.failure) {
    delete draft.failure
    openTurn(draft)
  }
  if (ended && !(kind === 'system' && draft.failure)) completeTurn(draft, at, !['max_tokens', 'refusal'].includes(textOf(message?.stop_reason)))
  if (kind === 'user') rememberClaudePrompt(draft, value, content)
  if (!Array.isArray(content)) return
  for (const [index, item] of content.entries()) {
    const block = record(item)
    if (block === undefined) continue
    const type = textOf(block.type)
    if (kind === 'assistant' && !value.isMeta && type === 'text' && typeof block.text === 'string' && !isInternal(block.text)) {
      const message = { id: recordId(draft.identity, offset, 'assistant', index),
        role: 'assistant' as const, ...(draft.sources.record && {sourceCwd: draft.sources.record}), at: timeOf(value.timestamp, 0) || null, text: block.text }
      draft.decision = decisionMessage(draft.decision, draft.sources.bind(message))
      if (draft.decision === message) draft.decisionPosition = offset
    }
    if (kind === 'assistant' && type === 'tool_use') {
      const id = textOf(block.id) || `byte:${offset}:${index}`
      if (block.name === 'AskUserQuestion') storeNative(draft, id, offset, index, at, 'question', nativeQuestions(record(block.input)?.questions))
      if (block.name === 'ExitPlanMode') {
        draft.planMessageId = messageId
        storeNative(draft, id, offset, index, at, 'plan', nativeQuestions([{ question: record(block.input)?.plan }]))
      }
      addTool(draft, textOf(block.name), record(block.input) ?? {}, at, 'running', id, '', {callId: id})
      if (draft.steps.some(step => step.id === id)) draft.pendingTools.set(id, id)
    }
    if (kind === 'user' && type === 'tool_result') {
      const id = textOf(block.tool_use_id)
      draft.pendingApprovals.delete(id)
      const stepIndex = draft.steps.findIndex(step => step.id === draft.pendingTools.get(id))
      if (stepIndex < 0) continue
      const step = draft.steps[stepIndex]
      if (step === undefined) continue
      const status: MonitorStatus = block.is_error === true ? 'error' : 'done'
      storeStep(draft, { ...step, at, atRecorded: draft.currentTimeRecorded, status }, stepIndex)
      draft.lastToolOutcome = status
      draft.pendingTools.delete(id)
      if (step.action === 'read') rememberRead(draft, step.label, blockText(block.content), at)
      const fileIndex = draft.files.findIndex(file => file.path === step.label)
      const file = draft.files[fileIndex]
      if (file !== undefined) draft.files[fileIndex] = { ...file, fresh: false }
    }
  }
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/**
 * Create the draft for one log file.
 * @param source - the log being read.
 * @returns an empty draft identified by that file.
 */
export function createDraft(source: LogSource): LogDraft {
  const agent: MonitorAgent = source.product === 'codex' ? 'codex' : source.product === 'claude' ? 'claude' : 'antigravity'
  const claudeParent = source.product === 'claude' ? /[/\\]([0-9a-f-]{36})[/\\]subagents[/\\](?:workflows[/\\][^/\\]+[/\\])?agent-[^/\\]+\.jsonl$/iu.exec(source.path)?.[1]?.toLowerCase() : undefined
  const surface: MonitorSurface = claudeParent !== undefined ? 'subagent' : source.product === 'antigravity-cli' ? 'cli' : source.product === 'antigravity' ? 'app' : source.product === 'claude' ? 'cli' : 'desktop'
  const sources = new SourceDirectories()
  return {
    sources, identity: source.identity,
    id: `${source.product}:${source.path}`,
    agent,
    surface,
    title: '',
    cwd: '',
    startedAt: 0,
    status: 'done',
    prompt: '',
    metaId: /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu.exec(fileName(source.path))?.[1]?.toLowerCase() ?? '',
    parentMetaId: claudeParent ?? '',
    sawMeta: false,
    steps: [],
    files: [],
    reads: [],
    titleLocked: false,
    terminal: false,
    pendingTools: new Map(),
    codexCalls: new Map(),
    pendingApprovals: new Map(),
    syncQuestions: new Set(),
    asyncQuestions: new Map(),
    failedSteps: new Set(),
    currentTimeRecorded: false,
    pendingExecWrappers: new Set(),
    turnStart: 0,
    replyIds: new Set(),
    ...(agent === 'antigravity' && { agSteps: new AntigravitySteps(source.printDispatchTimes) }),
    ...(agent === 'codex' && { codexReplies: new CodexMessageOccurrences(sources) }),
    replyCount: 0,
    liveActivityCount: 0,
    userTurnIds: new Set(),
    lastActivity: 0,
    lastRecordedAt: 0,
    nextSequence: 0,
    priorSteps: new Map(),
    lastToolOutcome: 'unknown',
    claudeUsage: new Map(),
  }
}

function clearUnacceptedAsync(draft: LogDraft) {
  for (const id of draft.asyncQuestions.keys()) if (!draft.pendingApprovals.has(id)) draft.asyncQuestions.delete(id)
}

function clearUnacknowledgedQuestions(draft: LogDraft) {
  clearUnacceptedAsync(draft)
  for (const id of draft.syncQuestions) draft.pendingApprovals.delete(id)
  draft.syncQuestions.clear()
}

const originalQuestions = new WeakMap<NativeQuestion, Omit<NativeQuestion, 'header'>>()
export function originalNativeQuestion(question: NativeQuestion) {
  return originalQuestions.get(question) ?? question
}

function nativeQuestions(raw: unknown): NativeQuestion[] {
  const items = typeof raw === 'string' ? parseJson(raw) : raw
  if (!Array.isArray(items)) return []
  return items.map(item => {
    const q = record(item)
    const question = textOf(q?.question) || textOf(q?.title)
    const header = textOf(q?.header) || (q?.question ? textOf(q.title) : '')
    const options = Array.isArray(q?.options) ? q.options.flatMap(option => {
      const label = textOf(option) || textOf(record(option)?.label)
      return label ? [{ label, description: textOf(record(option)?.description) }] : []
    }) : []
    const multiSelect = q?.multiSelect === true || q?.is_multi_select === true || q?.multi_select === true
    const preview = { question: safeToolText(question), header: safeToolText(header), multiSelect,
      options: options.map(o => ({ label: safeToolText(o.label), description: safeToolText(o.description) })) }
    originalQuestions.set(preview, { question, multiSelect, options })
    return preview
  })
}

function nativeAttention(draft: LogDraft, id: string, offset: number, index: number, at: number, kind: NativeKind, questions: NativeQuestion[], timeRecorded: boolean): MonitorAttention {
  const origin = draft.sources.call(id, offset, index, timeRecorded ? at : 0)
  return { id: 'approval:' + recordId(draft.identity, origin.offset, kind, origin.index), ...(origin.cwd && {sourceCwd: origin.cwd}),
    callId: id, kind: 'approval', at: origin.at || at, timeRecorded: origin.at > 0,
    label: nativeLabels[kind], native: { kind, questions } }
}

function storeNative(draft: LogDraft, id: string, offset: number, index: number, at: number, kind: NativeKind, questions: NativeQuestion[], target = draft.pendingApprovals, timeRecorded = draft.currentTimeRecorded) {
  draft.decision = undefined
  target.set(id, nativeAttention(draft, id, offset, index, at, kind, questions, timeRecorded))
}

/** 重放较早的日志行时保留后续用户消息和提问的先后顺序。 */
function recordDecision(draft: LogDraft, position: number, message: MonitorMessage): void {
  if (position < (draft.decisionPosition ?? -1)) return
  const update = decisionUpdate(message)
  if (update === undefined && position !== draft.decisionPosition && decisionMessage(draft.decision, message) === draft.decision) return
  draft.decision = update ?? undefined
  draft.decisionPosition = position
}

function applyCodexUserTurn(draft: LogDraft, value: Record<string, unknown>, offset: number,
  match: ReturnType<CodexMessageOccurrences['observe']>) {
  if (!match || match.role !== 'user' || isInternal(match.text)) return
  const payload = record(value.payload) ?? {}
  const bit = codexLayerBit(value, payload)
  if (match.origin !== offset) {
    if (draft.codexLastUser && draft.codexLastUser.text === match.text) draft.codexLastUser.layers |= bit
    return
  }
  draft.turnStart = draft.steps.length
  if (!questionReply(match.text) && authoredByUser(payload)) {
    const { id, turn } = codexRecordMeta(payload)
    const last = draft.codexLastUser
    // 上一轮正常完成后，若收到同正文、无 turn_id 与 id 且上一轮未写过本层的记录，分不清是补写还是重发，保持现状。
    if (draft.completion && !id && !turn && typeof match.turn === 'number'
      && last && !last.hasId && typeof last.turn !== 'string' && last.text === match.text && !(last.layers & bit)) {
      last.layers |= bit
      return
    }
    if (match.turn !== draft.codexUserTurn || (typeof match.turn === 'number' && draft.hubDispatched)) {
      draft.hubDispatched = HUB_DISPATCH.test(match.text.trimStart())
    }
    draft.codexUserTurn = match.turn
    delete draft.failure
    openTurn(draft)
    draft.codexLastUser = { text: match.text, layers: bit, hasId: !!id, turn: turn || match.turn }
    draft.pendingApprovals.clear()
    clearUnacknowledgedQuestions(draft)
  }
}

/** 跳读时按原始顺序核对入口与用户回合，省略中段的工具步骤、回复和待办。 */
export function ingestCodexHistoryLine(draft: LogDraft, line: string, offset: number, now: number, headContext: boolean): void {
  if (!/"(?:session_meta|user_message|user|UserMessage|assistant|AgentMessage|agent_message|task_started|turn_id|cwd|call_id|tool_call_id)"/u.test(line)) return
  const value = record(parseJson(line))
  if (!value) return
  const payload = record(value.payload) ?? value
  const user = (value.type === 'response_item' && payload.type === 'message' && payload.role === 'user')
    || (value.type === 'event_msg' && (payload.type === 'user_message' || record(payload.item)?.type === 'UserMessage'))
  if (!draft.historyHeader && value.type === 'session_meta') {
    const metadata = codexHeaderMetadata(value)
    if (metadata) draft.historyHeader = { metadata, end: offset + logLineBytes(line) }
  }
  if ((headContext && user) || value.type === 'session_meta') {
    ingestLines(draft, line, now, { offset, initialSize: Infinity })
    return
  }
  const sequence = draft.nextSequence++
  const match = draft.codexReplies?.observe(value, sequence, offset, 'history')
  markCodexSaid(draft.sources, value, match?.origin ?? offset)
  if (draft.codexReplies?.displayCwd !== undefined) draft.cwd = draft.codexReplies.displayCwd
  applyCodexUserTurn(draft, value, offset, match)
  if (value.type === 'response_item' && payload.type === 'message' && payload.role === 'user'
    && authoredByUser(payload) && imageOnlyPrompt(payload)) draft.hubDispatched = false
}

function recordAssistantReply(draft: LogDraft, value: Record<string, unknown>, sequence: number, offset: number): void {
  if (draft.codexReplies) {
    const match = draft.codexReplies.observe(value, sequence, offset)
    markCodexSaid(draft.sources, value, match?.origin ?? offset)
    if (draft.codexReplies.displayCwd !== undefined) draft.cwd = draft.codexReplies.displayCwd
    applyCodexUserTurn(draft, value, offset, match)
    if (match?.accepted && !isInternal(match.text)) recordDecision(draft, match.origin, {
      id: recordId(draft.identity, match.origin, match.role), ...(match.cwd && {sourceCwd: match.cwd}), role: match.role === 'user' ? 'user' : 'assistant', text: match.text, at: timeOf(match.timestamp, 0) || null,
    })
    if (match?.role === 'assistant' && (match.origin === offset || match.hidden)) draft.replyCount++
    return
  }
  const message = record(value.message)
  let content: unknown
  let id = ''
  if (draft.agent === 'claude' && value.type === 'assistant') {
    if (isSyntheticPlaceholder(value)) return
    content = message?.content; id = textOf(value.uuid) || textOf(message?.id)
  } else if (draft.agent === 'antigravity' && value.source === 'MODEL' && ['PLANNER_RESPONSE', 'ASSISTANT', 'MESSAGE'].includes(textOf(value.type).toUpperCase())) {
    content = value.content; id = Number.isSafeInteger(value.step_index) ? `step:${String(value.step_index)}` : ''
  } else return
  const visible = typeof content === 'string' ? content.trim() : Array.isArray(content) ? content.map((item) => { const block = record(item); return block && ['text', 'output_text'].includes(textOf(block.type)) ? textOf(block.text) : '' }).join('').trim() : ''
  const key = id || `record:${sequence}`
  if (visible !== '' && !draft.replyIds.has(key)) {
    draft.replyIds.add(key); draft.replyCount++
    if (draft.replyIds.size > 1000) deleteOldestKey(draft.replyIds)
  }
}

/**
 * Parse complete JSONL text into an existing draft.
 * @param draft - session accumulated so far.
 * @param text - complete lines, each ending in a newline except possibly the last at EOF.
 * @param now - clock used when a line has no timestamp.
 */
export function ingestLines(draft: LogDraft, text: string, now: number, liveBoundary?: { offset: number; initialSize: number }, data?: Uint8Array): void {
  const lines = text.split('\n')
  let byteEnd = liveBoundary?.offset ?? draft.nextByte ?? 0
  let lineStart = 0
  lines.forEach((line, index) => {
    const offset = byteEnd
    // 有原始字节时按换行字节定位；单独传入的一行才按文字计算字节数。
    let length: number
    if (data) {
      const newline = index < lines.length - 1 ? lineBreak(data, lineStart, line.length) : data.length
      length = newline - lineStart
      lineStart = newline + 1
    } else length = logLineBytes(line) - 1
    byteEnd += length + (index < lines.length - 1 ? 1 : 0)
    draft.nextByte = byteEnd + (index === lines.length - 1 && line !== '' ? 1 : 0)
    const live = liveBoundary !== undefined && byteEnd > liveBoundary.initialSize
    ingestRecord(draft, line, now, offset, live)
  })
  if (!draft.terminal) draft.status = activeStatus(draft, now)
  if (draft.title === '') draft.title = fileName(draft.id)
}

/** 已知原始字节位置的单条记录，首扫基线和窗口解析共用同一套卡号与内容规则。 */
export function ingestRecord(draft: LogDraft, line: string, now: number, offset: number, live: boolean): void {
  const repliesBefore = draft.replyCount
  if (line.trim() === '') return
  const value = record(parseJson(line))
  if (value === undefined) return
  const eventTime = timeOf(value.timestamp, 0)
  if (eventTime > 0 && eventTime <= now) {
    const payload = record(value.payload)
    if (draft.agent === 'codex' && payload?.type === 'token_count') {
      const totals = record(record(payload.info)?.total_token_usage)
      const total = totals?.total_tokens
      if (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 && (!draft.usageAt || eventTime >= draft.usageAt)) {
        draft.usageTokens = total; draft.usageAt = eventTime
      }
      const limits = record(payload.rate_limits)
      // 单独计量的另一种额度不是主额度；旧记录不写是哪一种。
      const main = !limits?.limit_id || limits.limit_id === 'codex'
      const windows = [record(limits?.primary), record(limits?.secondary)].flatMap((window) => {
        const used = window?.used_percent
        if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return []
        const minutes = window?.window_minutes
        const reset = window?.resets_at
        return [{ usedPercent: used, observedAt: eventTime,
          ...(typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? { windowMinutes: minutes } : {}),
          ...(typeof reset === 'number' && Number.isFinite(reset) && reset > 0 ? { resetsAt: reset * 1000 } : {}) }]
      })
      if (main && windows.length) {
        const previousAt = quotaSampleTime(draft.quota)
        if (previousAt === undefined || eventTime >= previousAt) draft.quota = windows
      }
    }
    if (draft.agent === 'claude' && value.type === 'assistant') {
      const message = record(value.message); const usage = record(message?.usage); const id = textOf(message?.id)
      const values = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map(key => usage?.[key] ?? 0)
      if (id && usage && values.every(item => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0)) {
        const tokens = (values as number[]).reduce((a, b) => a + b, 0)
        const existing = draft.claudeUsage.get(id)
        if (!existing || tokens >= existing.tokens) draft.claudeUsage.set(id, { tokens, at: eventTime })
        if (draft.claudeUsage.size > 5000) deleteOldestKey(draft.claudeUsage)
      }
    }
  }
  const sequence = draft.nextSequence++
  recordAssistantReply(draft, value, sequence, offset)
  const rawTime = rowTime(value)
  const recordedAt = timeOf(rawTime, 0)
  draft.currentTimeRecorded = recordedAt > 0
  if (recordedAt > draft.lastRecordedAt && recordedAt <= now) draft.lastRecordedAt = recordedAt
  const at = timeOf(rawTime, draft.agent === 'claude' ? draft.lastActivity : now)
  const validActivity = draft.agent !== 'claude'
    || (!isSyntheticPlaceholder(value) && (value.type === 'user' || value.type === 'assistant' || value.type === 'result' || value.type === 'api-request'))
  const kind = textOf(record(value.payload)?.type || value.type)
  const workRecord = draft.agent === 'claude' ? validActivity
    : draft.agent === 'antigravity' ? !!(value.source || value.tool_calls || value.toolCalls || value.status === 'RUNNING')
    : /^(?:turn[._]|task_|item[._]|exec_command|patch_apply|agent_|user_message$|message$|reasoning$|(?:custom_tool|function)_call)/u.test(kind)
  if (workRecord) {
    const workAt = recordedAt || (live ? now : 0)
    if (workAt <= now && workAt > (draft.activityAt ?? 0)) draft.activityAt = workAt
  }
  if (at > 0 && validActivity) {
    if (draft.startedAt === 0) draft.startedAt = at
    draft.lastActivity = Math.max(draft.lastActivity, at)
  }
  if (draft.agent === 'codex') applyCodex(draft, value, at, sequence, offset)
  else if (draft.agent === 'claude') applyClaude(draft, value, at, offset)
  else applyAntigravity(draft, value, at, sequence, offset)
  const prior = draft.priorSteps
  const stepChanged = live && prior.size > 0 && draft.steps.some(step => prior.has(step.id) && !sameActivity(prior.get(step.id), step))
  if (live && (draft.replyCount > repliesBefore || stepChanged)) draft.liveActivityCount++
  if (prior.size) prior.clear()
}

function activeStatus(draft: LogDraft, now: number): MonitorStatus {
  const steps = draft.agent === 'antigravity' && draft.turnStart > 0 ? draft.steps.slice(draft.turnStart) : draft.steps
  if (steps.some(step => step.status === 'running') || (draft.agent === 'codex' && now - draft.lastActivity < ACTIVITY_MS)) return 'running'
  return steps.some(step => step.status === 'error') ? 'error' : 'done'
}

function publishedStatus(draft: LogDraft, now: number): MonitorStatus {
  if (draft.agent === 'codex' && !draft.terminal) return activeStatus(draft, now)
  if (draft.failure) return 'error'
  if (draft.agent !== 'claude') return draft.status
  if (draft.terminal) return 'done'
  if (draft.lastToolOutcome === 'error') return 'error'
  return draft.lastActivity > 0 && now - draft.lastActivity < ACTIVITY_MS ? 'running' : 'unknown'
}

// Draft arrays are mutable, but individual rows are replaced on write.
function snapshotRows<T extends object>(rows: readonly T[], previous?: readonly T[]): readonly T[] {
  if (previous?.length === rows.length && rows.every((row, index) => {
    const prior = previous[index]
    if (prior === undefined) throw new Error(`Missing monitor snapshot row at index ${index}`)
    return equalFields(prior, row)
  })) return previous
  return rows.slice()
}

// Codex UUIDs are scoped to the configuration directory that contains sessions/.
export function scopedSessionId(draft: LogDraft, uuid: string): string {
  const sessions = draft.id.lastIndexOf('/sessions/')
  const root = draft.agent === 'codex' && sessions >= 0 ? draft.id.slice(0, sessions) : draft.agent
  return JSON.stringify([root, uuid])
}

/** 两小时显示期限按还没回来的后台任务里最晚启动的算；没记启动时间或已全部回来未重开时按停下时间算。 */
function backgroundWaitingUntil(draft: LogDraft): number {
  if (draft.replaying || draft.waitingAt === undefined) return 0
  let base = -Infinity
  if (draft.background?.size) {
    for (const task of draft.background.values()) {
      const started = task.at > 0 ? task.at : draft.waitingAt
      if (started > base) base = started
    }
  } else {
    base = draft.waitingAt
  }
  return base + BACKGROUND_MS
}

/**
 * Publish drafts, nesting Codex subagents by their meta id.
 * @param drafts - one per log file.
 * @param now - clock for the fresh-file mark.
 * @returns the page snapshot.
 */
export function publishDrafts(drafts: readonly LogDraft[], now: number): { sessions: MonitorSession[]; running: number } {
  const byMeta = new Map<string, string | undefined>()
  for (const draft of drafts) {
    if (!draft.metaId) continue
    const key = scopedSessionId(draft, draft.metaId)
    byMeta.set(key, byMeta.has(key) ? undefined : draft.id)
  }
  const sessions = drafts.filter(draft => draft.startedAt > 0 || draft.pendingApprovals.size > 0 || draft.claudeNextStep).map((draft): MonitorSession => {
    const parentId = draft.parentMetaId === '' ? undefined : byMeta.get(scopedSessionId(draft, draft.parentMetaId))
    const previous = draft.published
    if (previous && previous.sequence === draft.nextSequence && previous.session.parentId === parentId
      && previous.session.logVersion === draft.logVersion && now >= previous.from && now < previous.until) return previous.session
    let until = Infinity
    const expires = (at: number) => { if (at > now) until = Math.min(until, at) }
    if (!draft.terminal && (draft.agent === 'codex' || (draft.agent === 'claude' && draft.lastToolOutcome !== 'error'))) expires(draft.lastActivity + ACTIVITY_MS)
    const files = draft.files.map((file) => {
      expires(file.at)
      expires(file.at + FRESH_FILE_MS)
      const fresh = now >= file.at && now - file.at < FRESH_FILE_MS
      return fresh === file.fresh ? file : { ...file, fresh }
    })
    let awaitingCodexMeta = draft.codexEntryScan === 'pending'
    if (draft.agent === 'codex' && !draft.sawMeta && !draft.codexEntryScan) {
      const deadline = (draft.codexMetaMissingSince ??= now) + 10_000
      expires(deadline)
      awaitingCodexMeta = now < deadline
    }
    const surface = draft.codexEntryScan === 'pending' && draft.surface === 'exec' ? 'desktop' : draft.surface
    const approvals = [...draft.pendingApprovals.values()].map(issue => draft.sources.checked(issue))
    const pending = draft.claudeNextStep
    const nextStep = surface !== 'subagent' && pending?.shown && !sessionDecisionExpired(pending.issue.at, now) ? pending.issue : undefined
    // 同回合的收尾正文由提问框接管，到期后仍沿用原决定。
    const sameTurn = inClaudeNextStepTurn(draft, draft.decisionPosition)
    if (nextStep?.timeRecorded) expires(nextStep.at + sessionDecisionLifetime + 1)
    if (nextStep) approvals.push(draft.sources.checked(nextStep))
    const attentions = draft.replaying ? [] : snapshotRows(
      [...approvals, ...(draft.failure ? [draft.failure] : [])].sort((a, b) => b.at - a.at), previous?.session.attentions)
    const attention = attentions[0]
    const recap = draft.recap || (draft.completion && draft.reply ? firstLine(draft.reply) : undefined)
    const waitingUntil = backgroundWaitingUntil(draft)
    expires(waitingUntil)
    const next: MonitorSession = {
      id: draft.id,
      ...(draft.successAt !== undefined && { successAt: draft.successAt }),
      ...(draft.terminal && !draft.replaying && draft.endedAt !== undefined && { endedAt: draft.endedAt }),
      ...(draft.completion && !draft.replaying && { completion: draft.completion }),
      ...(draft.logVersion && { logVersion: draft.logVersion }),
      agent: draft.agent,
      surface,
      ...((draft.codexEntryScan === 'limited' || draft.codexEntryScan === 'pending') && { codexEntryUnconfirmed: true }),
      ...((draft.claudeTurnUnconfirmed || draft.claudeSurfaceUnconfirmed || draft.claudeRecordPending) && { claudeTurnUnconfirmed: true }),
      ...(awaitingCodexMeta && { awaitingCodexMeta: true }),
      title: draft.title,
      cwd: draft.cwd, ...(draft.sources.verified && {verifiedCwd: draft.sources.verified}),
      startedAt: draft.startedAt,
      status: publishedStatus(draft, now),
      prompt: draft.prompt,
      ...(draft.plan && !draft.replaying && !draft.planHidden && { plan: draft.plan }),
      ...(waitingUntil > now && { background: true as const }),
      ...(draft.waitingAt !== undefined && !draft.replaying && { backgroundPending: true as const }),
      ...(draft.userStarted && { userStarted: true as const }),
      ...(recap && !draft.replaying && { recap }),
      ...(draft.hubDispatched && { hubDispatched: true }),
      ...((draft.agSteps?.nonInteractive ?? draft.nonInteractive) && { nonInteractive: true }),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(attention !== undefined ? { attention, attentions } : {}),
      decisionMessage: draft.replaying || ((nextStep || sameTurn) && draft.decision && !parseAutoloopAsks(draft.decision.text)) ? null : draft.decision ? draft.sources.checked(draft.decision) : null,
      activityAt: draft.activityAt ?? 0,
      replyCount: draft.replyCount,
      liveActivityCount: draft.liveActivityCount,
      ...(draft.lastRecordedAt > 0 ? { lastRecordedAt: draft.lastRecordedAt } : {}),
      steps: snapshotRows(draft.steps.map(step => draft.sources.checked(step)), previous?.session.steps),
      ...(!draft.terminal && { openTurnStart: draft.turnStart }),
      files: snapshotRows(files, previous?.session.files),
      ...(draft.reads.length > 0 ? { reads: snapshotRows(draft.reads, previous?.session.reads) } : {}),
    }
    const session = previous && equalFields(previous.session, next) ? previous.session : next
    draft.published = { session, sequence: draft.nextSequence, from: now, until }
    return session
  })
  sessions.sort((left, right) => right.startedAt - left.startedAt)
  const running = sessions.filter(session => logRunning(session, now)).length
  return { sessions, running }
}
