import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { appendFile, lstat, mkdir, open, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { completeUtf8Length } from '../shared/log-slice.ts'
import {
  isAgyReviewModel,
  outcomeResults,
  type ContextUse,
  type DispatchDetail,
  type DispatchReason,
  type DispatchRun,
  type DispatchSnapshot,
  type DispatchStep,
  type DispatchStop,
  type OutcomeResult,
} from '../shared/dispatch.ts'
import { failureText } from '../shared/failure-text.ts'
import type { EffectLog, GroupLog } from './log-usage.ts'
import { uuid } from './chat-cli.ts'
import { accountError } from './chat-output.ts'
import { dayKeyOf } from './monitor-usage.ts'

const execFileAsync = promisify(execFile)

const KNOWN_SCRIPTS = [
  'codex-worker',
  'codex-review',
  'codex-browser',
  'agy-worker',
  'agy-ask-plan',
  'agy-ask-read',
  'agy-ask-copy',
  'agy-ask-research',
] as const

type ScriptName = (typeof KNOWN_SCRIPTS)[number]

const SCRIPT_SET = new Set<string>(KNOWN_SCRIPTS)
const EFFECT_SCRIPTS = ['codex-worker', 'agy-worker', 'codex-review'] as const
const WRITE_EFFECT_SCRIPTS = ['codex-worker', 'agy-worker'] as const
const OUTCOME_RESULT_SET = new Set<string>(outcomeResults)
const TRY_DIR_PATTERN = /^try-[1-9]\d*$/u
/** agy-worker 因额度用完换模型、或没连上会话再试一次时，把那次的记录移进「模型名-次数」。 */
const SWAP_DIR_PATTERN = /^(?:gemini|claude)-[a-z0-9.-]+-\d$/u
const MAX_TRY_DIRS = 50
const MAX_EFFECT_SCAN_DIRS = 2000
const MAX_CHECKED_NO_OUTCOME = 20_000
const OUTCOME_MAX_BYTES = 4096
const RUN_DIR_PATTERN = /^\d{8}-\d{6}-\d+$/u
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_RUNS = 200
export const SNAPSHOT_STEPS = 6
const DETAIL_STEPS = 200
const MAX_TEXT_BYTES = 200 * 1024
const MAX_LOG_BYTES = 8 * 1024 * 1024
const READ_CHUNK_BYTES = 256 * 1024
const SMALL_FILE_BYTES = 64 * 1024
const STDERR_TAIL_BYTES = 8 * 1024
const IO_CONCURRENCY = 8
const PID_START_GRACE_MS = 5_000
/** 脚本启动后要先做准备才登记，进程最多早这么久。更早的是碰巧同号的别的进程。 */
const PID_START_BEFORE_MS = 10 * 60_000
const AGY_ASK_BEFORE_MS = 2_000
const AGY_ASK_AFTER_MS = 120_000
const MAX_CACHE_ENTRIES = 512

const EDIT_TOOLS = new Set([
  'edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'apply_patch',
])
const READ_FILE_TOOLS = new Set([
  'read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'read_resource', 'list_resources',
])
const SEARCH_TOOLS = new Set([
  'find_by_name', 'grep_search', 'search_web', 'read_url_content',
])
const COMMAND_TOOLS = new Set([
  'run_command', 'command', 'exec', 'bash', 'shell',
])
const SKIP_TOOLS = new Set([
  'update_steps',
])

const READONLY_HEADS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'nl', 'wc', 'stat', 'file', 'pwd', 'ls', 'tree',
  'find', 'fd', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'awk',
])
const READONLY_GIT_SUBCOMMANDS = new Set([
  'diff', 'log', 'show', 'status', 'branch', 'rev-parse', 'ls-files', 'blame', 'grep',
])

const TEST_COMMAND_PATTERN =
  /(?:^|[\s;&|()])(?:(?:pnpm|npm|yarn|bun)\s+(?:exec\s+|run\s+)?(?:test|vitest|jest|pytest|typecheck|lint|check|tsc)\b|(?:npx\s+)?(?:vitest|pytest|jest|eslint|tsc)\b|node\s+--test\b|(?:cargo|go)\s+test\b|(?:\S*\/)?check\.sh\b|\b(?:typecheck|lint)\b)/iu

const AUTO_STOP_TIME_LIMIT_PATTERN = /已自动停止[：:]\s*总时长超过|总时长超过\s*\d+\s*分钟/u
const AUTO_STOP_STALLED_PATTERN = /已自动停止[：:].*没有任何进展/u
const SANDBOX_ERROR_PATTERN =
  /sandbox[-_\s]*(?:denied|blocked|violation|reject|restrict|error|exec)|blocked by sandbox|denied by sandbox|operation not permitted|read-only file system|permission denied|not permitted|denied_actions|动作被拒绝|命中禁止名单|沙箱(?:拦截|拒绝|禁止)/iu
const networkErrors = [failureText('timeout'), failureText('offline')]

export interface DispatchReasonInput {
  state: DispatchRun['state']
  exitCode?: number | undefined
  stderr?: string | undefined
}

/** 根据结束状态、退出码和 stderr 末尾判断失败或停下的原因；正常做完、运行中或认不出时返回 undefined。 */
export function classifyDispatchReason({ state, exitCode, stderr = '' }: DispatchReasonInput): DispatchReason | undefined {
  if (state === 'running' || state === 'done') return undefined
  if (state === 'lost') return 'lost'
  if (state === 'stopped' || exitCode === 129 || exitCode === 130 || exitCode === 143) return 'stopped'

  const tail = stderr.length > STDERR_TAIL_BYTES ? stderr.slice(-STDERR_TAIL_BYTES) : stderr
  const lines = tail.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).slice(-40)

  if (exitCode === 124) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (AUTO_STOP_TIME_LIMIT_PATTERN.test(lines[i]!)) return 'time-limit'
      if (AUTO_STOP_STALLED_PATTERN.test(lines[i]!)) return 'stalled'
    }
    return 'stalled'
  }
  if (exitCode === 75) return 'handoff'

  // 从末行往前扫，优先认出最后导致退出的直接原因，避免被早期偶发日志盖掉。
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (AUTO_STOP_STALLED_PATTERN.test(line)) return 'stalled'
    if (AUTO_STOP_TIME_LIMIT_PATTERN.test(line)) return 'time-limit'
    const account = accountError(line)
    if (account === 'quota') return accountError(lines.join('\n'))
    if (account) return account
    if (SANDBOX_ERROR_PATTERN.test(line)) return 'sandbox'
    if (networkErrors.some(pattern => pattern.test(line))) return 'network'
  }
  return undefined
}

export interface DispatchProcessInfo {
  /** 进程启动时间（毫秒）。 */
  startedAt: number
  command: string
}

export interface DispatchOptions {
  home?: string
  now?: () => number
  inspectProcesses?: (pids: readonly number[]) => Promise<ReadonlyMap<number, DispatchProcessInfo>>
  kill?: (pid: number, signal: NodeJS.Signals) => void
  stopTimeoutMs?: number
  stopPollMs?: number
  sleep?: (ms: number) => Promise<void>
  /** 设置里关掉的助手不读它的记录。 */
  disabled?: () => readonly string[]
  /** 记下总指挥自己点停了哪些活的文件，一行一个编号；不给就只在这次运行里记得。 */
  stopsFile?: string
  /** 成效扫描每阶段最多扫描的派活目录数，默认 2000。 */
  effectScanLimit?: number
}

export interface ParsedDay {
  day: string
  start: number
  end: number
  stamp: string
  prevStamp: string
}

function dayStamp(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, '0'))
    .join('')
}

/** 校验 YYYY-MM-DD 是否为真实存在的本机日期，返回起止毫秒和目录名日期前缀。 */
export function parseDay(day: string): ParsedDay | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  const startDate = new Date(year, month - 1, date)
  if (
    startDate.getFullYear() !== year
    || startDate.getMonth() !== month - 1
    || startDate.getDate() !== date
  ) return null
  const nextDate = new Date(year, month - 1, date + 1)
  const prevDate = new Date(year, month - 1, date - 1)
  return {
    day,
    start: startDate.getTime(),
    end: nextDate.getTime() - 1,
    stamp: dayStamp(startDate),
    prevStamp: dayStamp(prevDate),
  }
}

export interface ParsedOutcome {
  result: OutcomeResult
  retries: number
}

export interface EffectWriteRun {
  id: string
  agent: 'codex' | 'antigravity'
  model: string
  title: string
  dir: string
  session: string
  thread: string
  startedAt: number
  endedAt?: number
  exitCode?: number
  running: boolean
  /** 总指挥自己点停的。 */
  byMe?: true
  outcome?: ParsedOutcome
  logs: EffectLog[]
  /** 必要日志缺失、不可读或触到上限；有此标记时这件活不给用量。 */
  logsIncomplete?: true
}

export interface EffectReviewRun {
  id: string
  dir: string
  session: string
  startedAt: number
  exitCode: 0 | 2 | 3
}

/** 与入选写代码活共用会话或日志的排除时段（只读续接、临时目录、非同链派活），仅用于用量时间窗挡板。 */
export interface EffectExcludedWindow {
  agent: 'codex' | 'antigravity'
  thread: string
  startedAt: number
  endedAt?: number
  logs: EffectLog[]
}

interface OutcomeScope {
  signature: string
  includes(run: Pick<DispatchRun, 'session' | 'dir'>): Promise<boolean>
}

export interface EffectRunsData {
  writes: EffectWriteRun[]
  reviews: EffectReviewRun[]
  excluded: EffectExcludedWindow[]
  /** 历史上最早一条有效 outcome.json 的写代码派活时间（毫秒），没有为 null。 */
  outcomeSince: number | null
}

/** 临时目录不计入成效：/tmp 和系统给每个用户的 /var/folders，连同它们在 /private 下的真实位置。 */
export function isTempDir(dir: string): boolean {
  return isAbsolute(dir) && /^(?:\/private)?\/(?:tmp|var\/folders)(?:\/|$)/u.test(resolve(dir))
}

interface ParsedDispatch {
  script: ScriptName
  pid: number
  startedAt: number
  session: string
  dir: string
  model: string
  parent: string
  limit?: number
}

interface ParsedExit {
  code: number
  endedAt: number
}

/** 一件活的一轮。打回重做时脚本把上一轮的记录移进 try-1、try-2…，正在进行的这一轮留在记录目录里。 */
interface RunRound {
  dir: string
  path: string
  /** 从 0 起的先后次序，用来对上 clock 里的哪一段。 */
  order: number
  isRoot: boolean
}

interface RunDirEntry {
  id: string
  script: ScriptName
  runDir: string
}

interface RunCandidate {
  id: string
  runDir: string
  meta: ParsedDispatch
  exit: ParsedExit | null
  recovering: boolean
}

/** 步骤从哪条记录读。Antigravity 做的审查自己没有步骤，要读它内层那次提问的。 */
type StepSource = Pick<RunCandidate, 'id' | 'runDir' | 'meta' | 'exit'> & { taskRaw: string }

interface RawStep {
  at: number
  kind: DispatchStep['kind']
  text: string
  ok?: boolean
  /** 仅 edit 步骤记录原始路径，用于按不同文件去重计数。 */
  file?: string
}

interface FileCache<T> {
  ino: bigint
  size: number
  mtimeMs: number
  limit: number
  value: T
}

type LogFormat = 'codex' | 'antigravity' | 'rollout' | 'agy-events'
interface NativeLogState {
  thread?: string
  used?: number
  checkpoints?: number
  /** 续接共用同一个会话日志，按派活时间截取。 */
  samples?: { at: number | null; used: number }[]
  compactions?: number[]
  dev: bigint
  ino: bigint
  size: number
  mtimeNs: bigint
  ctimeNs: bigint
  offset: number
  steps: RawStep[]
  pendingTools: RawStep[]
  /** 只在运行中的 Codex 记录上读末行。null 表示已读过，没有正在跑的命令。 */
  current?: RawStep | null | undefined
}

