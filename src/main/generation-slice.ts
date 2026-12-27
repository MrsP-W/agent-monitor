import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
import { relative } from 'node:path'
import { matchesCodexHome } from './codex-home-grant.ts'
import { openCodexLog } from './codex-session-tree.ts'
import { monitorPathAllowed, readChanges, scanCancelled, type DiscoveredGenerationLog, type GrantedGenerationLog } from './generation-access.ts'
import { auditDue, EDGE_BYTES, matchEdges, READ_BLOCK_BYTES, readRange, SMALL_LOG_BYTES, type LogHandle } from './generation-verification.ts'
import { completeUtf8Length, type LogSlice } from '../shared/log-slice.ts'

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
