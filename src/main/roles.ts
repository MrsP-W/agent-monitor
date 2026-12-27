import type { RoomMember } from '../shared/rooms.ts'
import { projectRole, invalidReview, type Bot } from '../shared/committee.ts'
import { copyFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '../shared/atomic-write/index.ts'
import { contextDefault, contextLimits, leadContextLimit, isAgyReviewModel, roleIds, type RoleId, type RoleModel, type RoleSetting, type RolesSnapshot } from '../shared/dispatch.ts'

/** effort 为空表示模型不分强度；default 表示跟着 Claude 自己的设置走。 */
export interface RoleChoice { model: string; effort: string }
/** Antigravity 的强度写在模型编号末尾，存的时候合在一起，和派活脚本传给 agy 的一致。 */
const agySuffix = /-(low|medium|high|xhigh|max)$/u
const order = ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const claudeEfforts = order.slice(0, 6)
/** Claude 命令行认的是系列名，永远指向那个系列最新的一代。 */
const claudeModels: RoleModel[] = [
  { id: 'default', name: '跟随 Claude', efforts: claudeEfforts }, { id: 'fable', name: 'Fable 最新版', efforts: claudeEfforts },
  { id: 'opus', name: 'Opus 最新版', efforts: claudeEfforts }, { id: 'sonnet', name: 'Sonnet 最新版', efforts: claudeEfforts }, { id: 'haiku', name: 'Haiku 最新版', efforts: claudeEfforts }]
/** 和派活脚本里的默认值一致，改一边要改另一边。 */
export const roleDefaults: Record<RoleId, RoleChoice> = {
  'claude-lead': { model: 'default', effort: 'default' }, 'claude-ui': { model: 'fable', effort: 'default' },
  'codex-write': { model: 'gpt-6.3-astra', effort: 'xhigh' }, 'codex-read': { model: 'gpt-6.3-astra', effort: 'xhigh' }, 'codex-review': { model: 'gpt-6.3-astra', effort: 'high' },
  'agy-write': { model: 'gemini-4-neon', effort: 'high' }, 'agy-read': { model: 'gemini-4-carbon', effort: 'high' }, 'agy-plan': { model: 'gemini-4-carbon', effort: 'high' },
  'agy-copy': { model: 'gemini-4-carbon', effort: 'high' },
}
const agentOf = (id: RoleId) => id.startsWith('agy') ? 'antigravity' as const : id.startsWith('codex') ? 'codex' as const : 'claude' as const
const word = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][\w.-]{0,79}$/u.test(value)
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const validContext = (value: unknown): value is number => contextLimits.some(limit => value === limit)
const hasContext = (id: RoleId, script: string) => id === 'claude-lead' || (id !== 'claude-ui' && script.includes('role_context()'))
const byEffort = (a: string, b: string) => order.indexOf(a) - order.indexOf(b)

export function parseCodexModels(raw: string): RoleModel[] {
  const models: unknown = record(JSON.parse(raw)).models
  return (Array.isArray(models) ? models : []).map(record).flatMap(item => {
    if (!word(item.slug) || item.visibility !== 'list') return []
    const levels = Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels.map(level => record(level).effort) : []
    return [{ id: item.slug, name: typeof item.display_name === 'string' ? item.display_name.replace(/^(GPT-[\d.]+)-/u, '$1 ') : item.slug, efforts: levels.filter((level): level is string => typeof level === 'string' && order.includes(level)).sort(byEffort) }]
  })
}

export function parseAgyModels(text: string): RoleModel[] {
  const models = new Map<string, RoleModel>()
  for (const line of text.split('\n')) {
    const [full, label] = line.split('\t').map(part => part.trim())
    // 编排用的不是单个模型，派活脚本不能用。
    if (!word(full) || !label || /orchestrator/iu.test(full)) continue
    const effort = agySuffix.exec(full)?.[1], id = full.replace(agySuffix, '')
    const model = models.get(id) ?? { id, name: label.replace(/\s*\([^)]*\)$/u, ''), efforts: [] }
    if (effort) model.efforts.push(effort)
    models.set(id, model)
  }
  for (const model of models.values()) model.efforts.sort(byEffort)
  return [...models.values()]
}

/** 没有文件时为空；写坏时 broken 为真，显示按默认值，保存前要先留一份原样的。 */
async function readRoles(path: string): Promise<{ file: Record<string, unknown>; broken: boolean }> {
  let raw: string
  try { raw = await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { file: {}, broken: false }
    throw error
  }
  try {
    const value: unknown = JSON.parse(raw), file = record(value)
    return { file, broken: file !== value || (file.roles !== undefined && record(file.roles) !== file.roles) }
  } catch { return { file: {}, broken: true } }
}

