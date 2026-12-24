import { expect, it } from 'vitest'
import { searchMonitor, searchSnippet, shownHits, type SearchHit } from '../../src/renderer/workbench/monitor/search.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
const session: MonitorSession = { id: 's', agent: 'codex', surface: 'desktop', title: '同步项目', cwd: '/demo/work', startedAt: 1, status: 'done', prompt: '优化入口', steps: [{ id: 't', at: 2, action: 'command', label: 'npm test', status: 'error' }], files: [{ path: 'src/Home.tsx', name: 'Home.tsx', content: '', at: 2, fresh: false, action: 'edit' }] }
it('searches titles, paths, prompts, steps, files and only loaded assistant messages', () => {
  const loaded = { s: [{ id: 'a', role: 'assistant' as const, text: '接口已恢复', at: null }, { id: 'u', role: 'user' as const, text: '私有测试词', at: 1 }] }
  for (const text of ['同步', '/demo', '优化', 'npm test', 'Home.tsx', '接口已恢复']) expect(searchMonitor([session], loaded, text).length).toBeGreaterThan(0)
  expect(searchMonitor([session], loaded, '私有测试词')).toEqual([])
  expect(searchMonitor([session], {}, '接口已恢复')).toEqual([])
})

it('keeps recent distinct steps, files and loaded replies reachable despite repeated reads', () => {
  const many = { ...session, steps: [...Array.from({ length: 50 }, (_, i) => ({ id: `read-${i}`, at: i + 1, action: 'read' as const, label: 'src/Home.tsx', status: 'done' as const })), { id: 'edit', at: 100, action: 'edit' as const, label: 'src/Home.tsx', status: 'done' as const }] }
  const hits = searchMonitor([many], { s: [{ id: 'reply', role: 'assistant', text: '已更新 Home.tsx', at: 101 }] }, 'Home.tsx')
  expect(hits.some(hit => hit.kind === 'file')).toBe(true)
  expect(hits.some(hit => hit.kind === 'message' && hit.key === 'reply')).toBe(true)
  expect(hits.some(hit => hit.kind === 'step' && hit.key === 'edit')).toBe(true)
  expect(hits.filter(hit => hit.kind === 'step' && hit.key.startsWith('read-')).map(hit => hit.key)).toEqual(['read-49'])
})

it('结果只显示命中处附近的一小段；工具记录不带括号和字段名，密钥不显示', () => {
  const input = JSON.stringify({ command: 'cd /demo/work && rg "total" src', description: '找出价格是在哪里算的' }, null, 2)
  expect(searchSnippet(input, ' 价格 ')).toEqual(['…/work && rg "total" src · 找出', '价格', '是在哪里算的'])
  const [before, match, after] = searchSnippet('前'.repeat(80) + 'Home' + '后'.repeat(200), 'home')
  expect([before, match, after]).toEqual(['…' + '前'.repeat(28), 'Home', '后'.repeat(78) + '…'])
  // 命中的是工具名或目录，正文里没有：从头写，不标。
  expect(searchSnippet('第一行\n\n第二行', 'Bash')).toEqual(['第一行 第二行', '', ''])
  // 被截断的 JSON 照原文写，不报错。
  expect(searchSnippet('{ "command": "npm te', 'npm').join('')).toBe('{ "command": "npm te')
  const secret = 'sk-' + 'a1B2c3D4'.repeat(5)
  expect(searchSnippet(`先导出 OPENAI_API_KEY=${secret} 再跑测试`, '测试').join('')).not.toContain(secret)
  // 字段名不显示，要在去掉它之前就认出后面是密钥。
  expect(searchSnippet('{"env":{"GITHUB_TOKEN":"q7x"},"command":"npm test"}', 'npm').join('')).toBe('[redacted:credential] · npm test')
  expect(searchSnippet('{"url":"https://me:q7y@example.com"}', 'https').join('')).toBe('https://[redacted:credential]@example.com')
  for (const text of ['带上 Bearer q7w8e9r0t1 再试', '用 ghp_Zz9abcdefghijk 再试', '用 AIzaSyQ7-1234567890 再试']) expect.soft(searchSnippet(text, '再试').join('')).toMatch(/redacted.*再试$/u)
})

it('命中很多时会话和回复各留名额，没用完的让给别的，每一类里新的在前', () => {
  const many = (kind: string, count: number) => Array.from({ length: count }, (_, n) => ({ id: `${kind}-${n}`, at: n + 1 }))
  const sessions = (count: number, commands: number) => Array.from({ length: count }, (_, n): MonitorSession => ({ ...session, id: 's' + n, title: '小店', startedAt: n + 1, files: [],
    steps: n ? [] : many('命令', commands).map(row => ({ ...row, action: 'command' as const, label: '小店 ' + row.id, status: 'done' as const })) }))
  const talk = (replies: number, tools: number) => ({ s0: [...many('回复', replies).map(row => ({ ...row, role: 'assistant' as const, text: '小店 ' + row.id })),
    ...many('工具', tools).map(row => ({ ...row, role: 'tool' as const, kind: 'call' as const, text: '小店 ' + row.id }))] })
  const kinds = (hits: readonly SearchHit[]) => ['session', 'message', 'tool', 'step'].map(kind => hits.filter(hit => (hit.tool ? 'tool' : hit.kind) === kind).length)
  // 工具记录和命令一样，不占回复的名额。
  const all = searchMonitor(sessions(2, 40), talk(1, 40), '小店')
  expect(kinds(all)).toEqual([2, 1, 40, 40])
  expect(kinds(shownHits(all))).toEqual([2, 1, 0, 27])
  expect(kinds(shownHits(searchMonitor(sessions(40, 40), talk(40, 0), '小店')))).toEqual([10, 10, 0, 10])
  expect(kinds(shownHits(searchMonitor(sessions(40, 0), talk(3, 0), '小店')))).toEqual([27, 3, 0, 0])
  const shown = shownHits(searchMonitor(sessions(40, 40), talk(40, 0), '小店'))
  expect(shown.filter(hit => hit.kind === 'session').map(hit => hit.key)).toEqual(Array.from({ length: 10 }, (_, n) => 's' + (39 - n)))
  expect(shown.filter(hit => hit.kind === 'message')[0]!.key).toBe('回复-39')
  expect(shown.filter(hit => hit.kind === 'step')[0]!.key).toBe('命令-39')
})
