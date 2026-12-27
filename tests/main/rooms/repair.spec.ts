import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Book } from '../../../src/main/rooms/store.ts'
import { readOnlyCommand } from '../../../src/main/rooms/approval.ts'
import { roomCall } from '../../../src/main/rooms/ipc.ts'
import { members, setup } from './setup.ts'

function bookOf(rooms: unknown, key: string) {
  return (rooms as { rooms: Map<string, { book: Book }> }).rooms.get(key)!.book
}

test.each([true, false])('调研只确认同一行属于自己的话，手机为 %s', async phone => {
  const { rooms, send, key, queries, done, turns, restart } = await setup()
  await send('@甲 内部 @查 查票价 @丙 预算\n@甲 安排', phone ? { origin: 'phone' } : {})
  expect(rooms.waiting()).toMatchObject([{ kind: 'research', text: '查票价' }])
  expect(queries).toEqual([])
  await rooms.answer(key, rooms.waiting()[0]!.id, '失败')
  await done()
  await restart()
  const turn = (await turns()).find(t => t.member === '查')!
  await send('@查 接着做刚才没做完的。', { retry: turn.id })
  expect(rooms.waiting()).toMatchObject([{ kind: 'research', text: '失败' }])
  expect(queries).toHaveLength(1)
  await rooms.answer(key, rooms.waiting()[0]!.id, '只查车票')
  await done()
  expect(queries).toMatchObject([{ question: '失败' }, { question: '只查车票' }])
  expect((await turns()).at(-1)?.asked).toMatchObject([{ kind: 'research', text: '只查车票', answer: '只查车票' }])
})

test('只读命令拒绝带副作用的选项和越界路径', () => {
  for (const cmd of ['git status', 'git diff', 'git log', 'wc --files0-from=../外部', 'ls -R -L .', 'cat "a b/../.."', 'git diff HEAD:../文件', 'cat =其他', 'ls --hyperlink']) {
    expect.soft(readOnlyCommand(cmd), cmd).toBe(false)
  }
})

test.each(['甲', '乙', '丙'])('%s 手机读项目内免问，链接指向外部要问', async name => {
  const { send, wait, rooms, dir, turns, key } = await setup()
  symlinkSync('..', join(dir, '外链'))
  for (const op of name === '乙' ? ['单条命令 cat'] : ['单条命令 cat', '读文件']) {
    for (const path of ['文件', '外链/文件']) {
      await send('@' + name + ' ' + op + ' ' + path, { origin: 'phone', askFirst: true })
      await wait(async () => expect(['done', 'waiting']).toContain((await turns()).at(-1)?.state))
      expect(rooms.waiting()).toHaveLength(path === '文件' ? 0 : 1)
      const [ask] = rooms.waiting()
      if (ask) await rooms.answer(key, ask.id, ask.options[1]!)
    }
  }
})

test.each(['甲', '丙'])('%s 看他放进群的附件免问，群自己的登记要问', async name => {
  const { send, wait, rooms, turns, key } = await setup()
  const file = await rooms.attach(key, { name: '资料', bytes: Uint8Array.of(1) }), book = bookOf(rooms, key)
  for (const [path, asks] of [[book.filePath(file!), 0], [join(book.path, 'room.json'), 1]] as const) {
    await send('@' + name + ' 读文件 ' + path)
    await wait(async () => expect(['done', 'waiting']).toContain((await turns()).at(-1)?.state))
    expect(rooms.waiting()).toHaveLength(asks)
  }
})

test.each(['edits', 'all'] as const)('只读岗位在 %s 也逐次询问，换助手不能抹掉', async access => {
  const copy = { ...members[1]!, duty: '建议改文案', kind: 'copy' as const, readOnly: true as const }
  const { rooms, key, send, wait, turns, done } = await setup({ access, members: [members[0]!, copy] })
  for (const op of ['要写入 文件', '要命令']) {
    await send('@乙 ' + op)
    await wait(async () => expect(['done', 'waiting']).toContain((await turns()).at(-1)?.state))
    expect.soft(rooms.waiting()).toHaveLength(1)
    const [ask] = rooms.waiting()
    if (ask) await rooms.answer(key, ask.id, ask.options[1]!)
    await done()
  }
  await rooms.update(key, { members: [{ ...members[1]!, duty: '建议改文案', kind: 'copy', agent: 'antigravity' }] })
  expect((await rooms.list()).rooms[0]!.members[0]?.readOnly).toBe(true)
  expect(await roomCall(rooms, 'room-update', [key, { members: [copy] }])).toMatchObject({ state: 'ok' })
  await rooms.update(key, { members: [{ ...members[1]!, kind: 'other' }] })
  expect((await rooms.list()).rooms[0]!.members[0]?.readOnly).toBeUndefined()
})

test('群名和岗位名忽略大小写查重', async () => {
  const { rooms, draft, key } = await setup({ name: 'QA' })
  expect.soft(await rooms.create({ ...draft, name: 'qa' })).toEqual({ state: 'same-name' })
  expect(await rooms.update(key, { members: ['QA', 'qa'].map(name => ({ ...members[0]!, name })) })).toEqual({ state: 'same-name' })
})

test('旧自动标题补标，清单遮敏，改名撤标，附件话题非空', async () => {
  const { rooms, send, key, store } = await setup()
  const thread = (await rooms.newThread(key))!
  const topic = async () => (await rooms.list()).rooms[0]!.threads.at(-1)!
  expect.soft((await topic()).empty).toBe(true)
  await send('密码是   abc12345', { thread })
  expect.soft(await topic()).toMatchObject({ auto: true, title: '密码是 [已隐藏]' })
  await rooms.shutdown()
  const path = join(store, key, 'room.json'), data = JSON.parse(readFileSync(path, 'utf8'))
  delete data.room.threads.at(-1).auto
  writeFileSync(path, JSON.stringify(data))
  await rooms.start()
  expect.soft((await topic()).auto).toBe(true)
  await rooms.renameThread(key, thread, '新话题')
  expect((await topic()).auto).toBeUndefined()
  const file = await rooms.attach(key, { name: '文件', bytes: Uint8Array.of(1) })
  await send('', { thread: await rooms.newThread(key), files: [file!.id] })
  expect((await topic()).empty).toBeUndefined()
})

test('连续读取到指定编号，回复带上较早原文、作者和编号', async () => {
  const { rooms, send, key, thread, done, sent } = await setup()
  await send('老消息', { id: '引用编号' })
  for (let n = 0; n < 61; n++) await send('记录' + n)
  const page = await roomCall(rooms, 'room-read', [key, thread, undefined, '引用编号'])
  expect.soft(page?.entries.length).toBe(62)
  await send('@甲 照办', { reply: '引用编号' })
  await done()
  expect(sent()[0].text).toMatch(/用户.*引用编号.*老消息/u)
})

