import { mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FloatWorkReader, floatSupported, readHead, whereOf } from '../../src/main/float-work.ts'
import { clampFloat, jobMinutes, jobRows, roomBeside, startOfFloat } from '../../src/main/float.ts'

vi.mock('electron', () => ({ BrowserWindow: class {}, ipcMain: {}, Menu: {}, screen: {} }))

async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-float-')))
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
  /** 编号换成第几件不好认，只比往哪飞；同一件来回编号要相同。 */
  const poll = async () => (await reader.poll()).map(({ to, back }) => ({ to, back }))
  const doing = () => ({ codex: reader.work.codex.length, antigravity: reader.work.antigravity.length })
  return { home, root, reader, poll, doing, dead, born, send, later: (ms: number) => { now += ms } }
}

it('没装派活脚本就没有浮标', async () => {
  const { home, poll, born } = await setup()
  expect(floatSupported(home)).toBe(false)
  expect(await poll()).toEqual([])
  await born('codex-worker', 'a')
  expect(floatSupported(home)).toBe(true)
})

it('派出去飞一封，交回来再飞一封；打开时已经在做的只算数不补信', async () => {
  const { poll, doing, reader, send } = await setup()
  const old = await send('codex-worker', 'old')
  expect(await poll()).toEqual([])
  expect(doing()).toEqual({ codex: 1, antigravity: 0 })
  await send('quota-plan', 'x')
  const review = await send('codex-review', 'a'), list = await send('agy-worker', 'b')
  expect(await poll()).toEqual([{ to: 'antigravity', back: false }, { to: 'codex', back: false }])
  expect(doing()).toEqual({ codex: 2, antigravity: 1 })
  expect(await poll()).toEqual([])
  await Promise.all([old.reply(), list.reply()])
  expect((await poll()).sort((a, b) => a.to.localeCompare(b.to))).toEqual([{ to: 'antigravity', back: true }, { to: 'codex', back: true }])
  await review.reply()
  expect(await poll()).toEqual([{ to: 'codex', back: true }])
  expect(doing()).toEqual({ codex: 0, antigravity: 0 })
})

it('两次查看之间就做完的，来回两封都飞', async () => {
  const { poll, doing, reader, send } = await setup()
  await poll()
  await (await send('agy-ask-read', 'a')).reply()
  expect(await poll()).toEqual([{ to: 'antigravity', back: false }, { to: 'antigravity', back: true }])
})

it('同一件活来回两封信编号相同；刚看过没写完就写完退出的，来回两封都在', async () => {
  const { reader, send, dead } = await setup()
  await reader.poll()
  const job = await send('codex-worker', 'a')
  const [out] = await reader.poll()
  await job.reply()
  expect(await reader.poll()).toEqual([{ id: out!.id, to: 'codex', back: true }])
  // 查进程的那一刻正好写完 exit 退出。
  const quick = await send('codex-worker', 'b')
  dead.add = id => { writeFileSync(join(quick.dir, 'exit'), '0 1'); return Set.prototype.add.call(dead, id) as Set<number> }
  dead.has = id => { if (id === quick.pid) dead.add(id); return Set.prototype.has.call(dead, id) }
  expect((await reader.poll()).map(letter => letter.back)).toEqual([false, true])
})

it('开机以前留下的活不算在做，哪怕进程号又有人用', async () => {
  const { root, send } = await setup()
  await send('codex-worker', 'a')
  const reader = new FloatWorkReader(root, Date.now, () => true, Date.now() + 60_000)
  await reader.poll()
  expect(reader.work.codex).toEqual([])
})

it('目录先建好、记录晚一点才写的也认得；一分钟还没写就不等了', async () => {
  const { poll, doing, reader, born, later } = await setup()
  await poll()
  const dir = await born('codex-worker', 'a')
  expect(await poll()).toEqual([])
  await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ pid: 7, startedAt: Date.now() / 1000 }))
  expect(await poll()).toEqual([{ to: 'codex', back: false }])
  const empty = await born('codex-worker', 'b')
  later(61_000)
  expect(await poll()).toEqual([])
  await writeFile(join(empty, 'dispatch.json'), JSON.stringify({ pid: 8, startedAt: Date.now() / 1000 }))
  expect(await poll()).toEqual([])
})

it('被强行停掉的不再算在做，也没有回信；一天前的旧记录不看', async () => {
  const { poll, doing, reader, send, dead, later } = await setup()
  await poll()
  const job = await send('codex-worker', 'a')
  await poll()
  dead.add(job.pid)
  expect(await poll()).toEqual([])
  expect(doing().codex).toBe(0)
  await send('agy-worker', 'b')
  later(86_500_000)
  expect(await poll()).toEqual([])
  expect(doing().antigravity).toBe(0)
})

