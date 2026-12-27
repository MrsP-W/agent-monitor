import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { RoomEntry } from '../../../src/shared/rooms.ts'
import { readIndex } from '../../../src/main/record-quiet.ts'
import { DraftStore } from '../../../src/main/draft-store.ts'
import { groupId } from '../../../src/main/project-store.ts'
import { RecordBackup } from '../../../src/main/record-backup.ts'
import { migrate } from '../../../src/main/rooms/migrate.ts'
import { Book } from '../../../src/main/rooms/store.ts'
import { setup } from './setup.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

const entryText = (entry?: RoomEntry) => entry && 'text' in entry ? entry.text : undefined

async function legacy() {
  const { rooms, options, dir } = await setup()
  await rooms.shutdown()
  const root = options.home, store = options.store = join(root, 'rooms'), groups = join(root, 'groups')
  const key = 'dir:' + dir, sub = 'thing:' + randomUUID(), log = (id = key) => join(groups, groupId(id) + '.jsonl')
  const index = async (extra = {}) => writeFile(join(groups, 'groups.json'), JSON.stringify({ [key]: { dir, added: '老群' }, ...extra }))
  await mkdir(groups)
  await index()
  const read = async () => {
    await migrate(root)
    return (await Book.load(store)).find(b => b.room.name === '老群')!
  }
  return { root, store, groups, dir, rooms, key, sub, log, index, read }
}

const messages = (...rows: object[]) => rows.map((row, i) =>
  JSON.stringify({ from: 'claude', id: String(i), at: i, kind: 'say', text: '', ...row })).join('\n')

test('旧立项的只读岗位搬进群仍然只读', async () => {
  const { key, root, dir, read } = await legacy()
  const id = randomUUID(), path = join(root, 'committee', id)
  await mkdir(path, { recursive: true })
  const bots = [{ kind: 'review', name: '审查', agent: 'codex', write: false }]
  await writeFile(join(path, 'case.json'), JSON.stringify({ id, approved: { key, name: '老群', dir, bots } }))
  const book = await read()
  expect(book.room.members[0]).toMatchObject({ readOnly: true })
  expect(book.data.readOnly).toEqual(['review'])
})

test('旧群和手机登记都按链接指向的真实文件夹认', async () => {
  const { index, root, dir, read, key } = await legacy()
  const alias = join(root, '旧位置'), link = join(root, '手机位置')
  await symlink(dir, alias)
  await symlink(dir, link)
  await index({ [key]: { dir: alias, added: '老群' } })
  await writeFile(join(root, 'phone.json'), JSON.stringify({ projects: [{ dir: link }] }))
  expect((await read()).room).toMatchObject({ dir, phone: true })
})

test('按写入顺序撤回再同号重发，撤回过的原话不会复活', async () => {
  const { log, read } = await legacy()
  await writeFile(log(), messages({ from: 'me', text: '撤回前' }, { kind: 'status', withdraws: '0', at: 99 },
    { from: 'me', id: '0', text: '重发' }, { from: 'me', text: '不用做' }, { kind: 'status', withdraws: '3' }))
  expect([...(await read()).rows.values()].map(r => entryText(r.entry))).toEqual(['重发'])
})

test('旧群的失败、停止、目标分工、成果、状态和问答都看得见', async () => {
  const { log, read } = await legacy()
  await writeFile(log(), messages({ kind: 'failed', text: '没找到文件' }, { kind: 'stopped', text: '停在第二步' },
    { kind: 'plan', goal: '做首页', tasks: [{ from: 'codex', text: '写搜索框' }] },
    { kind: 'ask', text: '允许吗', permit: { tool: 'Write', detail: '改首页' }, options: ['允许', '拒绝'] },
    { from: 'me', text: '允许', answer: '3' }, { kind: 'ask', text: '哪种颜色', options: ['红', '蓝'] },
    { from: 'me', answer: '5', text: '蓝' }, { kind: 'report', results: [{ name: '样稿', target: 'demo.md', kind: 'file' }] },
    { kind: 'status', text: '进度过半' }, { kind: 'status', decided: { question: '是否发布', choice: '暂缓' } }))
  const book = await read(), get = (i: number) => book.rows.get(String(i))?.entry
  expect.soft(get(0)).toMatchObject({ state: 'failed', text: '没找到文件' })
  expect.soft(get(1)).toMatchObject({ state: 'stopped', text: '停在第二步' })
  expect.soft(entryText(get(2))).toMatch(/做首页[\s\S]*写搜索框/u)
  expect.soft(get(3)).toMatchObject({ asked: [{ kind: 'permit', text: '允许吗', detail: '改首页', options: ['允许', '拒绝'], answer: '允许' }] })
  expect.soft(get(5)).toMatchObject({ asked: [{ kind: 'question', text: '哪种颜色', options: ['红', '蓝'], answer: '蓝' }] })
  const words = [...book.rows.values()].map(r => entryText(r.entry)).join('\n')
  for (const word of ['Write', '样稿', 'demo.md', '进度过半', '是否发布', '暂缓']) expect.soft(words).toContain(word)
  expect(book.data.asks).toEqual([])
  expect(book.data.jobs).toEqual([])
})

