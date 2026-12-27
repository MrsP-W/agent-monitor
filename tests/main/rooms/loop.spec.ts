import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { Rooms } from '../../../src/main/rooms/index.ts'
import { Adapter, failure } from '../../../src/main/rooms/protocol.ts'
import { Book } from '../../../src/main/rooms/store.ts'
import { setup } from './setup.ts'

const stopped = '甲和乙来回请了几次，没有新进展，先停下了。要继续就说一声。'

test.each(['空转', '反复读', '失败', '未完成'])('互请一百轮，%s 到第三次同向接力就停，追加一句重新计', async mode => {
  const { send, done, turns, read, sent, restart } = await setup()
  for (const count of [1, 2]) {
    await send('@甲 互请' + mode + ' 100')
    await done()
    expect(sent()).toHaveLength(5 * count)
    expect((await read()).entries.filter(e => e.type === 'handoff')).toHaveLength(4 * count)
    expect((await turns()).at(-1)?.text).toContain(stopped)
    await restart()
  }
})

test.each(['改写', '读新文件'])('%s 后复审再返工五轮，每轮都有新进展', async mode => {
  const { send, done, turns, sent } = await setup()
  await send('@甲 互请' + mode + ' 10')
  await done()
  expect((await turns()).at(-1)?.text).toBe('完成复审')
  expect(sent()).toHaveLength(11)
})

test('同一内容换种类算一次新动作，随后再重复仍会停', async () => {
  const { send, done, sent, turns } = await setup()
  await send('@甲 互请换种类 10')
  await done()
  expect(sent()).toHaveLength(9)
  expect((await turns()).at(-1)?.text).toContain(stopped)
})

test.each(['撤回点名', '撤回点名不再说话', '撤回点名列表改请'])('%s 只按最后一次工具之后的点名接力', async text => {
  const { send, done, turns } = await setup()
  await send('@甲 ' + text)
  await done()
  expect((await turns()).map(t => t.member)).toEqual(text.endsWith('改请') ? ['甲', '丙'] : ['甲'])
})

test('调研回传后反复请同一岗位，重启和其他任务的改动不重置计数', async () => {
  const { send, wait, done, rooms, key, restart, turns, queries } = await setup()
  await send('@甲 反复派调研')
  for (let n = 0; n < 2; n++) {
    await wait(() => expect(rooms.waiting()).toHaveLength(1))
    if (n === 1) {
      await send('@甲 互请改写 1')
      await wait(async () => expect((await turns()).at(-1)?.text).toBe('完成复审'))
      await restart()
    }
    await rooms.answer(key, rooms.waiting()[0]!.id, '查单价')
  }
  await done()
  expect(queries).toHaveLength(2)
  expect((await turns()).at(-1)?.text).toContain(stopped.replace('乙', '查'))
})

test('调研确认跨重启，调研和自动回传都沿用起点，手机新消息另计', async () => {
  const { send, wait, done, rooms, key, store, restart, sent } = await setup()
  await send('@甲 派调研')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await restart()
  await rooms.answer(key, rooms.waiting()[0]!.id, '查单价')
  await done()
  await send('@甲 等插话')
  await wait(() => expect(sent()).toHaveLength(3))
  await send('@甲 再核对', { origin: 'phone' })
  await done()
  const [book] = await Book.load(store)
  const rows = [...book!.rows.values()]
  const latest = rows.findLast(r => r.entry.type === 'post')!.sequence
  expect(rows.filter(r => r.entry.type === 'turn').map(r => r.task)).toEqual([1, 1, 1, latest, latest])
})

test('全停开始收进程的瞬间强退，从当时的登记重开也不启动排队任务', async () => {
  const { send, wait, sent, rooms, key, thread, store, options, dir } = await setup()
  await send('@丙 慢停')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@丙 第二件')
  await send('@丙 第三件')
  const copy = store + '断点'
  const stop = Adapter.prototype.stop
  const spy = vi.spyOn(Adapter.prototype, 'stop').mockImplementationOnce(function (this: Adapter) {
    cpSync(store, copy, { recursive: true })
    return stop.call(this)
  })
  try { await rooms.stop(key, thread, undefined, { origin: 'phone', id: '全停', dir }) } finally { spy.mockRestore() }
  const reopened = new Rooms({ ...options, store: copy })
  try {
    await reopened.start()
    expect((await reopened.read(key, thread))!.entries.filter(e => e.type === 'turn').map(e => e.state)).toEqual(['stopped', 'stopped', 'stopped'])
    expect((await Book.load(copy))[0]!.data.pauses).toEqual(['全停'])
    expect(sent()).toHaveLength(1)
  } finally { await reopened.shutdown() }
})

