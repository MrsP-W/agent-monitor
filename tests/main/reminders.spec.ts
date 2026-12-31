import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ProjectStore } from '../../src/main/project-store.ts'
import { Reminders, type Notice, type Waiting } from '../../src/main/reminders.ts'
import { removedKeys } from '../../src/main/write-gate.ts'

let root: string, now: number, on: boolean, front: boolean, shown: (Notice & { at: string })[], reminders: Reminders
const clock = (at: number) => { const time = new Date(at); return `${time.getDate()}日${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` }
/** 一月五日起的第几天、几点几分，都是本机时间。 */
const time = (hour: number, minute = 0, day = 0) => new Date(2026, 0, 5 + day, hour, minute).getTime()
const open = () => { reminders = new Reminders({ store: new ProjectStore(root), now: () => now, on: () => on, front: () => front, show: notice => { shown.push({ ...notice, at: clock(now) }) } }) }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'reminders-')); on = true; front = false; shown = []; open() })
afterEach(async () => { await chmod(root, 0o700); await rm(root, { recursive: true, force: true }) })

const wait = (id: string, more: Partial<Waiting> = {}): Waiting => ({ id, key: `dir:/${id}`, title: `${id}：等你拍板`, body: `${id} 用哪种颜色？`, ...more })
/** 从一个时间走到另一个时间，每分钟看一遍，两头都算。list 是那一刻还没定的事。 */
async function walk(from: number, to: number, list: (at: number) => Waiting[], each?: (at: number) => void) {
  for (now = from; now <= to; now += 60_000) { each?.(now); expect(await reminders.tick(list(now))).toBeUndefined() }
}
const times = () => shown.map(item => item.at)

it('走一整天：出现时一次，1 小时后一次，之后每 4 小时一次，夜里不弹，早上 8 点补上', async () => {
  await walk(time(8, 30), time(16, 30, 1), at => at >= time(9) ? [wait('书架')] : [])
  // 22 点那次到了夜里，攒到早上 8 点；从 8 点起再数 4 小时。
  expect(times()).toEqual(['5日09:00', '5日10:00', '5日14:00', '5日18:00', '6日08:00', '6日12:00', '6日16:00'])
  expect(shown[0]).toEqual({ title: '书架：等你拍板', body: '书架 用哪种颜色？', key: 'dir:/书架', at: '5日09:00' })
})

it('只留在名单里的不弹提醒，也不算进件数', async () => {
  await walk(time(9), time(15), () => [wait('甲', { quiet: true })])
  expect(shown).toEqual([])
  await walk(time(15, 1), time(15, 1), () => [wait('甲', { quiet: true }), wait('乙')])
  expect(shown).toMatchObject([{ title: '乙：等你拍板' }])
})

it('晚上 10 点到早上 8 点一条都不弹，攒到 8 点合成一条，点开到最早的那件', async () => {
  const born: [string, number][] = [['甲', time(21, 30)], ['乙', time(22)], ['丙', time(2, 0, 1)], ['丁', time(7, 59, 1)]]
  await walk(time(21), time(9, 30, 1), at => born.filter(([, since]) => at >= since).map(([id]) => wait(id)).reverse())
  expect(times()).toEqual(['5日21:30', '6日08:00', '6日09:00'])
  expect(shown[1]).toEqual({ title: '有 4 件事等你处理', body: '最早的一件 · 甲：等你拍板', key: 'dir:/甲', at: '6日08:00' })
  // 甲夜里那次算第二次，往后隔 4 小时；另外三件早上才第一次提醒，隔 1 小时。
  expect(shown[2]!.title).toBe('有 3 件事等你处理')
  expect(shown[2]!.key).toBe('dir:/乙')
})

it('晚上 9 点 59 分照常弹，10 点整就不弹了', async () => {
  await walk(time(21, 58), time(22, 5), at => [...at >= time(21, 59) ? [wait('甲')] : [], ...at >= time(22) ? [wait('乙')] : []])
  expect(times()).toEqual(['5日21:59'])
})

it('不在同一刻到时间的，各弹各的', async () => {
  await walk(time(9), time(11), at => [wait('甲'), ...at >= time(9, 30) ? [wait('乙')] : []])
  expect(shown.map(item => [item.at, item.key])).toEqual([['5日09:00', 'dir:/甲'], ['5日09:30', 'dir:/乙'], ['5日10:00', 'dir:/甲'], ['5日10:30', 'dir:/乙']])
})

it('取名单时项目还在、要弹时已经删了：不弹也不记，别的项目照常', async () => {
  now = time(9)
  removedKeys.add('dir:/甲')
  try {
    // 总指挥的提问，编号里只有消息编号，靠它是哪个群的认。
    await reminders.tick([wait('ask:dir:/甲:1'), { ...wait('ask:消息'), key: 'dir:/甲' }, wait('ask:dir:/乙:1')])
  } finally { removedKeys.clear() }
  expect(shown.map(item => item.title)).toEqual(['ask:dir:/乙:1：等你拍板'])
  expect(Object.keys(JSON.parse(await readFile(join(root, 'reminders.json'), 'utf8')).items)).toEqual(['ask:dir:/乙:1'])
})

it('窗口就在眼前时不弹，时间照算', async () => {
  await walk(time(9), time(15), () => [wait('甲')], at => { front = at < time(10, 30) })
  // 9 点、10 点两次都当着面，下一次是再过 4 小时。
  expect(times()).toEqual(['5日14:00'])
})