test('坏行跳过，群里留一句有几行读不出来', async () => {
  const { log, read } = await legacy()
  await writeFile(log(), messages({ text: '完好的' }) + '\n{\n{}')
  const words = [...(await read()).rows.values()].map(r => entryText(r.entry)).join('\n')
  expect(words).toContain('完好的')
  expect(words).toMatch(/2 行.*读不出来/u)
})

test.each(['消息', '附件', '分工'])('一个群的%s暂时读不了，下次只补这个群，保留新话', async part => {
  const { root, key, store, log, groups, index, rooms, dir } = await legacy()
  const other = 'dir:' + root
  await index({ [other]: { dir: root, added: '好群' } })
  const files = join(groups, 'files', groupId(key)), roles = join(groups, groupId(key) + '.roles.json')
  const bad = part === '消息' ? log() : part === '附件' ? files : roles
  if (part === '附件') {
    await mkdir(join(groups, 'files'))
    await writeFile(bad, '暂时不是目录')
  } else await mkdir(bad)
  await migrate(root)
  expect.soft((await Book.load(store)).map(b => b.room.name)).toEqual(['好群'])
  await expect.soft(readFile(join(store, 'migrated.json'))).rejects.toThrow()
  await rooms.start()
  const good = (await rooms.project(root))!
  await rooms.send({ key: good.key, thread: good.threads[0]!.id, id: randomUUID(), text: '新版里说的' })
  await rooms.shutdown()
  await rm(bad, { recursive: true })
  await writeFile(log(), messages({ text: '补回来了' }))
  await migrate(root)
  await rooms.start()
  const fixed = (await rooms.project(dir))!
  expect((await rooms.read(fixed.key, fixed.threads[0]!.id))!.entries).toMatchObject([{ text: '补回来了' }])
  expect((await rooms.read(good.key, good.threads[0]!.id))!.entries.some(e => entryText(e) === '新版里说的')).toBe(true)
  await readFile(join(store, 'migrated.json'))
})

test('主群和另开的事分开找回草稿与未送达的话，不重复已送达的，旧文件不动', async () => {
  const { root, key, sub, index, log, read } = await legacy()
  await index({ [sub]: { dir: root, thing: { parent: key, title: '小事' } } })
  const drafts = new DraftStore(root), sent = randomUUID()
  expect(await drafts.save(`say:${key}`, { root: key, files: [], text: '草稿', aim: { id: sub, key: sub, look: false, seen: [] } })).toBe(true)
  for (const [target, text, at] of [[sub, '后一句', 5], [key, '主群一句', 6], [sub, '前一句', 1]] as const)
    await drafts.unsent({ id: randomUUID(), key: target, root: key, text, at })
  await drafts.sending({ id: sent, key, root: key, text: '送达', at: 7 })
  await writeFile(log(), messages({ id: sent, from: 'me', text: '送达' }))
  const before = await new DraftStore(root).read()
  const book = await read()
  expect(book.room.threads.map(t => t.draft?.text)).toEqual(['主群一句', '草稿\n\n前一句\n\n后一句'])
  expect(await new DraftStore(root).read()).toEqual(before)
})

