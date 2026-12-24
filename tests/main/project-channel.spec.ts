import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { projectActions } from '../../src/shared/project.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

it('立项以后的动作走调度那条通道：清单、主程序、预加载三处一致，变化只告诉一声，没有的群一律不做', async () => {
  const home = await mkdtemp(join(tmpdir(), 'project-channel-'))
  const host = await standaloneFixture(home)
  try {
    const inventory = JSON.parse(await readFile('tests/fixtures/monitor-ipc.json', 'utf8'))
    expect(new Set(Object.values(projectActions))).toEqual(new Set(inventory.projectActions))
    for (const file of ['main.cjs', 'preload.cjs']) {
      const code = await readFile(join(home, file), 'utf8')
      expect(new Set([...code.matchAll(/["'](project-[a-z-]+)["']/gu)].map(match => match[1])), file).toEqual(new Set(inventory.projectActions))
    }
    const bridge = host.bridge.dispatch!.project!, changed = vi.fn(), off = bridge.onChange(changed)
    host.window.webContents.send('monitor:project-changed', 'dir:/甲')
    off()
    host.window.webContents.send('monitor:project-changed', 'dir:/甲')
    // 是哪个群不带给页面，页面自己重新取。
    expect(changed.mock.calls).toEqual([[]])
    expect(await bridge.read('dir:/没有')).toBeNull()
    expect(host.invoke).toHaveBeenLastCalledWith('monitor:dispatch', 'project-read', 'dir:/没有')
    expect(await bridge.setSite('dir:/没有', 'https://example.com', true)).toMatchObject({ state: 'failed' })
    expect(host.invoke).toHaveBeenLastCalledWith('monitor:dispatch', 'project-site', 'dir:/没有', 'https://example.com', true)
    // 不带群的几样照常能用。
    expect(await bridge.drafts()).toEqual([])
    expect(await bridge.backups()).toMatchObject({ items: [] })
    expect(await bridge.saveNote('idea', { text: '写到一半' })).toBe(true)
    expect(await bridge.notes()).toMatchObject([{ value: { text: '写到一半' } }])
  } finally {
    host.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

it('正在退出时别的都不收，他刚写的字照样存', async () => {
  const home = await mkdtemp(join(tmpdir(), 'project-channel-'))
  const host = await standaloneFixture(home)
  try {
    const bridge = host.bridge.dispatch!.project!
    await bridge.notes()
    host.app.emit('before-quit', { preventDefault() {} })
    expect(await bridge.backupNow()).toMatchObject({ state: 'failed' })
    expect(await bridge.saveNote('idea', { text: '关窗前最后几个字' })).toBe(true)
    // 还没存完时先不退，存完再退。
    const late = bridge.saveNote('idea', { text: '再加一句' }), wait = { preventDefault: vi.fn() }
    for (let i = 0; i < 1000 && !wait.preventDefault.mock.calls.length; i++) { host.app.emit('will-quit', wait); await Promise.resolve() }
    expect(wait.preventDefault).toHaveBeenCalledOnce()
    expect(await late).toBe(true)
    await vi.waitFor(() => expect(host.quit).toHaveBeenCalled())
  } finally {
    host.window.emit('closed')
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
