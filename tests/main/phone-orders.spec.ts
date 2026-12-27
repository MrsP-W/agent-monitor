import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PhoneOrders } from '../../src/main/phone-orders.ts'
import { setup as setupRoom } from './rooms/setup.ts'
import { WriteGate } from '../../src/main/write-gate.ts'

async function setup(configure = true) {
  const root = await mkdtemp(join(tmpdir(), 'phone-')), folder = join(root, '同步'), inbox = join(folder, '指令')
  const record = join(root, 'phone-orders.json'), config = join(root, 'phone.json')
  const host = await setupRoom({ name: '网店' }), { rooms, key } = host
  const project = { name: '网店', dir: host.dir }
  const sent = vi.spyOn(rooms, 'send'), listed = vi.spyOn(rooms, 'list')
  const clock = { now: Date.now(), ready: true }, gate = new WriteGate()
  const open = () => new PhoneOrders({ root, rooms, recordWrites: gate, now: () => clock.now, ready: () => clock.ready })
  const phone = open()
  onTestFinished(async () => { phone.stop(); vi.restoreAllMocks(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }) })
  const settings = { version: 1, folder, projects: [project] }
  if (configure) await writeFile(config, JSON.stringify(settings))
  const start = async () => {
    phone.stop()
    const again = open()
    onTestFinished(() => again.stop())
    await again.start()
    return again
  }
  const file = (id: string) => join(inbox, id + '.json')
  const order = (more = {}) => ({ id: randomUUID(), at: new Date(clock.now).toISOString(), project: project.name, kind: '做事', text: '  原话不要放进状态  ', ...more })
  const send = async (more = {}) => {
    await mkdir(inbox, { recursive: true })
    const value = order(more)
    await writeFile(file(value.id), JSON.stringify(value))
    return value.id
  }
  const status = () => readFile(join(folder, '状态.md'), 'utf8')
  const book = async () => JSON.parse(await readFile(record, 'utf8'))
  return { root, folder, inbox, config, record, host, rooms, key, sent, listed, clock, gate, phone, settings, start, file, order, send, status, book }
}

it('没写配置就不开，配置错了只报一次，不建目录也不计时', async () => {
  const at = await setup(false), timer = vi.spyOn(globalThis, 'setInterval'), error = vi.spyOn(console, 'error').mockImplementation(() => {})
  await at.phone.start()
  await at.phone.scan()
  expect(await readdir(at.root)).toEqual([])
  expect(error).not.toHaveBeenCalled()
  await writeFile(at.config, JSON.stringify({ ...at.settings, folder: '相对路径' }))
  await at.start()
  expect(error).toHaveBeenCalledTimes(1)
  expect(timer).not.toHaveBeenCalled()
  expect(await readdir(at.root)).toEqual(['phone.json'])
})


it.each(['做事', '查原因'])('%s单独开话题，重复收信、改原话和重启都只办一次', async kind => {
  const at = await setup(), id = await at.send({ kind })
  await at.phone.start()
  const text = (kind === '查原因' ? '只查不改，不要修改任何文件。\n' : '') + '原话不要放进状态'
  expect(at.sent).toHaveBeenCalledWith({ key: at.key, thread: id, id, text, origin: 'phone', dir: at.host.dir, ...kind === '查原因' && { askFirst: true } })
  await at.send({ id, text: '替换过' })
  await at.phone.scan()
  await at.host.restart()
  await at.start()
  expect(at.sent).toHaveBeenCalledTimes(1)
  expect((await at.rooms.read(at.key, id))?.entries).toMatchObject([{ type: 'post', phone: true, id, text }])
  expect((await at.book()).things).toEqual([id])
  expect(await at.status()).toContain('事 1 没有岗位接，请点名')
  expect(await at.status()).not.toContain('原话不要放进状态')
})