/** 从此刻的默认分工生成项目副本，不回写默认文件。lend：派活脚本这一次读的是 role，把 bot 的模型和强度借给它。 */
export async function projectRoles(home: string, bots: readonly Bot[], lend?: { role: RoleId; bot: Bot }) {
  const { file } = await readRoles(join(home, 'agent-tools/roles.json'))
  const roles = { ...record(file.roles) }
  for (const { id, bot } of [...bots.map(bot => ({ id: projectRole(bot), bot })), ...lend ? [{ id: lend.role, bot: lend.bot }] : []]) {
    if (!id || invalidReview(bot)) continue
    const row = { ...record(roles[id]) }
    delete row.effort
    row.model = bot.model
    if (bot.agent === 'antigravity') {
      if (bot.effort) row.model = bot.model + '-' + bot.effort
    } else if (bot.effort) row.effort = bot.effort
    if (bot.kind === 'lead') row.context = leadContextLimit
    roles[id] = row
  }
  return JSON.stringify({ ...file, version: 1, roles }, null, 2) + '\n'
}

/** 默认分工保存在全局文件中，项目修改只写自己的副本。 */
export class Roles {
  private readonly path: string
  private agy: { at: number; models: Promise<RoleModel[]>; controller: AbortController } | undefined
  constructor(private readonly home: string, private readonly disabled: () => readonly string[], private readonly agyModels: (controller: AbortController) => Promise<string | undefined>) {
    this.path = join(home, 'agent-tools/roles.json')
  }

  private async choices() {
    // 读不了时和派活脚本一样用默认值，不连累群聊；保存时会再读一次，读不了就不写。
    const saved = record((await readRoles(this.path).catch(() => ({ file: {} as Record<string, unknown> }))).file.roles)
    return Object.fromEntries(roleIds.map(id => {
      const row = record(saved[id]), fallback = roleDefaults[id], context = validContext(row.context) ? row.context : contextDefault(id)
      const rawModel = word(row.model) ? row.model : undefined
      const agent = agentOf(id)
      if (id === 'codex-review' && rawModel && isAgyReviewModel(rawModel)) return [id, { ...fallback, agent, context }]
      // 脚本是一项一项取的，没写或写坏的那一项用默认值，这里也一样。
      if (agent !== 'antigravity') return [id, { agent, context, model: rawModel ?? fallback.model, effort: word(row.effort) ? row.effort : fallback.effort }]
      if (!rawModel) return [id, { ...fallback, agent, context }]
      return [id, { agent, context, model: rawModel.replace(agySuffix, ''), effort: agySuffix.exec(rawModel)?.[1] ?? '' }]
    })) as Record<RoleId, RoleChoice & { agent: ReturnType<typeof agentOf>; context: number }>
  }

  async defaults({ agent, kind }: RoomMember) {
    if (agent === 'gemini') return {}
    const choices = await this.choices()
    // Claude 的几个岗位在设置里共用一个上限，派活脚本也是这么读的。
    const role = kind !== 'other' && kind !== 'research' && projectRole({ agent, kind })
    const fallback = agent === 'claude' ? 'claude-lead' : agent === 'codex' ? 'codex-write' : kind === 'review' ? 'agy-read' : 'agy-write'
    const id = role && choices[role].agent === agent ? role : fallback, { model, effort } = choices[id]
    return { model: model === 'default' ? '' : model, effort: effort === 'default' ? '' : effort, context: choices[agent === 'claude' ? 'claude-lead' : id].context }
  }

  async models() {
    const [codex, antigravity] = await Promise.all([this.codexModels(), this.antigravityModels()])
    return { claude: claudeModels, codex, antigravity }
  }

  /** 派活脚本还不会读分工配置时页面上改不了，群里也就全跟随 Claude。 */
  async claude() {
    if (!await this.supported()) return { lead: { ...roleDefaults['claude-lead'], context: leadContextLimit }, ui: roleDefaults['claude-lead'] }
    const all = await this.choices(), lead = all['claude-lead'], { model, effort } = all['claude-ui']
    return { lead: { model: lead.model, effort: lead.effort, context: lead.context }, ui: { model, effort } }
  }

