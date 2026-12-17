import { expect, it } from 'vitest'
import type { DispatchRun, DispatchStep } from '../../src/shared/dispatch.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import { assignLetters, dispatchView, firstSentence, modelName, nowText, plainSteps, sessionNeeds, spanText, stalledMinutes, stateCounts, weekLeft, type DispatchInput } from '../../src/renderer/workbench/monitor/dispatch-view.ts'

const t: DispatchInput['t'] = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime()
const min = 60_000
const uuid = (n: number) => `0000000${n}-aaaa-bbbb-cccc-00000000000${n}`
const sid = (n: number) => `claude:/h/projects/p/${uuid(n)}.jsonl`
const session = (n: number, more: Partial<MonitorSession> = {}): MonitorSession =>
  ({ id: sid(n), agent: 'claude', surface: 'cli', title: '对话' + n, cwd: '/Users/me/项目' + n, startedAt: now - n * 10 * min, status: 'done', prompt: '', steps: [], files: [], ...more })
const step = (ago: number, kind: DispatchStep['kind'], text: string, ok?: boolean): DispatchStep => ({ at: now - ago * min, kind, text, ...(ok === undefined ? {} : { ok }) })
const run = (id: string, agent: DispatchRun['agent'], n: number, state: DispatchRun['state'], more: Partial<DispatchRun> = {}): DispatchRun =>
  ({ id, agent, role: 'write', model: '模型', title: '活' + id, dir: '/Users/me/别处/.burn-wt/x', session: n ? uuid(n).toUpperCase() : '', state, startedAt: now - 40 * min, lastAt: now - min, steps: [], files: 0, ...more })
const view = (more: Partial<DispatchInput>) => dispatchView({ now, snapshot: { at: now, runs: [] }, sessions: [], running: new Set(), needs: [], agents: ['codex', 'claude', 'antigravity'], nameOf: item => item.title, t, ...more })

it('步骤写成大白话：原话取第一句，连续的改动和阅读合成一句，命令只留前两个词', () => {
  expect(firstSentence('## 打算先改 **结算**。然后再测\n第二行')).toBe('打算先改 结算。')
  expect(plainSteps([step(9, 'read', 'a'), step(8, 'read', 'b'), step(7, 'say', '先看懂。再动手'), step(6, 'edit', 'src/a.ts'), step(5, 'edit', 'src/b.ts'), step(5, 'edit', 'src/a.ts'),
    step(4, 'test', 'pnpm test', false), step(3, 'edit', 'src/深/c.ts'), step(2, 'command', '/usr/bin/node scripts/bench.mjs --days 3'), step(1, 'test', 'pnpm test')], t).map(item => item.text))
    .toEqual(['看文件和资料（2 处）', '说：先看懂。', '改了 2 个文件', '跑测试，没通过', '改了 c.ts', '跑命令 node bench.mjs', '在跑测试'])
  expect(plainSteps([step(2, 'test', 'x'), step(1, 'read', 'a')], t).map(item => item.text)).toEqual(['跑测试', '看文件和资料'])
  expect(plainSteps([step(1, 'test', 'x', true)], t)[0]!.text).toBe('跑测试，通过')
})

it('此刻优先最近的原话，后面有测试或改动就接一小句；没有原话用最近一步', () => {
  expect(nowText([step(5, 'say', '打算加在满减之后'), step(4, 'edit', 'a.ts'), step(3, 'edit', 'b.ts'), step(1, 'test', 'pnpm test')], t)).toBe('打算加在满减之后。在跑测试')
  expect(nowText([step(5, 'say', '先看看。'), step(1, 'read', 'a.ts')], t)).toBe('先看看。')
  expect(nowText([step(5, 'read', 'a'), step(4, 'read', 'b')], t)).toBe('看文件和资料（2 处）')
  expect(nowText([], t)).toBe('')
})

