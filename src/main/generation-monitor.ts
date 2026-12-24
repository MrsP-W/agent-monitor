import { createHash, hash as hashBytes, type Hash } from 'node:crypto'
import { matchesCodexHome, pinCodexHomeAsync, sameCodexHome, type CodexHomeGrant } from './codex-home-grant.ts'
import { subagentLogs } from './claude-subagents.ts'
import type { MonitorTray } from './monitor-tray.ts'
import { listCodexDirectory, openCodexLog } from './codex-session-tree.ts'
import { createDraft, ingestRecord, type LogDraft } from '../renderer/workbench/monitor/parse.ts'
import { samePrintDispatches } from '../shared/chat-decision.ts'
import { attentionRecord } from '../shared/native-decision.ts'
import { MAX_RECORD_BYTES } from '../renderer/workbench/monitor/tail.ts'
import assert from 'node:assert/strict'
import { watch, type BigIntStats } from 'node:fs'
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, relative, sep } from 'node:path'
import { completeUtf8Length, type LogSlice } from '../shared/log-slice.ts'

/** One JSONL log the page may tail. */
export interface ListedLog {
  /** Absolute path. */
  readonly path: string
  /** Product that owns the file. */
  readonly product: 'codex' | 'antigravity' | 'antigravity-cli' | 'claude'
}

const DENIED = [
  /(?:^|[/\\])auth\.json$/iu,
  /[/\\]cookies([/\\]|$)/iu,
  /[/\\]application support[/\\]/iu,
  /[/\\]archived_sessions[/\\]/iu,
  /thread_history/iu,
  /\.sqlite(-wal|-shm)?$/iu,
]

/**
 * Whether a path may be read for the monitor.
 * @param path - candidate absolute path.
 * @param roots - home and any configured Codex home.
 * @returns true when the path stays under a root and is not a secret.
 */
export function monitorPathAllowed(path: string, roots: readonly string[]): boolean {
  const resolved = normalize(path)
  if (DENIED.some(pattern => pattern.test(resolved))) return false
  return roots.some((root) => {
    const base = normalize(root)
    return resolved === base || resolved.startsWith(base.endsWith(sep) ? base : base + sep)
  })
}

/**
 * Codex home from the environment, then config.toml, then ~/.codex.
 * @param home - user home.
 * @param env - process environment.
 * @param configText - ~/.codex/config.toml text, when it exists.
 * @returns the directory that contains sessions/.
 */
export function codexHomeCandidates(home: string, env: NodeJS.ProcessEnv, configText: string | undefined): string[] {
  return candidateRoots(home, env, configuredHome(configText))
}

function configuredHome(configText?: string) {
  return /^\s*CODEX_HOME\s*=\s*"?([^"\n#]+)"?\s*$/mu.exec(configText ?? '')?.[1]?.trim()
}

function candidateRoots(home: string, env: NodeJS.ProcessEnv, configured?: string) {
  const xdg = env.XDG_CONFIG_HOME
  return [
    env.CODEX_HOME,
    configured,
    xdg !== undefined && xdg !== '' ? join(xdg, 'codex') : undefined,
    join(home, '.codex'),
    join(home, '.config', 'codex'),
  ].filter((dir): dir is string => dir !== undefined && dir !== '')
}

export function resolveCodexHome(home: string, env: NodeJS.ProcessEnv, configText: string | undefined): string {
  return codexHomeCandidates(home, env, configText)[0] ?? join(home, '.codex')
}

function dayStamp(date: Date): { year: string; month: string; day: string } {
  return {
    year: String(date.getFullYear()),
    month: String(date.getMonth() + 1).padStart(2, '0'),
    day: String(date.getDate()).padStart(2, '0'),
  }
}

export type SourceHealth = 'ok' | 'missing' | 'error'
type SourceName = 'codex' | 'antigravity' | 'claude'
type ScanProblems = Record<SourceName, boolean>
function scanFailure(error: unknown, problems: ScanProblems | undefined, source: SourceName): void {
  if (error === scanCancelled) throw error
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (problems && code !== 'ENOENT' && code !== 'ENOTDIR') problems[source] = true
}

export type { GenerationProcess, GenerationProcesses as GenerationProcessCounts } from '../shared/generation-process.ts'
export { classifyGenerationProcesses, generationProcesses, isGenerationGuiBundle } from './generation-processes.ts'

/** Canonical file and source-root pair granted by a discovery pass. */
export interface DiscoveredGenerationLog {
  readonly printDispatchTimes?: readonly number[]
  readonly path: string
  readonly root: string
  readonly dev: bigint
  readonly ino: bigint
  /** 文件内容代数，在一次发现结果的生命周期内保持不变。 */
  readonly rewrites?: { readonly count: number }
  readonly checkAccess?: () => void
  readonly mtimeNs?: bigint
  readonly grant?: CodexHomeGrant
  readonly size: number
  readonly mtime: number
  readonly created: number
  readonly stamp: string
}

export type GrantedGenerationLog = DiscoveredGenerationLog & {
  product: ListedLog['product']
  configRoot: string
  cursorRevision?: number
  digest?: Buffer
  verifyWindowGrowth?: (stamp: string, rewritten: boolean) => Promise<boolean>
  recordWindowSlice?: (offset: number, bytes: Buffer) => void
  latestVerification?: () => GrantedGenerationLog | undefined
  verification?: PrefixVerification
  grewPastListing?: true
  initialRecords?: { original: Map<number, string>; changed: Set<number>; cards: InitialCards }
  retry?: { stamp: string; at: number }
}

// 每次复核产生自己的改写行集合，同一份首扫证据与卡片结果跨版本共享。
interface InitialCards {
  readonly size: number
  readonly digest: Buffer
  keys?: Set<string>
  reading?: Promise<Set<string> | undefined>
  urgent?: true
  reportWaiting?: true
  retryAt?: number
}

const scanCancelled = new Error('日志目录或清单已失效')
const readChanges = new WeakMap<{ readonly count: number }, { truncated: boolean; rewritten?: true }>()

export function logIdentity(file: Pick<DiscoveredGenerationLog, 'dev' | 'ino' | 'rewrites'>) {
  return `${file.dev}:${file.ino}:${file.rewrites?.count ?? 0}`
}

export function sameLogAccess(file: GrantedGenerationLog | undefined, current: GrantedGenerationLog | undefined): boolean {
  return !!file && !!current && file.dev === current.dev && file.ino === current.ino &&
    file.configRoot === current.configRoot && file.checkAccess === current.checkAccess
}

function sameRevision(a: DiscoveredGenerationLog, b: DiscoveredGenerationLog): boolean {
  return a.stamp === b.stamp && a.dev === b.dev && a.ino === b.ino
}

async function inspectLog(path: string, root: string, listedRoot: string, grant?: CodexHomeGrant, checkAccess?: () => void) {
  checkAccess?.()
  const subpath = relative(listedRoot, path)
  const canonical = grant ? join(root, subpath) : await realpath(path)
  if (!monitorPathAllowed(canonical, [root])) return null
  const file = grant && await openCodexLog(grant, subpath, checkAccess)
  try {
    checkAccess?.()
    const info = file ? await file.stat() : await stat(canonical, { bigint: true })
    if (!info.isFile()) return null
    return { path: canonical, root, dev: info.dev, ino: info.ino, size: Number(info.size),
      mtimeNs: info.mtimeNs, mtime: Number(info.mtimeNs) / 1e6, created: Number(info.birthtimeNs) / 1e6,
      stamp: `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}` }
  } finally { await file?.close() }
}

const SCAN_CONCURRENCY = 12
const READ_BLOCK_BYTES = 256 * 1024
const SMALL_LOG_BYTES = 4 * 1024 * 1024
const CARD_BYTES_PER_SECOND = 8 * 1024 * 1024
const CARD_BATCH_FILES = 24
const EDGE_BYTES = 64 * 1024
const FULL_VERIFICATION_MS = 10_000
// 整份复核按读盘预算排期：每份日志平均每秒最多重读这么多字节，大文件的复核间隔随体积变长。
const FULL_VERIFICATION_BYTES_PER_SECOND = 1.5 * 1024 * 1024

interface PrefixVerification {
  hash: Hash
  edges: { head: Buffer; tail: Buffer }
  fullAt: number
  /** 下次整份复核的期限，在整份核验时按当时的体积定下，之后的增长不再往后推。 */
  auditAt: number
  pending: boolean
  slices: Map<string, DeliveredSlice>
}

interface DeliveredSlice {
  offset: number
  end: number
  digest: string
}

function needsAudit(file: GrantedGenerationLog): file is GrantedGenerationLog & { verification: PrefixVerification } {
  const state = file.verification
  return !!state && (state.pending || state.slices.size > 0)
}

function versionChanged(before?: GrantedGenerationLog, after?: GrantedGenerationLog) {
  return before?.stamp !== after?.stamp || before?.rewrites !== after?.rewrites || before?.cursorRevision !== after?.cursorRevision ||
    !samePrintDispatches(before?.printDispatchTimes, after?.printDispatchTimes)
}

/** 下次整份复核的时间：至少间隔 10 秒，大文件按读盘预算再往后排。 */
function auditDeadline(fullAt: number, size: number) {
  return fullAt + Math.max(FULL_VERIFICATION_MS, Math.ceil(size / FULL_VERIFICATION_BYTES_PER_SECOND * 1000))
}

function auditDue(file: GrantedGenerationLog) {
  const state = file.verification
  return state && needsAudit(file) && Date.now() >= state.auditAt
}

function needsVerification(file: DiscoveredGenerationLog, previous: GrantedGenerationLog) {
  return !previous.digest || auditDue(previous) || !sameRevision(file, previous) || (previous.rewrites && readChanges.has(previous.rewrites))
}

// 暂缓建立托盘基线时，保留首轮各行的摘要，区分同一偏移的改写与未改动的旧题。
class InitialRecordHashes {
  readonly records = new Map<number, string>()
  readonly changed = new Set<number>()
  private start = 0
  private offset = 0
  private partial: Hash | undefined