interface BrainHeader {
  ino: bigint
  size: number
  mtimeMs: number
  createdAt: number | null
  content: string
  truncated: boolean
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function isKnownScript(value: string): value is ScriptName {
  return SCRIPT_SET.has(value)
}

function parseRunId(id: string): { script: ScriptName; runName: string } | null {
  if (!id || id.includes('\0') || id.includes('\\')) return null
  const parts = id.split('/')
  if (parts.length !== 2) return null
  const [script, runName] = parts
  if (!script || !runName || !isKnownScript(script) || !RUN_DIR_PATTERN.test(runName)) return null
  return { script, runName }
}

function cleanLine(text: string): string {
  return text.replace(/[\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function truncateText(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text
}

function trimEdgePunctuation(input: string): string {
  let text = input.trim()
  const pairs: readonly [string, string][] = [
    ['「', '」'], ['『', '』'], ['《', '》'], ['“', '”'], ['‘', '’'], ['"', '"'], ["'", "'"], ['(', ')'], ['（', '）'], ['[', ']'],
  ]
  for (;;) {
    const before = text
    // 先剥掉开头和结尾的常见引导或句末标点，保留行内成对括号。
    text = text.replace(/^[\s，。、；：！？,.;:!?\-—–·•#*>~`…]+/u, '')
      .replace(/[\s，。、；：！？,.;:!?\-—–·•~`…]+$/u, '')
    for (const [openChar, closeChar] of pairs) {
      if (text.startsWith(openChar) && text.endsWith(closeChar) && text.length >= 2) {
        text = text.slice(openChar.length, -closeChar.length).trim()
      }
    }
    if (text === before) break
  }
  return text
}

function extractTaskBody(script: ScriptName, raw: string): string {
  const normalized = raw.replace(/\r\n?/gu, '\n').trim()
  if (!normalized) return ''
  let paragraphs = normalized.split(/\n\s*\n+/u).map(p => p.trim()).filter(Boolean)
  if (!paragraphs.length) return ''

  // codex-worker --read 会在开头插入只读任务说明段。
  if (paragraphs[0]!.startsWith('【只读任务】')) {
    if (paragraphs.length > 1) paragraphs = paragraphs.slice(1)
    else return ''
  }

  // agy-worker 的固定指令头与续接说明段跳过后再取真正任务。
  if (script === 'agy-worker' && paragraphs.length > 1 && paragraphs[0]!.startsWith('【写代码任务】只改这个工作树里')) {
    paragraphs = paragraphs.slice(1)
    if (paragraphs.length > 1 && paragraphs[0]!.startsWith('续接说明：原任务全文在')) {
      paragraphs = paragraphs.slice(1)
    }
  }

  // agy-ask（以及转交给 codex-worker 后的 prompt）的头部说明以「用中文。」段落结尾。
  const isAsk = script.startsWith('agy-ask-') || /^【(?:独立出大方案|文案和交互顾问|只读排查|联网调研)】/u.test(paragraphs[0]!)
  if (isAsk) {
    const marker = paragraphs.findIndex(p => p.includes('用中文。'))
    if (marker >= 0) {
      paragraphs = paragraphs.slice(marker + 1)
    } else {
      // 缺「用中文。」标记时，仍过滤掉 readonly 说明段，避免被当成标题。
      paragraphs = paragraphs.filter(p => !isReadonlyNote(p))
    }
  }

  // 再防一次单独残留的 readonly 说明段。
  while (paragraphs.length && isReadonlyNote(paragraphs[0]!)) {
    paragraphs = paragraphs.slice(1)
  }

  return paragraphs.join('\n\n').trim()
}

function isReadonlyNote(paragraph: string): boolean {
  return /(?:可以读\s+\S+\s+里的代码和文件|不要改任何东西|命令只能单独用\s+ls|readonly)/iu.test(paragraph)
    && (paragraph.includes('不要改任何东西') || paragraph.includes('命令只能单独用') || /^readonly\b/iu.test(paragraph))
}

function extractTitle(script: ScriptName, dir: string, taskRaw: string): string {
  if (script === 'codex-review') {
    const name = dir ? basename(dir.replace(/\/+$/u, '')) : ''
    return truncateText(name ? `审查 ${name}` : '审查', 40)
  }
  const body = extractTaskBody(script, taskRaw)
  const firstLine = body.split('\n').map(line => line.trim()).find(Boolean) ?? ''
  if (!firstLine) {
    if (!taskRaw.trim() && dir) {
      const name = basename(dir.replace(/\/+$/u, ''))
      return truncateText(name || script, 40)
    }
    return ''
  }
  const withoutBracketPrefix = firstLine.replace(/^(?:【[^】]*】\s*)+/u, '')
  const cleaned = trimEdgePunctuation(withoutBracketPrefix)
  return truncateText(cleaned || trimEdgePunctuation(firstLine), 40)
}

function roleFor(script: ScriptName, taskRaw: string): DispatchRun['role'] {
  switch (script) {
    case 'codex-worker':
      return taskRaw.trimStart().startsWith('【只读任务】') ? 'read' : 'write'
    case 'codex-review':
      return 'review'
    case 'codex-browser':
      return 'browse'
    case 'agy-worker':
      return 'write'
    case 'agy-ask-plan':
      return 'plan'
    case 'agy-ask-read':
      return 'read'
    case 'agy-ask-copy':
      return 'copy'
    case 'agy-ask-research':
      return 'research'
  }
}

function agentFor(script: ScriptName, model = ''): DispatchRun['agent'] {
  if (script === 'codex-review') return isAgyReviewModel(model) ? 'antigravity' : 'codex'
  return script.startsWith('codex-') ? 'codex' : 'antigravity'
}

/** 某脚本目录是否可以整目录跳过：codex-review 既可能是 Codex 也可能是 Antigravity，两家都关掉才跳过。 */
function scriptDisabled(script: ScriptName, disabled: readonly string[]): boolean {
  if (script === 'codex-review') return disabled.includes('codex') && disabled.includes('antigravity')
  return disabled.includes(agentFor(script))
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.floor(value * 1000) : Math.floor(value)
  }
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function unwrapShellCommand(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (!Array.isArray(raw)) return ''
  const parts = raw.filter((item): item is string => typeof item === 'string')
  if (parts.length === 3 && ['sh', 'bash', 'zsh', 'fish'].includes(basename(parts[0]!)) && /^-[a-z]*c$/u.test(parts[1]!)) {
    return parts[2]!
  }
  return parts.join(' ')
}

function hasWriteRedirection(command: string): boolean {
  // 去掉 2>&1 和 2>/dev/null 这类常见非落盘重定向后再判断是否写文件。
  const stripped = command.replace(/\b2>&1\b/gu, '').replace(/\b2>\s*\/dev\/null\b/gu, '')
  return /(?:^|[^-])>/u.test(stripped)
}

function isReadonlySegment(segment: string): boolean {
  const cleaned = segment.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/u, '')
  if (!cleaned) return true
  const tokens = cleaned.split(/\s+/u)
  const head = basename(tokens[0]!)
  if (head === 'cd') return true
  if (READONLY_HEADS.has(head)) return true
  if (head === 'sed') {
    return tokens.includes('-n') && !tokens.some(t => /^-.*i/u.test(t) || t === '--in-place')
  }
  if (head === 'git') {
    let i = 1
    while (i < tokens.length) {
      const tok = tokens[i]!
      if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree') { i += 2; continue }
      if (tok.startsWith('-')) { i++; continue }
      return READONLY_GIT_SUBCOMMANDS.has(tok)
    }
    return false
  }
  return false
}

/** 采信执行结果时必须是检查本身，不能只是参数里提到了检查命令。 */
export function checkHead(command: string) {
  return /^(?:(?:pnpm|npm|yarn|bun) (?:exec |run )?(?:test|vitest|jest|pytest|type-?check|lint|check|tsc|build)|(?:npx )?(?:vitest|pytest|jest|eslint|tsc|vue-tsc)|node --test|(?:cargo|go) test|check\.sh|typecheck|lint)(?=[: ]|$)/u.exec(command)?.[0]
}

export function classifyCommand(command: string): 'test' | 'read' | 'command' {
  const trimmed = cleanLine(command)
  if (!trimmed) return 'command'
  if (TEST_COMMAND_PATTERN.test(trimmed)) return 'test'
  if (!hasWriteRedirection(trimmed)) {
    const segments = trimmed.split(/\s*(?:&&|\|\||[|;])\s*/u).map(s => s.trim()).filter(Boolean)
    if (segments.length && segments.every(isReadonlySegment)) {
      const hasRealRead = segments.some(s => basename(s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/u, '').split(/\s+/u)[0]!) !== 'cd')
      if (hasRealRead) return 'read'
    }
  }
  return 'command'
}

function stepText(kind: DispatchStep['kind'], text: string): string {
  return truncateText(cleanLine(text), kind === 'say' ? 400 : 160)
}

function fileDisplayName(path: string): string {
  const cleaned = path.replace(/\/+$/u, '')
  return basename(cleaned) || cleaned
}

/** events.jsonl 里的命令带着 `/bin/zsh -lc '…'` 外壳。 */
function codexCommand(raw: unknown): string {
  return unwrapShellCommand(raw).replace(/^\S*\/(?:ba|z)?sh -l?c (["'])([\s\S]*)\1$/u, '$2')
}

/** events.jsonl 的一行。记录本身没有时间，由调用方按写入进度给出。 */
function parseCodexLine(line: string, at: number, state: NativeLogState): void {
  const out = state.steps
  let row: Record<string, unknown> | undefined
  try { row = asObject(JSON.parse(line)) } catch { return }
  if (row?.type === 'thread.started' && uuid(row.thread_id)) state.thread = row.thread_id.toLowerCase()
  const item = asObject(row?.item)
  if (row?.type !== 'item.completed' || !item) return
  const ok = typeof item.exit_code === 'number' ? item.exit_code === 0
    : item.status === 'completed' ? true : item.status === 'failed' || item.status === 'declined' ? false : undefined
  const push = (kind: DispatchStep['kind'], raw: string, more: Partial<RawStep> = {}) => {
    const text = stepText(kind, raw)
    if (text) out.push({ at, kind, text, ...more })
  }
  if (item.type === 'agent_message' && typeof item.text === 'string') push('say', item.text)
  else if (item.type === 'command_execution') {
    const command = codexCommand(item.command)
    push(classifyCommand(command), command, ok === undefined ? {} : { ok })
  } else if (item.type === 'file_change' && Array.isArray(item.changes)) {
    for (const entry of item.changes) {
      const path = asObject(entry)?.path
      if (typeof path === 'string' && path) push('edit', fileDisplayName(path), { file: path, ...(ok !== undefined && { ok }) })
    }
  } else if (item.type === 'web_search' && typeof item.query === 'string') push('read', item.query, { ok: true })
}

function parseUsage(line: Buffer, format: 'rollout' | 'agy-events', state: NativeLogState) {
  if (format === 'rollout' && !line.includes('token_count') && !line.includes('compacted')) return
  let row
  try { row = JSON.parse(line.toString()) } catch { return }
  if (format === 'agy-events') {
    if (!state.thread && uuid(row?.conversation_id)) state.thread = row.conversation_id.toLowerCase()
    const step = row?.step_update ?? (row?.type === 'step_update' ? row : undefined)
    if (step?.step_type === 'checkpoint') {
      if (step.state === 'DONE') state.checkpoints = (state.checkpoints ?? 0) + 1
      return
    }
    const usage = step?.usage
    if (!usage) return
    // 输入和总量都不含缓存读取。
    const used = usage.input_tokens + (usage.cache_read_tokens ?? 0)
    if (Number.isSafeInteger(used) && used >= 0) state.used = used
    return
  }
  const at = parseTimestamp(row?.timestamp)
  if (row?.type === 'compacted' && at !== null) (state.compactions ??= []).push(at)
  if (row?.type !== 'event_msg' || row.payload?.type !== 'token_count') return
  const used = row.payload.info?.last_token_usage?.input_tokens
  if (Number.isSafeInteger(used) && used >= 0) (state.samples ??= []).push({ at, used })
}

function extractArgString(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return ''
  for (const key of keys) {
    const val = args[key]
    if (typeof val !== 'string' || !val.trim()) continue
    // Antigravity 的参数值常是再编码过一次的 JSON 字符串。
    if (/^".*"$/su.test(val)) try { const inner: unknown = JSON.parse(val); if (typeof inner === 'string') return inner } catch { /* 原样使用 */ }
    return val
  }
  return ''
}

function parseAgyLine(line: string, out: RawStep[], pendingTools: RawStep[]): void {
  let row: Record<string, unknown> | undefined
  try { row = asObject(JSON.parse(line)) } catch { return }
  if (!row || typeof row.type !== 'string') return

  if (row.type === 'USER_INPUT') {
    pendingTools.length = 0
    return
  }

  if (row.type === 'GENERIC' || row.type === 'ERROR_MESSAGE') {
    const target = pendingTools.shift()
    if (!target) return
    if (typeof row.exit_code === 'number') target.ok = row.exit_code === 0
    else if (row.type === 'ERROR_MESSAGE' || row.status === 'ERROR' || row.status === 'FAILED') target.ok = false
    else if (row.status === 'DONE') target.ok = true
    return
  }

  if (row.type !== 'PLANNER_RESPONSE') return
  pendingTools.length = 0
  const at = parseTimestamp(row.created_at) ?? parseTimestamp(row.timestamp)
  if (at === null) return

  if (typeof row.content === 'string' && row.content.trim()) {
    const formatted = stepText('say', row.content)
    if (formatted) out.push({ at, kind: 'say', text: formatted })
  }

  if (!Array.isArray(row.tool_calls)) return
  for (const rawCall of row.tool_calls) {
    const call = asObject(rawCall)
    if (!call || typeof call.name !== 'string') continue
    const name = call.name
    const args = asObject(call.args)
    if (SKIP_TOOLS.has(name)) {
      // 跳过进度清单更新，但仍占位消费对应的 GENERIC 回执以保持队列对齐。
      pendingTools.push({ at, kind: 'command', text: '' })
      continue
    }
    let step: RawStep | undefined
    if (EDIT_TOOLS.has(name)) {
      const filePath = extractArgString(args, ['Path', 'TargetFile', 'path', 'file_path', 'FilePath'])
      const display = filePath ? fileDisplayName(filePath) : name
      step = { at, kind: 'edit', text: stepText('edit', display), ...(filePath && { file: filePath }) }
    } else if (READ_FILE_TOOLS.has(name)) {
      const filePath = extractArgString(args, ['Path', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'path', 'Uri'])
      const display = filePath ? fileDisplayName(filePath) : name
      step = { at, kind: 'read', text: stepText('read', display) }
    } else if (SEARCH_TOOLS.has(name)) {
      const query = extractArgString(args, ['query', 'Query', 'Pattern', 'Url', 'SearchPath', 'DirectoryPath'])
      const display = query ? (query.startsWith('/') ? fileDisplayName(query) : query) : name
      step = { at, kind: 'read', text: stepText('read', display) }
    } else if (COMMAND_TOOLS.has(name)) {
      const cmd = extractArgString(args, ['CommandLine', 'command', 'cmd'])
      const kind = classifyCommand(cmd)
      step = { at, kind, text: stepText(kind, cmd || name) }
    } else {
      const summary = extractArgString(args, ['toolSummary', 'Prompt', 'Role', 'query', 'Path'])
      const display = summary ? (summary.startsWith('/') ? fileDisplayName(summary) : summary) : name
      step = { at, kind: 'command', text: stepText('command', display) }
    }
    if (step.text) {
      out.push(step)
      pendingTools.push(step)
    }
  }
}

function partialProcessRows(error: unknown): { stdout: string } | null {
  return error && typeof error === 'object' && 'code' in error && error.code === 1
    && 'stdout' in error && typeof error.stdout === 'string'
    ? { stdout: error.stdout }
    : null
}

async function defaultInspectProcesses(pids: readonly number[]): Promise<ReadonlyMap<number, DispatchProcessInfo>> {
  const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))]
  const result = new Map<number, DispatchProcessInfo>()
  if (!unique.length) return result
  const batchSize = 32
  for (let i = 0; i < unique.length; i += batchSize) {
    const chunk = unique.slice(i, i + batchSize).join(',')
    const output = await execFileAsync('/bin/ps', ['-ww', '-p', chunk, '-o', 'pid=,lstart=,command='], {
      timeout: 3000,
      maxBuffer: 2_000_000,
      env: { LC_ALL: 'C', TZ: 'UTC' },
    }).catch((error: unknown) => {
      // 一个都没找到时 ps 以 1 退出。其余是没查成，不能当成进程已经没了。
      const rows = partialProcessRows(error)
      if (!rows) throw error
      return rows
    })
    for (const line of output.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/u.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const startedAt = Date.parse(match[2]!.replace(/\s+/gu, ' ') + ' UTC')
      if (Number.isFinite(startedAt)) result.set(pid, { startedAt, command: match[3]! })
    }
  }
  return result
}

async function mapLimited<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

function isInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

export async function readDispatchTail(runDir: string, name: 'stderr.log' | 'events.jsonl' | 'gate.log'): Promise<FileCache<string> | undefined> {
  const filePath = join(runDir, name)
  let handle
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) return
    const real = await realpath(filePath)
    if (!isInsideRoot(real, runDir)) return
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW)
    const fInfo = await handle.stat({ bigint: true })
    if (!fInfo.isFile()) return
    const totalSize = Number(fInfo.size)
    const toRead = Math.min(totalSize, STDERR_TAIL_BYTES)
    const start = totalSize - toRead
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, start + offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    // 从中间截尾时跳过开头残缺的 UTF-8 延续字节，避免出现替换字符。
    let lead = 0
    if (start > 0) {
      while (lead < offset && (buf[lead]! & 0xc0) === 0x80) lead++
    }
    const text = buf.toString('utf8', lead, offset)
    return { ino: fInfo.ino, size: totalSize, mtimeMs: Number(fInfo.mtimeNs) / 1e6, limit: STDERR_TAIL_BYTES, value: text }
  } catch {
    return
  } finally {
    await handle?.close()
  }
}

function evictOld<K, V>(map: Map<K, V>, max = MAX_CACHE_ENTRIES): void {
  while (map.size > max) {
    const first = map.keys().next().value
    if (first === undefined) break
    map.delete(first)
  }
}

/** 按目录名里的「年月日-时分秒」从旧到新排序，同秒按编号兜底。 */
function compareRunDirOldest(a: RunDirEntry, b: RunDirEntry): number {
  const stampA = basename(a.runDir).slice(0, 15)
  const stampB = basename(b.runDir).slice(0, 15)
  if (stampA !== stampB) return stampA < stampB ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** 安全异步读取受限大小的普通文件（拒绝符号链接，按 UTF-8 安全截断）。 */
export async function readSafeFile(filePath: string, rootDir: string, maxBytes: number): Promise<{ text: string; ino: bigint; size: number; mtimeMs: number } | null> {
  let handle
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) return null
    const real = await realpath(filePath)
    if (!isInsideRoot(real, rootDir)) return null
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW)
    const fInfo = await handle.stat({ bigint: true })
    if (!fInfo.isFile()) return null
    const totalSize = Number(fInfo.size)
    const toRead = Math.min(totalSize, maxBytes)
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const validLen = totalSize > maxBytes ? completeUtf8Length(buf.subarray(0, offset)) : offset
    return {
      text: buf.toString('utf8', 0, validLen),
      ino: fInfo.ino,
      size: totalSize,
      mtimeMs: Number(fInfo.mtimeNs) / 1e6,
    }
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

export const checkSession = 'acceptance:'
export class Dispatch {
  private readonly home: string
  private readonly now: () => number
  private readonly inspectProcesses: (pids: readonly number[]) => Promise<ReadonlyMap<number, DispatchProcessInfo>>
  private readonly killProcess: (pid: number, signal: NodeJS.Signals) => void
  private readonly stopTimeoutMs: number
  private readonly stopPollMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly disabled: () => readonly string[]
  private readonly effectScanLimit: number
  private readonly stopsFile: string | undefined
  /** 总指挥自己点停的活。进程被谁结束的，派活记录里看不出来，只能在他点的时候记。 */
  private stops: Promise<Set<string>> | undefined
  /** 正在「都停下」的对话，和点下去的时间。 */
  private readonly halts = new Map<string, number>()

  private readonly dispatchCache = new Map<string, FileCache<ParsedDispatch | null>>()
  private readonly exitCache = new Map<string, FileCache<ParsedExit | null>>()
  private readonly outcomeCache = new Map<string, FileCache<ParsedOutcome | null>>()
  private readonly textCache = new Map<string, FileCache<string>>()
  private readonly stderrTailCache = new Map<string, FileCache<string>>()
  private readonly eventIdCache = new Map<string, FileCache<string | null>>()
  private readonly effectEventIdCache = new Map<string, FileCache<{ thread: string | null; truncated: boolean }>>()
  private readonly nativePathCache = new Map<string, string>()
  /** 干完了还是对不上自己那份记录的只读活，以后也对不上，不用每次再找一遍。 */
  private readonly lostAsks = new Set<string>()
  private readonly rollouts = new Map<string, string | null>()
  private indexing: Promise<void> | undefined
  private readonly nativeLogCache = new Map<string, NativeLogState>()
  private readonly reading = new Map<string, Promise<NativeLogState | undefined>>()
  private readonly brainHeaderCache = new Map<string, BrainHeader>()
  /** 按启用的写代码脚本集合记住历史上最早一条有效 outcome.json 的派活时间，找到后不再重找。 */
  private readonly earliestOutcomeCache = new Map<string, number>()
  /** 已查过且已结束、确认无有效 outcome.json 的派活目录编号，避免反复扫描旧目录。 */
  private readonly checkedNoOutcomeDirs = new Set<string>()

  constructor(options: DispatchOptions = {}) {
    this.home = options.home ?? homedir()
    this.now = options.now ?? (() => Date.now())
    this.inspectProcesses = options.inspectProcesses ?? defaultInspectProcesses
    this.killProcess = options.kill ?? ((pid, signal) => { process.kill(pid, signal) })
    this.stopTimeoutMs = options.stopTimeoutMs ?? 12_000
    this.stopPollMs = options.stopPollMs ?? 500
    this.sleep = options.sleep ?? (ms => delay(ms))
    this.disabled = options.disabled ?? (() => [])
    this.stopsFile = options.stopsFile
    this.effectScanLimit = Math.max(1, options.effectScanLimit ?? MAX_EFFECT_SCAN_DIRS)
  }

  private get runsDir(): string {
    return join(this.home, 'agent-tools', 'runs')
  }

  private get workerBin(): string {
    return join(this.home, 'bin', 'codex-worker')
  }

  /** 校验 runs 目录和派活入口脚本是否存在，返回 runs 的真实路径。 */
  private async resolvedRunsRoot(): Promise<string | null> {
    try {
      const [runsInfo, binInfo] = await Promise.all([lstat(this.runsDir), stat(this.workerBin)])
      if (runsInfo.isSymbolicLink() || !runsInfo.isDirectory() || !binInfo.isFile()) return null
      return await realpath(this.runsDir)
    } catch {
      return null
    }
  }

  /** 群清单只需确认入口还在，派活状态由各群共用的一轮检查读取。 */
  async available(): Promise<boolean> {
    return await this.resolvedRunsRoot() !== null
  }

  /** 校验 id 并确认记录目录在 runsReal 内、且脚本目录与记录目录均非符号链接。 */
  private async resolveRunDir(runsReal: string, id: string): Promise<{ script: ScriptName; runName: string; dir: string } | null> {
    const parsed = parseRunId(id)
    if (!parsed) return null
    const scriptDir = join(runsReal, parsed.script)
    const runDir = join(scriptDir, parsed.runName)
    try {
      const scriptStat = await lstat(scriptDir)
      if (scriptStat.isSymbolicLink() || !scriptStat.isDirectory()) return null
      const runStat = await lstat(runDir)
      if (runStat.isSymbolicLink() || !runStat.isDirectory()) return null
      const real = await realpath(runDir)
      if (real !== runDir || !isInsideRoot(real, runsReal)) return null
      return { script: parsed.script, runName: parsed.runName, dir: real }
    } catch {
      return null
    }
  }

  private async readCached<T>(
    cache: Map<string, FileCache<T>>,
    filePath: string,
    rootDir: string,
    maxBytes: number,
    parse: (text: string) => T,
  ): Promise<T | null> {
    try {
      const info = await lstat(filePath, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) return null
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const cached = cache.get(filePath)
      if (cached && cached.ino === info.ino && cached.size === size && cached.mtimeMs === mtimeMs && (cached.limit >= maxBytes || size <= cached.limit)) {
        return cached.value
      }
    } catch {
      cache.delete(filePath)
      return null
    }
    const read = await readSafeFile(filePath, rootDir, maxBytes)
    if (!read) {
      cache.delete(filePath)
      return null
    }
    const value = parse(read.text)
    cache.set(filePath, { ino: read.ino, size: read.size, mtimeMs: read.mtimeMs, limit: maxBytes, value })
    evictOld(cache)
    return value
  }

  private async readDispatch(runDir: string, expectedScript: ScriptName): Promise<ParsedDispatch | null> {
    const filePath = join(runDir, 'dispatch.json')
    return this.readCached(this.dispatchCache, filePath, runDir, SMALL_FILE_BYTES, text => {
      let row: Record<string, unknown> | undefined
      try { row = asObject(JSON.parse(text)) } catch { return null }
      if (!row) return null
      const script = typeof row.script === 'string' && isKnownScript(row.script) ? row.script : null
      if (!script || script !== expectedScript) return null
      const pid = row.pid
      const startedSec = row.startedAt
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
      // 目录名末尾就是登记它的进程号。对不上说明记录不可信，不能拿来停活。
      if (basename(runDir).split('-').at(-1) !== String(pid)) return null
      if (typeof startedSec !== 'number' || !Number.isFinite(startedSec) || startedSec <= 0) return null
      return {
        script,
        pid,
        startedAt: Math.floor(startedSec * 1000),
        session: typeof row.session === 'string' ? row.session : '',
        dir: typeof row.dir === 'string' ? row.dir : '',
        model: typeof row.model === 'string' ? row.model : '',
        ...(typeof row.context === 'number' && Number.isSafeInteger(row.context) && row.context >= 0 && { limit: row.context }),
        parent: typeof row.parent === 'string' ? row.parent : '',
      }
    })
  }

  private async readExit(runDir: string): Promise<ParsedExit | null> {
    const filePath = join(runDir, 'exit')
    return this.readCached(this.exitCache, filePath, runDir, 1024, text => {
      const match = /^\s*(-?\d+)\s+(\d+(?:\.\d+)?)\s*$/u.exec(text)
      if (!match) return null
      const code = Number(match[1])
      const sec = Number(match[2])
      if (!Number.isSafeInteger(code) || !Number.isFinite(sec) || sec <= 0) return null
      return { code, endedAt: Math.floor(sec * 1000) }
    })
  }

  /** 安全读取 outcome.json（拒绝符号链接、限制大小、严格校验 version=1 与字段；不读 gate.json）。 */
  private async readOutcome(runDir: string): Promise<ParsedOutcome | null> {
    const filePath = join(runDir, 'outcome.json')
    try {
      const info = await lstat(filePath, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile() || Number(info.size) > OUTCOME_MAX_BYTES) {
        this.outcomeCache.delete(filePath)
        return null
      }
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const cached = this.outcomeCache.get(filePath)
      if (cached && cached.ino === info.ino && cached.size === size && cached.mtimeMs === mtimeMs) {
        return cached.value
      }
    } catch {
      this.outcomeCache.delete(filePath)
      return null
    }
    const read = await readSafeFile(filePath, runDir, OUTCOME_MAX_BYTES)
    if (!read || read.size > OUTCOME_MAX_BYTES) {
      this.outcomeCache.delete(filePath)
      return null
    }
    let parsed: ParsedOutcome | null = null
    try {
      const row = asObject(JSON.parse(read.text))
      if (
        row
        && row.version === 1
        && typeof row.result === 'string'
        && OUTCOME_RESULT_SET.has(row.result)
        && typeof row.retries === 'number'
        && Number.isSafeInteger(row.retries)
        && row.retries >= 0
      ) {
        parsed = { result: row.result as OutcomeResult, retries: row.retries }
      }
    } catch { /* 坏文件当没有 */ }
    this.outcomeCache.set(filePath, { ino: read.ino, size: read.size, mtimeMs: read.mtimeMs, limit: OUTCOME_MAX_BYTES, value: parsed })
    evictOld(this.outcomeCache)
    return parsed
  }

  private async readEventSessionId(
    eventsPath: string,
    allowedDir: string,
    agent: 'codex' | 'antigravity',
  ): Promise<{ thread: string | null; truncated: boolean } | null> {
    const cacheKey = `${agent}\0${eventsPath}`
    try {
      const info = await lstat(eventsPath, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) {
        this.effectEventIdCache.delete(cacheKey)
        return null
      }
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const cached = this.effectEventIdCache.get(cacheKey)
      if (cached && cached.ino === info.ino && cached.size === size && cached.mtimeMs === mtimeMs) {
        return cached.value
      }
    } catch {
      this.effectEventIdCache.delete(cacheKey)
      return null
    }
    const read = await readSafeFile(eventsPath, allowedDir, SMALL_FILE_BYTES)
    if (!read) {
      this.effectEventIdCache.delete(cacheKey)
      return null
    }
    let thread: string | null = null
    for (const line of read.text.split('\n')) {
      if (!line.trim()) continue
      let row: Record<string, unknown> | undefined
      try { row = asObject(JSON.parse(line)) } catch { continue }
      if (!row) continue
      if (agent === 'codex') {
        if (row.type === 'thread.started' && uuid(row.thread_id)) {
          thread = row.thread_id.toLowerCase()
          break
        }
      } else if (uuid(row.conversation_id)) {
        thread = row.conversation_id.toLowerCase()
        break
      }
    }
    const value = { thread, truncated: read.size > SMALL_FILE_BYTES }
    this.effectEventIdCache.set(cacheKey, { ino: read.ino, size: read.size, mtimeMs: read.mtimeMs, limit: SMALL_FILE_BYTES, value })
    evictOld(this.effectEventIdCache)
    return value
  }

  /** 按先后列出一件活每一轮的记录，最后一个是记录目录本身。用量、步骤和成效共用。swaps 是换模型前没做成的几次，只用来算用量和认会话，不算一轮。 */
  private async rounds(runDir: string): Promise<{ rounds: RunRound[]; swaps: RunRound[]; incomplete: boolean }> {
    const entries = await readdir(runDir).catch(() => null)
    if (!entries) return { rounds: [], swaps: [], incomplete: true }
    const names = entries
      .filter(name => TRY_DIR_PATTERN.test(name))
      .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
    const swapped = entries.filter(name => SWAP_DIR_PATTERN.test(name)).sort()
    let incomplete = names.length > MAX_TRY_DIRS || swapped.length > MAX_TRY_DIRS
    const collect = async (list: string[]) => {
      const found: RunRound[] = []
      for (const [order, name] of list.slice(0, MAX_TRY_DIRS).entries()) {
        const dir = join(runDir, name)
        const info = await lstat(dir).catch(() => null)
        if (!info?.isDirectory() || await realpath(dir).catch(() => null) !== dir) {
          incomplete = true
          continue
        }
        found.push({ dir, path: join(dir, 'events.jsonl'), order, isRoot: false })
      }
      return found
    }
    const swaps = await collect(swapped), rounds = await collect(names)
    rounds.push({ dir: runDir, path: join(runDir, 'events.jsonl'), order: names.length, isRoot: true })
    return { rounds, swaps, incomplete }
  }

  /** 仅从 events.jsonl（含前几轮和换模型前的子目录）轻量提取会话编号，用于历史追齐和排除时段初筛，不触发 rollout 索引。 */
  private async readRunThreads(runDir: string, agent: 'codex' | 'antigravity'): Promise<{ thread: string; threads: string[] }> {
    const { rounds, swaps } = await this.rounds(runDir)
    let rootThread = ''
    let fallbackThread = ''
    const threads = new Set<string>()
    for (const source of [...swaps, ...rounds]) {
      const info = await lstat(source.path).catch(() => null)
      if (!info || info.isSymbolicLink() || !info.isFile()) continue
      const real = await realpath(source.path).catch(() => null)
      if (!real || real !== source.path || !isInsideRoot(real, source.dir)) continue
      const found = await this.readEventSessionId(real, source.dir, agent)
      if (found?.thread) {
        threads.add(found.thread)
        if (source.isRoot) rootThread = found.thread
        else fallbackThread = found.thread
      }
    }
    return { thread: rootThread || fallbackThread, threads: [...threads] }
  }

  /** 收集本次派活每一轮的会话编号与用量日志文件，拒绝符号链接并标记必要日志是否缺失或超限。 */
  private async collectLogs(
    runDir: string,
    agent: 'codex' | 'antigravity',
    endedAt: number | undefined,
    needLogs: boolean,
    rolloutScan?: { indexed: boolean },
  ): Promise<{ thread: string; threads: string[]; logs: EffectLog[]; incomplete: boolean }> {
    let { rounds, swaps, incomplete } = await this.rounds(runDir)
    let rootThread = ''
    let fallbackThread = ''
    const threads = new Set<string>()
    const logs: EffectLog[] = []
    const seenFiles = new Set<string>()

    for (const source of [...swaps, ...rounds]) {
      let info
      try {
        info = await lstat(source.path, { bigint: true })
      } catch {
        // 少了任何一次的日志，剩下的加起来都偏少，不能当成整件活的用量。
        incomplete = true
        continue
      }
      if (info.isSymbolicLink() || !info.isFile()) {
        incomplete = true
        continue
      }
      const real = await realpath(source.path).catch(() => null)
      if (!real || real !== source.path || !isInsideRoot(real, source.dir)) {
        incomplete = true
        continue
      }

      const found = await this.readEventSessionId(real, source.dir, agent)
      if (!found) {
        incomplete = true
        continue
      }
      if (found.thread) {
        threads.add(found.thread)
        if (source.isRoot) rootThread = found.thread
        else fallbackThread = found.thread
      } else if (agent === 'codex' && found.truncated) {
        incomplete = true
      }
      if (needLogs && agent === 'antigravity') {
        const key = `${info.dev}:${info.ino}`
        if (!seenFiles.has(key)) {
          seenFiles.add(key)
          logs.push({
            agent: 'antigravity',
            ...(found.thread && { session: found.thread }),
            path: real,
            dev: String(info.dev),
            ino: String(info.ino),
          })
        }
      }
    }

    if (needLogs && agent === 'codex') {
      for (const thread of threads) {
        const log = await this.rollout(thread, endedAt, rolloutScan)
        if (!log) {
          incomplete = true
          continue
        }
        const info = await lstat(log.path, { bigint: true }).catch(() => null)
        if (!info || info.isSymbolicLink() || !info.isFile()) {
          incomplete = true
          continue
        }
        const real = await realpath(log.path).catch(() => null)
        if (!real || real !== log.path) {
          incomplete = true
          continue
        }
        const key = `${info.dev}:${info.ino}`
        if (!seenFiles.has(key)) {
          seenFiles.add(key)
          logs.push({ agent: 'codex', session: thread, path: real, dev: String(info.dev), ino: String(info.ino) })
        }
      }
    }

    return { thread: rootThread || fallbackThread, threads: [...threads], logs, incomplete: needLogs && incomplete }
  }

  private async readTaskText(runDir: string, script: ScriptName, maxBytes: number): Promise<string> {
    if (script === 'codex-review') return ''
    const names = script.startsWith('agy-ask-') ? ['prompt.md', 'task.md'] : ['task.md', 'prompt.md']
    for (const name of names) {
      const filePath = join(runDir, name)
      const cached = await this.readCached(this.textCache, filePath, runDir, maxBytes, text => text)
      if (cached !== null) return cached
    }
    return ''
  }

  private async readReportText(runDir: string, script: ScriptName, maxBytes: number): Promise<string> {
    const names = script.startsWith('agy-ask-') ? ['answer.md', 'report.md'] : ['report.md']
    for (const name of names) {
      const filePath = join(runDir, name)
      const read = await readSafeFile(filePath, runDir, maxBytes)
      if (read !== null) return read.text
    }
    return ''
  }

  /** 安全读取 stderr.log 末尾若干字节用于识别失败原因，拒绝符号链接并带缓存。 */
  private async readStderrTail(runDir: string): Promise<string> {
    const filePath = join(runDir, 'stderr.log')
    try {
      const info = await lstat(filePath, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) return ''
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const cached = this.stderrTailCache.get(filePath)
      if (cached && cached.ino === info.ino && cached.size === size && cached.mtimeMs === mtimeMs) {
        return cached.value
      }
    } catch {
      this.stderrTailCache.delete(filePath)
      return ''
    }

    const tail = await readDispatchTail(runDir, 'stderr.log')
    if (!tail) {
      this.stderrTailCache.delete(filePath)
      return ''
    }
    this.stderrTailCache.set(filePath, tail)
    evictOld(this.stderrTailCache)
    return tail.value
  }

  private async readThreadId(runDir: string): Promise<string | null> {
    const filePath = join(runDir, 'events.jsonl')
    return this.readCached(this.eventIdCache, filePath, runDir, SMALL_FILE_BYTES, text => {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let row: Record<string, unknown> | undefined
        try { row = asObject(JSON.parse(line)) } catch { continue }
        const val = row?.type === 'thread.started' && row.thread_id
        if (uuid(val)) return val.toLowerCase()
      }
      return null
    })
  }

  /** 正在跑的命令在 events.jsonl 末行，用文件修改时间。 */
  private async runningCommand(runDir: string): Promise<RawStep | null | undefined> {
    let handle
    try {
      handle = await open(join(runDir, 'events.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat()
      const length = Math.min(info.size, SMALL_FILE_BYTES)
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, info.size - length)
      const line = buffer.toString('utf8', 0, bytesRead).trimEnd().split('\n').at(-1) ?? ''
      const row = asObject(JSON.parse(line))
      const item = asObject(row?.item)
      if (row?.type !== 'item.started' || item?.type !== 'command_execution') return null
      const command = codexCommand(item.command)
      const kind = classifyCommand(command)
      return { at: info.mtimeMs, kind, text: stepText(kind, command) }
    } catch {
      return undefined
    } finally {
      await handle?.close()
    }
  }

  private runIdOf(dir: string, runsReal: string): string | null {
    for (const base of [runsReal, this.runsDir]) {
      const rel = relative(base, dir)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
      const normalized = rel.split(sep).join('/')
      if (parseRunId(normalized)) return normalized
    }
    return null
  }

  /** 转派出去的活，parent 指向父记录目录下的尝试子目录（如 .../agy-ask-plan/<run>/codex），去掉末尾一层得到父记录目录。 */
  private parentRunId(parent: string, runsReal: string): string | null {
    if (!parent || !isAbsolute(parent) || parent.includes('\0')) return null
    return this.runIdOf(dirname(parent.replace(/\/+$/u, '')), runsReal)
  }

  /** Antigravity 做的审查由 codex-review 在里面再调一次 agy-ask，parent 直接写审查的记录目录。返回那次审查的编号。 */
  private outerReviewId(meta: ParsedDispatch, runsReal: string): string | null {
    if (!meta.script.startsWith('agy-ask-') || !isAbsolute(meta.parent) || meta.parent.includes('\0')) return null
    const id = this.runIdOf(meta.parent.replace(/\/+$/u, ''), runsReal)
    return id?.startsWith('codex-review/') ? id : null
  }

  /** 看单次审查的细节时，找出它内层那次提问。内层随即开工，从审查开始那一刻往后找。 */
  private async innerAsk(runsReal: string, id: string): Promise<StepSource | undefined> {
    const from = basename(id).slice(0, 15)
    const next = parseDay(`${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6, 8)}`)
    if (!next) return
    const until = dayStamp(new Date(next.end + 1))
    const dirs = await this.scanRunDirs(runsReal, name => name.slice(0, 15) >= from && name.slice(0, 8) <= until,
      KNOWN_SCRIPTS.filter(script => script.startsWith('agy-ask-')))
    for (const entry of dirs.sort(compareRunDirOldest)) {
      const item = await this.readCandidate(runsReal, entry, meta => this.outerReviewId(meta, runsReal) === id)
      if (item) return { ...item, taskRaw: await this.readTaskText(item.runDir, item.meta.script, SMALL_FILE_BYTES) }
    }
  }

  /** 停活前靠这里认人：必须是 bash 正在执行 ~/bin 里的那个脚本，启动时间也对得上。编辑器打开同名文件不算。 */
  private isProcessAliveForRun(info: DispatchProcessInfo | undefined, meta: ParsedDispatch): boolean {
    if (!info || info.startedAt > meta.startedAt + PID_START_GRACE_MS || info.startedAt < meta.startedAt - PID_START_BEFORE_MS) return false
    const name = meta.script.startsWith('agy-ask-') ? 'agy-ask' : meta.script
    const command = /^(?:\S*\/)?bash (.+)$/su.exec(info.command)?.[1]
    const path = join(this.home, 'bin', name)
    return command === path || !!command?.startsWith(path + ' ')
  }

  private stopped() {
    return this.stops ??= (this.stopsFile ? readFile(this.stopsFile, 'utf8').catch(() => '') : Promise.resolve('')).then(text => new Set(text.split('\n').filter(Boolean)))
  }

  /** 没存上也不能挡住停活，这次运行里照样记得。 */
  private async rememberStop(id: string) {
    (await this.stopped()).add(id)
    if (!this.stopsFile) return
    await mkdir(dirname(this.stopsFile), { recursive: true, mode: 0o700 }).then(() => appendFile(this.stopsFile!, id + '\n', { mode: 0o600 })).catch(() => {})
  }

  /** 是不是总指挥自己点停的。做完的、自动停下的（124）和额度用完的（75）照它本来的原因算。 */
  private async stoppedByMe(id: string, session: string, exit: ParsedExit | null, script: ScriptName) {
    if (exit && (exit.code === 124 || exit.code === 75 || this.exitState(script, exit.code) === 'done')) return false
    if ((await this.stopped()).has(id)) return true
    // 点「都停下」时 Claude 可能刚又派出一件，跟着它一起结束，没有单独停过。
    const at = this.halts.get(session)
    if (at === undefined || !exit || this.exitState(script, exit.code) !== 'stopped' || exit.endedAt < Math.floor(at / 1000) * 1000) return false
    await this.rememberStop(id)
    return true
  }

  /** 总指挥点了「都停下」：这些对话里从现在起被停掉的活都算他停的，用完调用返回的函数。 */
  halting(sessions: Iterable<string>): () => void {
    const list = [...sessions], at = this.now()
    for (const session of list) this.halts.set(session, at)
    return () => { for (const session of list) if (this.halts.get(session) === at) this.halts.delete(session) }
  }

  private exitState(script: ScriptName, code: number): DispatchRun['state'] {
    if (code === 0) return 'done'
    if (script === 'codex-review' && (code === 2 || code === 3)) return 'done'
    if (code === 129 || code === 130 || code === 143) return 'stopped'
    return 'failed'
  }

  private async brainRoot(): Promise<string | null> {
    const dir = join(this.home, '.gemini', 'antigravity-cli', 'brain')
    try {
      const info = await lstat(dir)
      if (info.isSymbolicLink() || !info.isDirectory()) return null
      return await realpath(dir)
    } catch {
      return null
    }
  }

  private async findAgyWorkerTranscript(conversationId: string): Promise<{ path: string; root: string } | null> {
    const brainReal = await this.brainRoot()
    if (!brainReal) return null
    const sessionDir = join(brainReal, conversationId)
    const logPath = join(sessionDir, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      for (const part of [sessionDir, join(sessionDir, '.system_generated'), join(sessionDir, '.system_generated', 'logs')]) {
        const dirInfo = await lstat(part)
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null
      }
      const fileInfo = await lstat(logPath)
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return null
      const real = await realpath(logPath)
      return isInsideRoot(real, brainReal) ? { path: real, root: brainReal } : null
    } catch {
      return null
    }
  }

  private async readBrainHeader(transcriptPath: string, brainReal: string): Promise<BrainHeader | null> {
    try {
      const info = await lstat(transcriptPath, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) return null
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const cached = this.brainHeaderCache.get(transcriptPath)
      if (cached && cached.ino === info.ino && (cached.createdAt !== null || (cached.size === size && cached.mtimeMs === mtimeMs))) {
        return cached
      }
      const read = await readSafeFile(transcriptPath, brainReal, SMALL_FILE_BYTES)
      if (!read) return null
      let createdAt: number | null = null
      let content = ''
      let truncated = false
      for (const line of read.text.split('\n')) {
        if (!line.trim()) continue
        let row: Record<string, unknown> | undefined
        try { row = asObject(JSON.parse(line)) } catch { continue }
        if (row?.type === 'USER_INPUT') {
          createdAt = parseTimestamp(row.created_at) ?? parseTimestamp(row.timestamp)
          content = typeof row.content === 'string' ? row.content : ''
          truncated = Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content')
          break
        }
      }
      const header: BrainHeader = { ino: read.ino, size: read.size, mtimeMs: read.mtimeMs, createdAt, content, truncated }
      this.brainHeaderCache.set(transcriptPath, header)
      evictOld(this.brainHeaderCache, 1024)
      return header
    } catch {
      return null
    }
  }

  private async loadBrainCandidates(runs: readonly { id: string; meta: ParsedDispatch }[]) {
    const brainReal = await this.brainRoot()
    if (!brainReal) return null
    const names = (await readdir(brainReal).catch(() => [])).filter(name => uuid(name))
    const filterByMtime = names.length > 50
    const minStartedAt = Math.min(...runs.map(run => run.meta.startedAt))
    const entries: { path: string; header: BrainHeader }[] = []
    const inspect = async (name: string) => {
      const dir = join(brainReal, name)
      const transcriptPath = join(dir, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const dirInfo = await lstat(dir)
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return
        const info = await lstat(transcriptPath)
        if (info.isSymbolicLink() || !info.isFile()) return
        // 目录很多时先按修改时间过滤早于任务启动前的历史目录；目录少（含测试）时全部检查 created_at。
        if (filterByMtime && info.mtimeMs < minStartedAt - 300_000) return
        const header = await this.readBrainHeader(transcriptPath, brainReal)
        if (header && header.createdAt !== null && header.content) entries.push({ path: transcriptPath, header })
      } catch { /* 跳过无日志或损坏目录 */ }
    }
    // 已配对的会话优先沿用。逐一核实原路径，有新任务或原日志失效时才查其余目录。
    const known = new Set<string>()
    for (const run of runs) {
      const path = this.nativePathCache.get(run.id)
      if (!path || !isInsideRoot(path, brainReal)) continue
      const name = relative(brainReal, path).split(sep)[0]!
      if (names.includes(name)) known.add(name)
    }
    await mapLimited([...known], IO_CONCURRENCY, inspect)
    if (entries.length < runs.length) await mapLimited(names.filter(name => !known.has(name)), IO_CONCURRENCY, inspect)
    return { root: brainReal, entries }
  }

  private matchAgyAskTranscript(
    runId: string,
    startedAt: number,
    taskBody: string,
    candidates: { root: string; entries: { path: string; header: BrainHeader }[] } | null,
  ): { path: string; root: string } | null {
    if (!taskBody || !candidates) return null
    const cached = this.nativePathCache.get(runId)
    if (cached && isInsideRoot(cached, candidates.root)) {
      const existing = candidates.entries.find(e => e.path === cached)
      if (existing) return { path: cached, root: candidates.root }
    }
    const minAt = startedAt - AGY_ASK_BEFORE_MS
    const maxAt = startedAt + AGY_ASK_AFTER_MS
    const bodyPrefix = Array.from(taskBody).slice(0, 120).join('')
    const taken = new Set([...this.nativePathCache].flatMap(([id, path]) => id === runId ? [] : [path]))
    const near = candidates.entries.filter(({ path, header }) => !taken.has(path) && header.createdAt !== null && header.createdAt >= minAt && header.createdAt <= maxAt)
    const exact = near.filter(({ header }) => header.content.includes(taskBody))
    const matched = exact.length ? exact : near.filter(({ header }) => header.truncated && bodyPrefix.length > 0 && header.content.includes(bodyPrefix))
    if (!matched.length) return null
    matched.sort((a, b) => {
      const da = a.header.createdAt! - startedAt
      const db = b.header.createdAt! - startedAt
      const pa = da >= 0 ? 0 : 1
      const pb = db >= 0 ? 0 : 1
      if (pa !== pb) return pa - pb
      return Math.abs(da) - Math.abs(db) || a.path.localeCompare(b.path)
    })
    const best = matched[0]!.path
    this.nativePathCache.set(runId, best)
    evictOld(this.nativePathCache)
    return { path: best, root: candidates.root }
  }

  /**
   * 派活脚本每 5 秒记一次「时间 进度文件大小」，据此知道每一行是什么时候写的。
   * 打回重做后进度文件从头写，clock 仍接着往后记，大小一变小就是下一轮。按轮次分段返回；某一轮还没记过就没有那一段，不能拿上一轮的时间顶替。
   */
  private async readClock(runDir: string): Promise<{ at: number; size: number }[][]> {
    const read = await readSafeFile(join(runDir, 'clock'), runDir, MAX_TEXT_BYTES)
    const parts: { at: number; size: number }[][] = []
    for (const line of (read?.text ?? '').split('\n')) {
      const match = /^(\d{1,12}) (\d{1,15})$/u.exec(line)
      if (!match) continue
      const mark = { at: Number(match[1]) * 1000, size: Number(match[2]) }
      const part = parts.at(-1)
      if (part && mark.size >= part.at(-1)!.size) part.push(mark)
      else parts.push([mark])
    }
    return parts
  }

  /** 续接可能跨天，只索引日期目录里的文件名，不读取其他会话的内容。 */
  private async indexRollouts(root: string) {
    const visit = async (dir: string, depth: number): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (depth < 3) {
          if (entry.isDirectory() && (depth ? /^\d{2}$/u : /^\d{4}$/u).test(entry.name)) await visit(join(dir, entry.name), depth + 1)
        } else if (entry.isFile()) {
          const thread = /^rollout-.*-([0-9a-f-]{36})\.jsonl$/iu.exec(entry.name)?.[1]
          if (uuid(thread)) this.rollouts.set(thread.toLowerCase(), join(dir, entry.name))
        }
      }
    }
    await visit(root, 0)
  }

  private async rollout(thread: string, endedAt?: number, scan?: { indexed: boolean }) {
    // 已结束的旧会话可能被清理了，只有正在跑的续接需要再找。
    if (endedAt !== undefined && this.rollouts.get(thread) === null) return
    const home = await realpath(this.home).catch(() => null)
    if (!home) return
    const root = join(home, 'agent-tools/codex-home/sessions')
    if (await realpath(root).catch(() => null) !== root) return
    if (!this.rollouts.get(thread) && !scan?.indexed) {
      this.indexing ??= this.indexRollouts(root).finally(() => { this.indexing = undefined })
      await this.indexing
      if (scan) scan.indexed = true
    }
    const path = this.rollouts.get(thread)
    if (path) return { path, root }
    if (endedAt !== undefined) this.rollouts.set(thread, null)
  }

  /** 群记录里的旧派活可能已不在快照中。按原编号核对目录和时间，不读取任务正文或报告。 */
  async usageLogs(ids: string[]): Promise<GroupLog[]> {
    const root = await this.resolvedRunsRoot()
    if (!root) {
      // 一次都没派过，或派活脚本卸掉了，没有可算的；文件夹读不出来就不能当成没用过。
      if (ids.length) await lstat(this.runsDir).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      return []
    }
    const runs = (await mapLimited(ids, IO_CONCURRENCY, async id => {
      const run = await this.resolveRunDir(root, id)
      if (!run || scriptDisabled(run.script, this.disabled())) return []
      const meta = await this.readDispatch(run.dir, run.script)
      if (!meta) return []
      const agent = agentFor(meta.script, meta.model)
      if (this.disabled().includes(agent)) return []
      const exit = await this.readExit(run.dir)
      const base = { id, agent, session: meta.session, ...(meta.session.startsWith(checkSession) && { checkRun: id }),
        startedAt: meta.startedAt, ...(exit && { endedAt: exit.endedAt }) }
      return [{ id, run, meta, agent, exit, base, ask: run.script.startsWith('agy-ask-') }]
    })).flat()
    // 只读的活不写派活记录，要在 Antigravity 自己的对话记录里按开工时间和任务原文对。
    const asks = runs.filter(({ id, ask }) => ask && !this.lostAsks.has(id)), candidates = asks.length ? await this.loadBrainCandidates(asks) : null
    const logs = await mapLimited(runs, IO_CONCURRENCY, async ({ id, run, meta, agent, exit, base, ask }): Promise<GroupLog[]> => {
      if (ask) {
        if (this.lostAsks.has(id)) return []
        const body = extractTaskBody(meta.script, await this.readTaskText(run.dir, meta.script, SMALL_FILE_BYTES))
        const log = this.matchAgyAskTranscript(id, meta.startedAt, body, candidates)
        const info = log && await lstat(log.path, { bigint: true }).catch(() => null)
        if (info?.isFile()) return [{ ...base, path: log!.path, dev: String(info.dev), ino: String(info.ino) }]
        if (exit && candidates?.entries.length) this.lostAsks.add(id)
        return []
      }
      const { logs, incomplete } = await this.collectLogs(run.dir, agent, exit?.endedAt, true)
      // 打回重做的几轮合成一份存，上一轮的记录移走后不会和先前存下的数重复相加。
      const source = agent === 'antigravity' ? join(run.dir, 'events.jsonl') : undefined
      return logs.map(({ path, dev, ino }) => ({ ...base, path, dev, ino, ...(source && { source, ...(incomplete && { partial: true as const }) }) }))
    })
    return logs.flat()
  }

  private async codexUsage(thread: string, startedAt: number, endedAt?: number) {
    const source = await this.rollout(thread, endedAt)
    if (!source) return
    const { path, root } = source
    const log = await this.readSteps(path, root, 'rollout')
    if (!log) {
      if (endedAt !== undefined) this.rollouts.set(thread, null)
      else if (path) this.rollouts.delete(thread)
      return
    }
    // 派活脚本只记整秒，结束那一秒内的记录也属于这次派活。
    const until = endedAt === undefined ? Infinity : endedAt + 1000
    const during = (at: number) => at >= startedAt && at < until
    const used = log.samples?.findLast(sample => sample.at === null || during(sample.at))?.used
    const compactions = log.compactions?.filter(during).length
    if (used !== undefined) return { used, ...(compactions && { compactions }) }
  }

  /** 首页和详情会同时读同一份日志，共用一次读取，免得步骤重复。 */
  private readSteps(logPath: string, allowedRoot: string, format: LogFormat, order = 0) {
    const running = this.reading.get(logPath)
    if (running) return running
    const started = this.readNewSteps(logPath, allowedRoot, format, order).finally(() => this.reading.delete(logPath))
    this.reading.set(logPath, started)
    return started
  }

  /** 增量读取，半行留到下次。步骤只看末尾 8 MB，统计压缩次数要从首次记录开始。 */
  private async readNewSteps(
    logPath: string,
    allowedRoot: string,
    format: LogFormat,
    order: number,
  ): Promise<NativeLogState | undefined> {
    let handle
    try {
      const lInfo = await lstat(logPath, { bigint: true })
      if (lInfo.isSymbolicLink() || !lInfo.isFile()) return
      const real = await realpath(logPath)
      if (!isInsideRoot(real, allowedRoot) || (format === 'rollout' && real !== logPath)) return
      const previous = this.nativeLogCache.get(real)
      if (previous && previous.dev === lInfo.dev && previous.ino === lInfo.ino && previous.size === Number(lInfo.size)
        && previous.mtimeNs === lInfo.mtimeNs && previous.ctimeNs === lInfo.ctimeNs) return previous

      handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat({ bigint: true })
      if (!info.isFile()) return
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const version = { dev: info.dev, ino: info.ino, size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs }

      const countCompactions = format === 'rollout' || format === 'agy-events'
      let state: NativeLogState
      let skipLeadingPartial = false
      if (
        previous
        && previous.dev === info.dev
        && previous.ino === info.ino
        && size > previous.size
        && previous.offset <= size
        && (countCompactions || size - previous.offset <= MAX_LOG_BYTES)
      ) {
        state = { ...previous, ...version, current: undefined }
      } else {
        const startOffset = !countCompactions && size > MAX_LOG_BYTES ? size - MAX_LOG_BYTES : 0
        skipLeadingPartial = startOffset > 0
        state = { ...version, offset: startOffset, steps: [], pendingTools: [] }
      }

      // 事件过大截尾时，另读开头的会话编号。
      if (format === 'codex' && skipLeadingPartial) {
        const thread = await this.readThreadId(dirname(logPath))
        if (thread) state.thread = thread
      }
      const clock = format === 'codex' ? (await this.readClock(allowedRoot))[order] ?? [] : []
      const consumeLine = (lineBuf: Buffer, end: number) => {
        if (!lineBuf.length) return
        if (countCompactions) return parseUsage(lineBuf, format, state)
        const line = lineBuf.toString('utf8')
        if (format === 'codex') parseCodexLine(line, clock.find(mark => mark.size >= end)?.at ?? mtimeMs, state)
        else parseAgyLine(line, state.steps, state.pendingTools)
      }

      let position = state.offset
      let pending: Buffer[] = []
      let pendingBytes = 0
      const maxLineBytes = MAX_LOG_BYTES

      while (position < size) {
        const toRead = Math.min(READ_CHUNK_BYTES, size - position)
        const block = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(block, 0, toRead, position)
        if (!bytesRead) break
        position += bytesRead
        let start = 0
        for (let end = block.indexOf(10, start); end >= 0 && end < bytesRead; end = block.indexOf(10, start)) {
          const part = block.subarray(start, end)
          const length = pendingBytes + part.length
          if (skipLeadingPartial) {
            skipLeadingPartial = false
          } else if (length <= maxLineBytes) {
            consumeLine(pending.length ? Buffer.concat([...pending, part]) : part, state.offset + length + 1)
          }
          state.offset += length + 1
          pending = []
          pendingBytes = 0
          start = end + 1
        }
        const rest = block.subarray(start, bytesRead)
        if (rest.length) {
          pendingBytes += rest.length
          if (pendingBytes <= maxLineBytes) pending.push(Buffer.from(rest))
          else pending = []
        }
      }

      // 末尾无换行符时：若是完整 JSON 就立刻消费；若是半行就不推进 offset，留到下次增量补齐。
      if (!skipLeadingPartial && pendingBytes > 0 && pendingBytes <= maxLineBytes) {
        const tail = Buffer.concat(pending)
        const trimmed = tail.toString('utf8').trim()
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            JSON.parse(trimmed)
            consumeLine(tail, state.offset + tail.length)
            state.offset += tail.length
          } catch { /* 半行，等待后续写入 */ }
        }
      }

      this.nativeLogCache.set(real, state)
      evictOld(this.nativeLogCache)
      return state
    } catch {
      // 读到一半出错时已经追加过步骤，丢掉缓存，下次从头读。
      this.nativeLogCache.clear()
      return
    } finally {
      await handle?.close()
    }
  }

  /** 模型已经写完回报、脚本正在验收或审查。看把关文件是不是比进度文件新，打回重做后进度文件会重新变成最新的。 */
  private async gatePhase(runDir: string): Promise<DispatchRun['gate']> {
    const [events, review, ...checks] = await Promise.all(['events.jsonl', 'review.log', 'gate.msg', 'gate.log'].map(async name => {
      const info = await lstat(join(runDir, name), { bigint: true }).catch(() => null)
      return info?.isFile() ? info.mtimeNs : undefined
    }))
    if (events === undefined) return undefined
    if (review !== undefined && review > events) return 'review'
    return checks.some(at => at !== undefined && at > events) ? 'check' : undefined
  }

  /** 新一轮还没记过时间时，看它的进度文件什么时候建的；文件也还没建，就看上一轮什么时候移走的。 */
  private async reopenedAt(rounds: readonly RunRound[]) {
    for (const path of [rounds.at(-1)!.path, rounds.at(-2)!.dir]) {
      const info = await lstat(path).catch(() => null)
      if (info) return Math.floor(info.mtimeMs)
    }
  }

  /** 读一条记录的全部步骤和上下文用量。打回重做过的，前几轮的步骤也在内。 */
  private async readRunSteps(
    { id, runDir, meta, exit, taskRaw }: StepSource,
    running: boolean,
    brainCandidates: { root: string; entries: { path: string; header: BrainHeader }[] } | null,
  ): Promise<{ steps: RawStep[]; usage?: Pick<ContextUse, 'used' | 'compactions'> | undefined; resumedAt?: number | undefined }> {
    if (meta.script.startsWith('agy-ask-')) {
      const log = this.matchAgyAskTranscript(id, meta.startedAt, extractTaskBody(meta.script, taskRaw), brainCandidates)
      return { steps: log ? (await this.readSteps(log.path, log.root, 'antigravity'))?.steps ?? [] : [] }
    }
    const { rounds } = await this.rounds(runDir)
    // 打回后刚开始的一轮还没有步骤，动静从它重新开工算起。
    const parts = running && rounds.length > 1 ? await this.readClock(runDir) : []
    const resumedAt = parts.length >= rounds.length ? parts.at(-1)![0]!.at : running && rounds.length > 1 ? await this.reopenedAt(rounds) : undefined
    if (agentFor(meta.script, meta.model) === 'codex') {
      const logs: NativeLogState[] = []
      let current: RawStep | null | undefined
      for (const round of rounds) {
        const log = await this.readSteps(round.path, runDir, 'codex', round.order)
        if (!log) continue
        logs.push(log)
        if (!running || !round.isRoot) continue
        if (log.current === undefined) log.current = await this.runningCommand(runDir)
        current = log.current
      }
      const thread = logs.findLast(log => log.thread)?.thread
      return { resumedAt, steps: [...logs.flatMap(log => log.steps), ...(current ? [current] : [])],
        usage: thread ? await this.codexUsage(thread, meta.startedAt, exit?.endedAt) : undefined }
    }
    if (meta.script !== 'agy-worker') return { steps: [] }
    // 几轮续接的是同一段会话，步骤都在它的原始日志里；用量取最近一轮的，压缩次数逐轮相加。
    let used: number | undefined, thread: string | undefined, compactions = 0
    for (const round of rounds) {
      const events = await this.readSteps(round.path, runDir, 'agy-events')
      used = events?.used ?? used
      thread = events?.thread ?? thread
      compactions += events?.checkpoints ?? 0
    }
    const log = thread ? await this.findAgyWorkerTranscript(thread) : null
    return { resumedAt, steps: log ? (await this.readSteps(log.path, log.root, 'antigravity'))?.steps ?? [] : [],
      ...(used !== undefined && { usage: { used, ...(compactions && { compactions }) } }) }
  }

  private projectSteps(rawSteps: readonly RawStep[], startedAt: number, until: number, limit: number): { steps: DispatchStep[]; files: number; lastStepAt: number } {
    const filtered = rawSteps
      .filter(step => step.at >= startedAt && step.at <= until)
      .sort((a, b) => a.at - b.at)
    const editedFiles = new Set<string>()
    let lastStepAt = 0
    for (const step of filtered) {
      if (step.at > lastStepAt) lastStepAt = step.at
      if (step.kind === 'edit' && step.ok !== false) editedFiles.add(step.file ?? step.text)
    }
    const sliced = filtered.slice(-limit).map((step): DispatchStep => ({
      at: step.at,
      kind: step.kind,
      text: step.text,
      ...(step.ok !== undefined && { ok: step.ok }),
    }))
    return { steps: sliced, files: editedFiles.size, lastStepAt }
  }

  private async buildRun(
    id: string,
    runDir: string,
    meta: ParsedDispatch,
    exit: ParsedExit | null,
    processMap: ReadonlyMap<number, DispatchProcessInfo>,
    taskRaw: string,
    brainCandidates: { root: string; entries: { path: string; header: BrainHeader }[] } | null,
    stepLimit: number,
    inner?: StepSource,
  ): Promise<DispatchRun> {
    let state: DispatchRun['state']
    let endedAt: number | undefined
    if (exit) {
      state = this.exitState(meta.script, exit.code)
      endedAt = exit.endedAt
    } else {
      state = this.isProcessAliveForRun(processMap.get(meta.pid), meta) ? 'running' : 'lost'
    }
    const byMe = state !== 'running' && state !== 'done' && await this.stoppedByMe(id, meta.session, exit, meta.script)
    // 他点停时脚本可能来不及写结束记录，或收尾时按出错退出，都是他停的。
    if (byMe) state = 'stopped'

    const stderrTail = state === 'failed' && exit && exit.code !== 75 ? await this.readStderrTail(runDir) : ''
    const reason = classifyDispatchReason({ state, exitCode: exit?.code, stderr: stderrTail })

    const agent = agentFor(meta.script, meta.model)
    const source = inner ?? { id, runDir, meta, exit, taskRaw }
    const { steps: rawSteps, usage, resumedAt } = await this.readRunSteps(source, state === 'running', brainCandidates)
    const gate = state === 'running' && (WRITE_EFFECT_SCRIPTS as readonly string[]).includes(meta.script) ? await this.gatePhase(runDir) : undefined
    // 同一个 Antigravity 会话可以续接几次，只取这一次派出到结束之间的步骤。
    const until = endedAt === undefined || agent === 'codex' ? Infinity : endedAt + PID_START_GRACE_MS
    const { steps, files, lastStepAt } = this.projectSteps(rawSteps, meta.startedAt, until, stepLimit)
    const lastAt = Math.max(meta.startedAt, endedAt ?? 0, resumedAt ?? 0, lastStepAt)

    return {
      id,
      agent,
      role: roleFor(meta.script, taskRaw),
      model: meta.model,
      ...(usage && { context: { ...usage, ...(source.meta.limit !== undefined && { limit: source.meta.limit }) } }),
      title: extractTitle(meta.script, meta.dir, taskRaw),
      dir: meta.dir,
      session: meta.session,
      state,
      ...(gate && { gate }),
      ...(exit && { exitCode: exit.code }),
      ...(reason !== undefined && { reason }),
      ...(byMe && { byMe }),
      startedAt: meta.startedAt,
      ...(endedAt !== undefined && { endedAt }),
      lastAt,
      steps,
      files,
    }
  }

  private async verifyRunDir(runsReal: string, runDir: string): Promise<boolean> {
    const dirInfo = await lstat(runDir).catch(() => null)
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return false
    const real = await realpath(runDir).catch(() => null)
    return Boolean(real && real === runDir && isInsideRoot(real, runsReal))
  }

  private async scanRunDirs(
    runsReal: string,
    accept: (name: string) => boolean,
    scripts: readonly ScriptName[] = KNOWN_SCRIPTS,
  ): Promise<RunDirEntry[]> {
    const dirs: RunDirEntry[] = []
    const disabled = this.disabled()
    for (const script of scripts) {
      if (scriptDisabled(script, disabled)) continue
      const scriptDir = join(runsReal, script)
      const sInfo = await lstat(scriptDir).catch(() => null)
      if (!sInfo || sInfo.isSymbolicLink() || !sInfo.isDirectory()) continue
      const names = (await readdir(scriptDir).catch(() => [])).filter(name => RUN_DIR_PATTERN.test(name) && accept(name))
      for (const runName of names) {
        dirs.push({ id: `${script}/${runName}`, script, runDir: join(scriptDir, runName) })
      }
    }
    return dirs
  }

  private async readCandidate(
    runsReal: string,
    entry: RunDirEntry,
    filterMeta?: (meta: ParsedDispatch) => boolean,
  ): Promise<{ id: string; runDir: string; meta: ParsedDispatch; exit: ParsedExit | null } | null> {
    if (!await this.verifyRunDir(runsReal, entry.runDir)) return null
    const meta = await this.readDispatch(entry.runDir, entry.script)
    if (!meta || meta.session.startsWith(checkSession) || this.disabled().includes(agentFor(meta.script, meta.model)) || (filterMeta && !filterMeta(meta))) return null
    const exit = await this.readExit(entry.runDir)
    return { id: entry.id, runDir: entry.runDir, meta, exit }
  }

  private async buildRuns(
    runsReal: string,
    visible: readonly RunCandidate[],
    processMap: ReadonlyMap<number, DispatchProcessInfo>,
    select?: (items: RunCandidate[]) => RunCandidate[],
  ): Promise<{ runs: DispatchRun[]; transfers: Map<string, string> }> {
    const transfers = new Map<string, string>()
    // 审查的内层提问不另列一件，步骤算在那次审查里。
    const inner = new Map<string, RunCandidate>()
    const reviews = new Set(visible.filter(item => item.meta.script === 'codex-review').map(item => item.id))
    for (const item of visible) {
      const parentId = this.parentRunId(item.meta.parent, runsReal)
      if (parentId) transfers.set(parentId, item.id)
      const review = this.outerReviewId(item.meta, runsReal)
      if (review && reviews.has(review)) inner.set(review, item)
    }
    const hidden = new Set([...transfers.keys(), ...[...inner.values()].map(item => item.id)])

    const newest = (a: RunCandidate, b: RunCandidate) => b.meta.startedAt - a.meta.startedAt || b.id.localeCompare(a.id)
    const deduped = visible.filter(item => !hidden.has(item.id))
    const kept = (select ? select(deduped) : deduped).sort(newest)

    const askRuns = kept.map(item => inner.get(item.id) ?? item).filter(item => item.meta.script.startsWith('agy-ask-'))
    const brainCandidates = askRuns.length
      ? await this.loadBrainCandidates(askRuns)
      : null

    const runs = await mapLimited(kept, IO_CONCURRENCY, async item => {
      const taskRaw = await this.readTaskText(item.runDir, item.meta.script, SMALL_FILE_BYTES)
      const ask = inner.get(item.id)
      return this.buildRun(item.id, item.runDir, item.meta, item.exit, processMap, taskRaw, brainCandidates, SNAPSHOT_STEPS,
        ask && { ...ask, taskRaw: await this.readTaskText(ask.runDir, ask.meta.script, SMALL_FILE_BYTES) })
    })

    return { runs, transfers }
  }

  /** 恢复时按会话补查中断以来交回的活。转派只展示子任务，群里仍要能从父编号找到它。 */
  async state(since: ReadonlyMap<string, number> = new Map()): Promise<(DispatchSnapshot & { transfers?: Map<string, string> }) | null> {
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return null
    const now = this.now()
    const cutoff = now - DAY_MS
    const today = new Date(now).setHours(0, 0, 0, 0)
    // 派活脚本最长跑 90 分钟，再早的记录只看目录名就能跳过；多留一天给时区差异。
    const oldestDay = dayStamp(new Date(Math.min(cutoff, ...since.values()) - DAY_MS))

    const dirs = await this.scanRunDirs(runsReal, name => name.slice(0, 8) >= oldestDay)

    const scanned = await mapLimited(dirs, IO_CONCURRENCY, async (entry): Promise<RunCandidate | null> => {
      const base = await this.readCandidate(runsReal, entry, meta => meta.startedAt >= cutoff - DAY_MS || since.has(meta.session))
      if (!base) return null
      const interrupted = since.get(base.meta.session)
      const recovering = interrupted !== undefined && (base.exit?.endedAt ?? base.meta.startedAt) >= interrupted
      if (base.exit && base.meta.startedAt < cutoff && base.exit.endedAt < today && !recovering) return null
      return { ...base, recovering }
    })

    const candidates = scanned.filter((item): item is RunCandidate => item !== null)
    const activePids = candidates.filter(c => !c.exit).map(c => c.meta.pid)
    const processMap = activePids.length ? await this.inspectProcesses(activePids) : new Map<number, DispatchProcessInfo>()
    await this.rereadExitedCandidates(candidates, processMap)

    const running = (item: RunCandidate) => !item.exit && this.isProcessAliveForRun(processMap.get(item.meta.pid), item.meta)
    const visible = candidates.filter(c => c.exit || c.recovering || c.meta.startedAt >= cutoff || running(c))

    const newest = (a: RunCandidate, b: RunCandidate) => b.meta.startedAt - a.meta.startedAt || b.id.localeCompare(a.id)
    // 还在跑和今天交回的要全部显示，不能让较早开工、跨午夜交回的活被挤掉。
    const { runs, transfers } = await this.buildRuns(runsReal, visible, processMap, items =>
      items
        .sort((a, b) => Number(!!a.exit) - Number(!!b.exit) || newest(a, b))
        .filter((item, i) => i < MAX_RUNS || item.recovering || (item.exit?.endedAt ?? item.meta.startedAt) >= today || running(item)),
    )

    return { at: now, runs, ...(transfers.size && { transfers }) }
  }

  /** 按本机日期读取那天开始或结束、以及那天结束时还在跑的派活记录。 */
  async runsOn(day: string): Promise<DispatchRun[] | null> {
    const parsed = parseDay(day)
    if (!parsed) return null
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return null
    const { start, end, stamp, prevStamp } = parsed
    // 派活脚本最长跑 90 分钟，多看前一天的目录就够覆盖跨午夜的记录。
    const dirs = await this.scanRunDirs(runsReal, name => {
      const prefix = name.slice(0, 8)
      return prefix >= prevStamp && prefix <= stamp
    })

    const scanned = await mapLimited(dirs, IO_CONCURRENCY, async (entry): Promise<RunCandidate | null> => {
      const base = await this.readCandidate(runsReal, entry, meta => meta.startedAt <= end)
      if (!base) return null
      if (base.exit && base.meta.startedAt < start && base.exit.endedAt < start) return null
      return { ...base, recovering: false }
    })

    const candidates = scanned.filter((item): item is RunCandidate => item !== null)
    const activePids = candidates.filter(c => !c.exit).map(c => c.meta.pid)
    const processMap = activePids.length ? await this.inspectProcesses(activePids) : new Map<number, DispatchProcessInfo>()
    await this.rereadExitedCandidates(candidates, processMap)

    const running = (item: RunCandidate) => !item.exit && this.isProcessAliveForRun(processMap.get(item.meta.pid), item.meta)
    const visible = candidates.filter(c => c.exit || c.meta.startedAt >= start || running(c))

    const { runs } = await this.buildRuns(runsReal, visible, processMap)
    return runs
  }

  /** 扫描时刚好结束的派活进程已经退出但 exit 刚落盘，重读一次避免误报没做完。 */
  private async rereadExitedCandidates(
    candidates: readonly { runDir: string; meta: ParsedDispatch; exit: ParsedExit | null }[],
    processMap: ReadonlyMap<number, DispatchProcessInfo>,
  ): Promise<void> {
    const ended = candidates.filter(c => !c.exit && !this.isProcessAliveForRun(processMap.get(c.meta.pid), c.meta))
    if (!ended.length) return
    await mapLimited(ended, IO_CONCURRENCY, async item => {
      this.exitCache.delete(join(item.runDir, 'exit'))
      const exit = await this.readExit(item.runDir)
      if (exit) item.exit = exit
    })
  }

  private markCheckedNoOutcome(id: string): void {
    if (this.checkedNoOutcomeDirs.size < MAX_CHECKED_NO_OUTCOME) {
      this.checkedNoOutcomeDirs.add(id)
    }
  }

  /** 检查单个写代码派活目录是否有有效 outcome.json（排除临时目录、只读派活和软链）。还在跑的可能之后才写出来，返回 'running'。 */
  private async inspectOutcomeEntry(runsReal: string, entry: RunDirEntry, now: number, scope?: OutcomeScope): Promise<number | 'running' | null> {
    if (!await this.verifyRunDir(runsReal, entry.runDir)) return null
    const meta = await this.readDispatch(entry.runDir, entry.script)
    // 脚本先写 outcome.json 再写 exit，所以先看 exit，免得读完结果它才结束，被当成没有结果。
    const item = { runDir: entry.runDir, meta, exit: await this.readExit(entry.runDir) }
    const skip = () => {
      if (item.exit) this.markCheckedNoOutcome(entry.id)
      return null
    }
    if (item.exit && !await this.readOutcome(entry.runDir) || !meta) return skip()
    if (meta.startedAt > now) return null
    if (isTempDir(meta.dir)) return skip()
    if (entry.script === 'codex-worker') {
      const taskRaw = await this.readTaskText(entry.runDir, entry.script, SMALL_FILE_BYTES)
      if (roleFor(entry.script, taskRaw) !== 'write') return skip()
    }
    if (scope && !await scope.includes(meta)) {
      this.markCheckedNoOutcome(scope.signature + entry.id)
      return null
    }
    if (!item.exit) {
      const processMap = await this.inspectProcesses([meta.pid])
      if (this.isProcessAliveForRun(processMap.get(meta.pid), meta)) return 'running'
      await this.rereadExitedCandidates([{ ...item, meta }], processMap)
    }
    return await this.readOutcome(entry.runDir) ? meta.startedAt : null
  }

  /** 按记录目录名从旧到新找历史上第一条有效 outcome.json 的派活时间，遵守并发与目录数上限。更早的活还在跑时日期可能再提前，settled 为假。 */
  private async findEarliestOutcome(runsReal: string, dirs: readonly RunDirEntry[], now: number, scope?: OutcomeScope): Promise<{ at: number; settled: boolean } | null> {
    const pending = dirs
      .filter(entry => !this.checkedNoOutcomeDirs.has(entry.id) && !(scope && this.checkedNoOutcomeDirs.has(scope.signature + entry.id)))
      .sort(compareRunDirOldest)
      .slice(0, this.effectScanLimit)
    let settled = true
    for (let i = 0; i < pending.length; i += IO_CONCURRENCY) {
      const batch = pending.slice(i, i + IO_CONCURRENCY)
      const results = await Promise.all(batch.map(entry => this.inspectOutcomeEntry(runsReal, entry, now, scope)))
      for (const found of results) {
        if (found === 'running') settled = false
        else if (found !== null) return { at: found, settled }
      }
    }
    return null
  }

  /** 按时间范围扫描写代码派活（codex-worker 写模式、agy-worker）与审查记录（codex-review 退出码 0/2/3），排除临时目录，并追齐选中会话更早的派活。 */
  async effectRuns(since: number, now = this.now(), scope?: OutcomeScope): Promise<EffectRunsData | null> {
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return null
    const oldestDay = dayStamp(new Date(since - DAY_MS))
    const newestDay = dayStamp(new Date(now + DAY_MS))
    const rolloutScan = { indexed: false }

    const windowDirs: RunDirEntry[] = []
    const backfillDirs: RunDirEntry[] = []
    const allWriteDirs: RunDirEntry[] = []
    const disabled = this.disabled()
    const activeWriteScripts = WRITE_EFFECT_SCRIPTS.filter(script => !disabled.includes(agentFor(script)))
    const outcomeCacheKey = activeWriteScripts.join(',') + (scope?.signature ?? '')
    const needOutcomeSince = activeWriteScripts.length > 0 && !this.earliestOutcomeCache.has(outcomeCacheKey)
    for (const script of EFFECT_SCRIPTS) {
      if (scriptDisabled(script, disabled)) continue
      const scriptDir = join(runsReal, script)
      const sInfo = await lstat(scriptDir).catch(() => null)
      if (!sInfo || sInfo.isSymbolicLink() || !sInfo.isDirectory()) continue
      const names = (await readdir(scriptDir).catch(() => [])).filter(name => RUN_DIR_PATTERN.test(name))
      for (const runName of names) {
        const prefix = runName.slice(0, 8)
        const entry: RunDirEntry = { id: `${script}/${runName}`, script, runDir: join(scriptDir, runName) }
        if (needOutcomeSince && script !== 'codex-review' && prefix <= newestDay) allWriteDirs.push(entry)
        if (prefix >= oldestDay && prefix <= newestDay) windowDirs.push(entry)
        else if (script !== 'codex-review' && prefix < oldestDay) backfillDirs.push(entry)
      }
    }

    const newestDir = (a: RunDirEntry, b: RunDirEntry) => basename(b.runDir).localeCompare(basename(a.runDir)) || b.id.localeCompare(a.id)
    const limitedWindow = windowDirs.sort(newestDir).slice(0, this.effectScanLimit)
    const limitedBackfill = backfillDirs.sort(newestDir).slice(0, this.effectScanLimit)

    const scanned = await mapLimited(limitedWindow, IO_CONCURRENCY, async entry => {
      const base = await this.readCandidate(runsReal, entry, meta => !disabled.includes(agentFor(meta.script, meta.model)) && meta.startedAt <= now)
      if (!base) return null
      if (base.meta.script === 'codex-review') {
        if (isTempDir(base.meta.dir) || base.meta.startedAt < since) return null
        if (base.exit && base.exit.code !== 0 && base.exit.code !== 2 && base.exit.code !== 3) return null
      }
      return base
    })

    const candidates = scanned.filter((item): item is NonNullable<typeof item> => item !== null)
    const activePids = candidates.filter(c => !c.exit).map(c => c.meta.pid)
    const processMap = activePids.length ? await this.inspectProcesses(activePids) : new Map<number, DispatchProcessInfo>()
    await this.rereadExitedCandidates(candidates, processMap)

    const reviews: EffectReviewRun[] = []
    const workCandidates: typeof candidates = []
    for (const item of candidates) {
      if (item.meta.script === 'codex-review') {
        const code = item.exit?.code
        if (code === 0 || code === 2 || code === 3) {
          reviews.push({
            id: item.id,
            dir: item.meta.dir,
            session: item.meta.session,
            startedAt: item.meta.startedAt,
            exitCode: code,
          })
        }
      } else {
        workCandidates.push(item)
      }
    }

    type WorkItem = (typeof candidates)[number] & { taskRaw: string; validWrite: boolean }
    const classifiedWork = await mapLimited(workCandidates, IO_CONCURRENCY, async (item): Promise<WorkItem> => {
      const taskRaw = await this.readTaskText(item.runDir, item.meta.script, SMALL_FILE_BYTES)
      const validWrite = !isTempDir(item.meta.dir) && roleFor(item.meta.script, taskRaw) === 'write'
      return { ...item, taskRaw, validWrite }
    })

    const inWindowWrites: WorkItem[] = []
    const preWindowWrites: WorkItem[] = []
    const windowExcluded: WorkItem[] = []
    for (const item of classifiedWork) {
      if (!item.validWrite) windowExcluded.push(item)
      else if (item.meta.startedAt >= since && item.meta.startedAt <= now) inWindowWrites.push(item)
      else if (item.meta.startedAt < since) preWindowWrites.push(item)
    }

    const toWriteRun = async (
      item: { id: string; runDir: string; meta: ParsedDispatch; exit: ParsedExit | null; taskRaw: string },
      procMap: ReadonlyMap<number, DispatchProcessInfo>,
    ): Promise<{ run: EffectWriteRun; threads: string[] }> => {
      const running = !item.exit && this.isProcessAliveForRun(procMap.get(item.meta.pid), item.meta)
      const agent = agentFor(item.meta.script)
      const { thread, threads, logs, incomplete } = await this.collectLogs(item.runDir, agent, item.exit?.endedAt, !running, rolloutScan)
      const outcome = running ? null : await this.readOutcome(item.runDir)
      const byMe = !running && await this.stoppedByMe(item.id, item.meta.session, item.exit, item.meta.script)
      return {
        run: {
          id: item.id,
          agent,
          model: item.meta.model,
          title: extractTitle(item.meta.script, item.meta.dir, item.taskRaw),
          dir: item.meta.dir,
          session: item.meta.session,
          thread,
          startedAt: item.meta.startedAt,
          ...(item.exit && { endedAt: item.exit.endedAt, exitCode: item.exit.code }),
          running,
          ...(byMe && { byMe }),
          ...(outcome && { outcome }),
          logs,
          ...(incomplete && { logsIncomplete: true as const }),
        },
        threads,
      }
    }

    const windowBuilt = await mapLimited(inWindowWrites, IO_CONCURRENCY, item => toWriteRun(item, processMap))
    const writes: EffectWriteRun[] = windowBuilt.map(item => item.run)
    const excluded: EffectExcludedWindow[] = []

    const runningThreads = new Set<string>()
    for (const { run } of windowBuilt) {
      if (run.running && run.thread) runningThreads.add(`${run.agent}:${run.thread}`)
    }
    const neededThreads = new Set<string>()
    const neededLogThreads = new Set<string>()
    for (const { run, threads } of windowBuilt) {
      const chainKey = run.thread ? `${run.agent}:${run.thread}` : ''
      if (run.running || (chainKey && runningThreads.has(chainKey))) continue
      if (chainKey) neededThreads.add(chainKey)
      for (const t of threads) neededLogThreads.add(`${run.agent}:${t}`)
    }

    if (neededThreads.size || neededLogThreads.size) {
      const pushExcluded = async (item: { runDir: string; meta: ParsedDispatch; exit: ParsedExit | null }, thread: string) => {
        const agent = agentFor(item.meta.script)
        const { logs } = await this.collectLogs(item.runDir, agent, item.exit?.endedAt, true, rolloutScan)
        if (!logs.length) return
        excluded.push({
          agent,
          thread,
          startedAt: item.meta.startedAt,
          ...(item.exit && { endedAt: item.exit.endedAt }),
          logs,
        })
      }

      const neededAgents = new Set<'codex' | 'antigravity'>()
      for (const key of [...neededThreads, ...neededLogThreads]) neededAgents.add(key.startsWith('codex:') ? 'codex' : 'antigravity')
      const withThreads = async <T extends { runDir: string }>(item: T, agent: 'codex' | 'antigravity') => ({ item, agent, info: await this.readRunThreads(item.runDir, agent) })
      const inChain = ({ agent, info }: { agent: string; info: { thread: string } }) => Boolean(info.thread) && neededThreads.has(`${agent}:${info.thread}`)
      const sharesLog = ({ agent, info }: { agent: string; info: { threads: string[] } }) => info.threads.some(thread => neededLogThreads.has(`${agent}:${thread}`))
      const loadBackfill = async (list: { item: RunDirEntry; agent: 'codex' | 'antigravity'; info: { thread: string; threads: string[] } }[]) => {
        const loaded = (await mapLimited(list, IO_CONCURRENCY, async ({ item: entry, agent, info }) => {
          const meta = await this.readDispatch(entry.runDir, entry.script)
          if (!meta || meta.startedAt > now) return []
          const [exit, taskRaw] = await Promise.all([
            this.readExit(entry.runDir),
            this.readTaskText(entry.runDir, entry.script, SMALL_FILE_BYTES),
          ])
          const validWrite = !isTempDir(meta.dir) && roleFor(meta.script, taskRaw) === 'write'
          return [{ item: { id: entry.id, runDir: entry.runDir, meta, exit, taskRaw, validWrite }, agent, info }]
        })).flat()
        const pids = loaded.filter(({ item }) => !item.exit).map(({ item }) => item.meta.pid)
        const processes = pids.length ? await this.inspectProcesses(pids) : new Map<number, DispatchProcessInfo>()
        await this.rereadExitedCandidates(loaded.map(({ item }) => item), processes)
        return { loaded, processes }
      }

      // 先收齐整件活的各次派活和用过的全部会话，再统一判断哪些别的活要隔开；边收边判断会漏掉后来才知道的会话。
      const preWindow = await mapLimited(preWindowWrites, IO_CONCURRENCY, item => withThreads(item, agentFor(item.meta.script)))
      const backfill = (await mapLimited(limitedBackfill.filter(entry => neededAgents.has(agentFor(entry.script))), IO_CONCURRENCY, async entry =>
        await this.verifyRunDir(runsReal, entry.runDir) ? [await withThreads(entry, agentFor(entry.script))] : [])).flat()
      const chained = await loadBackfill(backfill.filter(inChain))
      const older = [
        ...preWindow.filter(inChain).map(({ item }) => ({ item, processes: processMap })),
        ...chained.loaded.filter(({ item }) => item.validWrite).map(({ item }) => ({ item, processes: chained.processes })),
      ]
      for (const { run, threads } of await mapLimited(older, IO_CONCURRENCY, ({ item, processes }) => toWriteRun(item, processes))) {
        writes.push(run)
        for (const thread of threads) neededLogThreads.add(`${run.agent}:${thread}`)
      }

      const others = [
        ...preWindow.filter(entry => !inChain(entry)),
        ...chained.loaded.filter(({ item }) => !item.validWrite),
        ...(await loadBackfill(backfill.filter(entry => !inChain(entry) && sharesLog(entry)))).loaded,
        ...await mapLimited(windowExcluded.filter(item => neededAgents.has(agentFor(item.meta.script))), IO_CONCURRENCY, item => withThreads(item, agentFor(item.meta.script))),
      ].filter(sharesLog)
      await mapLimited(others, IO_CONCURRENCY, ({ item, info }) => pushExcluded(item, info.thread))
    }

    let outcomeSince: number | null = null
    if (activeWriteScripts.length) {
      const cached = this.earliestOutcomeCache.get(outcomeCacheKey)
      if (cached !== undefined) {
        outcomeSince = cached
      } else {
        const found = await this.findEarliestOutcome(runsReal, allWriteDirs, now, scope)
        if (found?.settled) this.earliestOutcomeCache.set(outcomeCacheKey, found.at)
        outcomeSince = found?.at ?? null
      }
    }

    return { writes, reviews, excluded, outcomeSince }
  }

  /** 按派活目录名列出有合法记录的日期（YYYY-MM-DD，升序）。 */
  async days(): Promise<string[]> {
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return []
    const disabled = this.disabled()
    const found = new Set<string>()
    for (const script of KNOWN_SCRIPTS) {
      if (scriptDisabled(script, disabled)) continue
      const scriptDir = join(runsReal, script)
      const sInfo = await lstat(scriptDir).catch(() => null)
      if (!sInfo || sInfo.isSymbolicLink() || !sInfo.isDirectory()) continue
      const names = await readdir(scriptDir).catch(() => [])
      for (const runName of names) {
        if (!RUN_DIR_PATTERN.test(runName)) continue
        const day = `${runName.slice(0, 4)}-${runName.slice(4, 6)}-${runName.slice(6, 8)}`
        // 派活脚本最长跑 90 分钟，22:30 以后开工的可能第二天才交回，交回那天也要翻得到。
        const late = runName.slice(9, 13) >= '2230'
        const parsed = !found.has(day) || late ? parseDay(day) : null
        const runDir = join(scriptDir, runName)
        if (!parsed || !await this.verifyRunDir(runsReal, runDir)) continue
        if (script === 'codex-review' && (disabled.includes('codex') || disabled.includes('antigravity'))) {
          const meta = await this.readDispatch(runDir, script)
          if (!meta || disabled.includes(agentFor(meta.script, meta.model))) continue
        }
        found.add(day)
        const exit = late ? await this.readExit(runDir) : null
        if (exit && exit.endedAt > parsed.end) found.add(dayKeyOf(new Date(exit.endedAt)))
      }
    }
    return [...found].sort()
  }

  async detail(id: string): Promise<DispatchDetail | null> {
    if (typeof id !== 'string') return null
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return null
    const resolved = await this.resolveRunDir(runsReal, id)
    if (!resolved || scriptDisabled(resolved.script, this.disabled())) return null
    const meta = await this.readDispatch(resolved.dir, resolved.script)
    if (!meta || meta.session.startsWith(checkSession) || this.disabled().includes(agentFor(meta.script, meta.model))) return null
    const item = { runDir: resolved.dir, meta, exit: await this.readExit(resolved.dir) }
    const processMap = item.exit
      ? new Map<number, DispatchProcessInfo>()
      : await this.inspectProcesses([meta.pid])
    await this.rereadExitedCandidates([item], processMap)
    const inner = resolved.script === 'codex-review' && agentFor(meta.script, meta.model) === 'antigravity' ? await this.innerAsk(runsReal, id) : undefined
    const ask = inner ?? (resolved.script.startsWith('agy-ask-') ? { id, meta } : undefined)
    const [task, report, brainCandidates] = await Promise.all([
      this.readTaskText(resolved.dir, resolved.script, MAX_TEXT_BYTES),
      this.readReportText(resolved.dir, resolved.script, MAX_TEXT_BYTES),
      ask ? this.loadBrainCandidates([ask]) : Promise.resolve(null),
    ])
    const run = await this.buildRun(id, resolved.dir, meta, item.exit, processMap, task, brainCandidates, DETAIL_STEPS, inner)
    // 派活脚本自己加的规矩不给人看，只留 Claude 写的那一段。
    return { run, task: extractTaskBody(meta.script, task) || task, report }
  }

  async stop(id: string): Promise<DispatchStop> {
    if (typeof id !== 'string') return 'failed'
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return 'failed'
    const resolved = await this.resolveRunDir(runsReal, id)
    if (!resolved) return 'failed'
    this.exitCache.delete(join(resolved.dir, 'exit'))
    const meta = await this.readDispatch(resolved.dir, resolved.script)
    if (!meta) return 'failed'
    if (await this.readExit(resolved.dir)) return 'ended'

    const initialMap = await this.inspectProcesses([meta.pid]).catch(() => null)
    if (!initialMap) return 'failed'
    if (!this.isProcessAliveForRun(initialMap.get(meta.pid), meta)) return 'ended'

    const stops = await this.stopped(), known = stops.has(id)
    try {
      // 先记下再停：停的那一刻别处可能正在读这件活。
      stops.add(id)
      // 只给脚本进程发 SIGTERM，由脚本自己的陷阱停掉子进程树；绝不发 SIGKILL 或给进程组发信号。
      this.killProcess(meta.pid, 'SIGTERM')
    } catch (error) {
      if (!known) stops.delete(id)
      return (error as NodeJS.ErrnoException)?.code === 'ESRCH' ? 'ended' : 'failed'
    }
    if (!known) await this.rememberStop(id)

    const deadline = this.now() + this.stopTimeoutMs
    for (;;) {
      this.exitCache.delete(join(resolved.dir, 'exit'))
      if (await this.readExit(resolved.dir)) return 'stopped'
      const current = await this.inspectProcesses([meta.pid]).catch(() => null)
      if (current && !this.isProcessAliveForRun(current.get(meta.pid), meta)) return 'stopped'
      const remaining = deadline - this.now()
      if (remaining <= 0) return 'failed'
      await this.sleep(Math.min(this.stopPollMs, remaining))
    }
  }
}
