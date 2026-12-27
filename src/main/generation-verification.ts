import { createHash, hash as hashBytes, type Hash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { relative } from 'node:path'
import { samePrintDispatches } from '../shared/chat-decision.ts'
import { openCodexLog } from './codex-session-tree.ts'
import { readChanges, sameRevision, type DiscoveredGenerationLog, type GrantedGenerationLog } from './generation-access.ts'

export const READ_BLOCK_BYTES = 256 * 1024
export const SMALL_LOG_BYTES = 4 * 1024 * 1024
export const EDGE_BYTES = 64 * 1024
const FULL_VERIFICATION_MS = 10_000
// 整份复核按读盘预算排期：每份日志平均每秒最多重读这么多字节，大文件的复核间隔随体积变长。
const FULL_VERIFICATION_BYTES_PER_SECOND = 1.5 * 1024 * 1024

export interface PrefixVerification {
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

export function needsAudit(file: GrantedGenerationLog): file is GrantedGenerationLog & { verification: PrefixVerification } {
  const state = file.verification
  return !!state && (state.pending || state.slices.size > 0)
}

export function versionChanged(before?: GrantedGenerationLog, after?: GrantedGenerationLog) {
  return before?.stamp !== after?.stamp || before?.rewrites !== after?.rewrites || before?.cursorRevision !== after?.cursorRevision ||
    !samePrintDispatches(before?.printDispatchTimes, after?.printDispatchTimes)
}

/** 下次整份复核的时间：至少间隔 10 秒，大文件按读盘预算再往后排。 */
function auditDeadline(fullAt: number, size: number) {
  return fullAt + Math.max(FULL_VERIFICATION_MS, Math.ceil(size / FULL_VERIFICATION_BYTES_PER_SECOND * 1000))
}

export function auditDue(file: GrantedGenerationLog) {
  const state = file.verification
  return state && needsAudit(file) && Date.now() >= state.auditAt
}

export function needsVerification(file: DiscoveredGenerationLog, previous: GrantedGenerationLog) {
  return !previous.digest || auditDue(previous) || !sameRevision(file, previous) || (previous.rewrites && readChanges.has(previous.rewrites))
}

// 摘要定长，分块拼合以免每行都长期保留一个字符串。
const LINES_PER_BLOCK = 1024
export interface InitialLines {
  size: number
  offsets: number[]
  blocks: string[]
}

// 暂缓建立托盘基线时，保留首轮各行的摘要，区分同一偏移的改写与未改动的旧题。
class InitialRecordHashes {
  readonly records: InitialLines = { size: 0, offsets: [], blocks: [] }
  private block: string[] = []
  private index = 0
  readonly changed = new Set<number>()
  private start = 0
  private offset = 0
  private partial: Hash | undefined

  constructor(private readonly original?: InitialLines) {}

  private flush() {
    this.records.blocks.push(this.block.join(''))
    this.block.length = 0
  }

  private finishLine(digest: string) {
    if (!this.original) {
      this.records.offsets.push(this.start)
      this.records.size++
      this.block.push(digest)
      if (this.block.length === LINES_PER_BLOCK) this.flush()
    } else {
      // 新旧行首都单调递增。换行位置改写后，两侧重新对齐到同一字节再比较。
      const { offsets, size, blocks } = this.original
      while (this.index < size && offsets[this.index]! < this.start) this.index++
      if (offsets[this.index] !== this.start ||
        !blocks[Math.floor(this.index / LINES_PER_BLOCK)]!.startsWith(digest, this.index % LINES_PER_BLOCK * digest.length)) {
        this.changed.add(this.start)
      }
    }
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
    if (this.block.length) this.flush()
  }
}

export type LogHandle = Awaited<ReturnType<typeof open | typeof openCodexLog>>

export async function readRange(handle: LogHandle, buffer: Buffer, offset: number, end: number, checkAccess: () => void,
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

export function openLogContent(file: GrantedGenerationLog, check: () => void) {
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

export async function matchEdges(handle: LogHandle, buffer: Buffer, size: number, expected: PrefixVerification['edges'],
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

export async function contentGeneration(file: GrantedGenerationLog, previous: GrantedGenerationLog | undefined, recordBaseline: boolean, forceFull: boolean, checkAccess: () => void, buffer: Buffer) {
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
