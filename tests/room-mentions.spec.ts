import { expect, test } from 'vitest'
import { distinctNames, type Bot } from '../src/shared/committee.ts'
import { audience, mentions, strangerIn, type Room } from '../src/shared/rooms.ts'

const members = ['甲', 'QA', '界面设计'].map(name => ({ name, kind: 'other' as const, agent: 'claude' as const }))
const room: Pick<Room, 'members' | 'reply'> = { members, reply: { mode: 'member', name: '甲' } }
const named = (text: string) => mentions(text, members).map(one => one.name)

test('名字要完整、不分大小写，发给谁和高亮谁是同一份', () => {
  expect(named('@QA2 核对')).toEqual([])
  expect(named('请 @qa 核对')).toEqual(['QA'])
  expect(audience('请 @qa 核对', room)).toEqual(['QA'])
  expect(named('@QA核对一下，@界面设计改颜色')).toEqual(['QA', '界面设计'])
  expect(named('写信给 a@qa.com，看 `@甲`')).toEqual([])
})
test('开头连着点的名字，有一个不认识就先提醒', () => {
  expect(strangerIn('@QA2 核对', members)).toBe('QA2')
  expect(strangerIn('@甲 @乙 核对', members)).toBe('乙')
  expect(strangerIn('  @甲、@QA 核对', members)).toBeUndefined()
  expect(strangerIn('装上 @types/node', members)).toBeUndefined()
})

test('连着中文、带空格的名字和重复点名，位置与收件人一致', () => {
  const members = ['开发', '核心开发', '审查 (终审)', 'QA'].map(name => ({ name, agent: 'codex' as const, kind: 'other' as const }))
  const room = { members, reply: { mode: 'mentions' as const } }
  expect(mentions('请@开发做', members)).toEqual([{ start: 1, end: 4, name: '开发' }])
  expect(audience('让@核心开发改一下，再给@qa 和 @审查 (终审) 看', room)).toEqual(['核心开发', 'QA', '审查 (终审)'])
  expect(audience('@开发先做，@开发 做完说一声', room)).toEqual(['开发'])
  for (const text of ['没有点名', '@Codex 来做', 'me@QA', '@QAx']) expect(audience(text, room)).toEqual([])
})

test('立项岗位重名加序号，按最长名字点，空格分开正文', () => {
  const team = (names: string[]) => names.map(name => ({ name })) as Bot[]
  const bots = distinctNames(team(['校对', '校对', 'QA', 'qa', '设计', '设计 复核']))
  expect(bots.map(bot => bot.name)).toEqual(['校对', '校对2', 'QA', 'qa2', '设计', '设计复核'])
  const hit = (text: string) => mentions(text, bots).map(one => one.name)
  expect(hit('@校对 看看')).toEqual(['校对'])
  for (const text of ['@校对2-看看', '@校对2看看', '@校对2：看看']) expect(hit(text)).toEqual(['校对2'])
  expect(hit('@设计 复核一下')).toEqual(['设计'])
  expect(hit('@设计复核一下')).toEqual(['设计复核'])
  const plain = team(['开发', '审查'])
  expect(distinctNames(plain)).toBe(plain)
})

test('最长岗位名边界不对时不退回短名字，句中也要提醒完整的词', () => {
  const team = ['校对', '校对2', '核心开发', 'QA'].map(name => ({ name }))
  for (const word of ['校对20', '校对2b', '校对3', 'QA2', 'QA-2', 'qa-Test', '校对2-a']) {
    const text = '请 @' + word + '，核对'
    expect.soft(mentions(text, team)).toEqual([])
    expect.soft(strangerIn(text, team)).toBe(word)
  }
  expect(mentions('@核心开发App首页', team)).toEqual([{ start: 0, end: 5, name: '核心开发' }])
  expect(mentions('@QA-核对', team).map(m => m.name)).toEqual(['QA'])
  for (const text of ['发给 a@QA2.com', '`@QA2`', '看\n```\n@校对20\n```', '装上 @types/node', '@types/node']) {
    expect.soft(strangerIn(text, team)).toBeUndefined()
    expect.soft(mentions(text, team)).toEqual([])
  }
})

test('句中空白和中文标点后的陌生岗位要提醒，网址、邮箱、代码和包名除外', () => {
  for (const text of ['请 @乙 核对', '请，@乙。', '请：@乙、@甲', '请\n@乙', '请「@乙」']) {
    expect.soft(strangerIn(text, members)).toBe('乙')
  }
  for (const text of ['https://example.org/@QA2', 'https://example.org/@甲', 'abc@QA2.com', '`@乙`', '装 @types/node', '@QA/core']) {
    expect.soft(strangerIn(text, members)).toBeUndefined()
    expect.soft(named(text)).toEqual([])
  }
})

test.each(['`', '``'])('行内反引号 %s 不跨行配对，保留原文点名位置', mark => {
  for (const newline of ['\n\n', '\n', '\r\n', '\r']) {
    const text = ['用 ' + mark + ' 包住就行。', '@QA 请接着做。', '别忘了 ' + mark + ' 要成对。'].join(newline)
    const start = text.indexOf('@QA')
    expect(mentions(text, members)).toEqual([{ name: 'QA', start, end: start + 3 }])
    expect(audience(text, room)).toEqual(['QA'])
    expect(strangerIn(text.replace('@QA', '@乙'), members)).toBe('乙')
  }
  expect(named(mark + ' @甲 ' + mark + ' @QA')).toEqual(['QA'])
})
