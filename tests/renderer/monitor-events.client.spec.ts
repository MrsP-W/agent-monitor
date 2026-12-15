import { expect, it } from 'vitest'
import { groupRecentEvents } from '../../src/renderer/workbench/monitor/events.ts'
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
