import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { observedCommand } from './observed-command.ts'

const STDERR_TAIL_BYTES = 8 * 1024

const READONLY_HEADS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'nl', 'wc', 'stat', 'file', 'pwd', 'ls', 'tree',
  'find', 'fd', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'awk',
])
const READONLY_GIT_SUBCOMMANDS = new Set([
  'diff', 'log', 'show', 'status', 'branch', 'rev-parse', 'ls-files', 'blame', 'grep',
])
const TEST_COMMAND_PATTERN =
  /(?:^|[\s;&|()])(?:(?:pnpm|npm|yarn|bun)\s+(?:exec\s+|run\s+)?(?:test|vitest|jest|pytest|type-?check|lint|check|(?:vue-)?tsc)\b|(?:npx\s+)?(?:vitest|pytest|jest|eslint|(?:vue-)?tsc)\b|node\s+--test\b|(?:cargo|go)\s+test\b|(?:\S*\/)?check\.sh\b|\b(?:type-?check|lint)\b)/iu

interface FileCache<T> {
  ino: bigint
  size: number
  mtimeMs: number
  limit: number
  value: T
}

function cleanLine(text: string): string {
  return text.replace(/[\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim()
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
  return /^(?:(?:pnpm|npm|yarn|bun) (?:exec |run )?(?:test|vitest|jest|pytest|type-?check|lint|check|(?:vue-)?tsc|build)|(?:npx )?(?:vitest|pytest|jest|eslint|(?:vue-)?tsc)|node --test|(?:cargo|go) test|check\.sh|type-?check|lint)(?=[: ]|$)/u.exec(command)?.[0]
}

export function classifyCommand(command: string): 'test' | 'read' | 'command' {
  const trimmed = cleanLine(command)
  if (!trimmed) return 'command'
  // 认得出的按它说的算，构建是普通命令；只是查看的也不算检查，参数里提到检查的名字不作数。
  const observed = observedCommand(command)
  if (observed) return observed.scope === '构建' ? 'command' : 'test'
  if (!hasWriteRedirection(trimmed)) {
    const segments = trimmed.split(/\s*(?:&&|\|\||[|;])\s*/u).map(s => s.trim()).filter(Boolean)
    if (segments.length && segments.every(isReadonlySegment)) {
      const hasRealRead = segments.some(s => basename(s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/u, '').split(/\s+/u)[0]!) !== 'cd')
      if (hasRealRead) return 'read'
    }
  }
  if (TEST_COMMAND_PATTERN.test(trimmed)) return 'test'
  return 'command'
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