  constructor(private readonly original?: ReadonlyMap<number, string>) {}

  private finishLine(digest: string) {
    if (!this.original) this.records.set(this.start, digest)
    else if (this.original.get(this.start) !== digest) this.changed.add(this.start)
    this.start = this.offset
    this.partial = undefined
  }

  update(bytes: Buffer) {
    let from = 0
    while (from < bytes.length) {
      const newline = bytes.indexOf(10, from)
      const end = newline < 0 ? bytes.length : newline + 1
      const fragment = bytes.subarray(from, newline < 0 ? end : newline)
      this.offset += end - from
      if (!this.partial && newline >= 0) this.finishLine(hashBytes('sha256', fragment, 'base64'))
      else {
        const hash = this.partial ??= createHash('sha256')
        hash.update(fragment)
        if (newline >= 0) this.finishLine(hash.digest('base64'))
      }
      from = end
    }
  }

  finish() {
    if (this.partial) this.finishLine(this.partial.digest('base64'))
  }
}

type LogHandle = Awaited<ReturnType<typeof open | typeof openCodexLog>>

async function readRange(handle: LogHandle, buffer: Buffer, offset: number, end: number, checkAccess: () => void,
  consume: (bytes: Buffer, offset: number) => void, pace?: (bytes: number) => Promise<void>) {
  while (offset < end) {
    if (pace) await pace(Math.min(buffer.length, end - offset))
    checkAccess()
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset)
    checkAccess()
    if (!bytesRead) return false
    const bytes = buffer.subarray(0, bytesRead)
    consume(bytes, offset)
    offset += bytesRead
  }
  return true
}

function initialCardKeys(draft: LogDraft) {
  const keys = new Set<string>()
  const add = (id: string, at: number | null, content: unknown) => {
    const record = attentionRecord(id)
    if (!record) return
    const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex')
    keys.add(JSON.stringify([record.position, at, digest]))
  }
  const approvals = [...draft.pendingApprovals.values(), ...draft.asyncQuestions.values(), draft.claudeNextStep?.issue, draft.failure]
  for (const issue of approvals) if (issue) add(issue.id, issue.timeRecorded === false ? null : issue.at, issue.native?.questions ?? issue.label ?? '')
  if (draft.decision) add(draft.decision.id, draft.decision.at, draft.decision.text)
  return keys
}

// 先核对首扫前缀，再解析同一描述符的字节。第二遍也取摘要，防止两遍之间或解析途中发生改写。
async function readInitialCards(file: GrantedGenerationLog, cards: InitialCards, check: () => void, pace?: (bytes: number) => Promise<void>) {
  check()
  const handle = await openLogContent(file, check)
  try {
    check()
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino) throw scanCancelled
    if (info.size < BigInt(cards.size)) return new Set<string>()
    const buffer = Buffer.allocUnsafe(Math.min(READ_BLOCK_BYTES, cards.size))
    const hash = createHash('sha256')
    if (!await readRange(handle, buffer, 0, cards.size, check, bytes => hash.update(bytes), pace)) return
    if (!hash.digest().equals(cards.digest)) return new Set<string>()

    const draft = createDraft({ ...file, identity: '' })
    const parsed = createHash('sha256')
    let start = 0
    const fragments: Buffer[] = []
    const complete = await readRange(handle, buffer, 0, cards.size, check, (bytes, offset) => {
      parsed.update(bytes)
      let from = 0
      while (from < bytes.length) {
        const newline = bytes.indexOf(10, from)
        const end = newline < 0 ? bytes.length : newline
        const fragment = bytes.subarray(from, end)
        const done = newline >= 0 || offset + end === cards.size
        const length = offset + end - start
        const whole = newline >= 0 && offset + from === start
        if (!whole && length <= MAX_RECORD_BYTES) fragments.push(Buffer.from(fragment))
        if (done) {
          if ((whole || fragments.length) && length <= MAX_RECORD_BYTES) {
            ingestRecord(draft, (whole ? fragment : Buffer.concat(fragments)).toString(), 0, start, false)
          }
          fragments.length = 0
          start = offset + end + 1
        }
        from = end + 1
      }
    }, pace)
    if (complete) return parsed.digest().equals(cards.digest) ? initialCardKeys(draft) : new Set<string>()
  } finally { await handle.close() }
}

function openLogContent(file: GrantedGenerationLog, check: () => void) {
  return file.grant ? openCodexLog(file.grant, relative(file.grant.sessions, file.path), check) : open(file.path, 'r')
}

// 只将与首尾区间重叠的字节送入摘要，分块边界和两个区间是否重叠都不影响结果。
function edgeHashes(size: number) {
  const head = createHash('sha256')
  const tail = createHash('sha256')
  return {
    update(bytes: Buffer, offset: number) {
      if (offset < EDGE_BYTES) head.update(bytes.subarray(0, EDGE_BYTES - offset))
      const start = Math.max(0, size - EDGE_BYTES - offset)
      if (start < bytes.length) tail.update(bytes.subarray(start))
    },
    digest: () => ({ head: head.digest(), tail: tail.digest() }),
  }
}

async function matchEdges(handle: LogHandle, buffer: Buffer, size: number, expected: PrefixVerification['edges'],
  checkAccess: () => void, observe?: (bytes: Buffer, offset: number) => void) {
  const edges = edgeHashes(size)
  const update = (bytes: Buffer, offset: number) => {
    edges.update(bytes, offset)
    observe?.(bytes, offset)
  }
  const headEnd = Math.min(size, EDGE_BYTES)
  if (!await readRange(handle, buffer, 0, headEnd, checkAccess, update) ||
    !await readRange(handle, buffer, Math.max(headEnd, size - EDGE_BYTES), size, checkAccess, update)) return false
  const actual = edges.digest()
  return expected.head.equals(actual.head) && expected.tail.equals(actual.tail)
}

// 清单分片可以重叠、跨读取块或多次交付。在同一遍全文读取中核对所有已交付的摘要。
function sliceVerifier(slices: Map<string, DeliveredSlice>) {
  const ranges = Array.from(slices, ([key, slice]) => ({ key, ...slice, hash: createHash('sha256') }))
    .sort((a, b) => a.offset - b.offset)
  let first = 0
  return {
    update(bytes: Buffer, offset: number) {
      const end = offset + bytes.length
      for (let i = first; i < ranges.length; i++) {
        const range = ranges[i]!
        if (range.offset >= end) break
        if (range.end > offset) range.hash.update(bytes.subarray(Math.max(0, range.offset - offset), Math.min(bytes.length, range.end - offset)))
      }
      while (first < ranges.length && ranges[first]!.end <= end) first++
    },
    matches: () => ranges.every(range => range.hash.digest('base64') === range.digest),
    accept() { for (const { key } of ranges) slices.delete(key) },
  }
}

async function contentGeneration(file: GrantedGenerationLog, previous: GrantedGenerationLog | undefined, recordBaseline: boolean, forceFull: boolean, checkAccess: () => void) {
  checkAccess()
  const generation = previous?.rewrites ?? { count: 0 }
  const change = readChanges.get(generation)
  const handle = await openLogContent(file, checkAccess)
  try {
    checkAccess()
    const before = await handle.stat({ bigint: true })
    const listedSize = BigInt(file.size)
    if (!before.isFile() || before.dev !== file.dev || before.ino !== file.ino ||
      before.size < listedSize || (before.size === listedSize && `${before.size}:${before.mtimeNs}:${before.ctimeNs}:${before.mode}` !== file.stamp)) return
    const started = Date.now()
    const baseline = previous?.initialRecords
    const buffer = Buffer.allocUnsafe(Math.min(file.size, READ_BLOCK_BYTES))
    const prior = previous?.verification
    let replaced = change?.truncated === true || change?.rewritten === true || (!!previous?.digest && file.size < previous.size)
    let edges = edgeHashes(file.size)
    let incremental = false
    if (!forceFull && !baseline && !replaced && !change && prior && previous && file.size > SMALL_LOG_BYTES && file.size > previous.size &&
      started < prior.auditAt) {
      incremental = await matchEdges(handle, buffer, previous.size, prior.edges, checkAccess, edges.update)
      if (!incremental) {
        replaced = true
        edges = edgeHashes(file.size)
      }
    }
    const records = baseline || (recordBaseline && !previous?.digest)
      ? new InitialRecordHashes(baseline?.original) : undefined
    const hash = incremental ? prior!.hash.copy() : createHash('sha256')
    const slices = prior?.slices ?? new Map<string, DeliveredSlice>()
    const delivered = !incremental && slices.size ? sliceVerifier(slices) : undefined
    const observe = (bytes: Buffer, offset: number) => {
      hash.update(bytes)
      edges.update(bytes, offset)
      records?.update(bytes)
      delivered?.update(bytes, offset)
    }
    let offset = 0
    if (previous?.digest && !replaced) {
      if (!incremental) {
        if (!await readRange(handle, buffer, 0, previous.size, checkAccess, observe)) return
        replaced = !hash.copy().digest().equals(previous.digest)
      }
      offset = previous.size
    }
    if (!await readRange(handle, buffer, offset, file.size, checkAccess, observe)) return
    const digest = hash.copy().digest()
    const verifiedEdges = edges.digest()
    checkAccess()
    const after = await handle.stat({ bigint: true })
    const unstable = (a: typeof before, b: typeof before) =>
      b.size < a.size || (b.size === a.size && (a.mtimeNs !== b.mtimeNs || a.ctimeNs !== b.ctimeNs))
    if (unstable(before, after)) return
    if (after.size > before.size) {
      if (file.size > SMALL_LOG_BYTES && previous?.digest && !baseline) {
        if (!await matchEdges(handle, buffer, file.size, verifiedEdges, checkAccess)) return
      } else {
        const confirm = createHash('sha256')
        if (!await readRange(handle, buffer, 0, file.size, checkAccess, bytes => confirm.update(bytes)) || !confirm.digest().equals(digest)) return
      }
      checkAccess()
      if (unstable(after, await handle.stat({ bigint: true }))) return
    }
    checkAccess()
    if (change && change === readChanges.get(generation)) readChanges.delete(generation)
    const sliceMismatch = delivered?.matches() === false
    replaced ||= sliceMismatch
    if (!replaced) delivered?.accept()
    const verification = { hash, edges: verifiedEdges, fullAt: incremental ? prior!.fullAt : started,
      auditAt: incremental ? prior!.auditAt : auditDeadline(started, file.size),
      pending: incremental || (after.size > BigInt(SMALL_LOG_BYTES) && after.size > listedSize),
      slices: replaced ? new Map<string, DeliveredSlice>() : slices }
    // 补验时清单可能已包含追加部分，仍按改写后增长重置游标。
    const delayedGrowth = previous && file.size === previous.size && (sliceMismatch || change?.rewritten || (prior?.pending && sameRevision(file, previous)))
    const resync = replaced && previous && !change?.truncated && (file.size > previous.size || delayedGrowth)
    const cursorRevision = (previous?.cursorRevision ?? 0) + Number(!!resync || sliceMismatch)
    records?.finish()
    const initialRecords = records ? { original: baseline?.original ?? records.records,
      changed: records.changed, cards: baseline?.cards ?? { size: file.size, digest } } : baseline
    return { sliceMismatch, log: { ...file, rewrites: replaced ? { count: generation.count + (resync ? 0 : 1) } : generation,
      ...(cursorRevision && { cursorRevision }), digest, verification, ...(after.size > listedSize && { grewPastListing: true as const }),
      ...(initialRecords && (!baseline || previous?.initialRecords === baseline) && { initialRecords }) } }
  } finally { await handle.close() }
}

