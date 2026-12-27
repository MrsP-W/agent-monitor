import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { roleDefaults, parseAgyModels, parseCodexModels, projectRoles, Roles } from '../../src/main/roles.ts'
import { defaultContextLimit, leadContextLimit, roleIds } from '../../src/shared/dispatch.ts'

const homes: string[] = []
afterEach(async () => { await Promise.all(homes.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

const codexList = JSON.stringify({ models: [
  { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }, { effort: 'xhigh' }, { effort: 'persistent' }] },
  { slug: 'gpt-hidden', display_name: 'GPT-Hidden', visibility: 'hide', supported_reasoning_levels: [] }] })
const agyList = 'Fetching available models...\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-carbon-high\tGemini 4 Carbon (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n'

async function setup({ scripts = true, saved }: { scripts?: boolean; saved?: string } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'roles-')); homes.push(home)
  await mkdir(join(home, 'agent-tools/codex-home'), { recursive: true }); await mkdir(join(home, 'bin'))
  await writeFile(join(home, 'bin/_agent-common.sh'), scripts ? 'role_setting() { :; }\n' : 'die() { :; }\n')
  await writeFile(join(home, 'agent-tools/codex-home/models_cache.json'), codexList)
  const path = join(home, 'agent-tools/roles.json')
  if (saved !== undefined) await writeFile(path, saved)
  const disabled: string[] = [], agy = vi.fn(async (): Promise<string | undefined> => agyList)
  const roles = new Roles(home, () => disabled, agy)
  return { roles, path, home, disabled, agy, file: async () => JSON.parse(await readFile(path, 'utf8')), row: async (id: string) => (await roles.read())!.roles.find(role => role.id === id)! }
}

it('模型清单：只列能选的，强度由浅到深，编排用的不算', () => {
  expect(parseCodexModels(codexList)).toEqual([{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['low', 'high', 'xhigh'] }])
  expect(parseAgyModels(agyList)).toEqual([
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['high', 'xhigh'] }, { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['high'] }])
})

it('没配过时全是默认值；派活脚本还不会读分工配置时不给看', async () => {
  const at = await setup(), seen = (await at.roles.read())!
  expect(seen.roles.map(role => role.id)).toEqual(roleIds)
  expect(seen.roles.some(role => role.changed || role.missing)).toBe(false)
  expect(await (await setup({ scripts: false })).roles.read()).toBeNull()
})

it('保存成派活脚本读得懂的样子，恢复默认就删掉那一项，别的内容不动', async () => {
  const at = await setup({ saved: '{"note":"留着","roles":{"别的":{"model":"x"}}}' })
  await at.roles.set('agy-write', 'gemini-4-neon', 'xhigh')
  const saved = await at.roles.set('codex-review', 'gpt-6.3-astra', 'xhigh')
  expect(saved!.roles.find(role => role.id === 'codex-review')).toMatchObject({ effort: 'xhigh', changed: true })
  expect(await at.file()).toEqual({ note: '留着', version: 1, roles: { 别的: { model: 'x' },
    'agy-write': { model: 'gemini-4-neon-xhigh' }, 'codex-review': { model: 'gpt-6.3-astra', effort: 'xhigh' } } })
  expect(await at.row('agy-write')).toMatchObject({ model: 'gemini-4-neon', effort: 'xhigh', changed: true })
  expect((await at.roles.set('agy-write', undefined, undefined))!.roles.find(role => role.id === 'agy-write')).toMatchObject({ effort: 'high', changed: false })
  expect((await at.file()).roles['agy-write']).toBeUndefined()
})

