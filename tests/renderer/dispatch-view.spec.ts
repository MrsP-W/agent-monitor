import { expect, it } from 'vitest'
import type { DispatchStep, GroupInfo, GroupMessage, GroupTask } from '../../src/shared/dispatch.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { cardOpen, contextLevel, countText, dayText, firstSentence, folderName, groupTurns, modelName, nowText, plainSteps, rivalSessions, RIVAL_MS, RIVAL_RUNNING_MS, spanText, stalledMinutes, tokenSum, tokensText, type DispatchText } from '../../src/renderer/workbench/monitor/dispatch-view.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'

const t: DispatchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime()
const min = 60_000
const step = (ago: number, kind: DispatchStep['kind'], text: string, ok?: boolean): DispatchStep => ({ at: now - ago * min, kind, text, ...(ok === undefined ? {} : { ok }) })
const say = (id: string, from: GroupMessage['from'], kind: GroupMessage['kind'] = 'say', ago = 0, more: Partial<GroupMessage> = {}): GroupMessage => ({ id, at: now - ago * min, from, kind, text: id, ...more })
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

it('消息流按任务卡说的「一件事」归：分工写了一样的目标是接着做，目标换了另算一件；记下的要求、监控台的话、问进度的话留在原位，一条不丢不重', () => {
  const messages = [
    say('做结算页', 'me', 'say', 90), say('分工一', 'claude', 'plan', 89, { goal: '结算页改成一步' }), say('记下：不用弹窗', 'claude', 'note', 88), say('总结一', 'claude', 'summary', 80),
    // 上一件做完后再开口先当新的一件，分工写了和上一件一样的目标，就并回去接着做。
    say('按钮再大一点', 'me', 'say', 70), say('分工二', 'claude', 'plan', 69, { goal: '结算页改成一步。' }), say('总结二', 'claude', 'summary', 60),
    say('到哪了', 'me', 'say', 55, { query: true }), say('做完了，用了 300 万', 'claude', 'status', 55),
    say('再做个导出', 'me', 'say', 50), say('分工三', 'claude', 'plan', 49, { goal: '订单导出' }), say('用量超线', 'claude', 'status', 48, { over: 'task:再做个导出' }), say('导出一半', 'codex', 'report', 40),
  ]
  const turns = groupTurns(messages)
  expect(turns.map(turn => [turn.key, turn.messages.map(message => message.id).join(), !!turn.fold])).toEqual([
    ['做结算页', '做结算页,分工一,记下：不用弹窗,总结一,按钮再大一点,分工二,总结二,到哪了,做完了，用了 300 万', true],
    ['再做个导出', '再做个导出,分工三,用量超线,导出一半', false]])
  expect(turns[0]!.fold).toEqual({ say: messages[0], summary: messages[6] })
  expect(turns.flatMap(turn => turn.messages)).toEqual(messages)
  // 只有记下的要求和监控台的话、还没人说过事：照样一条条显示。
  // 总结之后说「继续」又出错的，不缩起来，出错看得见。
  expect(groupTurns([say('改首页', 'me'), say('改好了', 'claude', 'summary'), say('继续', 'me'), say('断了', 'claude', 'failed'), say('做登录', 'me'), { ...say('分工', 'claude', 'plan'), goal: '做登录' }]).some(turn => turn.fold)).toBe(false)
  expect(groupTurns([say('记下', 'claude', 'note'), say('状态', 'claude', 'status')]).map(turn => [turn.key, turn.messages.length, !!turn.fold])).toEqual([['记下', 2, false]])
})

it('交回得晚的汇报归旧的那件事，但显示在它交回的时间：落在别的事的总结之后时单独成段，不跟着缩起来', () => {
  const began = now - 95 * min
  const late = say('旧事的活出错了', 'codex', 'failed', 20, { began })
  const messages = [say('事一', 'me', 'say', 100), say('分工一', 'claude', 'plan', 99, { goal: '事一' }), say('总结一', 'claude', 'summary', 90),
    say('事二', 'me', 'say', 50), say('总结二', 'claude', 'summary', 40), late, say('记下', 'claude', 'note', 19),
    say('事三', 'me', 'say', 10)]
  const turns = groupTurns(messages)
  expect(turns.map(turn => [turn.key, turn.messages.map(message => message.id).join(), !!turn.fold])).toEqual([
    ['事一', '事一,分工一,总结一', true], ['事二', '事二,总结二', true], ['旧事的活出错了', '旧事的活出错了,记下', false], ['事三', '事三', false]])
  expect(turns.flatMap(turn => turn.messages)).toEqual(messages)
  // 交回时那件事还在做（后面才有总结），就留在那一段里。
  const early = [say('事一', 'me', 'say', 100), say('总结一', 'claude', 'summary', 90), say('事二', 'me', 'say', 50), { ...late, at: now - 45 * min }, say('总结二', 'claude', 'summary', 40), say('事三', 'me', 'say', 10)]
  expect(groupTurns(early).map(turn => [turn.key, turn.messages.length, !!turn.fold])).toEqual([['事一', 2, true], ['事二', 3, true], ['事三', 1, false]])
})

