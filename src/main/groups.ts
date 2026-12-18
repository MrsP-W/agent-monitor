import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { appendFile, lstat, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { types } from 'node:util'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText, openAsks, type DispatchRun, type GroupAttach, type GroupChat, type GroupFile, type GroupInfo, type GroupMessage, type GroupSay, type GroupsSnapshot } from '../shared/dispatch.ts'
import type { ClaudeProjects } from './claude-projects.ts'
import type { ChatCli } from './chat-cli.ts'
import { classify } from './chat-output.ts'
import { stopGroup } from './chat.ts'
import type { Dispatch } from './dispatch.ts'
import type { RoleChoice } from './roles.ts'

/** 全部说完、没有活在后台时，多等一会儿再收掉进程：总指挥接着说就不用重开。 */
const IDLE_MS = 20_000
const SWEEP_MS = 3_000
const KEEP = 400
/** 点了通知后这么久内都告诉页面；左栏每 15 秒才来取一次，要比它长。 */
const FOCUS_MS = 40_000
/** 进程刚没、退出记录还没写好的那一会儿，不急着说它出错。 */
const LOST_MS = 10_000
/** 退出时最多等这么久，停不下来也要让应用关掉。 */
const QUIT_MS = 20_000
/** 直接给 Claude 看图的单张图片上限。 */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/** 缩略图长边上限（像素）。 */
const PREVIEW_MAX_EDGE = 480
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const KEY_HASH = /^[0-9a-f]{24}$/u

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export type GroupAttachInput = { path: string } | { name: string; bytes: Uint8Array }

/** 仅依赖 nativeImage 缩图用到的最小接口，避免主逻辑直接绑定 Electron。 */
export interface PreviewNativeImage {
  createFromPath(path: string): {
    isEmpty(): boolean
    getSize(): { width: number; height: number }
    resize(options: { width?: number; height?: number }): { toDataURL(): string }
    toDataURL(): string
  }
}

/** 用 Electron nativeImage 把图片缩到长边不超过 480 像素并返回 data: 地址。 */
export function renderPreviewImage(nativeImage: PreviewNativeImage | undefined, filePath: string): string | null {
  if (!nativeImage) return null
  try {
    const image = nativeImage.createFromPath(filePath)
    if (image.isEmpty()) return null
    const { width, height } = image.getSize()
    if (!width || !height) return null
    const scaled = Math.max(width, height) > PREVIEW_MAX_EDGE
      ? image.resize(width >= height ? { width: PREVIEW_MAX_EDGE } : { height: PREVIEW_MAX_EDGE })
      : image
    const url = scaled.toDataURL()
    return url.startsWith('data:') ? url : null
  } catch {
    return null
  }
}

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

/** 去掉路径分隔符和控制字符，避免越界或非法文件名。 */
function sanitizeFileName(raw: string): string {
  const cleaned = raw.replace(/[/\\\u0000-\u001f\u007f]+/gu, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file'
  if (Buffer.byteLength(cleaned, 'utf8') <= 200) return cleaned
  const ext = extname(cleaned)
  const safeExt = ext && Buffer.byteLength(ext, 'utf8') <= 32 ? ext : ''
  const stem = safeExt ? cleaned.slice(0, -safeExt.length) : cleaned
  const maxStemBytes = 200 - Buffer.byteLength(safeExt, 'utf8')
  let kept = ''
  for (const ch of stem) {
    if (Buffer.byteLength(kept + ch, 'utf8') > maxStemBytes) break
    kept += ch
  }
  const result = (kept || 'file') + safeExt
  return result === '.' || result === '..' ? 'file' : result
}

async function readBoundedFile(path: string, limit: number): Promise<Buffer | 'too-big' | 'failed'> {
  let handle
  try {
    const pre = await stat(path)
    if (!pre.isFile()) return 'failed'
    if (pre.size > limit) return 'too-big'
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile()) return 'failed'
    if (info.size > limit) return 'too-big'
    const chunks: Buffer[] = []
    let total = 0
    const scratch = Buffer.allocUnsafe(Math.min(Math.max(info.size, 1), 256 * 1024))
    for (;;) {
      const { bytesRead } = await handle.read(scratch, 0, scratch.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > limit) return 'too-big'
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }
    return Buffer.concat(chunks, total)
  } catch {
    return 'failed'
  } finally {
    await handle?.close().catch(() => {})
  }
}

interface StoredFile {
  keyHash: string
  path: string
  file: GroupFile
  mediaType: ImageMediaType | null
}

