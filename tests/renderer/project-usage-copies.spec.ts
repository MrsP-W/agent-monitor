import { expect, it } from 'vitest'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import { projectNames, projectPath, projectRows } from '../../src/renderer/workbench/monitor/project-usage.ts'

function session(id: string, cwd: string, extra: Partial<MonitorSession> = {}): MonitorSession {
  return {
    id,
    agent: 'claude',
    surface: 'cli',
    title: id,
    cwd,
    startedAt: 1,
    status: 'done',
    prompt: '',
    steps: [],
    files: [],
    ...extra,
  }
}

it('副本路径和副本里的隐藏目录不截成 .agent-monitor，普通路径照旧', () => {
  expect(projectPath('/Users/me/.agent-monitor/copies/1/网店')).toBe('/Users/me/.agent-monitor/copies/1/网店')
  expect(projectPath('/Users/me/.agent-monitor/copies/1/网店/.claude/worktrees/甲')).toBe('/Users/me/.agent-monitor/copies/1/网店')
  expect(projectPath('/Users/me/.agent-monitor/copies/1/网店/packages/web/.git')).toBe('/Users/me/.agent-monitor/copies/1/网店/packages/web')
  expect(projectPath('/Users/me/work/网店/.claude/worktrees/甲')).toBe('/Users/me/work/网店')
  expect(projectPath('/Users/me/.config/app')).toBe('/Users/me/.config')
})

it('项目用量页把副本和副本里的子代理都算到原项目，不多出第二个项目', () => {
  const origin = '/Users/me/work/网店'
  const copy = '/Users/me/.agent-monitor/copies/1/网店'
  const deletedCopy = '/Users/me/.agent-monitor/copies/9/网店'
  const mainSession = session('claude:/origin', origin)
  const copyMain = session('claude:/copy', copy)
  const copyChild = session('claude:/copy-sub', '/tmp/sub', { parentId: copyMain.id, surface: 'subagent' })
  const rows = projectRows(
    {
      at: 100,
      partial: false,
      sessions: [
        { id: mainSession.id, agent: 'claude', cwd: origin, today: 100, week: 100 },
        // 主进程已按 groups.json 将副本主会话和已删副本的会话还原为原项目目录。
        { id: copyMain.id, agent: 'claude', cwd: origin, today: 200, week: 200 },
        { id: copyChild.id, agent: 'claude', cwd: '/tmp/sub', today: 50, week: 50 },
        { id: 'codex:/deleted', agent: 'codex', cwd: origin, today: 70, week: 70 },
        // 对不上原项目的副本单独列，不按文件夹名去猜。
        { id: 'antigravity-cli:x', agent: 'antigravity', cwd: deletedCopy, today: 30, week: 30 },
      ],
    },
    [mainSession, copyMain, copyChild],
    ['claude', 'codex', 'antigravity'],
    'today',
  )
  expect(rows.map(row => row.path)).toEqual([origin, deletedCopy])
  expect(rows[0]).toMatchObject({
    key: 'project:' + origin,
    kind: 'project',
    path: origin,
    tokens: 420,
    agents: { claude: 350, codex: 70 },
    others: { count: 1, tokens: 70 },
  })
  expect(rows[0]!.sessions.map(item => [item.key, item.tokens])).toEqual([
    [copyMain.id, 250],
    [mainSession.id, 100],
  ])
  expect(projectNames(rows).get('project:' + origin)).toBe('work/网店')
})

it('没有副本时项目用量按原项目和临时目录正常分组', () => {
  const a = '/Users/me/work/甲'
  const b = '/Users/me/work/乙'
  const rows = projectRows(
    {
      at: 100,
      partial: false,
      sessions: [
        { id: 'claude:/a', agent: 'claude', cwd: a, today: 100, week: 100 },
        { id: 'codex:/b', agent: 'codex', cwd: b, today: 40, week: 40 },
        { id: 'claude:/tmp', agent: 'claude', cwd: '/tmp/scratch', today: 10, week: 10 },
      ],
    },
    [session('claude:/a', a), session('codex:/b', b, { agent: 'codex' })],
    ['claude', 'codex', 'antigravity'],
    'today',
  )
  expect(rows.map(row => [row.key, row.tokens])).toEqual([
    ['project:' + a, 100],
    ['project:' + b, 40],
    ['temporary:', 10],
  ])
})
