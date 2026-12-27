import { shownFor, type RoomSend } from '../../../src/shared/rooms.ts'
import { roomCall } from '../../../src/main/rooms/ipc.ts'
import { appendFile, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { writeFileAtomic } from '../../../src/shared/atomic-write/index.ts'
import type { Book } from '../../../src/main/rooms/store.ts'
import { members, setup } from './setup.ts'

vi.mock('../../../src/shared/atomic-write/index.ts', async original => {
  const actual = await original<typeof import('../../../src/shared/atomic-write/index.ts')>()
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) }
})
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, appendFile: vi.fn(fs.appendFile) }
})

type Group = Awaited<ReturnType<typeof setup>>
function book({ rooms, key }: Group) {
  return (rooms as unknown as { rooms: Map<string, { book: Book }> }).rooms.get(key)!.book
}

async function rejectRegistry<T>(action: () => Promise<T>, inspect?: () => void) {
  const write = vi.mocked(writeFileAtomic)
  const real = write.getMockImplementation()!
  let failed = false
  write.mockImplementation(async (...args) => {
    if (String(args[0]).endsWith('/room.json')) {
      failed = true
      inspect?.()
      throw new Error('群登记写不进去')
    }
    return real(...args)
  })
  try {
    const result = await action().catch((e: Error) => e.message)
    expect(failed).toBe(true)
    return result
  } finally { write.mockImplementation(real) }
}

const lead = { ...members[0]!, kind: 'lead' as const }
const project = { caseId: '立项', charter: '原来的要求' }

test('设置写不进登记，原来的成员、默认回答人、权限、目录和连接都保持不变', async () => {
  const h = await setup({ reply: { mode: 'member', name: '甲' } })
  await h.send('第一句')
  await h.done()
  const dir = join(h.dir, '另一处')
  await mkdir(dir)
  const before = structuredClone(book(h).data)
  const result = await rejectRegistry(() => h.rooms.update(h.key, {
    dir, name: '没有存上的名字', phone: false, access: 'all', members: members.slice(1), reply: { mode: 'member', name: '乙' },
  }), () => expect.soft(book(h).data).toEqual(before))
  expect.soft(result).toEqual({ state: 'failed' })
  expect.soft(book(h).data).toEqual(before)
  expect(await h.send('要命令')).toEqual({ state: 'ok', to: ['甲'] })
  await h.wait(() => expect(h.rooms.waiting()).toMatchObject([{ member: '甲', kind: 'permit' }]))
  expect(h.trace().filter(r => r.args)).toHaveLength(1)
  await h.rooms.stop(h.key, h.thread)
  await h.restart()
  expect(book(h).room).toMatchObject(h.draft)
})

test('建群、重写立项书、退回和重建没登记时，后续保存不夹带改动', async () => {
  const h = await setup()
  const { rooms, key } = h
  expect.soft(await rejectRegistry(() => rooms.create({ ...h.draft, name: '没建成的群' }))).toEqual({ state: 'failed' })
  const original = [lead, { ...members[1]!, readOnly: true as const }]
  await rooms.update(key, { members: original }, project)
  const update = () => rooms.update(key, { members: [lead, { ...members[2]!, readOnly: true }] },
    { ...project, charter: '没有存下的立项书', note: '没有存下的附言' })
  expect.soft(await rejectRegistry(update)).toEqual({ state: 'failed' })
  expect.soft(await rejectRegistry(() => rooms.update(key, { phone: false }, null))).toEqual({ state: 'failed' })
  await h.send('再存一次')
  await h.restart()
  expect((await rooms.list()).rooms).toHaveLength(1)
  expect(book(h).data).toMatchObject({ room: { members: original, phone: true }, charter: project.charter, readOnly: ['review'] })
  expect((await h.read()).entries.map(e => e.text)).toEqual([project.charter, '再存一次'])
  await rooms.update(key, { phone: false }, null)
  expect(await rejectRegistry(update)).toEqual({ state: 'failed' })
  await rooms.update(key, { name: '原群' })
  await h.restart()
  expect(book(h).data).toMatchObject({ withdrawn: true, readOnly: ['review'], charter: project.charter })
})