/** 群里的规矩。只补群聊怎么说话，怎么分工仍按总指挥自己的规则文件。 */
const groupRules = `你在「Agent 监控台」的项目群里。群成员：总指挥（就是你的用户本人）、你（Claude Code，负责分工）、Codex、Antigravity。总指挥在群里说一句话，你按他的分工规则安排三家干活，谁做完谁自己汇报。

只有以下面四种标签开头的话会发到群里，别的话总指挥看不到。标签单独起头，一次只发一条，用不懂技术也看得懂的大白话，不写文件名和命令：
【分工】动手前发一次。第一行一句话说你的判断，然后每家一行，没活的不写：
- Codex：做什么
- Antigravity：做什么
- Claude Code：你自己做什么
【汇报】你自己那一份做完时发：做了什么、结果怎样，两三句。
【等你拍板】有事非他定不可时发：第一行是问题，接着说清各选项的后果和你的建议，最后每个选项一行「- 选项」，推荐的放第一个，最多四个，每个不超过 12 个字。发完就结束这一回合，等他回话。不要用提问工具。
【总结】全部做完后发一句：做成了什么、要不要他做什么。不重复各家说过的。

删数据、停服、花钱、对外发消息、改产品方向、新建或轮换密钥、修改权限，这几类事动手前必须先发【等你拍板】，他在群里同意了再做；也不要派给别人去做。

派活：用后台方式跑派活命令（run_in_background），派完就结束这一回合，活结束时你会收到通知，不要轮询。每份任务末尾都加上这一句：「交回的报告第一行以『给总指挥：』开头，用两三句不懂技术也看得懂的话说做了什么、结果怎样。」
Codex 和 Antigravity 的汇报会自动以它们自己的名字发到群里，你不转述。
他写 @Codex、@Antigravity 或 @Claude Code 点名时，那件活就交给点到的那家，不改派；没点名的按分工规则来。
一句话就能答的问题，或你自己几步就能做完的小事，不发【分工】，做完直接发【汇报】。`

/** 群里的规矩加上分工页选的界面模型。 */
export function rulesWith(ui: RoleChoice): string {
  const picks = [...ui.model === 'default' ? [] : [`model 填 ${ui.model}`], ...ui.effort === 'default' || !ui.effort ? [] : [`effort 填 ${ui.effort}`]]
  return picks.length ? `${groupRules}\n\n总指挥没点名让谁做时，做界面和视觉的活交给子 Agent（Agent 工具的 ${picks.join('，')}），你负责说清要求和验收。几行以内的样式小改自己做。` : groupRules
}

type Speech = Pick<GroupMessage, 'kind' | 'text' | 'tasks' | 'options'>
const KINDS = { 分工: 'plan', 汇报: 'report', 等你拍板: 'ask', 总结: 'summary' } as const
const bullet = /^\s*[-*•]\s+(.+?)\s*$/u
const bare = (text: string) => text.replace(/\*\*/gu, '').trim()

