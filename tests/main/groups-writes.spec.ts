import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Groups } from '../../src/main/groups.ts'
import { recordWrites } from '../../src/main/write-gate.ts'
import { setup, until } from './groups-fixture.ts'

const key = 'cg-1'
beforeEach(() => { vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

/** 记录文件夹里现在有哪些文件、各是什么内容。排队用的锁不算记录。 */
async function records(store: string) {
  const found: Record<string, string> = {}
  for (const item of await readdir(store, { recursive: true, withFileTypes: true })) {
    if (!item.isFile() || item.name.includes('.lock')) continue
    const path = join(item.parentPath, item.name)
    found[path.slice(store.length)] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return found
}
/** 像备份那样停住，返回放开。 */
function hold() {
  const gate = Promise.withResolvers<void>(), copying = recordWrites.still(() => gate.promise)
  return async () => { gate.resolve(); await copying }
}
const internals = (groups: Groups) => groups as unknown as {
  post(key: string, message: object): Promise<void>; index(): Promise<Record<string, { added?: string }>>; save(): Promise<void>
  keepUsage(key: string, value: object, day: string, partial: Set<string>): Promise<unknown>; alertStart(): Promise<number>; rolesFile(key: string): Promise<string>
  enqueue(key: string, work: () => Promise<unknown>): Promise<unknown>
}
const attach = async (groups: Groups) => (await groups.attach(key, { name: '图.txt', bytes: Buffer.from('资料') }) as { id: string }).id
const noop = async () => {}
type At = Awaited<ReturnType<typeof setup>>

// 每样先备好，返回停住以后要做的那一下；第一处写盘就是要看的那一处。
const ways: Record<string, (at: At, groups: Groups) => Promise<() => Promise<unknown>>> = {
  群里记一句: async (_at, groups) => () => internals(groups).post(key, { from: 'claude', kind: 'status', text: '记一句' }),
  存群登记: async (_at, groups) => { (await internals(groups).index())[key]!.added = '新名字'; return () => internals(groups).save() },
  群登记坏了换回上一份: async (at, groups) => {
    (await internals(groups).index())[key]!.added = '新名字'
    await internals(groups).save()
    await writeFile(join(at.store, 'groups.json'), '坏了')
    return () => internals(at.open()).index()
  },
  存附件: async (_at, groups) => () => attach(groups),
  去掉附件: async (_at, groups) => { const id = await attach(groups); return () => groups.discard(key, id) },
  存用量: async (_at, groups) => () => internals(groups).keepUsage(key, { sources: new Map(), today: {}, tasks: new Map(), last: new Map(), lastAt: 0 }, '2026-12-18', new Set()),
  记下从什么时候开始提醒: async (_at, groups) => () => internals(groups).alertStart(),
  写分工清单: async (_at, groups) => () => internals(groups).rolesFile(key),
  改分工: async (_at, groups) => () => groups.updateRoles(key, [], '分工改了', noop, noop, () => {}),
}

it.each(Object.entries(ways))('备份停住时先等着，放开后照常写完：%s', async (_name, prepare) => {
  const at = await setup(), groups = at.open()
  await groups.list()
  const work = await prepare(at, groups), before = await records(at.store), release = hold(), done = vi.fn()
  const doing = work().finally(done)
  await sleep(150)
  expect([done.mock.calls.length, await records(at.store)]).toEqual([0, before])
  await release()
  await doing
  expect(await records(at.store)).not.toEqual(before)
})

it('备份停住时，另开一件事要搬的附件先不搬，放开后搬好、第一句照常送到', async () => {
  const at = await setup(), groups = at.open(), git = (...args: string[]) => execFileSync('git', args, { cwd: at.dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main'); git('config', 'user.name', '测试'); git('config', 'user.email', 'test@users.noreply.github.com'); git('commit', '-q', '--allow-empty', '-m', '初始')
  const id = await attach(groups), real = internals(groups).enqueue.bind(groups)
  let release!: () => Promise<void>, before!: Record<string, string>
  vi.spyOn(internals(groups), 'enqueue').mockImplementationOnce(async (one, work) => { before = await records(at.store); release = hold(); return real(one, work) })
  const opening = groups.openThing(key, '看附件', [id])
  await until(() => expect(release).toBeDefined())
  await sleep(150)
  expect(await records(at.store)).toEqual(before)
  await release()
  const thing = await opening as { key: string }
  await until(async () => expect((await groups.chat(thing.key))!.messages[0]).toMatchObject({ text: '看附件', files: [{ id }] }))
  const moved = Object.keys(await records(at.store)).filter(path => path.includes(id))
  expect(moved).toHaveLength(1)
  expect(Object.keys(before)).not.toContain(moved[0])
})

it('改分工没记进群、要换回原来的清单时，备份停住也先等着', async () => {
  const at = await setup(), groups = at.open()
  await groups.list()
  const file = await internals(groups).rolesFile(key), old = '{"原来的":true}'
  await writeFile(file, old)
  let release!: () => Promise<void>
  vi.spyOn(internals(groups), 'post').mockImplementationOnce(async () => { release = hold(); throw new Error('没存上') })
  const changing = groups.updateRoles(key, [], '分工改了', noop, noop, () => {})
  const failed = expect(changing).rejects.toThrow('没存上')
  await until(() => expect(release).toBeDefined())
  await sleep(150)
  expect(await readFile(file, 'utf8')).not.toBe(old)
  await release()
  await failed
  expect(await readFile(file, 'utf8')).toBe(old)
})

it('坏的登记挪走到新的写好之间，备份不会来复制，复制到的一定有登记', async () => {
  const at = await setup(), groups = at.open(), index = await internals(groups).index()
  index[key]!.added = '第一次'
  await internals(groups).save()
  await writeFile(join(at.store, 'groups.json'), '坏了')
  const again = at.open(), seen: string[] = []
  const reading = internals(again).index()
  for (let i = 0; i < 20; i++) await recordWrites.still(async () => { seen.push(await readFile(join(at.store, 'groups.json'), 'utf8').catch(() => '没有')) })
  await reading
  expect(seen).not.toContain('没有')
  expect(JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))).toHaveProperty([key])
})
