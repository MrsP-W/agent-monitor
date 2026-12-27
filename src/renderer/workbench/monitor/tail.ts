import { codexHeaderMetadata, codexSurface } from './codex-conversation.ts'
import { MONITOR_READ_MAX, type MonitorBridge, type MonitorLog } from './model.ts'
import { completeUtf8Length, type LogSlice } from '../../../shared/log-slice.ts'

type LogTail = LogSlice & { offset: number; aligned: boolean }

const encoder = new TextEncoder()
// 保留字节顺序标记，和主进程按 Buffer 解码的结果一致。
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const CODEX_HEADER_MAX = 2 * MONITOR_READ_MAX
const EMPTY = new Uint8Array(0)
const NEWLINE = Uint8Array.of(10)
const decoded = new WeakMap<ArrayBufferLike, Map<string, string>>()

/**
 * 一段字节只解码一次：按底层字节块和区间记住文字，同一区间切出的不同视图共用，
 * 概要、对话和中段扫描读到本轮缓存里的同一段时不再重复解码。
 */
export function textOf(slice: { readonly data: Uint8Array }): string {
  const { buffer, byteOffset, byteLength } = slice.data
  let ranges = decoded.get(buffer)
  if (!ranges) decoded.set(buffer, ranges = new Map())
  const key = byteOffset + ':' + byteLength
  let text = ranges.get(key)
  if (text === undefined) {
    text = decoder.decode(slice.data)
    ranges.set(key, text)
  }
  return text
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

/** 已解码的完整记录及其原始字节，行的字节位置直接按换行字节定位。 */
export interface LogText { readonly text: string; readonly data: Uint8Array }

function logText(data: Uint8Array): LogText {
  return { text: textOf({ data }), data }
}

/** 只消费本轮清单已核实的字节，下一轮再处理新增尾部。 */
export function listedReader(host: Pick<MonitorBridge, 'read'>, size: number): Pick<MonitorBridge, 'read'> {
  let initialExcess: number | undefined
  return { async read(path, offset, max) {
    const remaining = Math.max(0, size - offset)
    const part = await host.read(path, offset, Math.max(1, Math.min(max, remaining)))
    if (!part) return null
    // 首次读取前的增长留给下一轮。读取期间的变化仍交给头尾和中段的一致性检查。
    initialExcess ??= Math.max(0, (part.sizeBeforeGrowth ?? part.size) - size)
    const relativeSize = (physical: number) => physical <= size ? physical : Math.max(size, physical - initialExcess!)
    if (part.bytes <= remaining && !initialExcess) return part
    let { data, bytes } = part
    if (bytes > remaining) {
      data = data.subarray(0, completeUtf8Length(data, remaining))
      bytes = data.length
    }
    return { ...part, size: relativeSize(part.size), data, bytes,
      ...(part.sizeBeforeGrowth !== undefined && { sizeBeforeGrowth: relativeSize(part.sizeBeforeGrowth) }) }
  } }
}

/** UTF-8 每个解码后的码元至少占一个字节。跳过这个下界，仍以原始换行字节为准。 */
export function lineBreak(data: Uint8Array, start: number, characters: number) {
  return data.indexOf(10, start + characters)
}

/** 已换行 JSONL 记录的 UTF-8 字节数，只用于手头没有原始字节的单行。纯 ASCII 行直接使用长度。 */
export function logLineBytes(line: string): number {
  return (/[^\x00-\x7f]/u.test(line) ? encoder.encode(line).length : line.length) + 1
}

/**
 * Supply complete Codex prefix records for metadata lookup. A first record that crosses the initial
 * slice can occupy up to two read windows, including its newline when present.
 * @param bridge - local log reader.
 * @param path - discovered log path.
 * @param first - decoded slice starting at byte zero.
 * @returns complete prefix lines, empty text for an unfinished oversized record, or null on read failure.
 */
export async function readCodexHead(bridge: Pick<MonitorBridge, 'read'>, path: string, first: LogSlice): Promise<LogText | null> {
  const end = first.data.lastIndexOf(10)
  if (end >= 0) return logText(first.data.subarray(0, end + 1))

  const parts = [first.data]
  let offset = first.bytes
  const limit = Math.min(first.size, CODEX_HEADER_MAX)
  while (offset < limit) {
    const part = await bridge.read(path, offset, Math.min(MONITOR_READ_MAX, limit - offset))
    if (!part || first.grew || part.grew || part.version !== first.version || part.size !== first.size) return null
    const newline = part.data.indexOf(10)
    if (newline >= 0) return logText(concatBytes([...parts, part.data.subarray(0, newline + 1)]))
    parts.push(part.data)
    offset += part.bytes
    if (offset === part.size) return logText(concatBytes([...parts, NEWLINE]))
    if (part.bytes === 0) break
  }
  return logText(EMPTY)
}

function headerFromLine(line: string) {
  try { return codexHeaderMetadata(JSON.parse(line)) } catch { return null }
}

/**
 * @param prefix - complete Codex prefix records from one descriptor version.
 * @returns the rollout identity and its metadata line, or null when unavailable.
 */
export function rolloutHeader(prefix: string) {
  for (const line of prefix.split('\n')) {
    if (!line.includes('"session_meta"')) continue
    const metadata = headerFromLine(line)
    if (metadata) return { id: metadata.id, line }
  }
  return null
}

export const MIDDLE_SCAN_BYTES = 16 * 1024 * 1024
const MIDDLE_SCAN_MS = 250
const CONTINUATION_MS = 60
export const MAX_RECORD_BYTES = 4 * 1024 * 1024

/**
 * 保留未完成的尾行，文件末尾合法的 JSON 可以没有换行。
 * @param text - data 解码后的文字。
 * @param data - 原始字节，用来定位最后一个换行；Codex 会话头在文件末尾补的换行不计入 byteLength。
 * @param byteLength - 本段推进的字节数。
 */
export function splitChunk(text: string, data: Uint8Array, byteLength: number, remainingBytes: number, limit = MONITOR_READ_MAX) {
  if (text.endsWith('\n')) return { complete: text, data, advance: byteLength }
  const newline = text.lastIndexOf('\n')
  if (byteLength >= remainingBytes) {
    try {
      JSON.parse(text.slice(newline + 1))
      return { complete: text, data, advance: byteLength }
    } catch { /* 等待记录写完。 */ }
  }
  if (newline < 0) {
    const exceedsWindow = remainingBytes > limit && byteLength >= limit - 3
    return { complete: '', data: EMPTY, advance: exceedsWindow ? byteLength : 0 }
  }
  const end = data.lastIndexOf(10) + 1
  return { complete: text.slice(0, newline + 1), data: data.subarray(0, end), advance: end }
}

export interface WindowLines {
  complete: string
  /** complete 的原始字节。 */
  data: Uint8Array
  advance: number
  readToEnd: boolean
  pending?: boolean
  gap?: boolean
  skipping?: boolean
  leadingBytes?: number
}

/** Claude 跨窗行按原始起点核对，超过中段扫描的同一上限后丢弃到换行。 */
export async function readWindowLines(bridge: Pick<MonitorBridge, 'read'>, path: string, start: number, chunk: LogSlice,
  product: MonitorLog['product'], skipping = false): Promise<WindowLines | null> {
  const remaining = chunk.size - start
  if (product !== 'claude') {
    if (skipping) {
      const newline = chunk.data.indexOf(10)
      if (newline < 0) return {complete: '', data: EMPTY, advance: chunk.bytes, gap: true, skipping: true, readToEnd: chunk.bytes >= remaining}
      const leadingBytes = newline + 1
      const text = textOf(chunk)
      const split = splitChunk(text.slice(text.indexOf('\n') + 1), chunk.data.subarray(leadingBytes), chunk.bytes - leadingBytes, remaining - leadingBytes)
      const advance = leadingBytes + split.advance
      return {...split, leadingBytes, advance, gap: true, skipping: !split.complete && split.advance > 0, readToEnd: chunk.bytes >= remaining}
    }
    const split = splitChunk(textOf(chunk), chunk.data, chunk.bytes, remaining)
    const gap = !split.complete && split.advance > 0
    return {...split, ...(gap && {gap, skipping: true}), readToEnd: chunk.bytes >= remaining}
  }
  let part = chunk
  const texts: string[] = []
  const parts: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const newline = part.data.indexOf(10)
    const recordBytes = bytes + (newline < 0 ? part.bytes : newline)
    if (skipping || recordBytes > MAX_RECORD_BYTES) {
      const advance = newline < 0 ? recordBytes : recordBytes + 1
      return { complete: '', data: EMPTY, advance, gap: true, skipping: newline < 0, readToEnd: advance >= remaining }
    }
    bytes += part.bytes
    texts.push(textOf(part))
    parts.push(part.data)
    if (newline >= 0 || bytes >= remaining || !part.bytes) break
    // 读取途中文件还在追加：未完成的行留待下一轮，不算读取失败。
    if (chunk.grew) break
    const next = await bridge.read(path, start + bytes, MONITOR_READ_MAX)
    if (!next || next.grew || next.version !== chunk.version || next.size !== chunk.size) return null
    part = next
  }
  // UTF-8 末尾可能还缺几个字节，未完成的行留在原偏移等待追加。
  const split = splitChunk(texts.join(''), concatBytes(parts), bytes, remaining, Infinity)
  return { ...split, pending: split.advance < bytes || (!part.bytes && bytes < remaining), readToEnd: bytes >= remaining || !part.bytes }
}

