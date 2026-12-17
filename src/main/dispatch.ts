import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { completeUtf8Length } from '../shared/log-slice.ts'
import {
  maxIdeaLength,
  type DispatchBridge,
  type DispatchDetail,
  type DispatchRun,
  type DispatchSnapshot,
  type DispatchStep,
  type DispatchStop,
} from '../shared/dispatch.ts'
import { uuid } from './chat-cli.ts'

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
const RUN_DIR_PATTERN = /^\d{8}-\d{6}-\d+$/u
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_RUNS = 200
const SNAPSHOT_STEPS = 6
const DETAIL_STEPS = 200
const MAX_TEXT_BYTES = 200 * 1024
const MAX_LOG_BYTES = 8 * 1024 * 1024
const READ_CHUNK_BYTES = 256 * 1024
const SMALL_FILE_BYTES = 64 * 1024
const IO_CONCURRENCY = 8
const PID_START_GRACE_MS = 5_000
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
  openExternal?: (url: string) => Promise<void>
  pickFolder?: () => Promise<string | null>
  stopTimeoutMs?: number
  stopPollMs?: number
  sleep?: (ms: number) => Promise<void>
}

interface ParsedDispatch {
  script: ScriptName
  pid: number
  startedAt: number
  session: string
  dir: string
  model: string
  parent: string
}

interface ParsedExit {
  code: number
  endedAt: number
}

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