it('任务卡：做完的默认收成一行，没做完的默认展开；动过的只对同一件事、同一种完成状态有效', () => {
  const task = (id: string, state: GroupTask['state']) => ({ id, state })
  expect((['running', 'waiting', 'blocked', 'idle', 'done'] as const).map(state => cardOpen(task('a', state)))).toEqual([true, true, true, true, false])
  expect(cardOpen(task('a', 'running'), { id: 'a', done: false, open: false })).toBe(false)
  expect(cardOpen(task('a', 'done'), { id: 'a', done: true, open: true })).toBe(true)
  // 收起之后这件事做完了又来了新要求、或换了一件事：有新动静，回到默认。
  expect(cardOpen(task('a', 'running'), { id: 'a', done: true, open: false })).toBe(true)
  expect(cardOpen(task('a', 'done'), { id: 'a', done: false, open: true })).toBe(false)
  expect(cardOpen(task('b', 'blocked'), { id: 'a', done: false, open: false })).toBe(true)
})

it('花掉的用量：三家合计，以万为单位带千位逗号，上亿写亿；没统计出来或是零不显示', () => {
  expect(tokenSum({ claude: 8_200_000, codex: 3_000_000, antigravity: 1_200_000 })).toBe(12_400_000)
  expect([tokenSum(undefined), tokenSum({}), tokenSum({ codex: 0 })]).toEqual([undefined, undefined, undefined])
  expect([9_999, 10_000, 364_000, 12_400_000, 31_204_999, 99_990_000, 123_400_000].map(tokensText)).toEqual(['不到 1 万', '1 万', '36 万', '1,240 万', '3,120 万', '9,999 万', '1.23 亿'])
})

const own = '0f3c1a2e-7b44-4c1d-9a55-2d8e6f1b3c90', older = '7a1d9c3e-2b10-4e8f-8c21-5f0b9d2a6e44'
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
    talk(`claude:/Users/me/.claude/projects/-Users-me--/${older.toUpperCase()}.jsonl`, dir, 4 * min),
    talk('派出去的 Codex', dir, 0, { agent: 'codex', surface: 'exec' }),
    talk('子任务', dir, 0, { surface: 'subagent' }),
    talk('非交互', dir, 0, { nonInteractive: true }),
  ]
  // 一件事做完会换一段新的对话：群用过的每一段都是群自己，旧的那段刚有动静也不算别人。
  expect(rivalSessions(sessions, { dir, sessions: [older, own] }, now).map(item => item.id)).toEqual(['工作树', 'Claude 工作树', '边界', '早就开着、还在跑'])
  expect(rivalSessions(sessions, { dir, sessions: [own] }, now).map(item => item.id)).toContain(`claude:/Users/me/.claude/projects/-Users-me--/${older.toUpperCase()}.jsonl`)
  // 群还没开过口、没有自己的会话时，同目录的 Claude 会话都算别人；Codex 的编号碰巧以同名结尾也不当成群自己。
  expect(rivalSessions(sessions, { dir }, now).map(item => item.id)[0]).toBe(`claude:/Users/me/.claude/projects/-Users-me--/${own}.jsonl`)
  expect(rivalSessions([talk(`codex:/x/${own}.jsonl`, dir, 0, { agent: 'codex', surface: 'desktop' })], { dir, sessions: [own] }, now)).toHaveLength(1)
  expect(rivalSessions(sessions, { dir, sessions: [] }, now)).toHaveLength(6)
  expect(rivalSessions(sessions, { dir: '' }, now)).toEqual([])
})

it('上下文大小：一万以上写几点几万，整数万不带小数；八成算快到上限，超过才算超，没设上限不提醒', () => {
  expect([0, 8_200, 9_999, 10_000, 21_000, 149_960, 150_000, 363_400, 1_000_000].map(countText)).toEqual(['0', '8200', '9999', '1万', '2.1万', '15万', '15万', '36.3万', '100万'])
  expect([[119_999, 150_000], [120_000, 150_000], [150_000, 150_000], [150_001, 150_000], [900_000, 0]].map(([used, limit]) => contextLevel({ used: used!, limit: limit! }))).toEqual([undefined, 'near', 'near', 'over', undefined])
  expect(contextLevel({ used: 900_000 })).toBeUndefined()
})