export class MiddleScan {
  private offset: number
  private lineOffset: number
  private fragments: string[] = []
  private firstMissing = Infinity
  private lastMissing = -1

  get position() { return this.offset }
  get verifiedBefore() { return this.firstMissing }
  get lastMissingOffset() { return this.lastMissing }
  private get result() { return Number.isFinite(this.firstMissing) ? 'incomplete' as const : 'complete' as const }

  constructor(start: number) { this.offset = this.lineOffset = start }

  private markMissing(onGap?: (offset: number) => void) {
    if (this.lastMissing !== this.lineOffset) onGap?.(this.lineOffset)
    this.firstMissing = Math.min(this.firstMissing, this.lineOffset)
    this.lastMissing = this.lineOffset
  }

  /** 每条完整记录只交给访问者一次，跨批保留未换行的片段。 */
  async read(bridge: Pick<MonitorBridge, 'read'>, path: string, end: number, tail: Pick<LogSlice, 'size' | 'version'>,
    visit: (line: string, offset: number) => boolean | void, continuing = false, onGap?: (offset: number) => void,
    sharing = 1): Promise<'complete' | 'incomplete' | 'limited' | 'pending' | 'failed'> {
    if (this.offset >= end) return this.result
    if (!continuing && end - this.offset > MIDDLE_SCAN_BYTES) return 'limited'
    const deadline = performance.now() + (continuing ? CONTINUATION_MS / sharing : MIDDLE_SCAN_MS)
    const timeout = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => timeout.resolve(undefined), MIDDLE_SCAN_MS)
    try {
      while (this.offset < end) {
        const requested = Math.min(MONITOR_READ_MAX, end - this.offset)
        const read = bridge.read(path, this.offset, requested)
        const part = await Promise.race([read, timeout.promise])
        if (part === undefined) return 'limited'
        if (!part?.bytes || (part.sizeBeforeGrowth ?? part.size) < tail.size) return 'failed'
        if (part.size === tail.size && (part.grew || part.version !== tail.version)) return 'failed'
        if (!continuing && part.size > tail.size) return 'pending'
        const start = this.offset
        const nextOffset = start + part.bytes
        // 按换行字节定位记录，偏移对应原日志。
        const lines = textOf(part).split('\n')
        const remainder = lines.pop()!
        for (const line of lines) {
          const after = start + lineBreak(part.data, this.offset - start, line.length) + 1
          if (after - this.lineOffset - 1 > MAX_RECORD_BYTES) this.markMissing(onGap)
          else if (visit(this.fragments.length ? this.fragments.join('') + line : line, this.lineOffset)) {
            return this.result
          }
          this.fragments.length = 0
          this.offset = this.lineOffset = after
          // 续读时每次跨进程读取都能让出执行权。先用完已取的分片，避免下轮重新传输它的后半段。
          if (!continuing && performance.now() >= deadline) return 'limited'
        }
        if (nextOffset - this.lineOffset > MAX_RECORD_BYTES) {
          this.fragments.length = 0
          this.markMissing(onGap)
        } else if (remainder) this.fragments.push(remainder)
        this.offset = nextOffset
        // 短读时保留断点。正常分片末尾最多裁掉三个不完整的 UTF-8 字节。
        if (this.offset < end && ((continuing && part.bytes < requested - 3) || performance.now() >= deadline)) return 'limited'
      }
      if (this.offset !== this.lineOffset) this.markMissing(onGap)
      return this.result
    } finally { clearTimeout(timer) }
  }
}