test('只停待回执插话，主任务照常完成，旧连接收完才接下一件', async () => {
  const { send, wait, sent, rooms, key, thread, done, turns, options } = await setup()
  const launch = options.launch.claude, events: string[] = []
  options.launch.claude = async (...args) => {
    events.push('启动')
    const child = await launch(...args)
    child.once('exit', () => events.push('退出'))
    return child
  }
  await send('@甲 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@甲 迟到插话')
  await wait(() => expect(sent()).toHaveLength(2))
  await rooms.stop(key, thread, (await turns())[1]!.id)
  await send('@甲 下一件')
  await done()
  expect((await turns()).map(t => [t.state, t.text])).toEqual([['done', '主任务完成'], ['stopped', ''], ['done', '已完成']])
  expect(events).toEqual(['启动', '退出', '启动'])
})

test.each(['甲', '乙', '丙'])('%s 恢复旧会话失败只换一次，新会话不存在直接失败', async member => {
  const { send, restart, done, options, turns, dir } = await setup()
  await send('@' + member + ' 首句')
  await done()
  await restart()
  writeFileSync(join(dir, '会话没了'), '')
  let starts = 0
  const defaults = options.defaults
  options.defaults = async m => {
    if (++starts > 3) throw new Error('已超过启动上限')
    return defaults(m)
  }
  await send('@' + member + ' 会话始终不存在')
  await done()
  expect(starts).toBe(2)
  expect((await turns()).at(-1)).toMatchObject({ state: 'failed', problem: 'other' })
})

test.each([['否定报错', 'other', 1], ['过期提示', 'quota', 2]] as const)('%s 不得循环重发', async (text, problem, count) => {
  const { send, done, turns, sent } = await setup()
  await send('@甲 ' + text)
  await done()
  expect(sent()).toHaveLength(count)
  expect((await turns())[0]).toMatchObject({ state: 'failed', problem })
})

test('错误类型优先，带否定的句子和无关上限不触发额度重试', () => {
  expect(failure({ codexErrorInfo: 'unauthorized', message: 'quota reached' })).toMatchObject({ problem: 'login' })
  expect(failure({ codexErrorInfo: 'other', message: 'quota reached' })).toMatchObject({ problem: 'other' })
  expect(failure({ codexErrorInfo: 'usageLimitExceeded', message: 'unauthorized' })).toMatchObject({ problem: 'quota' })
  for (const text of ['not a quota error', 'not a quota reached message', 'hit your disk limit', 'not unauthorized']) {
    expect(failure(text)).toMatchObject({ problem: 'other' })
  }
})

test('旧登记没有任务标识也能恢复排队，新群不再写排序值', async () => {
  const { rooms, store, key, send, done, sent, options } = await setup()
  const path = join(store, key, 'room.json')
  const data = JSON.parse(readFileSync(path, 'utf8'))
  options.defaults = () => new Promise(() => {})
  await send('@甲 旧排队')
  await rooms.shutdown()
  const [book] = await Book.load(store)
  const row = book!.rows.get(book!.data.jobs[0]!.id)!
  delete row.task
  book!.mark(row.entry.id)
  Object.assign(book!.data, { rank: 8 })
  await book!.save()
  options.defaults = async () => ({})
  await rooms.start()
  await done()
  expect(sent()).toHaveLength(1)
  expect(data).not.toHaveProperty('rank')
})

test('保留助手夹具里的登录和额度错误，明确类型覆盖原文', () => {
  for (const message of ['not logged in', 'Not logged in · Please run /login', 'You are not logged into Antigravity.']) {
    expect(failure({ subtype: 'error_during_execution', result: message })).toMatchObject({ problem: 'login' })
  }
  for (const message of ['usage_limit_reached', 'quota exceeded', "You've hit your weekly limit", "You've hit your usage limit", "You've hit your 5-hour limit · resets 12:10pm"]) {
    expect(failure({ message })).toMatchObject({ problem: 'quota' })
  }
  expect(failure({ error: 'authentication_failed', result: 'quota reached' })).toMatchObject({ problem: 'login' })
  expect(failure({ error: { type: 'rate_limit_error' }, result: 'not logged in' })).toMatchObject({ problem: 'quota' })
})

test('停止写盘失败时向调用方报错，已经脱离调度的进程仍要收掉', async () => {
  const { rooms, send, key, thread, wait, sent, trace, turns } = await setup()
  await send('@甲 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await turns()
  const pid = trace()[0].pid
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('磁盘满'))
  try {
    await expect(rooms.stop(key, thread)).rejects.toThrow('磁盘满')
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  } finally {
    save.mockRestore()
    try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
  }
})

test('Claude 的明确类型优先，只有通用结果时用共享报错判定', () => {
  expect(failure({ error: 'rate_limit', status: 429, result: 'not logged in' }).problem).toBe('quota')
  expect(failure({ type: 'result', subtype: 'success', is_error: true, result: '登录已失效' }).problem).toBe('login')
  expect(failure('if your quota is exceeded').problem).toBe('other')
  expect(failure('quota resets in 1s').problem).toBe('other')
})

test('没有类型的整段报错保留共享规则对状态码的识别', () => {
  expect(failure('请求错误 429').problem).toBe('quota')
  expect(failure('请求错误 401').problem).toBe('login')
})
