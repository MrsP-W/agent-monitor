import { expect, it } from 'vitest'
import type { DispatchRun, GroupChat, GroupInfo, GroupMessage, GroupThing } from '../../src/shared/dispatch.ts'
import { groupTasks } from '../../src/shared/group-tasks.ts'
import { arrange, briefOf, canTalk, chatBlocks, chatBusy, defaultTarget, holdOrder, thingBlock, type Block, type BlockLook } from '../../src/renderer/workbench/monitor/things-view.ts'

const now = new Date(2026, 11, 17, 15).getTime(), min = 60_000, day = 1440
const say = (id: string, from: GroupMessage['from'], kind: GroupMessage['kind'], ago: number, more: Partial<GroupMessage> = {}): GroupMessage => ({ id, at: now - ago * min, from, kind, text: id, ...more })
const chat = (messages: GroupMessage[], more: Partial<GroupChat> = {}): GroupChat => ({ key: '网店', messages, runs: [], outside: [], tasks: groupTasks(messages, more.runs ?? [], !!more.claude), ...more })
const run = (id: string, ago: number): DispatchRun => ({ id, agent: 'codex', role: 'write', model: '', title: id, dir: '', session: '', state: 'running', startedAt: now - ago * min, lastAt: now, steps: [], files: 0 })
const thing = (state: GroupThing['state'], more: Partial<GroupInfo> = {}, openedAgo = 30): GroupInfo => ({ key: `网店#${state}`, name: '网店', dir: '', busy: false, waiting: false, thing: { parent: '网店', title: state, state, openedAt: now - openedAgo * min }, ...more })
const looks = (blocks: readonly Block[]) => blocks.map(block => [block.id, block.look])
const block = (id: string, look: BlockLook, startedAgo: number, more: Partial<Block> = {}): Block => ({ id, key: '网店', look, messages: [], runs: [], startedAt: now - startedAgo * min, lastAt: now - startedAgo * min, ...more })

it('每件事一块：消息、正在干的活各归各的，等他定的不管算到哪一步都是等他', () => {
  const messages = [say('事一', 'me', 'say', 100), say('问', 'claude', 'ask', 95, { options: ['甲', '乙'] }), say('事二', 'me', 'say', 50, { task: 'new' }), say('分工', 'claude', 'plan', 49, { goal: '做导出' }), say('答一半', 'claude', 'say', 40)]
  const { blocks, notices } = chatBlocks(chat(messages, { runs: [run('旧活', 90), run('新活', 45)], claude: { text: '', startedAt: now, lastAt: now } }))
  expect(looks(blocks)).toEqual([['事二', 'running'], ['事一', 'ask']])
  expect(blocks.map(item => item.runs.map(one => one.id))).toEqual([['新活'], ['旧活']])
  expect([blocks[0]!.title, !!blocks[0]!.claude, !!blocks[1]!.claude, notices.length]).toEqual(['做导出', true, false, 0])
})

it('后台说了 Claude 正在做哪件，就画在哪件上', () => {
  const messages = [say('事一', 'me', 'say', 100), say('事二', 'me', 'say', 50, { task: 'new' })]
  const talk = (task?: string) => chatBlocks(chat(messages, { claude: { text: '', startedAt: now, lastAt: now, ...(task && { task }) } })).blocks.filter(item => item.claude).map(item => item.id)
  expect([talk('事一'), talk(), talk('翻不到的')]).toEqual([['事一'], ['事二'], ['事二']])
})

it('权限询问单独一种状态；答过了就不等了', () => {
  const messages = [say('清图', 'me', 'say', 10), say('删', 'claude', 'ask', 5, { permit: { tool: 'Bash', detail: 'rm -rf x' } })]
  expect(looks(chatBlocks(chat(messages)).blocks)).toEqual([['清图', 'permit']])
  expect(chatBlocks(chat([...messages, say('允许', 'me', 'say', 1, { answer: '删' })])).blocks[0]!.look).not.toBe('permit')
})

it('开头翻不到的消息自成一块，没有名字；整个群的提醒不进任何一块', () => {
  const { blocks, notices } = chatBlocks(chat([say('旧回报', 'codex', 'report', 200), say('事一', 'me', 'say', 100), say('超线', 'claude', 'status', 90, { over: 'day:2026-12-17' })]))
  expect(blocks.map(item => [item.id, item.title])).toEqual([['事一', '事一'], ['early:网店', undefined]])
  expect(notices.map(item => item.id)).toEqual(['超线'])
})

