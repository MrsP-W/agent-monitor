import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { recordWrites } from './write-gate.ts'
import { maxGroupFileBytes, type GroupAttach, type GroupFile } from '../shared/dispatch.ts'
import { uuid } from './chat-cli.ts'
import { detectImageMediaType, type GroupAttachInput } from './groups.ts'

export const privateFile = { mode: 0o600, dirMode: 0o700 }

// 和项目群使用同一字节上限，截短时保留扩展名，不能把系统路径当作附件名。
function fileName(raw: string) {
  const cleaned = raw.replace(/[/\\\u0000-\u001f\u007f]+/gu, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file'
  if (Buffer.byteLength(cleaned) <= 200) return cleaned
  const ext = extname(cleaned)
  const suffix = Buffer.byteLength(ext) <= 32 ? ext : ''
  let kept = ''
  for (const ch of cleaned) {
    if (Buffer.byteLength(kept + ch + suffix) > 200) break
    kept += ch
  }
  return kept + suffix
}

async function readSource(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile()) return 'failed'
    if (info.size > maxGroupFileBytes) return 'too-big'
    const parts: Buffer[] = []
    let size = 0
    for await (const part of handle.createReadStream({ autoClose: false })) {
      size += part.length
      if (size > maxGroupFileBytes) return 'too-big'
      parts.push(part)
    }
    return Buffer.concat(parts, size)
  } finally { await handle.close() }
}

export class DraftFiles {
  private drafts = new Map<string, { file: GroupFile; path: string }>()
  constructor(private store: string) {}

  async attach(source: GroupAttachInput): Promise<GroupAttach> {
    try {
      if ('path' in source && !isAbsolute(source.path)) return 'failed'
      const raw = 'path' in source ? basename(source.path) : source.name
      if (raw.length > 4096 || raw.includes('\0')) return 'failed'
      const bytes = 'path' in source ? await readSource(source.path) : source.bytes
      if (typeof bytes === 'string') return bytes
      if (bytes.byteLength > maxGroupFileBytes) return 'too-big'
      const id = randomUUID(), path = join(this.store, 'drafts', id)
      const file: GroupFile = { id, name: fileName(raw), size: bytes.byteLength, kind: detectImageMediaType(bytes, bytes.byteLength) ? 'image' : 'file' }
      await recordWrites.write(() => writeFileAtomic(path, bytes, privateFile))
      this.drafts.set(id, { file, path })
      return file
    } catch { return 'failed' }
  }

  get(id: unknown) { return uuid(id) ? this.drafts.get(id) : undefined }

  async discard(id: unknown) {
    const draft = this.get(id)
    if (!draft) return false
    await recordWrites.write(() => rm(draft.path, { force: true }))
    this.drafts.delete(draft.file.id)
    return true
  }

  async clear() {
    await Promise.all([...this.drafts.keys()].map(id => this.discard(id)))
  }
}
