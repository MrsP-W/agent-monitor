import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { recordWrites } from './write-gate.ts'
import { maxGroupFileBytes, type GroupAttach, type GroupFile } from '../shared/dispatch.ts'
import { uuid } from './chat-cli.ts'

/** 直接给 Claude 看图的单张图片上限。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export type GroupAttachInput = { path: string } | { name: string; bytes: Uint8Array }

/** 按文件开头魔数判定是否为可直接给 Claude 看的图片，超过 5 MB 一律按普通文件处理。 */
export function detectImageMediaType(bytes: Uint8Array, size: number): ImageMediaType | null {
  if (size <= 0 || size > MAX_IMAGE_BYTES) return null
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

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
