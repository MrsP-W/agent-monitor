import { expect, test } from 'vitest'
import type { Book } from '../../../src/main/rooms/store.ts'
import { members, setup } from './setup.ts'

async function project() {
  const host = await setup()
  const { rooms, key, thread } = host
  const book = () => (rooms as unknown as { rooms: Map<string, { book: Book }> }).rooms.get(key)!.book
  const revise = (charter: string) => rooms.update(key, { members: [{ ...members[0]!, kind: 'lead' }, ...members.slice(1)] }, { caseId: '项目', charter })
  await revise('本期只看首页')
  for (const id of ['导航', '页脚']) book().data.items.push({ thread, title: id, id, owner: '甲', detail: '', state: 'need', comments: [], at: 1 })
  const ask = async (text: string) => { await host.send(text); await host.done(); return host.sent().at(-1).text as string }
  return { ...host, book, revise, ask }
}

test('章程、说明和事项按岗位回执独立更新，重开后仍有效', async () => {
  const { rooms, key, ask, restart, revise } = await project()
  const first = await ask('@乙 本期只看首页\n核对颜色')
  expect(first.split('本期只看首页')).toHaveLength(2)
  expect(first).toMatch(/^给用户看的回答.*你的岗位：乙.*本期只看首页.*导航.*页脚.*核对颜色/su)
  // 「等你」只给真要用户管的，不能让岗位猜成「需要做」。
  expect(first).toContain('need只在要用户决定或动手时用')
  await restart()
  expect(await ask('@乙 再看')).not.toMatch(/给用户看的回答|本期只看首页|未完成事项/u)
  await rooms.setItem(key, '导航', { state: 'work' })
  const next = await ask('@乙 核对标题')
  expect(next).toMatch(/导航 \| work.*页脚 \| need/su)
  expect(next).not.toContain('你的岗位')
  await revise('本期只看详情')
  const changed = await ask('@乙 核对宽度')
  expect(changed).toMatch(/你的岗位：乙.*本期只看详情/su)
  expect(changed).not.toContain('未完成事项')
  await rooms.setItem(key, '导航', { state: 'done' })
  await rooms.setItem(key, '页脚', { state: 'dropped' })
  expect(await ask('@乙 再核对')).toContain('未完成事项：无')
  expect(await ask('@乙 再核对')).not.toContain('未完成事项')
})

test.each(['甲', '乙', '丙'])('%s 整理后和换新对话后都重发固定说明和完整清单', async member => {
  const { rooms, key, thread, ask, book, options, restart } = await project()
  const send = () => ask('@' + member + ' 核对')
  const first = await send()
  const fixed = first.split('话题里的新消息：')[0]!
  expect(await send()).not.toContain('未完成事项')
  expect(await rooms.compact(key, thread)).toBe(true)
  expect((await send()).startsWith(fixed)).toBe(true)
  await restart()
  const seat = book().seat(thread, member)
  seat.context = 0.55
  const at = Date.now() + 31 * 60_000
  options.now = () => at
  const next = await send()
  expect(next.startsWith(fixed)).toBe(true)
  expect(next).toContain('以前的聊天')
  expect(next.split('本期只看首页')).toHaveLength(2)
})

test('没有回执的固定说明和事项在重开后仍然要发', async () => {
  const { send, wait, sent, restart, ask, book, thread } = await project()
  await send('@乙 未回执')
  await wait(() => expect(sent()).toHaveLength(1))
  await restart()
  expect(book().seat(thread, '乙').delivered).toBeUndefined()
  expect(await ask('@乙 核对')).toMatch(/你的岗位：乙.*本期只看首页.*导航.*页脚/su)
})

test.each(['回执前', '回执后'])('丙在%s上下文占比下降，重开后下一轮重发且只发一次', async when => {
  const { ask, restart } = await project()
  const first = await ask('@丙 开始')
  const fixed = first.split('话题里的新消息：')[0]!
  expect(await ask('@丙 ' + when + '占比下降')).not.toContain('你的岗位')
  await restart()
  expect((await ask('@丙 核对')).startsWith(fixed)).toBe(true)
  expect(await ask('@丙 再核对')).not.toMatch(/你的岗位|本期只看首页|未完成事项/u)
})

test.each(['甲', '乙', '丙'])('%s 上下文占比上升或不变时省略说明和事项，下降后重发', async member => {
  const { ask } = await project()
  const send = (text: string) => ask('@' + member + ' ' + text)
  const first = await send('开始')
  const fixed = first.split('话题里的新消息：')[0]!
  for (const text of ['占比上升', '占比上升', '回执后占比下降']) {
    expect(await send(text)).not.toMatch(/你的岗位|本期只看首页|未完成事项/u)
  }
  expect((await send('核对')).startsWith(fixed)).toBe(true)
})