interface ConfigCache {
  entry?: { stamp: string; configured: Promise<string | undefined> }
}

async function logRoots(env: NodeJS.ProcessEnv, home: string, problems?: ScanProblems, extraHomes?: readonly CodexHomeGrant[],
  autoHomes = new Map<string, CodexHomeGrant>(), cache: ConfigCache = {}, checkAccess?: () => void) {
  checkAccess?.()
  const path = join(home, '.codex', 'config.toml')
  let configured: string | undefined
  try {
    const info = await stat(path, { bigint: true })
    const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(':')
    if (cache.entry?.stamp !== stamp) cache.entry = { stamp, configured: readFile(path, 'utf8').then(configuredHome) }
    configured = await cache.entry.configured
  } catch (error) {
    delete cache.entry
    scanFailure(error, problems, 'codex')
  }
  const candidates = candidateRoots(home, env, configured)
  const grants = new Map<string, CodexHomeGrant>()
  if (extraHomes) {
    for (const grant of extraHomes) grants.set(join(grant.path, 'sessions'), grant)
  } else {
    for (const path of candidates.slice(1)) {
      try {
        const grant = autoHomes.get(path) ?? await pinCodexHomeAsync(path, checkAccess)
        checkAccess?.()
        autoHomes.set(path, grant)
        grants.set(join(path, 'sessions'), grant)
      } catch { checkAccess?.() }
    }
  }
  const primary = join(candidates[0]!, 'sessions')
  const paths = {
    codex: [...new Set([primary, ...grants.keys()])],
    antigravity: [join(home, '.gemini', 'antigravity', 'brain')],
    'antigravity-cli': [join(home, '.gemini', 'antigravity-cli', 'brain')],
    claude: [join(home, '.claude', 'projects')],
  }
  async function resolve(path: string, product: ListedLog['product']) {
    checkAccess?.()
    const grant = product === 'codex' ? grants.get(path) : undefined
    if (grant) return await matchesCodexHome(grant, checkAccess) ? { root: grant.sessions, configRoot: grant.path, grant } : undefined
    const root = await realpath(path)
    checkAccess?.()
    return { root, configRoot: await realpath(dirname(path)) }
  }
  return { paths, resolve }
}

interface DirectoryWatcher {
  on(event: 'error' | 'close', listener: () => void): void
  close(): void
}
type WatchRoot = (root: string, change: (event: string, name: string | null) => void) => DirectoryWatcher
const watchRoot: WatchRoot = (root, change) => watch(root, { persistent: false, recursive: true }, change)

// A periodic reconciliation also catches silently lost events and changes through symlink aliases.
const RECONCILE_MS = 60_000
const POLL_MS = 1500
// For logs created and written within the same poll, keep the newest startup candidates warm.
const INITIAL_RECENT_FILES = 3
const PRINT_HEAD_BYTES = 32 * 1024
export const PRINT_FLUSH_MS = 10_000
const PRINT_TAIL_BYTES = 16 * 1024
const PRINT_LOG_NAME = /^cli-\d{8}_\d{6}\.log$/u
type PrintDispatch = { session: string; at: number }
function printDispatch(name: string, text: string): PrintDispatch | undefined {
  const row = /^I(\d\d)(\d\d) (\d\d:\d\d:\d\d\.\d+)[ \t]+\d+ session\.go:\d+\] Print mode: conversation=([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}), sending message\r?$/imu.exec(text)
  if (!row) return
  // 文件名记启动年份，跨年运行的发送记录可能在次年。
  const year = Number(name.slice(4, 8)) + Number(row[1]! < name.slice(8, 10))
  const at = Date.parse(`${year}-${row[1]}-${row[2]}T${row[3]}`)
  if (Number.isFinite(at)) return { session: row[4]!.toLowerCase(), at }
}

/**
 * 同一秒启动的两个后台任务会写同一个日志文件，后写的盖掉先写的发送记录，只有退出时的结束行还在。
 * 按启动时刻补记一次，只认领随后 10 秒内的第一条提问，之后用户接手问的不算。
 */
function printExits(name: string, text: string): PrintDispatch[] {
  const started = Date.parse(`${name.slice(4, 8)}-${name.slice(8, 10)}-${name.slice(10, 12)}T${name.slice(13, 15)}:${name.slice(15, 17)}:${name.slice(17, 19)}`)
  if (!Number.isFinite(started)) return []
  return [...text.matchAll(/\] Stream goroutine exited for ([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}),/giu)]
    .map(row => ({ session: row[1]!.toLowerCase(), at: started }))
}

class LogDirectory {
  private readonly printLogs = new Map<string, { stamp: string; checkAt: number; mtime: number; print: boolean; waiting: boolean; sent?: string }>()
  private readonly dispatches = new Map<string, readonly number[]>()
  private hasTranscripts = false
  pendingPrintUntil = 0
  private readonly names = new Map<string, Promise<string[]>>()
  private readonly metadata = new Map<string, ReturnType<typeof inspectLog>>()
  private readonly historicalDays = new Set<string>()
  private readonly deniedUntil = new Map<string, number>()
  private closed = false
  readonly checkOpen = () => { if (this.closed) throw scanCancelled }
  private readonly inactiveRollouts = new Set<string>()
  private watcher: DirectoryWatcher | undefined
  private registrationPending = false
  private retryAt = 0
  private reconcileAt = 0
  private revision = 0
  private snapshot: { files: Map<string, DiscoveredGenerationLog>; failed: string[]; expires: number } | undefined

  constructor(readonly path: string, readonly canonical: string, readonly identity: string, readonly grant?: CodexHomeGrant) {}

  private invalidate(): void {
    this.revision++
    this.snapshot = undefined
  }

  private clear(): void {
    this.invalidate()
    this.names.clear()
    this.metadata.clear()
    this.historicalDays.clear()
    this.inactiveRollouts.clear()
  }

  prepare(now: number, wake: ((reason: 'change' | 'registration', path?: string) => void) | undefined, subscribe: WatchRoot, watchPrintLogs: boolean): void {
    if (now >= this.reconcileAt) {
      this.clear()
      this.reconcileAt = now + RECONCILE_MS
    } else if (!this.watcher) {
      // The fallback polls all listed sessions. Inactive Codex history is reconsidered each minute.
      this.invalidate()
      for (const path of this.names.keys()) if (!this.historicalDays.has(path)) this.names.delete(path)
      for (const path of this.metadata.keys()) if (!this.inactiveRollouts.has(path)) this.metadata.delete(path)
    }
    if (!wake || this.watcher || now < this.retryAt) return
    try {
      // 转录和命令行日志是兄弟目录。监听共同父目录也能收到首次创建 log/ 的事件。
      const transcriptDir = basename(this.canonical)
      const watcher = subscribe(watchPrintLogs ? dirname(this.canonical) : this.canonical, (event, name) => {
        if (this.closed) return
        if (watchPrintLogs && name) {
          if (name === 'log' || name.startsWith('log' + sep)) {
            const entry = basename(name)
            if (name !== 'log' && !PRINT_LOG_NAME.test(entry)) return
            const cached = this.printLogs.get(entry)
            if (event === 'change' && cached?.checkAt === Infinity) return
            if (cached && cached.checkAt !== Infinity) cached.checkAt = 0
            wake('change', this.path)
            return
          }
          if (name === transcriptDir) name = null
          else if (name.startsWith(transcriptDir + sep)) name = name.slice(transcriptDir.length + 1)
          else return
        }
        if (!name) this.clear()
        else {
          this.invalidate()
          const path = join(this.path, name)
          // A rename can change membership at several levels in the same event.
          if (event !== 'change' || !this.metadata.has(path)) {
            for (const dir of this.names.keys()) {
              if (dir === path || dir.startsWith(path + sep) || path.startsWith(dir + sep)) this.names.delete(dir)
            }
            for (const file of this.metadata.keys()) if (file.startsWith(path + sep)) this.metadata.delete(file)
          }
          this.metadata.delete(path)
        }
        wake('change', name ? join(this.path, name) : this.path)
      })
      this.watcher = watcher
      this.registrationPending = true
      wake('registration')
      const lost = () => {
        if (this.watcher !== watcher) return
        this.watcher = undefined
        this.registrationPending = false
        this.retryAt = Date.now() + POLL_MS
        this.invalidate()
        watcher.close()
      }
      watcher.on('error', lost)
      watcher.on('close', lost)
    } catch {
      this.retryAt = now + POLL_MS
    }
  }