/** 从已核验的前缀和中段查找首个会话头，记住中段会话头的结束位置供滚动裁剪时复核。 */
export async function findWindowHeader(bridge: Pick<MonitorBridge, 'read'>, path: string, head: LogText, end: number,
  tail: Pick<LogSlice, 'size' | 'version'>, history?: (line: string, offset: number) => void, onGap?: (offset: number) => void) {
  let header = rolloutHeader(head.text)
  let middleEnd: number | undefined
  if (!end || (header && !history)) return { header, status: 'complete' as const, middleEnd }
  if (!head.text) return { header, status: 'limited' as const, middleEnd }
  let offset = 0
  if (history) for (const line of head.text.split('\n')) {
    if (offset >= end) break
    history(line, offset)
    const newline = lineBreak(head.data, offset, line.length)
    offset = newline < 0 ? head.data.length + 1 : newline + 1
  }
  const start = head.data.length
  if (history && start < end && header && codexSurface(JSON.parse(header.line).payload) === 'subagent') {
    return {header, status: 'limited' as const, middleEnd}
  }
  const status = await new MiddleScan(start).read(bridge, path, end, tail, (line, at) => {
    history?.(line, at)
    if (header || !line.includes('"session_meta"')) return
    const metadata = headerFromLine(line)
    if (metadata) {
      header = { id: metadata.id, line }
      middleEnd = at + logLineBytes(line)
      return !history
    }
  }, false, onGap)
  return { header, status, middleEnd }
}