it('处理后立刻不再提；同一处又来了新的，从头算', async () => {
  await walk(time(9), time(12), at => at < time(9, 30) || at >= time(11) ? [wait('甲')] : [])
  expect(times()).toEqual(['5日09:00', '5日11:00', '5日12:00'])
  await reminders.tick([])
  expect(JSON.parse(await readFile(join(root, 'reminders.json'), 'utf8'))).toEqual({ version: 1, items: {} })
})

it('中间有一次没读全：没报上来的次数留着，报上来的照常提醒', async () => {
  await walk(time(9), time(9, 30), () => [wait('甲')])
  now = time(9, 31)
  expect(await reminders.tick([wait('乙')], false)).toBeUndefined()
  await walk(time(9, 32), time(11), () => [wait('甲'), wait('乙')])
  expect(shown.map(item => [item.at, item.key])).toEqual([['5日09:00', 'dir:/甲'], ['5日09:31', 'dir:/乙'], ['5日10:00', 'dir:/甲'], ['5日10:31', 'dir:/乙']])
})

it('群那边一直没读全，立项停下、点了继续、又停下的照样马上再弹', async () => {
  const stuck = wait('case:1:2')
  for (now = time(9); now <= time(10, 15); now += 60_000) await reminders.tick(now < time(9, 5) || now >= time(9, 15) ? [stuck] : [], false)
  expect(times()).toEqual(['5日09:00', '5日09:15', '5日10:15'])
})

it('一个项目没读成：只留住它的次数，别的项目处理过又冒出来的马上再弹', async () => {
  const away = wait('head:dir:/甲:review:0'), other = wait('head:dir:/乙:review:0')
  now = time(9)
  await reminders.tick([away])
  for (const rows of [[other], [], [other]]) { now += 60_000; await reminders.tick(rows, false, ['head:dir:/甲:']) }
  now += 60_000
  await reminders.tick([away, other])
  expect(shown.map(item => [item.at, item.key])).toEqual([['5日09:00', 'dir:/head:dir:/甲:review:0'], ['5日09:01', 'dir:/head:dir:/乙:review:0'], ['5日09:03', 'dir:/head:dir:/乙:review:0']])
})

it('重启不从头来：每一分钟都重开一次，弹的次数和时间一样', async () => {
  await walk(time(8, 30), time(12, 30, 1), at => at >= time(9) ? [wait('甲')] : [], open)
  expect(times()).toEqual(['5日09:00', '5日10:00', '5日14:00', '5日18:00', '6日08:00', '6日12:00'])
})

it('没开着的那段不补弹，打开后按现在算一次', async () => {
  await walk(time(9), time(10), () => [wait('甲')])
  open()
  await walk(time(20), time(21, 59), () => [wait('甲')])
  expect(times()).toEqual(['5日09:00', '5日10:00', '5日20:00'])
})

it('改好了等你看的只提一次，夜里出现的也攒到早上', async () => {
  await walk(time(9), time(23), at => [wait('改好了', { once: true }), ...at >= time(22, 30) ? [wait('又改好一件', { once: true })] : []])
  await walk(time(23, 1), time(20, 0, 1), () => [wait('改好了', { once: true }), wait('又改好一件', { once: true })])
  expect(shown.map(item => [item.at, item.key])).toEqual([['5日09:00', 'dir:/改好了'], ['6日08:00', 'dir:/又改好一件']])
})

it('关掉「等你确认时提醒」一条都不弹；再打开，还没定的合成一条', async () => {
  on = false
  await walk(time(9), time(20), () => [wait('甲'), wait('乙')])
  expect(shown).toEqual([])
  on = true
  await walk(time(20, 1), time(20, 30), () => [wait('甲'), wait('乙')])
  expect(shown.map(item => [item.at, item.title])).toEqual([['5日20:01', '有 2 件事等你处理']])
})

it('多件同时到期时按实际开始等待时间 at 最早的排第一，时间不明的排最后', async () => {
  now = time(9)
  await reminders.tick([
    wait('未知时间'),
    wait('较晚开始', { at: time(8, 50) }),
    wait('最早开始', { at: time(8, 10) }),
  ])
  expect(shown).toEqual([{
    title: '有 3 件事等你处理',
    body: '最早的一件 · 最早开始：等你拍板',
    key: 'dir:/最早开始',
    at: '5日09:00',
  }])
})

it('同时叫两遍也只弹一次', async () => {
  now = time(9)
  await Promise.all([reminders.tick([wait('甲')]), reminders.tick([wait('甲')])])
  expect(times()).toEqual(['5日09:00'])
})

it('提醒记录坏了就不弹，说清是哪份，原文件不动', async () => {
  now = time(9)
  await writeFile(join(root, 'reminders.json'), '{')
  expect(await reminders.tick([wait('甲')])).toMatchObject({ state: 'broken', id: 'reminders.json' })
  expect(shown).toEqual([])
  expect(await readFile(join(root, 'reminders.json'), 'utf8')).toBe('{')
})

it('次数没存上就先不弹，免得每分钟弹一次；能存了再弹', async () => {
  now = time(9)
  await chmod(root, 0o500)
  await expect(reminders.tick([wait('甲')])).rejects.toThrow()
  expect(shown).toEqual([])
  await chmod(root, 0o700)
  await reminders.tick([wait('甲')])
  expect(times()).toEqual(['5日09:00'])
})
