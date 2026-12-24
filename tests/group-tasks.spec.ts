import { describe, expect, it } from 'vitest'
import { haltAgain, openAsks, type GroupMessage } from '../src/shared/dispatch.ts'
import { groupTasks, kept, partOf, taskOwners, taskParts } from '../src/shared/group-tasks.ts'

let at = 0
const m = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++at}`, at, from, kind, text, ...more })
const goals = (messages: GroupMessage[]) => taskParts(messages).map(part => [part.goal, part.messages.length])

describe('群里的一件事', () => {
  it('撤回的那句不算事情，也不算答过；撤回以后同一个编号又发的照算', () => {
    const list = [
      m('me', 'say', '做甲', { id: 'a' }), m('claude', 'ask', '用哪个？', { id: '题', options: ['一', '二'] }), m('me', 'say', '一', { id: 'b', answer: '题' }),
      m('me', 'say', '做乙', { id: 'c', task: 'new' }), m('claude', 'status', '没送到', { withdraws: 'b' }), m('claude', 'status', '没送到', { withdraws: 'c' }),
    ]
    expect(kept(list).map(item => item.id)).toEqual(['a', '题'])
    expect([...openAsks(kept(list))]).toEqual(['题'])
    expect(taskParts(kept(list)).map(part => part.id)).toEqual(['a'])
    expect(groupTasks(kept(list), []).map(task => task.id)).toEqual(['a'])
    const again = [...list, m('me', 'say', '做乙', { id: 'c', task: 'new' })]
    expect(taskParts(kept(again)).map(part => part.id).sort()).toEqual(['a', 'c'])
  })
  it.each([
    ['合并', true, '甲', 'a'],
    ['拆分', false, '乙', 'b'],
    ['照旧', false, '甲', 'a'],
  ] as const)('初步归属不挡分工按目标%s，派活跟着原话走', (_, closed, goal, expected) => {
    const list = [
      m('me', 'say', '查甲', { id: 'a', owner: 'a' }), m('claude', 'plan', '', { origin: 'a', goal: '甲' }),
      ...(closed ? [m('claude', 'summary', '好了', { origin: 'a' })] : []),
      m('me', 'say', '再查一下', { id: 'b', owner: closed ? 'b' : 'a' }),
      m('codex', 'report', '甲交回', { origin: 'a', began: at - 1 }),
      m('claude', 'plan', '', { origin: 'b', goal }),
    ]
    const parts = taskParts(list)
    const shape = (items: typeof parts) => items.map(part => ({ ...part, messages: part.messages.map(item => item.id) }))
    expect(shape(parts)).toEqual(shape(taskParts(list.map(({ owner, origin, ...item }) => item))))
    const runs = [{ id: '派活', startedAt: list[0]!.at }, { id: 'direct:b:codex', startedAt: list[0]!.at }]
    expect(taskOwners(list, parts, runs, { 派活: 'b' })).toMatchObject({ b: expected, 派活: expected, 'direct:b:codex': expected })
  })
  it('旧轮分工和交回不跟着最新一句拆走，手打切回旧拍板后不按目标再拆', () => {
    const list = [
      m('me', 'say', '甲', { id: 'a', owner: 'a' }), m('claude', 'plan', '', { goal: '甲', origin: 'a' }),
      m('me', 'say', '乙', { id: 'b', owner: 'a' }), m('claude', 'plan', '', { goal: '旧目标', origin: 'a' }),
      m('claude', 'ask', '还查吗？', { origin: 'a' }), m('claude', 'plan', '', { goal: '乙', origin: 'b' }),
      m('me', 'say', '再查', { id: 'c', owner: 'a' }), m('claude', 'plan', '', { goal: '另一目标', origin: 'c' }),
    ]
    expect(goals(list)).toEqual([['乙', 2], ['甲', 6]])
  })
  it('做完以后再开口是新的一件，没做完时补充的话还是同一件', () => {
    expect(goals([
      m('me', 'say', '把首页改成蓝色。顺便看看字号'), m('claude', 'plan', '', { goal: '首页换成蓝色' }), m('me', 'say', '再深一点'), m('claude', 'summary', '换好了'),
      m('me', 'say', '另外查一下访问量'), m('claude', 'say', '昨天 300 次'),
      m('me', 'say', '再查前天的'),
    ])).toEqual([['首页换成蓝色', 4], ['另外查一下访问量', 2], ['再查前天的', 1]])
  })
  it('分工写的目标和上一件一样就接着算，没做完时写了别的目标就另算一件', () => {
    expect(goals([
      m('me', 'say', '改首页'), m('claude', 'plan', '', { goal: '首页换成蓝色' }), m('claude', 'summary', '换好了'),
      m('me', 'say', '不够深'), m('claude', 'plan', '', { goal: '首页换成蓝色。' }),
      m('me', 'say', '先做登录'), m('claude', 'plan', '', { goal: '做登录页' }),
    ])).toEqual([['首页换成蓝色', 5], ['做登录页', 2]])
  })
  it('做完后只说继续、好的还是同一件，说了具体的才是新的', () => {
    for (const [text, count] of [['继续', 1], ['好的，继续做吧', 1], ['可以。', 1], ['改下这个', 2], ['做登录', 2], ['继续做登录', 2]] as const) {
      expect(taskParts([m('me', 'say', '改首页'), m('claude', 'summary', '好了'), m('me', 'say', text)]), text).toHaveLength(count)
    }
  })
  it('交回得晚的活归到派出去时的那件，问进度和监控台自己说的话不算', () => {
    const first = m('me', 'say', '改首页'), done = m('claude', 'summary', '好了'), began = done.at - 0.5
    const parts = taskParts([first, done, m('me', 'say', '做登录'), m('codex', 'report', '首页测完了', { began }), m('me', 'say', '进度怎么样了', { query: true }), m('claude', 'status', '还在干')])
    expect(parts.map(part => part.messages.length)).toEqual([3, 1])
  })
  it('换了目标时，之前派的活晚交回仍归原来那件；答过的拍板不再算等着；版本号不同是两件', () => {
    const list = [m('me', 'say', '改首页'), m('claude', 'plan', '', { goal: '改首页' }), m('claude', 'ask', '用蓝色吗？')]
    const began = at - 0.5
    list.push(m('me', 'say', '先做登录'), m('codex', 'report', '首页好了', { began, results: [{ name: '首页', kind: 'file', target: '/a.png' }] }), m('claude', 'plan', '', { goal: '做登录' }))
    const [now, before] = groupTasks(list, [], false)
    expect(now).toMatchObject({ goal: '做登录', results: [] })
    expect(before).toMatchObject({ goal: '改首页', state: 'idle', results: [{ name: '首页' }] })
    expect(before!.blocked).toBeUndefined()
    expect(goals([m('me', 'say', '发布'), m('claude', 'plan', '', { goal: '发布 1.23' }), m('claude', 'summary', '好了'), m('me', 'say', '再发'), m('claude', 'plan', '', { goal: '发布 12.3' })])).toHaveLength(2)
  })
  it('同一件事重新分工后，上一轮晚交回的不把新的一步算成做完', () => {
    const plan = (text: string) => m('claude', 'plan', '', { goal: '改首页', tasks: [{ from: 'codex', text }] })
    const list = [m('me', 'say', '改首页'), plan('改布局')], first = at * 1
    at += 60_000
    list.push(m('me', 'say', '再加按钮'), plan('加按钮'), m('codex', 'report', '布局好了', { began: first + 1 }))
    expect(groupTasks(list, [], false)[0]!.steps).toMatchObject([{ text: '加按钮', state: 'waiting' }])
    expect(groupTasks([...list, m('codex', 'report', '按钮好了', { began: at })], [], false)[0]!.steps).toMatchObject([{ state: 'done' }])
  })
  it('算得出每家做到哪、卡在哪和成果', () => {
    const base = [m('me', 'say', '做登录'), m('claude', 'plan', '', { goal: '做登录页', tasks: [{ from: 'codex', text: '写接口' }, { from: 'antigravity', text: '查资料' }, { from: 'claude', text: '画页面' }] }), m('codex', 'failed', '网络断了')]
    const run = (agent: 'codex' | 'antigravity') => ({ agent, state: 'running' as const, startedAt: at })
    expect(groupTasks(base, [run('antigravity')], false)[0]).toMatchObject({ state: 'running', blocked: { text: '网络断了' }, steps: [{ state: 'failed' }, { state: 'running' }, { state: 'waiting' }] })
    expect(groupTasks(base, [], false)[0]).toMatchObject({ state: 'blocked' })
    const ask = m('claude', 'ask', '要不要换网络？')
    expect(groupTasks([...base, ask], [], false)[0]).toMatchObject({ state: 'waiting', blocked: { text: '要不要换网络？', message: ask.id } })
    const end = m('claude', 'summary', '登录能用了', { results: [{ name: '登录页', kind: 'link', target: 'https://example.com' }] })
    const task = groupTasks([...base, ask, m('me', 'say', '换', { answer: ask.id }), end], [], false)[0]!
    expect(task).toMatchObject({ state: 'done', latest: { text: '换' }, summary: '登录能用了', results: [{ name: '登录页', message: end.id, index: 0 }] })
    expect(task.blocked).toBeUndefined()
    expect(JSON.stringify(task)).not.toContain('example.com')
    expect(task.steps.map(step => step.state)).toEqual(['failed', 'done', 'done'])
  })
  it('task 指定 new 时哪怕上一件没做完也另起一件，指定 id 找不到按没带处理', () => {
    const a = m('me', 'say', '改首页')
    const b = m('me', 'say', '查慢查询', { task: 'new' })
    const c = m('me', 'say', '补充一句', { task: '不存在的id' })
    const parts = taskParts([
      a, m('claude', 'plan', '', { goal: '改首页' }),
      b, m('claude', 'plan', '', { goal: '查慢查询' }),
      c, m('claude', 'say', '收到'),
    ])
    expect(parts.map(part => [part.id, part.goal, part.messages.length])).toEqual([
      [a.id, '改首页', 2],
      [b.id, '查慢查询', 4],
    ])
    // 上一件做完后带不存在的 id，同样按没带处理另起一件。
    const d = m('me', 'say', '顺便看日志', { task: '还是不存在' })
    const afterDone = taskParts([a, m('claude', 'summary', '好了'), d])
    expect(afterDone.map(part => part.id)).toEqual([a.id, d.id])
  })
  it('人指定过的归属不被分工目标改掉，还没写明目标时才用分工目标命名', () => {
    const a = m('me', 'say', '改首页')
    const b = m('me', 'say', '另起一件', { task: 'new' })
    // 新起一件后分工目标和上一件相同，也不能并回上一件；且用分工目标当新事名字。
    const list: GroupMessage[] = [
      a, m('claude', 'plan', '', { goal: '改首页' }),
      b, m('claude', 'plan', '', { goal: '改首页' }),
      // 回到已有写明目标的旧事，随后分工写了不同目标：不另起、不改名。
      m('me', 'say', '顺便看下页脚', { task: a.id }), m('claude', 'plan', '', { goal: '改页脚' }),
    ]
    const parts = taskParts(list)
    expect(parts.map(part => [part.id, part.goal, part.messages.length])).toEqual([
      [b.id, '改首页', 2],
      [a.id, '改首页', 4],
    ])
    // 还没写明目标的事被 task 指定后再分工，仍用分工目标命名，且不并回上一件。
    const c = m('me', 'say', '先查一下', { task: 'new' })
    const parts2 = taskParts([
      a, m('claude', 'plan', '', { goal: '改首页' }),
      c, m('claude', 'say', '查到了'),
      m('me', 'say', '继续查细节', { task: c.id }), m('claude', 'plan', '', { goal: '改首页' }),
    ])
    expect(parts2.map(part => [part.id, part.goal, part.named, part.messages.length])).toEqual([
      [a.id, '改首页', true, 2],
      [c.id, '改首页', true, 4],
    ])
    // 总指挥再发下一句没带 task 的话后，分工换目标恢复按原规则另起一件。
    const next = m('me', 'say', '转去做支付')
    const parts3 = taskParts([...list, next, m('claude', 'plan', '', { goal: '做支付' })])
    expect(parts3.map(part => [part.id, part.goal])).toEqual([
      [b.id, '改首页'],
      [a.id, '改首页'],
      [next.id, '做支付'],
    ])
  })
  it('同时两件事交替说话：旧事挪到最后且 id 和 startedAt 不变，后续消息跟过去', () => {
    const a = m('me', 'say', '改首页')
    const b = m('me', 'say', '做登录', { task: 'new' })
    const r1 = m('me', 'say', '首页再调深一点', { task: a.id })
    const r2 = m('me', 'say', '登录加验证码', { task: b.id })
    const r3 = m('me', 'say', '首页可以了', { task: a.id })
    const list: GroupMessage[] = [
      a, m('claude', 'plan', '', { goal: '改首页' }),
      b, m('claude', 'plan', '', { goal: '做登录' }),
      r1, m('claude', 'say', '好的调深首页'),
      r2, m('claude', 'say', '好的加验证码'),
      r3, m('claude', 'summary', '首页改完了'),
    ]
    const parts = taskParts(list)
    expect(parts.map(part => part.id)).toEqual([b.id, a.id])
    expect(parts[0]).toMatchObject({ id: b.id, startedAt: b.at, activeAt: [b.at, r2.at] })
    expect(parts[1]).toMatchObject({ id: a.id, startedAt: a.at, activeAt: [a.at, r1.at, r3.at] })
    expect(parts[0]!.messages.map(item => item.text)).toEqual(['做登录', '', '登录加验证码', '好的加验证码'])
    expect(parts[1]!.messages.map(item => item.text)).toEqual(['改首页', '', '首页再调深一点', '好的调深首页', '首页可以了', '首页改完了'])
    expect(groupTasks(list, [], false).map(task => [task.id, task.state, task.startedAt])).toEqual([
      [a.id, 'done', a.at],
      [b.id, 'idle', b.at],
    ])
  })
  it('答旧事的拍板归回旧事并挪到最后，找不到那条 ask 时按原规则', () => {
    const a = m('me', 'say', '改首页')
    const planA = m('claude', 'plan', '', { goal: '改首页' })
    const beganA = planA.at + 0.5
    const b = m('me', 'say', '做登录', { task: 'new' })
    const planB = m('claude', 'plan', '', { goal: '做登录' })
    // 乙开始以后，甲早先派出的活才交回一条拍板。
    const askA = m('claude', 'ask', '首页用蓝色吗？', { began: beganA, options: ['用蓝色', '保持原色'] })
    const beforeReply: GroupMessage[] = [a, planA, b, planB, askA]
    const [beforeTop, beforeSecond] = groupTasks(beforeReply, [], false)
    expect(beforeTop).toMatchObject({ id: b.id, state: 'idle' })
    expect(beforeSecond).toMatchObject({ id: a.id, state: 'waiting', blocked: { text: askA.text, message: askA.id } })

    const reply = m('me', 'say', '用蓝色', { answer: askA.id })
    const list: GroupMessage[] = [...beforeReply, reply, m('claude', 'say', '收到，首页改蓝色')]
    const parts = taskParts(list)
    expect(parts.map(part => [part.id, part.messages.length])).toEqual([
      [b.id, 2],
      [a.id, 5],
    ])
    expect(parts[1]!.activeAt).toEqual([a.at, reply.at])
    const [top, second] = groupTasks(list, [], false)
    expect(top).toMatchObject({ id: a.id, state: 'idle', latest: { text: '用蓝色' } })
    expect(top!.blocked).toBeUndefined()
    expect(second).toMatchObject({ id: b.id, state: 'idle' })
    expect(groupTasks([...list, m('claude', 'summary', '首页改好了')], [], false)[0]).toMatchObject({ id: a.id, state: 'done' })

    // 找不到 ask 时按原规则：上一件做完了就另起新件。
    const orphan = m('me', 'say', '批准', { answer: 'missing-ask' })
    const fallback = taskParts([m('me', 'say', '改首页'), m('claude', 'summary', '好了'), orphan])
    expect(fallback.map(part => part.id)).toHaveLength(2)
    expect(fallback[1]!.id).toBe(orphan.id)
  })
  it('判断上一件是否收尾用当前这句话之前的全群拍板状态', () => {
    const a = m('me', 'say', '做甲')
    const planA = m('claude', 'plan', '', { goal: '做甲' })
    const beganA = planA.at + 0.5
    const ask1 = m('claude', 'ask', '甲提问一？')
    // 没带 task/answer 直接切去乙，顺带关掉甲的问一。
    const b = m('me', 'say', '先做乙')
    const planB = m('claude', 'plan', '', { goal: '做乙' })
    const ask2 = m('claude', 'ask', '甲早先派活交回并提问二？', { began: beganA })
    const answer2 = m('me', 'say', '同意问二', { answer: ask2.id })
    const sumA = m('claude', 'summary', '甲做完了')
    const c = m('me', 'say', '做丙')

    const list: GroupMessage[] = [a, planA, ask1, b, planB, ask2, answer2, sumA, c]
    const parts = taskParts(list)
    expect(parts.map(part => [part.id, part.goal])).toEqual([
      [b.id, '做乙'],
      [a.id, '做甲'],
      [c.id, '做丙'],
    ])
    expect(groupTasks(list, [], false).map(task => [task.id, task.state])).toEqual([
      [c.id, 'idle'],
      [a.id, 'done'],
      [b.id, 'idle'],
    ])
  })
  it('指定过归属或恢复过的旧事不被后续分工整件并回，中间夹普通话也不丢原 id、startedAt 和 activeAt', () => {
    const a = m('me', 'say', '改首页')
    const planA = m('claude', 'plan', '', { goal: '改首页' })
    const b = m('me', 'say', '另起一件', { task: 'new' })
    const middleB = m('me', 'say', '再补一句细节')
    const planB = m('claude', 'plan', '', { goal: '改首页' })
    const partsNew = taskParts([a, planA, b, middleB, planB])
    expect(partsNew.map(part => [part.id, part.goal, part.named, part.startedAt, part.activeAt])).toEqual([
      [a.id, '改首页', true, a.at, [a.at]],
      [b.id, '改首页', true, b.at, [b.at]],
    ])

    // 未命名的旧事被 task:id 恢复后，中间夹一句没带 task 的话，随后分工目标与前一件相同，也不能被并回。
    const old = m('me', 'say', '先查一下缓存')
    const oldSay = m('claude', 'say', '已记录')
    const other = m('me', 'say', '做登录', { task: 'new' })
    const planOther = m('claude', 'plan', '', { goal: '做登录' })
    const resumed = m('me', 'say', '回到缓存这件事', { task: old.id })
    const follow = m('me', 'say', '继续查细节')
    const planSame = m('claude', 'plan', '', { goal: '做登录' })
    const partsResumed = taskParts([old, oldSay, other, planOther, resumed, follow, planSame])
    expect(partsResumed.map(part => [part.id, part.goal, part.named, part.startedAt, part.activeAt])).toEqual([
      [other.id, '做登录', true, other.at, [other.at]],
      [old.id, '做登录', true, old.at, [old.at, resumed.at]],
    ])
  })
  it('同一毫秒内切换时，归属按消息原来的先后，不按最终数组顺序', () => {
    const t1 = ++at + 100
    const a = m('me', 'say', '做甲', { at: t1 })
    const b = m('me', 'say', '做乙', { at: t1, task: 'new' })
    const t2 = t1 + 100
    const backA = m('me', 'say', '切回甲', { at: t2, task: a.id })
    const late = m('codex', 'report', '同毫秒派给乙的活交回了', { at: t2 + 10, began: t1 })
    const parts = taskParts([a, b, backA, late])
    expect(parts.map(part => part.id)).toEqual([b.id, a.id])
    expect(parts[0]!.messages.map(item => item.id)).toContain(late.id)
    expect(parts[1]!.messages.map(item => item.id)).not.toContain(late.id)
    expect(partOf(parts, t1)?.id).toBe(b.id)

    // 同一毫秒内先甲、再乙、再切回甲，之后才切乙：t3 时刻最后在做的是甲。
    const t3 = t2 + 100
    const x = m('me', 'say', '甲事', { at: t3 })
    const y = m('me', 'say', '乙事', { at: t3, task: 'new' })
    const xAgain = m('me', 'say', '还是做甲', { at: t3, task: x.id })
    const t4 = t3 + 100
    const backY = m('me', 'say', '切到乙', { at: t4, task: y.id })
    const parts2 = taskParts([x, y, xAgain, backY])
    expect(parts2.map(part => part.id)).toEqual([x.id, y.id])
    expect(partOf(parts2, t3)?.id).toBe(x.id)
    expect(partOf(parts2, t4)?.id).toBe(y.id)
  })
  it('旧事接着做之后 Codex 才交回原来那件，仍归到派出去那一刻正在做的那件', () => {
    const a = m('me', 'say', '改首页'), planA = m('claude', 'plan', '', { goal: '改首页' }), beganA1 = planA.at + 0.5
    const b = m('me', 'say', '做登录', { task: 'new' }), planB = m('claude', 'plan', '', { goal: '做登录' }), beganB = planB.at + 0.5
    const resumeA = m('me', 'say', '接着改首页', { task: a.id }), beganA2 = resumeA.at + 0.5
    const reportB = m('codex', 'report', '登录接口写完了', { began: beganB })
    const reportA1 = m('codex', 'report', '首页第一轮好了', { began: beganA1 })
    const reportA2 = m('codex', 'report', '首页第二轮好了', { began: beganA2 })
    const list: GroupMessage[] = [a, planA, b, planB, resumeA, reportB, reportA1, reportA2]
    const parts = taskParts(list)
    expect(parts.map(part => part.id)).toEqual([b.id, a.id])
    expect(parts[0]!.messages.map(item => item.id)).toContain(reportB.id)
    expect(parts[0]!.messages.map(item => item.id)).not.toContain(reportA1.id)
    expect(parts[1]!.messages.map(item => item.id)).toEqual([a.id, planA.id, resumeA.id, reportA1.id, reportA2.id])

    // 正在跑的活按 partOf 归到对应事。
    const tasks = groupTasks(
      [a, planA, b, planB, resumeA],
      [{ agent: 'codex', state: 'running', startedAt: beganB }],
      false,
    )
    expect(tasks.map(task => [task.id, task.state])).toEqual([
      [a.id, 'idle'],
      [b.id, 'running'],
    ])

    // 只有 startedAt 的调用方照旧能用 partOf。
    const simple = [{ id: 'r1', startedAt: 10 }, { id: 'r2', startedAt: 20 }]
    expect(partOf(simple, 5)).toBeUndefined()
    expect(partOf(simple, 10)?.id).toBe('r1')
    expect(partOf(simple, 19)?.id).toBe('r1')
    expect(partOf(simple, 20)?.id).toBe('r2')
    expect(partOf(simple, 99)?.id).toBe('r2')
  })
})

it('指定了说给哪件事的话，不会顺带答掉别的事的问题', () => {
  const ask = m('claude', 'ask', '登录页用哪种样式？', { options: ['甲', '乙'] })
  const list = [m('me', 'say', '做登录页'), ask, m('me', 'say', '另外把首页标题改短', { task: 'new' })]
  expect([...openAsks(list)]).toEqual([ask.id])
  expect(groupTasks(list, [], false).map(task => task.state)).toEqual(['idle', 'waiting'])
  expect([...openAsks([...list, m('me', 'say', '用甲', { task: list[0]!.id, answer: ask.id })])]).toEqual([])
})

it('验收归属：标准改动和核对结论按 accept 找并入的原话，显式指定优先', () => {
  const list = [
    m('me', 'say', '做甲', { id: 'a' }), m('claude', 'plan', '', { goal: '甲' }), m('claude', 'summary', '好了'),
    m('me', 'say', '再补一项', { id: '补充' }), m('claude', 'plan', '', { goal: '甲' }),
    m('me', 'say', '做乙', { id: 'b', task: 'new' }),
    m('claude', 'status', '标准改动', { id: '标准', accept: '补充' }),
    m('claude', 'status', '核对结论', { id: '结论', accept: 'a', origin: 'b' }),
    m('claude', 'status', '指定乙', { id: '指定', task: 'b', accept: 'a' }),
  ]
  expect(taskOwners(list, taskParts(list), [])).toMatchObject({ 补充: 'a', 标准: 'a', 结论: 'a', 指定: 'b' })
})

it.each([
  ['Claude 出错', 'claude', 'failed', 'blocked'], ['点了都停下', 'claude', 'stopped', 'stopped'], ['Codex 出错', 'codex', 'failed', 'blocked'],
] as const)('%s后只问一句，答完仍是没做完，接着说还是这件事', (_, from, kind, state) => {
  for (const answer of ['report', 'say'] as const) for (const text of ['刚才改到哪了，还差什么', '改好了吗？']) {
    const stop = m(from, kind, '停在半路')
    const list = [m('me', 'say', '改首页的字号'), stop, m('me', 'say', text), m('claude', answer, '只改了一半')]
    expect(groupTasks(list, [], false)[0]).toMatchObject({ state, blocked: { text: '停在半路', message: stop.id } })
    // 问了又问也一样，最后让它接着做才算新的一轮。
    list.push(m('me', 'say', '还差多少？'), m('claude', answer, '还差两处'), m('me', 'say', '把剩下的也改完'))
    expect(goals(list)).toEqual([['改首页的字号', 7]])
    expect(groupTasks([...list, m('claude', 'report', '全改完了')], [], false)[0]!.state).toBe('done')
    // 出错的有总结就算收尾；他自己点停的，没有新交代就来的总结不算。
    expect(groupTasks([...list.slice(0, 3), m('claude', 'summary', '其实已经改完')], [], false)[0]!.state).toBe(kind === 'stopped' ? 'stopped' : 'done')
  }
})
it.each([
  ['把 a!=b 改成 a===b。然后跑一遍', '把 a!=b 改成 a===b。'], ['页面 example.com/list?page=2 打不开', '页面 example.com/list?page=2 打不开'],
  ['foo?.bar 报错了！先查这个', 'foo?.bar 报错了！'], ['「保留？」这个按钮改成「留下」；别的不动', '「保留？」这个按钮改成「留下」；'],
  ['「先删？还是先留？」这句改短', '「先删？还是先留？」这句改短'], ['改成 color:red;top:0 试试', '改成 color:red;top:0 试试'], ['要继续吗?我看行', '要继续吗?'],
])('事情的名字不断在半截：%s', (text, goal) => {
  expect(taskParts([m('me', 'say', text)])[0]!.goal).toBe(goal)
})
it('停下后让它接着做、换个说法请它做，汇报完照样算做完；没停过的问答也不受影响', () => {
  for (const text of ['继续', '把剩下的也改完', '能把剩下的改完吗？', '帮我看看还差什么，一起改了',
    '把剩下的做完，好吗？', '剩下的也改完行不行？', '剩下的改完可以吗？', '剩下两处也修了吧？', '把那几个哪里都别漏，全改了',
    '重新跑一遍测试，看看还有多少没过', '跑一遍测试，看哪几条没过', '把剩下的改了，看看还有什么问题',
    '直接上线行吗？', '剩下的发布了吧？', '改好的先提交，可以吗？', '首页别动，把登录改了行吗？', '别忘了把登录也改了，好吗？']) {
    const list = [m('me', 'say', '改首页的字号'), m('claude', 'stopped', '都停下了'), m('me', 'say', text), m('claude', 'report', '改完了')]
    expect(groupTasks(list, [], false)[0]!.state, text).toBe('done')
  }
  expect(groupTasks([m('me', 'say', '首页是什么颜色？'), m('claude', 'say', '蓝色')], [], false)[0]!.state).toBe('done')
  const retried = [m('me', 'say', '查慢查询'), m('codex', 'failed', '断了'), m('me', 'say', '再查一次'), m('codex', 'report', '查完了'), m('me', 'say', '慢在哪？'), m('claude', 'say', '少索引')]
  expect(groupTasks(retried, [], false)[0]!.state).toBe('done')
})

it('停下后提到改、做、跑，但只是在问的，答完仍是没做完', () => {
  for (const text of ['都改完了吧？', '剩下的也改完了吗？', '你把首页改了，登录呢？', '你把首页改成蓝色了？', '刚才把哪些文件删了？', '有没有把首页改完？',
    '测试跑完没有？', '这样改行不行？', '先前改的首页是什么颜色？', '再改一次要多久？', '全部改动有多少？', '测试还差几条？', '查询慢在哪？', '为什么停了，是不是没跑测试？',
    '停下，别再改了行吗？', '先不做了可以吗？', '能不能先别改了？', '帮我停下，剩下的不用改了好吗？', '已经上线了吧？', '上线后效果行不行？', '提交记录还在吗？']) {
    for (const [kind, state] of [['stopped', 'stopped'], ['failed', 'blocked']] as const) {
      const list = [m('me', 'say', '改首页的字号'), m('claude', kind, '停在半路'), m('me', 'say', text), m('claude', 'report', '说明一下')]
      expect(groupTasks(list, [], false)[0]!.state, text).toBe(state)
    }
  }
})

const progress = ['请问刚才改到哪了', '帮我看看还差什么', '说说进度', '汇报一下进度', '总结一下目前情况', '你改完了没', '只看一下现在的状态', '先停一下',
  '麻烦说一下现在的进展', '汇报一下', '登录页做得怎么样了', '帮我看看改了哪些', '好的，说说进度', '先停一下，说说改到哪了', '请问还剩多少？']
it.each(progress)('停在半路问一句「%s」，答完仍是没做完，接着说还是这件事', text => {
  for (const [kind, state] of [['stopped', 'stopped'], ['failed', 'blocked']] as const) for (const planned of [false, true]) for (const answer of ['say', 'report', 'summary'] as const) {
    const plan = planned ? [m('claude', 'plan', '', { goal: '改首页', tasks: [{ from: 'claude', text: '改首页' }] })] : []
    const list = [m('me', 'say', '把首页改一下'), ...plan, m('claude', kind, '停在半路'), m('me', 'say', text), m('claude', answer, '只改了一半', { idle: true })]
    expect(groupTasks(list, [], false)[0]!.state, [kind, planned, answer].join()).toBe(state)
    expect(taskParts([...list, m('me', 'say', '把剩下的也改完')]), [kind, planned, answer].join()).toHaveLength(1)
    // 旧记录没记它动没动过手，只看他问的是什么。出错的有总结就算收尾，和原来一样。
    if (kind === 'stopped' || answer !== 'summary') expect(groupTasks([...list.slice(0, -1), m('claude', answer, '只改了一半')], [], false)[0]!.state, '旧记录' + kind + answer).toBe(state)
  }
})
it.each(['帮我看看还差什么，一起改了', '说说进度，再把剩下的改完', '帮我看看哪里错了改一下', '请把状态栏改成蓝色', '修改状态栏的颜色', '看看还差什么，然后补上', '请继续', '好的'])('停在半路说「%s」是让它接着做，动过手、说完了就算做完', text => {
  for (const kind of ['stopped', 'failed'] as const) for (const answer of ['say', 'report', 'summary'] as const)
    expect(groupTasks([m('me', 'say', '把首页改一下'), m('claude', kind, '停在半路'), m('me', 'say', text), m('claude', answer, '改完了')], [], false)[0]!.state, kind + answer).toBe('done')
})
it('Claude 出错后再问一遍，只动嘴答完也算做完；点停后只看不改的那句，查完就算做完', () => {
  expect(groupTasks([m('me', 'say', '首页是什么颜色？'), m('claude', 'failed', '断网了'), m('me', 'say', '再说一遍'), m('claude', 'say', '蓝色', { idle: true })], [], false)[0]!.state).toBe('done')
  const look = (text: string) => groupTasks([m('me', 'say', '查登录为什么慢', { look: true }), m('claude', 'stopped', '都停下了'), m('me', 'say', text, { look: true }), m('claude', 'summary', '少索引', { idle: true })], [], false)[0]!.state
  expect([look('接着查'), look('说说进度'), look('先放着')]).toEqual(['done', 'stopped', 'stopped'])
})

const casual = ['怎么停了', '为啥停了', '还差啥', '还剩啥没弄', '现在啥情况', '目前怎样', '给我个进度', '报一下进度', '你觉得还要多久', '你刚刚做了些啥', '看看结果', '列一下改过的文件',
  '把改过的地方列出来', '帮我瞅瞅还差什么', '帮我查查刚才改了哪些文件', '解释一下刚才的改动', '怎么不继续了', '麻烦解释下咋停了']
it.each(casual)('停在半路换个说法问「%s」，答完仍是没做完，接着说还是这件事', text => {
  for (const [from, kind, state] of [['claude', 'stopped', 'stopped'], ['claude', 'failed', 'blocked'], ['codex', 'failed', 'blocked']] as const) for (const planned of [false, true]) for (const answer of ['say', 'report', 'summary'] as const) for (const look of [false, true]) {
    const plan = planned ? [m('claude', 'plan', '', { goal: '改首页', tasks: [{ from: 'claude', text: '改首页' }] })] : [], name = [from, kind, planned, answer, look].join()
    const list = [m('me', 'say', '把首页改一下'), ...plan, m(from, kind, '停在半路'), m('me', 'say', text, look ? { look } : {}), m('claude', answer, '只改了一半', { idle: true })]
    expect(groupTasks(list, [], false)[0]!.state, name).toBe(state)
    expect(taskParts([...list, m('me', 'say', '把剩下的也改完')]), name).toHaveLength(1)
    // 旧记录没记动没动过手，靠认出他在问。
    if (answer !== 'summary') expect(groupTasks([...list.slice(0, -1), m('claude', answer, '只改了一半')], [], false)[0]!.state, '旧记录' + name).toBe(state)
  }
})
it('出错后说了句没认出是在让人动手的，Claude 什么都没动就不算解决；动过手，或明说了接着做的，照旧算做完', () => {
  const end = (text: string, idle: boolean, first: Partial<GroupMessage> = {}, goal = '把首页改一下') => (['say', 'report', 'summary'] as const).map(answer =>
    groupTasks([m('me', 'say', goal, first), m('claude', 'failed', '断网了'), m('me', 'say', text), m('claude', answer, '说完了', { idle })], [], false)[0]!.state)
  for (const text of ['首页那边说来听听', '人呢', '登录页的按钮挪到左边']) expect([end(text, true), end(text, false)], text).toEqual([Array(3).fill('blocked'), Array(3).fill('done')])
  for (const text of ['继续', '好的', 'OK', '再试一次', '重新来', '把剩下的改完', '能把剩下的改完吗？']) expect(end(text, true), text).toEqual(Array(3).fill('done'))
  // 本来就只要他说的，说出来就是做完。
  expect([end('说来听听', true, { look: true }), end('说来听听', true, {}, '首页是什么颜色？'), end('为啥停了', true, {}, '首页是什么颜色？')]).toEqual([Array(3).fill('done'), Array(3).fill('done'), Array(3).fill('blocked')])
})
it.each(['跑一下测试看看有没有问题', '检查一下有没有漏的，漏了就补', '进度条改成绿色，好吗', '登录页改完了没有？'])('停在半路说「%s」，Claude 真动过手再来说结果就算做完，什么都没动的不算', text => {
  for (const [from, kind, state] of [['claude', 'stopped', 'stopped'], ['claude', 'failed', 'blocked'], ['codex', 'failed', 'blocked']] as const) for (const answer of ['say', 'report', 'summary'] as const) {
    const list = [m('me', 'say', '把首页改一下'), m(from, kind, '停在半路'), m('me', 'say', text)]
    expect(groupTasks([...list, m('claude', answer, '改完了', { idle: false })], [], false)[0]!.state, [from, kind, answer].join()).toBe('done')
    if (text.endsWith('？')) expect(groupTasks([...list, m('claude', answer, '还没', { idle: true })], [], false)[0]!.state, [from, kind, answer].join()).toBe(state)
  }
})
it('点停后接着改到一半又让先停着，Claude 应的那句不算做完，再问一句也不算', () => {
  const stop = [m('me', 'say', '把首页改一下'), m('claude', 'stopped', '都停下了'), m('me', 'say', '把剩下的改完')]
  for (const text of ['先放着', '先停一下，说说改到哪了']) {
    const held = [...stop, m('me', 'say', text), m('claude', 'report', '改了一半，停在这里', { idle: false })]
    expect(groupTasks(held, [], false)[0]!.state, text).toBe('stopped')
    expect(groupTasks([...held, m('me', 'say', '改到哪了？'), m('claude', 'report', '改了一半', { idle: false })], [], false)[0]!.state, text).toBe('stopped')
    expect(groupTasks([...held, m('me', 'say', '继续'), m('claude', 'report', '改完了', { idle: false })], [], false)[0]!.state, text).toBe('done')
  }
  // 没有他开口，Claude 自己来说的不算。
  expect(groupTasks([...stop.slice(0, 2), m('claude', 'report', '改完了', { idle: false })], [], false)[0]!.state).toBe('stopped')
})
it('点停后切到只看不改再说话：停下的那件本来是动手做的，光说不算做完；本来就只看的，查完就算', () => {
  const end = (text: string, ...before: GroupMessage[]) => groupTasks([...before, m('claude', 'stopped', '都停下了'), m('me', 'say', text, { look: true }), m('claude', 'say', '说完了', { idle: true })], [], false)[0]!.state
  const change = () => m('me', 'say', '把首页改一下'), check = () => m('me', 'say', '查登录为什么慢', { look: true })
  for (const text of ['列一下改过的文件', '把改过的地方列出来', '接着查', '手机上的也说说']) expect([end(text, change()), end(text, change(), m('me', 'say', '进度呢？', { look: true }))], text).toEqual(['stopped', 'stopped'])
  expect([end('接着查', check()), end('接着查', check(), m('me', 'say', '还要多久？'))]).toEqual(['done', 'done'])
  // 先查后改的，停下的是改。
  expect(end('接着查', check(), m('me', 'say', '把它改掉'))).toBe('stopped')
  const task = change()
  expect(end('接着查', task, m('claude', 'summary', '改完了'), m('me', 'say', '查手机上为什么慢', { look: true, task: task.id }))).toBe('done')
})

it('同时点了两家，两家都交回才算做完；补一句不另开一件', () => {
  const ask = m('me', 'say', '@Codex @Antigravity 各查一遍登录慢', { look: true, directTo: ['codex', 'antigravity'] })
  const back = (from: 'codex' | 'antigravity', kind: 'report' | 'failed' = 'report') => m(from, kind, from + kind, { direct: ask.id, origin: ask.id, began: ask.at, run: from })
  const first = back('codex'), more = m('me', 'say', '顺便看下手机上慢不慢')
  expect(groupTasks([ask, first], [], false)[0]!.state).toBe('idle')
  expect(taskParts([ask, first, more])).toHaveLength(1)
  expect(groupTasks([ask, first, back('antigravity')], [], false)[0]!.state).toBe('done')
  expect(groupTasks([ask, first, back('antigravity', 'failed')], [], false)[0]!.state).toBe('blocked')
  // 先以为断了、后来读到做完的，按最后一条算。
  expect(groupTasks([ask, back('codex', 'failed'), back('antigravity'), back('codex')], [], false)[0]!.state).toBe('done')
  // Codex 额度用完换给 Antigravity，同一家交回两件也算齐。
  expect(groupTasks([ask, back('antigravity'), { ...back('antigravity'), run: '换来的' }], [], false)[0]!.state).toBe('done')
  // 旧记录没有名单，维持原来的算法。
  const { directTo: _, ...old } = ask
  expect(groupTasks([old, first], [], false)[0]!.state).toBe('done')
})

it('点到的一家没派出去，任务卡写没做完和原因，另一家交回也不算做完', () => {
  const ask = m('me', 'say', '@Codex @Antigravity 各查一遍登录慢', { directTo: ['codex', 'antigravity'] })
  const missed = m('claude', 'status', '没能启动 Antigravity，这次没有派出去。', { origin: ask.id, missed: 'antigravity' })
  const back = m('codex', 'report', '查完了', { direct: ask.id, origin: ask.id, began: ask.at, run: 'r1' })
  for (const list of [[ask, missed], [ask, missed, back]]) {
    expect(groupTasks(list, [], false)[0]).toMatchObject({ state: 'blocked', blocked: { text: missed.text, message: missed.id } })
  }
  const again = m('me', 'say', '@Antigravity 再查一次', { directTo: ['antigravity'] })
  expect(groupTasks([ask, missed, back, again, m('antigravity', 'report', '也查完了', { direct: again.id, origin: again.id, run: 'r2' })], [], false)).toMatchObject([{ state: 'done' }])
})

describe('总指挥自己点停的，单独一种状态', () => {
  const plan = () => m('claude', 'plan', '', { goal: '改查询', tasks: [{ from: 'codex', text: '改代码' }, { from: 'antigravity', text: '写说明' }] })
  const stateOf = (...messages: GroupMessage[]) => { const task = groupTasks([m('me', 'say', '改查询'), plan(), ...messages], [], false)[0]!; return [task.state, task.steps.map(step => step.state), task.blocked?.text] }
  it('停一件派出去的活、都停下，都是已停下；不是他点的停下和旧记录照旧算出错', () => {
    expect(stateOf(m('codex', 'stopped', '他停的', { byMe: true, run: 'r1' }))).toEqual(['stopped', ['stopped', 'waiting'], '他停的'])
    expect(stateOf(m('claude', 'stopped', '都停下了'))).toEqual(['stopped', ['waiting', 'waiting'], '都停下了'])
    expect(stateOf(m('codex', 'stopped', '别处停的', { run: 'r1' }))).toEqual(['blocked', ['failed', 'waiting'], '别处停的'])
    expect(stateOf(m('codex', 'failed', '太久没进展，自动停下了', { run: 'r1' }))).toEqual(['blocked', ['failed', 'waiting'], '太久没进展，自动停下了'])
  })
  it('一家真出错、又停了另一家：先说出错的；出错以后重派、再被他点停的，说已停下', () => {
    const failed = m('codex', 'failed', '额度用完了', { run: 'r1' })
    expect(stateOf(failed, m('antigravity', 'stopped', '他停的', { byMe: true, run: 'r2' })).at(0)).toBe('blocked')
    const again = m('codex', 'failed', '断网了', { run: 'r1' })
    expect(stateOf(again, m('codex', 'stopped', '他停的', { byMe: true, run: 'r2', began: again.at + 1000 }))).toEqual(['stopped', ['stopped', 'waiting'], '他停的'])
    // 说了再试、还没重新派给出错的那家就停下，那次出错还在。
    expect(stateOf(m('codex', 'failed', '断网了', { run: 'r1' }), m('me', 'say', '再试一次'), m('claude', 'stopped', '都停下了')).at(0)).toBe('blocked')
    expect(stateOf(m('codex', 'failed', '断网了', { run: 'r1' }), m('claude', 'stopped', '都停下了')).at(0)).toBe('blocked')
  })
  it('停了以后 Claude 只说一声，不能算做完；接着干完了才算', () => {
    const stop = () => m('codex', 'stopped', '他停的', { byMe: true, run: 'r1' })
    const bare = groupTasks([m('me', 'say', '改查询'), stop(), m('claude', 'say', '知道了，先停着')], [], false)[0]!
    expect(bare.state).toBe('stopped')
    expect(stateOf(stop(), m('me', 'say', '接着干'), m('codex', 'report', '改完了', { run: 'r2' }), m('claude', 'summary', '都改完了')).at(0)).toBe('done')
  })
  it.each(['现在到哪了？', '说明写短一点', '@Antigravity 接着写说明'])('出错以后只说了「%s」再点都停下，出错的那家没再动过手，仍算出错', text => {
    const said = () => m('me', 'say', text), all = () => m('claude', 'stopped', '都停下了')
    expect(stateOf(m('codex', 'failed', '额度用完了', { run: 'r1' }), said(), all())).toEqual(['blocked', ['failed', 'waiting'], '额度用完了'])
    const first = m('me', 'say', '改查询'), missed = m('claude', 'status', '没派出去', { origin: first.id, missed: 'codex' })
    expect(groupTasks([first, missed, said(), all()], [], false)[0]).toMatchObject({ state: 'blocked', blocked: { text: '没派出去' } })
    // 另一家重新动手又被停，不算出错的那家动过。
    const failed = m('codex', 'failed', '额度用完了', { run: 'r1' }), asked = said()
    expect(stateOf(failed, asked, m('antigravity', 'stopped', '他停的', { byMe: true, run: 'r2', began: asked.at + 1000 }), all()).at(0)).toBe('blocked')
  })
  it('出错的那家后来又动过手、再点都停下，才算已停下；Claude 出错看他有没有又交代过', () => {
    const failed = m('codex', 'failed', '断网了', { run: 'r1' }), again = m('me', 'say', '再试一次')
    expect(stateOf(failed, again, m('codex', 'stopped', '他停的', { byMe: true, run: 'r2', began: again.at + 1000 }), m('claude', 'stopped', '都停下了')).at(0)).toBe('stopped')
    const after = (...said: GroupMessage[]) => stateOf(m('claude', 'failed', 'Claude 出错停下了'), ...said, m('claude', 'stopped', '都停下了')).at(0)
    expect([after(m('me', 'say', '接着干')), after(m('me', 'say', '改到哪了？')), after(m('me', 'say', '先放着')), after(m('me', 'say', '@Codex 你来改', { directTo: ['codex'] })), after()]).toEqual(['stopped', 'blocked', 'blocked', 'blocked', 'blocked'])
    // 第一次没停成，再点一次停成了，不再说还在干。
    expect(stateOf(m('claude', 'failed', '「改代码」没停下来，还在干，其他的都停下了。' + haltAgain), m('claude', 'stopped', '都停下了'))).toEqual(['stopped', ['waiting', 'waiting'], '都停下了'])
  })
  it('停下以后没有新交代，Claude 自己来汇报、总结，仍是已停下，没交回的不写做完', () => {
    const one = () => m('codex', 'stopped', '他停的', { byMe: true, run: 'r1' }), all = () => m('claude', 'stopped', '都停下了')
    for (const kind of ['say', 'report', 'summary'] as const) for (const stop of [one, all]) {
      expect(groupTasks([m('me', 'say', '改查询'), stop(), m('claude', kind, 'Codex 那件被停下了，只改了一半')], [], false)[0]!.state, kind).toBe('stopped')
      const planned = stateOf(stop(), m('claude', kind, 'Codex 那件被停下了，只改了一半'))
      expect([planned[0], planned[1]], kind).toEqual(['stopped', [stop === one ? 'stopped' : 'waiting', 'waiting']])
    }
    const mine = [m('me', 'say', '改查询'), m('claude', 'plan', '', { goal: '改查询', tasks: [{ from: 'claude', text: '改代码' }] }), all(), m('claude', 'summary', '被停下了')]
    expect(groupTasks(mine, [], false)[0]).toMatchObject({ state: 'stopped', steps: [{ state: 'stopped' }] })
  })
  it.each(['先放着，我想想', '好的，先停着吧', '先别改了', '等一下', '今天就到这', '晚点再说', '知道了', '先别改，好吗？', '先不改行不行？'])('停下以后他说「%s」，Claude 应一声，仍是已停下', text => {
    for (const kind of ['say', 'report', 'summary'] as const) for (const stop of [m('codex', 'stopped', '他停的', { byMe: true, run: 'r1' }), m('claude', 'stopped', '都停下了')]) {
      expect(groupTasks([m('me', 'say', '改查询'), stop, m('me', 'say', text), m('claude', kind, '好的，先停着')], [], false)[0]!.state, kind).toBe('stopped')
      expect(stateOf(stop, m('me', 'say', text), m('claude', kind, '好的，先停着')).at(0), kind).toBe('stopped')
    }
  })
  it('又交代过、也真有人接着动过手，才算做完；Claude 只是说话的不算', () => {
    const stop = () => m('claude', 'stopped', '都停下了')
    const end = (text: string, ...rest: GroupMessage[]) => groupTasks([m('me', 'say', '改查询'), stop(), m('me', 'say', text), ...rest], [], false)[0]!.state
    for (const text of ['接着干', '好的', '先别动首页，把登录改了', '不要改成弹窗，直接写在页面上', '按钮点了不动']) {
      expect(end(text, m('claude', 'say', '改完了')), text).toBe('done')
      expect(end(text, m('claude', 'summary', '好，等你想好', { idle: true })), text).toBe('stopped')
    }
    expect(end('接着干', m('codex', 'report', '改完了', { run: 'r2' }), m('claude', 'summary', '都好了', { idle: true }))).toBe('done')
    expect(end('接着干', m('claude', 'plan', '', { goal: '改查询' }), m('codex', 'report', '改完了', { run: 'r2' }), m('claude', 'summary', '都好了', { idle: true }))).toBe('done')
    // 先说接着干、又说先放着，应一声不算干完。
    expect(end('接着干', m('claude', 'plan', '', { goal: '改查询' }), m('me', 'say', '还是先放着吧'), m('claude', 'summary', '好的，先停着'))).toBe('stopped')
  })
  it('停了 Codex 的一件，它本来就在跑的另一件交回，不算停的那件做成了', () => {
    const stop = m('codex', 'stopped', '他停的', { byMe: true, run: 'r1', at: 90_000 })
    const list = (began: number) => groupTasks([{ ...m('me', 'say', '改查询'), at: 1000 }, stop, m('codex', 'report', '另一件好了', { run: 'r2', began, at: 95_000 }), m('claude', 'summary', '都好了', { at: 96_000 })], [], false)[0]!.state
    expect([list(2000), list(90_000)]).toEqual(['stopped', 'done'])
  })
})
