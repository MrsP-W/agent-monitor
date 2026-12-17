import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { DispatchChatSource, DispatchProjectSource } from '../shared/dispatch.ts'
import { projectPath } from '../renderer/workbench/monitor/project-usage.ts'

/** 一段对话登记里用得上的几项；其余内容读完就丢。 */
interface ChatRecord { scope: string; id: string; dir: string; at: number; parent: string; hidden: boolean }
interface Sections { groups: { id: string; name: string }[]; owner: ReadonlyMap<string, string> }
interface Cached<T> { stamp: string; value: T }

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const text = (value: unknown) => typeof value === 'string' ? value : ''

function parseChat(scope: string, raw: string): ChatRecord | null {
  const row = record(JSON.parse(raw))
  const dir = text(row.originCwd) || text(row.cwd)
  if (!text(row.sessionId) || !dir.startsWith('/')) return null
  return { scope, id: text(row.sessionId), dir: projectPath(dir), at: typeof row.lastActivityAt === 'number' ? row.lastActivityAt : 0,
    parent: text(record(row.spawnedFrom).sessionId), hidden: row.isArchived === true || !!row.scheduledTaskId }
}

/** 设置文件里还有别的配置，只取分组的名字、顺序和归属。 */
function parseSections(raw: string): ReadonlyMap<string, Sections> {
  const prefs = record(record(record(JSON.parse(raw)).preferences).epitaxyPrefs)
  const ordered = record(prefs['dframe-code-sections'])
  return new Map(Object.entries(record(prefs['dframe-group-scopes'])).map(([scope, value]) => {
    const groups = list(record(value).groups).map(record).map(item => ({ id: text(item.id), name: text(item.name) })).filter(item => item.id && item.name)
    const order = list(record(ordered[scope]).sections).map(record).sort((a, b) => Number(a.order) - Number(b.order)).map(item => text(item.id))
    const place = (id: string) => { const index = order.indexOf(id); return index < 0 ? order.length : index }
    const owner = new Map(Object.entries(record(record(value).assignments)).flatMap(([key, id]) => key.startsWith('code:') && typeof id === 'string' ? [[key.slice(5), id] as const] : []))
    return [scope, { groups: groups.sort((a, b) => place(a.id) - place(b.id)), owner }]
  }))
}

/** Claude 桌面应用左栏里的项目：自己建的分组在前，没分组的对话按目录归拢。 */
export class ClaudeProjects {
  private readonly chats = new Map<string, Cached<ChatRecord | null>>()
  private sections: Cached<ReadonlyMap<string, Sections>> | undefined
  private readonly root: string
  constructor(home: string) { this.root = join(home, 'Library/Application Support/Claude') }

  /** 内容没变就用上次的；正在写、读不完整时也留着上次的。 */
  private async load<T>(path: string, kept: Cached<T> | undefined, parse: (raw: string) => T): Promise<Cached<T> | undefined> {
    try {
      const info = await stat(path)
      const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`
      return kept?.stamp === stamp ? kept : { stamp, value: parse(await readFile(path, 'utf8')) }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : kept
    }
  }

  private async records(): Promise<ChatRecord[]> {
    const base = join(this.root, 'claude-code-sessions')
    const dirs = async (path: string) => (await readdir(path, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name)
    const seen = new Set<string>()
    for (const account of await dirs(base)) for (const org of await dirs(join(base, account))) {
      const scope = `${account}/${org}`
      for (const name of await readdir(join(base, scope)).catch(() => [])) {
        if (!/^local_[\w-]+\.json$/u.test(name)) continue
        const path = join(base, scope, name)
        const next = await this.load(path, this.chats.get(path), raw => parseChat(scope, raw))
        if (next) { this.chats.set(path, next); seen.add(path) }
      }
    }
    for (const path of this.chats.keys()) if (!seen.has(path)) this.chats.delete(path)
    return [...this.chats.values()].flatMap(item => item.value ?? [])
  }

  /** 没装 Claude 桌面应用时为空。 */
  async read(): Promise<DispatchProjectSource[]> {
    const all = await this.records()
    // 登录过几个账号时，左栏只显示正在用的那个。
    const scope = all.reduce<ChatRecord | undefined>((last, item) => !last || item.at > last.at ? item : last, undefined)?.scope
    if (scope === undefined) return []
    this.sections = await this.load(join(this.root, 'claude_desktop_config.json'), this.sections, parseSections)
    const { groups, owner } = this.sections?.value.get(scope) ?? { groups: [], owner: new Map<string, string>() }
    const mine = all.filter(item => item.scope === scope).sort((a, b) => b.at - a.at)
    const byId = new Map(mine.map(item => [item.id, item]))
    const projects = new Map<string, { key: string; name: string; chats: DispatchChatSource[] }>(groups.map(group => [group.id, { key: group.id, name: group.name, chats: [] }]))
    for (const chat of mine) {
      // 从别的对话派生出来的，左栏里挂在来源对话下面，项目也跟着来源走。
      let top = chat
      for (const seen = new Set<string>(); !projects.has(owner.get(top.id) ?? '') && !seen.has(top.id);) { seen.add(top.id); top = byId.get(top.parent) ?? top }
      const group = projects.get(owner.get(top.id) ?? '')
      const key = group?.key ?? 'dir:' + top.dir
      const project = group ?? projects.get(key) ?? { key, name: top.dir.split('/').at(-1) || top.dir, chats: [] }
      projects.set(key, project)
      project.chats.push({ dir: chat.dir, hidden: chat.hidden })
    }
    return [...projects.values()]
  }
}
