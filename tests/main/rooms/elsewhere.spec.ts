import { expect, test, vi } from 'vitest'
import type { Book } from '../../../src/main/rooms/store.ts'
import { setup } from './setup.ts'

async function continued() {
  const host = await setup()
  const { rooms, options, send, sent, done } = host
  let now = Date.now()
  options.now = () => now
  await send('@乙 开始')
  await done()
  const session = sent()[0].session
  const row = { agent: 'codex' as const, session, id: 'codex:/sessions/' + session + '.jsonl', place: 'chatgpt' as const }
  const report = (running: boolean) => rooms.reportActivity([{ ...row, at: now, runningAt: running ? now : 0 }])
  const progress = async () => (await rooms.list()).rooms[0]!.threads[0]!.elsewhere
  const seat = () => (rooms as unknown as { rooms: Map<string, { book: Book }> }).rooms.get(host.key)!.book.seat(host.thread, '乙')
  return { ...host, seat, row, report, progress, advance: (ms = 60_000) => now += ms }
}

test('只显示同一家同一编号的进度，完成后留到岗位接上，群记录里没有那边的内容', async () => {
  const { rooms, row, read, advance, progress, send, done, report, sent } = await continued()
  const before = await read(), at = advance()
  await rooms.reportActivity([{ ...row, agent: 'claude', at, runningAt: at }])
  expect(await progress()).toBeUndefined()
  await report(true)
  expect(await progress()).toMatchObject([{ member: '乙', at, running: true, id: row.id, place: 'chatgpt' }])
  const end = advance()
  await report(false)
  expect(await progress()).toMatchObject([{ member: '乙', at: end, running: false }])
  expect(await read()).toEqual(before)
  await send('@乙 继续')
  await done()
  expect(sent().at(-1).session).toBe(row.session)
  expect(await progress()).toBeUndefined()
})

test('自己做完后迟到几秒的动静，和自己仍在做的回合，都不报成别处', async () => {
  const { advance, report, progress, send, sent, wait } = await continued()
  advance(5_000)
  await report(true)
  expect(await progress()).toBeUndefined()
  await report(false)
  expect(await progress()).toBeUndefined()
  await send('@乙 等插话')
  await wait(() => expect(sent()).toHaveLength(2))
  advance()
  await report(true)
  expect(await progress()).toBeUndefined()
})

test('发给正在别处做的岗位先排队，可单独停下，别处结束后只发剩下的那句', async () => {
  const { rooms, key, thread, advance, report, progress, send, sent, turns, done, seat } = await continued()
  delete seat().workedAt
  advance()
  await report(true)
  await send('@乙 第一句')
  expect((await turns()).at(-1)?.state).toBe('queued')
  expect(await rooms.stop(key, thread)).toBe(true)
  expect(await progress()).toMatchObject([{ running: true }])
  await send('@乙 第二句')
  await send('@甲 照常做')
  expect((await turns())[2]?.state).toBe('queued')
  expect(sent().filter(r => r.agent === 'codex')).toHaveLength(1)
  advance()
  await report(false)
  await done()
  const writes = sent().filter(r => r.agent === 'codex')
  expect(writes).toHaveLength(2)
  expect(writes[1].line).toContain('第二句')
  expect(await progress()).toBeUndefined()
})

test('按最后一次动静算十分钟，重开不能抢跑，没再收到清单也能接上', async () => {
  const { advance, report, send, turns, done, restart, sent } = await continued()
  advance()
  await report(true)
  await send('@乙 接着来')
  advance(5 * 60_000)
  await report(true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await restart()
    advance(6 * 60_000)
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect((await turns()).at(-1)?.state).toBe('queued')
    advance(4 * 60_000 + 1)
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 1)
    expect((await turns()).at(-1)?.state).not.toBe('queued')
  } finally { vi.useRealTimers() }
  await done()
  expect(sent()).toHaveLength(2)
})

test('旧记录没有岗位会话编号，不按目录、名字或其他岗位猜', async () => {
  const { rooms, seat, progress, row, advance } = await continued()
  const at = advance()
  delete seat().session
  await rooms.reportActivity([{ ...row, at, runningAt: at }])
  expect(await progress()).toBeUndefined()
})

test('等别处做完的岗位不占着项目，另一个群照常改文件', async () => {
  const h = await continued()
  await h.rooms.update(h.key, { access: 'all' })
  const made = await h.rooms.create({ ...h.draft, dir: h.dir, access: 'all', name: '乙群' })
  if (made.state !== 'ok') throw Error(made.state)
  const key = made.key, thread = (await h.rooms.list()).rooms.find(r => r.key === key)!.threads[0]!.id
  await h.send('@甲 要写入 守住', { key, thread })
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  await h.send('@乙 要写入 本群')
  await h.wait(async () => expect((await h.turns()).at(-1)?.projectWait).toBe('乙群 · 主群'))
  await h.send('@乙 要写入 第二句')
  h.advance()
  await h.report(true)
  await h.rooms.stop(key, thread)
  await h.wait(async () => expect((await h.turns()).at(-2)?.projectWait).toBeUndefined())
  await h.send('@甲 要写入 另一个群', { key, thread })
  await h.wait(async () => expect((await h.rooms.read(key, thread))!.entries.at(-1)).toMatchObject({ state: 'done', text: '已允许' }))
  expect((await h.turns()).slice(-2).map(one => one.state)).toEqual(['queued', 'queued'])
  await h.report(false)
  await h.wait(async () => expect((await h.turns()).slice(-2)).toMatchObject([{ state: 'done', text: '已允许' }, { state: 'done' }]))
})