test('手机仅点名模式和无效指派都不虚报收件人', async () => {
  const { send } = await setup()
  expect(await send('核对', { origin: 'phone' })).toEqual({ state: 'ok', to: [] })
  expect(await send('核对', { lead: '不存在' })).toEqual({ state: 'ok', to: [] })
})

test('忙时换模型，下一件另开连接', async () => {
  const { rooms, key, send, wait, trace, done } = await setup()
  await send('@甲 要命令')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.update(key, { members: [{ ...members[0]!, model: '新模型' }] })
  await send('@甲 下一件')
  const [ask] = rooms.waiting()
  await rooms.answer(key, ask!.id, ask!.options[1]!)
  await done()
  expect(trace().filter(r => r.args).at(-1)?.args).toContain('新模型')
})

test('提问和长审批依据带答案保留到重启后', async () => {
  const { rooms, key, send, wait, turns, done, restart } = await setup()
  for (const body of ['记事项', '长依据']) {
    await send('@甲 ' + body)
    await wait(() => expect(rooms.waiting()).toHaveLength(1))
    const [ask] = rooms.waiting()
    await rooms.answer(key, ask!.id, ask!.options[0]!)
    await done()
  }
  await restart()
  const all = await turns()
  expect.soft(all[0]?.asked).toMatchObject([{ text: '要做吗', options: ['好', '不用'], answer: '好' }])
  expect(all.at(-1)?.asked?.[0]?.detail?.length).toBeGreaterThan(25000)
  expect(all.at(-1)?.asked?.[0]?.answer).toBeTruthy()
})

test.each([true, false])('保存失败必须重写才能成功，同号重试为 %s', async retry => {
  const { send, read, restart } = await setup()
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('磁盘满'))
  try {
    expect(await send('只记', { id: '一' })).toEqual({ state: 'unsaved' })
    if (retry) {
      expect(await send('只记', { id: '一' })).toEqual({ state: 'ok', to: [] })
      expect.soft(save).toHaveBeenCalledTimes(2)
    }
    await restart()
    expect((await read()).entries).toMatchObject(retry ? [{ text: '只记' }] : [])
  } finally { save.mockRestore() }
})

test('审批保存失败原地重答', async () => {
  const { send, rooms, key, wait, done } = await setup()
  await send('@甲 要命令')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const [ask] = rooms.waiting()
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('磁盘满'))
  try {
    await expect(rooms.answer(key, ask!.id, ask!.options[0]!)).rejects.toThrow('磁盘满')
    expect(await rooms.answer(key, ask!.id, ask!.options[0]!)).toBe(true)
    await done()
  } finally { save.mockRestore() }
})

test.each([true, false])('停下的排队原话不进下次任务，备份恢复为 %s', async backup => {
  const { rooms, key, store, thread, send, wait, sent, turns, done } = await setup()
  await send('@丙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@丙 取消内容')
  const id = (await turns())[1]!.id
  if (backup) {
    await rooms.shutdown()
    const path = join(store, key, 'room.json'), data = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...data, restored: true }))
    await rooms.start()
  } else {
    await rooms.stop(key, thread, id)
    await rooms.stop(key, thread)
  }
  await send('@丙 新任务')
  await done()
  expect.soft(sent().at(-1).text).not.toContain('取消内容')
  await send('@丙 接着做刚才没做完的。', { retry: id })
  await done()
  expect(sent().at(-1).text).toContain('取消内容')
})

test('长事项不能挤掉任务和附件', async () => {
  const { rooms, key, send, thread, done, sent } = await setup()
  const book = bookOf(rooms, key)
  for (let n = 0; n < 30; n++) book.data.items.push({ thread, title: '长'.repeat(800), state: 'need', owner: '甲', id: String(n), detail: '', at: n, comments: [] })
  const file = await rooms.attach(key, { name: '资料', bytes: Uint8Array.of(1) })
  await send('@甲 只检查首页', { files: [file!.id] })
  await done()
  expect.soft(sent()[0].text).toContain('只检查首页')
  expect.soft(sent()[0].text).toContain('资料')
})

test.each(['甲', '乙', '丙'])('%s 没有回执不推进已读', async member => {
  const { rooms, key, send, wait, sent } = await setup()
  await send('@' + member + (member === '丙' ? ' 等插话' : ' 未回执'))
  await wait(() => expect(sent()).toHaveLength(1))
  const book = bookOf(rooms, key)
  expect(book.data.seats[0]?.seen).toBe(0)
})

test.each(['甲', '乙'])('%s 回执不明重启不重发，点接着做才带原文提醒不要重复', async member => {
  const { send, sent, wait, restart, done, turns } = await setup()
  const text = '@' + member + ' 未回执'
  await send(text)
  await wait(() => expect(sent()).toHaveLength(1))
  await restart()
  expect((await turns())[0]).toMatchObject({ state: 'failed', problem: 'lost' })
  expect(sent()).toHaveLength(1)
  await send('接着做', { retry: (await turns())[0]!.id })
  await done()
  expect(sent()[1]?.session).toBe(sent()[0].session)
  expect(sent()[1].text).toContain('刚才这句可能已收到，做过的不要重做')
  expect(sent()[1].text).toContain(text)
})

test('Codex 明确拒绝插话后排队另发', async () => {
  const { send, sent, wait, done, turns } = await setup()
  await send('@乙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@乙 拒绝插话')
  await done()
  expect(sent()[1]).toMatchObject({ steer: false, line: '用户：@乙 拒绝插话' })
  expect(sent()[1].text).not.toContain('可能已收到')
  expect((await turns()).map(t => t.text)).toEqual(['原任务完成', '已完成'])
})

test('开会话就遇额度用完，恢复重发原话', async () => {
  const { options, send, sent, done } = await setup()
  const launch = options.launch.codex
  options.launch.codex = async () => {
    options.launch.codex = launch
    throw new Error('quota reached · resets in 1s')
  }
  await send('@乙 原话')
  await done()
  expect(sent()[0].line).toBe('用户：@乙 原话')
})

test('手动重试未发出的任务，保留手机限制和原话', async () => {
  const { options, send, done, turns, rooms, wait, sent, restart } = await setup({ access: 'all' })
  options.disabled = () => ['claude']
  await send('@甲 要写入 文件', { origin: 'phone', askFirst: true })
  await done()
  const [turn] = await turns()
  await restart()
  options.disabled = () => []
  await send('@甲 接着做刚才没做完的。', { retry: turn!.id })
  await wait(() => expect(sent()).toHaveLength(1))
  expect(sent()[0].line).toBe('用户：@甲 要写入 文件')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
})

test('调研失败点接着做，重新确认上次实际的问题', async () => {
  const { rooms, send, key, queries, done, turns } = await setup()
  await send('@查 失败')
  const [ask] = rooms.waiting()
  if (ask) await rooms.answer(key, ask.id, '失败')
  await done()
  await send('@查 接着做刚才没做完的。', { retry: (await turns())[0]!.id })
  expect(queries).toHaveLength(1)
  expect(rooms.waiting()).toMatchObject([{ kind: 'research', text: '失败' }])
})

