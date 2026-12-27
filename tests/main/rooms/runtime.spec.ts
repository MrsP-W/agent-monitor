import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { sendProblems } from '../../../src/shared/rooms.ts'
import { setup } from './setup.ts'

test('流式正文和步骤通知页面，十秒前不追加日志也不替换登记', async () => {
  const { rooms, store, key, send, wait, turns } = await setup()
  const log = join(store, key, 'messages.jsonl'), registry = join(store, key, 'room.json')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const changes = vi.fn()
    rooms.onChange(changes)
    await send('@甲 分块暂停')
    await wait(async () => expect((await turns())[0]!.text).toContain('第三句'))
    const before = statSync(registry).ino
    changes.mockClear()
    await vi.advanceTimersByTimeAsync(200)
    expect(changes).toHaveBeenCalledWith(key)
    await vi.advanceTimersByTimeAsync(9000)
    expect(readFileSync(log, 'utf8')).not.toContain('第一句')
    expect(statSync(registry).ino).toBe(before)
    await vi.advanceTimersByTimeAsync(1000)
    await rooms.list()
    expect(readFileSync(log, 'utf8').match(/第一句/g)).toHaveLength(1)
    expect(readFileSync(log, 'utf8')).toContain('"stepCount":1')
  } finally { vi.useRealTimers() }
})

test('损坏登记只跳过这个群，保留原始文件，其他群能恢复', async () => {
  const { rooms, key, draft, store, send, restart, read } = await setup()
  const bad = await rooms.create({ ...draft, name: '坏群' })
  if (bad.state !== 'ok') throw new Error(bad.state)
  await send('保留消息')
  const path = join(store, bad.key, 'room.json')
  writeFileSync(path, '{"半截"')
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await restart()
    expect((await rooms.list()).rooms.map(r => r.key)).toEqual([key])
    expect((await read()).entries).toMatchObject([{ text: '保留消息' }])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('跳过'), bad.key, expect.any(Error))
    expect(readFileSync(path, 'utf8')).toBe('{"半截"')
  } finally { error.mockRestore() }
})

test('停止后立即再发，必须先等旧进程退出', async () => {
  const { rooms, key, thread, send, sent, wait, done, trace } = await setup()
  await send('@乙 慢停')
  await wait(() => expect(sent()).toHaveLength(1))
  const stopping = rooms.stop(key, thread)
  const sending = send('@乙 再来')
  await Promise.all([stopping, sending])
  await done()
  const events = trace().filter(r => r.args || r.exited)
  expect(events).toHaveLength(3)
  expect(events[1].exited).toBe(events[0].pid)
  expect(sent()[1].session).toBe(sent()[0].session)
})

test('退出应用对三组都先发终止，三秒后强制清掉仍在的子进程', async () => {
  const { rooms, send, trace, wait } = await setup()
  await send('@甲 @乙 @丙 留子进程')
  await wait(() => expect(trace().filter(r => r.signal === '就绪')).toHaveLength(3))
  const pids = trace().flatMap(r => r.pid || r.child ? [r.pid ?? r.child] : [])
  const start = performance.now()
  try {
    await rooms.shutdown()
    expect(performance.now() - start).toBeGreaterThanOrEqual(2950)
    expect(trace().filter(r => r.signal === '终止')).toHaveLength(3)
    expect(trace().filter(r => r.signal === '组长收到终止')).toHaveLength(3)
    await wait(() => {
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
    })
  } finally {
    for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
  }
})

test('项目目录不见，不接受新消息，排队的活也不启动', async () => {
  const { dir, rooms, send, turns, key, thread, wait, sent, done } = await setup()
  const moved = dir + '-移走'
  await send('@丙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@丙 等待中')
  renameSync(dir, moved)
  try {
    expect(await send('@甲 不应启动')).toEqual({ state: 'folder' })
    await rooms.stop(key, thread, (await turns())[0]!.id)
    await done()
    expect((await turns())[1]).toMatchObject({ state: 'failed', problem: 'other', text: sendProblems.folder })
    expect((await rooms.list()).rooms[0]!.missing).toBe(true)
  } finally { renameSync(moved, dir) }
  expect(sent()).toHaveLength(1)
})

test('正式许可文件只含一份上游声明', () => {
  const path = join(import.meta.dirname, '../../../THIRD_PARTY_NOTICES')
  expect(existsSync(path + '.md')).toBe(false)
  const text = readFileSync(path, 'utf8')
  expect(text.match(/Copyright \(c\) 2026 Lovecast Inc\./g)).toHaveLength(1)
  expect(text).toContain('bot-group-mention-handoffs.ts')
})

