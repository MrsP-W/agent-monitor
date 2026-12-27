import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { roomCall } from '../../../src/main/rooms/ipc.ts'
import { setup } from './setup.ts'

async function pair(child = false) {
  const h = await setup({ access: 'all', name: '甲群' })
  const dir = child ? join(h.dir, '子项目') : h.dir
  if (child) mkdirSync(dir)
  const result = await h.rooms.create({ ...h.draft, dir, name: '乙群' })
  if (result.state !== 'ok') throw Error(result.state)
  const key = result.key, thread = (await h.rooms.list()).rooms.find(r => r.key === key)!.threads[0]!.id
  const other = (text: string) => h.send(text, { key, thread })
  const last = async () => (await h.rooms.read(key, thread))!.entries.at(-1)
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  return { ...h, second: { key, thread }, last, other }
}

test.each([false, true])('两群按项目排队，上下级 %s，同话题和只问问题不等', async child => {
  const h = await pair(child)
  await h.send('@乙 要写入 文件')
  await h.wait(async () => expect((await h.turns()).at(-1)?.text).toBe('已允许'))
  for (const name of ['甲', '乙', '丙']) {
    await h.other('@' + name + ' 这个项目是什么？')
    await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done' }))
  }
  await h.other('@乙 要写入 第二个')
  await h.wait(async () => expect(await h.last()).toMatchObject({ projectWait: '甲群 · 主群' }))
  expect((await h.rooms.list()).rooms.find(r => r.name === '乙群')!.threads[0]?.projectWait).toBe('甲群 · 主群')
  await h.rooms.stop(h.key, h.thread)
  await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done', text: '已允许' }))
  const records = readFileSync(join(h.dir, child ? '子项目' : '', '记录'), 'utf8')
  expect(records).toContain('重新读')
})

test('让出项目排队时，刚才自己留下的记录不算别处在做，前一件做完马上接上', async () => {
  const h = await pair()
  await h.other('@乙 要写入 文件')
  await h.wait(async () => expect(await h.last()).toHaveProperty('projectWait'))
  const session = h.sent().findLast(row => row.agent === 'codex')!.session as string, at = Date.now()
  await h.rooms.reportActivity([{ agent: 'codex', session, id: 'codex:/sessions/' + session + '.jsonl', place: 'cli', at, runningAt: at }])
  expect((await h.rooms.list()).rooms.find(r => r.key === h.second.key)!.threads[0]!.elsewhere).toBeUndefined()
  await h.rooms.stop(h.key, h.thread)
  await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done', text: '已允许' }))
})

test('排队可停、重开只续上还在等的', async () => {
  const h = await pair()
  for (const who of ['甲', '丙']) {
    await h.other('@' + who + ' 要写入 等待')
    await h.wait(async () => expect(await h.last()).toHaveProperty('projectWait'))
    if (who === '甲') {
      await h.rooms.stop(h.second.key, h.second.thread)
      expect(await h.last()).toMatchObject({ state: 'stopped' })
    }
  }
  await h.restart()
  await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done', text: '已允许' }))
  expect((await h.turns())[0]?.state).toBe('failed')
})

const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', args, { cwd, env: {
  PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
} })
function bytes(dir: string) {
  return Object.fromEntries(readdirSync(dir, { recursive: true }).sort().flatMap(name => {
    const path = join(dir, name.toString())
    return lstatSync(path).isFile() ? [[name, readFileSync(path).toString('hex')]] : []
  }))
}
async function repo() {
  const h = await setup({ access: 'all' })
  const file = (name: string) => join(h.dir, name)
  git(h.dir, 'init', '-q', '--template=')
  writeFileSync(file('.gitignore'), '记录\n密码\n')
  writeFileSync(file('原件'), '暂存')
  git(h.dir, 'add', '.')
  git(h.dir, '-c', 'user.name=测试', '-c', 'user.email=test@example.org', 'commit', '-qm', '首次')
  writeFileSync(file('原件'), '没有提交')
  writeFileSync(file('密码'), '不能存')
  return { ...h, file }
}