  reconcileRegistration(): boolean {
    if (!this.registrationPending) return false
    this.registrationPending = false
    this.clear()
    return true
  }

  close(): void {
    this.closed = true
    this.deniedUntil.clear()
    const watcher = this.watcher
    this.watcher = undefined
    watcher?.close()
    this.clear()
  }

  private async entries(dir: string, checkAccess: () => void): Promise<string[]> {
    checkAccess()
    let pending = this.names.get(dir)
    if (!pending) {
      pending = this.grant ? listCodexDirectory(this.grant, relative(this.path, dir), checkAccess) : readdir(dir)
      this.names.set(dir, pending)
    }
    try {
      const entries = await pending
      checkAccess()
      return entries
    } catch (error) {
      if (error === scanCancelled && this.names.get(dir) === pending) this.names.delete(dir)
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return []
      throw error
    }
  }

  /** 命令行运行日志记录发送时的入口和会话号，只把发起时间随会话清单交给窗口。 */
  private async refreshPrintDispatches(now: number, checkAccess: () => void, beforeNotice: boolean) {
    const dir = join(dirname(this.canonical), 'log')
    if (await realpath(dir).catch(() => null) !== dir) return
    const entries = await readdir(dir).catch(() => undefined)
    if (!entries) return
    const names = entries.filter(name => PRINT_LOG_NAME.test(name))
    const existing = new Set(names)
    for (const name of this.printLogs.keys()) if (!existing.has(name)) this.printLogs.delete(name)
    const lookup = async (name: string) => {
      const cached = this.printLogs.get(name)
      if (cached && (cached.checkAt === Infinity || (!beforeNotice && now < cached.checkAt))) return
      const path = join(dir, name)
      const file = await inspectLog(path, dir, dir, undefined, checkAccess).catch(() => null)
      if (!file || file.path !== path) return
      let checkAt = file.mtime < now - RECONCILE_MS ? now + RECONCILE_MS : now
      let { stamp } = file
      let { print = false, waiting = true, sent } = cached ?? {}
      if (file.stamp !== cached?.stamp) {
        const head = await readGenerationSlice(path, 0, PRINT_HEAD_BYTES, [dir], file, undefined, undefined, checkAccess)
          .catch(() => null)
        if (!head) return
        const text = Buffer.from(head.data).toString()
        const dispatch = printDispatch(name, text)
        print ||= text.includes('] Print mode: starting ')
        sent = dispatch?.session ?? sent
        const tail = !print ? undefined : file.size <= PRINT_HEAD_BYTES ? text
          : await readGenerationSlice(path, Math.max(0, file.size - PRINT_TAIL_BYTES), PRINT_TAIL_BYTES, [dir], file, undefined, undefined, checkAccess)
            .then(slice => slice ? Buffer.from(slice.data).toString() : undefined, () => undefined)
        // 结尾没读到时不记版本，下一轮重读。
        if (print && tail === undefined) stamp = ''
        const exits = tail === undefined ? [] : printExits(name, tail).filter(exit => exit.session !== sent)
        for (const found of dispatch ? [dispatch, ...exits] : exits) {
          const times = this.dispatches.get(found.session) ?? []
          if (!times.includes(found.at)) {
            this.dispatches.set(found.session, [...times, found.at].sort((a, b) => a - b))
            this.invalidate()
          }
        }
        waiting = !dispatch && file.size < PRINT_HEAD_BYTES
      }
      // 后台任务的日志要跟到退出，才看得到结束行。一天没动过的不再看。
      if (stamp && !waiting && (!print || file.mtime < now - 86_400_000)) checkAt = Infinity
      this.printLogs.set(name, { stamp, checkAt, mtime: file.mtime, print, waiting, ...(sent && { sent }) })
    }
    for (let i = 0; i < names.length; i += SCAN_CONCURRENCY) {
      checkAccess()
      await Promise.all(names.slice(i, i + SCAN_CONCURRENCY).map(lookup))
    }
    this.pendingPrintUntil = 0
    for (const log of this.printLogs.values()) {
      if (log.waiting) this.pendingPrintUntil = Math.max(this.pendingPrintUntil, log.mtime + PRINT_FLUSH_MS)
    }
  }

  async scan(product: ListedLog['product'], now: Date, problems: ScanProblems, active: ReadonlySet<string>, failedInspections: Set<string>,
    checkHomes: () => void, inactive?: Map<string, DiscoveredGenerationLog>, beforeNotice = false) {
    const checkAccess = () => { this.checkOpen(); checkHomes() }
    const time = now.getTime()
    const inspect = (path: string) => {
      if ((this.deniedUntil.get(path) ?? 0) > time) return Promise.resolve(null)
      this.deniedUntil.delete(path)
      const pending = inspectLog(path, this.canonical, this.path, this.grant, checkAccess).catch(error => {
        try { checkAccess() } catch (cancelled) {
          if (this.metadata.get(path) === pending) this.metadata.delete(path)
          throw cancelled
        }
        if (this.grant && ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) this.deniedUntil.set(path, time + POLL_MS)
        return null
      })
      return pending
    }
    checkAccess()
    for (const path of active) {
      checkAccess()
      const cached = this.metadata.get(path)
      if (!cached) continue
      const current = inspect(path)
      this.metadata.set(path, current)
      const [before, after] = await Promise.all([cached, current])
      if (!before || !after || !sameRevision(before, after)) this.invalidate()
    }
    checkAccess()
    // 首轮先列出转录。之后即使命中转录快照，也核对新日志和仍在补写的文件头。
    if (this.hasTranscripts) await this.refreshPrintDispatches(time, checkAccess, beforeNotice)
    checkAccess()
    if (this.snapshot && time < this.snapshot.expires) {
      for (const id of this.snapshot.failed) failedInspections.add(id)
      return this.snapshot.files
    }
    let cacheable = true
    for (const [path, until] of this.deniedUntil) if (time >= until) this.deniedUntil.delete(path)
    const revision = this.revision
    let expires = Infinity
    const files = new Map<string, DiscoveredGenerationLog>()
    const source = product === 'antigravity-cli' ? 'antigravity' : product
    const names = async (dir: string) => {
      try { return await this.entries(dir, checkAccess) }
      catch (error) { checkAccess(); scanFailure(error, problems, source); return [] }
    }
    const inspections: (() => Promise<void>)[] = []
    const add = (dir: string, name: string, since = -Infinity, printDispatchTimes?: readonly number[]) => inspections.push(async () => {
      const path = join(dir, name)
      let pending = this.metadata.get(path)
      if (!pending) {
        // 同一目录只缓存通过路径检查的条目。失效后重新检查，实际文件仍由 inspectLog 核实。
        if (!monitorPathAllowed(path, [this.path])) return
        pending = inspect(path)
        this.metadata.set(path, pending)
      }
      const file = await pending
      checkAccess()
      if (!file) {
        failedInspections.add(product + ':' + path)
        const until = this.deniedUntil.get(path)
        if (until) expires = Math.min(expires, until)
        else cacheable = false
        this.metadata.delete(path)
      } else if (file.mtime >= since) {
        this.inactiveRollouts.delete(path)
        files.set(path, printDispatchTimes === undefined ? file : { ...file, printDispatchTimes })
        if (since !== -Infinity) {
          this.historicalDays.delete(dir)
          expires = Math.min(expires, file.mtime + 86_400_001)
        }
      } else { this.inactiveRollouts.add(path); inactive?.set(path, file) }
    })
    const top = await names(this.path)
    if (product === 'codex') {
      const midnight = new Date(now)
      expires = midnight.setHours(24, 0, 0, 0)
      const dayPath = (date: Date) => {
        const { year, month, day } = dayStamp(date)
        return join(this.path, year, month, day)
      }
      const yesterday = new Date(now)
      yesterday.setDate(yesterday.getDate() - 1)
      const recent = new Set([dayPath(now), dayPath(yesterday)])
      for (const year of top.filter(name => /^20\d\d$/u.test(name))) {
        checkAccess()
        const yearDir = join(this.path, year)
        for (const month of (await names(yearDir)).filter(name => /^(0[1-9]|1[0-2])$/u.test(name))) {
          checkAccess()
          const monthDir = join(yearDir, month)
          for (const day of (await names(monthDir)).filter(name => /^(0[1-9]|[12]\d|3[01])$/u.test(name))) {
            checkAccess()
            const dir = join(monthDir, day)
            if (recent.has(dir)) this.historicalDays.delete(dir)
            else this.historicalDays.add(dir)
            const since = recent.has(dir) ? -Infinity : now.getTime() - 86_400_000
            for (const name of await names(dir)) if (/^rollout-.*\.jsonl$/u.test(name)) add(dir, name, since)
          }
        }
      }
    } else if (product === 'claude') {
      for (const project of top) {
        checkAccess()
        const dir = join(this.path, project)
        for (const name of await names(dir)) {
          if (name.endsWith('.jsonl')) add(dir, name)
          if (!/^[0-9a-f-]{36}$/iu.test(name)) continue
          for (const agent of await subagentLogs(join(dir, name), names)) add(agent.dir, agent.name)
        }
      }
    } else {
      for (const session of top) {
        checkAccess()
        const dir = join(this.path, session, '.system_generated', 'logs')
        const entries = await names(dir)
        const name = ['transcript_full.jsonl', 'transcript.jsonl'].find(candidate => entries.includes(candidate))
        if (name) add(dir, name, -Infinity, this.dispatches.get(session.toLowerCase()))
      }
    }
    for (let i = 0; i < inspections.length; i += SCAN_CONCURRENCY) {
      checkAccess()
      await Promise.all(inspections.slice(i, i + SCAN_CONCURRENCY).map(inspect => inspect()))
    }
    checkAccess()
    if (product.startsWith('antigravity')) this.hasTranscripts = files.size > 0
    if (problems[source]) this.clear()
    else if (cacheable && revision === this.revision) this.snapshot = { files, failed: [...failedInspections], expires }
    return files
  }
}

