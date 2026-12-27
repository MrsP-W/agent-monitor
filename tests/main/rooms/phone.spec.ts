import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { sendProblems } from '../../../src/shared/rooms.ts'
import { Book } from '../../../src/main/rooms/store.ts'
import { PhoneOrders } from '../../../src/main/phone-orders.ts'
import { WriteGate } from '../../../src/main/write-gate.ts'
import { setup } from './setup.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, realpath: (path: string) => /^\/work\/(App|app)$/u.test(path) ? Promise.resolve(path) : fs.realpath(path) }
})

async function mobile() {
  const { rooms, options, dir, key } = await setup()
  const root = options.home, folder = join(root, '同步'), inbox = join(folder, '指令')
  await mkdir(inbox, { recursive: true })
  const config = (path: string) => writeFile(join(root, 'phone.json'), JSON.stringify({ version: 1, folder, projects: [{ name: '测试', dir: path }] }))
  await config(dir)
  const phone = new PhoneOrders({ root, rooms, recordWrites: new WriteGate(), ready: () => true, now: Date.now })
  onTestFinished(() => { phone.stop(); vi.restoreAllMocks() })
  const order = async (kind: string, text = '') => {
    const id = randomUUID()
    await writeFile(join(inbox, id + '.json'), JSON.stringify({ project: '测试', kind, id, text, at: new Date().toISOString() }))
    await phone.scan()
    return id
  }
  const status = () => readFile(join(folder, '状态.md'), 'utf8')
  return { rooms, dir, key, root, phone, order, status, config }
}

test('手机匹配登记和群的真实路径', async () => {
  const { rooms, dir, key, root, phone, order, config } = await mobile()
  const alias = join(root, '别名')
  await symlink(dir, alias)
  const snapshot = await rooms.list()
  snapshot.rooms[0]!.dir = alias
  vi.spyOn(rooms, 'list').mockResolvedValue(snapshot)
  const send = vi.spyOn(rooms, 'send')
  const link = join(root, '登记')
  await symlink(dir, link)
  await config(link)
  await phone.start()
  await order('做事', '核对')
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ key }))
})

test.each([['/work/App', '/work/app'], ['/work/失效', '/work/失效']])('手机登记 %s 不给 %s 派活', async (registered, path) => {
  const { rooms, phone, order, config, status } = await mobile()
  const snapshot = await rooms.list()
  snapshot.rooms[0]!.dir = path
  vi.spyOn(rooms, 'list').mockResolvedValue(snapshot)
  const send = vi.spyOn(rooms, 'send')
  await config(registered)
  await phone.start()
  await order('做事', '核对')
  expect(send).not.toHaveBeenCalled()
  expect(await status()).toContain(registered === path ? '项目文件夹找不到了' : '找不到可接收指令的项目群')
})

test('手机状态里自动标题只写话题编号，手写标题遮掉密码', async () => {
  const { rooms, phone, status } = await mobile()
  const snapshot = await rooms.list(), topics = snapshot.rooms[0]!.threads
  topics.push({ ...topics[0]!, id: 'a', auto: true, title: '密码是 abc12345' },
    { ...topics[0]!, id: 'b', auto: true, title: '滚出最近六十条的原话' },
    { ...topics[0]!, id: 'c', title: '密码是 xyz45678' })
  vi.spyOn(rooms, 'list').mockResolvedValue(snapshot)
  await phone.start()
  const text = await status()
  expect.soft(text).toContain('事 1：话题 1')
  expect.soft(text).toContain('事 2：话题 2')
  expect(text).not.toMatch(/abc12345|xyz45678|原话/u)
})

test.each(['做事', '查原因', '补充', '继续'])('仅点名时手机%s无人接就提示点名', async kind => {
  const { phone, order, status, rooms, key } = await mobile()
  if (kind === '补充' || kind === '继续') await rooms.newThread(key)
  await phone.start()
  await order(kind, '核对')
  expect(await status()).toMatch(/没有岗位接.*请点名/u)
  expect(await status()).not.toMatch(/已开始|已补充|已继续/u)
})

test('手机继续仍交给原来接这件事的岗位', async () => {
  const { phone, order, rooms, key, status } = await mobile()
  await phone.start()
  const thread = await order('做事', '@乙 核对')
  await order('暂停')
  await rooms.update(key, { reply: { mode: 'member', name: '甲' } })
  await order('继续')
  expect((await rooms.read(key, thread))?.entries.at(-1)).toMatchObject({ type: 'turn', member: '乙' })
  expect(await status()).toContain('已继续')
})

test('手机继续时上次干活的岗位已经翻到上一页', async () => {
  const { phone, order, rooms, key } = await mobile()
  await phone.start()
  const thread = await order('做事', '@乙 核对')
  await order('暂停')
  for (let i = 0; i < 60; i++) await rooms.send({ key, thread, id: randomUUID(), text: '没人接的备注' })
  await rooms.update(key, { reply: { mode: 'member', name: '甲' } })
  await order('继续')
  expect((await rooms.read(key, thread))?.entries.at(-1)).toMatchObject({ type: 'turn', member: '乙' })
})

test('手机状态有核对结果，主群和话题都不误报完成，不抄命令和输出', async () => {
  const { rooms, phone, status, key } = await mobile()
  await rooms.newThread(key)
  vi.spyOn(rooms, 'read').mockImplementation(async (_, thread) => ({
    key, thread, asks: [], context: {}, more: false, entries: [{ id: 't', at: 1, member: '甲', agent: 'claude', type: 'turn', text: '做完了', state: 'done', steps: [], stepCount: 0,
      endedAt: 5, check: { state: 'failed', reason: '修了两次仍有问题', command: '项目命令原文', output: '不带出去' } },
      { id: 'u', at: 2, endedAt: 3, member: '乙', agent: 'codex', type: 'turn', text: '做完了', state: 'done', steps: [], stepCount: 0 }],
  }))
  await phone.start()
  const text = await status()
  expect(text.match(/核对没通过/gu)).toHaveLength(2)
  expect(text).not.toMatch(/做完了|项目命令原文|不带出去/u)
})

test.each([['文件夹被移走', 'folder'], ['原岗位离群', 'left'], ['记录没存上', 'unsaved'], ['没有可继续的内容', 'segment']] as const)(
  '手机继续时%s，状态文件说明原因和下一步，重复收信不派活', async (_, state) => {
    const h = await mobile()
    await h.phone.start()
    const thread = await h.order('做事', state === 'left' ? '@甲 等插话' : '原话不要转到手机')
    if (state === 'left') {
      await h.order('暂停')
      const [room] = (await h.rooms.list()).rooms
      expect(await h.rooms.update(h.key, { members: room!.members.slice(1) })).toMatchObject({ state: 'ok' })
    }
    const before = (await h.rooms.read(h.key, thread))!.entries
    if (state === 'folder') await rename(h.dir, h.dir + '移走')
    if (state === 'unsaved') vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('存不下了'))
    await h.order('继续', state === 'unsaved' ? '@乙 核对' : '')
    await h.phone.scan()
    const status = await h.status()
    expect(status).toContain('没收：' + sendProblems[state])
    expect(status).not.toContain('原话不要转到手机')
    expect((await h.rooms.read(h.key, thread))!.entries).toEqual(before)
  })
