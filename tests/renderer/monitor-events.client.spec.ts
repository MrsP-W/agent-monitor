import { expect, it } from 'vitest'
import { createEventActivity, createEventList } from '../../src/renderer/workbench/monitor/event-view.ts'
import { groupRecentEvents, recentTotals, RECENT_MS } from '../../src/renderer/workbench/monitor/events.ts'
import type { MonitorSession, MonitorStep } from '../../src/renderer/workbench/monitor/model.ts'
const session = { id: 'one' } as MonitorSession
const row = (id: string, at: number, status: MonitorStep['status'] = 'done', action: MonitorStep['action'] = 'edit') => ({ session, step: { id, at, status, action, label: 'src/a.ts' } })
it('folds before limiting, retaining individual failures and recovery', () => {
  const events = Array.from({ length: 12 }, (_, i) => row(`edit-${i}`, 100 - i))
  events.push(row('recovered', 70, 'done', 'command'), row('failed', 69, 'error', 'command'))
  const groups = groupRecentEvents(events, 3)
  expect(groups.map(group => group.records.length)).toEqual([12, 1, 1])
  expect(groups[1]?.records[0].step.id).toBe('recovered')
  expect(groups[2]?.records[0].step.id).toBe('failed')
})

it('keeps the first recovery separate despite intervening edits', () => {
  const events = [row('failure', 1, 'error', 'command'), row('edit', 2), row('recovery', 3, 'done', 'command'), row('later', 4, 'done', 'command')]
  const groups = groupRecentEvents(events)
  expect(groups.map(group => group.records.map(item => item.step.id))).toEqual([['later'], ['recovery'], ['edit'], ['failure']])
})

it('combines interleaved running tools per session while preserving failure and recovery records', () => {
  const other = { ...session, id: 'two' }
  const running = (id: string, at: number) => row(id, at, 'running', 'command')
  const events = [running('old', 1), row('failure', 2, 'error', 'command'), row('recovery', 3, 'done', 'command'),
    running('run1', 4), { ...running('other', 5), session: other }, row('edit', 6), running('run2', 7)]
  expect(groupRecentEvents(events).map(group => group.records.map(item => item.step.id))).toEqual([
    ['run2', 'run1'], ['edit'], ['other'], ['recovery'], ['failure'], ['old'],
  ])
})

it('lists the step logged later first when two steps share a millisecond', () => {
  const other = { ...session, id: 'two' }
  const events = [row('first', 5, 'done', 'read'), row('second', 5, 'done', 'command'), row('third', 5, 'error', 'command'),
    { ...row('elsewhere', 4), session: other }, row('earlier', 3, 'done', 'write')]
  expect(groupRecentEvents(events).map(group => group.records[0].step.id)).toEqual(['third', 'second', 'first', 'elsewhere', 'earlier'])
})

it('会话重排、替换、移除和时钟回拨时，逐条保留同毫秒顺序、失败恢复和跨会话文件去重', () => {
  const now = 1_800_000_000_000
  const order = ['codex', 'claude'] as const
  const sessions = Array.from({ length: 47 }, (_, i): MonitorSession => ({
    ...session, id: String(i), agent: order[i % 2]!, cwd: '/demo',
    steps: [
      row('未来', now + 1).step, row('失败', now, 'error').step, row('运行', now, 'running').step,
      row('恢复', now).step, row('重复', now).step, row('重复2', now).step, row('无效', NaN).step,
      { ...row('估时', now).step, atRecorded: false, label: '/demo/src/a.ts' },
      { ...row('占位', now).step, label: String(i), labelIsPlaceholder: true },
      row('过期', now - RECENT_MS, 'error').step,
    ],
  }))
  const list = createEventList(), chart = createEventActivity()
  const changed = { ...sessions[1]!, steps: [row('替换', now, 'error', 'read').step] }
  for (const catalog of [sessions, [...sessions].reverse(), [sessions[0]!, changed], [changed], [], sessions]) {
    for (const at of [now, now + 1, now + RECENT_MS, now - 1]) {
      const timed = catalog.flatMap(session => session.steps.map(step => ({ session, step }))).filter(item => item.step.at <= at)
      const { next, ...result } = list(catalog, at)
      expect(result).toEqual({ groups: groupRecentEvents(timed, 40), totals: recentTotals(timed, at) })
      const expectedNext = Math.min(...catalog.flatMap(session => session.steps.flatMap(step => {
        const times = [step.at]
        if (step.atRecorded !== false && step.at > at - RECENT_MS && step.at <= at) times.push(step.at + RECENT_MS)
        return times
      })).filter(time => time > at))
      expect(next).toBe(expectedNext)
      const recorded = timed.filter(({ step }) => step.atRecorded !== false).sort((a, b) => b.step.at - a.step.at)
      const shown = new Set(catalog.slice(1).map(s => s.id))
      for (const filter of ['all', 'claude'] as const) {
        const result = chart(catalog, shown, filter, order, at)
        const visible = recorded.filter(item => (filter === 'all' || item.session.agent === filter) && item.step.at > at - RECENT_MS)
        const details = visible.filter(item => shown.has(item.session.id))
        expect(result.count).toBe(details.length)
        expect(result.recent).toEqual(details.slice(0, 30))
        expect(result.fresh).toEqual(recorded.filter(item => at - item.step.at < 60_000))
        expect(result.activity.reduce((n, slot) => n + slot.counts.reduce((a, b) => a + b, 0), 0)).toBe(visible.length)
        expect(result.activity.reduce((n, slot) => n + slot.errors, 0)).toBe(visible.filter(item => item.step.status === 'error').length)
        result.activity.forEach((slot, index) => {
          const matches = visible.filter(item => (index === 0 ? item.step.at < slot.at + 30_000 : item.step.at >= slot.at && item.step.at < slot.at + 30_000))
          expect(slot.errors).toBe(matches.filter(item => item.step.status === 'error').length)
          expect(slot.counts).toEqual(order.map(agent => matches.filter(item => item.session.agent === agent).length))
        })
      }
    }
  }
})