test.each([23000, 24000, 60000])('普通长接力 %i 字，任务在最后也能交接完整', async size => {
  const { rooms, key, send, done, turns, sent, restart } = await setup()
  bookOf(rooms, key).data.charter = '章'.repeat(1000)
  await send('@甲 长接力 ' + size)
  await done()
  await restart()
  const [source, answer] = await turns()
  expect(answer).toMatchObject({ member: '乙', state: 'done', text: '已允许' })
  expect(source!.text.length).toBe(size)
  expect(sent()).toHaveLength(2)
  const body = sent()[1].text
  expect(body.length).toBeLessThanOrEqual(24000)
  expect(body).toMatch(/任务：核对结尾.*开头：开头长.*附件：/su)
  const file = bookOf(rooms, key).data.files[0]!
  expect(body).toContain(bookOf(rooms, key).filePath(file))
  expect(readFileSync(bookOf(rooms, key).filePath(file), 'utf8')).toBe(source!.text)
})

test.each([23000, 24000, 60000])('调研 %i 字只交回一次，正文或群附件保留首尾', async size => {
  const { options, rooms, key, send, done, wait, sent, restart, turns } = await setup()
  const report = '开头' + '研'.repeat(size - 4) + '结尾'
  const { Duplex } = await import('node:stream')
  options.research = () => new Duplex({ read() {}, write(_, __, done) {
    this.push(JSON.stringify({ type: 'done', code: 0, text: report }) + '\n')
    done()
  } })
  await send('@甲 派调研')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.answer(key, rooms.waiting()[0]!.id, '查单价')
  await done()
  await restart()
  expect((await turns()).map(t => t.state)).toEqual(['done', 'done', 'done'])
  expect(sent()).toHaveLength(2)
  const body = sent()[1].text
  expect(body.length).toBeLessThanOrEqual(24000)
  if (size === 23000) expect(body).toContain(report)
  else {
    expect(body).toMatch(/任务：查单价.*开头：开头研.*附件：/su)
    const file = bookOf(rooms, key).data.files[0]!
    expect(body).toContain(bookOf(rooms, key).filePath(file))
    expect(readFileSync(bookOf(rooms, key).filePath(file), 'utf8')).toBe(report)
    expect((await turns()).at(-1)?.text).toBe('已允许')
  }
})

test('调研确认存盘失败后能在原处重答', async () => {
  const { send, rooms, key, done, queries } = await setup()
  await send('@查 票价')
  const [ask] = rooms.waiting()
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('磁盘满'))
  try {
    await expect(rooms.answer(key, ask!.id, '火车票')).rejects.toThrow('磁盘满')
    expect(queries).toEqual([])
    expect(await rooms.answer(key, ask!.id, '汽车票')).toBe(true)
    await done()
    expect(queries).toMatchObject([{ question: '汽车票' }])
  } finally { save.mockRestore() }
})

test('结构化问题回答存盘失败能重答，不多留一条', async () => {
  const { send, rooms, key, done, wait, read } = await setup()
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const [ask] = rooms.waiting()
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('磁盘满'))
  try {
    await expect(rooms.answer(key, ask!.id, '错')).rejects.toThrow('磁盘满')
    expect(await rooms.answer(key, ask!.id, '好')).toBe(true)
    await done()
    expect((await read()).entries.flatMap(e => e.type === 'post' ? [e.text] : [])).toEqual(['@甲 记事项', '好'])
  } finally { save.mockRestore() }
})

test('点名写在问题末尾也保留本行，下一行不外发', async () => {
  const { send, rooms } = await setup()
  await send('查票价 @查\n别的安排')
  expect(rooms.waiting()).toMatchObject([{ text: '查票价' }])
})

test('已收下再断线只续做，和原会话一致', async () => {
  const { send, sent, done, turns, restart } = await setup()
  await send('@甲 意外退出')
  await done()
  await restart()
  await send('@甲 接着做刚才没做完的。', { retry: (await turns())[0]!.id })
  await done()
  expect(sent()[1]).toMatchObject({ text: '继续刚才没做完的', session: sent()[0].session })
})

test('等插话回执期间断线，不能当成已经完成', async () => {
  const { send, sent, wait, turns, restart, done } = await setup()
  await send('@乙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@乙 插话未回执')
  await wait(() => expect(sent()).toHaveLength(2))
  expect((await turns())[1]!.state).toBe('queued')
  await restart()
  const lost = await turns()
  expect(lost).toMatchObject([0, 1].map(() => ({ state: 'failed', problem: 'lost' })))
  expect(sent()).toHaveLength(2)
  for (const turn of lost) {
    await send('接着做', { retry: turn.id })
    await done()
  }
  expect(sent().slice(2).map(p => p.text)).toEqual(['继续刚才没做完的', expect.stringContaining('刚才这句可能已收到，做过的不要重做')])
  expect(sent().at(-1).text).toContain('@乙 插话未回执')
})

test('待处理只存关联，旧群的待答问题恢复后也留在原回合', async () => {
  const { rooms, send, store, key, wait, turns, done } = await setup()
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const [ask] = rooms.waiting()
  await rooms.shutdown()
  const path = join(store, key, 'room.json'), data = JSON.parse(readFileSync(path, 'utf8'))
  expect.soft(data.asks).toEqual([{ id: ask!.id, turn: ask!.turn }])
  const log = join(store, key, 'messages.jsonl')
  const lines = readFileSync(log, 'utf8').trim().split('\n').map(line => {
    const batch = JSON.parse(line)
    for (const row of batch.rows) delete row.entry.asked
    return JSON.stringify(batch)
  })
  writeFileSync(log, lines.join('\n') + '\n')
  writeFileSync(path, JSON.stringify({ ...data, asks: [ask] }))
  await rooms.start()
  expect.soft((await turns())[0]?.asked).toMatchObject([{ text: '要做吗' }])
  expect(await rooms.answer(key, ask!.id, '好')).toBe(true)
  await done()
  expect((await turns())[0]?.asked).toMatchObject([{ answer: '好' }])
})

test('只读命令的选项结束后也核实路径', async () => {
  const { send, wait, rooms, dir, turns } = await setup()
  symlinkSync('..', join(dir, '-n'))
  await send('@甲 单条命令 cat -- -n')
  await wait(async () => expect(['done', 'waiting']).toContain((await turns()).at(-1)?.state))
  expect(rooms.waiting()).toHaveLength(1)
})