it('不在清单里的模型和强度存不进去；两个角色同时改都留下', async () => {
  const at = await setup()
  for (const args of [['codex-write', 'gpt-hidden', 'high'], ['codex-write', 'gpt-6.3-astra', 'max'], ['agy-read', 'x"; rm', ''], ['没有这个角色', 'opus', 'high'], ['claude-lead', 'opus', undefined]] as const) {
    expect(await at.roles.set(...args)).toBeNull()
  }
  await Promise.all([at.roles.set('claude-lead', 'opus', 'high'), at.roles.set('claude-ui', 'sonnet', 'default')])
  expect((await at.file()).roles).toEqual({ 'claude-lead': { model: 'opus', effort: 'high' }, 'claude-ui': { model: 'sonnet', effort: 'default' } })
  expect(await at.roles.claude()).toEqual({ lead: { model: 'opus', effort: 'high', context: leadContextLimit }, ui: { model: 'sonnet', effort: 'default' } })
})

it('只改模型保留上下文上限，改回默认上限或恢复整个角色时清掉上限', async () => {
  const at = await setup({ saved: '{"roles":{"claude-lead":{"context":"100000","note":"保留"}}}' })
  expect(await at.row('claude-lead')).toMatchObject({ context: leadContextLimit, changed: false })
  for (const value of ['100000', 99999, 100000.5, null]) expect(await at.roles.set('claude-lead', 'opus', 'high', value)).toBeNull()
  await at.roles.set('claude-lead', 'default', 'default', 0)
  expect(await at.row('claude-lead')).toMatchObject({ context: 0, changed: true })
  await at.roles.set('claude-lead', 'opus', 'high')
  expect((await at.roles.claude()).lead).toEqual({ model: 'opus', effort: 'high', context: 0 })
  await at.roles.set('claude-lead', 'opus', 'high', leadContextLimit)
  expect((await at.file()).roles['claude-lead']).toEqual({ model: 'opus', effort: 'high', note: '保留' })
  await at.roles.set('claude-lead', 'opus', 'high', 300_000)
  await at.roles.set('claude-lead', undefined, undefined)
  expect((await at.file()).roles['claude-lead']).toEqual({ note: '保留' })
})

it('脚本支持时才给派活角色设上限，做界面的子代理始终不能单独设', async () => {
  const at = await setup()
  const choices = [['codex-read', 'gpt-6.3-astra', 'xhigh'], ['agy-write', 'gemini-4-neon', 'high']] as const
  for (const [id, model, effort] of choices) {
    expect((await at.row(id)).context).toBeUndefined()
    expect(await at.roles.set(id, model, effort, 100_000)).toBeNull()
  }
  await writeFile(join(at.home, 'bin/_agent-common.sh'), 'role_setting() { :; }\nrole_context() { :; }\n')
  for (const [id, model, effort] of choices) {
    expect((await at.row(id)).context).toBe(defaultContextLimit)
    await at.roles.set(id, model, effort, 100_000)
    expect((await at.file()).roles[id]).toEqual({ context: 100_000 })
    expect(await at.row(id)).toMatchObject({ context: 100_000, changed: true })
  }
  expect((await at.row('claude-ui')).context).toBeUndefined()
  expect(await at.roles.set('claude-ui', 'fable', 'default', 0)).toBeNull()
})

it('选的模型下架了要提醒；清单没问到时不误报，下次再问', async () => {
  const at = await setup({ saved: JSON.stringify({ roles: { 'agy-read': { model: 'gemini-3-old-high' }, 'codex-read': { model: 'gpt-5-old', effort: 'high' } } }) })
  at.agy.mockResolvedValueOnce(undefined)
  expect((await at.roles.read())!.models.antigravity).toEqual([])
  expect(await at.row('agy-read')).toMatchObject({ model: 'gemini-3-old', missing: true })
  expect(await at.row('codex-read')).toMatchObject({ model: 'gpt-5-old', missing: true })
  expect(at.agy).toHaveBeenCalledTimes(2)
})

it('配置文件写坏时按默认值显示，和派活脚本一样', async () => {
  const at = await setup({ saved: '不是 JSON' })
  expect((await at.roles.read())!.roles.some(role => role.changed)).toBe(false)
})