test('退回只改还能对上的文件，未提交、权限、二进制、改名、外链和项目 .git 都能保住，退回也可撤销', async () => {
  const { rooms, key, thread, dir, file, send, wait, trace, turns, restart, sent, done } = await repo()
  const outside = file('../外面')
  writeFileSync(outside, '不动')
  symlinkSync(outside, file('链接'))
  chmodSync(file('原件'), 0o640)
  writeFileSync(file('旧名'), Buffer.from([0, 255]))
  const before = bytes(file('.git'))
  await send('@甲 要写入 守住')
  await wait(() => expect(trace().some(p => p.holding)).toBe(true))
  writeFileSync(file('原件'), '新内容')
  chmodSync(file('原件'), 0o755)
  renameSync(file('旧名'), file('新名'))
  rmSync(file('链接'))
  symlinkSync('新名', file('链接'))
  writeFileSync(file('密码'), '忽略')
  writeFileSync(file('后改'), '第一版')
  await rooms.stop(key, thread)
  await restart()
  writeFileSync(file('后改'), '保留')
  const turn = (await turns())[0]!
  expect(turn.changes?.count).toBe(5)
  expect((await rooms.changedFiles(key, turn.id))?.sort()).toEqual(['原件','旧名','新名','链接','后改'].sort())
  const plan = await rooms.previewUndo(key, turn.id)
  expect(plan.skipped).toEqual(['后改'])
  expect(await rooms.undo(key, turn.id, plan.token!)).toMatchObject({ count: 4 })
  expect(readFileSync(file('原件'), 'utf8')).toBe('没有提交')
  expect(lstatSync(file('原件')).mode & 0o777).toBe(0o640)
  expect(readFileSync(file('旧名'))).toEqual(Buffer.from([0,255]))
  expect(existsSync(file('新名'))).toBe(false)
  expect(readlinkSync(file('链接'))).toBe(outside)
  expect(readFileSync(outside, 'utf8')).toBe('不动')
  expect(readFileSync(file('后改'), 'utf8')).toBe('保留')
  const back = (await turns()).at(-1)!
  expect(back.text).toBe('已退回这次改动，共 4 个文件')
  const reverse = await rooms.previewUndo(key, back.id)
  expect(await rooms.undo(key, back.id, reverse.token!)).toMatchObject({ count: 4 })
  expect(readFileSync(file('原件'), 'utf8')).toBe('新内容')
  expect(bytes(join(dir, '.git'))).toEqual(before)
  await send('@甲 看看')
  await done()
  expect(sent().at(-1).text).toContain('退回')
})

test('确认以后换成指向外面的目录和改过的文件都不能覆盖', async () => {
  const h = await repo()
  mkdirSync(h.file('目录'))
  writeFileSync(h.file('目录/文'), '旧')
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  rmSync(h.file('目录/文'))
  writeFileSync(h.file('原件'), '新')
  const id = (await h.turns())[0]!.id
  await h.rooms.stop(h.key, h.thread)
  const call = (action: string, ...args: string[]) => roomCall(h.rooms, action, [h.key, id, ...args])
  expect(await call('room-changed-files')).toContain('目录/文')
  expect(await call('room-undo', '../外面')).toBeNull()
  const plan = await call('room-preview-undo') as { token: string }
  renameSync(h.file('目录'), h.file('../外面'))
  symlinkSync(h.file('../外面'), h.file('目录'))
  writeFileSync(h.file('原件'), '后来')
  expect(await call('room-undo', plan.token)).toMatchObject({ count: 0, skipped: expect.arrayContaining(['原件', '目录/文']) })
  expect(await call('room-undo', plan.token)).toMatchObject({ reason: '请重新核对文件' })
  expect(existsSync(h.file('../外面/文'))).toBe(false)
  expect(readFileSync(h.file('原件'), 'utf8')).toBe('后来')
  expect((await h.rooms.previewUndo(h.key, id)).skipped).toContain('目录/文')
})