test.each(['消息', '话题', '岗位', '附件', '草稿附件', '回答图片', '中间批次'])('备份和恢复都指出关联%s丢失的群，校验时不补写记录', async part => {
  const { rooms, options, store, key, thread, send } = await setup()
  const root = options.home, dir = join(root, 'rooms')
  const file = await rooms.attach(key, { name: '图.png', bytes: Uint8Array.of(1) })
  if (!file || !('id' in file)) throw new Error('缺少附件编号')
  await send('资料', { files: [file.id] })
  await rooms.shutdown()
  await rename(store, dir)
  const path = join(dir, key, 'room.json'), data = JSON.parse(await readFile(path, 'utf8'))
  if (part === '消息') data.jobs.push({ id: '不存在', thread, member: '甲' })
  if (part === '话题') data.room.threads = []
  if (part === '岗位') data.room.members = []
  if (part === '草稿附件') data.room.threads[0].draft = { text: '', files: [{ ...file, id: '丢了' }] }
  if (part === '回答图片' || part === '中间批次') {
    const log = join(dir, key, 'messages.jsonl')
    const lines = (await readFile(log, 'utf8')).trimEnd().split('\n')
    const answer = { id: '答', type: 'turn', text: '答复', files: [{ ...file, id: '丢了' }] }
    if (part === '回答图片') lines.push(JSON.stringify({ id: '回答', rows: [{ thread, sequence: ++data.sequence, entry: answer }] }))
    else lines.push('{', lines[0]!)
    delete data.tail
    await writeFile(log, lines.join('\n') + '\n')
  }
  if (part === '附件') await rm(join(dir, key, 'files', file.id, file.name))
  await writeFile(path, JSON.stringify(data))
  const backup = new RecordBackup({ root, copies: join(root, '副本'), app: '1.0.0', now: Date.now, still: work => work(),
    clone: (from, to) => cp(from, to, { recursive: true }), rules: { automations: () => true, committee: () => true, acceptance: () => true } })
  expect.soft(await backup.byHand()).toMatchObject({ state: 'ok', broken: [expect.stringContaining('测试机密群')] })
  const [item] = (await backup.list()).items
  expect.soft(item!.bad).toContain('测试机密群')
  expect(await backup.request(item!.id)).toMatchObject({ state: 'failed', why: expect.stringContaining('测试机密群') })
  expect(await readFile(path, 'utf8')).toBe(JSON.stringify(data))
})

test('旧日志偶发读取错误，重开再读，不先建空群', async () => {
  const { root, store, log, read } = await legacy()
  await writeFile(log(), messages({ text: '原话' }))
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(readFile).mockImplementation(async (path, ...args) => {
    if (path === log()) throw Object.assign(new Error('暂时读不了'), { code: 'EIO' })
    return fs.readFile(path, ...args)
  })
  try { await migrate(root) } finally { vi.mocked(readFile).mockImplementation(fs.readFile) }
  expect.soft(await Book.load(store)).toEqual([])
  expect(entryText((await read()).rows.get('0')?.entry)).toBe('原话')
})

test('损坏的分工行跳过，其余记录照常搬', async () => {
  const { log, read } = await legacy()
  await writeFile(log(), messages({ kind: 'plan', tasks: [null] }, { text: '下一行' }))
  const book = await read()
  expect(entryText(book.rows.get('1')?.entry)).toContain('下一行')
  expect([...book.rows.values()].map(r => entryText(r.entry)).join('')).toContain('1 行')
})

test('旧事的首句标题带上自动标记，已经换成分工目标的保留目标', async () => {
  const { key, sub, root, index, log, read } = await legacy()
  const planned = 'thing:' + randomUUID()
  await index({
    [sub]: { dir: root, thing: { parent: key, title: '旧事的第一句话' } },
    [planned]: { dir: root, thing: { parent: key, title: '做好首页' } },
  })
  await writeFile(log(sub), messages({ from: 'me', text: '旧事的第一句话。还有几句。' }))
  await writeFile(log(planned), messages({ id: '另一句', from: 'me', text: '请重新设计首页。' }, { kind: 'plan', goal: '做好首页' }))
  const [, first, second] = (await read()).room.threads
  expect(first?.auto).toBe(true)
  expect(second?.auto).toBeUndefined()
})

test('手机登记暂时读不出来，恢复后仍能按真实路径搬入授权', async () => {
  const { root, dir, read } = await legacy()
  const path = join(root, 'phone.json')
  await mkdir(path)
  expect.soft(await read()).toBeUndefined()
  await rm(path, { recursive: true })
  await writeFile(path, JSON.stringify({ projects: [{ dir }] }))
  expect((await read()).room.phone).toBe(true)
})