it('已送到但回执没写完，重开按原编号补记一次', async () => {
  const at = await setup(), id = await at.send()
  const create = at.rooms.newThread.bind(at.rooms)
  let saved = ''
  vi.spyOn(at.rooms, 'newThread').mockImplementationOnce(async (key, order) => {
    saved = await readFile(at.record, 'utf8')
    return create(key, order)
  })
  await at.phone.start()
  await writeFile(at.record, saved)
  await at.host.restart()
  await at.start()
  expect((await at.rooms.list()).rooms[0]!.threads).toHaveLength(2)
  expect((await at.rooms.read(at.key, id))?.entries).toHaveLength(1)
  expect((await at.book()).receipts).toMatchObject([{ state: 'done', messages: [id] }])
})

it('只认登记名，关手机拒收，改群名仍按项目文件夹收信并用登记名回执', async () => {
  const at = await setup()
  await at.send({ project: '网 店' })
  await at.phone.start()
  await at.rooms.update(at.key, { phone: false })
  await at.send()
  await at.phone.scan()
  await at.rooms.update(at.key, { phone: true, name: '另一家' })
  await at.send()
  await at.phone.scan()
  expect(at.sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: at.key }))
  expect((await at.status()).match(/没收/gu)).toHaveLength(2)
  expect(await at.status()).toMatch(/^# 网店\n/u)
  expect((await at.book()).receipts.at(-1)).toMatchObject({ project: '网店', result: '事 1 没有岗位接，请点名。' })
  expect((await at.rooms.list()).rooms).toHaveLength(1)
})

it('按链接的真实目录认群，只有真实路径相同才匹配', async () => {
  const at = await setup()
  const dir = join(at.host.dir, 'Café'), alias = join(at.root, '链接')
  await mkdir(dir)
  await symlink(dir, alias)
  await writeFile(at.config, JSON.stringify({ ...at.settings, projects: [{ name: '网店', dir: alias }] }))
  await at.rooms.update(at.key, { dir: await realpath(dir) })
  await at.send()
  await at.phone.start()
  expect(at.sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: at.key }))
  const snapshot = await at.rooms.list()
  snapshot.rooms[0]!.dir = dir.toUpperCase().normalize('NFD')
  at.listed.mockResolvedValue(snapshot)
  await at.send()
  await at.phone.scan()
  const same = await realpath(snapshot.rooms[0]!.dir).catch(() => '') === await realpath(dir)
  expect(at.sent.mock.calls.map(([m]) => m.key)).toEqual(same ? [at.key, at.key] : [at.key])
})

it('同目录只算开手机的群，有多个就要唯一同名，其他目录同名也不算', async () => {
  const at = await setup()
  await at.rooms.update(at.key, { name: '新名字' })
  const another = await at.rooms.create({ ...at.host.draft, name: '另一个' })
  if (another.state !== 'ok') throw new Error(another.state)
  await at.send()
  await at.phone.start()
  expect(at.sent).not.toHaveBeenCalled()
  await at.rooms.update(another.key, { name: '网店' })
  await at.send()
  await at.phone.scan()
  expect(at.sent.mock.calls.map(([m]) => m.key)).toEqual([another.key])
  await at.rooms.update(another.key, { phone: false })
  await at.send()
  await at.phone.scan()
  await at.rooms.update(another.key, { phone: true, dir: at.host.options.home })
  await at.send()
  await at.phone.scan()
  expect(at.sent.mock.calls.map(([m]) => m.key)).toEqual([another.key, at.key, at.key])
})

it.each(['edits', 'all'] as const)('查原因时群里选 %s 也要问过才能写，接力照旧', async access => {
  const at = await setup()
  await at.rooms.update(at.key, { access })
  await at.send({ kind: '查原因', text: '@甲 转交写入' })
  await at.phone.start()
  await at.host.wait(() => expect(at.rooms.waiting()).toMatchObject([{ kind: 'permit', member: '乙', detail: expect.stringContaining('接力文件') }]))
  await at.rooms.update(at.key, { access: 'all' })
  expect(at.rooms.waiting()).toHaveLength(1)
})

