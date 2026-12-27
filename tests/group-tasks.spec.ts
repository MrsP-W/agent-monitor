import { describe, expect, it } from 'vitest'
import { openAsks, type GroupMessage } from '../src/shared/dispatch.ts'
import { taskParts } from '../src/shared/group-tasks.ts'

let at = 0
const m = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++at}`, at, from, kind, text, ...more })
const goals = (messages: GroupMessage[]) => taskParts(messages).map(part => [part.goal, part.messages.length])

describe('群里的一件事', () => {
  it.each([
    ['合并', true, '甲'],
    ['拆分', false, '乙'],
    ['照旧', false, '甲'],
  ] as const)('初步归属不挡分工按目标%s', (_, closed, goal) => {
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
  it('版本号不同是两件', () => {
    expect(goals([m('me', 'say', '发布'), m('claude', 'plan', '', { goal: '发布 1.23' }), m('claude', 'summary', '好了'), m('me', 'say', '再发'), m('claude', 'plan', '', { goal: '发布 12.3' })])).toHaveLength(2)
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
    const d = m('me', 'say', '顺便看日志', { task: '还是不存在' })
    const afterDone = taskParts([a, m('claude', 'summary', '好了'), d])
    expect(afterDone.map(part => part.id)).toEqual([a.id, d.id])
  })
  it('人指定过的归属不被分工目标改掉，还没写明目标时才用分工目标命名', () => {
    const a = m('me', 'say', '改首页')
    const b = m('me', 'say', '另起一件', { task: 'new' })
    const list: GroupMessage[] = [
      a, m('claude', 'plan', '', { goal: '改首页' }),
      b, m('claude', 'plan', '', { goal: '改首页' }),
      m('me', 'say', '顺便看下页脚', { task: a.id }), m('claude', 'plan', '', { goal: '改页脚' }),
    ]
    const parts = taskParts(list)
    expect(parts.map(part => [part.id, part.goal, part.messages.length])).toEqual([
      [b.id, '改首页', 2],
      [a.id, '改首页', 4],
    ])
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
  })
  it('答旧事的拍板归回旧事并挪到最后，找不到那条 ask 时按原规则', () => {
    const a = m('me', 'say', '改首页')
    const planA = m('claude', 'plan', '', { goal: '改首页' })
    const beganA = planA.at + 0.5
    const b = m('me', 'say', '做登录', { task: 'new' })
    const planB = m('claude', 'plan', '', { goal: '做登录' })
    const askA = m('claude', 'ask', '首页用蓝色吗？', { began: beganA, options: ['用蓝色', '保持原色'] })
    const beforeReply: GroupMessage[] = [a, planA, b, planB, askA]

    const reply = m('me', 'say', '用蓝色', { answer: askA.id })
    const list: GroupMessage[] = [...beforeReply, reply, m('claude', 'say', '收到，首页改蓝色')]
    const parts = taskParts(list)
    expect(parts.map(part => [part.id, part.messages.length])).toEqual([
      [b.id, 2],
      [a.id, 5],
    ])
    expect(parts[1]!.activeAt).toEqual([a.at, reply.at])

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
  })
})

it('指定了说给哪件事的话，不会顺带答掉别的事的问题', () => {
  const ask = m('claude', 'ask', '登录页用哪种样式？', { options: ['甲', '乙'] })
  const list = [m('me', 'say', '做登录页'), ask, m('me', 'say', '另外把首页标题改短', { task: 'new' })]
  expect([...openAsks(list)]).toEqual([ask.id])
  expect([...openAsks([...list, m('me', 'say', '用甲', { task: list[0]!.id, answer: ask.id })])]).toEqual([])
})

it.each([
  ['把 a!=b 改成 a===b。然后跑一遍', '把 a!=b 改成 a===b。'], ['页面 example.com/list?page=2 打不开', '页面 example.com/list?page=2 打不开'],
  ['foo?.bar 报错了！先查这个', 'foo?.bar 报错了！'], ['「保留？」这个按钮改成「留下」；别的不动', '「保留？」这个按钮改成「留下」；'],
  ['「先删？还是先留？」这句改短', '「先删？还是先留？」这句改短'], ['改成 color:red;top:0 试试', '改成 color:red;top:0 试试'], ['要继续吗?我看行', '要继续吗?'],
])('事情的名字不断在半截：%s', (text, goal) => {
  expect(taskParts([m('me', 'say', text)])[0]!.goal).toBe(goal)
})

it('同时点了两家，补一句不另开一件', () => {
  const ask = m('me', 'say', '@核心开发 @常规开发 各查一遍首页慢', { look: true, directTo: ['codex', 'antigravity'] })
  const back = (from: 'codex' | 'antigravity', kind: 'report' | 'failed' = 'report') => m(from, kind, from + kind, { direct: ask.id, origin: ask.id, began: ask.at, run: from })
  const first = back('codex'), more = m('me', 'say', '顺便看下手机上慢不慢')
  expect(taskParts([ask, first, more])).toHaveLength(1)
})