test('已经取过两次的调研重新确认后仍可按原编号读取', async () => {
  const { send, wait, rooms, key, queries, done, turns } = await setup()
  await send('@查 票价')
  const book = bookOf(rooms, key)
  book.data.jobs[0]!.lookup = { chat: 'c_abc', reads: 2, next: 1 }
  await rooms.answer(key, rooms.waiting()[0]!.id, '票价')
  await wait(async () => expect((await turns())[0]?.state).toBe('failed'))
  await send('@查 接着做刚才没做完的。', { retry: (await turns())[0]!.id })
  expect(rooms.waiting()).toMatchObject([{ text: '票价' }])
  await rooms.answer(key, rooms.waiting()[0]!.id, '票价')
  await done()
  expect(queries).toEqual([{ action: 'read', chat: 'c_abc', minutes: 1 }])
})

test('管道在写入前关闭，重试按未发送处理', async () => {
  const { options, send, done, turns, sent } = await setup()
  const launch = options.launch.claude
  options.launch.claude = async (...args) => {
    const child = await launch(...args)
    options.launch.claude = launch
    child.stdin.end()
    return child
  }
  await send('@甲 还没有写入')
  await done()
  expect((await turns())[0]?.state).toBe('failed')
  await send('@甲 接着做刚才没做完的。', { retry: (await turns())[0]!.id })
  await done()
  expect(sent()).toHaveLength(1)
  expect(sent()[0].text).toContain('还没有写入')
  expect(sent()[0].text).not.toContain('可能已收到')
})

test('回复只有附件的旧消息，也把附件交给岗位', async () => {
  const { send, rooms, key, sent, done } = await setup()
  const file = await rooms.attach(key, { name: '旧资料', bytes: Uint8Array.of(1) })
  await send('', { files: [file!.id], id: '原件' })
  await send('@甲 看过')
  await done()
  await send('@甲 按这个做', { reply: '原件' })
  await done()
  expect(sent()[1].text).toContain('旧资料')
})

test('后续回复不能把停下的原话捎回来', async () => {
  const { send, rooms, key, thread, sent, wait, done } = await setup()
  await send('@丙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@丙 停掉的指令', { id: '取消' })
  await rooms.stop(key, thread)
  await send('@丙 另外安排', { reply: '取消' })
  await done()
  expect(sent().at(-1).text).not.toContain('停掉的指令')
})

test('已收下的断了以后换成别家，接着做连原话一起交代', async () => {
  const { rooms, send, sent, key, thread, turns, wait, done } = await setup()
  await send('@甲 等待 首页改成蓝色')
  await wait(async () => expect((await turns())[0]?.state).toBe('running'))
  await wait(() => expect(sent()).toHaveLength(1))
  const id = (await turns())[0]!.id
  await rooms.stop(key, thread, id)
  expect(await rooms.update(key, { members: [{ ...members[0]!, agent: 'antigravity' }] })).toMatchObject({ state: 'ok' })
  expect(await send('@甲 接着做刚才没做完的。', { retry: id })).toMatchObject({ state: 'ok' })
  await wait(() => expect(sent()).toHaveLength(2))
  expect(sent().at(-1).text ?? sent().at(-1).line).toContain('首页改成蓝色')
  await rooms.stop(key, thread)
  await done()
})

test('没留下当时任务的旧记录，点接着做也能送出去', async () => {
  const { rooms, send, key, turns, done } = await setup()
  await send('@甲 第一句')
  await done()
  const [turn] = await turns()
  delete bookOf(rooms, key).rows.get(turn!.id)!.unfinished
  expect(await send('@甲 接着做刚才没做完的。', { retry: turn!.id })).toEqual({ state: 'ok', to: ['甲'] })
  await done()
})

test.each(['建群', '换岗', '旧登记'])('%s后移除只读岗位，再用新名字和助手加回仍须逐次确认', async mode => {
  const { rooms, draft, restart, wait } = await setup()
  const lead = { ...members[0]!, kind: 'lead' as const }
  const copy = { ...members[1]!, duty: '建议改文案', kind: 'copy' as const, readOnly: true as const }
  const project = { caseId: '立项', charter: '文案只读' }
  const saved = await rooms.create({ ...draft, name: '立项群', access: 'edits', members: [lead, mode === '换岗' ? members[1]! : copy] }, project)
  if (saved.state !== 'ok') throw new Error(saved.state)
  const { key } = saved
  if (mode === '换岗') await rooms.update(key, { members: [lead, copy] }, project)
  if (mode === '旧登记') {
    const book = bookOf(rooms, key)
    delete book.data.readOnly
    await book.save()
    await restart()
  }
  expect.soft(bookOf(rooms, key).data.readOnly).toEqual(['copy'])
  await rooms.update(key, { members: [lead] }, project)
  await restart()
  const renamed = { ...members[1]!, duty: '建议改文案', kind: 'copy' as const, name: '校对', agent: 'antigravity' as const }
  await rooms.update(key, { members: [lead, renamed, { ...members[1]!, duty: '建议改文案', kind: 'copy' }] })
  const room = bookOf(rooms, key).room
  expect.soft(room.members.map(m => m.readOnly)).toEqual([undefined, true, true])
  const thread = room.threads[0]!.id
  await rooms.send({ key, thread, id: '核对', text: '@校对 要写入 文案.md' })
  await wait(async () => expect(['waiting', 'done']).toContain((await rooms.read(key, thread))?.entries.at(-1)?.state))
  expect(rooms.waiting()).toMatchObject([{ kind: 'permit', member: '校对' }])
})

test('退回后按新立项书重建，同名岗位以这次批准为准', async () => {
  const { rooms, key } = await setup()
  const lead = { ...members[0]!, kind: 'lead' as const }
  const project = { caseId: '立项', charter: '原分工' }
  await rooms.update(key, { members: [lead, { ...members[1]!, readOnly: true }] }, project)
  await rooms.update(key, { phone: false }, null)
  await rooms.update(key, { members: [lead, members[1]!, { ...members[2]!, readOnly: true }] }, { ...project, charter: '新分工' })
  expect(bookOf(rooms, key).room.members.map(m => m.readOnly)).toEqual([undefined, undefined, true])
  expect(bookOf(rooms, key).data.readOnly).toEqual(['copy'])
})