function listedFiles(files: ReadonlyMap<string, GrantedGenerationLog>) {
  return Array.from(files, ([path, file]) => ({
    path, product: file.product, identity: logIdentity(file), size: file.size, stamp: file.stamp,
    ...(file.printDispatchTimes !== undefined && { printDispatchTimes: file.printDispatchTimes }),
    ...(file.cursorRevision && { cursorRevision: file.cursorRevision }),
  }))
}

function sessionPaths(sessionIds: unknown) {
  const active = new Set<string>()
  if (Array.isArray(sessionIds)) for (const id of sessionIds) {
    if (typeof id !== 'string') continue
    const separator = id.indexOf(':')
    const path = id.slice(separator + 1)
    if (separator > 0) active.add(path)
  }
  return active
}

/** Directory listings and read grants belong to one host and are released when its window or application closes. */
export class GenerationMonitor {
  private readonly directories = new Map<string, LogDirectory>()
  windowListing: {
    logs: ReadonlyMap<string, GrantedGenerationLog>
    ids: string[]
    health: Record<SourceName, SourceHealth>
    failed: ReadonlySet<string>
  } | undefined
  private readonly dirtyWindowLogs = new Set<string>()
  private windowLogs = new Map<string, GrantedGenerationLog>()
  private unverified = new Map<string, GrantedGenerationLog>()
  private readonly activeUntil = new Map<string, number>()
  private pending: { result: ReturnType<GenerationMonitor['scan']>; active: Set<string>; forceFull: boolean } | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private backgroundPoll: ReturnType<typeof setTimeout> | undefined
  private readonly auditDeadlines = new Map<string, number>()
  private auditTimer: ReturnType<typeof setTimeout> | undefined
  private nextAudit = Infinity
  private cardTimer: ReturnType<typeof setTimeout> | undefined
  private parsingCards = false
  private auditing = false
  private notifiedVersion = false
  private closed = false
  private homesRevision = 0
  private changed = false
  discovered = new Map<string, GrantedGenerationLog>()
  failedInspections = new Set<string>()
  health: Record<SourceName, SourceHealth> | null = null

  private readonly config: ConfigCache = {}
  unreadableLogs: (ListedLog & { size: number; identity: string })[] = []
  private readonly autoHomes = new Map<string, CodexHomeGrant>()
  private unavailableHomes = new Set<string>()
  /** 设置里会写「有目录需要重新选择」的那些：授权对不上的，和外接盘拔掉等暂时读不到的。 */
  private awayHomes = new Set<string>()

  constructor(private readonly onChange?: (revoked?: readonly string[]) => void, private readonly env = process.env, private readonly home = homedir(),
    private readonly subscribe: WatchRoot = watchRoot, private extraHomes?: readonly CodexHomeGrant[],
    private readonly visible = () => true, private readonly baseline?: Pick<MonitorTray, 'needsBaseline' | 'awaitingBaseline' | 'observeLogs' | 'observeFailed'>) {}

  setExtraHomes(homes: readonly CodexHomeGrant[]): void {
    this.homesRevision++
    for (const old of this.extraHomes ?? this.autoHomes.values()) {
      if (homes.some(home => home.volume === old.volume && sameCodexHome(home, old))) continue
      const root = join(old.path, 'sessions')
      this.directories.get(root)?.close()
      this.directories.delete(root)
      this.unavailableHomes.delete(old.path)
      this.awayHomes.delete(old.path)
      for (const cache of [this.discovered, this.unverified, this.windowLogs]) for (const [path, log] of cache) {
        if (log.grant?.path !== old.path) continue
        cache.delete(path)
        this.auditDeadlines.delete(path)
        this.activeUntil.delete(path)
      }
      this.unreadableLogs = this.unreadableLogs.filter(log => !log.path.startsWith(root + sep))
      for (const id of this.failedInspections) if (id.startsWith('codex:' + root + sep)) this.failedInspections.delete(id)
    }
    this.extraHomes = homes
    this.armAudit()
  }

  initialRecordChanged = (id: string, offset: number, card: string) => {
    const path = id.slice(id.indexOf(':') + 1)
    const file = this.windowLogs.get(path)
    const records = file?.initialRecords
    if (!file || !records?.changed.has(offset)) return false
    if (records.cards.keys) return !records.cards.keys.has(card)
    return this.loadInitialCards(path, file, records.cards).then(keys => {
      if (keys) return !keys.has(card)
      records.cards.reportWaiting = true
      return undefined
    })
  }

  private loadInitialCards(path: string, file: GrantedGenerationLog, cards: InitialCards, pace?: (bytes: number) => Promise<void>) {
    if (!pace) cards.urgent = true
    if (!cards.reading) {
      const check = () => {
        file.checkAccess?.()
        if (this.closed || this.discovered.get(path)?.initialRecords?.cards !== cards) throw scanCancelled
      }
      cards.reading = readInitialCards(file, cards, check, pace && (bytes => cards.urgent ? Promise.resolve() : pace(bytes)))
        .then(keys => {
          check()
          if (keys) {
            cards.keys = keys
            if (cards.reportWaiting && !cards.urgent) this.notifyVersionChange()
            delete cards.reportWaiting
          }
          return keys
        }).catch(() => undefined).finally(() => {
          if (!cards.keys) cards.retryAt = Date.now() + POLL_MS
          delete cards.reading
          delete cards.urgent
        })
    }
    return cards.reading
  }

  private scheduleInitialCards(interval = 250) {
    if (!this.baseline || this.closed || this.parsingCards || this.cardTimer) return
    let next = Infinity
    for (const file of this.discovered.values()) {
      const cards = file.initialRecords?.cards
      if (cards && !cards.keys) next = Math.min(next, cards.retryAt ?? 0)
    }
    if (next === Infinity) return
    this.cardTimer = setTimeout(() => {
      this.cardTimer = undefined
      this.parsingCards = true
      let pause = 250
      void this.parseInitialCardBatch().catch(() => { pause = POLL_MS }).finally(() => {
        this.parsingCards = false
        this.scheduleInitialCards(pause)
      })
    }, Math.max(interval, next - Date.now()))
  }

  private async parseInitialCardBatch() {
    let bytes = 0, count = 0
    let nextRead = performance.now()
    const pace = async (size: number) => {
      bytes += size
      const now = performance.now()
      nextRead = Math.max(now, nextRead) + size / CARD_BYTES_PER_SECOND * 1000
      if (nextRead - now >= 125) await delay(nextRead - now)
    }
    // 失败的日志排在尚未尝试的日志之后，已随托盘报告释放的基线直接跳过。
    const files = [...this.discovered].sort((a, b) => (a[1].initialRecords?.cards.retryAt ?? 0) - (b[1].initialRecords?.cards.retryAt ?? 0))
    for (const [path, file] of files) {
      if (this.closed) return
      const cards = file.initialRecords?.cards
      if (!cards || cards.keys || (cards.retryAt ?? 0) > Date.now()) continue
      await this.loadInitialCards(path, file, cards, pace)
      if (++count >= CARD_BATCH_FILES || bytes >= CARD_BYTES_PER_SECOND) break
    }
  }

  releaseInitialRecords(pending: (sessionId: string) => boolean) {
    for (const cache of [this.discovered, this.unverified, this.windowLogs]) for (const [path, log] of cache) {
      if (log.initialRecords && !pending(log.product + ':' + path)) delete log.initialRecords
    }
  }

  private readonly wake = (reason: 'change' | 'registration', path?: string) => {
    if (this.closed) return
    if (path) {
      if (this.windowLogs.has(path)) this.dirtyWindowLogs.add(path)
      else for (const listed of this.windowLogs.keys()) if (listed.startsWith(path + sep)) this.dirtyWindowLogs.add(listed)
    }
    this.changed ||= reason === 'change'
    if (this.timer) return
    this.timer = setTimeout(() => this.flushChanges(false), this.visible() ? 250 : POLL_MS)
  }

  private flushChanges(heartbeat: boolean) {
    clearTimeout(this.timer)
    this.timer = undefined
    let notify = heartbeat || this.changed
    this.changed = false
    for (const directory of this.directories.values()) if (directory.reconcileRegistration()) notify = true
    if (notify) {
      clearTimeout(this.backgroundPoll)
      this.onChange?.()
    }
  }

  private notifyVersionChange() {
    if (this.closed || this.notifiedVersion) return
    this.notifiedVersion = true
    this.onChange?.()
  }

  private syncAudits() {
    for (const path of this.auditDeadlines.keys()) {
      const file = this.discovered.get(path) ?? this.unverified.get(path)
      if (!file || !needsAudit(file)) this.auditDeadlines.delete(path)
    }
    for (const [path, file] of this.discovered) {
      if (needsAudit(file)) this.auditDeadlines.set(path, file.verification.auditAt)
    }
    const now = Date.now()
    for (const [path, file] of this.unverified) {
      if (!needsAudit(file)) continue
      const scheduled = this.auditDeadlines.get(path) ?? 0
      const retry = scheduled > now ? scheduled : now + POLL_MS
      this.auditDeadlines.set(path, Math.max(file.verification.auditAt, retry, file.retry?.at ?? 0))
    }
    this.armAudit()
  }

  private armAudit() {
    if (this.closed || this.auditing) return
    let next = Infinity
    for (const at of this.auditDeadlines.values()) next = Math.min(next, at)
    if (next === this.nextAudit) return
    clearTimeout(this.auditTimer)
    this.auditTimer = undefined
    this.nextAudit = next
    if (next === Infinity) return
    this.auditTimer = setTimeout(() => {
      this.auditTimer = undefined
      this.nextAudit = Infinity
      this.auditing = true
      void this.auditLogs().catch(() => {
        if (this.closed) return
        const now = Date.now()
        for (const [path, at] of this.auditDeadlines) if (at <= now) this.auditDeadlines.set(path, now + POLL_MS)
      }).finally(() => { this.auditing = false; this.armAudit() })
    }, Math.max(0, next - Date.now()))
  }