/**
 * Read the recent window starting at its first JSONL record boundary.
 * @param bridge - local log reader.
 * @param path - discovered log path.
 * @param size - observed file size in bytes, greater than the read limit.
 * @returns the aligned text and byte position, the larger size on concurrent append, or null on failure. When the slice contains
 * no line start, the offset advances past the fragment and aligned is false.
 */
export async function readLogTail(
  bridge: Pick<MonitorBridge, 'read'>, path: string, size: number,
): Promise<LogTail | { grew: true; size: number } | null> {
  const offset = size - MONITOR_READ_MAX
  const previous = await bridge.read(path, offset - 1, 1)
  if (!previous || previous.size < size) return null
  const tail = await bridge.read(path, offset, MONITOR_READ_MAX)
  if (!tail || tail.size < previous.size) return null
  if (previous.grew || tail.grew || tail.size > previous.size) return { grew: true, size: tail.size }
  if (tail.version !== previous.version) return null
  if (previous.bytes === 1 && previous.data[0] === 10) return { ...tail, offset, aligned: true }
  const newline = tail.data.indexOf(10)
  const data = newline < 0 ? EMPTY : tail.data.subarray(newline + 1)
  const bytes = data.length
  const start = offset + tail.bytes - bytes
  // A trimmed prefix shortens this window. A concurrent append may complete the record just beyond it.
  if (newline >= 0 && tail.size > size && !data.includes(10)) {
    const aligned = await bridge.read(path, start, MONITOR_READ_MAX)
    if (aligned && (aligned.grew || aligned.size > tail.size)) return { grew: true, size: aligned.size }
    return aligned?.version === tail.version && aligned.size === tail.size ? { ...aligned, offset: start, aligned: true } : null
  }
  return { ...tail, data, bytes, offset: start, aligned: newline >= 0 }
}

/** 无换行尾窗向前找最后一条可核验记录的起点，再从边界解码，避免拼接截断的 UTF-8。 */
async function alignClaudeTail(bridge: Pick<MonitorBridge, 'read'>, path: string, tail: LogTail, size: number) {
  const earliest = Math.max(0, size - MAX_RECORD_BYTES - 1)
  let end = size - MONITOR_READ_MAX
  while (end > earliest) {
    const start = Math.max(earliest, end - MONITOR_READ_MAX)
    const prefix = await bridge.read(path, start, end - start)
    if (!prefix || prefix.version !== tail.version || prefix.size !== tail.size) return null
    const newline = prefix.data.lastIndexOf(10)
    if (newline >= 0 || start === 0) {
      const offset = newline < 0 ? 0 : start + newline + 1
      const first = await bridge.read(path, offset, MONITOR_READ_MAX)
      return first?.version === tail.version && first.size === tail.size ? { ...first, offset, aligned: true } : null
    }
    end = start
  }
  return tail
}

type InitialWindow = { chunk: LogSlice; offset: number; latestSize: number; head?: LogText & { aligned: boolean } }