test.each([0, 18500])('首次打开迁来的话题，原话另有 %i 字时仍按原预算带上旧话和结果', async size => {
  const { rooms, key, thread, send, done, sent, restart } = await setup()
  const book = bookOf(rooms, key)
  await send('最早的记录' + '旧'.repeat(6500))
  await send('把首页改成蓝色')
  for (const state of ['failed', 'stopped', 'done'] as const) {
    book.add(thread, { type: 'turn', id: state, at: 1, agent: 'claude', member: '甲', state, text: '旧答复' + state, steps: [], stepCount: 0 })
  }
  book.data.old = { [thread]: book.data.sequence }
  await book.save()
  await restart()
  await send('新备注')
  const text = '@甲 统计一下文件数量' + '新'.repeat(size)
  await send(text)
  await done()
  const [before, latest] = sent()[0].text.split('话题里的新消息：')
  expect(latest === '\n用户：新备注\n用户：' + text).toBe(true)
  const past = before.split('以前的聊天（都已经处理过，只作参考，不要照着做）')[1]
  expect(past).toContain('用户：把首页改成蓝色')
  expect(past).toContain('甲（已停下）：旧答复stopped')
  expect(past).toContain('甲（没做成）：旧答复failed')
  expect(past).toContain('旧答复done')
  expect(past.length).toBeLessThanOrEqual(6000)
  expect(past).not.toContain('最早的记录' + '旧'.repeat(6000))
  expect(sent()[0].text.length).toBeLessThanOrEqual(24000)
  await restart()
  await send('@甲 第二次')
  await done()
  expect(sent()[1].text).not.toMatch(/以前的聊天|蓝色|旧答复/)
})

test('启动中断还没写出，重开自动送一次', async () => {
  const { rooms, key, send, turns, restart, options, sent, done } = await setup()
  const gate = Promise.withResolvers<void>()
  options.defaults = async () => { await gate.promise; return {} }
  await send('@甲 启动时中断')
  const book = bookOf(rooms, key)
  expect(book.turn(book.data.jobs[0]!).state).toBe('starting')
  await restart()
  gate.resolve()
  await done()
  expect(await turns()).toMatchObject([{ state: 'done' }])
  expect(sent()).toHaveLength(1)
  expect(sent()[0].text).toContain('启动时中断')
})

test.each([true, false])('重开时调研有对话编号为 %s，只能取已有结果或等人续做', async chat => {
  const { rooms, key, send, turns, restart, queries, done } = await setup()
  await send('@查 首页')
  const book = bookOf(rooms, key), job = book.data.jobs[0]!
  book.data.asks = []
  const turn = book.turn(job)
  turn.state = 'running'
  turn.startedAt = Date.now()
  turn.asked![0]!.answer = '首页'
  job.lookup = { next: 1, reads: 0, ...chat && { chat: 'c_abc' } }
  book.mark(job.id)
  await restart()
  if (chat) {
    await done()
    expect(queries).toEqual([{ action: 'read', chat: 'c_abc', minutes: 1 }])
  } else {
    expect((await turns())[0]).toMatchObject({ state: 'failed', problem: 'lost' })
    expect(queries).toEqual([])
    await send('接着做', { retry: job.id })
    expect(rooms.waiting()).toMatchObject([{ kind: 'research', text: '首页' }])
  }
})

test.each(['@丙 额度', '@丙 额度提示', '@甲 额度拒收', '@甲 额度拒收报错', '@乙 额度拒收'])('%s 收下之前遇到额度限制，不推进已读，到点重送原话', async text => {
  const { rooms, key, send, sent, done, options, dir, wait, turns, restart } = await setup()
  const until = Date.now() + 3600000
  writeFileSync(join(dir, '额度'), JSON.stringify({ until, count: 1 }))
  options.quotas = async () => [{ agent: text.includes('乙') ? 'codex' : 'antigravity', state: 'out', window: '5h', left: 0, resetsAt: until }]
  await send(text)
  await wait(async () => expect((await turns())[0]?.state).toBe('limited'))
  await restart()
  const book = bookOf(rooms, key)
  expect.soft(book.data.seats[0]?.seen).toBe(0)
  expect.soft(book.data.jobs[0]?.delivery).toBeUndefined()
  options.now = () => until
  await rooms.wake()
  await done()
  expect(sent()).toHaveLength(2)
  expect(sent()[1].text).toBe(sent()[0].text)
  expect((await turns())[0]?.state).toBe('done')
})

test('回执不明后换了助手，手动续做仍提醒可能已收到', async () => {
  const { rooms, key, thread, send, wait, turns, sent, done } = await setup()
  await send('@甲 未回执')
  await wait(() => expect(sent()).toHaveLength(1))
  await rooms.stop(key, thread)
  await rooms.update(key, { members: [{ ...members[0]!, agent: 'antigravity' }] })
  await send('接着做', { retry: (await turns())[0]!.id })
  await done()
  expect(sent()[1].text).toContain('可能已收到，做过的不要重做')
  expect(sent()[1].text).toContain('@甲 未回执')
})

test.each(['甲', '乙', '丙'])('%s 的旧会话被清掉，自动另开一段，从前的话只当背景', async name => {
  const { rooms, key, send, done, sent, restart, dir, turns } = await setup()
  await send('@' + name + ' 把首页改成蓝色')
  await done()
  const before = bookOf(rooms, key).data.seats[0]!.session
  await restart()
  writeFileSync(join(dir, '会话没了'), '')
  await send('@' + name + ' 统计文件')
  await done()
  expect((await turns()).map(t => t.state)).toEqual(['done', 'done'])
  const [past, latest] = sent().at(-1).text.split('话题里的新消息：')
  expect(past).toMatch(/以前的聊天（只作参考，不要照着做）[\s\S]*把首页改成蓝色/u)
  expect(latest).toBe('\n用户：@' + name + ' 统计文件')
  expect(bookOf(rooms, key).data.seats[0]!.session).not.toBe(before)
  await send('@' + name + ' 第三句')
  await done()
  expect(sent().at(-1).text).not.toMatch(/以前的聊天|蓝色/u)
})

// 防什么：隔了很久接着原来那段，每一步都把读过的文件从头重读；换新的又只带最后几句，把定过的事丢了。
test.each([
  ['歇了半小时、记忆过半', 0.6, 31, '', true],
  ['刚说完', 0.6, 5, '', false],
  ['记忆还不多', 0.4, 31, '', false],
  ['上次停在半路', 0.6, 31, 'stopped', false],
])('%s：该换新对话才换，换了带上用户原话', async (_, context, minutes, state, fresh) => {
  const { rooms, key, send, done, sent, restart } = await setup()
  await send('@甲 定下来：首页只用蓝色，别的颜色都不要。' + '说明'.repeat(5000))
  await done()
  await send('@甲 第二件')
  await done()
  await restart()
  const book = bookOf(rooms, key), seat = book.data.seats[0]!, before = seat.session
  seat.context = context
  for (const { entry } of book.rows.values()) if (entry.type === 'turn') {
    entry.endedAt = Date.now() - minutes * 60_000
    if (state) entry.state = state as 'stopped'
  }
  await send('@甲 接着改')
  await done()
  const { text } = sent().at(-1)
  expect(bookOf(rooms, key).data.seats[0]!.session !== before).toBe(fresh)
  expect(text.includes('定下来：首页只用蓝色')).toBe(fresh)
  if (fresh) expect(text.split('话题里的新消息：')[1]).toBe('\n用户：@甲 接着改')
})