it('查原因的提问跨重启，答完仍先问再写', async () => {
  const at = await setup()
  await at.rooms.update(at.key, { access: 'all' })
  await at.send({ kind: '查原因', text: '@甲 记事项' })
  await at.phone.start()
  await at.host.wait(() => expect(at.rooms.waiting()).toMatchObject([{ kind: 'question' }]))
  await at.host.restart()
  await at.rooms.answer(at.key, at.rooms.waiting()[0]!.id, '要写入 新文件')
  await at.host.wait(() => expect(at.rooms.waiting()).toMatchObject([{ kind: 'permit', detail: expect.stringContaining('新文件') }]))
})

it('补充、暂停、继续都只对指定的话题操作，多个话题不猜', async () => {
  const at = await setup(), id = await at.send(), stop = vi.spyOn(at.rooms, 'stop')
  await at.phone.start()
  for (const more of [{ kind: '做事' }, { kind: '补充' }, { kind: '补充', thing: 1 }, { kind: '暂停', thing: 1 }, { kind: '继续', thing: 1 }]) {
    const order = await at.send(more)
    await at.phone.scan()
    if (more.kind === '暂停') expect(stop).toHaveBeenCalledWith(at.key, id, undefined, { origin: 'phone', id: order, dir: at.host.dir })
  }
  expect(at.sent.mock.calls.map(([m]) => [m.thread, m.origin])).toEqual([[id, 'phone'], [expect.any(String), 'phone'], [id, 'phone'], [id, 'phone']])
  expect(await at.status()).toContain('没说清是哪件事')
  expect(await at.status()).toContain('事 1 没有岗位接，请点名')
})

it('手机补充不能回答允许，状态里只说回电脑上点', async () => {
  const at = await setup(), thread = await at.send({ text: '@甲 要命令' })
  await at.phone.start()
  await at.host.wait(() => expect(at.rooms.waiting()).toHaveLength(1))
  const [ask] = at.rooms.waiting()
  await at.send({ kind: '补充', text: '@甲 同意' })
  await at.phone.scan()
  expect(at.rooms.waiting()[0]?.id).toBe(ask!.id)
  const status = await at.status()
  expect(status).toContain('等你定 1 件（要回电脑上点）')
  expect(status).not.toContain('执行这条命令')
  expect(await at.rooms.stop(at.key, thread)).toBe(true)
})

it('超过十二小时、晚十分钟以上都不收，边界内照收', async () => {
  const at = await setup(), hour = 3_600_000
  for (const shift of [600001, -12 * hour - 1, -12 * hour, 600000]) await at.send({ at: new Date(at.clock.now + shift).toISOString() })
  await at.phone.start()
  expect(at.sent).toHaveBeenCalledTimes(2)
  expect((await at.status()).match(/过时没做，要做再说一遍/gu)).toHaveLength(2)
})

it('没写完先等，一分钟后坏的按文件名记下，不反复报', async () => {
  const at = await setup(), good = at.order()
  await at.phone.start()
  const bad = at.file('坏文件')
  await writeFile(bad, '{')
  await utimes(bad, new Date(at.clock.now), new Date(at.clock.now))
  await writeFile(at.file(good.id), '{')
  at.clock.now += 59_000
  await at.phone.scan()
  expect((await at.book()).receipts).toHaveLength(0)
  await writeFile(at.file(good.id), JSON.stringify(good))
  at.clock.now += 1100
  await at.phone.scan()
  await at.start()
  expect(at.sent).toHaveBeenCalledTimes(1)
  expect((await at.book()).receipts).toHaveLength(2)
  expect((await at.status()).match(/不认识的指令/gu)).toHaveLength(1)
})

it('拒绝编号不符、时间不对、多余字段、不支持的动作、坏号码、空话、超长、空字符和超大文件', async () => {
  const at = await setup()
  const bad = [{ id: 'ABC' }, { at: '2026-01-01T10:10:10' }, { at: '2026-02-30T10:10:10Z' }, { extra: true },
    { kind: '上线' }, { thing: 0 }, { thing: 1.5 }, { text: '  ' }, { text: '字'.repeat(2001) }, { text: '\0' }, { text: '大'.repeat(6000) }]
  for (const item of bad) await at.send(item)
  await writeFile(at.file(randomUUID()), JSON.stringify(at.order()))
  await at.phone.start()
  expect(at.sent).not.toHaveBeenCalled()
  expect((await at.book()).receipts).toHaveLength(bad.length + 1)
  expect((await at.book()).receipts).toContainEqual(expect.objectContaining({ result: '没收：指令文件太大' }))
})