test('两个旧话题消息同号都保留', async () => {
  const { key, sub, root, index, log, read } = await legacy()
  await index({ [sub]: { dir: root, thing: { parent: key, title: '另开的事' } } })
  await writeFile(log(), messages({ text: '主群原话' }))
  await writeFile(log(sub), messages({ text: '另开的事' }))
  const book = await read()
  expect(book.room.threads.map(t => entryText(book.history(t.id)[0]?.entry))).toEqual(['主群原话', '另开的事'])
})

test.each(['drafts', 'committee'])('读不了 %s 目录时不挡启动，下次打开再搬', async name => {
  const { root, read } = await legacy()
  const path = join(root, name)
  await writeFile(path, '暂时读不了')
  expect(await read()).toBeUndefined()
  await rm(path)
  expect((await read()).room.name).toBe('老群')
})

test('附件早就不见了、分工和草稿内容坏了：整个群照搬，那句话写明少了哪个附件', async () => {
  const { root, key, log, groups, read, store } = await legacy()
  await mkdir(join(groups, 'files', groupId(key), 'x1'), { recursive: true })
  await writeFile(join(groups, groupId(key) + '.roles.json'), '{坏')
  await writeFile(log(), messages({ from: 'me', text: '看这张图', files: [{ id: 'x1', name: '样稿.png' }] }))
  const book = await read()
  expect(entryText(book.rows.get('0')?.entry)).toBe('看这张图\n（附件在旧版里就已经不见了：样稿.png）')
  expect(book.room.members.length).toBeGreaterThan(1)
  await readFile(join(store, 'migrated.json'))
  expect(await migrate(root)).toEqual([])
})

test('用过一阵、正等着他点头的群，备份不会当成坏的', async () => {
  const { rooms, options, store, send, wait } = await setup()
  const root = options.home
  await send('@甲 第一句')
  await wait(async () => expect((await rooms.list()).rooms[0]!.threads[0]!.working).toBe(0))
  await send('@查 票价')
  expect(rooms.waiting()).toHaveLength(1)
  await rooms.shutdown()
  await rename(store, join(root, 'rooms'))
  const backup = new RecordBackup({ root, copies: join(root, '副本'), app: '1.0.0', now: Date.now, still: work => work(),
    clone: (from, to) => cp(from, to, { recursive: true }), rules: { automations: () => true, committee: () => true, acceptance: () => true } })
  const saved = await backup.byHand()
  if (saved.state !== 'ok') throw new Error(saved.why)
  expect(saved.broken ?? []).toEqual([])
  expect((await backup.list()).items[0]!.bad).toBeUndefined()
})

test('每个话题分别记下旧话截止位置，停过的旧指令只当背景，不混进新消息', async () => {
  const { log, read, key, sub, root, index, rooms } = await legacy()
  const empty = 'thing:' + randomUUID()
  await index({ [sub]: { dir: root, thing: { parent: key, title: '副本' } }, [empty]: { dir: root, thing: { parent: key, title: '空的' } } })
  await writeFile(log(), messages({ from: 'me', text: '把首页改成蓝色' }, { kind: 'stopped', text: '已停止' }))
  await writeFile(log(sub), messages({ from: 'me', text: '旧事' }))
  const book = await read(), thread = book.room.threads[0]!.id
  expect.soft(book.data.old).toEqual({ [thread]: 2, [sub]: 3, [empty]: 0 })
  expect.soft(book.seat(thread, '总负责').seen).toBe(2)
  expect.soft(book.seat(sub, '总负责').seen).toBe(3)
  await rooms.start()
  await rooms.send({ key: book.room.key, thread, id: randomUUID(), text: '@总负责 统计文件' })
  await vi.waitFor(() => expect(rooms.working()).toEqual([]), { timeout: 6000 })
  const trace = await readFile(join(book.room.dir, '记录'), 'utf8')
  expect(trace).toMatch(/以前的聊天（都已经处理过[^）]*）[\s\S]*把首页改成蓝色[\s\S]*统计文件/u)
  expect(trace.split('话题里的新消息：').at(-1)).not.toContain('把首页改成蓝色')
})