test('Codex 的会话被归档，取回来接着用原来那一段', async () => {
  const { rooms, key, send, done, sent, restart, dir, turns } = await setup()
  await send('@乙 第一句')
  await done()
  const before = bookOf(rooms, key).data.seats[0]!.session
  await restart()
  writeFileSync(join(dir, '归档了'), '')
  await send('@乙 第二句')
  await done()
  expect((await turns()).map(t => t.state)).toEqual(['done', 'done'])
  expect(bookOf(rooms, key).data.seats[0]!.session).toBe(before)
  expect(sent().at(-1).text).not.toContain('以前的聊天')
})

test('换助手以后，做过的话只当背景，换回来也不重新交代', async () => {
  const { rooms, key, send, done, sent } = await setup()
  await send('@甲 把首页改成蓝色')
  await done()
  for (const [agent, text] of [['antigravity', '第二句'], ['claude', '第三句']] as const) {
    await rooms.update(key, { members: [{ ...members[0]!, agent }, ...members.slice(1).filter(m => m.agent !== agent)] })
    await send('@甲 ' + text)
    await done()
    const [past, latest] = sent().at(-1).text.split('话题里的新消息：')
    expect(past).toMatch(/以前的聊天[\s\S]*把首页改成蓝色/u)
    expect(past).toContain('甲（已完成）：已完成')
    expect(latest).toBe('\n用户：@甲 ' + text)
  }
})

