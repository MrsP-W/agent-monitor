import { execFile, execFileSync } from 'node:child_process'
import { constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { validBook, validSchedule } from '../../src/main/record-quiet.ts'
import { Committee, validCase } from '../../src/main/committee.ts'
import { draftId, letterId } from '../../src/main/draft-store.ts'
import { groupId, ProjectStore } from '../../src/main/project-store.ts'
import { Book, thread } from '../../src/main/rooms/store.ts'
import { RecordBackup } from '../../src/main/record-backup.ts'
import { WriteGate } from '../../src/main/write-gate.ts'
import { automation, committeeCase, key, message, standard, thing } from './record-fixture.ts'

/** left 是还能动几次硬盘。用完以后：off 是断电，从此什么都做不了；once 是只有那一次没成；full 是磁盘满，写不进、但能改名和删。 */
const disk = vi.hoisted(() => ({ left: Infinity, mode: 'off' as 'off' | 'once' | 'full', used: 0,
  touch(writes: boolean) {
    this.used++
    if (this.mode === 'full' && !writes) return
    if (--this.left > 0) return
    if (this.mode === 'once') this.left = Infinity
    throw Object.assign(new Error('动不了硬盘'), { code: this.mode === 'full' ? 'ENOSPC' : 'EIO' })
  } }))
vi.mock('node:fs/promises', async load => {
  const real = await load<typeof fs>()
  const wrap = <A extends unknown[], R>(run: (...args: A) => Promise<R>, writes = false) => async (...args: A) => { disk.touch(writes); return run(...args) }
  const wrapped = { ...real, mkdir: wrap(real.mkdir as never, true), writeFile: wrap(real.writeFile as never, true), rename: wrap(real.rename), rm: wrap(real.rm), truncate: wrap(real.truncate), open: wrap(real.open as never) }
  return { ...wrapped, default: wrapped }
})

const start = +new Date(2026, 0, 5, 9, 0), day = 86_400_000, hash = groupId(key), sha = 'a'.repeat(40)
const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE, preserveTimestamps: true })
/** 群里说话框没发的那一份。 */
const draftFile = draftId(`say:${key}`), draft = (text: string) => ({ version: 1, place: `say:${key}`, value: { root: key, text, files: [] } })
const old = committeeCase('started'), later = committeeCase('started')
Object.assign(later.approved!, { name: '花店', dir: '/shop/花店' })
let root: string, copies: string, now: number, gate: WriteGate
beforeEach(async () => {
  disk.left = Infinity; disk.mode = 'off'
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'record-backup-')))
  root = join(base, 'data'); copies = join(base, 'copies'); now = start; gate = new WriteGate()
  await fs.mkdir(root)
})
afterEach(async () => { disk.left = Infinity; await fs.rm(dirname(root), { recursive: true, force: true }) })

/** 和 main.ts 传的是同一份：应用里平时读它们用的就是这几个。 */
const rules = { acceptance: validBook, automations: validSchedule, committee: validCase }
/** 每次都新开一个，相当于重新打开监控台。 */
const open = (app = '6.0.0', to = root) => new RecordBackup({ root: to, copies, app, now: () => now, still: work => gate.still(work), rules,
  async clone(from, target) {
    // 断在复制中间时，留下复制了一半的样子。
    try { disk.touch(true) } catch (error) {
      if (statSync(from).isDirectory()) { mkdirSync(target); writeFileSync(join(target, '半个'), '') }
      throw error
    }
    copy(from, target)
  } })
async function put(id: string, value: unknown, to = root) {
  const path = join(to, id)
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await fs.writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
}
const read = (id: string) => JSON.parse(readFileSync(join(root, id), 'utf8'))
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
/** 除了备份和恢复的安排，数据目录里现在的每一份。 */
function all(dir = root, id = ''): Record<string, string> {
  return Object.fromEntries(readdirSync(join(dir, id), { withFileTypes: true }).flatMap(item => {
    const next = id ? `${id}/${item.name}` : item.name
    // 断电时整份替换剩下的临时文件谁也不会读。
    if (next === 'backups' || next === 'restore-request.json' || /\.[0-9a-f]{12}\.tmp$/u.test(next)) return []
    return item.isDirectory() ? Object.entries(all(dir, next)) : [[next, readFileSync(join(dir, next), 'utf8')]]
  }))
}
const names = () => existsSync(join(root, 'backups')) ? readdirSync(join(root, 'backups')).sort() : []
const settings = (day: number) => ({ version: 1, limits: { day } })
const releases = (...ids: string[]) => ({ version: 1, releases: ids.map(id => ({ id, kind: 'release', sha, version: 1, head: sha, digest: 'b'.repeat(64), agreedAt: 1, state: 'live' })) })

