import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { expect, onTestFinished, test } from 'vitest'
import { charterPrefix } from '../../../src/shared/committee.ts'
import { preparePrompt } from '../../../src/main/rooms/content.ts'
import { Book, thread } from '../../../src/main/rooms/store.ts'
import { members } from './setup.ts'

function demo() {
  const topic = thread(1)
  const team = Array.from('甲乙丙丁戊己庚', name => ({ ...members[0]!, name }))
  // 路径长度固定，换台电脑测到的字数也一样。
  const root = mkdtempSync('tests/演示-')
  onTestFinished(() => rmSync(root, { recursive: true }))
  const book = Book.create(root, { key: '群', dir: '项目', name: '小店', members: team, access: 'ask', phone: false,
    threads: [topic], reply: { mode: 'mentions' } })
  const post = (id: string, text: string, reply?: string) => book.add(topic.id, { type: 'post', id, text, at: 1,
    ...reply && { reply: { id: reply, who: '甲', text: '摘要' } } })
  const answer = (member: string, text: string, process = '') => book.add(topic.id, {
    type: 'turn', id: member + '的回复', at: 1, agent: 'claude', member, state: 'done', steps: [], stepCount: 1,
    text: process ? process + '\n\n' + text : text, ...process && { progress: [{ paragraph: 0, beforeStep: 0 }] },
  })
  const make = async (member: string, from: number, extra: number[] = []) => (await preparePrompt(book, {
    member, thread: topic.id, from, through: book.data.sequence, id: '新任务', phone: false, retries: 0, extra,
  }, book.seat(topic.id, member))).text
  return { book, post, answer, make, topic, team }
}

test.each([
  ['短交接', 720], ['8000 字引用', 8650], ['24000 字引用', 730], ['换会话', 8760], ['六棒接力', 5760],
] as const)('%s 的派活字数不超过 %i', async (mode, limit) => {
  const { book, topic, post, answer, make, team } = demo()
  post('原话', '@甲 请核对小店的营业时间。')
  const process = '我先核对周末营业时间。'.repeat(9)
  const results: string[] = []
  if (mode === '六棒接力') {
    for (let i = 0; i < 6; i++) {
      const next = team[i + 1]!.name
      const row = answer(team[i]!.name, '第' + (i + 1) + '次核对通过。@' + next + ' 请复查。', process)
      results.push((await make(next, row.sequence))!)
    }
  } else if (mode === '短交接') {
    results.push((await make('乙', answer('甲', '周日休息。@乙 请复查。', process).sequence))!)
  } else {
    const size = parseInt(mode) || 8000
    const original = answer('甲', '答'.repeat(size), mode === '换会话' ? process : '')
    if (mode === '换会话') book.seat(topic.id, '乙').past = original.sequence
    results.push((await make('乙', post('引用', '@乙 请复查。', original.entry.id).sequence))!)
  }
  for (const text of results) {
    expect(text).toContain('@甲 请核对小店的营业时间。')
    expect(text).not.toContain('我先核对')
    expect(text).toContain('请复查。')
  }
  if (mode.includes('引用') || mode === '换会话') {
    expect(results[0]).toContain('引用甲（甲的回复）')
    if (mode === '24000 字引用') expect(results[0]).toContain('接力全文.txt')
    else expect(results[0]!.split('答'.repeat(8000))).toHaveLength(2)
  }
  if (mode === '六棒接力') {
    expect(book.data.files).toHaveLength(6)
    for (let i = 1; i <= 6; i++) expect(results[5]!.split('第' + i + '次核对通过')).toHaveLength(2)
  }
  console.log(mode, results.map(text => text.length), results.join('').length)
  expect(results.join('').length).toBeLessThanOrEqual(limit)
})

test.each([false, true])('接着做并合入插话，重复引用只交一次，换会话为 %s', async switching => {
  const { book, post, answer, make, topic } = demo()
  const file = await book.attach('原图.png', Uint8Array.of(1), 'image')
  book.data.charter = '立项书只做周末的排班'
  book.room.caseId = '排班'
  const charter = charterPrefix + book.room.caseId
  book.add(topic.id, { type: 'turn', id: charter, text: book.data.charter, at: 1, member: '甲',
    state: 'done', agent: 'claude', steps: [], stepCount: 0 })
  post('用户原话', '请保留价格', charter)
  const source = answer('甲', '结果按前面核过的时间。', '我核对了周六早上九点。')
  if (source.entry.type !== 'turn') throw new Error('缺少回答')
  source.entry.files = [file]
  source.entry.asked = [{ id: '问', at: 1, kind: 'question', text: '要改成几点？', options: ['八点', '九点'], answer: '九点开门' }]
  post('答复', '九点开门')
  book.data.items.push({ id: '事项', at: 1, thread: topic.id, owner: '乙', title: '确认价格', detail: '', state: 'work', comments: [] })
  const first = post('接着做', '请复核', source.entry.id)
  const second = post('插话', '请复核', source.entry.id)
  const third = post('新要求', '按立项书处理', charter)
  if (switching) book.seat(topic.id, '乙').past = first.sequence
  const text = (await make('乙', first.sequence, [second.sequence, third.sequence, first.sequence]))!
  for (const part of [book.data.charter, '请保留价格', '结果按前面核过的时间。', '九点开门', '要改成几点？', '八点、九点',
    '原图.png', '接力全文.txt', '确认价格', '按立项书处理']) expect(text.split(part), part).toHaveLength(2)
  expect(text.split('请复核')).toHaveLength(3)
  expect(text.split('引用甲（甲的回复）')).toHaveLength(3)
  expect(text).not.toContain('我核对了周六早上九点。')
  const path = book.filePath(book.data.files.find(f => f.id === source.transfer)!)
  expect(text).toContain(path)
  expect(readFileSync(path, 'utf8')).toBe(source.entry.text)
})

test.each([false, true])('引用超长用户原话和回复，正文、原附件和末尾都能读到，换会话为 %s', async switching => {
  const { book, post, answer, make, topic } = demo()
  const first = post('原话', '图纸' + '文'.repeat(60000) + '原话末尾')
  const reply = answer('甲', '答'.repeat(100000) + '结论末尾')
  if (first.entry.type !== 'post') throw new Error('缺少原话')
  first.entry.files = [await book.attach('时间表.txt', Uint8Array.of(1), 'file')]
  const a = post('任务', '请比较', first.entry.id)
  const b = post('补充', '也看结论', reply.entry.id)
  if (switching) book.seat(topic.id, '乙').past = reply.sequence
  const text = (await make('乙', a.sequence, [b.sequence]))!
  expect(text).toContain('时间表.txt')
  expect(text).toMatch(/请比较.*也看结论/su)
  for (const row of [first, reply]) {
    const file = book.data.files.find(f => f.id === row.transfer)!
    expect(text.split(book.filePath(file))).toHaveLength(2)
    expect(readFileSync(book.filePath(file), 'utf8')).toBe(row.entry.text)
  }
})
