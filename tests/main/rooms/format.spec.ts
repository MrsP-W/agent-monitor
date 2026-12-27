import { expect, test } from 'vitest'
import { progressParagraph } from '../../../src/main/rooms/content.ts'
import { splitTurn } from '../../../src/shared/rooms.ts'
import { members, setup } from './setup.ts'

test.each(['甲', '乙', '丙'])('%s 的过程按工具顺序保留，重开后预览和引用仍从结论开始', async member => {
  const { send, done, turns, rooms, key, thread, restart, read, sent } = await setup()
  await send('@' + member + ' 排版')
  await done()
  const original = (await turns())[0]!
  expect(original.text).toBe('我先核对。\n\n我再验证。\n\n核对通过。')
  expect(original.progress).toEqual([{ paragraph: 0, beforeStep: 0 }, { paragraph: 1, beforeStep: 1 }])
  expect(sent()[0].text).toMatch(/给用户看的回答.{54,84}。\n/u)
  await restart()
  expect((await turns())[0]).toEqual(original)
  expect((await rooms.list()).rooms[0]!.latest?.text).toBe('核对通过。')
  expect(await rooms.find(key, thread, '我再验证')).toMatchObject([{ text: original.text }])
  await send('收到', { reply: original.id })
  await done()
  expect((await read()).entries[2]).toMatchObject({ reply: { text: '核对通过。' } })
  expect(sent().at(-1).text).toContain(original.text)
})

test('列表和工具前的点名留在正文，不派活', async () => {
  const { send, done, turns, sent } = await setup()
  await send('@甲 排版列表点名')
  await done()
  const [first, next] = await turns()
  expect(splitTurn(first!).answer).toBe('需要改两项\n- 标题\n- 正文\n\n@乙 请复核\n\n核对通过。')
  expect(next).toBeUndefined()
  expect(sent()).toHaveLength(1)
})

test('工具失败的原因追加在过程话后面时，错误仍在正文', async () => {
  const { send, done, turns } = await setup()
  await send('@甲 排版列表故障')
  await done()
  const turn = (await turns())[0]!
  expect(turn.state).toBe('failed')
  expect(splitTurn(turn).answer).toContain('读取失败')
})

test('只说了过程时全部当正文，旧记录也不猜测段落用途', async () => {
  const { send, done, turns, rooms } = await setup()
  await send('@甲 排版只有过程')
  await done()
  const turn = (await turns())[0]!
  expect(turn.progress).toHaveLength(1)
  expect(splitTurn(turn)).toEqual({ answer: '我先核对。', parts: [] })
  expect((await rooms.list()).rooms[0]!.latest?.text).toBe('我先核对。')
  const { progress, ...old } = turn
  const text = '我先核对。\n\n核对通过。'
  expect(splitTurn({ ...old, text })).toEqual({ answer: text, parts: [] })
})

test('遮住过程中的密码后，段落位置仍和原来一致', async () => {
  const { send, done, turns } = await setup()
  await send('@甲 排版遮盖')
  await done()
  const turn = (await turns())[0]!
  expect(turn.text).toContain('[已隐藏]')
  expect(splitTurn(turn).answer).toBe('核对通过。')
})

test('只收起不超过 120 字的普通段落，保留点名、提问和有结构的文字', () => {
  expect(progressParagraph('𠮷'.repeat(120), members)).toBe(true)
  for (const text of ['字'.repeat(121), '第一段\n\n第二段', '一\n1. 二', '- 列表', '一 | 二\n---|---', '## 标题', '标题\n===',
    '**标题**', '> 引用', '    代码', '~~~js\n代码\n~~~', '@乙 请复核', '继续吗？', 'OK?', '```提问\n{}\n```', '```事项\n{}\n```']) {
    expect(progressParagraph(text, members), text).toBe(false)
  }
})

test('长文留在正文，只交给新动作后点到的人，迟到的工具回执不截断交接', async () => {
  const { send, done, turns, sent } = await setup()
  await send('@甲 长文点名')
  await done()
  const all = await turns()
  expect(all.map(t => t.member)).toEqual(['甲', '丙'])
  expect(splitTurn(all[0]!).answer).toBe('依据'.repeat(150) + ' @乙 复核\n\n@丙 看看\n\n附上原文')
  expect(sent()[1].text).toContain(all[0]!.text)
})

test('回答提问后新一轮没动工具，全文点名有效', async () => {
  const { send, wait, rooms, key, done, turns } = await setup()
  await send('@甲 长文点名提问')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.answer(key, rooms.waiting()[0]!.id, '同意改请')
  await done()
  const all = await turns()
  expect(all.map(t => t.member)).toEqual(['甲', '甲', '丙'])
  expect(splitTurn(all[0]!).answer).toContain('@乙 复核')
})

test.each(['等恢复', '等恢复再查'])('%s，重开后仍只看最后一次新动作后的点名', async mode => {
  const { send, wait, options, rooms, restart, done, turns } = await setup()
  options.now = () => 1899999900000
  await send('@甲 长文点名' + mode)
  await wait(async () => expect((await turns())[0]?.state).toBe('limited'))
  await restart()
  options.now = () => 1900000000000
  await rooms.wake()
  await done()
  const all = await turns()
  expect(all.map(t => t.member)).toEqual(mode === '等恢复' ? ['甲', '丙'] : ['甲'])
  expect(splitTurn(all[0]!).answer).toContain('@乙 复核\n\n@丙 看看')
})