it('10 分钟没动静才提醒，最后一步是没结果的测试或命令时不提醒', () => {
  const quiet = { state: 'running' as const, lastAt: now - 12 * min }
  expect(stalledMinutes({ ...quiet, steps: [step(12, 'say', '接着做')] }, now)).toBe(12)
  expect(stalledMinutes({ ...quiet, steps: [step(12, 'test', 'pnpm test')] }, now)).toBeUndefined()
  expect(stalledMinutes({ ...quiet, steps: [step(12, 'command', 'make')] }, now)).toBeUndefined()
  expect(stalledMinutes({ ...quiet, steps: [step(12, 'test', 'pnpm test', true)] }, now)).toBe(12)
  expect(stalledMinutes({ state: 'running', lastAt: now - 9 * min, steps: [] }, now)).toBeUndefined()
  expect(stalledMinutes({ ...quiet, state: 'done', steps: [] }, now)).toBeUndefined()
})

it('字母牌按开始时间分配，已有的不动，空出来的字母给后来的', () => {
  const first = assignLetters(undefined, ['甲', '乙', '丙'])
  expect([...first]).toEqual([['甲', 'A'], ['乙', 'B'], ['丙', 'C']])
  expect([...assignLetters(first, ['乙', '丙', '丁'])]).toEqual([['乙', 'B'], ['丙', 'C'], ['丁', 'A']])
  expect([...assignLetters(undefined, Array.from({ length: 28 }, (_, i) => String(i))).values()].slice(-3)).toEqual(['Z', 'AA', 'AB'])
})

it('项目只算 Claude 主对话：有派出的活、在跑、等你或清单没做完；找不到对话的活按目录归组', () => {
  const sessions = [
    session(1), session(2, { plan: [{ text: '甲', owner: 'claude', status: 'completed' }, { text: '乙', owner: 'codex', status: 'pending' }] }),
    session(3), session(4), session(5, { plan: [{ text: '完', owner: 'claude', status: 'completed' }] }),
    session(6, { surface: 'subagent', parentId: sid(3) }), session(7, { nonInteractive: true }), { ...session(8), agent: 'codex' as const },
  ]
  const result = view({ sessions, running: new Set([sid(3), sid(6), sid(7), sid(8)]), needs: [{ sessionId: sid(4), kind: 'wait', text: '行不行？', at: now - 5 * min }],
    snapshot: { at: now, runs: [run('a', 'codex', 1, 'done', { endedAt: now - 30 * min }), run('b', 'antigravity', 0, 'running', { startedAt: now - 35 * min }), run('c', 'codex', 0, 'running', { dir: '/Users/me/别处/.claude/worktrees/y', startedAt: now - 38 * min })] } })
  expect(result.projects.map(project => [project.letter, project.name, project.state])).toEqual([
    ['A', '对话4', 'wait'], ['B', '别处', 'run'], ['C', '对话3', 'run'], ['D', '对话2', 'idle'], ['E', '对话1', 'done']])
  expect(result.projects[1]!.session).toBeUndefined()
  expect(result.counts).toEqual({ need: 1, run: 2, done: 1, idle: 1 })
  expect(result.needs.map(project => project.name)).toEqual(['对话4'])
  // 清单进度：2 步做完 1 步；没有清单的不画。
  expect(result.projects[3]).toMatchObject({ plan: ['done', 'queue'], done: 1 })
  expect(result.projects[0]!.plan).toEqual([])
  // 正在跑的子代理算在 Claude 列，挂在主对话的项目下。
  const claude = result.columns.find(column => column.agent === 'claude')!
  expect(claude.items.map(item => [item.state, item.title, item.projectKey])).toEqual([
    ['wait', '对话4', 'session:' + sid(4)], ['run', '对话6', 'session:' + sid(3)], ['run', '对话3', 'session:' + sid(3)]])
  // 没列清单的对话这一轮做完后，自己算一件。
  expect(claude.done.map(item => item.title)).toEqual(['对话1', '甲'])
  expect(result.columns.find(column => column.agent === 'codex')!.items.map(item => [item.state, item.title])).toEqual([['run', '活c'], ['queue', '乙']])
})

