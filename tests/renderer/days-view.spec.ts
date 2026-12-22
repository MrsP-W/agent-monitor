import { expect, it } from 'vitest'
import type { Decision, RecapDone, RecapTodo } from '../../src/shared/dispatch.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { dayKey, dayStart, dayTitle, decisionDays, decisionMatches, decisionProjects, doneGroups, effectTag, filterDecisions, longQuestion, passPercent, searchWords, sinceDay, todoGroups, whenText } from '../../src/renderer/workbench/monitor/days-view.ts'
import type { DispatchText, NativeAsk } from '../../src/renderer/workbench/monitor/dispatch-view.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'

const t: DispatchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 20, 15).getTime()
const min = 60_000, day = 24 * 60 * min
const decision = (id: string, ago: number, more: Partial<Decision> = {}): Decision => ({ id, project: '网店', projectName: '网店', kind: 'choice', question: '要上线吗？', choice: '上线', from: 'claude', at: now - ago * min, ...more })

it('日期标题：今天、昨天带上说法，更早只写日期和周几，不是今年的带年份；写得不对的日子原样显示', () => {
  expect(dayKey(now)).toBe('2026-12-20')
  expect(dayTitle('2026-12-20', now, t)).toBe('今天 12月20日 周日')
  expect(dayTitle('2026-12-19', now, t)).toBe('昨天 12月19日 周六')
  expect(dayTitle('2026-12-17', now, t)).toBe('12月17日 周四')
  expect(dayTitle('2025-12-31', now, t)).toBe('2025年12月31日 周三')
  // 刚过零点：前一天晚上的也是「昨天」。
  expect(dayTitle('2026-12-19', new Date(2026, 11, 20, 0, 1).getTime(), t)).toBe('昨天 12月19日 周六')
  expect(dayTitle('乱写', now, t)).toBe('乱写')
  expect([dayStart('2026-02-30'), dayStart('2026-1-2')]).toEqual([undefined, undefined])
  expect(dayStart('2026-12-20')).toBe(new Date(2026, 11, 20).getTime())
})

it('小结里的时间：这一天的只写几点几分，别的日子的带日期', () => {
  expect(whenText(now - 30 * min, '2026-12-20', t)).toBe('14:30')
  expect(whenText(now - 2 * day, '2026-12-20', t)).toBe('12/18 15:00')
})

it('做完的按项目分组，项目按最新一件的先后；待办按等你拍板、卡住、停着、还在做排，空的不要，原生待决定并进等你拍板', () => {
  const done = (id: string, project: string, ago: number): RecapDone => ({ id, project, projectName: project, goal: id, from: 'claude', at: now - ago * min, source: { type: 'message', id }, results: [] })
  expect(doneGroups([done('a', '知识库', 1), done('b', '网店', 2), done('c', '知识库', 3)]).map(group => [group.projectName, group.items.map(item => item.id)])).toEqual([['知识库', ['a', 'c']], ['网店', ['b']]])
  const todo = (id: string, kind: RecapTodo['kind'], ago: number): RecapTodo => ({ id, project: '网店', projectName: '网店', kind, goal: id, from: 'claude', at: now - ago * min, source: { type: 'message', id } })
  const native: NativeAsk = { id: 'native:x', at: now - 3 * min, session: {} as MonitorSession, text: '选一种' }
  const groups = todoGroups([todo('q1', 'ask', 5), todo('q2', 'ask', 1), todo('r', 'running', 2), todo('i', 'idle', 9)], [native])
  expect(groups.map(group => [group.kind, group.rows.map(row => row.id)])).toEqual([['ask', ['q2', 'native:x', 'q1']], ['idle', ['i']], ['running', ['r']]])
  // 没有原生待决定时照接口给的顺序，不重排。
  expect(todoGroups([todo('q1', 'ask', 5), todo('q2', 'ask', 1)])[0]!.rows.map(row => row.id)).toEqual(['q1', 'q2'])
  expect(todoGroups([], [native]).map(group => group.kind)).toEqual(['ask'])
})

it('搜索：空格分开的每个词都要命中，不分大小写；搜问题、回答、项目名和权限那一步的原文', () => {
  expect(searchWords('  上线　Deploy \n')).toEqual(['上线', 'deploy'])
  const permit = decision('p', 5, { kind: 'permit', question: 'Claude Code 想运行一条命令', choice: '允许这一次', permit: { tool: 'Bash', detail: 'git push origin Release-2' } })
  const items = [decision('a', 1), decision('b', 2, { project: '知识库', projectName: '知识库', question: '留哪一版？', choice: '新版 B' }), permit, decision('n', 9, { kind: 'note', question: undefined, choice: '文案一律用简体中文' })]
  const ids = (query: string, project?: string) => filterDecisions(items, query, project).map(item => item.id)
  expect(ids('')).toEqual(['a', 'b', 'p', 'n'])
  expect(ids('上线')).toEqual(['a'])
  expect(ids('知识库 新版')).toEqual(['b'])
  expect(ids('新版 上线')).toEqual([])
  expect(ids('RELEASE-2 bash')).toEqual(['p'])
  expect(ids('简体')).toEqual(['n'])
  expect(ids('', '网店')).toEqual(['a', 'p', 'n'])
  expect(ids('允许', '知识库')).toEqual([])
  expect(decisionMatches(items[0]!, [])).toBe(true)
  expect(decisionProjects(items)).toEqual([{ key: '网店', name: '网店' }, { key: '知识库', name: '知识库' }])
})

it('决定按日期分组，新的在前；问题超过三行或很长才先收起', () => {
  const days = decisionDays([decision('old', 3 * 24 * 60), decision('a', 1), decision('y', 24 * 60), decision('b', 30)])
  expect(days.map(group => [group.day, group.items.map(item => item.id)])).toEqual([['2026-12-20', ['a', 'b']], ['2026-12-19', ['y']], ['2026-12-17', ['old']]])
  expect([longQuestion('要上线吗？'), longQuestion('一\n二\n三'), longQuestion('一\n二\n三\n四'), longQuestion('长'.repeat(121))]).toEqual([false, false, true, true])
})

it('成效：不到 5 件不给百分比，没全过不写成 100%，有过的不写成 0%', () => {
  expect([[0, 0], [4, 4], [6, 8], [0, 5], [5, 5], [299, 300], [1, 300]].map(([passed, total]) => passPercent({ passed: passed!, total: total! }))).toEqual([undefined, undefined, 75, 0, 100, 99, 1])
})

it('成效：一次通过从哪天开始记；没有记录写从下一件活开始记，同年不带年份、跨年带年份', () => {
  const since = (date: Date | null) => sinceDay({ at: now, outcomeSince: date && date.getTime() }, t)
  expect(since(null)).toBe('一次通过从下一件活开始记。')
  expect(since(new Date(2026, 11, 14, 23))).toBe('一次通过从12月14日开始记。')
  expect(since(new Date(2025, 11, 31, 9))).toBe('一次通过从2025年12月31日开始记。')
  expect(effectTag.returned).toBe('done')
  expect(effectTag.unfinished).toBe('stopped')
})
