import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { RecordBackup } from '../../../src/main/record-backup.ts'
import { groupId } from '../../../src/main/project-store.ts'
import { migrate } from '../../../src/main/rooms/migrate.ts'
import { setup } from './setup.ts'

test('旧记录逐群搬，子群归到原项目，坏记录不影响其他群，中断重来只搬一次', async () => {
  const { rooms, options, dir } = await setup()
  await rooms.shutdown()
  const root = options.home, groups = join(root, 'groups'), main = 'dir:' + dir, sub = 'thing:' + randomUUID()
  options.store = join(root, 'rooms')
  const file = randomUUID(), id = randomUUID(), old = groupId(main), folder = join(groups, 'files', old, file)
  const cases = join(root, 'committee', id), at = Date.now()
  await mkdir(folder, { recursive: true })
  await mkdir(cases, { recursive: true })
  await writeFile(join(folder, '图.png'), '图片')
  const index = JSON.stringify({
    [main]: { dir, added: '网店' }, [sub]: { dir: dir + '副本', thing: { title: '首页', openedAt: 5, parent: main } },
    'dir:/旧': { dir: '/旧' }, 'dir:/另': { dir: '/另' }, 坏: { dir: 42 },
  })
  await writeFile(join(groups, 'groups.json'), index)
  await writeFile(join(groups, groupId('dir:/另') + '.roles.json'), JSON.stringify({ roles: { 'claude-lead': { model: 'opus' } } }))
  await writeFile(join(root, 'phone.json'), JSON.stringify({ projects: [{ name: '网店', dir }] }))
  const bots = [{ kind: 'lead', name: '负责', agent: 'claude', duty: '安排', model: 'a' }]
  const record = JSON.stringify({ id, approved: { dir, key: main, name: '网店', bots } })
  await writeFile(join(cases, 'case.json'), record)
  const first = id.slice(0, 24) + at.toString(16).padStart(12, '0')
  const log = [
    JSON.stringify({ id: first, at, from: 'me', text: '旧话', kind: 'say', files: [{ id: file }] }),
    '{',
    JSON.stringify({ id: '状态', at, from: 'claude', text: '在做', kind: 'status' }),
    JSON.stringify({ id: '回复', at: at + 1, from: 'claude', text: '已完成', kind: 'say' }),
  ].join('\n')
  await writeFile(join(groups, old + '.jsonl'), log)
  await writeFile(join(groups, groupId(sub) + '.jsonl'), JSON.stringify({ id: '子群', at, from: 'me', text: '做首页', kind: 'say', tap: 'phone' }))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await migrate(root)
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(old + '.jsonl'), expect.anything())
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('groups.json'), '坏')
    await rm(join(options.store, 'migrated.json'))
    await migrate(root)
    await writeFile(join(groups, 'groups.json'), JSON.stringify({ 后来: { dir: '/后来' } }))
    await migrate(root)
    expect(await readFile(join(groups, old + '.jsonl'), 'utf8')).toBe(log)
    expect(await readFile(join(cases, 'case.json'), 'utf8')).toBe(record)
    expect(await readFile(join(folder, '图.png'), 'utf8')).toBe('图片')
    await rooms.start()
    const snapshot = await rooms.list()
    expect(snapshot.rooms).toHaveLength(3)
    const room = (await rooms.project(dir, id))!
    expect(room).toMatchObject({ name: '网店', phone: true, access: 'ask', members: bots, threads: [{ title: '主群' }, { id: sub, title: '首页' }] })
    const thread = room.threads[0]!.id
    expect(await rooms.send({ key: room.key, thread, text: '新版要求', lead: '负责', id: id + ':' + at })).toMatchObject({ state: 'ok' })
    expect((await rooms.read(room.key, thread))!.entries).toMatchObject([
      { type: 'post', id: first, files: [{ id: file }] }, { type: 'turn', id: '回复', state: 'done', member: '负责' },
    ])
    expect((await rooms.read(room.key, sub))!.entries).toMatchObject([{ type: 'post', id: '子群', phone: true }])
    expect(await rooms.preview(file)).toContain(Buffer.from('图片').toString('base64'))
    expect((await rooms.project('/旧'))!.members.map(m => m.agent)).toEqual(['claude', 'claude', 'antigravity', 'codex', 'codex', 'codex', 'antigravity', 'gemini'])
    expect((await rooms.project('/另'))!.members[0]!.model).toBe('opus')
    expect((await rooms.project('/旧'))!.phone).toBe(false)
  } finally { error.mockRestore() }
})

