import { randomUUID } from 'node:crypto'
import { committeeCase } from './record-fixture.ts'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-meet', '../', {})
    const research = { question: '市面上有哪些产品？', deep: true }
    for (const choice of [research, null]) {
      expect(await bridge.lookup('../', choice)).toBe(false)
      expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-lookup', '../', choice)
    }
    expect(await bridge.handoff('../')).toBe('failed')
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-handoff', '../')
    expect(await bridge.openFolder('../')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-open-folder', '../')
    expect(await bridge.drop('../')).toBe(false)
    expect(await bridge.setBot('../', 'test', 'add')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-set-bot', '../', 'test', 'add')
    const choice = { agent: 'claude' as const, model: 'opus', effort: 'default' }
    expect(await bridge.setProjectBot('../', 'lead', choice)).toBe('failed')
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-set-project-bot', '../', 'lead', choice)
    expect(await bridge.checkName('../', '编号')).toBe('taken')
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-check-name', '../', '编号')
    expect(await bridge.approve('无效', '测试', home, 'local')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-approve', '无效', '测试', home, 'local')
    expect(await bridge.tryFirst('无效', 'start')).toBe(false)
    expect(host.invoke).toHaveBeenCalledWith('monitor:dispatch', 'committee-try-first', '无效', 'start')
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

it('交接直接检查本机主会话，排除子任务和子目录，扫描后读取立项也能认出接手的会话', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'committee-session-')))
  const logs = join(home, '.claude/projects/测试'), sessions = join(home, '.claude/sessions')
  const items = [committeeCase('started'), committeeCase('started')]
  for (const [index, item] of items.entries()) {
    const name = '网店' + index, dir = join(home, name), store = join(home, 'committee', item.id)
    item.approved = { name, dir, at: 1 }
    for (const path of [store, join(dir, '.git'), logs, sessions]) await mkdir(path, { recursive: true })
    await writeFile(join(dir, '.git/monitor-case'), item.id)
    await writeFile(join(store, 'case.json'), JSON.stringify(item))
  }
  const log = async (cwd: string, isSidechain = false) => {
    const sessionId = randomUUID()
    await writeFile(join(logs, sessionId + '.jsonl'), JSON.stringify({ type: 'user', cwd, sessionId, isSidechain, message: { content: '开始' }, timestamp: new Date().toISOString() }) + '\n')
    return sessionId
  }
  const { id, approved } = items[0]!, dir = approved!.dir
  await log(dir, true)
  await log(join(dir, '子目录'))
  const host = await standaloneFixture(home)
  try {
    const bridge = host.bridge.dispatch!.committee!
    await bridge.read()
    expect(await host.invoke('monitor:open-external', 'claude://code/new')).toBe(false)
    expect(await bridge.openFolder(id)).toBe(true)
    expect(host.openPath).toHaveBeenCalledWith(dir)
    expect(await bridge.handoff(id)).toBe('opened')
    expect(host.openExternal).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('claude://code/new?folder=' + encodeURIComponent(dir) + '&q='))
    const sessionId = await log(dir), hostSessionId = 'local_' + randomUUID()
    await writeFile(join(sessions, '123.json'), JSON.stringify({ sessionId, hostSessionId }))
    expect(await bridge.handoff(id)).toBe('existing')
    expect(host.openExternal).toHaveBeenLastCalledWith('claude://code/continue?session=' + hostSessionId)
    expect(await bridge.handoff(items[1]!.id)).toBe('opened')
    const other = await log(items[1]!.approved!.dir)
    await host.bridge.files()
    const snapshot = await bridge.read()
    expect(snapshot!.cases.map(item => item.approved?.handoff?.session)).toEqual(expect.arrayContaining(
      [sessionId, other].map(key => 'claude:' + join(logs, key + '.jsonl'))))
  } finally {
    host.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
