import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ClaudeProjects } from '../../src/main/claude-projects.ts'

const homes: string[] = []
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))) })
async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'claude-projects-'))
  homes.push(home)
  const root = join(home, 'Library/Application Support/Claude')
  const chat = async (scope: string, n: number, more: Record<string, unknown> = {}) => {
    await mkdir(join(root, 'claude-code-sessions', scope), { recursive: true })
    await writeFile(join(root, 'claude-code-sessions', scope, `local_${n}.json`), JSON.stringify({ sessionId: `local_${n}`, cliSessionId: 'x', title: '不该出现的标题', cwd: '/work/shop', lastActivityAt: n, isArchived: false, ...more }))
  }
  return { home, root, chat, config: (value: unknown) => writeFile(join(root, 'claude_desktop_config.json'), JSON.stringify(value)) }
}

it('分组的顺序照左栏，派生的对话跟着来源走，没分组的按目录归拢，只用最近活跃的账号', async () => {
  const { home, chat, config } = await setup()
  await chat('a/b', 1)
  await chat('a/b', 2, { spawnedFrom: { sessionId: 'local_1' }, cwd: '/work/other' })
  await chat('a/b', 3, { cwd: '/work/shop/.claude/worktrees/x', originCwd: '/work/shop' })
  await chat('a/b', 4, { isArchived: true })
  await chat('a/b', 5, { scheduledTaskId: 'daily', cwd: '/work/jobs' })
  await chat('a/b', 6, { spawnedFrom: { sessionId: 'local_3' }, cwd: '/work/other' })
  await chat('旧/号', 2, { cwd: '/work/别的账号' })
  const groups = { groups: [{ id: 'cg-1', name: '网店' }, { id: 'cg-2', name: '空的' }], assignments: { 'code:local_1': 'cg-1', 'code:local_4': 'cg-9' } }
  await config({ mcpServers: { x: { env: { KEY: '不该出现' } } }, preferences: { epitaxyPrefs: { 'dframe-group-scopes': { 'a/b': groups },
    'dframe-code-sections': { 'a/b': { sections: [{ id: 'cg-2', order: 2 }, { id: 'cg-1', order: 3 }] } } } } })
  const projects = await new ClaudeProjects(home).read()
  expect(projects.map(project => [project.key, project.name, project.chats.map(item => [item.dir, item.hidden])])).toEqual([
    ['cg-2', '空的', []], ['cg-1', '网店', [['/work/other', false], ['/work/shop', false]]],
    ['dir:/work/shop', 'shop', [['/work/other', false], ['/work/shop', true], ['/work/shop', false]]], ['dir:/work/jobs', 'jobs', [['/work/jobs', true]]]])
  expect(JSON.stringify(projects)).not.toContain('不该出现')
})

it('没装桌面应用时为空；读不完整的文件留着上次的，删掉的对话跟着消失', async () => {
  const { home, root, chat, config } = await setup()
  const reader = new ClaudeProjects(home)
  expect(await reader.read()).toEqual([])
  await chat('a/b', 1)
  await chat('a/b', 2, { cwd: '/work/b' })
  await config({ preferences: { epitaxyPrefs: { 'dframe-group-scopes': { 'a/b': { groups: [{ id: 'cg-1', name: '网店' }], assignments: { 'code:local_1': 'cg-1', 'code:local_2': 'cg-1' } } } } } })
  const names = async () => (await reader.read()).map(project => [project.name, project.chats.map(item => item.dir)])
  expect(await names()).toEqual([['网店', ['/work/b', '/work/shop']]])
  await writeFile(join(root, 'claude_desktop_config.json'), '{"preferences":')
  await writeFile(join(root, 'claude-code-sessions/a/b/local_2.json'), '{')
  expect(await names()).toEqual([['网店', ['/work/b', '/work/shop']]])
  await rm(join(root, 'claude-code-sessions/a/b/local_2.json'))
  expect(await names()).toEqual([['网店', ['/work/shop']]])
})