/** 昨天的样子：一个群、两件事、一个立项。 */
async function yesterday() {
  await put('groups/groups.json', { [key]: { dir: '/shop', added: '书店', session: 's', models: {}, interrupted: { at: 1, runs: [] } }, 'thing:1': { dir: join(copies, '1/shop'), thing: thing({ title: '加搜索', copy: join(copies, '1/shop') }) } })
  await put(`groups/${hash}.jsonl`, lines(message('m1', '做搜索'), message('m2', '做完了', 'claude', 'summary')))
  await put(`groups/${hash}.acceptance.json`, { m1: standard([{ id: '1', text: '能搜', state: 'checking' }]) })
  await put('groups/automations.json', [automation({ id: 'r1' })])
  await put(`groups/files/${hash}/f1/图.png`, '图')
  await put(`committee/${old.id}/case.json`, old)
  await put(`projects/${hash}/settings.json`, settings(5))
  await put(`projects/${hash}/releases.json`, releases('r1'))
  await put(draftFile, draft('昨天写的'))
}
/** 后来又做了一天。 */
async function today() {
  await put('groups/groups.json', { ...read('groups/groups.json'), 'thing:2': { dir: join(copies, '2/shop'), thing: thing({ title: '加下单', copy: join(copies, '2/shop') }) },
    'dir:/new': { dir: '/new', added: '新店', models: {} }, 'thing:3': { dir: join(copies, '3/new'), thing: thing({ parent: 'dir:/new', title: '开张', root: '/new', copy: join(copies, '3/new') }) } })
  await fs.appendFile(join(root, `groups/${hash}.jsonl`), lines(message('m3', '做下单')))
  await put(`committee/${later.id}/case.json`, later)
  await put(`projects/${hash}/releases.json`, releases('r1', 'r2'))
  await put(draftFile, draft('今天写的'))
  await put('reminders.json', { version: 1, items: {} })
  for (const [short, name, project] of [['2', 'shop', '/shop'], ['3', 'new', '/new'], ['4', 'shop', '/shop']]) {
    await fs.mkdir(join(copies, short!, name!), { recursive: true })
    await fs.writeFile(join(copies, short!, name!, '.git'), `gitdir: ${project}/.git/worktrees/${name}${short}\n`)
  }
}
async function saved() { await yesterday(); expect(await open().beforeStart()).toEqual({ backup: { state: 'ok' } }); return (await open().list()).items[0]!.id }

it('第一次打开先存一份升级前的，之后每天一份，版本变了再存升级前的', async () => {
  const first = open()
  // 新装的，还没有任何记录。
  expect(await first.beforeStart()).toEqual({})
  expect(first.upgradeSaved).toBe(true)
  await yesterday()
  await open().beforeStart()
  expect(names()).toEqual(['2026-01-05-090000000-upgrade'])
  const app = open()
  expect(await app.beforeStart()).toEqual({ backup: { state: 'ok' } })
  expect(await app.daily()).toBeUndefined()
  now += day
  expect(await app.daily()).toEqual({ state: 'ok' })
  now += 5
  expect(await app.byHand()).toEqual({ state: 'ok' })
  now += 5
  await open('6.1.0').beforeStart()
  expect((await app.list()).items).toEqual([['upgrade', day + 10], ['hand', day + 5], ['day', day], ['upgrade', 0], ['day', 0]].map(([kind, after]) => ({ id: expect.stringMatching(new RegExp(`-${kind}$`, 'u')), kind, at: start + (after as number) })))
  const copy = join(root, 'backups/2026-01-05-090000000-day')
  expect(all(copy)).toMatchObject(all())
  const manifest = JSON.parse(readFileSync(join(copy, 'manifest.json'), 'utf8'))
  expect(Object.keys(manifest.files).sort()).toEqual(Object.keys(all()).sort())
  for (const path of ['backups', 'backups/2026-01-05-090000000-day']) expect(statSync(join(root, path)).mode & 0o777).toBe(0o700)
  expect(statSync(join(copy, 'manifest.json')).mode & 0o777).toBe(0o600)
})

it('每种各留最近几份，新的没做成不清旧的', async () => {
  await yesterday()
  const app = open()
  await app.beforeStart()
  for (let n = 0; n < 16; n++) { now += day; await app.daily(); await app.byHand() }
  const count = (kind: string) => names().filter(name => name.endsWith(kind)).length
  expect([count('day'), count('hand'), count('upgrade')]).toEqual([14, 3, 1])
  const before = names()
  now += day
  disk.mode = 'full'; disk.left = 1
  expect(await app.daily()).toEqual({ state: 'failed', why: '磁盘满了', tell: true })
  // 一天只提醒一次，设置里一直看得到。
  expect(await app.daily()).toEqual({ state: 'failed', why: '磁盘满了', tell: false })
  expect(names().filter(name => !name.endsWith('.partial'))).toEqual(before)
  expect((await app.list()).failed).toBe('磁盘满了')
  disk.left = Infinity
  expect(await app.daily()).toEqual({ state: 'ok' })
  expect(await app.list()).not.toHaveProperty('failed')
  expect(names().some(name => name.endsWith('.partial'))).toBe(false)
})

it('上次留下的半份里有只读的文件夹也收得掉；收不掉的放着，今天的照样做成', async () => {
  await yesterday()
  const app = open(), half = join(root, 'backups/2026-01-01-000000000-day.partial'), locked = join(half, 'projects/锁')
  await app.beforeStart()
  const leave = async () => { await fs.mkdir(locked, { recursive: true }); await fs.writeFile(join(locked, '文件'), ''); await fs.chmod(locked, 0o500) }
  await leave()
  now += day
  expect(await app.daily()).toEqual({ state: 'ok' })
  expect(existsSync(half)).toBe(false)
  await leave()
  now += day
  // 建备份文件夹是第一次动硬盘，收这一份是第二次。
  disk.mode = 'once'; disk.left = 2
  expect(await app.daily()).toEqual({ state: 'ok' })
  expect(existsSync(half)).toBe(true)
  await fs.chmod(locked, 0o700)
})

it.skipIf(process.platform !== 'darwin')('用系统的克隆复制，权限和时间都照原样', async () => {
  await yesterday()
  const run = promisify(execFile), app = new RecordBackup({ root, copies, app: '6.0.0', now: () => now, still: work => work(), rules, clone: (from, to) => run('/bin/cp', ['-cRp', from, to]) })
  expect(await app.beforeStart()).toEqual({ backup: { state: 'ok' } })
  const dir = join(root, 'backups', names()[0]!)
  expect(all(dir)).toMatchObject(all())
  for (const id of Object.keys(all())) expect([statSync(join(dir, id)).mode, statSync(join(dir, id)).mtimeMs]).toEqual([statSync(join(root, id)).mode, statSync(join(root, id)).mtimeMs])
})

