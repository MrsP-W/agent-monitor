import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Book } from '../../../src/main/rooms/store.ts'
import { readRoom } from '../../../src/main/record-quiet.ts'
import { setup } from './setup.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, appendFile: vi.fn(fs.appendFile) }
})

test.each(['重试', '重启', '只差换行', '完整写完后报错'])('日志追加中断后%s，补齐整批且不丢前后两句', async mode => {
  const { send, read, key, store, restart } = await setup()
  const log = join(store, key, 'messages.jsonl')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await send('前一句')
  const before = await readFile(log, 'utf8')
  vi.mocked(appendFile).mockImplementationOnce(async (path, data) => {
    const bytes = Buffer.from(String(data))
    await fs.appendFile(path, mode === '完整写完后报错' ? bytes : bytes.subarray(0, mode === '只差换行' ? -1 : bytes.indexOf('断') + 1))
    throw new Error('磁盘满了')
  })
  const retry = () => send('断在这里', { id: '同号' })
  expect(await retry()).toEqual({ state: 'ok', to: [] })
  const torn = await readFile(log)
  expect((await readRoom(store, key)).rows.size).toBe(2)
  expect(await readFile(log)).toEqual(torn)
  if (mode === '重启') {
    // 正常退出会先补写，直接从断写时的磁盘内容加载。
    const [book] = await Book.load(store)
    expect(book!.rows.get('同号')?.entry.text).toBe('断在这里')
    expect((await readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))).toHaveLength(2)
    await restart()
  }
  expect(await retry()).toMatchObject({ state: 'ok' })
  await send('后一句')
  await restart()
  expect.soft((await read()).entries.map(e => e.text)).toEqual(['前一句', '断在这里', '后一句'])
  const saved = await readFile(log, 'utf8')
  expect(saved.startsWith(before)).toBe(true)
  expect(saved.trimEnd().split('\n').map(line => JSON.parse(line).rows[0].entry.text)).toEqual(['前一句', '断在这里', '后一句'])
})

test('备份发现无法补回的中间坏行、空行或空批次都报坏', async () => {
  const { send, key, store } = await setup()
  const log = join(store, key, 'messages.jsonl')
  for (const text of ['一', '二', '三']) await send(text)
  const lines = (await readFile(log, 'utf8')).split('\n')
  for (const broken of ['{', '', '{"id":"坏","rows":[]}']) {
    lines[1] = broken
    await writeFile(log, lines.join('\n'))
    await expect.soft(readRoom(store, key)).rejects.toThrow()
  }
})