it('旧的 roles.json 里还留着已废弃的 agy-research 时读取不报错并直接忽略', async () => {
  const at = await setup({ saved: JSON.stringify({ version: 1, roles: { 'agy-research': { model: 'gemini-4-neon-high' }, 'agy-read': { model: 'gemini-4-neon-xhigh' } } }) })
  const seen = (await at.roles.read())!
  expect(seen.roles.map(role => role.id)).toEqual(roleIds)
  expect(seen.roles.some(role => (role.id as string) === 'agy-research')).toBe(false)
  expect(seen.roles.find(role => role.id === 'agy-read')).toMatchObject({ model: 'gemini-4-neon', effort: 'xhigh', changed: true })
  expect(await at.roles.set('agy-research', 'gemini-4-neon', 'high')).toBeNull()
})

it('文件写坏时先留一份原样的再保存；别的角色和手工写的内容都不丢', async () => {
  const broken = '{"roles":{"codex-read":{"model":"gpt-6.3-astra","effort":"low"},}}', at = await setup({ saved: broken })
  expect(await at.roles.set('claude-lead', 'opus', 'high')).not.toBeNull()
  const dir = join(at.path, '..'), kept = (await readdir(dir)).find(name => name.includes('.broken-'))!
  expect(await readFile(join(dir, kept), 'utf8')).toBe(broken)
  const noted = await setup({ saved: '{"roles":{"claude-lead":{"model":"opus","effort":"high","note":"留着"},"claude-ui":{"model":"sonnet"}}}' })
  await noted.roles.set('claude-lead', 'fable', 'high')
  expect((await noted.file()).roles).toEqual({ 'claude-lead': { model: 'fable', effort: 'high', note: '留着' }, 'claude-ui': { model: 'sonnet' } })
  await noted.roles.set('claude-lead', undefined, undefined)
  expect((await noted.file()).roles['claude-lead']).toEqual({ note: '留着' })
})

it('手动选回默认等于恢复默认，以后默认值变了也跟着变', async () => {
  const at = await setup()
  await at.roles.set('codex-review', 'gpt-6.3-astra', 'low')
  await at.roles.set('codex-review', 'gpt-6.3-astra', 'high')
  expect((await at.file()).roles).toEqual({})
})

it('读不了配置时群里照常用默认的，保存时不硬写；派活脚本是旧版时群里全跟随 Claude', async () => {
  const at = await setup({ saved: '{"roles":{"claude-lead":{"model":"opus"}}}' }), follow = { model: 'default', effort: 'default' }
  await chmod(at.path, 0)
  expect(await at.roles.claude()).toEqual({ lead: { ...follow, context: leadContextLimit }, ui: { model: 'fable', effort: 'default' } })
  expect(await at.roles.set('claude-ui', 'opus', 'high')).toBeNull()
  await chmod(at.path, 0o600)
  expect((await at.file()).roles).toEqual({ 'claude-lead': { model: 'opus' } })
  expect(await (await setup({ scripts: false })).roles.claude()).toEqual({ lead: { ...follow, context: leadContextLimit }, ui: follow })
})

it('等清单的时候存了新的，读回来的也是新的；关掉来源就停下还没问完的', async () => {
  const at = await setup(), gate = Promise.withResolvers<string | undefined>()
  let signal!: AbortSignal
  at.agy.mockImplementationOnce(async (...args: unknown[]) => { signal = (args[0] as AbortController).signal; signal.addEventListener('abort', () => gate.resolve(undefined)); return gate.promise })
  const reading = at.roles.read()
  await vi.waitFor(() => expect(signal).toBeDefined())
  await writeFile(at.path, '{"roles":{"claude-lead":{"model":"opus"}}}')
  await at.roles.cancel()
  expect(signal.aborted).toBe(true)
  expect((await reading)!.roles.find(role => role.id === 'claude-lead')!.model).toBe('opus')
})