it('出错和停下的活 30 分钟内留在上面，之后归到做完并标出来；昨天交回的不算今天做完', () => {
  const runs = [
    run('新错', 'codex', 0, 'failed', { endedAt: now - 29 * min }), run('旧错', 'codex', 0, 'lost', { lastAt: now - 31 * min }),
    run('新停', 'codex', 0, 'stopped', { endedAt: now - 5 * min }), run('旧停', 'codex', 0, 'stopped', { endedAt: now - 60 * min }),
    run('昨天', 'codex', 0, 'done', { endedAt: now - 20 * 60 * min }), run('今天', 'codex', 0, 'done', { endedAt: now - 2 * min }),
  ]
  const codex = view({ snapshot: { at: now, runs } }).columns[0]!
  expect(codex.items.map(item => [item.title, item.state])).toEqual([['活新错', 'error'], ['活新停', 'stopped']])
  expect(codex.done.map(item => [item.title, item.ended])).toEqual([['活今天', undefined], ['活旧错', 'failed'], ['活旧停', 'stopped']])
  expect(stateCounts(codex.items)).toEqual([{ state: 'error', count: 1 }, { state: 'stopped', count: 1 }])
  // 单件活失败不算需要你。
  expect(view({ snapshot: { at: now, runs } }).counts.need).toBe(0)
})

it('Claude 这件活的标题取清单里进行中的步骤；那一步在别家手上就写等谁交回；卡住时只标一格', () => {
  const plan = [{ text: '查', owner: 'antigravity' as const, status: 'completed' as const }, { text: '改查询', owner: 'codex' as const, status: 'in_progress' as const }, { text: '验收', owner: 'claude' as const, status: 'pending' as const }]
  const waiting = view({ sessions: [session(1, { plan })], running: new Set([sid(1)]) })
  expect(waiting.columns.find(column => column.agent === 'claude')!.items.map(item => [item.state, item.title, item.now])).toEqual([['run', '等 Codex 交回：改查询', '还没有动静'], ['queue', '验收', '']])
  const own = [...plan, { text: '做界面', owner: 'claude' as const, status: 'in_progress' as const }]
  const stuck = view({ sessions: [session(1, { plan: own })], needs: [{ sessionId: sid(1), kind: 'error', text: '跑不通', at: now - min }] })
  expect(stuck.projects[0]).toMatchObject({ state: 'error', plan: ['done', 'run', 'queue', 'error'] })
  expect(stuck.columns.find(column => column.agent === 'claude')!.items[0]).toMatchObject({ state: 'error', title: '做界面', now: '出错停下了：跑不通' })
  // 没有清单时用会话标题，此刻取会话最近一步。
  const bare = view({ sessions: [session(1, { steps: [{ id: 'a', at: now - min, action: 'edit', label: 'src/页.tsx', status: 'done' }] })], running: new Set([sid(1)]) })
  expect(bare.columns.find(column => column.agent === 'claude')!.items[0]).toMatchObject({ title: '对话1', now: '改了 页.tsx' })
  // 命令有 Claude 自己写的说明时直接用说明。
  const noted = view({ sessions: [session(1, { steps: [{ id: 'a', at: now - min, action: 'command', label: 'git log', command: 'git log', note: '看最近的提交', status: 'done' }] })], running: new Set([sid(1)]) })
  expect(noted.columns.find(column => column.agent === 'claude')!.items[0]).toMatchObject({ now: '看最近的提交', steps: [{ text: '看最近的提交' }] })
})

it('模型编号写成好认的名字', () => {
  expect(['gpt-6.3-astra', 'gemini-4-neon-high', 'claude-opus-5-5-high', ''].map(modelName)).toEqual(['GPT-6.3 Astra', 'Gemini 4 Neon', 'Claude Opus 5.5', ''])
})