it.each(['同步', '指令', '文件'])('不跟着软链接读写 %s', async where => {
  const at = await setup(), other = join(at.root, '别处'), order = at.order()
  await mkdir(other)
  const file = join(other, order.id + '.json')
  await writeFile(file, JSON.stringify(order))
  if (where === '同步') await symlink(other, at.folder)
  else if (where === '指令') { await mkdir(at.folder); await symlink(other, at.inbox) }
  else { await mkdir(at.inbox, { recursive: true }); await symlink(file, at.file(order.id)) }
  await at.phone.start()
  expect(at.sent).not.toHaveBeenCalled()
  expect(await readdir(other)).toEqual([order.id + '.json'])
  if (where === '文件') expect(await at.status()).toContain('普通文件')
})

it('每遍按时间只办前二十条，最近十条给手机看，关着、停了都不收', async () => {
  const at = await setup()
  for (let n = 21; n; n--) await at.send({ at: new Date(at.clock.now + n * 1000).toISOString(), text: String(n) })
  at.clock.ready = false
  await at.phone.start()
  expect(at.sent).not.toHaveBeenCalled()
  at.clock.ready = true
  await at.phone.scan()
  expect(at.sent.mock.calls.map(call => call[0].text)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)))
  expect((await at.status()).match(/没有岗位接，请点名/gu)).toHaveLength(10)
  await at.phone.scan()
  expect(at.sent).toHaveBeenCalledTimes(21)
  at.phone.stop()
  await at.send()
  await at.phone.scan()
  expect(at.sent).toHaveBeenCalledTimes(21)
})