test('备份带上群和附件，恢复立项不动群，群坏了照样说得出', async () => {
  const { rooms, options, key, thread, send, wait, turns, sent, store } = await setup()
  const root = options.home
  await rooms.shutdown()
  options.store = join(root, 'rooms')
  await rename(store, options.store)
  await rooms.start()
  const file = await rooms.attach(key, { name: '图.png', bytes: Uint8Array.of(1) })
  await send('@甲 要命令')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.shutdown()
  const open = () => new RecordBackup({ root, copies: join(root, '副本'), app: '1.0.0', now: Date.now, still: work => work(),
    clone: (from, to) => cp(from, to, { recursive: true }), rules: { automations: () => true, committee: () => true, acceptance: () => true } })
  const backup = open()
  expect(await backup.byHand()).toMatchObject({ state: 'ok' })
  const [{ id }] = (await backup.list()).items
  const now = await readFile(join(options.store, key, 'room.json'), 'utf8')
  expect(await backup.request(id)).toEqual({ state: 'ok' })
  expect((await open().beforeStart()).restore).toMatchObject({ state: 'ok' })
  expect(await readFile(join(options.store, key, 'room.json'), 'utf8')).toBe(now)
  expect(await readFile(join(root, 'backups', id, 'rooms', key, 'room.json'), 'utf8')).toBe(now)
  await rooms.start()
  expect(await rooms.preview(file!.id)).toContain('AQ==')
  expect(rooms.waiting()).toEqual([])
  expect((await turns())[0]?.state).toBe('failed')
  expect((await rooms.read(key, thread))?.asks).toEqual([])
  expect(sent()).toHaveLength(1)
  await rooms.shutdown()
  await writeFile(join(options.store, key, 'room.json'), '{}')
  const bad = open()
  expect(await bad.byHand()).toMatchObject({ state: 'ok', broken: ['群的登记'] })
  expect((await bad.list()).items[0]?.bad).toContain('群的登记')
})

test('换文件夹保留话题，重新开会话', async () => {
  const { rooms, key, thread, dir, send, done, sent, read } = await setup()
  await send('@甲 第一句')
  await done()
  const session = sent()[0].session, next = dir + '新'
  await rename(dir, next)
  expect((await rooms.list()).rooms[0]!.missing).toBe(true)
  expect(await rooms.update(key, { dir: next })).toEqual({ state: 'ok', key })
  await send('@甲 第二句')
  await done()
  const rows = (await readFile(join(next, '记录'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(rows.at(-1).session).not.toBe(session)
  expect(await read()).toMatchObject({ thread, entries: [{ text: '@甲 第一句' }, {}, { text: '@甲 第二句' }, {}] })
})

test.each(['停下', '退出'])('%s时进程组只剩僵尸，探测报 EPERM 不妨碍收尾', async action => {
  const { rooms, key, thread, send, wait, turns } = await setup()
  await send('@甲 分块暂停')
  await wait(async () => expect((await turns())[0]?.text).toContain('第三句'))
  const kill = process.kill
  const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid < 0 && signal === 0) throw Object.assign(new Error(), { code: 'EPERM' })
    return kill(pid, signal)
  })
  try {
    if (action === '退出') await rooms.shutdown()
    else {
      expect(await rooms.stop(key, thread)).toBe(true)
      expect((await turns())[0]?.state).toBe('stopped')
    }
    expect(spy).toHaveBeenCalledWith(expect.any(Number), 0)
  } finally { spy.mockRestore() }
})

test('醒来时立即补跑到点的额度等待，重复唤醒不多派', async () => {
  const { rooms, options, send, sent, wait, turns, done } = await setup()
  let now = Date.now()
  options.now = () => now
  const resetsAt = now + 3_600_000
  options.quotas = async () => [{ agent: 'claude', state: 'out', window: '5h', left: 0, resetsAt }]
  await rooms.shutdown()
  await rooms.start()
  await send('@甲 无时间')
  await wait(async () => expect((await turns())[0]?.state).toBe('limited'))
  now = resetsAt
  await Promise.all([rooms.wake(), rooms.wake()])
  await done()
  expect(sent()).toHaveLength(2)
})

test('调研助手没装只影响调研岗，完成和错误各通知一次', async () => {
  const { rooms, options, send, turns, key, done } = await setup()
  options.research = () => { throw new Error('没有安装') }
  const finished = options.finished = vi.fn()
  await send('@查 核对')
  await rooms.answer(key, rooms.waiting()[0]!.id, '核对')
  await done()
  await send('@甲 核对')
  await done()
  expect(await turns()).toEqual(expect.arrayContaining([
    expect.objectContaining({ member: '查', state: 'failed', text: expect.stringContaining('Gemini') }),
    expect.objectContaining({ member: '甲', state: 'done' }),
  ]))
  expect(finished).toHaveBeenCalledWith(key, '测试机密群', '甲', 'done', expect.any(String))
  expect(finished).toHaveBeenCalledWith(key, '测试机密群', '查', 'failed', expect.any(String))
  expect(finished).toHaveBeenCalledTimes(2)
})

test('旧群里核心开发和审查都用 Codex，搬后保留各自模型，由总负责审核心开发', async () => {
  const { rooms, options, dir } = await setup()
  await rooms.shutdown()
  const root = options.home, groups = join(root, 'groups'), old = 'dir:' + dir
  options.store = join(root, 'rooms')
  await mkdir(groups)
  await writeFile(join(groups, 'groups.json'), JSON.stringify({ [old]: { dir, added: '网店' } }))
  await writeFile(join(groups, groupId(old) + '.roles.json'), JSON.stringify({ roles: {
    'codex-write': { model: '开发模型' }, 'codex-review': { model: '审查模型', effort: 'high' },
  } }))
  await migrate(root)
  await rooms.start()
  const room = (await rooms.project(dir))!
  expect(room.members.find(m => m.name === '核心开发')).toMatchObject({ agent: 'codex', model: '开发模型' })
  expect(room.members.find(m => m.kind === 'review')).toMatchObject({ kind: 'review', name: '审查', agent: 'codex', model: '审查模型', effort: 'high' })
  expect(await rooms.update(room.key, { name: '改名' })).toEqual({ state: 'ok', key: room.key })
})
