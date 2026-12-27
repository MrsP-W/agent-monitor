import { expect, it } from 'vitest'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { runningActivity } from '../../src/renderer/workbench/monitor/running.ts'
import { roomActivity } from '../../src/renderer/workbench/rooms/activity.ts'

it('总览里子会话还在跑，算到派它的主会话上，只传编号、时间和入口', () => {
  const now = Date.now(), session = crypto.randomUUID()
  const root = createDraft({ product: 'codex', path: '/sessions/one', identity: 'one' })
  const child = createDraft({ product: 'codex', path: '/sessions/two', identity: 'two' })
  const add = (draft: typeof root, at: number, data: object) => ingestLines(draft, JSON.stringify({ timestamp: at, ...data }), now)
  add(root, now - 3000, { type: 'session_meta', payload: { id: session, source: 'desktop' } })
  add(root, now - 2000, { type: 'turn.completed' })
  add(child, now - 1000, { type: 'session_meta', payload: { id: crypto.randomUUID(), parent_thread_id: session } })
  add(child, now, { type: 'event_msg', payload: { type: 'user_message', message: '别处的正文' } })
  const cursors = new Map([['/sessions/one', { draft: root }], ['/sessions/two', { draft: child }]])
  const read = () => {
    const snapshot = publishDrafts([child, root], now)
    const running = runningActivity(snapshot.sessions, null, now)
    return roomActivity(snapshot, cursors, running.ids)
  }
  expect(read()).toEqual([{ session, id: root.id, agent: 'codex', place: 'chatgpt', at: now, runningAt: now }])
  add(child, now, { type: 'turn.completed' })
  expect(read()[0]?.runningAt).toBe(0)
})

it('识别 Claude 桌面、命令行和认不出的入口，Antigravity 从会话文件夹认编号，跳过快捷回复', () => {
  const now = Date.now()
  const make = (product: 'claude' | 'antigravity' | 'antigravity-cli') => {
    const id = crypto.randomUUID()
    const path = product === 'claude' ? '/' + id + '.jsonl' : '/brain/' + id + '/.system_generated/logs/transcript.jsonl'
    const draft = createDraft({ product, path, identity: id })
    draft.startedAt = now
    draft.activityAt = now
    return { draft, path, id }
  }
  const desktop = make('claude'), cli = make('antigravity-cli'), other = make('antigravity'), own = make('claude')
  desktop.draft.claudeNextStepIds = new Set(['问题'])
  const unknown = make('claude')
  const all = [desktop, cli, other, own, unknown]
  const snapshot = publishDrafts(all.map(row => row.draft), now)
  const cursors = new Map(all.map(row => [row.path, row]))
  const rows = roomActivity({ ...snapshot, resumeTasks: [{
    taskId: '1', requestId: '1', mode: 'resume', agent: 'claude', sessionId: own.draft.id, phase: 'sent', startedAt: now,
  }] }, cursors, new Set())
  expect(rows.map(row => [row.session, row.place])).toEqual([[desktop.id, 'claude'], [cli.id, 'cli'], [other.id, 'other'], [unknown.id, 'other']])
})