interface NativeLogState {
  dev: bigint
  ino: bigint
  size: number
  mtimeMs: number
  offset: number
  steps: RawStep[]
  pendingTools: RawStep[]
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

function agentFor(script: ScriptName): DispatchRun['agent'] {
  return script.startsWith('codex-') ? 'codex' : 'antigravity'
}

function scriptBinName(script: ScriptName): string {
  return script.startsWith('agy-ask-') ? 'agy-ask' : script
}

function commandMatchesScript(command: string, script: ScriptName): boolean {
  const name = scriptBinName(script)
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?:^|[\\s/])${escaped}(?:$|[\\s-])`, 'u').test(command)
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

function parseCodexLine(line: string, out: RawStep[]): void {
  let row: Record<string, unknown> | undefined
  try { row = asObject(JSON.parse(line)) } catch { return }
  if (!row) return
  const payload = asObject(row.payload)
  if (!payload) return
  const at = parseTimestamp(row.timestamp)
    ?? parseTimestamp(payload.completed_at_ms)
    ?? parseTimestamp(payload.started_at_ms)
  if (at === null) return

  if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
    let text = ''
    if (typeof payload.content === 'string') {
      text = payload.content
    } else if (Array.isArray(payload.content)) {
      const parts: string[] = []
      for (const block of payload.content) {
        const obj = asObject(block)
        if (typeof obj?.text === 'string' && obj.text) parts.push(obj.text)
      }
      text = parts.join(' ')
    }
    const formatted = stepText('say', text)
    if (formatted) out.push({ at, kind: 'say', text: formatted })
    return
  }

  if (row.type === 'event_msg' && payload.type === 'item_completed') {
    const item = asObject(payload.item)
    if (!item || typeof item.type !== 'string') return
    const itemType = item.type
    if (itemType === 'CommandExecution' || itemType === 'command_execution') {
      const cmd = unwrapShellCommand(item.command)
      const kind = classifyCommand(cmd)
      const formatted = stepText(kind, cmd)
      if (!formatted) return
      const ok = typeof item.exit_code === 'number'
        ? item.exit_code === 0
        : item.status === 'completed' ? true : item.status === 'failed' || item.status === 'declined' ? false : undefined
      out.push({ at, kind, text: formatted, ...(ok !== undefined && { ok }) })
      return
    }
    if (itemType === 'FileChange' || itemType === 'file_change') {
      const ok = item.status === 'completed' ? true : item.status === 'failed' ? false : undefined
      const paths: string[] = []
      if (Array.isArray(item.changes)) {
        for (const entry of item.changes) {
          const obj = asObject(entry)
          if (typeof obj?.path === 'string' && obj.path) paths.push(obj.path)
        }
      } else {
        const changes = asObject(item.changes)
        if (changes) {
          for (const key of Object.keys(changes)) if (key) paths.push(key)
        }
      }
      for (const filePath of paths) {
        const formatted = stepText('edit', fileDisplayName(filePath))
        if (formatted) out.push({ at, kind: 'edit', text: formatted, file: filePath, ...(ok !== undefined && { ok }) })
      }
      return
    }
    if (itemType === 'Extension' && item.kind === 'web.search' && typeof item.query === 'string') {
      const formatted = stepText('read', item.query)
      if (formatted) out.push({ at, kind: 'read', text: formatted, ok: true })
    }
  }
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
    }).catch(partialProcessRows)
    for (const line of (output?.stdout ?? '').split('\n')) {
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

function evictOld<K, V>(map: Map<K, V>, max = MAX_CACHE_ENTRIES): void {
  while (map.size > max) {
    const first = map.keys().next().value
    if (first === undefined) break
    map.delete(first)
  }
}

export class Dispatch implements DispatchBridge {
  private readonly home: string
  private readonly now: () => number
  private readonly inspectProcesses: (pids: readonly number[]) => Promise<ReadonlyMap<number, DispatchProcessInfo>>
  private readonly killProcess: (pid: number, signal: NodeJS.Signals) => void
  private readonly openExternal: (url: string) => Promise<void>
  private readonly pickFolderDialog: () => Promise<string | null>
  private readonly stopTimeoutMs: number
  private readonly stopPollMs: number
  private readonly sleep: (ms: number) => Promise<void>

  private readonly pickedFolders = new Set<string>()
  private readonly dispatchCache = new Map<string, FileCache<ParsedDispatch | null>>()
  private readonly exitCache = new Map<string, FileCache<ParsedExit | null>>()
  private readonly textCache = new Map<string, FileCache<string>>()
  private readonly eventIdCache = new Map<string, FileCache<string | null>>()
  private readonly nativePathCache = new Map<string, string>()
  private readonly nativeLogCache = new Map<string, NativeLogState>()
  private readonly brainHeaderCache = new Map<string, BrainHeader>()

  constructor(options: DispatchOptions = {}) {
    this.home = options.home ?? homedir()
    this.now = options.now ?? (() => Date.now())
    this.inspectProcesses = options.inspectProcesses ?? defaultInspectProcesses
    this.killProcess = options.kill ?? ((pid, signal) => { process.kill(pid, signal) })
    this.openExternal = options.openExternal ?? (async () => { throw new Error('openExternal unavailable') })
    this.pickFolderDialog = options.pickFolder ?? (async () => null)
    this.stopTimeoutMs = options.stopTimeoutMs ?? 12_000
    this.stopPollMs = options.stopPollMs ?? 500
    this.sleep = options.sleep ?? (ms => delay(ms))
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

  /** 安全异步读取受限大小的普通文件（拒绝符号链接，按 UTF-8 安全截断）。 */
  private async readSafeFile(filePath: string, rootDir: string, maxBytes: number): Promise<{ text: string; ino: bigint; size: number; mtimeMs: number } | null> {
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
    const read = await this.readSafeFile(filePath, rootDir, maxBytes)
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
      if (typeof startedSec !== 'number' || !Number.isFinite(startedSec) || startedSec <= 0) return null
      return {
        script,
        pid,
        startedAt: Math.floor(startedSec * 1000),
        session: typeof row.session === 'string' ? row.session : '',
        dir: typeof row.dir === 'string' ? row.dir : '',
        model: typeof row.model === 'string' ? row.model : '',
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
      const read = await this.readSafeFile(filePath, runDir, maxBytes)
      if (read !== null) return read.text
    }
    return ''
  }

  private async readEventSessionId(runDir: string, field: 'thread_id' | 'conversation_id'): Promise<string | null> {
    const filePath = join(runDir, 'events.jsonl')
    return this.readCached(this.eventIdCache, filePath, runDir, SMALL_FILE_BYTES, text => {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let row: Record<string, unknown> | undefined
        try { row = asObject(JSON.parse(line)) } catch { continue }
        const val = row?.[field]
        if (uuid(val)) return val.toLowerCase()
      }
      return null
    })
  }

  /** 原生日志只记跑完的命令。正在跑的那条只在 events.jsonl 末行，没有时间，用文件修改时间。 */
  private async runningCommand(runDir: string): Promise<RawStep | undefined> {
    let handle
    try {
      handle = await open(join(runDir, 'events.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat()
      const length = Math.min(info.size, SMALL_FILE_BYTES)
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, info.size - length)
      const line = buffer.toString('utf8', 0, bytesRead).trimEnd().split('\n').at(-1) ?? ''
      const row = asObject(JSON.parse(line))
      const item = asObject(row?.item)
      if (row?.type !== 'item.started' || item?.type !== 'command_execution') return undefined
      const command = unwrapShellCommand(item.command).replace(/^\S*\/(?:ba|z)?sh -l?c (["'])([\s\S]*)\1$/u, '$2')
      const kind = classifyCommand(command)
      return { at: info.mtimeMs, kind, text: stepText(kind, command) }
    } catch {
      return undefined
    } finally {
      await handle?.close()
    }
  }

  private parentRunId(parent: string, runsReal: string): string | null {
    if (!parent || !isAbsolute(parent) || parent.includes('\0')) return null
    // parent 指向父记录目录下的尝试子目录（如 .../agy-ask-plan/<run>/codex），去掉末尾一层得到父记录目录。
    const parentDir = dirname(parent.replace(/\/+$/u, ''))
    for (const base of [runsReal, this.runsDir]) {
      const rel = relative(base, parentDir)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
      const normalized = rel.split(sep).join('/')
      if (parseRunId(normalized)) return normalized
    }
    return null
  }

  private isProcessAliveForRun(info: DispatchProcessInfo | undefined, meta: ParsedDispatch): boolean {
    if (!info) return false
    return info.startedAt <= meta.startedAt + PID_START_GRACE_MS && commandMatchesScript(info.command, meta.script)
  }

  private exitState(script: ScriptName, code: number): DispatchRun['state'] {
    if (code === 0) return 'done'
    if (script === 'codex-review' && (code === 2 || code === 3)) return 'done'
    if (code === 129 || code === 130 || code === 143) return 'stopped'
    return 'failed'
  }

  private async codexSessionsRoot(script: ScriptName): Promise<string | null> {
    const dir = script === 'codex-browser'
      ? join(this.home, '.codex', 'sessions')
      : join(this.home, 'agent-tools', 'codex-home', 'sessions')
    try {
      const info = await lstat(dir)
      if (info.isSymbolicLink() || !info.isDirectory()) return null
      return await realpath(dir)
    } catch {
      return null
    }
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

  private async findRolloutInDay(sessionsReal: string, year: string, month: string, day: string, threadId: string): Promise<string | null> {
    const dayDir = join(sessionsReal, year, month, day)
    try {
      const info = await lstat(dayDir)
      if (info.isSymbolicLink() || !info.isDirectory()) return null
      const entries = await readdir(dayDir)
      const suffix = `-${threadId}.jsonl`
      const match = entries.find(name => name.startsWith('rollout-') && name.toLowerCase().endsWith(suffix))
      if (!match) return null
      const full = join(dayDir, match)
      const fileInfo = await lstat(full)
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) return null
      const real = await realpath(full)
      return isInsideRoot(real, sessionsReal) ? real : null
    } catch {
      return null
    }
  }

  private async findCodexRollout(runId: string, script: ScriptName, startedAt: number, threadId: string): Promise<{ path: string; root: string } | null> {
    const sessionsReal = await this.codexSessionsRoot(script)
    if (!sessionsReal) return null
    const cacheKey = `${runId}:${threadId}`
    const cached = this.nativePathCache.get(cacheKey)
    if (cached && isInsideRoot(cached, sessionsReal)) {
      try {
        const info = await lstat(cached)
        if (!info.isSymbolicLink() && info.isFile()) return { path: cached, root: sessionsReal }
      } catch { /* 原路径失效后重新查找 */ }
      this.nativePathCache.delete(cacheKey)
    }

    // 优先查启动日及其前后一天（兼容本地/UTC 跨日）。
    const triedDays = new Set<string>()
    for (const offset of [0, -DAY_MS, DAY_MS]) {
      const d = new Date(startedAt + offset)
      for (const [y, m, day] of [
        [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')],
        [String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')],
      ] as const) {
        const key = `${y}/${m}/${day}`
        if (triedDays.has(key)) continue
        triedDays.add(key)
        const found = await this.findRolloutInDay(sessionsReal, y, m, day, threadId)
        if (found) {
          this.nativePathCache.set(cacheKey, found)
          evictOld(this.nativePathCache)
          return { path: found, root: sessionsReal }
        }
      }
    }

    // 续接的会话 rollout 在最初创建那天的目录下，按日期倒序补扫。
    const years = (await readdir(sessionsReal).catch(() => [])).filter(n => /^\d{4}$/u.test(n)).sort().reverse()
    for (const y of years) {
      const yearDir = join(sessionsReal, y)
      const yInfo = await lstat(yearDir).catch(() => null)
      if (!yInfo || yInfo.isSymbolicLink() || !yInfo.isDirectory()) continue
      const months = (await readdir(yearDir).catch(() => [])).filter(n => /^\d{2}$/u.test(n)).sort().reverse()
      for (const m of months) {
        const monthDir = join(yearDir, m)
        const mInfo = await lstat(monthDir).catch(() => null)
        if (!mInfo || mInfo.isSymbolicLink() || !mInfo.isDirectory()) continue
        const days = (await readdir(monthDir).catch(() => [])).filter(n => /^\d{2}$/u.test(n)).sort().reverse()
        for (const day of days) {
          if (triedDays.has(`${y}/${m}/${day}`)) continue
          const found = await this.findRolloutInDay(sessionsReal, y, m, day, threadId)
          if (found) {
            this.nativePathCache.set(cacheKey, found)
            evictOld(this.nativePathCache)
            return { path: found, root: sessionsReal }
          }
        }
      }
    }
    return null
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
      const read = await this.readSafeFile(transcriptPath, brainReal, SMALL_FILE_BYTES)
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

  private async loadBrainCandidates(minStartedAt: number): Promise<{ root: string; entries: { path: string; header: BrainHeader }[] } | null> {
    const brainReal = await this.brainRoot()
    if (!brainReal) return null
    const names = (await readdir(brainReal).catch(() => [])).filter(name => uuid(name))
    const filterByMtime = names.length > 50
    const paths: string[] = []
    await mapLimited(names, IO_CONCURRENCY, async name => {
      const dir = join(brainReal, name)
      const transcriptPath = join(dir, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const dirInfo = await lstat(dir)
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return
        const info = await lstat(transcriptPath)
        if (info.isSymbolicLink() || !info.isFile()) return
        // 目录很多时先按修改时间过滤早于任务启动前的历史目录；目录少（含测试）时全部检查 created_at。
        if (filterByMtime && info.mtimeMs < minStartedAt - 300_000) return
        paths.push(transcriptPath)
      } catch { /* 跳过无日志或损坏目录 */ }
    })
    const entries: { path: string; header: BrainHeader }[] = []
    await mapLimited(paths, IO_CONCURRENCY, async transcriptPath => {
      const header = await this.readBrainHeader(transcriptPath, brainReal)
      if (header && header.createdAt !== null && header.content) {
        entries.push({ path: transcriptPath, header })
      }
    })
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
    const matched = candidates.entries.filter(({ header }) => {
      if (header.createdAt === null || header.createdAt < minAt || header.createdAt > maxAt) return false
      if (header.content.includes(taskBody)) return true
      return header.truncated && bodyPrefix.length > 0 && header.content.includes(bodyPrefix)
    })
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

  /** 增量异步读取原生日志，单次最多只看末尾 8 MB，半行留到下次重读。 */
  private async readNativeSteps(
    logPath: string,
    allowedRoot: string,
    format: 'codex' | 'antigravity',
  ): Promise<RawStep[]> {
    let handle
    try {
      const lInfo = await lstat(logPath)
      if (lInfo.isSymbolicLink() || !lInfo.isFile()) return []
      const real = await realpath(logPath)
      if (!isInsideRoot(real, allowedRoot)) return []
      handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat({ bigint: true })
      if (!info.isFile()) return []
      const size = Number(info.size)
      const mtimeMs = Number(info.mtimeNs) / 1e6
      const previous = this.nativeLogCache.get(real)

      if (previous && previous.dev === info.dev && previous.ino === info.ino && previous.size === size && previous.mtimeMs === mtimeMs) {
        return previous.steps
      }

      let state: NativeLogState
      let skipLeadingPartial = false
      if (
        previous
        && previous.dev === info.dev
        && previous.ino === info.ino
        && size > previous.size
        && previous.offset <= size
        && size - previous.offset <= MAX_LOG_BYTES
      ) {
        state = { ...previous, size, mtimeMs }
      } else {
        const startOffset = size > MAX_LOG_BYTES ? size - MAX_LOG_BYTES : 0
        skipLeadingPartial = startOffset > 0
        state = { dev: info.dev, ino: info.ino, size, mtimeMs, offset: startOffset, steps: [], pendingTools: [] }
      }

      const consumeLine = (lineBuf: Buffer) => {
        if (!lineBuf.length) return
        const line = lineBuf.toString('utf8')
        if (format === 'codex') parseCodexLine(line, state.steps)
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
            consumeLine(pending.length ? Buffer.concat([...pending, part]) : part)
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
            consumeLine(tail)
            state.offset += tail.length
          } catch { /* 半行，等待后续写入 */ }
        }
      }

      this.nativeLogCache.set(real, state)
      evictOld(this.nativeLogCache)
      return state.steps
    } catch {
      return []
    } finally {
      await handle?.close()
    }
  }

  private projectSteps(rawSteps: readonly RawStep[], startedAt: number, limit: number): { steps: DispatchStep[]; files: number; lastStepAt: number } {
    const filtered = rawSteps
      .filter(step => step.at >= startedAt)
      .sort((a, b) => a.at - b.at)
    const editedFiles = new Set<string>()
    let lastStepAt = 0
    for (const step of filtered) {
      if (step.at > lastStepAt) lastStepAt = step.at
      if (step.kind === 'edit') editedFiles.add(step.file ?? step.text)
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
  ): Promise<DispatchRun> {
    let state: DispatchRun['state']
    let endedAt: number | undefined
    if (exit) {
      state = this.exitState(meta.script, exit.code)
      endedAt = exit.endedAt
    } else {
      state = this.isProcessAliveForRun(processMap.get(meta.pid), meta) ? 'running' : 'lost'
    }

    let nativeLog: { path: string; root: string } | null = null
    const format: 'codex' | 'antigravity' = meta.script.startsWith('codex-') ? 'codex' : 'antigravity'
    if (format === 'codex') {
      const threadId = await this.readEventSessionId(runDir, 'thread_id')
      if (threadId) nativeLog = await this.findCodexRollout(id, meta.script, meta.startedAt, threadId)
    } else if (meta.script === 'agy-worker') {
      const convId = await this.readEventSessionId(runDir, 'conversation_id')
      if (convId) nativeLog = await this.findAgyWorkerTranscript(convId)
    } else {
      const body = extractTaskBody(meta.script, taskRaw)
      nativeLog = this.matchAgyAskTranscript(id, meta.startedAt, body, brainCandidates)
    }

    const logged = nativeLog ? await this.readNativeSteps(nativeLog.path, nativeLog.root, format) : []
    const current = state === 'running' && format === 'codex' ? await this.runningCommand(runDir) : undefined
    const rawSteps = current ? [...logged, current] : logged
    const { steps, files, lastStepAt } = this.projectSteps(rawSteps, meta.startedAt, stepLimit)
    const lastAt = Math.max(meta.startedAt, endedAt ?? 0, lastStepAt)

    return {
      id,
      agent: agentFor(meta.script),
      role: roleFor(meta.script, taskRaw),
      model: meta.model,
      title: extractTitle(meta.script, meta.dir, taskRaw),
      dir: meta.dir,
      session: meta.session,
      state,
      startedAt: meta.startedAt,
      ...(endedAt !== undefined && { endedAt }),
      lastAt,
      steps,
      files,
    }
  }

  async state(): Promise<DispatchSnapshot | null> {
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return null
    const now = this.now()
    const cutoff = now - DAY_MS
    // 派活脚本最长跑 90 分钟，再早的记录只看目录名就能跳过；多留一天给时区差异。
    const oldest = new Date(cutoff - DAY_MS)
    const oldestDay = [oldest.getFullYear(), oldest.getMonth() + 1, oldest.getDate()].map(part => String(part).padStart(2, '0')).join('')

    const dirs: { id: string; script: ScriptName; runDir: string }[] = []
    for (const script of KNOWN_SCRIPTS) {
      const scriptDir = join(runsReal, script)
      const sInfo = await lstat(scriptDir).catch(() => null)
      if (!sInfo || sInfo.isSymbolicLink() || !sInfo.isDirectory()) continue
      const names = (await readdir(scriptDir).catch(() => [])).filter(name => RUN_DIR_PATTERN.test(name) && name.slice(0, 8) >= oldestDay)
      for (const runName of names) {
        dirs.push({ id: `${script}/${runName}`, script, runDir: join(scriptDir, runName) })
      }
    }

    interface Candidate {
      id: string
      runDir: string
      meta: ParsedDispatch
      exit: ParsedExit | null
    }

    const scanned = await mapLimited(dirs, IO_CONCURRENCY, async ({ id, script, runDir }): Promise<Candidate | null> => {
      const dirInfo = await lstat(runDir).catch(() => null)
      if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null
      const real = await realpath(runDir).catch(() => null)
      if (!real || real !== runDir || !isInsideRoot(real, runsReal)) return null
      const meta = await this.readDispatch(runDir, script)
      if (!meta) return null
      const exit = await this.readExit(runDir)
      if (exit && meta.startedAt < cutoff) return null
      return { id, runDir, meta, exit }
    })

    const candidates = scanned.filter((item): item is Candidate => item !== null)
    const activePids = candidates.filter(c => !c.exit).map(c => c.meta.pid)
    const processMap = activePids.length ? await this.inspectProcesses(activePids).catch(() => new Map<number, DispatchProcessInfo>()) : new Map<number, DispatchProcessInfo>()

    const visible = candidates.filter(c => {
      if (c.meta.startedAt >= cutoff) return true
      return !c.exit && this.isProcessAliveForRun(processMap.get(c.meta.pid), c.meta)
    })

    const hiddenParents = new Set<string>()
    for (const item of visible) {
      const parentId = this.parentRunId(item.meta.parent, runsReal)
      if (parentId) hiddenParents.add(parentId)
    }

    const kept = visible
      .filter(item => !hiddenParents.has(item.id))
      .sort((a, b) => b.meta.startedAt - a.meta.startedAt || b.id.localeCompare(a.id))
      .slice(0, MAX_RUNS)

    const askRuns = kept.filter(item => item.meta.script.startsWith('agy-ask-'))
    const brainCandidates = askRuns.length
      ? await this.loadBrainCandidates(Math.min(...askRuns.map(r => r.meta.startedAt)))
      : null

    const runs = await mapLimited(kept, IO_CONCURRENCY, async item => {
      const taskRaw = await this.readTaskText(item.runDir, item.meta.script, SMALL_FILE_BYTES)
      return this.buildRun(item.id, item.runDir, item.meta, item.exit, processMap, taskRaw, brainCandidates, SNAPSHOT_STEPS)
    })

    return { at: now, runs }
  }

  async detail(id: string): Promise<DispatchDetail | null> {
    if (typeof id !== 'string') return null
    const runsReal = await this.resolvedRunsRoot()
    if (!runsReal) return null
    const resolved = await this.resolveRunDir(runsReal, id)
    if (!resolved) return null
    const meta = await this.readDispatch(resolved.dir, resolved.script)
    if (!meta) return null
    const exit = await this.readExit(resolved.dir)
    const processMap = exit
      ? new Map<number, DispatchProcessInfo>()
      : await this.inspectProcesses([meta.pid]).catch(() => new Map<number, DispatchProcessInfo>())
    const [task, report, brainCandidates] = await Promise.all([
      this.readTaskText(resolved.dir, resolved.script, MAX_TEXT_BYTES),
      this.readReportText(resolved.dir, resolved.script, MAX_TEXT_BYTES),
      resolved.script.startsWith('agy-ask-') ? this.loadBrainCandidates(meta.startedAt) : Promise.resolve(null),
    ])
    const run = await this.buildRun(id, resolved.dir, meta, exit, processMap, task, brainCandidates, DETAIL_STEPS)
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

    const initialMap = await this.inspectProcesses([meta.pid]).catch(() => new Map<number, DispatchProcessInfo>())
    if (!this.isProcessAliveForRun(initialMap.get(meta.pid), meta)) return 'ended'

    try {
      // 只给脚本进程发 SIGTERM，由脚本自己的陷阱停掉子进程树；绝不发 SIGKILL 或给进程组发信号。
      this.killProcess(meta.pid, 'SIGTERM')
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ESRCH' ? 'ended' : 'failed'
    }

    const deadline = this.now() + this.stopTimeoutMs
    for (;;) {
      this.exitCache.delete(join(resolved.dir, 'exit'))
      if (await this.readExit(resolved.dir)) return 'stopped'
      const current = await this.inspectProcesses([meta.pid]).catch(() => new Map<number, DispatchProcessInfo>())
      if (!this.isProcessAliveForRun(current.get(meta.pid), meta)) return 'stopped'
      const remaining = deadline - this.now()
      if (remaining <= 0) return 'failed'
      await this.sleep(Math.min(this.stopPollMs, remaining))
    }
  }

  async pickFolder(): Promise<string | null> {
    try {
      const selected = await this.pickFolderDialog()
      if (typeof selected !== 'string' || !selected || selected.includes('\0') || !isAbsolute(selected)) return null
      const canonical = await realpath(selected)
      if (!(await stat(canonical)).isDirectory()) return null
      this.pickedFolders.add(canonical)
      return canonical
    } catch {
      return null
    }
  }

  async start(idea: string, folder: string): Promise<boolean> {
    if (typeof idea !== 'string' || typeof folder !== 'string') return false
    if (idea.includes('\0') || folder.includes('\0') || !isAbsolute(folder)) return false
    const trimmed = idea.trim()
    if (trimmed.length < 1 || trimmed.length > maxIdeaLength) return false
    let canonical: string
    try {
      canonical = await realpath(folder)
      if (!(await stat(canonical)).isDirectory()) return false
    } catch {
      return false
    }
    if (!this.pickedFolders.has(canonical)) return false
    const href = `claude://code/new?q=${encodeURIComponent(trimmed)}&folder=${encodeURIComponent(canonical)}`
    try {
      await this.openExternal(href)
      return true
    } catch {
      return false
    }
  }
}
