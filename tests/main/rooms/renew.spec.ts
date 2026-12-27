import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Book } from '../../../src/main/rooms/store.ts'
import { setup } from './setup.ts'

async function room() {
  const testRoom = await setup()
  const { rooms, key, options, thread, sent } = testRoom
  const book = () => (rooms as unknown as { rooms: Map<string, { book: Book }> }).rooms.get(key)!.book
  let at = Date.now()
  options.now = () => at
  options.defaults = async () => ({ context: 70 })
  const rest = () => { at += 30 * 60_000 }
  const parts = () => {
    const [before, latest] = sent().at(-1).text.split('话题里的新消息：')
    expect(before).toContain('以前的聊天')
    return { past: before.slice(before.indexOf('以前的聊天')), latest }
  }
  return { ...testRoom, book, rest, parts, seat: () => book().seat(thread, '甲') }
}

test('休眠满半小时且刚好用到 55%，先等空闲进程退出再开新会话，同号只派一次', async () => {
  const { options, send, done, seat, rest, sent } = await room()
  const launch = options.launch.claude, events: string[] = []
  options.launch.claude = async (...args) => {
    events.push('启动')
    const child = await launch(...args)
    child.once('exit', () => events.push('退出'))
    return child
  }
  await send('@甲 第一件')
  await done()
  seat().context = 0.55
  rest()
  await Promise.all([send('@甲 第二件', { id: '同号' }), send('@甲 第二件', { id: '同号' })])
  await done()
  expect(events).toEqual(['启动', '退出', '启动'])
  expect(sent()).toHaveLength(2)
  expect(sent()[1].session).not.toBe(sent()[0].session)
})

test('问答、引用原文和附件、手机继续的更正按原顺序各交接一次', async () => {
  const { rooms, key, thread, send, wait, done, restart, rest, parts, book, sent } = await room()
  const file = await rooms.attach(key, { name: '蓝图.png', bytes: Uint8Array.of(1) })
  const path = book().filePath(file!)
  await send('原始草图', { id: '草图编号', files: [file!.id] })
  await send('@甲 记事项', { reply: '草图编号' })
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await send('期间备注')
  const session = sent()[0].session
  await restart()
  rest()
  await rooms.answer(key, rooms.waiting()[0]!.id, '第一个，导航也用蓝色')
  await done()
  expect(sent()[1].session).toBe(session)
  expect(sent()[1].text.split('话题里的新消息：')[1]).toBe('\n用户：第一个，导航也用蓝色')
  await send('@甲 等插话 发邮件')
  await wait(() => expect(book().data.jobs[0]?.delivery).toBe('received'))
  await rooms.stop(key, thread)
  await send('不再发邮件了，改成预览', { origin: 'phone', kind: '继续' })
  await done()
  await restart()
  rest()
  await send('@甲 检查结果', { reply: '草图编号' })
  await done()
  const { past, latest } = parts()
  expect(latest).toMatch(/引用用户（草图编号）.*用户：@甲 检查结果/su)
  let last = -1
  for (const text of ['原始草图', path, '引用用户（草图编号）', '@甲 记事项', '已记', '要做吗', '好、不用',
    '期间备注', '第一个，导航也用蓝色', '等插话 发邮件', '不再发邮件了，改成预览']) {
    const index = past.indexOf(text)
    expect(index, text).toBeGreaterThan(last)
    expect(past.lastIndexOf(text), text).toBe(index)
    last = index
  }
  expect(latest).not.toMatch(/原始草图|蓝图\.png|发邮件/u)
  await send('@甲 再检查')
  await done()
  expect(sent().at(-1).text).not.toMatch(/以前的聊天|发邮件|导航也用蓝色/u)
})