async function withItem() {
  const h = await setup()
  await h.send('@甲 记事项')
  await h.wait(async () => expect((await h.read()).asks).toHaveLength(1))
  await h.rooms.answer(h.key, h.rooms.waiting()[0]!.id, '好')
  await h.done()
  return { ...h, id: (await h.rooms.items(h.key))[0]!.id }
}

test.each(['换负责人', '留言', '派调研', '改状态'])('%s没登记，下一句和重开都不会带上事项变更、提问或派活', async mode => {
  const h = await withItem()
  const { rooms, key, id } = h
  if (mode === '留言') {
    await rooms.setItem(key, id, { owner: '乙' })
    await h.done()
  }
  const before = structuredClone(book(h).data)
  const entries = (await h.read()).entries
  const count = h.sent().length
  const result = await rejectRegistry(() => mode === '留言' ? rooms.comment(key, id, { id: crypto.randomUUID(), text: '不该执行的留言' })
    : rooms.setItem(key, id, { state: 'work', ...mode !== '改状态' && { owner: mode === '派调研' ? '查' : '乙' } }))
  expect.soft(result).toEqual(mode === '留言' ? { state: 'unsaved' } : false)
  expect.soft(book(h).data).toEqual(before)
  expect.soft((await h.read()).entries).toEqual(entries)
  await h.send('@甲 下一句')
  await h.done()
  expect(h.sent().slice(count).map(r => r.agent)).toEqual(['claude'])
  await h.restart()
  expect(book(h).data.items).toEqual(before.items)
  expect((await h.read()).entries).toHaveLength(entries.length + 2)
})

test('登记已写成，立项建群、更新、改派和留言在日志追加失败时仍受理一次', async () => {
  const h = await withItem()
  const { rooms, key, id } = h
  const fail = () => vi.mocked(appendFile).mockRejectedValueOnce(new Error('日志没写完'))
  fail()
  const created = await rooms.create({ ...h.draft, name: '立项群', members: [lead] }, project)
  expect(created.state).toBe('ok')
  if (created.state !== 'ok') return
  await h.restart()
  fail()
  expect(await rooms.update(created.key, {}, { ...project, charter: '第二版' })).toMatchObject({ state: 'ok' })
  fail()
  expect(await rooms.setItem(key, id, { owner: '乙' })).toBe(true)
  await h.done()
  fail()
  expect(await rooms.comment(key, id, { id: crypto.randomUUID(), text: '唯一的留言' })).toEqual({ state: 'ok' })
  await h.done()
  await h.restart()
  expect(book({ ...h, key: created.key }).data.charter).toBe('第二版')
  expect(h.sent().filter(r => r.agent === 'codex')).toHaveLength(2)
  expect(await rooms.items(key)).toMatchObject([{ owner: '乙', comments: [{ text: '唯一的留言' }] }])
})

test('手机新话题和附件登记失败，不能再向该话题派活，也不留下能读取的副本', async () => {
  const h = await setup()
  const { rooms, key, dir } = h
  const order = { origin: 'phone' as const, dir, id: '没有建成的话题' }
  expect.soft(await rejectRegistry(() => rooms.newThread(key, order))).toBeNull()
  expect.soft(await rejectRegistry(() => rooms.attach(key, { name: '草稿', bytes: Uint8Array.of(1) }))).toEqual({ state: 'unsaved' })
  expect.soft(await readdir(join(h.store, key, 'files'))).toEqual([])
  expect(await h.send('@乙 开工', { thread: order.id })).toEqual({ state: 'gone' })
  await h.send('再存一次')
  await h.restart()
  expect(book(h).room.threads).toHaveLength(1)
  expect(book(h).data.files).toEqual([])
})

test('整理没登记时保留岗位原来的回执', async () => {
  const h = await setup()
  await h.send('@甲 第一句')
  await h.done()
  const before = structuredClone(book(h).data.seats)
  expect(before[0]?.delivered).toBeTruthy()
  expect.soft(await rejectRegistry(() => h.rooms.compact(h.key, h.thread))).toBe(false)
  expect(book(h).data.seats).toEqual(before)
})

test('手机暂停没登记也停止进程，但之后不能补出成功回执', async () => {
  const h = await setup()
  await h.send('@甲 等插话')
  await h.wait(() => expect(h.sent()).toHaveLength(1))
  await h.read()
  const order = { origin: 'phone' as const, dir: h.dir, id: '暂停编号' }
  expect(await rejectRegistry(() => h.rooms.stop(h.key, h.thread, undefined, order))).toBe('群登记写不进去')
  await h.send('再存一次')
  await h.restart()
  expect(await h.rooms.phoneResult(h.key, h.thread, order.id, true)).toBeUndefined()
})