test('等回答十分钟后让下一群开工，回答后重读再继续', async () => {
  const h = await pair()
  let now = Date.now()
  h.options.now = () => now
  await h.send('@乙 记事项')
  await h.wait(() => expect(h.rooms.waiting()).toHaveLength(1))
  await h.rooms.stop(h.key, h.thread, (await h.turns())[0]!.id)
  await h.other('@丙 要写入 接力')
  await h.wait(async () => expect(await h.last()).toHaveProperty('projectWait'))
  now += 601000
  await h.rooms.wake()
  await h.wait(async () => expect(await h.last()).toMatchObject({ text: '已允许' }))
  await h.rooms.answer(h.key, h.rooms.waiting()[0]!.id, '好')
  await h.done()
  expect(h.sent().at(-1).text).toContain('重新读')
})

test('退回、撤销均须先核对项目占用，保留新提交、钩子和忽略的文件', async () => {
  const h = await repo()
  mkdirSync(h.file('.git/info'), { recursive: true })
  writeFileSync(h.file('.git/info/exclude'), '本机密码\n')
  writeFileSync(h.file('本机密码'), '不应保存')
  const dir = h.file('.git/hooks')
  mkdirSync(dir)
  for (const hook of ['post-index-change', 'reference-transaction']) {
    writeFileSync(join(dir, hook), '#!/bin/sh\ntouch 钩子执行了', { mode: 0o755 })
  }
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  expect(existsSync(h.file('钩子执行了'))).toBe(false)
  writeFileSync(h.file('新文件'), '内容')
  git(h.dir, '-c', 'core.hooksPath=/dev/null', 'add', '新文件')
  git(h.dir, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=测试', '-c', 'user.email=test@example.org', 'commit', '-qm', '用户提交')
  const bytesBefore = bytes(h.file('.git'))
  await h.rooms.stop(h.key, h.thread)
  const turn = (await h.turns())[0]!
  expect(turn.changes).toMatchObject({ count: 1, committed: true })
  const plan = await h.rooms.previewUndo(h.key, turn.id)
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().filter(p => p.holding)).toHaveLength(2))
  expect((await h.rooms.undo(h.key, turn.id, plan.token!)).reason).toContain('正在改')
  expect(existsSync(h.file('新文件'))).toBe(true)
  await h.rooms.stop(h.key, h.thread)
  expect(existsSync(h.file('钩子执行了'))).toBe(false)
  expect(bytes(h.file('.git'))).toEqual(bytesBefore)
  expect(git(join(h.store, '..', 'undo-history', turn.changes!.id), 'ls-tree', '-rz', 'before').toString()).not.toContain('密码')
})

test('项目太大或只有子项目没有仓库时说明原因，不耽搁助手', async () => {
  const h = await setup({ access: 'all' })
  const check = async (reason: string) => {
    await h.send('@乙 要写入 文件')
    await h.done()
    expect((await h.turns()).at(-1)?.changes?.reason).toContain(reason)
  }
  git(h.dir, 'init', '--template=', '-q', '小项目')
  await check('没有独立')
  git(h.dir, 'init', '--template=', '-q')
  renameSync(join(h.dir, '小项目'), join(h.dir, '../挪走'))
  const large = join(h.dir, '大文件')
  writeFileSync(large, '')
  truncateSync(large, 1024 * 1024 * 1024)
  await check('太大')
})

test('实测第一次动手多等的时间和过期清理', async () => {
  const { ProjectHistory } = await import('../../../src/main/rooms/project-history.ts')
  const h = await repo()
  let now = Date.now()
  const root = join(h.store, '..', 'undo-history')
  const history = new ProjectHistory(root, () => now)
  for (const n of [0, 3000]) {
    for (let i = 0; i < n; i++) writeFileSync(h.file('文件' + i), '尚未提交' + i)
    const times = []
    for (let i = 0; i < 3; i++) {
      const start = performance.now()
      const work = await history.begin(h.dir)
      times.push(Math.round(performance.now() - start))
      expect(work.before?.files).toHaveLength(n + 2)
      writeFileSync(h.file('原件'), '下次' + i)
      const result = await history.finish(work)
      expect(result?.count).toBe(1)
    }
    console.log(n ? '三千个未提交文件，毫秒' : '小项目，毫秒', times)
  }
  now += 15 * 86400_000
  await history.clean()
  expect(readdirSync(root)).toEqual([])
})