test.each(['甲先结束', '乙先结束', '甲断开', '乙断开', '甲单停', '乙全停', '乙错号'])('%s 时不能重发等回执的插话', async mode => {
  const { send, sent, turns, wait, rooms, key, thread, restart } = await setup()
  const target = '@' + mode[0]
  await send(target + ' 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send(target + ' 插话未回执' + mode.slice(1))
  await wait(() => expect(sent().length).toBeGreaterThanOrEqual(2))
  if (mode.endsWith('停')) await rooms.stop(key, thread, mode.endsWith('单停') ? (await turns())[0]!.id : undefined)
  await wait(async () => expect(['done', 'failed', 'stopped']).toContain((await turns())[0]?.state))
  // Claude 自己排着没轮到的插话，说完这一段还会接着做；别的情况都算断了。
  if (mode !== '甲先结束') expect((await turns())[1]).toMatchObject({ state: 'failed', problem: 'lost' })
  await restart()
  expect((await turns())[1]).toMatchObject({ state: 'failed', problem: 'lost' })
  expect(sent()).toHaveLength(2)
})

test('插话、附件和问答合入后，另开会话按顺序重交原话，原会话只给答案', async () => {
  const { send, wait, key, thread, rooms, turns, sent, done, restart } = await setup()
  const file = await rooms.attach(key, { name: '记事项图纸.png', bytes: Uint8Array.of(1) })
  await send('@甲 等插话 做第一项')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@甲 改成蓝色', { files: [file!.id] })
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  expect((await turns())[1]?.continued).toBe((await turns())[0]!.id)
  await rooms.answer(key, rooms.waiting()[0]!.id, '第一个 等插话')
  await wait(() => expect(sent()).toHaveLength(3))
  expect(sent()[2].text).not.toContain('做第一项')
  await rooms.stop(key, thread)
  await restart()
  await rooms.update(key, { members: [{ ...members[0]!, agent: 'antigravity' }] })
  await send('接着做', { retry: (await turns()).at(-1)!.id })
  await wait(() => expect(sent()).toHaveLength(4))
  expect(sent()[3].text.split('话题里的新消息：')[1]).toMatch(/做第一项.*改成蓝色.*图纸.png.*要做吗.*好.*不用.*第一个/su)
  await rooms.stop(key, thread)
  await done()
})

test('提问后会话被清掉，找回问题、选项和回答', async () => {
  const { send, wait, key, rooms, sent, done, restart, dir } = await setup()
  await send('@乙 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await restart()
  writeFileSync(join(dir, '会话没了'), '')
  await rooms.answer(key, rooms.waiting()[0]!.id, '第一个')
  await done()
  expect(sent().at(-1).text.split('话题里的新消息：')[1]).toMatch(/记事项.*要做吗.*好.*不用.*第一个/su)
})

test('手机继续已收下的任务时补充一起发，并走的插话不另接', async () => {
  const { send, wait, key, rooms, thread, sent, turns, done } = await setup()
  await send('@乙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@乙 等插话 改蓝色')
  await wait(async () => expect((await turns())[1]?.continued).toBeTruthy())
  await rooms.stop(key, thread)
  await send('只看不要修改', { origin: 'phone', kind: '继续' })
  await done()
  expect(sent()[2].text).toMatch(/^继续刚才没做完的.*只看不要修改/su)
})

test('调研暂停后手机继续先确认原问题和补充', async () => {
  const { send, key, rooms, thread, queries, done } = await setup()
  await send('@查 查票价')
  await rooms.stop(key, thread)
  await send('只看明天', { origin: 'phone', kind: '继续' })
  expect(queries).toEqual([])
  const [ask] = rooms.waiting()
  expect(ask!.text).toMatch(/查票价.*只看明天/su)
  await rooms.answer(key, ask!.id, ask!.text)
  await done()
  expect(queries).toMatchObject([{ question: ask!.text }])
})

test.each(['排队补充', '未读消息', '回复任务', '接力'])('查原因的限制跟随%s', async mode => {
  const { send, wait, rooms, turns, restart, done } = await setup({ access: 'edits' })
  await send('@丙 检查', { origin: 'phone', askFirst: true })
  if (mode !== '排队补充') { await done(); await restart() }
  const reply = (await turns())[0]!.id
  if (mode === '接力') await send('@甲 转交写入', { origin: 'phone' })
  else if (mode === '回复任务') await send('要写入 文件', { reply })
  else if (mode === '未读消息') await send('@乙 要写入 文件')
  else await send('@丙 要写入 文件', { origin: 'phone' })
  await wait(async () => expect(['waiting', 'done']).toContain((await turns()).at(-1)?.state))
  expect(rooms.waiting()).toMatchObject([{ kind: 'permit' }])
})

test('没人接的手机话只进背景', async () => {
  const { send, done, sent } = await setup()
  await send('未派的指令', { origin: 'phone' })
  await send('@甲 另一个任务')
  await done()
  const [background, body] = sent()[0].text.split('话题里的新消息：')
  expect(body).not.toContain('未派的指令')
  expect(background).toMatch(/以前的聊天.*未派的指令/su)
})

test('同一回合并发续做、重启后续做都只派一次', async () => {
  const { send, sent, turns, restart, done } = await setup()
  await send('@甲 意外退出')
  await done()
  const resume = { retry: (await turns())[0]!.id }
  expect(await Promise.all([send('接着做', resume), send('接着做', resume)])).toEqual([0, 1].map(() => ({ state: 'ok', to: ['甲'] })))
  await done()
  await restart()
  expect(await send('接着做', resume)).toEqual({ state: 'ok', to: ['甲'] })
  await done()
  const all = await turns()
  expect(all[0]?.resumed).toBe(all[1]!.id)
  expect(sent()).toHaveLength(2)
})

test('首次登记失败不打开助手、不留原话，同号可以再发一次', async () => {
  const { send, sent, read, done, options, restart } = await setup()
  const open = vi.spyOn(options, 'defaults')
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('磁盘满'))
  try {
    expect(await send('@甲 任务', { id: '同一条' })).toEqual({ state: 'unsaved' })
    expect(open).not.toHaveBeenCalled()
    expect((await read()).entries).toEqual([])
    expect(await send('@甲 修改后', { id: '同一条' })).toEqual({ state: 'ok', to: ['甲'] })
    await done()
    await restart()
    expect(sent().map(p => p.line)).toEqual(['用户：@甲 修改后'])
  } finally { save.mockRestore() }
})

test('回复离群岗位时不能改投默认岗位，明确改点别人可以发送', async () => {
  const { rooms, send, key, turns, done } = await setup({ reply: { mode: 'all' } })
  await send('@乙 核对')
  await done()
  const reply = (await turns())[0]!.id
  await rooms.update(key, { members: [members[0]!] })
  expect(await send('这是表格', { reply })).toEqual({ state: 'left' })
  expect(await send('@甲 这是表格', { reply })).toEqual({ state: 'ok', to: ['甲'] })
  await done()
})

test('事项和普通提问在清单、历史、转派和查找中遮密码，保留选项和用户留言', async () => {
  const { rooms, send, key, read, wait, thread, done } = await setup()
  await send('@甲 敏感事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const [ask] = rooms.waiting(), [item] = await rooms.items(key)
  const masked = '密码是 [已隐藏]', original = '密码是 abc12345'
  expect.soft(ask).toMatchObject({ text: masked, options: [original] })
  expect.soft((await read()).asks[0]?.text).toBe(masked)
  expect.soft((await read()).entries[1]?.asked[0]?.text).toBe(masked)
  expect.soft(item).toMatchObject({ title: masked, detail: masked })
  await rooms.answer(key, ask!.id, original)
  await done()
  await rooms.setItem(key, item!.id, { owner: '乙' })
  await done()
  expect.soft((await read()).entries.at(-2)?.text).not.toContain('abc12345')
  expect.soft(await rooms.find(key, thread, 'abc12345')).toHaveLength(1)
  await rooms.comment(key, item!.id, { id: crypto.randomUUID(), text: original })
  await done()
  expect((await read()).entries.at(-2)?.text).toContain(original)
})

test('停在等待回答时换文件夹，重交原问题和选项', async () => {
  const { rooms, send, key, thread, turns, wait, options } = await setup()
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.stop(key, thread)
  await rooms.update(key, { dir: options.home })
  await send('接着做', { retry: (await turns())[0]!.id })
  await wait(() => expect(rooms.working()).toEqual([]))
  const lines = readFileSync(join(options.home, '记录'), 'utf8').trim().split('\n')
  expect(lines.map(line => JSON.parse(line)).find(r => r.line)?.text).toMatch(/记事项.*要做吗.*好.*不用/su)
})

test('手机继续尚未收到回执的任务，重交提示、原话和补充', async () => {
  const { rooms, send, key, thread, wait, sent, done } = await setup()
  await send('@甲 未回执')
  await wait(() => expect(sent()).toHaveLength(1))
  await rooms.stop(key, thread)
  await send('改第二项', { origin: 'phone', kind: '继续' })
  await done()
  expect(sent()[1].text).toMatch(/可能已收到.*未回执.*改第二项/su)
})

test('上一段已接手的手机要求被电脑补充，仍按逐次确认', async () => {
  const { rooms, send, key, wait, turns } = await setup({ access: 'edits' })
  await send('@丙 记事项', { origin: 'phone', askFirst: true })
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await send('@丙 要写入 说明')
  await wait(async () => expect(['waiting', 'done']).toContain((await turns()).at(-1)?.state))
  expect(rooms.waiting()).toMatchObject([{ kind: 'permit' }])
})

test('被明确拒绝的手机插话不能改变主任务的权限', async () => {
  const { rooms, send, wait, sent, turns, done } = await setup({ access: 'edits' })
  await send('@乙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@乙 拒绝插话', { origin: 'phone', askFirst: true })
  await done()
  await send('@乙 要写入 文件', { reply: (await turns())[0]!.id })
  await wait(async () => expect(['waiting', 'done']).toContain((await turns()).at(-1)?.state))
  expect(rooms.waiting()).toEqual([])
})

test('登记失败还原提问、话题和续做关系', async () => {
  const { rooms, key, send, wait, read, turns, thread, restart } = await setup()
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const first = await read()
  const save = vi.spyOn(Book.prototype, 'save')
  try {
    save.mockRejectedValueOnce(new Error('磁盘满'))
    expect(await send('@甲 别问了')).toEqual({ state: 'unsaved' })
    expect(await read()).toEqual(first)
    await rooms.stop(key, thread)
    const retry = (await turns())[0]!.id
    save.mockRejectedValueOnce(new Error('磁盘满'))
    expect(await send('接着做', { retry })).toEqual({ state: 'unsaved' })
    await restart()
    expect((await turns())[0]!.resumed).toBeUndefined()
    expect(await send('接着做', { retry })).toEqual({ state: 'ok', to: ['甲'] })
  } finally { save.mockRestore() }
})

test('调研完成后换普通助手，调研原话和结果都只进背景', async () => {
  const { rooms, send, key, sent, done } = await setup()
  await send('@查 查票价')
  await rooms.answer(key, rooms.waiting()[0]!.id, '查票价')
  await done()
  await rooms.update(key, { members: [{ ...members[3]!, agent: 'claude' }] })
  await send('@查 统计文件')
  await done()
  const [past, latest] = sent()[0].text.split('话题里的新消息：')
  expect.soft(latest).toBe('\n用户：@查 统计文件')
  expect(past).toMatch(/以前的聊天.*查票价.*结果为十元/su)
})

test('查原因的权限也跟随明确回复的用户原话和二次转派', async () => {
  const { send, turns, wait, rooms, done, key } = await setup({ access: 'edits' })
  await send('@甲 记事项', { origin: 'phone', askFirst: true, id: '原话' })
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.answer(key, rooms.waiting()[0]!.id, '好')
  await done()
  await send('@甲 转交写入', { reply: '原话' })
  await wait(async () => expect(['waiting', 'done']).toContain((await turns()).at(-1)?.state))
  expect(rooms.waiting()).toMatchObject([{ member: '乙', kind: 'permit' }])
})

test('换助手续做较早一段，后来的完整回答只当背景', async () => {
  const { send, done, turns, key, rooms, sent } = await setup()
  await send('@甲 意外退出')
  await done()
  await send('@甲 第二件')
  await done()
  await rooms.update(key, { members: [{ ...members[0]!, agent: 'antigravity' }] })
  await send('接着做', { retry: (await turns())[0]!.id })
  await done()
  const [past, latest] = sent().at(-1).text.split('话题里的新消息：')
  expect(latest).toBe('\n用户：@甲 意外退出')
  expect(past).toMatch(/以前的聊天.*第二件.*甲（已完成）：已完成/su)
})

test('已登记后准备打开助手时存盘失败，同号核对仍能送到一次', async () => {
  const { rooms, key, send, sent, done, turns } = await setup()
  const book = bookOf(rooms, key), original = book.save.bind(book)
  const save = vi.spyOn(book, 'save').mockImplementationOnce(original).mockRejectedValueOnce(new Error('磁盘满'))
  const attempt = () => send('@甲 原任务', { id: '原编号' })
  try { expect(await attempt()).toEqual({ state: 'ok', to: ['甲'] }) } finally { save.mockRestore() }
  expect(await attempt()).toEqual({ state: 'ok', to: ['甲'] })
  expect((await turns())[0]?.state).not.toBe('queued')
  await done()
  expect(sent()).toHaveLength(1)
})

test('额度到点后还在启动就退出，重开只续做一次', async () => {
  const { rooms, send, turns, wait, restart, options, dir, sent, done } = await setup()
  const until = Date.now() + 3_600_000
  writeFileSync(join(dir, '额度'), JSON.stringify({ until, count: 1 }))
  await send('@甲 额度')
  await wait(async () => expect((await turns())[0]?.state).toBe('limited'))
  const gate = Promise.withResolvers<void>()
  options.defaults = async () => { await gate.promise; return {} }
  options.now = () => until
  await rooms.wake()
  expect((await turns())[0]?.state).toBe('starting')
  await restart()
  gate.resolve()
  await done()
  expect(sent().map(p => p.line)).toEqual(['用户：@甲 额度', '继续刚才没做完的'])
})

test('Claude 说完这一段才轮到插话：接着做，不算断了，也不重发', async () => {
  const { send, done, turns, trace } = await setup()
  await send('@甲 等插话')
  await send('@甲 排在后面')
  await done()
  expect(await turns()).toMatchObject([{ state: 'done', text: '第一段说完' }, { state: 'done', text: '第二段说完' }])
  expect(trace().filter(row => row.packet?.type === 'user')).toHaveLength(2)
})

test.each([200_000, 0])('三家的记忆上限都按设置里的 %i 走，0 是不限', async context => {
  const { options, send, done, trace } = await setup()
  options.defaults = async () => ({ context })
  for (const who of ['甲', '乙', '丙']) { await send('@' + who + ' 做事'); await done() }
  const starts = trace().filter(row => row.args)
  const flag = 'model_auto_compact_token_limit=' + context
  expect(starts.map(row => row.limit ?? row.args.find((arg: string) => arg.startsWith('model_auto_compact')))).toEqual(
    context ? [String(context), flag, String(context)] : [undefined, undefined, undefined])
})

test('一个群今天用过了线：只提醒一次，不停活，只算这个群的会话，第二天收起', async () => {
  const { options, rooms, key, send, done, wait, turns, trace } = await setup()
  let now = new Date(2026, 5, 1, 10).getTime()
  const told: number[] = []
  options.now = () => now
  options.overspent = (_key, _name, tokens) => { told.push(tokens) }
  let today = 40_000_000
  const session = () => { const { args } = trace().find(row => row.args); return args.at(-1) as string }
  options.usage = async () => [{ id: 'claude:/x/' + session() + '.jsonl', today }, { id: 'claude:/x/别的.jsonl', today: 90_000_000 }]
  const spent = async () => (await rooms.list()).rooms.find(room => room.key === key)!.spent
  await send('@甲 做事'); await done()
  expect(await spent()).toBeUndefined()
  today = 60_000_000; now += 6 * 60_000
  await send('@甲 再做'); await done()
  await wait(async () => expect(await spent()).toBe(60_000_000))
  today = 70_000_000; now += 6 * 60_000
  await send('@甲 又做'); await done()
  await wait(async () => expect(await spent()).toBe(70_000_000))
  expect(told).toEqual([60_000_000])
  expect((await turns()).every(turn => turn.state === 'done')).toBe(true)
  now += 86_400_000
  expect(await spent()).toBeUndefined()
})

test.each(['甲', '乙'])('复查关闭助手，%s 忙时不再插话', async member => {
  const { send, options, rooms, key, sent, wait, turns } = await setup()
  await send('@' + member + ' 等插话')
  await wait(() => expect(bookOf(rooms, key).data.jobs[0]?.delivery).toBe('received'))
  options.disabled = () => ['claude', 'codex']
  await send('@' + member + ' 不能送')
  expect((await turns())[1]).toMatchObject({ state: 'failed', problem: 'missing' })
  expect(sent()).toHaveLength(1)
})

test.each(['甲', '乙', '丙'])('复查关闭助手，%s 建立连接期间关闭', async member => {
  const { send, options, done, turns } = await setup()
  options.defaults = async () => {
    options.disabled = () => ['claude', 'codex', 'antigravity']
    return {}
  }
  await send('@' + member + ' 不能送')
  await done()
  expect((await turns())[0]).toMatchObject({ state: 'failed', problem: 'missing' })
})

test.each([true, false])('复查双反引号里的点名，手机为 %s', async phone => {
  const { send } = await setup()
  expect(await send('看 `` @乙 `@查` @甲 `` @丙', phone ? { origin: 'phone' } : {})).toEqual({ state: 'ok', to: ['丙'] })
})

test('复查双反引号里的接力', async () => {
  const { targets } = await import('../../../src/main/rooms/content.ts')
  expect(targets('看 `` @乙 `@查` `` @丙', members, '甲')).toEqual(['丙'])
})

test.each([['  ', '    '], ['      ', '  '], ['    ', '      ']])('列表围栏缩进从「%s」到「%s」不影响后续接力和调研', async (open, close) => {
  const { targets, question } = await import('../../../src/main/rooms/content.ts')
  for (const mark of ['```', '````', '~~~']) {
    const text = ['- 示例', open + mark + 'txt', '  @乙 不要派', close + mark, '> @乙 引用', '    @乙 缩进', '@查 查票价'].join('\n')
    expect(targets(text, members, '甲')).toEqual(['查'])
    expect(question(text, members, '查', true)).toBe('查票价')
  }
})

test('落单的反引号之间仍可接力', async () => {
  const { targets } = await import('../../../src/main/rooms/content.ts')
  expect(targets('用 ` 包住就行。\n\n@乙 请接着做。\n\n别忘了 ` 要成对。', members, '甲')).toEqual(['乙'])
})