it('审查只用 Codex，原来选的其他模型不再沿用，读取时不改原文件', async () => {
  const saved = { roles: { 'codex-review': { model: 'gemini-4-carbon-high', context: 200_000 } } }
  const at = await setup({ saved: JSON.stringify(saved) })
  expect(await at.row('codex-review')).toMatchObject({ agent: 'codex', ...roleDefaults['codex-review'] })
  expect(await at.roles.defaults({ kind: 'review', name: '审查', agent: 'codex' })).toMatchObject(roleDefaults['codex-review'])
  for (const model of ['gemini-4-carbon', 'claude-opus-4-6']) expect(await at.roles.set('codex-review', model, 'high')).toBeNull()
  expect(await at.file()).toEqual(saved)
  await writeFile(join(at.home, 'bin/_agent-common.sh'), 'role_setting() { :; }\nrole_context() { :; }')
  const { model, effort } = roleDefaults['codex-review']
  await at.roles.set('codex-review', model, effort, 300_000)
  expect((await at.file()).roles['codex-review']).toEqual({ context: 300_000 })
  await at.roles.set('codex-review', 'gpt-6.3-astra', 'xhigh', 200_000)
  expect((await at.file()).roles['codex-review']).toEqual({ model: 'gpt-6.3-astra', effort: 'xhigh', context: 200_000 })
  await at.roles.set('codex-review', undefined, undefined)
  expect(await at.row('codex-review')).toMatchObject({ ...roleDefaults['codex-review'], changed: false })
})

it('在设置里关掉的几家跟着分工一起给页面，和没读到清单分得开；都开着就不带', async () => {
  const at = await setup()
  expect((await at.roles.read())!.off).toBeUndefined()
  const unread = await setup()
  unread.agy.mockResolvedValue(undefined)
  const seen = (await unread.roles.read())!
  expect([seen.models.antigravity, seen.off]).toEqual([[], undefined])
  at.disabled.push('antigravity')
  expect((await at.roles.read())!.off).toEqual(['antigravity'])
  at.disabled.push('codex')
  expect((await at.roles.set('claude-ui', 'opus', 'high'))!.off).toEqual(['codex', 'antigravity'])
})

it('项目常规开发和审查使用各自的脚本角色，没有专用角色的岗位不覆盖默认分工', async () => {
  const base = { version: 1, roles: { 'claude-ui': { model: 'fable' }, 'agy-copy': { model: '原文案' }, 'codex-write': { model: '原开发' } } }
  const at = await setup({ saved: JSON.stringify(base) })
  const bot = { name: '示例', duty: '核对', write: true, effort: 'medium' }
  const file = await projectRoles(at.home, [
    { ...bot, kind: 'ui', agent: 'codex', model: '界面' },
    { ...bot, kind: 'routine', agent: 'antigravity', model: 'gemini-demo' },
    { ...bot, kind: 'review', agent: 'codex', model: 'review', write: false },
    { ...bot, kind: 'copy', agent: 'codex', model: '文案', write: false },
    { ...bot, kind: 'test', agent: 'claude', model: 'opus' },
  ])
  expect(JSON.parse(file)).toEqual({ version: 1, roles: {
    ...base.roles, 'agy-write': { model: 'gemini-demo-medium' }, 'codex-review': { model: 'review', effort: 'medium' },
  } })
  expect(await at.file()).toEqual(base)
})

it('群里的岗位跟着设置里的记忆上限走，Claude 的几个岗位共用一个', async () => {
  const { roles } = await setup({ saved: JSON.stringify({ roles: { 'claude-lead': { context: 100_000 }, 'codex-write': { context: 0 } } }) })
  const limit = async (agent: 'claude' | 'codex' | 'antigravity', kind: 'lead' | 'ui' | 'backend' | 'review') =>
    (await roles.defaults({ name: '甲', agent, kind })).context
  expect([await limit('claude', 'lead'), await limit('claude', 'ui'), await limit('codex', 'backend'), await limit('codex', 'review')])
    .toEqual([100_000, 100_000, 0, defaultContextLimit])
  expect((await (await setup()).roles.defaults({ name: '甲', agent: 'claude', kind: 'lead' })).context).toBe(leadContextLimit)
})