test('只读岗位不等。前一群断开后，已经排队的岗位能动手', async () => {
  const h = await pair()
  const members = h.draft.members.map(m => m.agent === 'antigravity' ? { ...m, readOnly: true as const } : m)
  await h.rooms.update(h.second.key, { members })
  await h.other('@丙 看看进展')
  await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done' }))
  await h.other('@乙 要写入 等待')
  await h.wait(async () => expect(await h.last()).toHaveProperty('projectWait'))
  const owner = h.trace().find(row => row.agent === 'claude' && row.pid)
  process.kill(owner.pid, 'SIGTERM')
  await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done', text: '已允许' }))
  expect((await h.turns())[0]).toMatchObject({ state: 'failed', problem: 'lost' })
})

test('没改文件不显示退回。删除外链再退回只恢复链接本身', async () => {
  const h = await repo()
  await h.send('@乙 要写入 文件')
  await h.done()
  expect((await h.turns())[0]).not.toHaveProperty('changes')
  const outside = h.file('../外部文件')
  writeFileSync(outside, '保留')
  symlinkSync(outside, h.file('外链'))
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  rmSync(h.file('外链'))
  await h.rooms.stop(h.key, h.thread)
  const id = (await h.turns()).at(-1)!.id
  const preview = await h.rooms.previewUndo(h.key, id)
  expect(preview.files).toEqual(['外链'])
  expect(await h.rooms.undo(h.key, id, preview.token!)).toMatchObject({ count: 1 })
  expect(readlinkSync(h.file('外链'))).toBe(outside)
  expect(readFileSync(outside, 'utf8')).toBe('保留')
})

test('别群正在改时能问进展，问句里要求改文件仍要排队', async () => {
  const h = await pair()
  await h.other('@丙 帮我看看现在做到哪了')
  await h.wait(async () => expect(await h.last()).toMatchObject({ state: 'done' }))
  await h.other('@丙 请帮我把页面改好，可以吗？')
  await h.wait(async () => expect(await h.last()).toHaveProperty('projectWait'))
  await h.rooms.stop(h.second.key, h.second.thread)
})

test('等许可超过十分钟，续做沿用原回合也能分别退回两段，中间别人改的不算进去', async () => {
  const h = await repo()
  let now = Date.now()
  h.options.now = () => now
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  writeFileSync(h.file('前段'), '甲')
  await h.rooms.update(h.key, { access: 'ask' })
  await h.send('@乙 要写入 守住')
  await h.wait(() => expect(h.rooms.waiting()).toHaveLength(1))
  await h.rooms.stop(h.key, h.thread, (await h.turns())[0]!.id)
  now += 601000
  await h.rooms.wake()
  const first = (await h.turns()).find(t => t.changes)!
  expect(first.changes?.count).toBe(1)
  writeFileSync(h.file('中间'), '别人')
  await h.rooms.update(h.key, { access: 'all' })
  await h.wait(() => expect(h.trace().filter(p => p.holding)).toHaveLength(2))
  writeFileSync(h.file('后段'), '乙')
  await h.rooms.stop(h.key, h.thread)
  const turns = (await h.turns()).filter(t => t.changes)
  expect(turns).toHaveLength(2)
  expect(await h.rooms.changedFiles(h.key, first.id)).toEqual(['前段'])
  expect(await h.rooms.changedFiles(h.key, turns.find(t => t.id !== first.id)!.id)).toEqual(['后段'])
})

