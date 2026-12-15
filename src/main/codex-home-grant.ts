import { type BigIntStats, realpathSync, statSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { codexSessionBinding } from './codex-session-binding.ts'

/** 主进程登记的授权。只有路径的历史记录仍需用户重新选择。 */
export interface CodexHomeGrant {
  path: string
  sessions: string
  identity: string
  volume?: string
}

export function isHomeGrant(value: unknown): value is CodexHomeGrant {
  if (!value || typeof value !== 'object') return false
  const grant = value as Partial<CodexHomeGrant>
  return typeof grant.path === 'string' && isAbsolute(grant.path) && typeof grant.sessions === 'string' &&
    grant.sessions.startsWith(grant.path + sep) && typeof grant.identity === 'string' &&
    (grant.volume === undefined || typeof grant.volume === 'string')
}

function identity(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}

function parseIdentity(value: string) {
  const parts = value.split(':')
  if (parts.length !== 6 || !parts.every(part => /^(?:0|-?[1-9]\d*)$/u.test(part))) return
  const [homeDev, homeIno, homeBirth, sessionsDev, sessionsIno, sessionsBirth] = parts
  return { homeDev, homeIno, homeBirth, sessionsDev, sessionsIno, sessionsBirth }
}

export async function matchesSessionsHandle(grant: CodexHomeGrant, info: BigIntStats, fd: number) {
  const saved = parseIdentity(grant.identity)
  if (!saved || saved.sessionsIno !== String(info.ino) || saved.sessionsBirth !== String(info.birthtimeNs)) return false
  // 读到卷标识就必须一致；暂时读不到时退回按设备号核对，不比 5.22.3 宽松，也不因一次读取失败停掉目录。
  if (grant.volume) {
    const volume = await codexSessionBinding().volumeUuid(fd, info.dev)
    if (volume) return volume === grant.volume
  }
  return saved.sessionsDev === String(info.dev)
}

function checkSessions(path: string, sessions: string) {
  if (!sessions.startsWith(path + sep)) throw new Error('sessions 必须位于所选目录内')
}

function pinned(path: string, sessions: string, home: BigIntStats, logs: BigIntStats): CodexHomeGrant {
  if (!home.isDirectory() || !logs.isDirectory()) throw new Error('需要选择含 sessions 的 Codex 目录')
  return { path, sessions, identity: identity(home) + ':' + identity(logs) }
}

function needsVolume(saved?: CodexHomeGrant) {
  return !saved || !!saved.volume
}

function inspectHome(selected: string, saved?: CodexHomeGrant): CodexHomeGrant {
  const path = realpathSync(selected)
  const sessions = realpathSync(join(path, 'sessions'))
  checkSessions(path, sessions)
  const home = statSync(path, { bigint: true }), logs = statSync(sessions, { bigint: true })
  const grant = pinned(path, sessions, home, logs)
  if (needsVolume(saved)) {
    const { volumeUuidSync } = codexSessionBinding()
    const volume = volumeUuidSync(path, home.dev)
    if (volume && volume === volumeUuidSync(sessions, logs.dev)) grant.volume = volume
  }
  return grant
}

async function inspectHomeAsync(selected: string, checkAccess?: () => void, saved?: CodexHomeGrant): Promise<CodexHomeGrant> {
  checkAccess?.()
  const path = await realpath(selected)
  checkAccess?.()
  const sessions = await realpath(join(path, 'sessions'))
  checkSessions(path, sessions)
  checkAccess?.()
  const [home, logs] = await Promise.all([stat(path, { bigint: true }), stat(sessions, { bigint: true })])
  const grant = pinned(path, sessions, home, logs)
  if (needsVolume(saved)) {
    checkAccess?.()
    const { volumeUuid } = codexSessionBinding()
    const [volume, sessionsVolume] = await Promise.all([volumeUuid(path, home.dev), volumeUuid(sessions, logs.dev)])
    if (volume && volume === sessionsVolume) grant.volume = volume
  }
  return grant
}

export function pinCodexHome(selected: string) { return inspectHome(selected) }
export function pinCodexHomeAsync(selected: string, checkAccess?: () => void) { return inspectHomeAsync(selected, checkAccess) }

export function sameCodexHome(a: CodexHomeGrant, b: CodexHomeGrant): boolean {
  if (a.path !== b.path || a.sessions !== b.sessions) return false
  const first = parseIdentity(a.identity)
  if (!first) return false
  if (!a.volume || !b.volume) return a.identity === b.identity
  if (a.volume !== b.volume) return false
  const second = parseIdentity(b.identity)
  return !!second && first.homeIno === second.homeIno &&
    first.homeBirth === second.homeBirth && first.sessionsIno === second.sessionsIno && first.sessionsBirth === second.sessionsBirth
}

/** 复核已有授权：两边都有卷标识时必须一致；当前读不到卷标识时按六段身份全等核对。 */
export function matchesPinnedCodexHome(current: CodexHomeGrant, saved: CodexHomeGrant) {
  return sameCodexHome(current, saved)
}

export async function matchesCodexHome(grant: CodexHomeGrant, checkAccess?: () => void): Promise<boolean> {
  try { return matchesPinnedCodexHome(await inspectHomeAsync(grant.path, checkAccess, grant), grant) }
  catch (error) {
    checkAccess?.()
    if ((error as NodeJS.ErrnoException).code) throw error
    return false
  }
}

export function currentCodexHome(grant: CodexHomeGrant): boolean {
  try { return matchesPinnedCodexHome(inspectHome(grant.path, grant), grant) } catch { return false }
}