it('复制命令自己报的磁盘满也认得', async () => {
  await yesterday()
  const app = new RecordBackup({ root, copies, app: '6.0.0', now: () => now, still: work => work(), rules, clone: async () => { throw new Error('Command failed: cp\ncp: x: No space left on device') } })
  expect(await app.beforeStart()).toEqual({ backup: { state: 'failed', why: '磁盘满了', tell: true } })
  expect(app.upgradeSaved).toBe(false)
  expect(names()).toEqual([])
})

it.skipIf(process.platform !== 'darwin')('升级前那份没做成时，他自己点「现在备份」补的就是那一份', async () => {
  await yesterday()
  let full = true
  const run = promisify(execFile), app = new RecordBackup({ root, copies, app: '6.0.0', now: () => now, still: work => work(), rules,
    clone: async (from, to) => { if (full) throw new Error('No space left on device'); return run('/bin/cp', ['-cRp', from, to]) } })
  await app.beforeStart()
  full = false
  expect([await app.byHand(), app.upgradeSaved]).toEqual([{ state: 'ok' }, true])
  now += 1000
  await app.byHand()
  expect(names().map(name => name.split('-').at(-1))).toEqual(['upgrade', 'hand'])
})

it('备份做到哪一步断掉，都不会留下看着完整、其实不能用的', async () => {
  await yesterday()
  await open().beforeStart()
  now += day
  let done = false, steps = 0
  for (; !done; steps++) {
    disk.left = steps + 1
    done = (await open().beforeStart()).backup?.state === 'ok' && disk.left > 0
    disk.left = Infinity
    expect((await open().list()).items.filter(item => item.bad)).toEqual([])
    if (!done) await Promise.all(names().filter(name => name.endsWith('day')).map(name => fs.rm(join(root, 'backups', name), { recursive: true })))
  }
  expect(steps).toBeGreaterThan(8)
  expect(names().map(name => name.split('-').at(-1))).toEqual(['upgrade', 'day'])
})

it('对话最后一行没写完的裁掉半行，只差换行的留着；中间的坏行不算整份坏了', async () => {
  await yesterday()
  const half = `groups/${hash}.jsonl`, whole = `groups/${groupId('thing:1')}.jsonl`, row = JSON.stringify(message('m1', '第一句'))
  await put(half, `${row}\n坏行\n${JSON.stringify(message('m2', '没写完')).slice(0, -9)}`)
  await put(whole, `${row}\n${row}`)
  await put(`groups/${hash}.roles.json.lock`, '123\n')
  await put(`groups/${hash}.lent-roles.json`, '{}')
  const before = all()
  expect(await open().beforeStart()).toEqual({ backup: { state: 'ok' } })
  const copy = join(root, 'backups', names()[0]!)
  expect(readFileSync(join(copy, half), 'utf8')).toBe(`${row}\n坏行\n`)
  expect(readFileSync(join(copy, whole), 'utf8')).toBe(`${row}\n${row}`)
  // 当时正拿着的锁、直接派活单用的那份分工不跟着存。
  expect(readdirSync(join(copy, 'groups')).filter(name => /\.lock$|\.lent-roles\.json$/u.test(name))).toEqual([])
  expect(all()).toEqual(before)
  expect((await open().list()).items[0]).not.toHaveProperty('bad')
})

it.each([
  ['群的登记', 'groups/groups.json', '{'], ['「书店」的验收标准', `groups/${hash}.acceptance.json`, '[]'], ['自动开工的安排', 'groups/automations.json', '{}'],
  ['一份立项书', `committee/${old.id}/case.json`, { ...old, idea: '' }], ['「书店」的上线交付记录', `projects/${hash}/releases.json`, { version: 2, releases: [] }],
  ['巡检记录', `projects/${groupId('别的')}/patrol.json`, { version: 2 }], ['提醒记录', 'reminders.json', { version: 1 }], ['没发的草稿', draftFile, { version: 2 }], ['一句没送到的话', letterId(old.id), ''],
])('%s读不出来：别的照样备份好，记下并说清坏的是哪份', async (what, id, value) => {
  await yesterday()
  await put(id, value)
  const before = all(), app = open()
  expect(await app.beforeStart()).toEqual({ backup: { state: 'ok', broken: [what], tell: true } })
  expect(app.upgradeSaved).toBe(true)
  // 一天只提醒一次；第二天还坏着，照样备份、再说一次。
  expect(await app.daily()).toEqual({ state: 'ok', broken: [what], tell: false })
  now += day
  expect(await app.daily()).toEqual({ state: 'ok', broken: [what], tell: true })
  expect(names()).toHaveLength(3)
  expect(all()).toEqual(before)
  const [newest] = (await app.list()).items, manifest = JSON.parse(readFileSync(join(root, 'backups', newest!.id, 'manifest.json'), 'utf8'))
  expect(manifest.broken).toEqual([id])
  // 坏的那份取不回来，别的都能。登记坏了的，整份也不能用，列表里就要看得出来。
  expect(await app.request(newest!.id, id)).toMatchObject({ state: 'failed' })
  const index = id === 'groups/groups.json'
  expect(newest!.bad).toBe(index ? '里面群的登记读不出来' : undefined)
  expect((await app.request(newest!.id)).state).toBe(index ? 'failed' : 'ok')
})

