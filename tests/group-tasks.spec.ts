import { describe, expect, it } from 'vitest'
import type { GroupMessage } from '../src/shared/dispatch.ts'
import { groupTasks, taskParts } from '../src/shared/group-tasks.ts'

let at = 0
const m = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++at}`, at, from, kind, text, ...more })
const goals = (messages: GroupMessage[]) => taskParts(messages).map(part => [part.goal, part.messages.length])

describe('群里的一件事', () => {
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
})