test('快捷路径和真实项目共用排队，两个内嵌仓库跳过，大文件内容可退回和撤销', async () => {
  const h = await repo()
  const link = h.file('../快捷路径')
  symlinkSync(h.dir, link)
  for (const name of ['子一','子二']) {
    git(h.dir, 'init', '--template=', '-q', name)
    writeFileSync(h.file(name + '/子文件'), '独立')
  }
  const data = Buffer.alloc(6 * 1024 * 1024, 7)
  writeFileSync(h.file('大文件'), data)
  const second = await h.rooms.create({ ...h.draft, name: '另一群', dir: link })
  expect(second.state).toBe('ok')
  if (second.state !== 'ok') return
  const other = (await h.rooms.list()).rooms.find(r => r.key === second.key)!
  expect(other.dir).toBe(h.dir)
  expect((await h.rooms.project(link))?.dir).toBe(h.dir)
  await h.send('@甲 要写入 守住')
  await h.wait(() => expect(h.trace().some(p => p.holding)).toBe(true))
  await h.send('@乙 要写入 文件', { key: second.key, thread: other.threads[0]!.id })
  await h.wait(async () => expect((await h.rooms.list()).rooms.find(r => r.key === second.key)!.threads[0]?.projectWait).toBeTruthy())
  await h.rooms.stop(second.key, other.threads[0]!.id)
  writeFileSync(h.file('子一/子文件'), '保留')
  writeFileSync(h.file('大文件'), Buffer.alloc(data.length, 9))
  await h.rooms.stop(h.key, h.thread)
  const turn = (await h.turns())[0]!
  expect(turn.changes).toMatchObject({ count: 1, nested: 2 })
  const undo = async (id: string) => {
    const plan = await h.rooms.previewUndo(h.key, id)
    expect(plan.files).toEqual(['大文件'])
    expect((await h.rooms.undo(h.key, id, plan.token!)).count).toBe(1)
  }
  await undo(turn.id)
  expect(readFileSync(h.file('大文件')).equals(data)).toBe(true)
  await undo((await h.turns()).at(-1)!.id)
  expect(readFileSync(h.file('大文件'))[0]).toBe(9)
  expect(readFileSync(h.file('子一/子文件'), 'utf8')).toBe('保留')
})

test('占用超过 2 GiB 从最早的清起，正在做的和最近的保留', async () => {
  const { ProjectHistory } = await import('../../../src/main/rooms/project-history.ts')
  const h = await repo()
  const root = join(h.store, '..', 'undo-history')
  const history = new ProjectHistory(root, Date.now)
  const active = await history.begin(h.dir)
  const old = await history.begin(h.dir)
  writeFileSync(h.file('原件'), '早')
  await history.finish(old)
  const latest = await history.begin(h.dir)
  writeFileSync(h.file('原件'), '晚')
  await history.finish(latest)
  // 退回时解包的临时文件会改变目录时间，不应把老记录变成最新记录。
  writeFileSync(join(root, old.id, '临时文件'), '核对')
  vi.spyOn(history as any, 'usage').mockResolvedValue(new Map([active, old, latest].map(w => [w.id, 800 * 1024 * 1024])))
  await history.clean()
  expect(readdirSync(root).sort()).toEqual([active.id, latest.id].sort())
})

test('只测存一份也能传快捷路径，保持大小和修改时间的大文件变更仍可识别', async () => {
  const { projectFiles } = await import('../../../src/main/rooms/project-files.ts')
  const h = await repo(), dir = h.file('../快捷路径'), backup = h.file('../保存')
  symlinkSync(h.dir, dir)
  const path = h.file('素材'), stamp = new Date(1700000000000)
  const { utimesSync } = await import('node:fs')
  writeFileSync(path, Buffer.alloc(256 * 1024, 1))
  utimesSync(path, stamp, stamp)
  const before = await projectFiles(dir, backup, 'before')
  writeFileSync(path, Buffer.alloc(256 * 1024, 2))
  utimesSync(path, stamp, stamp)
  const after = await projectFiles(dir, backup, 'after')
  expect(after.identity).toBe(before.identity)
  expect(new Map(before.files).get('素材')).not.toEqual(new Map(after.files).get('素材'))
})