it('一份记录坏了很多天，存着它最后一份好的那次备份不会被清掉', async () => {
  await yesterday()
  const app = open(), id = `committee/${later.id}/case.json`
  await app.beforeStart()
  await put(id, later)
  now += day
  const good = now
  await app.daily()
  await put(id, '')
  const newest = vi.spyOn(app, 'newest')
  for (let n = 0; n < 16; n++) { now += day; await app.daily() }
  // 立项书坏了不妨碍整包恢复，只查这一份。
  expect(newest.mock.calls.every(([only]) => only === id)).toBe(true)
  expect(await app.newest(id)).toMatchObject({ at: good })
  expect(names().filter(name => name.endsWith('day'))).toHaveLength(15)
  // 修好以后，它又和别的一样到时候就清。
  await put(id, later)
  now += day
  newest.mockClear()
  await app.daily()
  expect(newest).not.toHaveBeenCalled()
  expect(names().filter(name => name.endsWith('day'))).toHaveLength(14)
})

it.each(['day', 'hand', 'upgrade', 'before'])('%s 轮换时两群交替损坏，保留能整包恢复和能单独恢复乙群的两份', async kind => {
  const app = open(), limit = kind === 'day' ? 14 : 3
  // 先存好升级前和当天的备份，两份都不能整包恢复。之后只取回自动开工安排来触发恢复前备份。
  await put('groups/groups.json', '{')
  await put('groups/automations.json', [])
  await app.beforeStart()
  const source = names()[0]!
  await app.daily()
  await put('groups/groups.json', {})
  const room = (name: string, key: string) => Book.create(join(root, 'rooms'), {
    key, name, dir: root, members: [{ name: '审查', kind: 'review', agent: 'codex' }],
    reply: { mode: 'mentions' }, access: 'ask', phone: false, threads: [thread(now)],
  })
  const a = room('甲', 'a'.repeat(36)), b = room('乙', 'b'.repeat(36))
  const file = (book: Book) => `rooms/${book.room.key}/room.json`
  const rotate = async (n: number) => {
    now += kind === 'day' ? day : 1000
    if (kind === 'before') {
      expect(await app.request(source, 'groups/automations.json')).toEqual({ state: 'ok' })
      expect((await app.beforeStart()).restore?.state).toBe('ok')
    } else {
      const result = kind === 'day' ? await app.daily() : kind === 'hand' ? await app.byHand() : await open(`6.0.${n}`).daily()
      expect(result?.state).toBe('ok')
    }
    return names().filter(name => name.endsWith('-' + kind))
  }
  await a.save()
  await b.save()
  const goodA = read(file(a)), goodB = read(file(b))
  const whole = (await rotate(1)).at(-1)!
  await put(file(a), '{')
  const single = (await rotate(2)).at(-1)!
  await put(file(a), goodA)
  await put(file(b), '{')
  for (let n = 3; n <= limit + 3; n++) {
    const kept = await rotate(n)
    if (n <= limit) continue
    expect(kept, `第 ${n} 次`).toContain(whole)
    expect(await app.request(whole)).toEqual({ state: 'ok' })
    expect((await app.newest(file(b)))?.id).toBe(single)
  }
  await put(file(b), goodB)
  const kept = await rotate(limit + 4)
  expect(kept).toHaveLength(limit)
  expect(kept).not.toContain(whole)
  expect(kept).not.toContain(single)
})

it.each([true, false])('手动轮换时跨种类核对更近的每日备份，内容校验通过才清掉旧的整包备份（通过 %s）', async intact => {
  const app = open()
  await put('groups/groups.json', {})
  await put('groups/备注.txt', '甲')
  await app.beforeStart()
  now += 1000
  await app.byHand()
  const whole = names().at(-1)!
  now += day
  await app.daily()
  const daily = names().at(-1)!
  if (!intact) await put(`backups/${daily}/groups/备注.txt`, '乙')
  await put('groups/groups.json', '{')
  for (let n = 0; n < 3; n++) { now += 1000; expect((await app.byHand()).state).toBe('ok') }
  expect(names().includes(whole)).toBe(!intact)
  expect(await app.request(intact ? daily : whole)).toEqual({ state: 'ok' })
})

it('备份的时间是开始复制的那一刻，不是核对完的时间', async () => {
  await yesterday()
  const app = new RecordBackup({ root, copies, app: '6.0.0', now: () => now, rules, async still(work) { now += 5; return work() }, async clone(from, to) { now += 1000; copy(from, to) } })
  await app.beforeStart()
  expect((await app.list()).items[0]!.at).toBe(start + 5)
})

it('一直开着时，等正在写的写完再复制，后来的写等复制完', async () => {
  await yesterday()
  const order: string[] = []
  let release!: () => void
  const writing = gate.write(async () => { await new Promise<void>(resolve => { release = resolve }); await put(draftFile, draft('刚写完的')); order.push('先写的') })
  const backup = open().byHand().then(result => { order.push('备份'); return result })
  await vi.waitFor(() => expect((gate as unknown as { held: unknown }).held).toBeTruthy())
  const next = gate.write(async () => { order.push('后写的'); await put(draftFile, draft('后来的')) })
  release()
  await Promise.all([writing, next])
  expect(await backup).toEqual({ state: 'ok' })
  expect(order.slice(0, 2)).toEqual(['先写的', '后写的'])
  expect(readFileSync(join(root, 'backups', names()[0]!, draftFile), 'utf8')).toContain('刚写完的')
  // 复制没成，写入也要放开。
  await expect(gate.still(async () => { throw new Error('没成') })).rejects.toThrow('没成')
  expect(await gate.write(async () => 1)).toBe(1)
})