it('锁屏停看以后只对上现在的数，不补放信封', async () => {
  const { poll, doing, reader, send } = await setup()
  await poll()
  const job = await send('codex-worker', 'a')
  await poll()
  reader.pause()
  await job.reply()
  await send('agy-worker', 'b')
  expect(await poll()).toEqual([])
  expect(doing()).toEqual({ codex: 0, antigravity: 1 })
})

it('看到一半时锁屏或隐藏，恢复后也不补放这中间的信', async () => {
  const { poll, doing, reader, send } = await setup()
  await poll()
  const job = await send('codex-worker', 'a')
  const half = poll()
  reader.pause()
  expect(await half).toEqual([])
  await job.reply()
  expect(await poll()).toEqual([])
  expect(doing().codex).toBe(0)
  await send('agy-worker', 'b')
  expect(await poll()).toEqual([{ to: 'antigravity', back: false }])
})

it('恢复后第一轮没读成，等读到了也不补放停看时的信', async () => {
  const { root, poll, doing, reader, send } = await setup()
  await poll()
  reader.pause()
  const job = await send('codex-worker', 'a')
  await job.reply()
  await rename(root, root + '-挪开')
  await writeFile(root, '')
  expect(await poll()).toEqual([])
  await rm(root)
  await rename(root + '-挪开', root)
  expect(await poll()).toEqual([])
  expect(doing().codex).toBe(0)
})

it('活的名字取任务卡第一行，没有任务卡按哪种活写', async () => {
  const { poll, doing, reader, send } = await setup()
  await send('codex-worker', 'a', '【只读任务】只查不改\n\n# 查登录报错的原因\n正文')
  await send('codex-review', 'b')
  await send('agy-worker', 'c', '字'.repeat(40))
  await poll()
  expect(new Set(reader.jobs.map(job => job.title))).toEqual(new Set(['查登录报错的原因', '代码审查', '字'.repeat(23) + '…']))
})

it('不跟着链接读到记录目录外面；名字像的普通文件不影响别的活飞信', async () => {
  const { home, root, poll, reader, send } = await setup()
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'agy-old.txt'), '')
  await poll()
  const job = await send('codex-worker', 'a')
  await writeFile(join(home, '私人笔记'), '不能露出来')
  await symlink(join(home, '私人笔记'), join(job.dir, 'task.md'))
  await symlink(job.dir, join(root, 'codex-worker', '链接'))
  await symlink(join(root, 'codex-worker'), join(root, 'agy-worker'))
  expect(await poll()).toEqual([{ to: 'codex', back: false }])
  expect(reader.jobs.map(item => item.title)).toEqual(['写代码或排查'])
})

it('打开文件时路径上任何一级是链接都不读，管道也不会卡住', async () => {
  const { home } = await setup()
  await mkdir(join(home, '真的'))
  await writeFile(join(home, '真的/task.md'), '私人笔记')
  await symlink(join(home, '真的'), join(home, '换掉的'))
  await symlink(join(home, '真的/task.md'), join(home, 'task.md'))
  execFileSync('mkfifo', [join(home, '管道')])
  expect(readHead(join(home, '真的/task.md'))).toBe('私人笔记')
  for (const path of ['task.md', '管道', '真的', ...(process.platform === 'darwin' ? ['换掉的/task.md'] : [])]) expect(() => readHead(join(home, path)), path).toThrow()
})

it('记录总目录或它的上级是链接时不看，也没有浮标', async () => {
  const { home, root, poll, reader, send } = await setup()
  await send('codex-worker', 'a', '不能露出来')
  for (const path of [root, join(home, 'agent-tools')]) {
    await rename(path, path + '-别处')
    await symlink(path + '-别处', path)
    expect(floatSupported(home)).toBe(false)
    await poll()
    expect(reader.jobs).toEqual([])
    await rm(path)
    await rename(path + '-别处', path)
  }
  expect(floatSupported(home)).toBe(true)
})

it('活写明在哪个项目，工作树算所属的项目；老记录没写就不写', () => {
  expect(['/a/小铺', '/a/小铺/.burn-wt/x', '/a/小铺/.claude/worktrees/x/src', '/u/committee/1f/work', undefined].map(whereOf)).toEqual(
    [{ project: '小铺', tree: '' }, { project: '小铺', tree: 'x' }, { project: '小铺', tree: 'x' }, { project: '立项评估', tree: '' }, { project: '', tree: '' }])
  const job = { helper: 'codex' as const, title: '代码审查', project: 'A&B', tree: 'x', startedAt: 0 }
  const open = () => {}, labels = (jobs: typeof job[]) => jobRows(jobs, 0, open).map(row => row.label)
  // 没有 enabled: false，系统才画成深色字。
  expect(jobRows([job], 180_000, open)).toEqual([{ label: '代码审查 · A&&B · 3 分钟', click: open }])
  expect(labels([job, { ...job, tree: 'y' }, { ...job, project: '' }])).toEqual(['代码审查 · A&&B · x · 刚开始', '代码审查 · A&&B · y · 刚开始', '代码审查 · 刚开始'])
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