  private async auditLogs() {
    const paths = new Set<string>()
    for (const [path, at] of this.auditDeadlines) if (at <= Date.now()) paths.add(path)
    const before = new Map(this.discovered)
    // 在途扫描也可能先发布改写。以等待之前的版本为准，同时检查窗口仍持有的清单。
    await this.pending?.result
    if (this.closed || !paths.size) return
    await this.verifiedFiles(new Date(), paths)
    const changed = (listing: ReadonlyMap<string, GrantedGenerationLog>) => {
      if (listing.size !== this.discovered.size) return true
      for (const [path, file] of listing) if (versionChanged(file, this.discovered.get(path))) return true
      return false
    }
    if (changed(before) || (this.windowListing && changed(this.windowLogs))) this.notifyVersionChange()
  }

  private checkHomes(homes: readonly CodexHomeGrant[] | undefined) {
    const revision = this.homesRevision
    return () => { if (this.closed || homes !== this.extraHomes || revision !== this.homesRevision) throw scanCancelled }
  }

  /** Fresh routing catalog. A desktop link must check dormant rollouts in every monitored root. */
  async resumeCatalog(product: 'codex' | 'claude', targetRoot?: string) {
    try {
      const { files, complete } = await this.collectCatalog(product, targetRoot)
      return complete ? files : undefined
    }
    catch (error) { if (error !== scanCancelled) throw error }
  }

  /** 项目用量要读的全部日志，个别文件不可读时照样给出其余的。归档只看当前主目录，其他目录只授权了 sessions。 */
  async usageLogs(products: readonly ('codex' | 'claude')[]) {
    const homes = this.extraHomes
    const checkAccess = this.checkHomes(homes)
    const catalogs = await Promise.all(products.map(product => this.collectCatalog(product)))
    const grants = new Set<CodexHomeGrant>()
    const logs = products.flatMap((agent, i) => [...catalogs[i]!.files].map(([path, file]) => {
      if (file.grant) grants.add(file.grant)
      return { id: agent + ':' + path, agent, path: file.path, home: file.configRoot, dev: String(file.dev), ino: String(file.ino),
        mtime: file.mtime, created: file.created, ...(file.grant && { grant: file.grant }) }
    }))
    const primaryHome = async () => {
      if (!products.includes('codex')) return
      const roots = await logRoots(this.env, this.home, undefined, homes, this.autoHomes, this.config, checkAccess)
      try {
        const primary = await realpath(dirname(roots.paths.codex[0]!))
        const info = await stat(primary, { bigint: true })
        return { home: primary, dev: String(info.dev), ino: String(info.ino) }
      } catch { /* 主目录不存在，没有归档。 */ }
    }
    const archive = await primaryHome()
    checkAccess()
    return { logs, archive, incomplete: catalogs.some(catalog => !catalog.complete || catalog.revoked),
      /** 交付前再核对一次授权，扫描期间目录被换掉或主目录改了就不交付。 */
      verify: async () => {
        for (const grant of grants) if (!await matchesCodexHome(grant, checkAccess)) return false
        const primary = await primaryHome()
        checkAccess()
        return primary?.home === archive?.home && primary?.dev === archive?.dev && primary?.ino === archive?.ino
      } }
  }

  private async collectCatalog(product: 'codex' | 'claude', targetRoot?: string) {
    const problems: ScanProblems = { codex: false, claude: false, antigravity: false }
    const homes = this.extraHomes
    const checkAccess = this.checkHomes(homes)
    const roots = await logRoots(this.env, this.home, problems, homes, this.autoHomes, this.config, checkAccess)
    const files = new Map<string, GrantedGenerationLog & { historical: boolean }>()
    const seen = new Set<string>()
    let complete = true
    // 授权失效的目录整个读不到。用量要说明没算全；续跑只看读得到的目录，不受影响。
    let revoked = false
    for (const path of roots.paths[product]) {
      try {
        checkAccess()
        const location = await roots.resolve(path, product)
        checkAccess()
        if (!location) { revoked = true; continue }
        const { root, configRoot, grant } = location
        if (seen.has(root)) continue
        seen.add(root)
        const dir = new LogDirectory(path, root, root, grant)
        const inactive = new Map<string, DiscoveredGenerationLog>()
        const failed = new Set<string>()
        const active = await dir.scan(product, new Date(), problems, new Set(), failed, checkAccess, !targetRoot || configRoot === targetRoot ? inactive : undefined)
        checkAccess()
        if (grant && !await matchesCodexHome(grant, checkAccess)) { revoked = true; continue }
        if (failed.size) complete = false
        for (const [listed, file] of inactive) files.set(listed, { ...file, product, configRoot, checkAccess, ...(grant && { grant }), historical: true })
        for (const [listed, file] of active) files.set(listed, { ...file, product, configRoot, checkAccess, ...(grant && { grant }), historical: false })
      } catch (error) { scanFailure(error, problems, product) }
    }
    checkAccess()
    return { files, complete: complete && !problems[product], revoked }
  }

  async files(now = new Date(), sessionIds: unknown = []) {
    return listedFiles((await this.verifiedFiles(now, sessionPaths(sessionIds))).discovered)
  }

  async windowFiles(now = new Date(), sessionIds: unknown = [], background = false, currentPage = () => true) {
    // 日志变化与后台保底采样共用一次推送，下一次窗口取清单时重新计时。
    if (!currentPage()) return []
    clearTimeout(this.backgroundPoll)
    if (background) this.backgroundPoll = setTimeout(() => this.flushChanges(true), 10_000)
    const verified = await this.verifiedFiles(now, sessionPaths(sessionIds), currentPage)
    if (!currentPage()) return []
    if (!verified.health) return []
    this.dirtyWindowLogs.clear()
    this.windowLogs = new Map([...verified.discovered].filter(([path, file]) => this.sameGeneration(path, file)))
    const files = listedFiles(this.windowLogs)
    this.windowListing = { logs: this.windowLogs, ids: files.map(file => file.product + ':' + file.path),
      health: verified.health, failed: verified.failedInspections }
    this.baseline?.observeLogs(files)
    this.baseline?.observeLogs(verified.unreadable)
    this.baseline?.observeFailed(verified.failedInspections)
    return files
  }

  invalidateWindow() {
    this.windowLogs = new Map()
    this.windowListing = undefined
    this.dirtyWindowLogs.clear()
    clearTimeout(this.backgroundPoll)
  }

  private windowLogCurrent(path: string, file: GrantedGenerationLog) {
    const latest = this.discovered.get(path)
    return this.sameGeneration(path, file) && latest?.stamp === file.stamp &&
      !this.dirtyWindowLogs.has(path) && !file.grewPastListing && !latest.grewPastListing
  }

  async verifyWindowIssue(id: string, currentPage: () => boolean, beforeNotice = false) {
    const path = id.slice(id.indexOf(':') + 1)
    const file = this.windowLogs.get(path)
    if (!file || !currentPage()) return false
    const checkAccess = () => {
      if (!currentPage() || !this.sameGeneration(path, file)) throw scanCancelled
      file.checkAccess?.()
    }
    const before = this.discovered.get(path)
    if (beforeNotice && before && (needsAudit(before) || file.product.startsWith('antigravity'))) {
      await this.verifiedFiles(new Date(), new Set([path]), currentPage, true)
      if (versionChanged(before, this.discovered.get(path))) this.notifyVersionChange()
      if (!currentPage() || !this.windowLogCurrent(path, file)) return false
      // 新转录已结束而命令行日志尚未刷盘时，给未判明的文件头一个短暂的补写窗口。
      if (file.product.startsWith('antigravity') && Date.now() < file.mtime + PRINT_FLUSH_MS) {
        const dir = this.directories.get(join(this.home, '.gemini', file.product, 'brain'))
        if (dir && Date.now() < dir.pendingPrintUntil) return false
      }
    }
    const latest = await inspectLog(path, file.root, file.grant ? join(file.grant.path, 'sessions') : file.root, file.grant, checkAccess).catch(() => null)
    if (!currentPage()) return false
    if (latest && sameRevision(file, latest) && this.windowLogCurrent(path, file) &&
      (!beforeNotice || !needsAudit(this.discovered.get(path)!))) return true
    this.activeUntil.set(path, Date.now() + RECONCILE_MS)
    return false
  }

  async deferChangedIssues(failed: Set<string>, ids: ReadonlySet<string>, current: () => boolean) {
    const candidates = [...ids].filter(id => !failed.has(id))
    let stale = false
    for (let i = 0; i < candidates.length && current(); i += SCAN_CONCURRENCY) {
      await Promise.all(candidates.slice(i, i + SCAN_CONCURRENCY).map(async id => {
        if (await this.verifyWindowIssue(id, current)) return
        failed.add(id)
        stale = true
      }))
    }
    return stale
  }

  deferStaleWindowLogs(failed: Set<string>) {
    let stale = false
    for (const [path, file] of this.windowLogs) {
      if (this.windowLogCurrent(path, file)) continue
      this.activeUntil.set(path, Date.now() + RECONCILE_MS)
      failed.add(file.product + ':' + path)
      stale = true
    }
    return stale
  }

  private sameGeneration(path: string, file: GrantedGenerationLog) {
    const current = this.discovered.get(path)
    return !this.closed && !!current && current.checkAccess === file.checkAccess && current.grant === file.grant &&
      current.rewrites === file.rewrites && current.cursorRevision === file.cursorRevision &&
      samePrintDispatches(current.printDispatchTimes, file.printDispatchTimes)
  }

