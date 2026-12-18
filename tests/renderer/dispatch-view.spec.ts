import { expect, it } from 'vitest'
import type { DispatchStep, GroupInfo, GroupMessage } from '../../src/shared/dispatch.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { contextLevel, countText, dayText, firstSentence, folderName, groupTurns, modelName, nowText, pickGroup, plainSteps, rivalSessions, RIVAL_MS, RIVAL_RUNNING_MS, spanText, stalledMinutes, type DispatchText } from '../../src/renderer/workbench/monitor/dispatch-view.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'

const t: DispatchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime()
const min = 60_000
const step = (ago: number, kind: DispatchStep['kind'], text: string, ok?: boolean): DispatchStep => ({ at: now - ago * min, kind, text, ...(ok === undefined ? {} : { ok }) })
const say = (id: string, from: GroupMessage['from'], kind: GroupMessage['kind'] = 'say', ago = 0): GroupMessage => ({ id, at: now - ago * min, from, kind, text: id })
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: '/Users/me/' + key, busy: false, waiting: false, ...more })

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


it('模型编号写成好认的名字', () => {
  expect(['gpt-6.3-astra', 'gemini-4-neon-high', 'claude-opus-5-5-high', ''].map(modelName)).toEqual(['GPT-6.3 Astra', 'Gemini 4 Neon', 'Claude Opus 5.5', ''])
})

it('停下的活不写「在跑测试」，没改成的文件不算改了；时长写成几分、几小时几分', () => {
  const steps = [step(3, 'edit', 'a.ts', false), step(2, 'test', 'pnpm test')]
  expect(nowText(steps, t, false)).toBe('跑测试')
  expect(plainSteps(steps, t, true, false).map(item => item.text)).toEqual(['改 a.ts 没成功', '跑测试'])
  expect([spanText(20_000, t), spanText(41 * min, t), spanText(72 * min, t)]).toEqual(['不到 1 分钟', '41 分钟', '1 小时 12 分钟'])
})

it('群清单里的时间：今天写几点几分，昨天写「昨天」，更早写日期；文件夹名取路径最后一级', () => {
  expect([now - 5 * min, new Date(2026, 11, 17, 0, 1).getTime(), new Date(2026, 11, 16, 23, 59).getTime(), new Date(2026, 11, 15, 23, 59).getTime(), new Date(2026, 11, 8, 12).getTime()].map(at => dayText(at, now, t)))
    .toEqual(['14:55', '00:01', '昨天', '12/15', '12/8'])
  expect([folderName('/Users/me/网店/'), folderName('C:\\活\\shop'), folderName('/')]).toEqual(['网店', 'shop', '/'])
})

it('进页面先看等回话的群，没有就看最近说过话的，再没有看第一个', () => {
  const quiet = group('甲'), old = group('乙', { last: say('旧', 'claude', 'say', 90) }), fresh = group('丙', { last: say('新', 'codex', 'report', 5) })
  expect(pickGroup([quiet, old, fresh, group('丁', { waiting: true, last: say('问', 'claude', 'ask', 300) })])).toBe('丁')
  expect(pickGroup([quiet, old, fresh])).toBe('丙')
  expect(pickGroup([quiet, group('戊')])).toBe('甲')
  expect(pickGroup([])).toBeUndefined()
})

it('以总指挥的每句话为起点算一件事：有总结又不是最新的才缩成一行', () => {
  const messages = [say('早先的总结', 'claude', 'summary'), say('事一', 'me'), say('分工', 'claude', 'plan'), say('汇报', 'codex', 'report'), say('总结一', 'claude', 'summary'),
    say('事二', 'me'), say('答', 'claude'), say('事三', 'me'), say('总结三', 'claude', 'summary')]
  const turns = groupTurns(messages)
  expect(turns.map(turn => [turn.key, turn.messages.length, turn.fold && `${turn.fold.say.id}→${turn.fold.summary.id}`])).toEqual([
    ['早先的总结', 1, undefined], ['事一', 4, '事一→总结一'], ['事二', 2, undefined], ['事三', 2, undefined]])
  expect(groupTurns([])).toEqual([])
  // 回答拍板问题的那句不另起一件事。
  expect(groupTurns([say('起名', 'me'), say('选哪个', 'claude', 'ask'), say('甲', 'me'), say('定了', 'claude', 'summary'), say('下一件', 'me')]).map(turn => [turn.key, turn.messages.length, !!turn.fold])).toEqual([['起名', 4, true], ['下一件', 1, false]])
})