test('Claude 审批带上请求顶层的说明，保留命令和多行原话', async () => {
  const h = await setup()
  await h.send('@甲 附带用途')
  await h.wait(async () => expect((await h.read()).asks).toHaveLength(1))
  expect((await h.read()).asks[0]?.permit).toEqual({ kind: 'command', scope: 'once', note: '查看清单\n逐条核对' })
  expect((await h.read()).asks[0]?.detail).toBe('命令：执行这条命令\n它的说明：\n    查看清单\n    逐条核对')
})

test('改名失败后不会把没存上的话题名带到手机', async () => {
  const h = await setup()
  const id = (await h.rooms.newThread(h.key))!
  await h.send('自动标题', { thread: id })
  const original = structuredClone(book(h).room.threads[1])
  expect.soft(await rejectRegistry(() => h.rooms.renameThread(h.key, id, '不发到手机'))).toBe(false)
  await h.send('再存一次')
  await h.restart()
  expect(book(h).room.threads[1]).toEqual(original)
  expect(book(h).data.renamed).toBeUndefined()
})

test('前一批日志补不成，不能把下一批改派和权限当作已登记', async () => {
  const h = await withItem()
  const original = vi.mocked(appendFile).getMockImplementation()!
  vi.mocked(appendFile).mockRejectedValue(new Error('日志写不进去'))
  try {
    expect(await h.send('已经受理')).toMatchObject({ state: 'ok' })
    expect(await h.rooms.setItem(h.key, h.id, { owner: '乙' })).toBe(false)
    expect(await h.rooms.update(h.key, { access: 'all' })).toEqual({ state: 'failed' })
  } finally { vi.mocked(appendFile).mockImplementation(original) }
  await h.send('下一句')
  await h.restart()
  expect(book(h).room.access).toBe('ask')
  expect((await h.rooms.items(h.key))[0]?.owner).toBe('me')
  expect((await h.read()).entries.slice(-2).map(e => e.text)).toEqual(['已经受理', '下一句'])
})

test('放宽权限没登记，已在等的审批仍须手动决定', async () => {
  const h = await setup()
  await h.send('@甲 要命令')
  await h.wait(async () => expect((await h.read()).asks).toHaveLength(1))
  const before = h.rooms.waiting()
  expect(await rejectRegistry(() => h.rooms.update(h.key, { access: 'all' }))).toEqual({ state: 'failed' })
  await h.rooms.update(h.key, { name: '只改名' })
  expect(h.rooms.waiting()).toEqual([{ ...before[0], name: '只改名' }])
  expect(await h.rooms.answer(h.key, before[0]!.id, before[0]!.options[1]!)).toBe(true)
  await h.done()
  expect((await h.turns())[0]?.text).toBe('已拒绝')
})

test('界面显示的收件人或权限和后台不一致就不发，字不进群', async () => {
  const h = await setup({ access: 'all' })
  const room = (await h.rooms.list()).rooms[0]!
  // 从界面真正走的入口发，格式检查写错时每一句都会被拦下。
  const post = (text: string, shown: RoomSend['shown']) =>
    roomCall(h.rooms, 'room-send', [{ key: h.key, thread: h.thread, id: crypto.randomUUID(), text, shown }])
  const send = (shown: RoomSend['shown']) => post('@甲 看看', shown)
  const shown = shownFor(room, ['甲'])
  expect(await send(shownFor(room, ['乙']))).toEqual({ state: 'changed' })
  expect(await send({ ...shown, access: 'ask' })).toEqual({ state: 'changed' })
  expect(await send({ ...shown, dir: '/其他' })).toEqual({ state: 'changed' })
  expect(await send({ ...shown, to: [['甲', 'codex']] })).toEqual({ state: 'changed' })
  expect((await h.read()).entries).toHaveLength(0)
  expect(await send(shown)).toMatchObject({ state: 'ok', to: ['甲'] })
  expect(await post('@甲 @乙 一起看', shownFor(room, ['甲', '乙']))).toMatchObject({ state: 'ok', to: ['甲', '乙'] })
})
