import { expect, it } from 'vitest'
import type { ChatTask } from '../../src/shared/chat.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import { runningActivity } from '../../src/renderer/workbench/monitor/running.ts'

it('未匹配日志和未显示的会话都按 PID 计数，保留进程目录与标题', () => {
  const worker = { kind: 'cli' as const, busy: true as const, title: '开发会话', cwd: '/项目 A' }
  const processes = { codex: [], antigravity: [], claude: [
    { ...worker, pid: 41 }, { ...worker, pid: 42, sessionId: 'claude:/outside' },
    { pid: 43, kind: 'cli' as const, cwd: '/项目 B' },
  ] }
  const result = runningActivity([], processes, 20)
  expect(result.counts).toEqual({ codex: 0, antigravity: 0, claude: 2 })
  expect(result.items).toEqual([41, 42].map(pid => ({ agent: 'claude', pid, cwd: '/项目 A', title: '开发会话' })))
})

it.each(['starting', 'sent'] as const)('counts the spawned %s task and its unlinked sampled PID once', phase => {
  const session: MonitorSession = { id: 'codex:/a', agent: 'codex', title: '', status: 'done', surface: 'cli',
    files: [], steps: [], startedAt: 1, cwd: '', prompt: '' }
  const task: ChatTask = { phase, taskId: 'task', requestId: 'request', pid: 10, sessionId: session.id,
    agent: 'codex', startedAt: 10, mode: 'resume' }
  const worker = { pid: 10, kind: 'cli' as const, busy: true }
  const processes = { codex: [worker, { ...worker, pid: 11 }], claude: [], antigravity: [] }
  const result = runningActivity([session], processes, 20, [task])
  expect(result.counts.codex).toBe(2)
  expect(result.items).toEqual([{ agent: 'codex', pid: 11 }, { agent: 'codex', session }])
  expect(runningActivity([], processes, 20, [task]).items.map(item => item.pid)).toEqual([10, 11])
  expect(runningActivity([session], processes, 20, [{ ...task, phase: 'done', endedAt: 19 }]).ids.size).toBe(0)
})

it.each(['question', 'plan', 'permission'] as const)('excludes a recent native %s from running until a sampled worker is busy', kind => {
  const session: MonitorSession = { id: 'claude:/a', agent: 'claude', title: '', status: 'running', surface: 'cli',
    files: [], steps: [{ id: 'tool', label: 'Read', action: 'read', at: 19, status: 'running' }],
    startedAt: 1, activityAt: 19, openTurnStart: 0, cwd: '', prompt: '',
    attentions: [{ id: 'approval:ask', kind: 'approval', at: 19, native: { kind, questions: [] } }] }
  const task: ChatTask = { phase: 'sent', taskId: 'task', requestId: 'request', pid: 88, sessionId: session.id,
    agent: 'claude', startedAt: 10, mode: 'resume' }
  const worker = { sessionId: session.id, pid: 88, kind: 'cli' as const, busy: false }
  const processes = { codex: [], claude: [worker], antigravity: [] }
  for (const tasks of [[], [task]]) {
    worker.busy = false
    expect(runningActivity([session], processes, 20, tasks)).toMatchObject({ counts: { claude: 0 }, items: [], ids: new Set() })
    worker.busy = true
    expect(runningActivity([session], processes, 20, tasks)).toMatchObject({ counts: { claude: 1 }, items: [{ session }], ids: new Set([session.id]) })
  }
})
