import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { GrantedGenerationLog } from './generation-monitor.ts'
import type { GenerationProcesses } from '../shared/generation-process.ts'

export function classifyGenerationProcesses(
  rows: readonly string[], codexGuiExecutables: ReadonlySet<string> = new Set(), antigravityGuiExecutables: ReadonlySet<string> = new Set(),
): GenerationProcesses {
  const groups: GenerationProcesses = { codex: [], antigravity: [], claude: [] }
  for (const row of rows) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(row)
    if (!match?.[2]) continue
    const pid = Number(match[1])
    const executable = match[2]
    const name = basename(executable)
    const appBundles = executable.match(/\.app\//giu)?.length ?? 0
    if (codexGuiExecutables.has(executable)) groups.codex.push({ pid, kind: 'desktop' })
    else if (name === 'codex' || name === 'Codex') {
      const kind = appBundles === 0 ? 'cli' : 'agent'
      groups.codex.push({ pid, kind })
    } else if (antigravityGuiExecutables.has(executable)) groups.antigravity.push({ pid, kind: 'desktop' })
    else if (name === 'antigravity' || name === 'Antigravity' || name === 'agy') {
      const kind = appBundles === 0 ? 'cli' : 'agent'
      groups.antigravity.push({ pid, kind })
    } else if (name === 'claude') groups.claude.push({ pid, kind: 'cli' })
  }
  return groups
}
const execFileAsync = promisify(execFile)
type Probe = (file: string, args: string[], options: {
  timeout: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; killSignal?: 'SIGKILL'
}) => Promise<{ stdout: string }>
function partialProcessRows(error: unknown) {
  // 一批 PID 中有进程刚退出时，保留命令已返回的其他进程。
  return error && typeof error === 'object' && 'code' in error && error.code === 1 &&
    'stdout' in error && typeof error.stdout === 'string' ? { stdout: error.stdout } : null
}
type BundleCheck = { ino: bigint; mtimeNs: bigint; verified: boolean }
const detailBatchSize = 32
type WorkerLog = { started: string; until: number; busy: boolean; files: string[]; sessionId?: string; cwd?: string }
type SampleCache = { bundles: Map<string, BundleCheck>; workers: Map<number, WorkerLog>; byFile?: ReturnType<typeof logIndex>['byFile'] }
export function isGenerationGuiBundle(identifier: string, declaredExecutable: string, executable: string, expectedId: string): boolean {
  return identifier.trim() === expectedId && declaredExecutable.trim() === basename(executable)
}
async function verifiedGui(rows: readonly string[], name: RegExp, expectedId: string, run: Probe, cache: Map<string, BundleCheck>): Promise<Set<string>> {
  const matches = rows.map(row => /^\s*\d+\s+(.+?)\s*$/u.exec(row)?.[1]).filter((path): path is string => path !== undefined
    && name.test(path) && (path.match(/\.app\//giu)?.length ?? 0) === 1)
  const verified = new Set<string>()
  await Promise.all([...new Set(matches)].map(async (executable) => {
    const plist = join(dirname(dirname(executable)), 'Info.plist')
    try {
      const { ino, mtimeNs } = await stat(plist, { bigint: true })
      const cached = cache.get(executable)
      if (cached?.ino === ino && cached.mtimeNs === mtimeNs) {
        if (cached.verified) verified.add(executable)
        return
      }
      const readField = (field: string) => run('/usr/bin/plutil', ['-extract', field, 'raw', '-o', '-', plist], { timeout: 1000 })
      const [id, binary] = await Promise.all([readField('CFBundleIdentifier'), readField('CFBundleExecutable')])
      const valid = isGenerationGuiBundle(id.stdout, binary.stdout, executable, expectedId)
      cache.set(executable, { ino, mtimeNs, verified: valid })
      if (valid) verified.add(executable)
    } catch { /* unverifiable bundle is omitted */ }
  }))
  return verified
}
type Agent = keyof GenerationProcesses
type Log = Pick<GrantedGenerationLog, 'product' | 'configRoot' | 'path'>
const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/iu
type Registration = { status: string; nativeId: string; cwd?: string; name?: string }

export async function claudeRegistration(pid: number, started: string, home = homedir()): Promise<Registration | undefined> {
  let handle
  try {
    const dir = join(home, '.claude', 'sessions')
    handle = await open(join(dir, pid + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size > 32_768) return
    const buffer = Buffer.alloc(32_768)
    const { bytesRead } = await handle.read(buffer)
    const row = JSON.parse(buffer.toString('utf8', 0, bytesRead))
    if (row.pid !== pid || typeof row.sessionId !== 'string' || row.sessionId.match(uuid)?.[0] !== row.sessionId) return
    const processStart = Date.parse(started + ' UTC')
    const registeredStart = row.startedAt === undefined && typeof row.procStart === 'string'
      ? Date.parse(row.procStart.trim() + ' UTC') : row.startedAt
    if (typeof registeredStart === 'number' && Math.abs(registeredStart - processStart) <= 2000) {
      return { status: row.status, nativeId: row.sessionId.toLowerCase(),
        ...(typeof row.cwd === 'string' && { cwd: row.cwd }),
        ...(typeof row.name === 'string' && { name: Array.from(row.name).slice(0, 120).join('') }) }
    }
  } catch { /* Older CLI versions may have no registration. */ }
  finally { await handle?.close() }
}

function argumentsOf(command: string, executable: string) {
  for (const prefix of [executable, basename(executable)]) {
    if (command.startsWith(prefix + ' ')) return command.slice(prefix.length).trimStart()
  }
  // macOS comm can resolve the bundle executable while argv[0] retains a user's bin symlink.
  const suffix = '/' + basename(executable) + ' '
  const end = command.startsWith('/') ? command.indexOf(suffix) : -1
  return end < 0 ? '' : command.slice(end + suffix.length).trimStart()
}

/** Claude 带一个值的选项：值不含空白，跳过它继续找会话号。 */
const claudeOptionsWithValue = new Set([
  '--model', '--effort', '--output-format', '--input-format', '--permission-prompt-tool', '--permission-mode',
  '--permission-prompts', '--fallback-model', '--max-budget-usd', '--max-turns', '--mode', '--agent',
])
/**
 * 值可能是带空格的正文或多个词（提示词、会话名、工具清单、文件和目录路径、JSON）。ps 抹掉了引号，
 * 看不出值在哪里结束，遇到就停止扫描，宁可认不出也不从正文里抓会话号。
 */
const claudeFreeTextOptions = /^--(?:system-prompt(?:-file)?|append-system-prompt(?:-file)?|plugin-dir|name|debug-file|worktree|allowedTools|allowed-tools|disallowedTools|disallowed-tools|tools|add-dir|settings|setting-sources|mcp-config|agents|json-schema)(?:=|$)/u
const codexOptionsWithValue = new Set(['-c', '--config', '-s', '--sandbox', '-a', '--ask-for-approval', '-C', '--cd', '-m', '--model', '--profile'])

function commandSession(agent: Agent, args: string) {
  const words = args.matchAll(/\S+/gu)
  let codexExec = false
  for (const [word] of words) {
    if (word === '--') break
    if (agent === 'codex') {
      if (!codexExec && word === 'exec') { codexExec = true; continue }
      if (codexExec && word === 'resume') {
        const id = words.next().value?.[0]
        return id && id.match(uuid)?.[0] === id ? id : undefined
      }
      if (!word.startsWith('-') || word === '-') break
      if (codexOptionsWithValue.has(word)) words.next()
      continue
    }
    const option = /^(?:--resume|--session-id)(?:=(.*))?$/u.exec(word)
    if (option || word === '-r') {
      const id = option?.[1] ?? words.next().value?.[0]
      return id && id.match(uuid)?.[0] === id ? id : undefined
    }
    if (!word.startsWith('-') || word === '-' || claudeFreeTextOptions.test(word)) break
    if (claudeOptionsWithValue.has(word) && words.next().value?.[0]?.startsWith('-')) break
  }
  return undefined
}

function executingToolShell(args: string) {
  // 交互式终端可长期挂着后台作业，只认用 -c（含 -lc）启动的命令。
  const command = /^(?:-\S+\s+)*?-[a-zA-Z]*c\s+(\S.*)$/u.exec(args)?.[1]
  if (!command) return false
  // 桌面版用这个脚本看管常驻的 Git 辅助进程。普通的 git 命令仍算工具执行。
  return !(/^exec\s+3<&0;\s*"\$@"\s*&\s*watcher=\$!/u.test(command)
    && /\s(?:\S*\/)?git\s+-c\s+protocol\.ext\.allow=never(?:\s|$)/u.test(command))
}

/** 登记已核对过进程启动时间，空闲时仍可关联会话和跳转终端。 */
function executingWorker(agent: Agent, args: string, registration?: string, toolChild = false) {
  if (registration === 'busy') return true
  if (registration === 'idle' || /^(?:auth|login|logout|agents|--version|--help)(?:\s|$)/u.test(args)) return false
  if (toolChild) return true
  if (agent === 'codex') {
    // Global options precede exec, including the monitor's -c overrides and sandbox flags.
    return /^(?:(?:-c|--config|-s|--sandbox|-a|--ask-for-approval|-C|--cd|-m|--model|--profile)\s+\S+\s+|--[\w-]+(?:=\S+)?\s+)*(?:exec|e|review)(?:\s|$)/u.test(args)
  }
  return /(?:^|\s)(?:-p|--print)(?:\s|=|$)/u.test(args)
}

function logIndex(logs: ReadonlyMap<string, Log>) {
  const byNative = new Map<string, string | null>()
  const byFile = new Map<string, { agent: Agent; id: string } | null>()
  for (const [path, log] of logs) {
    const agent = log.product === 'antigravity-cli' ? 'antigravity' : log.product
    const id = log.product + ':' + path
    byFile.set(log.path, byFile.has(log.path) ? null : { agent, id })
    const name = agent === 'antigravity' ? basename(dirname(dirname(dirname(path)))) : basename(path)
    const native = name.match(uuid)?.[0]?.toLowerCase()
    if (!native) continue
    if (agent === 'codex') {
      // A UUID can also exist in an unmonitored CODEX_HOME. Only its log or writer lock identifies the session.
      const lock = join(log.configRoot, 'thread-writer-locks', native + '.lock')
      byFile.set(lock, byFile.has(lock) ? null : { agent, id })
    } else {
      const key = agent + ':' + native
      byNative.set(key, byNative.has(key) ? null : id)
    }
  }
  return { byFile, byNative }
}

function processSession(agent: Agent, paths: readonly string[], native: string | undefined, index: ReturnType<typeof logIndex>) {
  const matches = new Set<string>()
  for (const path of paths) {
    const entry = index.byFile.get(path)
    if (entry?.agent === agent) matches.add(entry.id)
  }
  if (matches.size) return matches.size === 1 ? [...matches][0] : undefined
  return native ? index.byNative.get(agent + ':' + native.toLowerCase()) ?? undefined : undefined
}

export function terminalDevice(value: string) {
  const path = value.startsWith('/') ? value : '/dev/' + value
  return /^\/dev\/ttys\d+$/u.test(path) ? path : undefined
}

async function collectProcesses(logs: ReadonlyMap<string, Log>, run: Probe, registration: typeof claudeRegistration, cache: SampleCache) {
  const ps = (args: string[]) => run('/bin/ps', args, { timeout: 3000, maxBuffer: 2_000_000, env: { LC_ALL: 'C', TZ: 'UTC' } })
  const { stdout } = await ps(['-ww', '-x', '-o', 'pid=,ppid=,stat=,tty=,comm='])
  const executables = new Map<number, string>()
  const parents = new Map<number, number>()
  const ttys = new Set<number>()
  for (const line of stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/u.exec(line)
    if (!row || /^[TZ]/u.test(row[3]!)) continue
    executables.set(Number(row[1]), row[5]!)
    if (terminalDevice(row[4]!)) ttys.add(Number(row[1]))
    parents.set(Number(row[1]), Number(row[2]))
  }
  const rows = [...executables].map(([pid, path]) => pid + ' ' + path)
  const activePaths = new Set(executables.values())
  for (const path of cache.bundles.keys()) if (!activePaths.has(path)) cache.bundles.delete(path)
  const [codexGui, antigravityGui] = await Promise.all([
    verifiedGui(rows, /\/[^/]+\.app\/Contents\/MacOS\/(?:ChatGPT|Codex)$/u, 'com.openai.codex', run, cache.bundles),
    verifiedGui(rows, /\/[^/]+\.app\/Contents\/MacOS\/Antigravity$/u, 'com.google.antigravity', run, cache.bundles),
  ])
  const groups = classifyGenerationProcesses(rows, codexGui, antigravityGui)
  const workers = (Object.keys(groups) as Agent[]).flatMap(agent =>
    groups[agent].filter(item => item.kind !== 'desktop' && !/\.app\/Contents\/MacOS\/(?:Codex|Antigravity)$/u.test(executables.get(item.pid)!)).map(item => ({ agent, item })))
  const index = logIndex(logs)
  const lastFiles = cache.byFile
  const sameFiles = lastFiles?.size === index.byFile.size && [...index.byFile].every(([path, log]) =>
    lastFiles.has(path) && lastFiles.get(path)?.id === log?.id)
  cache.byFile = index.byFile
  const unresolved = new Map<number, { agent: Agent; item: GenerationProcesses[Agent][number]; started: string; native?: string }>()
  // 只查询助手直接启动且仍有子进程的命令解释器，和助手本身一起分批采样。
  const workerPids = new Set(workers.map(({ item }) => item.pid))
  const shells = new Map<number, number>()
  for (const shell of new Set(parents.values())) {
    const owner = parents.get(shell)
    if (!owner || !workerPids.has(owner)) continue
    if (['bash', 'sh', 'zsh', 'fish'].includes(basename(executables.get(shell)!))) shells.set(shell, owner)
  }
  const detailPids = [...workerPids, ...shells.keys()]
  const details = new Map<number, { started: string; command: string }>()
  for (let offset = 0; offset < detailPids.length; offset += detailBatchSize) {
    const pids = detailPids.slice(offset, offset + detailBatchSize).join(',')
    const detail = await ps(['-ww', '-p', pids, '-o', 'pid=,lstart=,command=']).catch(partialProcessRows)
    for (const line of (detail?.stdout ?? '').split('\n')) {
      const row = /^\s*(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/u.exec(line)
      if (row) details.set(Number(row[1]), { started: row[2]!.replace(/\s+/gu, ' '), command: row[3]! })
    }
  }
  const toolParents = new Set<number>()
  for (const [shell, owner] of shells) {
    const row = details.get(shell)
    if (row && executingToolShell(argumentsOf(row.command, executables.get(shell)!))) toolParents.add(owner)
  }
  const previous = cache.workers
  cache.workers = new Map()
  await Promise.all(workers.map(async ({ agent, item }) => {
    const row = details.get(item.pid)
    if (!row) return
    const args = argumentsOf(row.command, executables.get(item.pid)!)
    const registered = agent === 'claude' ? await registration(item.pid, row.started) : undefined
    if (executingWorker(agent, args, registered?.status, toolParents.has(item.pid))) item.busy = true
    if (ttys.has(item.pid)) item.terminal = true
    if (registered?.cwd !== undefined) item.cwd = registered.cwd
    if (registered?.name !== undefined) item.title = registered.name
    const native = registered?.nativeId ?? commandSession(agent, args)
    const known = processSession(agent, [], native, index)
    if ((registered && known) || (!item.busy && !item.terminal)) {
      if (known) item.sessionId = known
      return
    }
    const cached = previous.get(item.pid)
    if (cached?.started === row.started && Date.now() < cached.until && (!item.busy || cached.busy)
      && (cached.sessionId ? processSession(agent, cached.files, undefined, index) === cached.sessionId : sameFiles)) {
      cache.workers.set(item.pid, { ...cached, busy: !!item.busy })
      if (item.cwd === undefined && cached.cwd !== undefined) item.cwd = cached.cwd
      const id = cached.sessionId ?? processSession(agent, cached.files, native, index)
      if (id) item.sessionId = id
      return
    }
    unresolved.set(item.pid, { agent, item, started: row.started, ...(native && { native }) })
  }))
  if (unresolved.size) {
    const fds = await run('/usr/sbin/lsof', ['-nP', '-p', [...unresolved.keys()].join(','), '-Fpfaln'],
      { timeout: 1500, maxBuffer: 2_000_000 }).catch(partialProcessRows)
    const paths = new Map<number, string[]>()
    const directories = new Map<number, string>()
    let pid = 0, writes = false, locked = false, cwd = false
    for (const line of (fds?.stdout ?? '').split('\n')) {
      if (line.startsWith('p')) { pid = Number(line.slice(1)); paths.set(pid, []) }
      if (line.startsWith('f')) { writes = false; locked = false; cwd = line === 'fcwd' }
      if (line === 'aw' || line === 'au') writes = true
      if (/^l[rRwW]$/u.test(line)) locked = true
      if (cwd && line.startsWith('n/')) directories.set(pid, line.slice(1))
      if (line.startsWith('n/') && (writes || locked) && index.byFile.has(line.slice(1))) {
        paths.get(pid)?.push(line.slice(1))
      }
    }
    for (const { agent, item, started, native } of unresolved.values()) {
      const files = paths.get(item.pid)
      const cwd = directories.get(item.pid)
      if (item.cwd === undefined && cwd !== undefined) item.cwd = cwd
      if (files) {
        const mapped = processSession(agent, files, undefined, index)
        cache.workers.set(item.pid, { started, files, busy: !!item.busy, until: Date.now() + (mapped ? 30_000 : 3000),
          ...(mapped && { sessionId: mapped }), ...(cwd !== undefined && { cwd }) })
      }
      const id = processSession(agent, files ?? [], native, index)
      if (id) item.sessionId = id
    }
  }
  return groups
}

export async function sampleProcesses(logs: ReadonlyMap<string, Log>, run: Probe = execFileAsync, registration = claudeRegistration,
  cache: SampleCache = { bundles: new Map(), workers: new Map() }) {
  const controller = new AbortController()
  const deadline = Promise.withResolvers<null>()
  const timer = setTimeout(() => { deadline.resolve(null); controller.abort() }, 8000)
  // 本轮只写自己的缓存，超时后迟到的登记或句柄结果不能覆盖新采样。
  const nextCache = { ...cache, bundles: new Map(cache.bundles) }
  try {
    const sample = await Promise.race([deadline.promise, collectProcesses(logs, (file, args, options) => {
      controller.signal.throwIfAborted()
      return run(file, args, { ...options, killSignal: 'SIGKILL', signal: controller.signal })
    }, registration, nextCache)])
    if (sample) Object.assign(cache, nextCache)
    return sample
  } finally { clearTimeout(timer) }
}

export function createProcessPoller(run: Probe = execFileAsync, registration = claudeRegistration) {
  const cache: SampleCache = { bundles: new Map(), workers: new Map() }
  let processSnapshot: { until: number; counts: GenerationProcesses } | undefined
  let pendingProcesses: Promise<GenerationProcesses | null> | undefined
  return async (currentLogs: () => ReadonlyMap<string, Log> | undefined = () => undefined, refresh = false) => {
    const sample = !refresh && processSnapshot && processSnapshot.until > Date.now() ? processSnapshot.counts
      : await (pendingProcesses ??= sampleProcesses(currentLogs() ?? new Map(), run, registration, cache).catch(() => null)
        .then(counts => { processSnapshot = counts ? { counts, until: Date.now() + 3000 } : undefined; return counts })
        .finally(() => { pendingProcesses = undefined }))
    return visibleProcesses(sample, currentLogs())
  }
}
export const generationProcesses = createProcessPoller()

function visibleProcesses(sample: GenerationProcesses | null, logs: ReadonlyMap<string, Log> | undefined) {
  if (!sample) return null
  // A directory may have been removed during sampling or while the process cache was valid.
  const visible: GenerationProcesses = { codex: [], antigravity: [], claude: [] }
  for (const agent of Object.keys(visible) as Agent[]) {
    visible[agent] = sample[agent].map(item => {
      const { sessionId, ...process } = item
      return !sessionId || logs?.has(sessionId.slice(sessionId.indexOf(':') + 1)) ? item : process
    })
  }
  return visible
}