it('刚说的话还没读回来也先算进去，用量照后台给的写', () => {
  const messages = [say('事一', 'me', 'say', 100), say('总结', 'claude', 'summary', 90)], base = chat(messages)
  const { blocks } = chatBlocks({ ...base, tasks: base.tasks.map(task => ({ ...task, tokens: { claude: 5 } })) }, [say('pending:1', 'me', 'say', 0, { task: 'new' })])
  expect(blocks.map(item => [item.id, item.facts?.tokens])).toEqual([['pending:1', undefined], ['事一', { claude: 5 }]])
})

it('另开的事：没取到聊天先按清单画，取到了按内容；收尾的、没建成的以清单为准', () => {
  expect([thing('preparing'), thing('failed'), thing('merged'), thing('dropped'), thing('open', { waiting: true }), thing('open', { busy: true })].map(info => thingBlock(info, undefined).look)).toEqual(['preparing', 'failed', 'merged', 'dropped', 'ask', 'running'])
  const open = [say('做发票', 'me', 'say', 20), say('断了', 'codex', 'failed', 10)]
  expect(thingBlock(thing('open'), chat(open)).look).toBe('failed')
  expect(thingBlock(thing('merged'), chat([...open, say('问', 'claude', 'ask', 5)])).look).toBe('merged')
})

it('前面那件还没做完、话排在后面的：写成排队中，不写成停着；轮到它了就是在做', () => {
  const messages = [say('甲', 'me', 'say', 100), say('乙', 'me', 'say', 50, { task: 'new' }), say('乙好了', 'claude', 'summary', 40), say('乙再改', 'me', 'say', 1, { task: '乙' })]
  const claude = { text: '', startedAt: now, lastAt: now, task: '甲' }, view = (more: Partial<GroupChat>, heard: string[] = []) => chatBlocks(chat(messages, { claude, ...more }), [], heard).blocks
  expect(Object.fromEntries(looks(view({ queued: ['乙再改'] })))).toEqual({ 甲: 'running', 乙: 'queued' })
  // 后台还没回「收下」也一样；没在排队、他派的活还在跑、有题等他，各照各的。
  expect(Object.fromEntries(looks(view({ queued: ['乙再改'] }, ['乙再改'])))).toMatchObject({ 乙: 'queued' })
  expect(Object.fromEntries(looks(view({ claude: { ...claude, task: '乙' } })))).toMatchObject({ 乙: 'running' })
  expect(Object.fromEntries(looks(view({ queued: ['乙再改'], runs: [{ ...run('活', 0) }] })))).toMatchObject({ 乙: 'running' })
  // 一直摊开，和在做的排在一起，也算没做完：再说新的一件要另开副本。
  const { active } = arrange(view({ queued: ['乙再改'] }), now)
  expect([active.map(item => item.id), chatBusy(active), defaultTarget(active)]).toEqual([['乙', '甲'], true, undefined])
})

it('他自己点停的：单独一种状态，不混进出错；别处停的照旧是出错', () => {
  const look = (...more: GroupMessage[]) => chatBlocks(chat([say('事一', 'me', 'say', 100), ...more])).blocks[0]!.look
  expect([look(say('停', 'claude', 'stopped', 5)), look(say('停', 'codex', 'stopped', 5, { byMe: true })), look(say('停', 'codex', 'stopped', 5)), look(say('断', 'codex', 'failed', 5))]).toEqual(['stopped', 'stopped', 'failed', 'failed'])
  // 翻不到开头的更早那段、另开的事还没归拢出来的，同一套说法。
  const early = (...messages: GroupMessage[]) => chatBlocks(chat(messages)).blocks.at(-1)!
  expect(early(say('停', 'codex', 'stopped', 200, { byMe: true }))).toMatchObject({ look: 'stopped', facts: { blocked: { text: '停' } } })
  // 对话还没取到时照群清单：停着没接着干的，Claude 最后来总结一句也还是已停下。
  const halted = (more: object) => thingBlock({ ...thing('open'), last: say('总', 'claude', 'summary', 5), ...more }, undefined).look
  expect([halted({}), halted({ halted: true }), halted({ halted: true, busy: true }), halted({ halted: true, waiting: true })]).toEqual(['done', 'stopped', 'running', 'ask'])
  expect(early(say('停', 'codex', 'stopped', 200)).look).toBe('failed')
  expect(thingBlock(thing('open'), chat([say('停', 'codex', 'stopped', 5, { byMe: true })], { tasks: [] })).look).toBe('stopped')
})