it('十秒看一遍，没办完不重叠，停了清计时器', async () => {
  const at = await setup(), wait = Promise.withResolvers<Awaited<ReturnType<typeof at.rooms.send>>>()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  await at.phone.start()
  await at.send()
  at.sent.mockReturnValueOnce(wait.promise)
  vi.advanceTimersByTime(9999)
  expect(at.sent).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  await vi.waitFor(() => expect(at.sent).toHaveBeenCalledTimes(1))
  vi.advanceTimersByTime(20_000)
  expect(at.listed).toHaveBeenCalledTimes(2)
  wait.resolve({ state: 'ok', to: [] })
  await at.phone.scan()
  at.phone.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['{', '{}', '{"version":1,"receipts":[]}'])('记录坏了立即停收，不覆盖、不重做 %s', async broken => {
  const at = await setup()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await at.send()
  await at.phone.start()
  at.listed.mockClear()
  await writeFile(at.record, broken)
  await at.send()
  await at.phone.scan()
  await at.start()
  expect(at.listed).not.toHaveBeenCalled()
  expect(await at.status()).toContain('已经停收')
  expect(await readFile(at.record, 'utf8')).toBe(broken)
  expect(at.sent).toHaveBeenCalledTimes(1)
})

it('手机收信只能开事、说话、暂停和读取状态', async () => {
  const source = await readFile(join(__dirname, '../../src/main/phone-orders.ts'), 'utf8')
  expect(source, '手机来的话不能同意上线、合回、删数据、改权限或做决定。请删掉调用，留给用户回电脑点。')
    .not.toMatch(/mergeThing|dropThing|commitChanges|removeProject|release|approve|judge|permit/iu)
})

it('手机继续只找最近接手的岗位，保留查原因限制和补充，重开补回执不再派一次', async () => {
  const at = await setup()
  await at.rooms.update(at.key, { access: 'all' })
  at.host.options.disabled = () => ['claude']
  const thread = await at.send({ kind: '查原因', text: '@甲 要写入 文案.md' })
  await at.phone.start()
  const entries = async () => (await at.rooms.read(at.key, thread))!.entries
  expect((await entries()).at(-1)).toMatchObject({ state: 'failed' })
  at.host.options.disabled = () => []
  await at.send({ kind: '补充', text: '@乙 已核对' })
  await at.phone.scan()
  await at.host.wait(async () => expect((await entries()).at(-1)).toMatchObject({ state: 'done' }))
  const send = at.rooms.send.bind(at.rooms)
  let pending = ''
  at.sent.mockImplementationOnce(async message => {
    pending = await readFile(at.record, 'utf8')
    return send(message)
  })
  const id = await at.send({ kind: '继续', text: '只看图片 要写入 说明.md' })
  await at.phone.scan()
  await at.host.wait(async () => expect(['waiting', 'done']).toContain((await entries()).at(-1)?.state))
  expect((await entries()).at(-1)).toMatchObject({ member: '乙', state: 'waiting' })
  expect(at.host.sent().at(-1).line).toContain('只看图片 要写入 说明.md')
  expect(at.rooms.waiting()).toMatchObject([{ member: '乙', kind: 'permit' }])
  await at.rooms.stop(at.key, thread)
  await writeFile(at.record, pending)
  await at.host.restart()
  await at.start()
  expect((await at.book()).receipts.at(-1)).toMatchObject({ state: 'done', messages: [id] })
  expect(await entries()).toHaveLength(6)
  expect(at.host.sent()).toHaveLength(2)
})

it('暂停后手机继续仍要确认上一次调研问题，成功后再继续按普通回复处理', async () => {
  const at = await setup()
  const thread = await at.send({ text: '@查 查票价' })
  await at.phone.start()
  await at.send({ kind: '暂停', text: '' })
  await at.phone.scan()
  await at.send({ kind: '继续', text: '' })
  await at.phone.scan()
  expect(at.rooms.waiting()).toMatchObject([{ kind: 'research', text: '查票价' }])
  expect(at.host.queries).toEqual([])
  await at.rooms.answer(at.key, at.rooms.waiting()[0]!.id, '查票价')
  await at.host.wait(async () => expect((await at.rooms.read(at.key, thread))!.entries.at(-1)).toMatchObject({ state: 'done' }))
  await at.send({ kind: '继续', text: '查车次' })
  await at.phone.scan()
  expect(at.rooms.waiting()).toMatchObject([{ kind: 'research', text: '查车次' }])
})

it('手机查原因暂停后继续，回执不明时带原文，仍逐次确认写文件', async () => {
  const at = await setup()
  await at.rooms.update(at.key, { access: 'edits' })
  await at.send({ kind: '查原因', text: '@丙 要写入 文案.md' })
  await at.phone.start()
  await at.host.wait(() => expect(at.rooms.waiting()).toMatchObject([{ kind: 'permit' }]))
  await at.send({ kind: '暂停', text: '' })
  await at.phone.scan()
  expect(at.rooms.waiting()).toEqual([])
  await at.host.restart()
  await at.send({ kind: '继续', text: '' })
  await at.phone.scan()
  await at.host.wait(() => expect(at.host.sent()).toHaveLength(2))
  const [before, after] = at.host.sent()
  expect(after.text).toContain('可能已收到，做过的不要重做')
  expect(after.text.replace('\n刚才这句可能已收到，做过的不要重做。', '')).toBe(before.text)
  await at.host.wait(() => expect(at.rooms.waiting()).toMatchObject([{ kind: 'permit', member: '丙' }]))
})

it('查原因和做事都先查原文点名，认不出的不建话题也不派给默认岗位', async () => {
  const at = await setup()
  await at.rooms.update(at.key, { members: [...at.host.draft.members, { name: 'QA', kind: 'other', agent: 'codex' }],
    reply: { mode: 'member', name: '甲' } })
  for (const text of ['@QA2 核对', '@陌生人 核对', '请 @QA-2 核对']) await at.send({ kind: '查原因', text })
  await at.send({ text: '请 @QA2 核对' })
  await at.phone.start()
  expect.soft(at.sent).not.toHaveBeenCalled()
  expect.soft((await at.rooms.list()).rooms[0]!.threads).toHaveLength(1)
  expect((await at.status()).match(/请重新点名/gu)).toHaveLength(4)
})

it('复查空继续不能交给默认岗位', async () => {
  const at = await setup()
  await at.rooms.update(at.key, { reply: { mode: 'member', name: '甲' } })
  const thread = await at.rooms.newThread(at.key)
  await at.send({ kind: '继续', text: '' })
  await at.phone.start()
  expect(await at.status()).toContain('找不到要接着做的那一段')
  expect((await at.rooms.read(at.key, thread!))?.entries.some(e => e.type === 'turn')).toBe(false)
})

it('复查群登记成功但追加日志失败时的手机回执', async () => {
  const at = await setup()
  const { Book } = await import('../../src/main/rooms/store.ts')
  vi.spyOn(Book.prototype, 'append').mockRejectedValueOnce(new Error('磁盘满'))
  const id = await at.send({ text: '@甲 核对' })
  await at.phone.start()
  expect((await at.book()).receipts).toMatchObject([{ result: '收到，已开始：事 1', messages: [id] }])
  await at.host.wait(async () => expect((await at.rooms.read(at.key, id))?.entries.at(-1)).toMatchObject({ state: 'done' }))
  expect(at.host.sent()).toHaveLength(1)
})

it.each(['做事', '补充', '继续', '暂停'])('复查过期的%s按原编号补回执，不依赖末页', async kind => {
  const at = await setup()
  const thread = await at.send({ text: '@甲 等插话' })
  let pending = ''
  const create = at.rooms.newThread.bind(at.rooms)
  const capture = async () => { pending = await readFile(at.record, 'utf8') }
  if (kind === '做事') vi.spyOn(at.rooms, 'newThread').mockImplementationOnce(async (...args) => { await capture(); return create(...args) })
  await at.phone.start()
  await at.host.wait(() => expect(at.host.sent()).toHaveLength(1))
  if (kind !== '做事') {
    const send = at.rooms.send.bind(at.rooms), stop = at.rooms.stop.bind(at.rooms)
    if (kind === '暂停') vi.spyOn(at.rooms, 'stop').mockImplementationOnce(async (...args) => { await capture(); return stop(...args) })
    else at.sent.mockImplementationOnce(async message => { await capture(); return send(message) })
    await at.send({ kind, text: kind === '暂停' ? '' : '@甲 收尾' })
    await at.phone.scan()
  }
  const receipt = (await at.book()).receipts.at(-1)
  expect(receipt.result).toContain('收到')
  for (let i = 0; i < 61; i++) await at.host.send('备注', { thread })
  await writeFile(at.record, pending)
  at.clock.now += 13 * 3_600_000
  await at.host.restart()
  const calls = at.sent.mock.calls.length
  await at.start()
  expect((await at.book()).receipts.at(-1)).toEqual(receipt)
  expect(at.sent).toHaveBeenCalledTimes(calls)
})

it('复查登记之后发送之前换文件夹，不能派给新目录', async () => {
  const at = await setup()
  const send = at.rooms.send.bind(at.rooms)
  at.sent.mockImplementationOnce(async message => {
    expect(await at.rooms.update(at.key, { dir: at.host.options.home })).toMatchObject({ state: 'ok' })
    return send(message)
  })
  const id = await at.send({ text: '@甲 核对' })
  await at.phone.start()
  expect((await at.rooms.read(at.key, id))?.entries).toEqual([])
  expect(await at.status()).toContain('没收')
})

it('主群在别处接着做，手机有状态，不带会话编号和聊天内容', async () => {
  const { host, rooms, status, phone } = await setup()
  const at = Date.now()
  host.options.now = () => at - 60_000
  await host.send('@乙 不往手机传')
  await host.done()
  host.options.now = () => at
  const session = host.sent()[0].session
  await rooms.reportActivity([{ id: 'codex:/sessions/' + session, session, agent: 'codex', at, runningAt: at, place: 'other' }])
  await phone.start()
  expect(await status()).toContain('项目群（正在别处接着做）')
  expect(await status()).not.toContain(session)
  expect(await status()).not.toContain('不往手机传')
})
