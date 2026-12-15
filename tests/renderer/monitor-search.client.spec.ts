import { expect, it } from 'vitest'
import { searchMonitor } from '../../src/renderer/workbench/monitor/search.ts'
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