  private async codexModels(): Promise<RoleModel[]> {
    for (const dir of ['agent-tools/codex-home', '.codex']) {
      try { const models = parseCodexModels(await readFile(join(this.home, dir, 'models_cache.json'), 'utf8')); if (models.length) return models } catch { /* 换下一处。 */ }
    }
    return []
  }

  private antigravityModels(): Promise<RoleModel[]> {
    if (this.disabled().includes('antigravity')) return Promise.resolve([])
    // 要联网问，慢几秒；问到了半小时内不再问，没问到下次重问。
    if (!this.agy || Date.now() - this.agy.at > 30 * 60_000) {
      const controller = new AbortController()
      const asked = { at: Date.now(), controller, models: this.agyModels(controller).then(text => parseAgyModels(text ?? ''), () => []) }
      this.agy = asked
      void asked.models.then(models => { if (!models.length && this.agy === asked) this.agy = undefined })
    }
    return this.agy.models
  }

  /** 关掉 Antigravity 时，停下还没问完的那一次。 */
  async cancel() { this.agy?.controller.abort(); await this.agy?.models }

  private async script() {
    if (this.disabled().includes('claude')) return ''
    const text = await readFile(join(this.home, 'bin/_agent-common.sh'), 'utf8').catch(() => '')
    return text.includes('role_setting()') ? text : ''
  }

  async supported() { return !!await this.script() }

  async read(): Promise<RolesSnapshot | null> {
    const script = await this.script()
    if (!script) return null
    const off = (['codex', 'antigravity'] as const).filter(agent => this.disabled().includes(agent))
    const models = await this.models()
    // 清单可能要等几秒，选了什么放到最后读，免得把等的时候刚存的又显示成旧的。
    const choices = await this.choices()
    return { models, ...(off.length > 0 && { off }), roles: roleIds.map((id): RoleSetting => {
      const { agent, model } = choices[id], known = models[agent].find(item => item.id === model)
      const effort = known && !known.efforts.length ? '' : choices[id].effort
      const context = hasContext(id, script) ? choices[id].context : undefined
      return { id, agent, model, effort, ...(context !== undefined && { context }),
        changed: (context !== undefined && context !== contextDefault(id)) || model !== roleDefaults[id].model || effort !== roleDefaults[id].effort,
        ...(models[agent].length > 0 && (!known || (effort !== '' && !known.efforts.includes(effort))) && { missing: true as const }) }
    }) }
  }

  async set(id: unknown, model: unknown, effort: unknown, context?: unknown): Promise<RolesSnapshot | null> {
    const script = await this.script()
    if (!roleIds.includes(id as RoleId) || !script) return null
    const role = id as RoleId, first = roleDefaults[role]
    if (context !== undefined && (!hasContext(role, script) || !validContext(context))) return null
    const clear = model === undefined && effort === undefined && context === undefined, reset = clear || (model === first.model && effort === first.effort)
    const agent = agentOf(role)
    if (role === 'codex-review' && typeof model === 'string' && isAgyReviewModel(model)) return null
    // 只改上限：模型、强度还是现在这份，那一家关掉了、清单读不到也不用再核对。
    const now = (await this.choices())[role], same = context !== undefined && model === now.model && effort === now.effort
    if (!clear && !same) {
      const known = (agent === 'claude' ? claudeModels : agent === 'codex' ? await this.codexModels() : await this.antigravityModels()).find(item => item.id === model)
      if (!known || (known.efforts.length ? !known.efforts.includes(effort as string) : effort !== '')) return null
    }
    try {
      await withFileLock(this.path, async () => {
        const { file, broken } = await readRoles(this.path), roles = { ...record(file.roles) }
        if (broken) await copyFile(this.path, `${this.path}.broken-${Date.now()}`)
        // 手工写在旁边的别的内容留着。
        const row = { ...record(roles[role]) }
        // 旧审查型号已经不在选项里，保存这个岗位时一并清掉，免得派活脚本仍交给原助手。
        if (!same || role === 'codex-review' && word(row.model) && isAgyReviewModel(row.model)) { delete row.model; delete row.effort }
        if (clear || context === contextDefault(role)) delete row.context
        else if (context !== undefined) row.context = context
        if (!reset && !same) Object.assign(row, agent === 'antigravity' ? { model: effort ? `${model as string}-${effort as string}` : model } : { model, ...(effort !== '' && { effort }) })
        if (Object.keys(row).length) roles[role] = row
        else delete roles[role]
        await writeFileAtomic(this.path, JSON.stringify({ ...file, version: 1, roles }, null, 2) + '\n', { mode: 0o600 })
      })
    } catch { return null }
    return this.read()
  }
}
