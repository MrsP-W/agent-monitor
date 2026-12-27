import type { CodexHomeGrant } from './codex-home-grant.ts'
import { openCodexLog } from './codex-session-tree.ts'
import { realpath, stat } from 'node:fs/promises'
import { join, normalize, relative, sep } from 'node:path'
import type { PrefixVerification } from './generation-verification.ts'
import type { InitialRecords } from './generation-baseline.ts'

export interface ListedLog {
  readonly path: string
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

export function monitorPathAllowed(path: string, roots: readonly string[]): boolean {
  const resolved = normalize(path)
  if (DENIED.some(pattern => pattern.test(resolved))) return false
  return roots.some((root) => {
    const base = normalize(root)
    return resolved === base || resolved.startsWith(base.endsWith(sep) ? base : base + sep)
  })
}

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
  initialRecords?: InitialRecords
  retry?: { stamp: string; at: number }
}

export const scanCancelled = new Error('日志目录或清单已失效')
export const readChanges = new WeakMap<{ readonly count: number }, { truncated: boolean; rewritten?: true }>()

export function logIdentity(file: Pick<DiscoveredGenerationLog, 'dev' | 'ino' | 'rewrites'>) {
  return `${file.dev}:${file.ino}:${file.rewrites?.count ?? 0}`
}

export function sameLogAccess(file: GrantedGenerationLog | undefined, current: GrantedGenerationLog | undefined): boolean {
  return !!file && !!current && file.dev === current.dev && file.ino === current.ino &&
    file.configRoot === current.configRoot && file.checkAccess === current.checkAccess
}

export function sameRevision(a: DiscoveredGenerationLog, b: DiscoveredGenerationLog): boolean {
  return a.stamp === b.stamp && a.dev === b.dev && a.ino === b.ino
}

export async function inspectLog(path: string, root: string, listedRoot: string, grant?: CodexHomeGrant, checkAccess?: () => void) {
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