it('恢复到昨天：只有立项回去，群、提醒、线上记录和草稿一份不动，那时没有的项目列出来', async () => {
  const id = await saved()
  await fs.mkdir(join(copies, '1/shop'), { recursive: true })
  now += day
  await today()
  await put('phone-orders.json', { receipts: ['已经收过'] })
  await fs.rm(join(copies, '1'), { recursive: true })
  const current = all(), app = open()
  expect(await app.request(id)).toEqual({ state: 'ok' })
  expect(all()).toEqual(current)
  const next = open()
  expect(await next.beforeStart()).toEqual({ restore: { state: 'ok', to: start }, backup: { state: 'ok' } })
  const untouched = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([file]) => /^(?:groups|rooms|projects|drafts|reminders)/u.test(file)))
  expect(untouched(all())).toEqual(untouched(current))
  expect(read(`committee/${old.id}/case.json`).approved).toEqual(old.approved)
  expect(existsSync(join(root, `committee/${later.id}`))).toBe(false)
  expect(read('phone-orders.json')).toEqual({ receipts: ['已经收过'] })
  // 换下来的那份另外存好了，能再换回去。
  const before = (await next.list()).items.find(item => item.kind === 'before')!
  expect(before).not.toHaveProperty('bad')
  const copy = all(join(root, 'backups', before.id))
  expect(copy).not.toHaveProperty(['phone-orders.json'])
  expect(copy).toMatchObject(Object.fromEntries(Object.entries(current).filter(([file]) => file !== 'phone-orders.json')))
  expect(await next.elsewhere()).toEqual([`${later.approved!.name}：那时还没有这个项目，现在看不到它了；项目文件夹也不在了`])
  expect(await next.skipped()).toEqual([])
  expect(readdirSync(copies).sort()).toEqual(['2', '3', '4'])
  expect(names()).not.toContain('restoring')
  // 再开一次什么都不换。
  const settled = all()
  expect(await open().beforeStart()).toEqual({})
  expect(all()).toEqual(settled)
  expect(validCase(read(`committee/${old.id}/case.json`), old.id)).toBe(true)
  now += 1000
  expect(await open().request(before.id)).toEqual({ state: 'ok' })
  await open().beforeStart()
  expect(existsSync(join(root, `committee/${later.id}`))).toBe(true)
})

it.each([
  ['groups/groups.json', '{', [key, 'thing:1']], [`groups/${hash}.acceptance.json`, '{', ['m1']], [`committee/${old.id}/case.json`, '', undefined],
  [`projects/${hash}/releases.json`, { version: 2 }, ['version', 'releases']], [draftFile, '', ['version', 'place', 'value']],
])('只取回 %s 这一份：别的都不动，坏的那份另外存好', async (id, bad, keys) => {
  const backup = await saved()
  now += day
  await today()
  await put(id, bad)
  const before = all(), app = open()
  expect(await app.newest(id)).toEqual({ id: backup, at: start })
  expect(await app.request(backup, id)).toEqual({ state: 'ok' })
  expect((await open().beforeStart()).restore).toEqual({ state: 'ok', to: start })
  const after = all(), changed = Object.keys({ ...before, ...after }).filter(name => before[name] !== after[name])
  expect(changed.sort()).toEqual(id === 'groups/groups.json' ? [id, id + '.bak', 'restored.json'] : [id])
  if (keys) expect(Object.keys(read(id))).toEqual(keys)
  const kept = (await open().list()).items.find(item => item.kind === 'before')!
  expect(readFileSync(join(root, 'backups', kept.id, id), 'utf8')).toBe(before[id])
  // 坏的那份也在里面：再要取回时跳过它，想整份退回去也不受它影响。
  expect(await open().request(kept.id, id)).toMatchObject({ state: 'failed', why: expect.stringMatching(/读不出来。$/u) })
  expect((await open().newest(id))!.id).not.toBe(kept.id)
  if (id !== 'groups/groups.json') expect(await open().request(kept.id)).toEqual({ state: 'ok' })
})

it('后来新建的项目恢复后都列出来，旧群不列', async () => {
  await yesterday()
  const lost = join(copies, '7/old')
  // 所属的群不在登记里；还有一个是早就不显示的旧群。
  await put('groups/groups.json', { ...read('groups/groups.json'), 'dir:/hidden': { dir: '/hidden', added: '旧群' },
    'thing:7': { dir: lost, thing: thing({ parent: 'dir:/old', title: '改首页', root: '/old', copy: lost }) }, 'thing:8': { dir: join(copies, '8/hidden'), thing: thing({ parent: 'dir:/hidden', title: '换颜色', root: '/hidden', copy: join(copies, '8/hidden') }) } })
  await open().beforeStart()
  const { id } = (await open().list()).items[0]!, projects = dirname(root)
  now += day
  const added = (name: string) => ({ dir: join(projects, name), added: name, models: {} })
  await put('groups/groups.json', { ...read('groups/groups.json'), 'dir:a': added('新店'), 'dir:b': added('删掉的'), 'dir:c': { dir: '/c', added: '不显示的' } })
  // 只在立项里有的也要列出，与旧登记同目录的不重复列。
  const approved = (name: string, stage: 'started' | 'building') => { const item = committeeCase('started'); return { ...item, stage, approved: { ...item.approved, name, dir: join(projects, name) } } }
  for (const item of [approved('书摊', 'building'), approved('新店', 'started'), approved('仓库', 'started')]) await put(`committee/${item.id}/case.json`, item)
  for (const name of ['新店', '书摊', '仓库']) await fs.mkdir(join(projects, name))
  await trial(async () => {
    await open().request(id)
    await open().beforeStart()
    expect((await open().elsewhere()).sort()).toEqual(['书摊', '仓库', '新店'].map(name => `${name}：那时还没有这个项目，现在看不到它了；项目文件夹还在`).sort())
  })
  // 只取回登记时，立项还是现在的，没有变少。
  await open().request(id, 'groups/groups.json')
  await open().beforeStart()
  expect((await open().elsewhere()).filter(line => line.includes('这个项目')).map(line => line.split('：')[0]).sort()).toEqual(['删掉的'])
})