it('关掉的助手没有列，它的活和排队也不出现；额度取本周剩余，Antigravity 取 Gemini 那组，没有数据不画', () => {
  const quota = (usedPercent: number, windowMinutes: number, group?: 'Gemini' | 'Claude/GPT') => ({ usedPercent, windowMinutes, observedAt: now, source: 'codexbar' as const, ...(group && { group }) })
  const usage = { codex: { quotas: [quota(40, 300), quota(69, 10080)] }, antigravity: { groupedQuotas: true as const, quotas: [quota(37, 10080, 'Gemini'), quota(90, 10080, 'Claude/GPT')] } }
  const result = view({ agents: ['codex', 'claude'], usage, sessions: [session(1, { plan: [{ text: '给反重力', owner: 'antigravity', status: 'pending' }] })], snapshot: { at: now, runs: [run('x', 'antigravity', 1, 'running')] } })
  expect(result.columns.map(column => [column.agent, column.no, column.left])).toEqual([['codex', '01', 31], ['claude', '03', undefined]])
  expect(result.columns.flatMap(column => column.items)).toEqual([])
  expect(weekLeft(usage, 'antigravity', now)).toBe(63)
  expect(weekLeft(undefined, 'codex', now)).toBeUndefined()
})

it('需要你和现有卡点同一份：批准和提问算等你，会话错误算出错；时长写成几分、几小时几分', () => {
  const approval = { id: 'approval:1', kind: 'approval' as const, at: now - min }
  const needs = sessionNeeds([
    { session: { id: '甲' }, issue: approval }, { session: { id: '乙' }, issue: { id: 'q', kind: 'approval', at: 5, timeRecorded: false, label: '等你回答' } },
    { session: { id: '丙' }, issue: { kind: 'error', at: now, label: '会话超时' } },
  ], [{ kind: 'native', session: { id: '甲' }, text: '能不能删？', decisionId: 'approval:1', approval }, { kind: 'question', session: { id: '乙' }, text: '用哪个方案？', decisionId: 'q' }])
  expect(needs).toEqual([
    { sessionId: '甲', kind: 'wait', text: '能不能删？', at: now - min, decisionId: 'approval:1' }, { sessionId: '乙', kind: 'wait', text: '用哪个方案？', at: null },
    { sessionId: '丙', kind: 'error', text: '会话超时', at: now }])
  expect([spanText(20_000, t), spanText(41 * min, t), spanText(72 * min, t)]).toEqual(['不到 1 分钟', '41 分钟', '1 小时 12 分钟'])
})

it('停下的活不写「在跑测试」，没改成的文件不算改了；只有子代理在跑的对话也算在做；昨天做完的步骤不算今天', () => {
  const halted = view({ snapshot: { at: now, runs: [run('a', 'codex', 0, 'stopped', { endedAt: now - min, steps: [step(3, 'edit', 'a.ts', false), step(2, 'test', 'pnpm test')] })] } })
  expect(halted.columns[0]!.items[0]).toMatchObject({ now: '跑测试', steps: [{ text: '没改成 a.ts' }, { text: '跑测试' }] })
  const helped = view({ sessions: [session(1), session(2, { surface: 'subagent', parentId: sid(1) })], running: new Set([sid(2)]) })
  expect(helped.projects.map(project => [project.name, project.state, project.items.map(item => item.title)])).toEqual([['对话1', 'run', ['对话2']]])
  const plan = [{ text: '旧', owner: 'claude' as const, status: 'completed' as const, doneAt: now - 20 * 60 * min }, { text: '新', owner: 'claude' as const, status: 'completed' as const, doneAt: now - min }]
  const done = view({ sessions: [session(1, { plan })], running: new Set([sid(1)]) }).columns.find(column => column.agent === 'claude')!.done
  expect(done.map(item => item.title)).toEqual(['新'])
})