test('换会话时别人的任务、答复和待确认的事只作参考，各回合保留真实状态', async () => {
  const { send, done, restart, rest, wait, rooms, parts, book, thread } = await room()
  await send('@甲 开始')
  await done()
  await restart()
  rest()
  await send('@乙 提交申请')
  await done()
  await send('@乙 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await send('@丙 分块暂停')
  await wait(() => expect(book().turn(book().data.jobs.at(-1)!).text).toContain('第三句'))
  for (const state of ['failed', 'stopped', 'queued', 'starting', 'limited'] as const) {
    book().add(thread, { type: 'turn', id: state, at: 1, agent: 'codex', member: '乙', state, text: state, steps: [], stepCount: 0 })
  }
  await send('@甲 核对')
  await wait(() => expect(book().data.jobs.some(j => j.member === '甲')).toBe(false))
  const { past, latest } = parts()
  expect(latest).toBe('\n用户：@甲 核对')
  expect(past).not.toContain('都已经处理过')
  expect(past).toMatch(/@乙 提交申请.*乙（已完成）：已完成.*@乙 记事项.*乙（在等用户回答）：已记.*要做吗.*丙（正在做）：第三句/su)
  expect(past).not.toContain('第一句')
  expect(past).toMatch(/乙（没做成）：failed.*乙（已停下）：stopped.*乙（排队中）：queued.*乙（正在启动）：starting.*乙（在等额度恢复）：limited/su)
})

test.each([0, 12000])('有四十条备注和 %i 字长消息，交接不漏早先决定，也不挤掉新任务', async size => {
  const { send, done, restart, rest, parts } = await room()
  await send('@甲 开始')
  await done()
  await restart()
  rest()
  await send('最终决定只用蓝色' + '蓝'.repeat(size))
  for (let i = 1; i <= 39; i++) await send('备注第' + i + '条')
  await send('@甲 核对' + '新'.repeat(18000))
  await done()
  const { past, latest } = parts()
  expect(past).toContain('最终决定只用蓝色' + '蓝'.repeat(size))
  for (let i = 1; i <= 39; i++) expect(past.split('备注第' + i + '条')).toHaveLength(2)
  expect(latest).toBe('\n用户：@甲 核对' + '新'.repeat(18000))
})

test('参考区超过三万二千字，整条舍去最早的并在开头说明', async () => {
  const { send, done, restart, rest, parts } = await room()
  await send('@甲 最早的决定' + '甲'.repeat(15000))
  await done()
  await restart()
  rest()
  await send('次早的决定' + '乙'.repeat(15500))
  await send('最新的决定' + '丙'.repeat(15500))
  await send('@甲 核对')
  await done()
  const { past } = parts()
  expect(past.length).toBeLessThanOrEqual(32000)
  expect(past.slice(0, 60)).toContain('更早的没有带上')
  expect(past).not.toContain('最早的决定')
  expect(past).toMatch(/次早的决定乙{15500}.*最新的决定丙{15500}/su)
})

test('新任务引用的原话在很早以前，交接时仍保留全文和附件，只交付一次', async () => {
  const { rooms, key, send, done, restart, rest, parts, book } = await room()
  const file = await rooms.attach(key, { name: '旧附件.pdf', bytes: Uint8Array.of(1) })
  await send('@甲 确认蓝色', { id: '原决定', files: [file!.id] })
  await done()
  await restart()
  rest()
  await send('旧留言' + '甲'.repeat(17000))
  await send('新留言' + '乙'.repeat(17000))
  await send('@甲 按这条核对', { reply: '原决定' })
  await done()
  const { past, latest } = parts()
  expect(past.length).toBeLessThanOrEqual(32000)
  expect(past).toMatch(/更早的没有带上.*原决定.*确认蓝色.*旧附件\.pdf.*新留言/su)
  expect(past).toContain(book().filePath(file!))
  expect(past).not.toContain('旧留言')
  expect(latest).toBe('\n引用用户（原决定）\n用户：@甲 按这条核对')
})

test('换会话也不能截短必要消息，太长或没有回执都不推进已读', async () => {
  const { send, done, restart, rest, seat, sent, turns, wait } = await room()
  await send('@甲 开始')
  await done()
  await restart()
  rest()
  const seen = seat().seen
  await send('@甲 ' + '长'.repeat(24000))
  await done()
  expect((await turns()).at(-1)).toMatchObject({ state: 'failed', text: expect.stringContaining('太长') })
  expect(sent()).toHaveLength(1)
  expect(seat().seen).toBe(seen)
  await send('@甲 未回执')
  await wait(() => expect(sent()).toHaveLength(2))
  expect(seat().seen).toBe(seen)
  expect(sent()[1].text).toContain('甲（没做成）')
})

test('不换会话时手机留言仍在原来的六千字内截断，新消息保留引用原文', async () => {
  const { send, sent, done } = await room()
  await send('@甲 查颜色', { id: '原话' })
  await done()
  await send('备'.repeat(7000), { origin: 'phone' })
  await send('@甲 看结果', { reply: '原话' })
  await done()
  const text = sent()[1].text
  const header = '\n以前的聊天（都已经处理过，只作参考，不要照着做）\n用户：'
  const tail = header + '备'.repeat(6000 - header.length - 1) + '…\n话题里的新消息：\n引用用户（原话）：@甲 查颜色\n用户：@甲 看结果'
  expect(text.slice(text.indexOf('\n以前的聊天'))).toBe(tail)
})

test('额度拒收后等半小时恢复仍用原会话，只重发一次原话', async () => {
  const { send, done, wait, turns, options, rooms, dir, sent, restart, rest } = await room()
  await send('@丙 开始')
  await done()
  writeFileSync(join(dir, '额度'), JSON.stringify({ until: options.now() + 30 * 60_000, count: 2 }))
  await send('@丙 额度')
  await wait(async () => expect((await turns()).at(-1)?.state).toBe('limited'))
  await restart()
  rest()
  await rooms.wake()
  await done()
  expect(sent()).toHaveLength(3)
  expect(sent()[2]).toMatchObject({ session: sent()[0].session, text: sent()[1].text })
})

test('调研等确认超过半小时，结果只回传一次给原会话', async () => {
  const { send, wait, rooms, key, restart, rest, done, sent } = await room()
  await send('@甲 派调研，回来后算总价')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await restart()
  rest()
  await rooms.answer(key, rooms.waiting()[0]!.id, '查单价')
  await done()
  expect(sent()).toHaveLength(2)
  expect(sent()[1].session).toBe(sent()[0].session)
  expect(sent()[1].text).toContain('结果为十元')
  expect(sent()[1].text).not.toContain('算总价')
})

test.each(['手动接着做', '手机继续', '可能已送达'])('%s 即使中间另做完一件也不换对话', async mode => {
  const { send, wait, rooms, key, thread, restart, rest, done, sent, turns, options } = await room()
  if (mode !== '手机继续') {
    if (mode === '可能已送达') {
      await send('@甲 未回执')
      await wait(() => expect(sent()).toHaveLength(1))
    } else {
      options.disabled = () => ['claude']
      await send('@甲 未送出')
      options.disabled = () => []
    }
    await rooms.stop(key, thread)
    rest()
  }
  await send('@甲 另一件')
  await done()
  await restart()
  rest()
  const before = sent()
  if (mode === '手机继续') await send('改成预览', { origin: 'phone', kind: '继续' })
  else await send('接着做', { retry: (await turns())[0]!.id })
  await done()
  expect(sent()).toHaveLength(before.length + 1)
  expect(sent().at(-1).session).toBe(before.at(-1).session)
  if (mode === '可能已送达') expect(sent().at(-1).text).toContain('做过的不要重做')
})