it('存的时候登记是坏的、旁边那份是好的：单独取回登记，拿到的是好的那份', async () => {
  await yesterday()
  const good = read('groups/groups.json'), id = 'groups/groups.json'
  await put(id + '.bak', good)
  await put(id, '{')
  const app = open()
  // 应用自己也会用旁边那份，所以不算坏。
  expect(await app.beforeStart()).toEqual({ backup: { state: 'ok' } })
  now += day
  await put(id + '.bak', '')
  const saved = await app.newest(id)
  expect(saved).toEqual({ id: expect.stringMatching(/-upgrade$/u), at: start })
  expect(await app.request(saved!.id, id)).toEqual({ state: 'ok' })
  expect((await open().beforeStart()).restore).toEqual({ state: 'ok', to: start })
  for (const name of [id, id + '.bak']) expect(Object.keys(read(name))).toEqual(Object.keys(good))
  // 旁边那份在备份里也变了，就不能再用。
  const copied = join(root, 'backups', saved!.id, id + '.bak')
  await fs.writeFile(copied, readFileSync(copied, 'utf8').replace('书店', '花店'))
  expect(await open().request(saved!.id, id)).toEqual({ state: 'failed', why: '这份备份不能用：里面的文件和当时存的不一样。' })
})

it('恢复以后，草稿和没送到的话带的附件还在', async () => {
  const id = await saved(), files = [`groups/files/${hash}/f2/新图.png`, `groups/files/${groupId('dir:/new')}/f3/合同.pdf`, 'committee/drafts/f4']
  now += day
  await today()
  for (const file of files) await put(file, file)
  await put(`groups/files/${hash}/f1/图.png`, '后来变了')
  await open().request(id)
  expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' })
  for (const file of files) expect(readFileSync(join(root, file), 'utf8')).toBe(file)
  expect(readFileSync(join(root, `groups/files/${hash}/f1/图.png`), 'utf8')).toBe('后来变了')
  expect(existsSync(join(root, `committee/${later.id}`))).toBe(false)
})