const own = '0f3c1a2e-7b44-4c1d-9a55-2d8e6f1b3c90'
const talk = (id: string, cwd: string, ago: number, more: Partial<MonitorSession> = {}): MonitorSession =>
  ({ id, agent: 'claude', surface: 'cli', title: id, cwd, startedAt: now - 60 * min, status: 'done', prompt: '', steps: [], files: [], activityAt: now - ago, ...more })
it('另有对话在改这个项目：群的文件夹和它底下的工作树都算，10 分钟内有动静或 1 小时内还停在跑的状态，排除群自己和派出去的后台活，最近的在前', () => {
  const dir = '/Users/me/网店'
  const sessions = [
    talk('边界', dir + '/', RIVAL_MS),
    talk('工作树', dir + '/.burn-wt/x', 2 * min, { agent: 'codex', surface: 'desktop' }),
    talk('Claude 工作树', '/elsewhere', 3 * min, { verifiedCwd: dir + '/.claude/worktrees/a' }),
    talk('刚过 10 分钟', dir, RIVAL_MS + 1),
    talk('早就开着、还在跑', dir + '/src', 50 * min, { status: 'running' }),
    talk('停在跑的状态一个多小时', dir, RIVAL_RUNNING_MS + 1, { status: 'running' }),
    talk('名字相近的别的项目', dir + '-旧版', 1 * min),
    talk('上一级目录', '/Users/me', 1 * min),
    talk('核实过的目录在别处', dir, 1 * min, { verifiedCwd: '/Users/me/书店' }),
    talk(`claude:/Users/me/.claude/projects/-Users-me--/${own}.jsonl`, dir, 0, { status: 'running' }),
    talk('派出去的 Codex', dir, 0, { agent: 'codex', surface: 'exec' }),
    talk('子任务', dir, 0, { surface: 'subagent' }),
    talk('非交互', dir, 0, { nonInteractive: true }),
  ]
  expect(rivalSessions(sessions, { dir, session: own }, now).map(item => item.id)).toEqual(['工作树', 'Claude 工作树', '边界', '早就开着、还在跑'])
  // 群还没开过口、没有自己的会话时，同目录的 Claude 会话都算别人；Codex 的编号碰巧以同名结尾也不当成群自己。
  expect(rivalSessions(sessions, { dir }, now).map(item => item.id)[0]).toBe(`claude:/Users/me/.claude/projects/-Users-me--/${own}.jsonl`)
  expect(rivalSessions([talk(`codex:/x/${own}.jsonl`, dir, 0, { agent: 'codex', surface: 'desktop' })], { dir, session: own }, now)).toHaveLength(1)
  expect(rivalSessions(sessions, { dir: '' }, now)).toEqual([])
})

it('上下文大小：一万以上写几点几万，整数万不带小数；八成算快到上限，超过才算超，没设上限不提醒', () => {
  expect([0, 8_200, 9_999, 10_000, 21_000, 149_960, 150_000, 363_400, 1_000_000].map(countText)).toEqual(['0', '8200', '9999', '1万', '2.1万', '15万', '15万', '36.3万', '100万'])
  expect([[119_999, 150_000], [120_000, 150_000], [150_000, 150_000], [150_001, 150_000], [900_000, 0]].map(([used, limit]) => contextLevel({ used: used!, limit: limit! }))).toEqual([undefined, 'near', 'near', 'over', undefined])
  expect(contextLevel({ used: 900_000 })).toBeUndefined()
})
