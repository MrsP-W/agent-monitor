import { tmpdir } from 'node:os'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

it('委员会复用调度请求，推送可取消订阅，脚本不可用时拒绝批准和继续创建', async () => {
  const home = await mkdtemp(join(tmpdir(), 'committee-ipc-'))
  const host = await standaloneFixture(home)
  try {
    const inventory = JSON.parse(await readFile('tests/fixtures/monitor-ipc.json', 'utf8'))
    for (const file of ['main.cjs', 'preload.cjs']) {
      const code = await readFile(join(home, file), 'utf8')
      const actions = new Set([...code.matchAll(/["'](committee-[a-z-]+)["']/gu)].map(match => match[1]))
      expect(actions).toEqual(new Set(inventory.committeeActions))
    }
    const bridge = host.bridge.dispatch!.committee!, changed = vi.fn()
    const off = bridge.onChange(changed)
    host.window.webContents.send('monitor:committee-changed')
    off()
    host.window.webContents.send('monitor:committee-changed')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(await bridge.read()).toBeNull()
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-read')
    expect(await bridge.begin('测试', [])).toBeNull()
    expect(await bridge.meet('../', {})).toBe(false)
    expect(await bridge.drop('../')).toBe(false)
    expect(await bridge.setBot('../', 'test', 'add')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-set-bot', '../', 'test', 'add')
    const choice = { agent: 'claude' as const, model: 'opus', effort: 'default' }
    expect(await bridge.setProjectBot!('../', 'lead', choice)).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-set-project-bot', '../', 'lead', choice)
    expect(await bridge.checkName('../', '编号')).toBe('taken')
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-check-name', '../', '编号')
    expect(await bridge.approve('无效', '测试', home)).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-approve', '无效', '测试', home)
    expect(await bridge.resume('无效')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-resume', '无效')
    expect(await bridge.back('无效')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-resume', '无效', 'back')
    expect(await bridge.attach(new File(['文件'], '附件.txt'))).toBe('failed')
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-attach', expect.objectContaining({ name: '附件.txt' }))
  } finally {
    host.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