it('那天还没有立项：恢复后只留下附件，群不动', async () => {
  await put(draftFile, draft('写了一半'))
  await open().beforeStart()
  const { id } = (await open().list()).items[0]!
  now += day
  await yesterday()
  await put('committee/drafts/f4', '图')
  const groups = Object.keys(all()).filter(name => name.startsWith('groups/'))
  await open().request(id)
  expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' })
  expect(Object.keys(all()).filter(name => /^(?:groups|committee)\//u.test(name)).sort()).toEqual(['committee/drafts/f4', ...groups].sort())
})

it('拿最旧的一份「恢复前」来恢复：不会先把它当旧的清掉', async () => {
  const id = await saved()
  for (let n = 1; n <= 3; n++) { now += 1000; await put('committee/第几次.txt', String(n)); await open().request(id); await open().beforeStart() }
  const oldest = (await open().list()).items.filter(item => item.kind === 'before').at(-1)!.id
  now += 1000
  await open().request(oldest)
  expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' })
  expect(all()['committee/第几次.txt']).toBe('1')
  expect(names()).toContain(oldest)
})

it('记录里有只读的文件夹，连着恢复都成；「恢复前」那份刚存好就断掉，重开照样接着做完', async () => {
  await yesterday()
  const locked = `committee/${old.id}/work/锁`
  /** 测试里的复制不保留只读，所以每次都重新锁上。 */
  const lock = async (dir = root) => { await fs.mkdir(join(dir, locked), { recursive: true }); await fs.writeFile(join(dir, locked, '文件'), ''); await fs.chmod(join(dir, locked), 0o500) }
  await open().beforeStart()
  const id = names()[0]!, before = () => names().filter(name => name.endsWith('-before'))
  try {
    for (const time of [1, 2, 3]) {
      now += 1000
      await put('committee/第几次.txt', String(time))
      await lock()
      expect(await open().request(id)).toEqual({ state: 'ok' })
      if (time === 3) {
        const kept = before().length
        for (let step = 1; before().length === kept; step++) { disk.mode = 'off'; disk.left = step; await open().beforeStart(); disk.left = Infinity }
        await lock(join(root, 'backups', before().at(-1)!))
      }
      expect((await open().beforeStart()).restore, `第 ${time} 次`).toMatchObject({ state: 'ok' })
      expect(all()).not.toHaveProperty(['committee/第几次.txt'])
      expect(names().filter(name => name === 'restoring' || name.endsWith('.partial'))).toEqual([])
      expect(before()).toHaveLength(time)
    }
  } finally { execFileSync('chmod', ['-R', 'u+w', root]) }
})

it.skipIf(process.platform !== 'darwin')('上次恢复换下来的收不掉：挪开它照样恢复，下次备份时再收', async () => {
  const id = await saved(), stuck = join(root, 'backups/restoring/old/锁住的文件'), lock = (flag: string, ...paths: string[]) => execFileSync('chflags', [flag, ...paths])
  await fs.mkdir(dirname(stuck), { recursive: true })
  await fs.writeFile(stuck, '')
  lock('uchg', stuck)
  await open().request(id)
  expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' })
  const [left, ...more] = names().filter(name => name.endsWith('.partial'))
  expect([more, existsSync(join(root, 'backups/restoring'))]).toEqual([[], false])
  expect((await open().list()).items.every(item => !item.id.includes('partial'))).toBe(true)
  lock('nouchg', join(root, 'backups', left!, 'old/锁住的文件'))
  now += day
  expect(await open().byHand()).toEqual({ state: 'ok' })
  expect(names().filter(name => name.endsWith('.partial'))).toEqual([])
})

/** 从现在的样子复制一份出去试，互不影响。 */
async function trial(run: (dir: string) => Promise<void>) {
  const home = root, dir = join(dirname(root), 'trial')
  copy(home, dir)
  root = dir
  try { await run(dir) } finally { root = home; disk.left = Infinity; await fs.rm(dir, { recursive: true, force: true }) }
}

it.each([undefined, 'groups/groups.json', `projects/${hash}/releases.json`])('恢复（只取 %s）时每一步都断一次，重开后不是旧的就是新的', async only => {
  const id = await saved()
  now += day
  await today()
  await put(`groups/files/${hash}/f2/新图.png`, '新图')
  await open().request(id, only)
  const before = all()
  let after!: Record<string, string>, total = 0
  await trial(async () => { disk.used = 0; expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' }); total = disk.used; after = all() })
  expect(after).not.toEqual(before)
  expect(total).toBeGreaterThan(20)
  let kept = 0
  for (let step = 1; step <= total; step++) await trial(async () => {
    // 断一次，重开又断在同一步，第三次才顺利打开。
    for (let time = 0; time < 2; time++) { disk.mode = 'off'; disk.left = step; await open().beforeStart().catch(() => {}); disk.left = Infinity }
    const result = await open().beforeStart()
    expect(result.restore?.state, `第 ${step} 步`).not.toBe('stuck')
    expect(all(), `第 ${step} 步`).toEqual(after)
    expect(existsSync(join(root, 'restore-request.json'))).toBe(false)
    expect(names()).not.toContain('restoring')
    const items = (await open().list()).items
    expect(items.filter(item => item.bad)).toEqual([])
    expect(items.filter(item => item.kind === 'before')).toHaveLength(1)
    expect(all(join(root, 'backups', items.find(item => item.kind === 'before')!.id))).toMatchObject(before)
  })
  // 不断电，只是哪一步没成：当场退回原样，或者已经换好了；不会停在中间。
  for (const mode of ['once', 'full'] as const) for (let step = 1; step <= total; step++) await trial(async () => {
    disk.mode = mode; disk.left = step
    const { restore } = await open().beforeStart()
    disk.left = Infinity
    if (restore?.state === 'stuck') { await open().beforeStart(); expect(all(), `${mode} ${step}`).toEqual(after); return }
    if (restore?.state === 'failed') { kept++; expect(restore.why).toMatch(/^没有恢复：.+。记录还是原来的样子。$/u) }
    expect(all(), `${mode} ${step}`).toEqual(restore?.state === 'failed' ? before : after)
    expect(existsSync(join(root, 'restore-request.json'))).toBe(false)
  })
  expect(kept).toBeGreaterThan(5)
}, 120_000)

it('恢复停在一半：不备份换到一半的记录，也不接新的恢复；重开后接着换完', async () => {
  const id = await saved()
  now += day
  await today()
  await open().request(id)
  let halves = 0, total = 0
  await trial(async () => { disk.used = 0; await open().beforeStart(); total = disk.used })
  for (let step = 1; step <= total; step++) await trial(async () => {
    const app = open()
    disk.mode = 'off'; disk.left = step
    const { restore } = await app.beforeStart()
    disk.left = Infinity
    if (restore?.state !== 'stuck') return
    if (!existsSync(join(root, 'committee'))) halves++
    const before = names(), asked = readFileSync(join(root, 'restore-request.json'), 'utf8'), why = '上次的恢复停在一半，先重新打开监控台'
    now += day
    // 停住时已经说过一次，不再每小时提醒。
    for (const result of [await app.daily(), await app.byHand()]) expect(result).toEqual({ state: 'failed', why, tell: false })
    expect(await app.request(id)).toEqual({ state: 'failed', why: `没有恢复：${why}。` })
    expect((await app.list()).failed).toBe(why)
    expect(names()).toEqual(before)
    expect(readFileSync(join(root, 'restore-request.json'), 'utf8')).toBe(asked)
    expect(app.upgradeSaved).toBe(false)
    const next = open()
    expect((await next.beforeStart()).restore).toMatchObject({ state: 'ok' })
    expect(await next.byHand()).toEqual({ state: 'ok' })
    now -= day
  })
  expect(halves).toBeGreaterThan(0)
}, 60_000)

it('旧版恢复到一半断电，升级后重开：不管那一份换没换过去，都按现在的规则停住', async () => {
  const item = { ...committeeCase('meeting'), stage: 'scoping' }, path = `committee/${item.id}/case.json`
  await put(path, item)
  expect(await open().byHand()).toEqual({ state: 'ok' })
  const id = (await open().list()).items[0]!.id
  now += day
  await open().request(id)
  let total = 0, moved = 0, waiting = 0
  await trial(async () => { disk.used = 0; await open().beforeStart(); total = disk.used })
  for (let step = 1; step <= total; step++) await trial(async () => {
    disk.mode = 'off'; disk.left = step
    await open().beforeStart().catch(() => {})
    disk.left = Infinity
    const file = join(root, 'restore-request.json')
    if (!existsSync(file)) return
    const { quiet, ...asked } = JSON.parse(readFileSync(file, 'utf8'))
    if (!asked.swap) return
    // 旧版没有这个标记，准备好的那份也没停住。
    expect(quiet).toBeGreaterThan(0)
    await fs.writeFile(file, JSON.stringify(asked))
    const next = join(root, 'backups', 'restoring', 'new', path)
    if (existsSync(next)) { waiting++; await fs.writeFile(next, JSON.stringify(item)) }
    else if (existsSync(join(root, path))) { moved++; await put(path, item) }
    expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' })
    expect(read(path), `第 ${step} 步`).toMatchObject({ paused: true, trouble: true })
  })
  expect(waiting).toBeGreaterThan(0)
  expect(moved).toBeGreaterThan(0)
}, 60_000)

it('磁盘满了：现在的没能先存好就不恢复，记录原样', async () => {
  const id = await saved()
  now += day
  await today()
  await open().request(id)
  const before = all()
  disk.mode = 'full'; disk.left = 1
  expect((await open().beforeStart()).restore).toEqual({ state: 'failed', why: '没有恢复：现在的记录没能先另存一份，磁盘满了。记录还是原来的样子。' })
  disk.left = Infinity
  expect(all()).toEqual(before)
  expect((await open().beforeStart()).restore).toBeUndefined()
})

it('坏备份不拿来恢复，说清哪里坏了', async () => {
  const id = await saved(), dir = join(root, 'backups', id), log = join(dir, `groups/${hash}.jsonl`), text = readFileSync(log, 'utf8')
  const no = async (why: string, listed: string | undefined, target = id) => {
    const before = all()
    expect(await open().request(target)).toEqual({ state: 'failed', why: `这份备份不能用：${why}。` })
    expect((await open().list()).items.find(item => item.id === target)?.bad).toBe(listed)
    expect(existsSync(join(root, 'restore-request.json'))).toBe(false)
    expect(all()).toEqual(before)
  }
  await fs.rm(log)
  await no('里面少了文件', '里面少了文件')
  // 点过以后才坏的，重开时也拦得住。
  await fs.writeFile(log, text)
  expect(await open().request(id)).toEqual({ state: 'ok' })
  await fs.rm(log)
  const before = all()
  expect((await open().beforeStart()).restore).toEqual({ state: 'failed', why: '没有恢复：这份备份不能用，里面少了文件。记录还是原来的样子。' })
  expect(all()).toEqual(before)
  // 字数一样、内容变了：列表里看不出来，真要用时拦住。
  await fs.writeFile(log, text.replace('做完了', '没做完'))
  await no('里面的文件和当时存的不一样', undefined)
  // 只取别的一份不受影响。
  expect(await open().request(id, `projects/${hash}/releases.json`)).toEqual({ state: 'ok' })
  await fs.rm(join(root, 'restore-request.json'))
  expect(await open().request(id, 'groups/没有.json')).toMatchObject({ state: 'failed', why: '这份备份不能用：里面没有这一份。' })
  await fs.writeFile(log, text)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  await fs.writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, version: 2 }))
  await no('是更新的版本存的，现在这一版读不了', '是更新的版本存的，现在这一版读不了')
  await fs.writeFile(join(dir, 'manifest.json'), '{')
  await no('里面的清单读不出来', '里面的清单读不出来')
  await no('找不到了', undefined, '../../别处')
})

it('备份里某一份是更新的版本写的，只有那一份取不回来', async () => {
  const id = await saved(), dir = join(root, 'backups', id), file = `projects/${hash}/settings.json`
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), { createHash } = await import('node:crypto')
  const text = JSON.stringify({ version: 2 })
  await fs.writeFile(join(dir, file), text)
  manifest.files[file] = { size: text.length, sha256: createHash('sha256').update(text).digest('hex') }
  await fs.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  expect(await open().request(id, file)).toEqual({ state: 'failed', why: '这份备份不能用：里面「书店」的同意过的步骤、网址和用量上限读不出来。' })
  expect(await open().newest(file)).toBeUndefined()
  expect(await open().request(id)).toEqual({ state: 'ok' })
})