  private async verifyWindowGrowth(path: string, file: GrantedGenerationLog, stamp: string, rewritten: boolean) {
    if (!this.sameGeneration(path, file)) return false
    const latest = this.discovered.get(path)!
    const state = latest.verification!
    if (!rewritten && stamp === latest.stamp && !needsAudit(latest)) return true
    const due = state.auditAt
    if (!rewritten && Date.now() < due) {
      state.pending = true
      this.auditDeadlines.set(path, due)
      this.armAudit()
      return true
    }
    if (rewritten && file.rewrites && !readChanges.get(file.rewrites)?.truncated) {
      readChanges.set(file.rewrites, { truncated: false, rewritten: true })
    }
    await this.pending?.result
    if (this.sameGeneration(path, file)) await this.verifiedFiles(new Date(), new Set([path]))
    if (versionChanged(latest, this.discovered.get(path))) this.notifyVersionChange()
    return this.sameGeneration(path, file) && !rewritten && this.discovered.get(path)!.verification!.fullAt >= due
  }

  async readWindow(path: string, offset: number, max: number) {
    const file = this.windowLogs.get(path)
    if (!file) return null
    const current = () => this.windowLogs.get(path) === file && this.sameGeneration(path, file)
    const checkAccess = () => { if (!current()) throw scanCancelled; file.checkAccess?.() }
    if (!current()) return null
    const slice = await readGenerationSlice(file.path, offset, max, [file.root], file, undefined, file, checkAccess)
    return current() ? slice : null
  }

  /** Share concurrent polls that recheck the same or fewer discovered sessions. */
  private verifiedFiles(now: Date, active: Set<string>, current = () => true, forceFull = false): ReturnType<GenerationMonitor['scan']> {
    const pending = this.pending
    if (pending) {
      if ((!forceFull || pending.forceFull) && [...active].every(path => pending.active.has(path))) return pending.result
      return pending.result.then(result => current() ? this.verifiedFiles(now, active, current, forceFull) : result)
    }
    const result = this.scan(now, active, forceFull).finally(() => { this.pending = undefined })
    this.pending = { active, result, forceFull }
    return result
  }

  private async scan(now: Date, requested: Set<string>, forceFull: boolean) {
    while (!this.closed) {
      const homes = this.extraHomes
      try { return await this.scanRoots(now, requested, forceFull, homes, this.checkHomes(homes)) }
      catch (error) { if (error !== scanCancelled) throw error }
    }
    return { discovered: new Map<string, GrantedGenerationLog>(), health: null, failedInspections: new Set<string>(), unreadable: [] }
  }

  private async scanRoots(now: Date, requested: Set<string>, forceFull: boolean, homes: readonly CodexHomeGrant[] | undefined, checkAccess: () => void) {
    const time = now.getTime()
    const active = new Set(requested)
    for (const [path, until] of this.activeUntil) {
      if (time < until) active.add(path)
      else this.activeUntil.delete(path)
    }
    const initial: { path: string; mtime: number; created: number }[] = []
    const problems: ScanProblems = { codex: false, antigravity: false, claude: false }
    const health: Record<SourceName, SourceHealth> = { codex: 'missing', antigravity: 'missing', claude: 'missing' }
    const roots = await logRoots(this.env, this.home, problems, homes, this.autoHomes, this.config, checkAccess)
    const live = new Set<string>()
    const invalid = new Set<string>()
    const away = new Set(homes?.map(grant => grant.path))
    const unverified = new Map<string, GrantedGenerationLog>()
    const discovered = new Map<string, GrantedGenerationLog>()
    let sliceMismatch = false
    // 任何入口的扫描都可能顺带完成其他会话的到期补验，补验查出改写时必须推送窗口刷新。
    let auditRewrite = false
    const checks: { path: string; file: GrantedGenerationLog; previous: GrantedGenerationLog | undefined }[] = []
    const unreadable: typeof this.unreadableLogs = []
    const failedInspections = new Set<string>()
    for (const product of Object.keys(roots.paths) as ListedLog['product'][]) {
      const source = product === 'antigravity-cli' ? 'antigravity' : product
      const seen = new Set<string>()
      for (const path of roots.paths[product]) {
        try {
          checkAccess()
          const location = await roots.resolve(path, product)
          checkAccess()
          if (!location) { invalid.add(dirname(path)); continue }
          const { root: canonical, configRoot, grant } = location
          if (grant) away.delete(grant.path)
          const st = await stat(canonical)
          checkAccess()
          if (!st.isDirectory() || seen.has(canonical)) continue
          seen.add(canonical)
          live.add(path)
          health[source] = 'ok'
          const identity = `${st.dev}:${st.ino}:${st.mode}`
          let dir = this.directories.get(path)
          const initialDirectory = !dir
          if (!dir || dir.identity !== identity || dir.canonical !== canonical ||
              dir.grant?.identity !== grant?.identity || dir.grant?.volume !== grant?.volume) {
            dir?.close()
            dir = new LogDirectory(path, canonical, identity, grant)
            this.directories.set(path, dir)
          }
          dir.prepare(now.getTime(), this.onChange && this.wake, this.subscribe, product.startsWith('antigravity'))
          const failed = new Set<string>()
          const scanned = await dir.scan(product, now, problems, active, failed, checkAccess, undefined, forceFull)
          checkAccess()
          if (grant && !await matchesCodexHome(grant, checkAccess)) { invalid.add(dirname(path)); continue }
          checkAccess()
          for (const id of failed) {
            failedInspections.add(id)
            const path = id.slice(product.length + 1)
            const previous = this.discovered.get(path) ?? this.unverified.get(path)
            if (previous) unverified.set(path, previous)
          }
          for (const [path, file] of scanned) {
            const previous = this.discovered.get(path) ?? this.unverified.get(path)
            if (initialDirectory) {
              if (file.mtime >= time - RECONCILE_MS) initial.push({ path, mtime: file.mtime, created: file.created })
            } else if (previous ? !sameRevision(previous, file) : file.mtime >= time - RECONCILE_MS) {
              this.activeUntil.set(path, time + RECONCILE_MS)
            }
            if (previous && this.discovered.has(path) && previous.path === file.path && previous.configRoot === configRoot &&
              previous.checkAccess === dir.checkOpen && previous.grant?.identity === grant?.identity && samePrintDispatches(previous.printDispatchTimes, file.printDispatchTimes) &&
              !(forceFull && requested.has(path) && needsAudit(previous)) && !needsVerification(file, previous)) discovered.set(path, previous)
            else checks.push({ path, file: { ...file, product, configRoot, checkAccess: dir.checkOpen, ...(dir.grant && { grant: dir.grant }) }, previous })
          }
        } catch (error) { scanFailure(error, problems, source) }
      }
    }
    initial.sort((a, b) => b.mtime - a.mtime)
    for (const [index, file] of initial.entries()) {
      if (index < INITIAL_RECENT_FILES || (file.created > 0 && file.mtime - file.created >= POLL_MS)) {
        this.activeUntil.set(file.path, Math.min(time, file.mtime) + RECONCILE_MS)
      }
    }
    checkAccess()
    const priority = (path: string) => requested.has(path) ? 2 : active.has(path) ? 1 : 0
    checks.sort((a, b) => priority(b.path) - priority(a.path) ||
      Number(this.failedInspections.has(a.file.product + ':' + a.path)) - Number(this.failedInspections.has(b.file.product + ':' + b.path)) ||
      b.file.mtime - a.file.mtime)
    const verify = async ({ path, file, previous }: (typeof checks)[number]) => {
      if (previous && (previous.dev !== file.dev || previous.ino !== file.ino)) previous = undefined
      let retryAt = previous?.retry?.stamp === file.stamp ? previous.retry.at : 0
      if (time >= retryAt) {
        retryAt = 0
        try {
          checkAccess()
          const id = file.product + ':' + path
          const verified = await contentGeneration(file, previous, !!this.baseline?.needsBaseline(id), forceFull && requested.has(path), checkAccess)
          checkAccess()
          if (verified) {
            sliceMismatch ||= verified.sliceMismatch
            const log: GrantedGenerationLog = verified.log
            if (previous?.verification?.pending && (log.rewrites !== previous.rewrites || log.cursorRevision !== previous.cursorRevision)) auditRewrite = true
            log.verifyWindowGrowth = (stamp, rewritten) => this.verifyWindowGrowth(path, log, stamp, rewritten)
            // 窗口持有的清单对象可能早于后来通过的补验，读取时以当前发现结果判断是否仍待核验。
            log.latestVerification = () => this.sameGeneration(path, log) ? this.discovered.get(path) : undefined
            log.recordWindowSlice = (offset, bytes) => {
              if (!this.sameGeneration(path, log)) return
              const state = this.discovered.get(path)!.verification!
              const end = offset + bytes.length
              const digest = createHash('sha256').update(bytes).digest('base64')
              state.slices.set(`${log.stamp}:${offset}:${end}:${digest}`, { offset, end, digest })
              this.auditDeadlines.set(path, state.auditAt)
              this.armAudit()
            }
            discovered.set(path, log)
            // 后台扫描也可能最先读通首轮失败的文件，窗口再取清单时文件可能已被替换。
            if (!previous?.digest && this.baseline?.awaitingBaseline(id)) {
              this.baseline.observeLogs([{ path, product: file.product, size: log.size, identity: logIdentity(log) }])
            }
            return
          }
        } catch (error) {
          if (error === scanCancelled) throw error
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EACCES' || code === 'EPERM') retryAt = time + POLL_MS
        }
      }
      failedInspections.add(file.product + ':' + path)
      const observation = previous ?? file
      unverified.set(path, { ...observation, retry: { at: retryAt, stamp: file.stamp } })
      if (!observation.digest) unreadable.push({ path, product: file.product, size: observation.size, identity: logIdentity(observation) })
    }
    for (let i = 0; !this.closed && i < checks.length; i += SCAN_CONCURRENCY) {
      checkAccess()
      await Promise.all(checks.slice(i, i + SCAN_CONCURRENCY).map(verify))
    }
    checkAccess()
    for (const path of this.activeUntil.keys()) if (!discovered.has(path) && !unverified.has(path)) this.activeUntil.delete(path)
    for (const [path, dir] of this.directories) if (!live.has(path)) { dir.close(); this.directories.delete(path) }
    for (const source of Object.keys(health) as SourceName[]) if (problems[source]) health[source] = 'error'
    this.health = health
    this.unreadableLogs = unreadable
    this.unverified = unverified
    this.discovered = discovered
    this.notifiedVersion = false
    this.failedInspections = failedInspections
    const revoked = [...invalid].filter(path => !this.unavailableHomes.has(path))
    this.unavailableHomes = invalid
    // 断开和接回都说一声，设置里的「有目录需要重新选择」才跟得上。暂时读不到的不算撤销，已有的对话留着。
    const moved = away.size !== this.awayHomes.size || [...away].some(path => !this.awayHomes.has(path))
    this.awayHomes = away
    this.syncAudits()
    this.scheduleInitialCards()
    if (sliceMismatch || auditRewrite) this.notifyVersionChange()
    if (revoked.length || moved) this.onChange?.(revoked)
    return { discovered, health, failedInspections, unreadable }
  }