/** 把 Claude 说的一段话按标签拆成群消息；标签前面的话不发。 */
export function parseSpeech(text: string): Speech[] {
  const parts = text.split(/^[ \t>*#]*【(分工|汇报|等你拍板|总结)】(?:\*\*)?[ \t]*[：:]?/mu)
  const speeches: Speech[] = []
  for (let i = 1; i < parts.length; i += 2) {
    const kind = KINDS[parts[i] as keyof typeof KINDS]
    const lines = parts[i + 1]!.trim().split('\n')
    if (kind === 'plan') {
      const tasks: NonNullable<GroupMessage['tasks']> = [], rest: string[] = []
      for (const line of lines) {
        const item = /^(Codex|Antigravity|Claude Code|Claude)\s*[：:]\s*(.+)$/iu.exec(bare(bullet.exec(line)?.[1] ?? ''))
        if (item) tasks.push({ from: item[1]!.toLowerCase().split(' ')[0] as 'codex' | 'antigravity' | 'claude', text: item[2]! })
        else rest.push(line)
      }
      speeches.push({ kind, text: rest.join('\n').trim(), ...(tasks.length && { tasks }) })
    } else if (kind === 'ask') {
      const options: string[] = []
      while (lines.length > 1) {
        const item = bullet.exec(lines.at(-1)!)
        if (!item && lines.at(-1)!.trim()) break
        if (item) options.unshift(bare(item[1]!))
        lines.pop()
      }
      speeches.push({ kind, text: lines.join('\n').trim(), ...(options.length && { options: options.slice(0, 4) }) })
    } else speeches.push({ kind, text: lines.join('\n').trim() })
  }
  return speeches.filter(item => item.text || item.tasks || item.options)
}

/** 报告里写给总指挥的那几句；没按要求写的取第一段。 */
export function plainReport(report: string): string {
  const named = /(?:^|\n)[ \t>*#-]*给总指挥[：:]\s*(?:\*\*)?\s*([\s\S]+?)(?:\n\s*\n|$)/u.exec(report)?.[1]
  const first = report.split(/\n\s*\n/u).map(part => part.split('\n').filter(line => !/^\s*(?:#|```|\||---)/u.test(line)).join('\n').trim()).find(Boolean)
  const text = bare(named ?? first ?? '')
  return text.length > 400 ? text.slice(0, 400).trimEnd() + '…' : text
}

interface Entry { dir: string; session?: string; /** 在这里手动加的文件夹。 */ added?: string }
const modelArgs = ({ lead, ui }: { lead: RoleChoice; ui: RoleChoice }) => ['--append-system-prompt', rulesWith(ui),
  ...lead.model === 'default' ? [] : ['--model', lead.model], ...lead.effort === 'default' || !lead.effort ? [] : ['--effort', lead.effort]]

interface Live {
  child: ChildProcessWithoutNullStreams
  /** 开起来时用的模型参数；分工页改了就不再一样。 */
  models: string[]
  /** 正在说话或动手的这一回合。 */
  turn?: { startedAt: number; lastAt: number; text: string }
  /** 这一回合是总指挥说话引起的，而且还没往群里发过东西。 */
  owed: boolean
  last: string
  tasks: number
  halted: boolean
  closing: boolean
  idle?: NodeJS.Timeout
  /** 总指挥的话正在送进去；它的回音要排在这句话后面。 */
  sending: Promise<unknown>
  exited: Promise<void>
}

export interface GroupsOptions {
  /** 群聊记录放哪里。 */
  store: string
  home: string
  dispatch: Pick<Dispatch, 'state' | 'detail' | 'stop' | 'pickFolder'>
  projects: Pick<ClaudeProjects, 'read'>
  cli: Pick<ChatCli, 'available' | 'root'>
  disabled: () => readonly string[]
  /** 分工页里给分工和做界面选的模型。 */
  roles: () => Promise<{ lead: RoleChoice; ui: RoleChoice }>
  /** 这台电脑的派活脚本会不会读分工配置。 */
  configurable: () => Promise<boolean>
  /** 等拍板、全做完、出错时告诉总指挥。 */
  notify: (key: string, name: string, message: GroupMessage) => void
  /** 为图片附件生成缩略图（data: 地址）。 */
  previewImage?: (path: string) => string | null
  /** 用系统默认程序打开附件，成功返回空串，失败返回错误原因。 */
  openPath?: (path: string) => Promise<string>
  now?: () => number
  idleMs?: number
  lostMs?: number
}

/** 项目群：一个项目一段一直接着说的 Claude 对话，由它给三家分工；群聊记录自己存一份。 */
export class Groups {
  private entries: Promise<Record<string, Entry>> | undefined
  private readonly messages = new Map<string, Promise<GroupMessage[]>>()
  private readonly live = new Map<string, Live>()
  private readonly turns = new Map<string, Promise<unknown>>()
  private readonly attachments = new Map<string, StoredFile>()
  private sweeping: Promise<DispatchRun[]> | undefined
  private swept = 0
  private timer: NodeJS.Timeout | undefined
  private names = new Map<string, string>()
  /** 页面上写的是哪个文件夹，就一直在哪个文件夹开工，不随左栏新对话变。 */
  private readonly dirs = new Map<string, string>()
  private readonly lost = new Map<string, number>()
  /** 派出去的活还在跑的群。 */
  private running = new Set<string>()
  /** 话刚说出去、还没送到的群：这时退出也要先问。 */
  private readonly starting = new Set<string>()
  private saving: Promise<unknown> = Promise.resolve()
  private focused: { key: string; at: number } | undefined
  private closed = false
  private readonly now: () => number
  constructor(private readonly options: GroupsOptions) { this.now = options.now ?? Date.now }

  get count() { return new Set([...this.starting, ...this.running, ...[...this.live].filter(([, item]) => item.turn || item.tasks > 0).map(([key]) => key)]).size }
  /** 点了这个群的通知：页面下一次来取时带上，直接切过去。 */
  focus(key: string) { this.focused = { key, at: this.now() } }

  private get indexPath() { return join(this.options.store, 'groups.json') }
  private index(): Promise<Record<string, Entry>> {
    return this.entries ??= readFile(this.indexPath, 'utf8').then(text => JSON.parse(text) as Record<string, Entry>, error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      this.entries = undefined
      throw error
    })
  }
  /** 几个群同时存时排队，每次都写最新的一整份。 */
  private save() {
    const saved = this.saving.catch(() => {}).then(async () => writeFileAtomic(this.indexPath, JSON.stringify(await this.index()), { mode: 0o600, dirMode: 0o700 }))
    this.saving = saved
    return saved
  }
  private keyHash(key: string) { return createHash('sha256').update(key).digest('hex').slice(0, 24) }
  private logPath(key: string) { return join(this.options.store, this.keyHash(key) + '.jsonl') }
  private get filesRoot() { return join(this.options.store, 'files') }

  private async inspectStoredFile(keyHash: string, id: string): Promise<StoredFile | null> {
    const dir = join(this.filesRoot, keyHash, id)
    const dirInfo = await lstat(dir).catch(() => null)
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null
    // 写入时的临时文件叫「原名.12位十六进制.tmp」，只跳过它；用户自己的 .tmp 文件照常找回。
    const names = (await readdir(dir).catch((): string[] => [])).filter(name => !/.\.[0-9a-f]{12}\.tmp$/u.test(name))
    for (const name of names) {
      const filePath = join(dir, name)
      if (dirname(filePath) !== dir || basename(filePath) !== name) continue
      const info = await lstat(filePath).catch(() => null)
      if (!info || info.isSymbolicLink() || !info.isFile() || info.size > maxGroupFileBytes) continue
      let head = Buffer.alloc(0)
      if (info.size > 0) {
        let handle
        try {
          handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
          const buf = Buffer.alloc(Math.min(12, info.size))
          const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
          head = buf.subarray(0, bytesRead)
        } catch {
          continue
        } finally {
          await handle?.close().catch(() => {})
        }
      }
      const mediaType = detectImageMediaType(head, info.size)
      const record: StoredFile = {
        keyHash,
        path: filePath,
        file: { id, name, kind: mediaType ? 'image' : 'file', size: info.size },
        mediaType,
      }
      this.attachments.set(id, record)
      return record
    }
    return null
  }

  private async lookupFile(id: string, key?: string): Promise<StoredFile | null> {
    if (!FILE_ID.test(id)) return null
    const expectedHash = key === undefined ? undefined : this.keyHash(key)
    const cached = this.attachments.get(id)
    if (cached) {
      if (expectedHash !== undefined && cached.keyHash !== expectedHash) return null
      const info = await lstat(cached.path).catch(() => null)
      if (info && !info.isSymbolicLink() && info.isFile() && info.size === cached.file.size) return cached
      this.attachments.delete(id)
    }
    if (expectedHash !== undefined) return this.inspectStoredFile(expectedHash, id)
    const rootInfo = await lstat(this.filesRoot).catch(() => null)
    if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null
    for (const hash of await readdir(this.filesRoot).catch(() => [])) {
      if (!KEY_HASH.test(hash)) continue
      const hashInfo = await lstat(join(this.filesRoot, hash)).catch(() => null)
      if (!hashInfo || hashInfo.isSymbolicLink() || !hashInfo.isDirectory()) continue
      const found = await this.inspectStoredFile(hash, id)
      if (found) return found
    }
    return null
  }

  async attach(key: string, source: GroupAttachInput): Promise<GroupAttach> {
    if (this.closed || this.options.disabled().includes('claude')) return 'failed'
    if (!(await this.list()).some(item => item.key === key)) return 'failed'
    let bytes: Uint8Array
    let rawName: string
    if ('path' in source) {
      if (typeof source.path !== 'string' || !source.path || source.path.includes('\0') || !isAbsolute(source.path)) return 'failed'
      const read = await readBoundedFile(source.path, maxGroupFileBytes)
      if (typeof read === 'string') return read
      bytes = read
      rawName = basename(source.path)
    } else {
      if (typeof source.name !== 'string' || source.name.includes('\0') || !types.isUint8Array(source.bytes)) return 'failed'
      if (source.bytes.byteLength > maxGroupFileBytes) return 'too-big'
      bytes = source.bytes
      rawName = source.name
    }
    const name = sanitizeFileName(rawName)
    const id = randomUUID()
    const hash = this.keyHash(key)
    const dir = join(this.filesRoot, hash, id)
    const targetPath = join(dir, name)
    if (dirname(targetPath) !== dir || basename(targetPath) !== name) return 'failed'
    try {
      await writeFileAtomic(targetPath, bytes, { mode: 0o600, dirMode: 0o700 })
    } catch {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      return 'failed'
    }
    const mediaType = detectImageMediaType(bytes, bytes.byteLength)
    const file: GroupFile = { id, name, kind: mediaType ? 'image' : 'file', size: bytes.byteLength }
    this.attachments.set(id, { keyHash: hash, path: targetPath, file, mediaType })
    return file
  }

  async preview(id: string): Promise<string | null> {
    if (this.closed || !this.options.previewImage) return null
    const found = await this.lookupFile(id)
    if (!found || found.file.kind !== 'image') return null
    try {
      const url = this.options.previewImage(found.path)
      return typeof url === 'string' && url.startsWith('data:') ? url : null
    } catch {
      return null
    }
  }

  async openFile(id: string): Promise<boolean> {
    if (this.closed || !this.options.openPath) return false
    const found = await this.lookupFile(id)
    if (!found) return false
    try {
      return (await this.options.openPath(found.path)) === ''
    } catch {
      return false
    }
  }
  private log(key: string) {
    let list = this.messages.get(key)
    if (!list) this.messages.set(key, list = readFile(this.logPath(key), 'utf8').then(text => text.split('\n').flatMap(line => {
      try { return line ? [JSON.parse(line) as GroupMessage] : [] } catch { return [] }
    }), () => []))
    return list
  }
  private async sorted(key: string) { return [...await this.log(key)].sort((a, b) => a.at - b.at) }
  private async post(key: string, message: Omit<GroupMessage, 'id' | 'at'> & { at?: number }) {
    const full: GroupMessage = { id: randomUUID(), at: this.now(), ...message }
    const list = await this.log(key)
    try {
      await mkdir(this.options.store, { recursive: true, mode: 0o700 })
      await appendFile(this.logPath(key), JSON.stringify(full) + '\n', { mode: 0o600 })
    } catch (error) {
      // 总指挥的话已经送到了，记录没存上也照样显示，不能让他再发一遍。
      if (full.from !== 'me') throw error
    }
    list.push(full)
    if (full.kind === 'ask' || full.kind === 'summary' || (full.kind === 'failed' && full.from === 'claude')) this.options.notify(key, this.names.get(key) ?? basename((await this.index())[key]?.dir ?? ''), full)
  }

  /** 左栏里的项目，加上在这里手动加的文件夹。 */
  private async list(): Promise<{ key: string; name: string; dir: string }[]> {
    const index = await this.index()
    const groups: { key: string; name: string; dir: string }[] = []
    for (const project of await this.options.projects.read()) {
      const shown = project.chats.filter(chat => !chat.hidden)
      if (!shown.length && project.key.startsWith('dir:') && !index[project.key]) continue
      // 按文件夹成的群就用那个文件夹；自己建的分组里可能有几个，用对话最多的那个。
      const counts = new Map<string, number>()
      for (const chat of shown.length ? shown : project.chats) counts.set(chat.dir, (counts.get(chat.dir) ?? 0) + 1)
      const dir = index[project.key]?.dir ?? this.dirs.get(project.key) ?? (project.key.startsWith('dir:') ? project.key.slice(4) : undefined) ?? [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
      if (!dir) continue
      this.dirs.set(project.key, dir)
      groups.push({ key: project.key, name: project.name, dir })
    }
    for (const [key, entry] of Object.entries(index)) if (entry.added && !groups.some(group => group.key === key)) groups.push({ key, name: entry.added, dir: entry.dir })
    this.names = new Map(groups.map(group => [group.key, group.name]))
    return groups
  }

  /** 三家各自汇报：哪件活结束了，就用那一家的名字发到派它的群里。 */
  private sweep(): Promise<DispatchRun[]> {
    if (this.sweeping && this.now() - this.swept < 1_500) return this.sweeping
    this.swept = this.now()
    const prior = this.sweeping
    return this.sweeping = (async () => {
      await prior?.catch(() => {})
      const runs = (await this.options.dispatch.state())?.runs ?? []
      for (const id of this.lost.keys()) if (!runs.some(run => run.id === id && run.state === 'lost')) this.lost.delete(id)
      const settled = (run: DispatchRun) => {
        if (run.state !== 'lost') return run.state !== 'running'
        if (!this.lost.has(run.id)) this.lost.set(run.id, this.now())
        return this.now() - this.lost.get(run.id)! >= (this.options.lostMs ?? LOST_MS)
      }
      const running = new Set<string>()
      for (const [key, entry] of Object.entries(await this.index())) {
        if (!entry.session) continue
        if (runs.some(run => run.session === entry.session && run.state === 'running')) running.add(key)
        const posted = new Map((await this.log(key)).map(message => [message.run, message.kind]))
        const ended = runs.filter(run => run.session === entry.session && // 先前以为断了、后来读到做完的，补一条汇报。
          (!posted.has(run.id) || (posted.get(run.id) === 'failed' && run.state === 'done')) && settled(run)).sort((a, b) => (a.endedAt ?? a.lastAt) - (b.endedAt ?? b.lastAt))
        for (const run of ended) {
          const report = run.state === 'done' ? plainReport((await this.options.dispatch.detail(run.id))?.report ?? '') : ''
          await this.post(key, { from: run.agent, at: run.endedAt ?? run.lastAt, run: run.id,
            kind: run.state === 'done' ? 'report' : run.state === 'stopped' ? 'stopped' : 'failed',
            text: run.state === 'done' ? report || `「${run.title}」做完了。` : run.state === 'stopped' ? `「${run.title}」已停下，已经改的文件留着。` : `「${run.title}」出错没做完。想重做或换个做法，在下面说一句就行。` })
        }
      }
      this.running = running
      return runs
    })()
  }

  async groups(): Promise<GroupsSnapshot | null> {
    if (this.options.disabled().includes('claude') || !await this.options.dispatch.state()) return null
    const runs = await this.sweep(), index = await this.index()
    const groups = await Promise.all((await this.list()).map(async ({ key, name, dir }): Promise<GroupInfo> => {
      const messages = await this.sorted(key), session = index[key]?.session, live = this.live.get(key)
      return { key, name, dir, ...(messages.length && { last: messages.at(-1)! }), waiting: openAsks(messages).size > 0,
        busy: !!live?.turn || !!live?.tasks || (!!session && runs.some(run => run.session === session && run.state === 'running')) }
    }))
    return { at: this.now(), groups, ...(this.focused && this.now() - this.focused.at < FOCUS_MS && { focus: this.focused }), ...(await this.options.configurable() && { roles: true as const }) }
  }

  async chat(key: string): Promise<GroupChat | null> {
    if (this.options.disabled().includes('claude') || !(await this.list()).some(group => group.key === key)) return null
    const runs = await this.sweep(), session = (await this.index())[key]?.session, turn = this.live.get(key)?.turn
    return { key, messages: (await this.sorted(key)).slice(-KEEP),
      runs: session ? runs.filter(run => run.session === session && run.state === 'running') : [], ...(turn && { claude: { ...turn } }) }
  }

  async addFolder(): Promise<string | null> {
    const picked = await this.options.dispatch.pickFolder()
    if (!picked) return null
    // 选的就是要开工的地方，工作树也照选的来，不并到主项目。
    const dir = picked, key = 'dir:' + dir
    if (!(await this.list()).some(group => group.key === key)) {
      const index = await this.index()
      index[key] = { ...index[key], dir, added: basename(dir) || dir }
      await this.save()
    }
    return key
  }

  say(key: string, text: string, ask?: string, files?: readonly string[]): Promise<GroupSay> {
    const words = text.trim()
    const fileIds = files ?? []
    if (this.closed || words.length > maxGroupText || words.includes('\0') || fileIds.length > maxGroupFiles) return Promise.resolve('failed')
    if (!words && !fileIds.length) return Promise.resolve('failed')
    if (ask !== undefined && !words) return Promise.resolve('failed')
    if (fileIds.some(id => typeof id !== 'string' || !FILE_ID.test(id))) return Promise.resolve('failed')
    // 同一个群连着说几句时按顺序送，免得开出两个进程。
    const turn = (this.turns.get(key) ?? Promise.resolve()).then(() => this.deliver(key, words, ask, fileIds)).catch((): GroupSay => 'failed')
    this.turns.set(key, turn)
    this.starting.add(key)
    void turn.then(() => { if (this.turns.get(key) === turn) this.starting.delete(key) })
    return turn
  }

  private async deliver(key: string, text: string, ask?: string, fileIds: readonly string[] = []): Promise<GroupSay> {
    if (this.closed || this.options.disabled().includes('claude')) return 'failed'
    const group = (await this.list()).find(item => item.key === key)
    if (!group) return 'failed'
    // 点的是哪一题就说清是哪一题，几个问题同时在等时不会答串。
    const asked = ask === undefined ? undefined : (await this.log(key)).find(message => message.id === ask)
    if (ask !== undefined && (!asked || !openAsks(await this.sorted(key)).has(ask))) return 'failed'
    const attached: { item: StoredFile; base64?: string }[] = []
    for (const id of fileIds) {
      const item = await this.lookupFile(id, key)
      if (!item) return 'failed'
      if (item.file.kind === 'image' && item.mediaType) {
        const raw = await readBoundedFile(item.path, MAX_IMAGE_BYTES)
        if (typeof raw === 'string' || !detectImageMediaType(raw, raw.byteLength)) return 'failed'
        attached.push({ item, base64: raw.toString('base64') })
      } else {
        attached.push({ item })
      }
    }
    const baseText = asked ? `你问的这一条：\n${bare(asked.text)}\n\n我选：${text}` : text
    const attachmentText = attached.length ? '附件：\n' + attached.map(({ item }) => `- ${item.file.name}：${item.path}`).join('\n') : ''
    const words = baseText && attachmentText ? `${baseText}\n\n${attachmentText}` : baseText || attachmentText
    const content: ({ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: ImageMediaType; data: string } })[] = [
      { type: 'text', text: words },
      ...attached.flatMap(({ item, base64 }) => base64 && item.mediaType
        ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: item.mediaType, data: base64 } }]
        : []),
    ]
    let live = this.live.get(key)
    // 歇着的进程还用着旧模型时先收掉，按新选的重开；正在干的不打断。
    if (live && !live.turn && !live.tasks && !live.closing && modelArgs(await this.options.roles()).join('\n') !== live.models.join('\n')) { live.closing = true; live.child.stdin.end() }
    if (live?.closing || live?.halted) { await live.exited; live = undefined }
    if (!live) {
      if (!(await stat(group.dir).catch(() => null))?.isDirectory()) return 'folder-missing'
      const started = await this.start(key, group.dir)
      if (typeof started === 'string') return started
      live = started
    }
    clearTimeout(live.idle)
    live.owed = true
    live.turn ??= { startedAt: this.now(), lastAt: this.now(), text: '' }
    const at = this.now(), target = live
    const savedFiles = attached.map(({ item }) => item.file)
    const sending = (async () => {
      const sent = await Promise.race([target.exited.then(() => false), new Promise<boolean>(resolve => {
        target.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n', error => resolve(!error))
      })])
      if (sent) await this.post(key, { from: 'me', kind: 'say', text, at, ...(ask !== undefined && { answer: ask }), ...(savedFiles.length && { files: savedFiles }) })
      return sent
    })()
    live.sending = sending.catch(() => {})
    return await sending ? 'ok' : 'failed'
  }

  private async recorded(session: string) {
    const root = join(await this.options.cli.root('claude'), 'projects')
    for (const name of await readdir(root).catch(() => [])) if (await stat(join(root, name, session + '.jsonl')).catch(() => null)) return true
    return false
  }

  private async start(key: string, dir: string): Promise<Live | GroupSay> {
    const { binary, state, env } = await this.options.cli.available('claude', await this.options.cli.root('claude'), dir)
    if (!binary || !env || !state.available) return state.problem === 'not-installed' || !binary ? 'not-installed' : 'signed-out'
    const index = await this.index(), entry = index[key] ??= { dir }
    // Claude 会清掉放久了的对话记录，接不上时在同一个群里另起一段。
    const resume = entry.session !== undefined && await this.recorded(entry.session)
    if (!resume) { entry.session = randomUUID(); entry.dir = dir; await this.save() }
    const models = modelArgs(await this.options.roles())
    // 不指定权限模式，沿用总指挥自己的 Claude 设置；没有人能点「允许」，所以要问的一律拒绝，不挂着等。
    const child = spawn(binary.path, ['-p', '--permission-prompts', 'none', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      ...models, '--disallowedTools', 'AskUserQuestion', resume ? '--resume' : '--session-id', entry.session!], { cwd: dir, env, stdio: 'pipe', detached: true })
    const spawned = await new Promise<boolean>(resolve => { child.once('spawn', () => resolve(true)); child.once('error', () => resolve(false)) })
    if (!spawned) return 'failed'
    const live: Live = { child, models, owed: false, last: '', tasks: 0, sending: Promise.resolve(), halted: false, closing: false, exited: new Promise(resolve => child.once('close', () => resolve())) }
    this.live.set(key, live)
    this.timer ??= setInterval(() => { void this.sweep().catch(() => {}) }, SWEEP_MS)
    child.stdin.on('error', () => {})
    let buffer = '', errors = ''
    let queue = Promise.resolve()
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()!
      for (const line of lines) queue = queue.then(() => this.event(key, live, line)).catch(() => {})
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-4000) })
    child.once('close', () => {
      clearTimeout(live.idle)
      queue = queue.then(async () => {
        await live.sending
        if (this.live.get(key) === live) this.live.delete(key)
        if (!this.live.size) { clearInterval(this.timer); this.timer = undefined }
        if (!live.halted && (live.turn || live.tasks > 0)) await this.post(key, { from: 'claude', kind: 'failed', text: failure(errors) })
        this.swept = 0
        await this.sweep()
      }).catch(() => {})
    })
    return live
  }

  private async event(key: string, live: Live, line: string) {
    let row
    try { row = JSON.parse(line) } catch { return }
    await live.sending
    if (!row || typeof row !== 'object' || live.halted) return
    if (row.type === 'system' && row.subtype === 'background_tasks_changed' && Array.isArray(row.tasks)) {
      live.tasks = row.tasks.length
      // 先让做完的那家自己汇报，再轮到 Claude 接着说。
      this.swept = 0
      await this.sweep().catch(() => {})
      this.rest(live)
      return
    }
    if (row.type === 'system' && row.subtype === 'init') { clearTimeout(live.idle); live.turn ??= { startedAt: this.now(), lastAt: this.now(), text: '' }; return }
    // 子代理说的话不算它自己说的。
    if (row.type === 'assistant' && !row.parent_tool_use_id && Array.isArray(row.message?.content) && row.message.model !== '<synthetic>') {
      live.turn ??= { startedAt: this.now(), lastAt: this.now(), text: '' }
      live.turn.lastAt = this.now()
      for (const block of row.message.content) {
        if (block?.type === 'tool_use' && typeof block.input?.description === 'string') live.turn.text = block.input.description.slice(0, 120)
        if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) continue
        const speeches = parseSpeech(block.text)
        live.last = speeches.length ? '' : block.text.trim()
        if (!speeches.length) live.turn.text = live.last.split('\n')[0]!.slice(0, 120)
        for (const speech of speeches) { await this.post(key, { from: 'claude', ...speech }); live.owed = false }
      }
    }
    if (row.type !== 'result') return
    if (row.is_error === true || (typeof row.subtype === 'string' && row.subtype !== 'success')) {
      await this.post(key, { from: 'claude', kind: 'failed', text: failure([row.subtype, row.result, ...Array.isArray(row.errors) ? row.errors : []].join('\n')) })
    } else if (live.last && (live.owed || live.tasks === 0)) {
      // 没按标签说话的回答也要让总指挥看到；只是在等活交回时的自言自语不发。
      await this.post(key, { from: 'claude', kind: 'say', text: live.last })
    }
    live.owed = false
    live.last = ''
    delete live.turn
    this.rest(live)
  }

  private rest(live: Live) {
    clearTimeout(live.idle)
    if (live.turn || live.tasks > 0 || live.closing) return
    live.idle = setTimeout(() => { live.closing = true; live.child.stdin.end() }, this.options.idleMs ?? IDLE_MS)
  }

  async halt(key: string, text = '都停下了，已经改的文件留着。再说一句就接着干。'): Promise<boolean> {
    const live = this.live.get(key), session = (await this.index())[key]?.session
    const runs = session ? ((await this.options.dispatch.state())?.runs ?? []).filter(run => run.session === session && run.state === 'running') : []
    if (!live && !runs.length) return true
    if (live) live.halted = true
    const left = (await Promise.all(runs.map(async run => await this.options.dispatch.stop(run.id) === 'failed' ? [run] : []))).flat()
    if (live?.child.pid) { await stopGroup(live.child.pid, 2_000, 3_000, new AbortController().signal); await live.exited }
    this.swept = 0
    await this.sweep().catch(() => {})
    await this.post(key, left.length ? { from: 'claude', kind: 'failed', text: `${left.map(run => `「${run.title}」`).join('')}没停下来，还在干，其他的都停下了。再点一次「都停下」。` } : { from: 'claude', kind: 'stopped', text })
    return !left.length
  }

  async shutdown() {
    this.closed = true
    clearInterval(this.timer)
    let timer: NodeJS.Timeout | undefined
    const stopping = (async () => {
      // 正在开的那一个先等它开好，再一起停。
      await Promise.allSettled(this.turns.values())
      await Promise.allSettled([...new Set([...this.live.keys(), ...this.running])].map(async key => {
        const live = this.live.get(key)
        if (!live || live.turn || live.tasks > 0 || this.running.has(key)) return this.halt(key, '监控台退出时活已停下，已经改的文件留着。再说一句就接着干。')
        live.child.stdin.end()
        return live.exited
      }))
    })()
    await Promise.race([stopping, new Promise(resolve => { timer = setTimeout(resolve, QUIT_MS) })])
    clearTimeout(timer)
  }
}