test('主登记只从备用登记补坏项，不覆盖新名字，不找回已删群', async () => {
  const { groups, dir, root, key, sub, index, log, read, store } = await legacy()
  await index({ [sub]: { dir: 5 } })
  const fallback = { dir, thing: { parent: key, title: '找回的事' } }
  await writeFile(join(groups, 'groups.json.bak'), JSON.stringify({ [key]: { dir, added: '旧名' }, [sub]: fallback, 已删除: { dir: root } }))
  await writeFile(log(sub), messages({ text: '原件' }))
  expect.soft(await readIndex(root)).toEqual({ [key]: { dir, added: '老群' }, [sub]: fallback })
  const book = await read()
  expect.soft(book.history(sub).map(row => entryText(row.entry))).toEqual(['原件'])
  expect(await Book.load(store)).toHaveLength(1)
  await readFile(join(store, 'migrated.json'))
})

test('旧草稿按话题找文件，纯附件信和同号草稿合并，缺件写出名字', async () => {
  const { groups, key, sub, root, index, read } = await legacy()
  await index({ [sub]: { dir: root, thing: { parent: key, title: '副本' } } })
  const drafts = new DraftStore(root), id = randomUUID()
  const attach = async (topic: string, name: string) => {
    const file = { id: randomUUID(), name, kind: 'image' as const, size: 1 }
    const folder = join(groups, 'files', groupId(topic), file.id)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, name), '1')
    return file
  }
  const first = await attach(key, '图.png'), second = await attach(sub, '图.png'), third = await attach(sub, '图二.png')
  await drafts.save(`say:${key}`, { root: key, text: '', files: ['图.png', '丢了.png'], aim: { id: sub, key: sub, look: false, seen: [] }, letter: id })
  await drafts.unsent({ key: sub, root: key, text: '', files: [second, third], at: 1, id })
  await drafts.unsent({ key, root: key, text: '', files: [first], at: 2, id: randomUUID() })
  await drafts.unsent({ key: sub, root: key, text: '补充', files: [third, { ...first, id: '无', name: '缺图.png' }], at: 3, id: randomUUID() })
  const [main, topic] = (await read()).room.threads
  expect.soft(main?.draft).toEqual({ text: '', files: [first] })
  expect.soft(topic?.draft?.files).toEqual([second, third])
  expect(topic?.draft?.text).toMatch(/丢了.png[\s\S]*补充[\s\S]*缺图.png/u)
})

test('同号信件的附件已丢失，不能从历史里捡同名旧文件发出去', async () => {
  const { root, key, groups, read } = await legacy()
  const old = join(groups, 'files', groupId(key), randomUUID()), name = '合同.pdf'
  await mkdir(old, { recursive: true })
  await writeFile(join(old, name), '上一版')
  const drafts = new DraftStore(root), id = randomUUID()
  await drafts.save(`say:${key}`, { root: key, text: '核对', files: [name], letter: id })
  await drafts.unsent({ key, root: key, text: '核对', files: [{ id: randomUUID(), name, size: 3, kind: 'file' }], at: 1, id })
  const draft = (await read()).room.threads[0]!.draft
  expect(draft?.files).toBeUndefined()
  expect(draft?.text?.match(/合同.pdf/gu)).toHaveLength(1)
  expect(draft?.text?.match(/核对/gu)).toHaveLength(1)
})

test('旧过程坏了一段仍能看到原回答和其他段落', async () => {
  const { log, read } = await legacy()
  await writeFile(log(), messages({ text: '原回答', work: { parts: [null, { say: '原话', steps: [null] }] } }))
  const book = await read()
  expect(entryText(book.rows.get('0')?.entry)).toMatch(/原话[\s\S]*原回答/u)
})

