import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText } from '../../../src/shared/dispatch.ts'
import { roomCall } from '../../../src/main/rooms/ipc.ts'
import { standaloneFixture } from '../monitor-standalone-fixture.ts'
import { setup } from './setup.ts'

// 主进程会注册异常监听并改写 console.error。给每个模拟进程独立的事件和控制台。
vi.mock(import('node:vm'), async importOriginal => {
  const vm = await importOriginal()
  const runInNewContext: typeof vm.runInNewContext = (code, context, options) => {
    if (typeof context === 'object' && context.process) {
      context.process = Object.assign(new EventEmitter(), context.process)
      context.console = Object.create(context.console)
    }
    return vm.runInNewContext(code, context, options)
  }
  return { ...vm, runInNewContext }
})

test('主窗口启动、拒绝群动作和退出都不改群记录及附件', async () => {
  const { options, store, rooms, send, done, draft } = await setup()
  await send('@甲 开始')
  await done()
  await rooms.shutdown()
  const root = options.home
  await rename(store, join(root, 'rooms'))
  await mkdir(join(root, 'groups/files/旧群'), { recursive: true })
  await writeFile(join(root, 'groups/groups.json'), JSON.stringify({ ['dir:' + draft.dir]: { dir: draft.dir } }))
  await writeFile(join(root, 'groups/files/旧群/附件'), '原文')
  const snapshot = async () => {
    const files: Record<string, Buffer> = {}
    for (const name of ['rooms', 'groups']) {
      const base = join(root, name)
      for (const path of await readdir(base, { recursive: true })) {
        const file = join(base, path)
        if ((await stat(file)).isFile()) files[file] = await readFile(file)
      }
    }
    return files
  }
  const before = await snapshot()
  const host = await standaloneFixture(root)
  try {
    expect(host.bridge.dispatch).not.toHaveProperty('rooms')
    for (const action of ['room-create', 'room-remove', 'room-list']) expect(await host.invoke('monitor:dispatch', action, draft)).toBeNull()
    await host.bridge.dispatch!.committee!.read()
    const preventDefault = vi.fn()
    host.app.emit('before-quit', { preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(await snapshot()).toEqual(before)
  } finally { host.dispose() }
})

test('只收有效字段，附件按登记编号取，页面不能给路径或伪造手机和立项', async () => {
  const { rooms, key, thread, draft, options } = await setup()
  const call = (action: string, ...args: unknown[]) => roomCall(rooms, 'room-' + action, args)
  const msg = { key, thread, id: randomUUID(), text: '收到', shown: { to: [], access: 'ask', dir: draft.dir } }
  const bytes = new Uint8Array([1, 2, 3])
  const file = await call('attach', key, { name: '照片.png', bytes })
  expect(file).toMatchObject({ kind: 'image' })
  if (!file || typeof file !== 'object' || !('id' in file)) throw new Error('缺少附件编号')
  expect(await call('preview', file.id)).toContain('AQID')
  const open = vi.spyOn(options, 'openPath')
  for (const value of [randomUUID(), '/文件', '照片.png', 1]) {
    expect(await call('preview', value)).toBeNull()
    expect(await call('open-file', value)).toBe(false)
  }
  expect(open).not.toHaveBeenCalled()
  expect(await call('open-file', file.id)).toBe(true)
  expect(open).toHaveBeenCalledTimes(1)
  for (const bad of [{ path: '/文件' }, { name: '图', bytes: new Uint8Array(maxGroupFileBytes + 1) }, { name: '../图', bytes }, { name: '图', bytes: [1] }]) {
    expect(await call('attach', key, bad)).toBeNull()
  }
  for (const shown of [undefined, null, { ...msg.shown, dir: undefined }, { ...msg.shown, access: '别的' },
    { ...msg.shown, to: ['甲'] }, { ...msg.shown, to: [['甲', '未知']] }, { ...msg.shown, to: [['甲', 'claude', '多余']] }]) {
    expect(await call('send', { ...msg, shown })).toEqual({ state: 'failed' })
  }
  for (const bad of [{ text: 3 }, { text: '文'.repeat(maxGroupText + 1) }, { thread: 1 }, { id: '' }, { origin: 'phone' }, { lead: '甲' },
    { files: Array(maxGroupFiles + 1).fill(file.id) }, { files: ['/文件'] }]) {
    expect(await call('send', { ...msg, ...bad })).toEqual({ state: 'failed' })
  }
  expect(await call('send', { ...msg, files: [randomUUID()] })).toEqual({ state: 'attachment' })
  expect(await call('comment', key, randomUUID(), '没带编号')).toEqual({ state: 'failed' })
  for (const bad of [{ phone: 1 }, { caseId: '编号' }, { members: [{ ...draft.members[0], agent: '未知' }] }, { reply: { mode: '指定' } }, { dir: '相对路径' }]) {
    expect(await call('update', key, bad)).toEqual({ state: 'failed' })
  }
  expect(await roomCall(undefined, 'room-send', [msg])).toEqual({ state: 'failed' })
  expect(await call('send', { ...msg, files: [file.id] })).toMatchObject({ state: 'ok' })
})