it('点停以后默认接着说给哪件、要不要另开副本，和出错停下时一样', () => {
  for (const look of ['failed', 'stopped'] as const) {
    expect(defaultTarget([block('甲', look, 1), block('乙', 'done', 2)])?.id).toBe('甲')
    expect(defaultTarget([block('新', 'running', 1), block('旧', look, 60)])?.id).toBe('新')
    expect(chatBusy([block('甲', look, 1)])).toBe(chatBusy([block('甲', 'failed', 1)]))
    expect(arrange([block('做完', 'done', 5), block('停', look, 3 * day)], now).active.map(item => item.id)).toContain('停')
  }
})

it('顺序：等他定的、出错的、在做的、停着的、做完的；同一类里后开始的在前', () => {
  const info = thing('open')
  const all = [block('新', 'done', 5), block('停', 'idle', 60, { info }), block('做一', 'running', 50), block('做二', 'running', 20), block('错', 'failed', 90), block('等一', 'ask', 200), block('等二', 'permit', 30)]
  expect(arrange(all, now).active.map(item => item.id)).toEqual(['等二', '等一', '错', '做二', '做一', '停', '新'])
})

it('摊开哪些：最近一件今天做完的留着，更早的收起；没解决的出错一直留着；另开的没收尾前都留，收尾了收起', () => {
  const rows = [block('昨天做完', 'done', day), block('旧的停着', 'idle', 2 * day), block('昨天出错', 'failed', day + 60), block('前天出错', 'failed', 3 * day), block('开着', 'done', 3 * day, { info: thing('open') }), block('合回', 'merged', 1, { info: thing('merged') })]
  const { active, rest } = arrange(rows, now)
  expect(active.map(item => item.id)).toEqual(['昨天出错', '前天出错', '开着'])
  expect(rest.map(item => item.id)).toEqual(['合回', '昨天做完', '旧的停着'])
  expect(arrange([block('今天做完', 'done', 60), block('今天早些', 'done', 120)], now).active.map(item => item.id)).toEqual(['今天做完'])
})

it('他在打字或选着字时不重排：原来的留在原位，新来的接在后面', () => {
  const sorted = { active: [block('丙', 'ask', 1), block('乙', 'ask', 5)], rest: [block('甲', 'done', 9), block('丁', 'done', 20)] }
  const held = holdOrder(sorted, ['甲', '乙', '没了'])
  expect([held.active.map(item => item.id), held.rest.map(item => item.id)]).toEqual([['甲', '乙', '丙'], ['丁']])
})

it('说的话默认给谁：只有一件没做完才接着它；不能接着说的和有几件时都是新的一件', () => {
  expect(defaultTarget([block('甲', 'running', 1), block('乙', 'done', 2)])?.id).toBe('甲')
  expect(defaultTarget([block('甲', 'running', 1), block('乙', 'ask', 2)])).toBeUndefined()
  expect(defaultTarget([block('甲', 'done', 1)])).toBeUndefined()
  expect(defaultTarget([block('甲', 'preparing', 1, { info: thing('preparing') })])).toBeUndefined()
  expect([canTalk(block('甲', 'idle', 1)), canTalk(block('乙', 'done', 1, { info: thing('open') })), canTalk(block('丙', 'merged', 1, { info: thing('merged') }))]).toEqual([true, true, false])
})

it('要不要另开副本只看群里原来那段：另开的事在忙不算', () => {
  expect(chatBusy([block('甲', 'running', 1, { info: thing('open') }), block('乙', 'done', 2)])).toBe(false)
  expect(chatBusy([block('乙', 'idle', 2)])).toBe(true)
})

it('收起的一行写总结的第一句，出错的写错在哪', () => {
  expect(briefOf(block('甲', 'done', 1, { messages: [say('回报', 'codex', 'report', 3), say('总结', 'claude', 'summary', 2, { text: '做好了。还有别的。' }), say('补一句', 'claude', 'say', 1)] }))).toContain('做好了')
  expect(briefOf(block('甲', 'failed', 1, { facts: { steps: [], results: [], state: 'blocked', blocked: { text: '测试没过。', message: 'x' } } }))).toContain('测试没过')
  expect(briefOf(block('甲', 'stopped', 1, { facts: { steps: [], results: [], state: 'stopped', blocked: { text: '都停下了，已经改的文件留着。', message: 'x' } } }))).toContain('都停下了')
})
