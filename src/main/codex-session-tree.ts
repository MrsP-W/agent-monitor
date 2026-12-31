import { close, constants, fstat, read } from 'node:fs'
import { open } from 'node:fs/promises'
import { promisify } from 'node:util'
import { matchesSessionsHandle, type CodexHomeGrant } from './codex-home-grant.ts'
import { codexSessionBinding, type CodexSessionBinding } from './codex-session-binding.ts'

const statFd = promisify(fstat)
const readFd = promisify(read)
const closeFd = promisify(close)

async function withSessions<T>(grant: CodexHomeGrant, visit: (lookup: CodexSessionBinding['lookup'], fd: number) => Promise<T>, checkAccess?: () => void) {
  checkAccess?.()
  const root = await open(grant.sessions, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    checkAccess?.()
    const info = await root.stat({ bigint: true })
    checkAccess?.()
    if (!await matchesSessionsHandle(grant, info, root.fd)) {
      throw Error('Codex 目录身份已变更')
    }
    checkAccess?.()
    return await visit(codexSessionBinding().lookup, root.fd)
  } finally { await root.close() }
}

export async function openCodexLog(grant: CodexHomeGrant, subpath: string, checkAccess?: () => void) {
  return opened(await withSessions(grant, (lookup, root) => lookup(root, subpath, false), checkAccess))
}

function opened(fd: number) {
  return {
    fd,
    stat: () => statFd(fd, { bigint: true }),
    read: (buffer: Buffer, offset: number, length: number, position: number) => readFd(fd, buffer, offset, length, position),
    close: () => closeFd(fd),
  }
}

/** 从打开的目录逐级打开一个文件。链接和文件夹打不开；目录后来被换掉，读到的仍是原来那个里面的。 */
export async function openFrom(root: number, subpath: string) {
  return opened(await codexSessionBinding().lookup(root, subpath, false))
}

/** 从打开的目录逐级找到一个文件，只看属性。链接和文件夹打不开。 */
export async function statFrom(root: number, subpath: string) {
  const fd = await codexSessionBinding().lookup(root, subpath, false)
  try { return await statFd(fd, { bigint: true }) } finally { await closeFd(fd) }
}

export function listCodexDirectory(grant: CodexHomeGrant, subpath: string, checkAccess?: () => void) {
  return withSessions(grant, (lookup, root) => lookup(root, subpath, true), checkAccess)
}