  close(): void {
    this.closed = true
    clearTimeout(this.cardTimer)
    clearTimeout(this.auditTimer)
    this.auditTimer = undefined
    this.nextAudit = Infinity
    this.auditDeadlines.clear()
    clearTimeout(this.timer)
    clearTimeout(this.backgroundPoll)
    for (const dir of this.directories.values()) dir.close()
    this.directories.clear()
    this.autoHomes.clear()
    delete this.config.entry
    this.unreadableLogs = []
    this.unverified.clear()
    this.invalidateWindow()
    this.discovered.clear()
    this.failedInspections.clear()
    this.activeUntil.clear()
  }
}

/** One-shot listing for callers without a window lifecycle. */
export async function collectGenerationLogs(now = new Date(), env = process.env, home = homedir(), extraHomes?: readonly CodexHomeGrant[]) {
  const monitor = new GenerationMonitor(undefined, env, home, undefined, extraHomes)
  try {
    const logs = await monitor.files(now)
    assert(monitor.health)
    return { logs, health: monitor.health }
  }
  finally { monitor.close() }
}

export async function listGenerationLogs(now = new Date(), env = process.env, home = homedir(), extraHomes?: readonly CodexHomeGrant[]): Promise<ListedLog[]> {
  return (await collectGenerationLogs(now, env, home, extraHomes)).logs
}

/** Restrict one-shot reads to the source trees belonging to the listed products. */
export async function discoveredGenerationLogs(logs: readonly ListedLog[], env = process.env, home = homedir(), extraHomes?: readonly CodexHomeGrant[]) {
  const roots = await logRoots(env, home, undefined, extraHomes)
  const files = new Map<string, DiscoveredGenerationLog>()
  for (const log of logs) {
    const root = roots.paths[log.product].find(candidate => monitorPathAllowed(log.path, [candidate]))
    if (!root) continue
    try {
      const location = await roots.resolve(root, log.product)
      if (!location) continue
      const file = await inspectLog(log.path, location.root, root, location.grant)
      if (file) files.set(log.path, { ...file, ...(location.grant && { grant: location.grant }) })
    } catch { continue }
  }
  return files
}

// 描述符版本不变时，同一清单的后续分片可复用已经核实的前缀。
const verifiedVersions = new WeakMap<GrantedGenerationLog, string>()

async function readListedWindow(handle: LogHandle, log: GrantedGenerationLog, offset: number, max: number,
  info: BigIntStats, checkAccess: () => void) {
  const verifyGrowth = log.verifyWindowGrowth
  const latest = log.latestVerification?.()
  checkAccess()
  if (!log.digest) return null
  if (info.size < BigInt(log.size)) {
    if (log.rewrites) readChanges.set(log.rewrites, { truncated: true })
    return null
  }
  // 分片仍按清单交付，托盘等窗口追到描述符上已经看到的末尾再通知。
  const observeVersion = (st: typeof info) => {
    if (st.size > BigInt(log.size)) log.grewPastListing = true
    return `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`
  }
  const stamp = observeVersion(info)
  const length = Math.max(0, Math.min(max, log.size - offset))
  const buffer = Buffer.alloc(length)
  const slice = (record = false) => {
    const bytes = completeUtf8Length(buffer, length)
    if (record && bytes) log.recordWindowSlice?.(offset, buffer.subarray(0, bytes))
    return { data: buffer.subarray(0, bytes), size: log.size, bytes, version: log.stamp }
  }
  const largeGrowth = (st: BigIntStats) => verifyGrowth && log.verification && st.size > BigInt(SMALL_LOG_BYTES) && st.size > BigInt(log.size)
  const checkGrowth = async (version: string) => {
    const matched = verifiedVersions.get(log) === version ||
      await matchEdges(handle, Buffer.allocUnsafe(EDGE_BYTES), log.size, log.verification!.edges, checkAccess)
    return await verifyGrowth!(version, !matched) && matched
  }
  // 当前版本已在之后的整份核验里通过时，分片不必再登记，也不必再触发补验。
  const settled = !!latest?.verification && !latest.verification.pending && stamp === latest.stamp
  if (verifyGrowth && !settled && auditDue(log) && stamp === log.stamp) {
    if (!await verifyGrowth(stamp, false)) return null
    checkAccess()
  }
  if (largeGrowth(info)) {
    if (!await checkGrowth(stamp)) return null
    checkAccess()
    verifiedVersions.set(log, stamp)
  }
  if (!length) return slice()
  if (stamp === log.stamp || stamp === verifiedVersions.get(log)) {
    let total = 0
    while (total < length) {
      const count = Math.min(length - total, READ_BLOCK_BYTES)
      const { bytesRead } = await handle.read(buffer, total, count, offset + total)
      checkAccess()
      total += bytesRead
      if (bytesRead < count) break
    }
    const after = await handle.stat({ bigint: true })
    checkAccess()
    if (after.size < info.size || total < length) {
      if (log.rewrites && !readChanges.get(log.rewrites)?.truncated) readChanges.set(log.rewrites, { truncated: after.size < info.size })
      return null
    }
    const next = observeVersion(after)
    if (next === stamp) return slice(!settled && (!!largeGrowth(info) || !!log.verification?.pending))
    if (largeGrowth(after)) {
      if (!await checkGrowth(next)) return null
      checkAccess()
      verifiedVersions.set(log, next)
      return slice(true)
    }
  }
  // 清单之后可能既改写又追加。返回的分片取自实际通过清单摘要校验的同一批字节。
  const hash = createHash('sha256')
  if (!await readRange(handle, Buffer.allocUnsafe(Math.min(log.size, READ_BLOCK_BYTES)), 0, log.size, checkAccess, (bytes, start) => {
    hash.update(bytes)
    const from = Math.max(offset, start)
    const end = Math.min(offset + length, start + bytes.length)
    if (from < end) bytes.copy(buffer, from - offset, from - start, end - start)
  }) || !hash.digest().equals(log.digest)) return null
  checkAccess()
  if (observeVersion(await handle.stat({ bigint: true })) === stamp) verifiedVersions.set(log, stamp)
  return slice()
}

/**
 * Read a slice of a permitted file.
 * @param path - absolute path.
 * @param offset - byte offset.
 * @param max - maximum bytes.
 * @param roots - allowed roots.
 * @param onBytes - optional consumer of the original bytes before UTF-8 decoding.
 * @param listed - 窗口使用的清单快照，读取以清单大小和核验期限为界。
 * @returns 以完整 UTF-8 字符结尾的原始字节，路径不允许或文件不存在时为 null。
 */
export async function readGenerationSlice(
  path: string,
  offset: number,
  max: number,
  roots: readonly string[],
  expected?: Pick<DiscoveredGenerationLog, 'dev' | 'ino' | 'rewrites' | 'grant' | 'checkAccess'>,
  onBytes?: (buffer: Buffer) => void,
  listed?: GrantedGenerationLog,
  checkAccess = expected?.checkAccess ?? (() => {}),
): Promise<LogSlice | null> {
  if (!monitorPathAllowed(path, roots) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(max) || max <= 0) return null
  let file: Awaited<ReturnType<typeof open | typeof openCodexLog>>
  try {
    checkAccess()
    file = expected?.grant ? await openCodexLog(expected.grant, relative(expected.grant.sessions, path), checkAccess) : await open(path, 'r')
  } catch { return null }
  try {
    checkAccess()
    const info = await file.stat({ bigint: true })
    checkAccess()
    if (expected?.grant && !await matchesCodexHome(expected.grant, checkAccess).catch(() => false)) return null
    checkAccess()
    const size = Number(info.size)
    const versionOf = (st: typeof info) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    if (expected !== undefined && (info.dev !== expected.dev || info.ino !== expected.ino)) return null
    if (listed) return info.isFile() ? await readListedWindow(file, listed, offset, max, info, checkAccess) : null
    if (!info.isFile() || offset >= size) return { data: new Uint8Array(0), size, bytes: 0, version: versionOf(info) }
    const length = Math.min(max, size - offset)
    const buffer = Buffer.alloc(length)
    const result = await file.read(buffer, 0, length, offset)
    checkAccess()
    const after = await file.stat({ bigint: true })
    checkAccess()
    if (after.size < info.size || result.bytesRead < length) {
      if (expected?.rewrites && !readChanges.get(expected.rewrites)?.truncated) {
        readChanges.set(expected.rewrites, { truncated: after.size < info.size })
      }
      return null
    }
    if (after.size === info.size && versionOf(after) !== versionOf(info)) return null
    const bytes = completeUtf8Length(buffer, result.bytesRead)
    const complete = buffer.subarray(0, bytes)
    onBytes?.(complete)
    return { data: complete, size: Number(after.size), bytes, version: versionOf(after),
      ...(after.size > info.size && { grew: true as const, sizeBeforeGrowth: size }) }
  } catch (error) {
    if (error === scanCancelled) return null
    throw error
  } finally {
    await file.close()
  }
}