/**
 * Jump over initial history only with a consistent header and tail. A growing file can still
 * advance sequentially from its verified record boundary while the next poll retries the jump.
 * @param bridge - local log reader.
 * @param path - discovered transcript.
 * @param product - 日志来源，决定会话头和尾行的读取方式。
 * @param chunk - slice at the current cursor.
 * @param offset - byte offset of the slice.
 * @param initialSize - first observed EOF for this reader.
 * @returns the records to consume, with header context for a jump, or null on read failure.
 */
export async function initialWindow(
  bridge: Pick<MonitorBridge, 'read'>, path: string, product: MonitorLog['product'], chunk: LogSlice, offset: number, initialSize: number,
): Promise<InitialWindow | null> {
  const codex = product === 'codex'
  const sequential = { chunk, offset, latestSize: chunk.size }
  const longHeader = codex && offset === 0 && chunk.size > MONITOR_READ_MAX && !chunk.data.includes(10)
  const jump = initialSize - MONITOR_READ_MAX > offset
  if (!longHeader && (!jump || chunk.grew)) return sequential

  const first = offset > 0 || (longHeader && chunk.grew) ? await bridge.read(path, 0, MONITOR_READ_MAX) : chunk
  if (!first || first.size < chunk.size || (first.size === chunk.size && first.version !== chunk.version)) return null
  const head = codex ? await readCodexHead(bridge, path, first) : logText(first.data)
  if (head === null) return null
  const completeHeader = longHeader && !!rolloutHeader(head.text)
  // 会话头读到文件末尾时补了一个换行，推进的字节数仍以文件大小为限。
  if (completeHeader) sequential.chunk = { ...first, data: head.data, bytes: Math.min(first.size, head.data.length) }
  sequential.latestSize = first.size
  const fallback = longHeader && !completeHeader ? null : sequential
  if (!jump || first.grew) return fallback
  let tail = await readLogTail(bridge, path, initialSize)
  if (!tail || tail.size < first.size) return null
  sequential.latestSize = tail.size
  if (!('offset' in tail)) return fallback
  if (tail.size === first.size && tail.version !== first.version) return null
  if (codex && first.size !== tail.size) return fallback
  if (product === 'claude' && !tail.aligned) {
    if (tail.size !== initialSize) return sequential
    tail = await alignClaudeTail(bridge, path, tail, initialSize)
    if (!tail) return null
    if (offset > 0 && tail.offset <= offset) return sequential
  }
  if (longHeader && !tail.aligned) return fallback
  return { chunk: tail, offset: tail.offset, latestSize: tail.size, head: { ...head, aligned: tail.aligned } }
}

/**
 * 概要逐份读取，只为稍后还要读对话的路径跨文件保留分片。
 * 只在本轮有效，下一轮重新创建，文件在两轮之间增长或改写不会拿到旧字节。
 * 窗口读取按清单快照交付，同一轮内大小和版本不变，切片与重新读取的结果一致。
 * 读取期间文件增长的分片不复用，它的增长标记只属于那一次读取。
 */
export function tickReader(host: Pick<MonitorBridge, 'read'>, keep?: (path: string) => boolean): Pick<MonitorBridge, 'read'> {
  let current: string | undefined
  const read = new Map<string, { offset: number; max: number; slice: LogSlice }[]>()
  return { async read(path, offset, max) {
    // 不合法的参数照常交给主进程，由它拒绝。
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(max) || max <= 0) return host.read(path, offset, max)
    if (current !== path) {
      if (current !== undefined && !keep?.(current)) read.delete(current)
      current = path
    }
    for (const entry of read.get(path) ?? []) {
      const { slice } = entry
      const start = offset - entry.offset
      // 同一请求原样复用；截到完整字符后比请求短的分片也算覆盖。
      if (start === 0 && max === entry.max) return slice
      const end = start + max
      // 已读区间要覆盖请求的末尾；读到文件末尾的区间覆盖其后的一切请求。
      const atEnd = entry.offset + slice.bytes >= slice.size
      if (start < 0 || start > slice.bytes || (end > slice.bytes && !atEnd)) continue
      if (start === 0 && end >= slice.bytes) return slice
      const window = slice.data.subarray(start, Math.min(end, slice.bytes))
      const data = window.subarray(0, completeUtf8Length(window))
      return { ...slice, data, bytes: data.length }
    }
    const slice = await host.read(path, offset, max)
    if (slice && !slice.grew && (current === path || keep?.(path))) {
      const entries = read.get(path) ?? []
      entries.push({ offset, max, slice })
      read.set(path, entries)
    }
    return slice
  } }
}