function failure(detail: string): string {
  const reason = classify(detail)
  if (reason === 'quota') {
    const at = resetAt(detail)
    return at ? `Claude Code 的额度用完了，${at}重置，到时再说一句就接着干。` : 'Claude Code 的额度用完了。等额度重置后再说一句就接着干。'
  }
  if (reason === 'signed-out') return 'Claude Code 还没登录。先登录好，回来再说一句就接着干。'
  return 'Claude Code 出错停下了，已经改的文件留着。再说一句就接着干。'
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** 「resets 12:10pm」「resets Dec 21, 1pm」换成「12:10 」「12月21日 13:00 」；写法不对或不是本机时区时不写时间。 */
function resetAt(detail: string, zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string | undefined {
  const m = /resets\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b(?:\s*\(([^)]+)\))?/iu.exec(detail)
  if (!m) return
  const hour12 = Number(m[3]), minute = Number(m[4] ?? 0)
  if (hour12 < 1 || hour12 > 12 || minute > 59 || (m[6] && m[6].trim() !== zone)) return
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1, day = Number(m[2])
  if (m[1] && (month < 0 || day < 1 || day > new Date(2024, month + 1, 0).getDate())) return
  const hour = hour12 % 12 + (m[5]!.toLowerCase() === 'p' ? 12 : 0)
  return `${month >= 0 ? `${month + 1}月${day}日 ` : ''}${String(hour).padStart(2, '0')}:${m[4] ?? '00'} `
}