it('存好的上线记录，存取层照样读得出来', async () => {
  const id = await saved()
  expect((await new ProjectStore(join(root, 'backups', id)).read(key, 'releases')).state).toBe('ok')
})

it.each(['整份', '单份'])('%s取回调研中的立项，清掉对话编号并停在继续评估', async how => {
  const item = committeeCase('researching'), path = `committee/${item.id}/case.json`
  await yesterday()
  await put(path, { ...item, research: { state: 'running', question: '有哪些现成产品？', deep: true, at: start },
    lookup: { chat: 'c_abc', reads: 0, next: start + 30 * 60_000 } })
  expect(await open().beforeStart()).toEqual({ backup: { state: 'ok' } })
  const backup = (await open().list()).items[0]!.id
  now += day
  await put(path, '')
  expect(await open().request(backup, how === '单份' ? path : undefined)).toEqual({ state: 'ok' })
  expect((await open().beforeStart()).restore).toEqual({ state: 'ok', to: start })
  const openResearch = vi.fn()
  const committee = new Committee({ home: root, store: join(root, 'committee'), openResearch } as never)
  try {
    await committee.initialize()
    expect(openResearch).not.toHaveBeenCalled()
    expect(committee.working()).toEqual([])
    expect(read(path)).not.toHaveProperty('lookup')
    expect(read(path)).toMatchObject({ stage: 'meeting', paused: true, research: { state: 'failed', why: 'stopped' } })
  } finally { await committee.shutdown() }
})