test('旧过程保留原话、操作说明、所有步骤和过程图、后来补的成品图', async () => {
  const { groups, key, log, read, rooms } = await legacy()
  const shots = ['过程图', '成品图'].map(name => ({ id: randomUUID(), name, width: 10, height: 10 }))
  for (const shot of shots) {
    const folder = join(groups, 'files', groupId(key), shot.id)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, shot.name + '.png'), '图片')
  }
  const steps = [{ kind: 'say', at: 1, text: '先查原因' }, { kind: 'read', at: 2, text: '首页', ok: true, note: '核对布局' },
    ...Array.from({ length: 5 }, (_, i) => ({ at: i + 3, kind: 'test', text: '测' + i, ok: false, cut: i === 4 }))]
  await writeFile(log(), messages({ text: '完成', work: { ms: 9, did: { read: 1, test: 5 }, parts: [{ at: 1, say: '先看页面', steps, shots: [shots[0]] }] } },
    { kind: 'status', pictured: '0', shots: [shots[1]] }))
  const book = await read(), turn = book.rows.get('0')!.entry
  expect.soft(book.rows.size).toBe(1)
  if (turn.type !== 'turn') throw new Error('缺少岗位回答')
  expect.soft(turn.text).toMatch(/先看页面[\s\S]*先查原因[\s\S]*完成/u)
  expect.soft(turn).toMatchObject({ files: shots.map(({ id }) => ({ id })), stepCount: 6 })
  expect.soft(turn.steps).toHaveLength(5)
  await rooms.start()
  const details = await rooms.steps(book.room.key, '0')
  expect.soft(details).toHaveLength(6)
  expect.soft(details[0]).toMatchObject({ kind: 'read', state: 'ok', text: expect.stringMatching(/核对布局.*首页|首页.*核对布局/u) })
  expect.soft(details[1]?.state).toBe('failed')
  expect(details.at(-1)?.state).toBe('unknown')
})

test('只有文件名的旧草稿从未发送的附件里找，不带上历史消息里的同名文件', async () => {
  const { root, key, groups, log, read } = await legacy()
  const sent = randomUUID(), pending = randomUUID(), name = '首页.png'
  for (const id of [sent, pending]) {
    const folder = join(groups, 'files', groupId(key), id)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, name), id)
  }
  await writeFile(log(), messages({ from: 'me', files: [{ id: sent, name }] }))
  await new DraftStore(root).save(`say:${key}`, { root: key, text: '', files: [name] })
  expect((await read()).room.threads[0]!.draft).toMatchObject({ text: '', files: [{ id: pending, name }] })
})

test.each([['草稿', 'EIO'], ['信件', 'EIO'], ['信件', 'ENOENT']])('单份旧%s暂时读不出（%s），等下次再搬', async (part, code) => {
  const { root, key, store, read } = await legacy()
  const drafts = new DraftStore(root)
  if (part === '草稿') await drafts.save(`say:${key}`, { root: key, text: '原话', files: [] })
  else await drafts.unsent({ id: randomUUID(), key, root: key, at: 1, text: '原话' })
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(readFile).mockImplementation(async (path, ...args) => {
    if (String(path).startsWith(join(root, 'drafts'))) throw Object.assign(new Error('暂时读不了'), { code })
    return fs.readFile(path, ...args)
  })
  try { await migrate(root) } finally { vi.mocked(readFile).mockImplementation(fs.readFile) }
  await expect.soft(readFile(join(store, 'migrated.json'))).rejects.toThrow()
  expect((await read()).room.threads[0]?.draft?.text).toBe('原话')
})

test('其他群未搬完时删除已搬好的群，补搬时不再找回来', async () => {
  const { root, log, index, store, rooms } = await legacy()
  await index({ ['dir:' + root]: { dir: root, added: '好群' } })
  await mkdir(log())
  await migrate(root)
  await rooms.start()
  await rooms.remove((await rooms.project(root))!.key)
  await rooms.shutdown()
  await rm(log(), { recursive: true })
  await migrate(root)
  expect((await Book.load(store)).map(b => b.room.name)).toEqual(['老群'])
})

test('旧审批的用途移到它的说明，保留原来的命令、问答和普通提问', async () => {
  const { log, read } = await legacy()
  const text = 'Claude Code 想运行一条命令，允许这一次吗？'
  await writeFile(log(), messages(
    { kind: 'ask', text: text + '它说是为了：检查首页', permit: { tool: 'Bash', detail: '命令：原命令' } },
    { from: 'me', answer: '0', text: '允许' },
    { kind: 'ask', text: '它说是为了：这句话是什么意思？' }))
  const book = await read()
  expect(book.rows.get('0')?.entry).toMatchObject({ text: text + '\n请求使用 Bash',
    asked: [{ text, answer: '允许', detail: '命令：原命令\n它的说明：检查首页' }] })
  expect(book.rows.get('2')?.entry).toMatchObject({ asked: [{ text: '它说是为了：这句话是什么意思？' }] })
})
