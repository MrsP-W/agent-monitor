import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FloatWorkReader, floatSupported } from '../../src/main/float-work.ts'
import { clampFloat, jobMinutes, roomBeside, startOfFloat } from '../../src/main/float.ts'

vi.mock('electron', () => ({ BrowserWindow: class {}, ipcMain: {}, Menu: {}, screen: {} }))

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'monitor-float-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'agent-tools/runs')
  const dead = new Set<number>()
  let pid = 100, now = Date.now()
  const reader = new FloatWorkReader(root, () => now, id => !dead.has(id))
  const born = async (script: string, name: string) => {
    const dir = join(root, script, name)
    await mkdir(dir, { recursive: true })
    // 目录时间的精度有限，明确往前推一格，免得同一毫秒里的两次改动看不出来。
    await utimes(join(root, script), new Date(), new Date(Date.now() + ++pid * 1000))
    return dir
  }
  const send = async (script: string, name: string, title?: string) => {
    const dir = await born(script, name), id = pid
    if (title !== undefined) await writeFile(join(dir, 'task.md'), title)
    await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ script, pid: id, startedAt: now / 1000 }))
    return { dir, pid: id, reply: () => writeFile(join(dir, 'exit'), '0 1\n') }
  }
  return { home, root, reader, dead, born, send, later: (ms: number) => { now += ms } }
}

it('没装派活脚本就没有浮标', async () => {
  const { home, reader, born } = await setup()
  expect(floatSupported(home)).toBe(false)
  expect(await reader.poll()).toEqual([])
  await born('codex-worker', 'a')
  expect(floatSupported(home)).toBe(true)
})

it('派出去飞一封，交回来再飞一封；打开时已经在做的只算数不补信', async () => {
  const { reader, send } = await setup()
  const old = await send('codex-worker', 'old')
  expect(await reader.poll()).toEqual([])
  expect(reader.work).toEqual({ codex: 1, antigravity: 0 })
  await send('quota-plan', 'x')
  const review = await send('codex-review', 'a'), list = await send('agy-worker', 'b')
  expect(await reader.poll()).toEqual([{ to: 'antigravity', back: false }, { to: 'codex', back: false }])
  expect(reader.work).toEqual({ codex: 2, antigravity: 1 })
  expect(await reader.poll()).toEqual([])
  await Promise.all([old.reply(), list.reply()])
  expect((await reader.poll()).sort((a, b) => a.to.localeCompare(b.to))).toEqual([{ to: 'antigravity', back: true }, { to: 'codex', back: true }])
  await review.reply()
  expect(await reader.poll()).toEqual([{ to: 'codex', back: true }])
  expect(reader.work).toEqual({ codex: 0, antigravity: 0 })
})

it('两次查看之间就做完的，来回两封都飞', async () => {
  const { reader, send } = await setup()
  await reader.poll()
  await (await send('agy-ask-read', 'a')).reply()
  expect(await reader.poll()).toEqual([{ to: 'antigravity', back: false }, { to: 'antigravity', back: true }])
})

it('目录先建好、记录晚一点才写的也认得；一分钟还没写就不等了', async () => {
  const { reader, born, later } = await setup()
  await reader.poll()
  const dir = await born('codex-worker', 'a')
  expect(await reader.poll()).toEqual([])
  await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ pid: 7, startedAt: 1 }))
  expect(await reader.poll()).toEqual([{ to: 'codex', back: false }])
  const empty = await born('codex-worker', 'b')
  later(61_000)
  expect(await reader.poll()).toEqual([])
  await writeFile(join(empty, 'dispatch.json'), JSON.stringify({ pid: 8, startedAt: 1 }))
  expect(await reader.poll()).toEqual([])
})

it('被强行停掉的不再算在做，也没有回信；一天前的旧记录不看', async () => {
  const { reader, send, dead, later } = await setup()
  await reader.poll()
  const job = await send('codex-worker', 'a')
  await reader.poll()
  dead.add(job.pid)
  expect(await reader.poll()).toEqual([])
  expect(reader.work.codex).toBe(0)
  await send('agy-worker', 'b')
  later(86_500_000)
  expect(await reader.poll()).toEqual([])
  expect(reader.work.antigravity).toBe(0)
})

it('锁屏停看以后只对上现在的数，不补放信封', async () => {
  const { reader, send } = await setup()
  await reader.poll()
  const job = await send('codex-worker', 'a')
  await reader.poll()
  reader.pause()
  await job.reply()
  await send('agy-worker', 'b')
  expect(await reader.poll()).toEqual([])
  expect(reader.work).toEqual({ codex: 0, antigravity: 1 })
})

it('活的名字取任务卡第一行，没有任务卡按哪种活写', async () => {
  const { reader, send } = await setup()
  await send('codex-worker', 'a', '【只读任务】只查不改\n\n# 查登录报错的原因\n正文')
  await send('codex-review', 'b')
  await send('agy-worker', 'c', '字'.repeat(40))
  await reader.poll()
  expect(new Set(reader.jobs.map(job => job.title))).toEqual(new Set(['查登录报错的原因', '代码审查', '字'.repeat(23) + '…']))
})

it('浮标整条留在屏幕里，贴边时信封只走里侧', () => {
  const area = { x: 0, y: 25, width: 1500, height: 900 }
  const start = startOfFloat(area)
  expect(start.x + 64 + 76).toBe(1484)
  expect(roomBeside(start, area)).toEqual({ left: true, right: false })
  expect(clampFloat({ x: 9999, y: -9999 }, area)).toEqual({ x: 1500 - 76 - 64, y: 25 - 28 })
  expect(roomBeside(clampFloat({ x: -9999, y: 200 }, area), area)).toEqual({ left: false, right: true })
  expect(roomBeside({ x: 600, y: 200 }, area)).toEqual({ left: true, right: true })
})

it('做了多久写成人话', () => {
  expect([20_000, 12 * 60_000, 75 * 60_000].map(ms => jobMinutes(0, ms))).toEqual(['刚开始', '12 分钟', '1 小时 15 分钟'])
})
