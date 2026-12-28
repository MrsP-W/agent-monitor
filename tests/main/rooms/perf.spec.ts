import { cpSync, readFileSync } from 'node:fs'
import { Rooms } from '../../../src/main/rooms/index.ts'
import { randomUUID } from 'node:crypto'
import { readFile, rename, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect, vi } from 'vitest'
import { charterPrefix } from '../../../src/shared/committee.ts'
import type { RoomTurn } from '../../../src/shared/rooms.ts'
import type { Book } from '../../../src/main/rooms/store.ts'
import { setup } from './setup.ts'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename), appendFile: vi.fn(fs.appendFile) }
})

async function fixture() {
  const host = await setup({ name: '项目' })
  const book = (host.rooms as unknown as { rooms: Map<string, { book: Book }> }).rooms.get(host.key)!.book
  return { ...host, book }
}

test('同一脚本实测首次和续聊提示', async () => {
  const { book, send, sent, thread, done } = await fixture()
  book.data.charter = '章'.repeat(1000)
  for (let i = 0; i < 30; i++) book.data.items.push({ id: randomUUID(), thread, at: i, owner: '甲',
    title: '题'.repeat(20), detail: '', state: 'work', comments: [] })
  for (let i = 0; i < 1000; i++) book.add(thread, { type: 'post', at: i, id: String(i), text: '史'.repeat(500) })
  for (let i = 0; i < 2; i++) {
    await send('@甲 ' + '新'.repeat(97))
    await done()
  }
  const [first, next] = sent()
  console.log('首次、续聊字数', first.text.length, next.text.length, first.text.indexOf('本群未完成事项') - 1)
  expect(next.text.length).toBeLessThan(600)
  expect(next.text).not.toMatch(/未完成事项|你的岗位|章/u)
  const project = await fixture()
  project.book.room.caseId = '立项'
  project.book.data.charter = book.data.charter
  project.book.add(project.thread, { type: 'turn', at: 0, id: charterPrefix + '立项', member: '乙',
    agent: 'codex', text: book.data.charter, steps: [], stepCount: 0, state: 'done' })
  await project.send('@甲 ' + '新'.repeat(97))
  await project.done()
  console.log('首次同时有章程记录字数', project.sent()[0].text.length)
  expect(project.sent()[0].text.split(book.data.charter)).toHaveLength(2)
})

test('同一脚本实测简单问答写盘次数', async () => {
  const { send, done, store, key } = await fixture()
  vi.mocked(rename).mockClear()
  vi.mocked(appendFile).mockClear()
  await send('@甲 你好')
  await done()
  const writes = vi.mocked(rename).mock.calls.filter(([, dest]) => dest === join(store, key, 'room.json')).length
  const logs = vi.mocked(appendFile).mock.calls.filter(([file]) => file === join(store, key, 'messages.jsonl')).length
  console.log('登记、日志', writes, logs)
  expect(writes).toBeLessThanOrEqual(5)
  expect(logs).toBeLessThanOrEqual(3)
})

test('同一脚本实测二十兆记录取至首条', async () => {
  const { book, rooms, key, thread } = await fixture()
  for (let i = 0; i < 22322; i++) book.add(thread, { type: 'post', at: i, id: randomUUID(), text: '史'.repeat(256) })
  await book.save()
  const bytes = (await readFile(join(book.path, 'messages.jsonl'))).length
  const first = book.history(thread)[0]!.entry.id
  const times = []
  for (let i = 0; i < 35; i++) {
    const start = performance.now()
    const page = await rooms.read(key, thread, undefined, first)
    if (i >= 10) times.push(performance.now() - start)
    expect(page!.entries.length).toBe(22322)
  }
  const median = times.sort((a, b) => a - b)[12]
  console.log('日志字节数、取至首条中位毫秒', bytes, median)
  // 重读一遍整份记录要几十毫秒；云端机器慢，留出余量。
  expect(median).toBeLessThanOrEqual(5)
})

test('每次登记和日志落盘后单独重开，已写出不重派，尚未送出只启动一次', async () => {
  const { book, send, sent, done, key, thread, options, rooms, wait } = await fixture()
  const snapshots: string[] = []
  const copy = () => {
    const dir = options.store + '断点' + snapshots.length
    cpSync(options.store, dir, { recursive: true })
    snapshots.push(dir)
  }
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await fs.rename(from, to)
    if (to === join(book.path, 'room.json')) copy()
  })
  vi.mocked(appendFile).mockImplementation(async (file, data, opts) => {
    await fs.appendFile(file, data, opts)
    if (file === join(book.path, 'messages.jsonl')) copy()
  })
  try {
    await send('@甲 一次')
    await done()
    expect(sent()).toHaveLength(1)
    const count = snapshots.length
    book.mark(book.history(thread)[0]!.entry.id)
    await book.save()
    expect(snapshots).toHaveLength(count)
  } finally {
    vi.mocked(rename).mockImplementation(fs.rename)
    vi.mocked(appendFile).mockImplementation(fs.appendFile)
  }
  await rooms.shutdown()
  const stages = new Set<string>()
  for (const store of snapshots) {
    const data = JSON.parse(readFileSync(join(store, key, 'room.json'), 'utf8'))
    const stage = !data.jobs.length ? 'done' : data.jobs[0].delivery ?? 'queued'
    stages.add(stage)
    const before = sent().length
    const reopened = new Rooms({ ...options, store })
    try {
      await reopened.start()
      await wait(() => expect(reopened.working()).toEqual([]))
      const entries = (await reopened.read(key, thread))!.entries
      expect(entries).toMatchObject([{ text: '@甲 一次' }, stage === 'pending' || stage === 'received'
        ? { state: 'failed', problem: 'lost' } : { state: 'done', text: '已完成' }])
      expect(sent()).toHaveLength(before + Number(stage === 'queued'))
    } finally { await reopened.shutdown() }
  }
  expect(stages).toEqual(new Set(['queued', 'pending', 'received', 'done']))
})

test('未结束的回合即使正文不变，每次翻页也能读到最新状态和步骤', async () => {
  const { book, thread, turns } = await fixture()
  const turn: RoomTurn = {
    type: 'turn', id: '试读', at: 1, member: '甲', agent: 'claude', state: 'queued', text: '', steps: [], stepCount: 0,
  }
  book.add(thread, turn)
  const [queued] = await turns()
  for (const state of ['starting', 'running', 'waiting', 'limited'] as const) {
    turn.state = state
    expect((await turns())[0]?.state).toBe(state)
  }
  turn.state = 'running'
  turn.steps.push({ kind: 'read', text: '读文件', state: 'running', at: 2 })
  turn.stepCount++
  const [working] = await turns()
  turn.steps[0]!.state = 'ok'
  expect((await turns())[0]?.steps[0]?.state).toBe('ok')
  expect(working?.steps[0]?.state).toBe('running')
  expect(queued?.state).toBe('queued')
  turn.state = 'done'
  expect((await turns())[0]).toBe((await turns())[0])
})