test('连续两次断写，补完原批次之前不覆盖登记，下一批保留中间的修改', async () => {
  const { rooms, store, key, thread } = await setup()
  await rooms.shutdown()
  const [book] = await Book.load(store)
  const registry = join(store, key, 'room.json'), log = join(store, key, 'messages.jsonl')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const fail = () => vi.mocked(appendFile).mockImplementationOnce(async (path, data) => {
    await fs.appendFile(path, String(data).slice(0, 25))
    throw new Error('磁盘满了')
  })
  const post = { id: '1', type: 'post' as const, at: 1, text: '原话' }
  book!.add(thread, post)
  fail()
  await expect(book!.save()).rejects.toThrow('磁盘满了')
  const original = await readFile(registry, 'utf8')
  post.text = '更正'
  book!.mark(post.id)
  book!.add(thread, { ...post, id: '2', text: '下一句' })
  fail()
  await expect(book!.save()).rejects.toThrow('磁盘满了')
  expect(await readFile(registry, 'utf8')).toBe(original)
  expect(book!.data.tail).toEqual(JSON.parse(original).tail)
  await book!.save()
  expect(book!.data.tail).toBeUndefined()
  const batches = (await readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
  expect(batches[0]).toEqual(JSON.parse(original).tail)
  expect(batches[1].rows.map(r => r.entry.text)).toEqual(['更正', '下一句'])
  expect([...(await readRoom(store, key)).rows.values()].map(r => r.entry.text)).toEqual(['更正', '下一句'])
})

test('没有补写副本时，最后一批残缺或消失不能通过备份校验', async () => {
  const { send, store, key, rooms, thread } = await setup()
  await send('前一句')
  const log = join(store, key, 'messages.jsonl'), before = await readFile(log, 'utf8')
  await send('后一句')
  await rooms.renameThread(key, thread, '另起的名字')
  expect((await readRoom(store, key)).data.tail).toBeUndefined()
  for (const rest of ['{"id":', '']) {
    await writeFile(log, before + rest)
    await expect(readRoom(store, key)).rejects.toThrow('群消息不完整')
    expect(await readFile(log, 'utf8')).toBe(before + rest)
  }
})

test.each(['残缺', '丢失', '中间坏行'])('启动遇到登记补不回的%s，留下原件并提示群名和恢复入口', async mode => {
  const { rooms, send, store, key, thread } = await setup()
  await send('第一句')
  const log = join(store, key, 'messages.jsonl'), first = await readFile(log, 'utf8')
  await send('第二句')
  await rooms.renameThread(key, thread, '名字')
  await rooms.shutdown()
  const broken = mode === '中间坏行' ? '{\n' + await readFile(log, 'utf8') : first + (mode === '残缺' ? '{"残缺":' : '')
  await writeFile(log, broken)
  await rooms.start()
  expect.soft(await readFile(log, 'utf8')).toBe(broken)
  const snapshot = await rooms.list()
  expect.soft(snapshot.rooms).toHaveLength(0)
  expect(snapshot.damaged).toEqual(['测试机密群'])
})

test('登记只有最后一批，前面的整批丢失时不能补成空白历史', async () => {
  const { rooms, send, store, key } = await setup()
  await send('早先的消息')
  await send('最后一批')
  await rooms.shutdown()
  const log = join(store, key, 'messages.jsonl')
  await writeFile(log, '')
  await expect.soft(readRoom(store, key)).rejects.toThrow('群消息不完整')
  await rooms.start()
  expect.soft(await readFile(log, 'utf8')).toBe('')
  expect((await rooms.list()).damaged).toEqual(['测试机密群'])
})

test('群登记成功后追加中断，已受理的原话和回答都回成功，只各执行一次', async () => {
  const h = await setup()
  const fail = () => vi.mocked(appendFile).mockRejectedValueOnce(new Error('磁盘满了'))
  fail()
  expect(await h.send('@甲 记事项', { id: '原话' })).toEqual({ state: 'ok', to: ['甲'] })
  await h.wait(() => expect(h.rooms.waiting()).toHaveLength(1))
  const ask = (await h.read()).asks[0]!
  fail()
  expect(await h.rooms.answer(h.key, ask.id, '已采纳')).toBe(true)
  await h.done()
  await h.restart()
  await h.send('@甲 下一句')
  await h.done()
  expect(h.sent().map(p => p.line)).toEqual(['用户：@甲 记事项', '用户：已采纳', '用户：@甲 下一句'])
})

test('回答已登记后日志一直写不进，恢复后仍只执行已受理的答案', async () => {
  const h = await setup()
  await h.send('@甲 记事项')
  await h.wait(() => expect(h.rooms.waiting()).toHaveLength(1))
  const ask = (await h.read()).asks[0]!
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(appendFile).mockRejectedValue(new Error('磁盘满了'))
  try {
    expect(await h.rooms.answer(h.key, ask.id, '原答案')).toBe(true)
    expect(await h.rooms.answer(h.key, ask.id, '改答')).toBe(false)
  } finally { vi.mocked(appendFile).mockImplementation(fs.appendFile) }
  await h.restart()
  await h.done()
  expect(h.sent().filter(p => p.line.includes('原答案'))).toHaveLength(1)
  expect(h.sent().some(p => p.text.includes('改答'))).toBe(false)
})

test('消息已受理但一直无法补写时，新发失败的文字不会混进重启后的队列', async () => {
  const h = await setup()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(appendFile).mockRejectedValue(new Error('磁盘满了'))
  try {
    const send = () => h.send('@甲 已登记', { id: '已登记' })
    expect(await send()).toEqual({ state: 'ok', to: ['甲'] })
    expect(await send()).toEqual({ state: 'ok', to: ['甲'] })
    expect(await h.send('@甲 不应执行')).toEqual({ state: 'unsaved' })
  } finally { vi.mocked(appendFile).mockImplementation(fs.appendFile) }
  await h.restart()
  await h.done()
  await h.send('@甲 改后')
  await h.done()
  expect(h.sent().map(p => p.line)).toEqual(['用户：@甲 已登记', '用户：@甲 改后'])
})
