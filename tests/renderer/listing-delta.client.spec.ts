// @vitest-environment jsdom
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import type { MonitorBridge, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

const line = (value: unknown) => `${JSON.stringify(value)}\n`
// 读盘是真实的异步操作，假时钟推进后要等它们真正完成。
async function settle(done: () => boolean) {
  for (let spin = 0; spin < 2000 && !done(); spin++) {
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(20)
  }
  expect(done()).toBe(true)
  for (let spin = 0; spin < 50; spin++) await new Promise(resolve => setImmediate(resolve))
}

it('只发变化的新版与每次整份的旧版吃同一串日志事件，逐轮清单、健康状态、画面和托盘提醒一致，回复字节更少', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-listing-delta-'))
  const dir = join(home, '.claude/projects/demo')
  await mkdir(dir, { recursive: true })
  const now = Date.now()
  const path = (name: string) => join(dir, name + '.jsonl')
  const ask = (id: string, question: string, at: number) => line({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question }] } },
  ] } })
  for (const name of ['a', 'b']) await writeFile(path(name), line({ type: 'user', timestamp: now, message: { content: '开始 ' + name } }))
  vi.useFakeTimers({ now, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.stubGlobal('Uint8Array', new TextEncoder().encode('').constructor)
  const { standaloneFixture } = await import('../main/monitor-standalone-fixture.ts')
  const noWatch = () => { throw new Error('无文件监听') }
  const fresh = await standaloneFixture(home, noWatch)
  const full = await standaloneFixture(home, noWatch)
  const bytes = { fresh: [] as number[], full: [] as number[] }
  const measure = (host: typeof fresh, key: keyof typeof bytes, forget: boolean) => {
    host.invoke.mockImplementation(async (name: string, ...args: unknown[]) => {
      // 旧版每次都要整份：不带已应用版本号，主进程只能回整份清单。
      const reply = await host.handlers.get(name)!(host.event, ...(name === 'monitor:files' && forget ? [args[0], args[1], undefined] : args))
      if (name === 'monitor:files') bytes[key].push(JSON.stringify(reply).length)
      return reply
    })
  }
  measure(fresh, 'fresh', false)
  measure(full, 'full', true)
  const rounds = { fresh: [] as unknown[], full: [] as unknown[] }
  const snapshots = { fresh: [] as MonitorSnapshot[], full: [] as MonitorSnapshot[] }
  const wrap = (host: typeof fresh, key: keyof typeof rounds): MonitorBridge => ({
    ...host.bridge, processes: async () => null, usage: async () => null,
    files: async () => {
      const files = await host.bridge.files()
      // 两个主进程各自扫描目录，先后顺序不固定；同一进程内的顺序由 listing-delta.spec 的随机测试逐项核对。
      rounds[key].push({ files: [...files].sort((a, b) => a.path.localeCompare(b.path)), health: await host.bridge.health() })
      return files
    },
  })
  const stops: (() => void)[] = []
  try {
    for (const [host, key] of [[fresh, 'fresh'], [full, 'full']] as const) {
      host.window.emit('ready-to-show')
      // 失焦后主进程每 10 秒推一次保底采样，测试靠它驱动每一轮。
      host.window.focused = false
      host.window.emit('blur')
      Object.assign(document.documentElement.dataset, host.pageDocument.documentElement.dataset)
      vi.stubGlobal('dshDesktop', { generationMonitor: wrap(host, key) })
      stops.push(startMonitor(snapshot => { snapshots[key].push(snapshot) }))
    }
    const events: (() => Promise<unknown>)[] = [
      async () => {},
      () => appendFile(path('a'), ask('q1', '继续处理吗？', now + 1)),
      () => writeFile(path('c'), ask('q2', '要删掉旧文件吗？', now + 2)),
      () => rm(path('b')),
      () => rename(path('c'), path('d')),
      () => appendFile(path('a'), line({ type: 'user', timestamp: now + 3, message: { content: [{ type: 'tool_result', tool_use_id: 'q1', content: '继续' }] } })),
      () => writeFile(path('a'), line({ type: 'user', timestamp: now + 4, message: { content: '重写' } })),
      async () => {},
    ]
    const hosts = { fresh, full }
    const state = (key: keyof typeof snapshots) => ({
      listing: rounds[key].at(-1),
      view: snapshots[key].at(-1)?.sessions.map(session => [session.id, session.title, session.status, session.attention?.kind]).sort(),
      notices: hosts[key].notify.mock.calls, title: hosts[key].title.mock.calls.at(-1),
    })
    for (const event of events) {
      await event()
      const before = { fresh: rounds.fresh.length, full: rounds.full.length }
      await vi.advanceTimersByTimeAsync(10_000)
      await settle(() => rounds.fresh.length > before.fresh && rounds.full.length > before.full &&
        snapshots.fresh.length > 0 && snapshots.full.length > 0 && JSON.stringify(state('fresh')) === JSON.stringify(state('full')))
      // 每一轮的最新清单和健康状态、画面上的会话和托盘提醒都一致。清单先到、画面后更新，慢机器上要等两边都更新完。
      expect(state('fresh')).toEqual(state('full'))
    }
    // 中途多扫的次数两边可以不同，最后的画面必须是改写后的内容。
    expect(state('fresh').view?.find(([id]) => String(id).endsWith('/a.jsonl'))?.[1]).toBe('重写')
    // 题目真的经过了托盘；改名后的日志按新会话再提醒一次，两版相同。
    expect(fresh.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['继续处理吗？', '要删掉旧文件吗？', '要删掉旧文件吗？'])
    const average = (list: number[]) => list.reduce((total, value) => total + value, 0) / list.length
    expect(average(bytes.fresh.slice(1))).toBeLessThan(average(bytes.full.slice(1)) / 2)
  } finally {
    for (const stop of stops) stop()
    fresh.dispose(); full.dispose(); vi.useRealTimers(); vi.unstubAllGlobals()
    delete document.documentElement.dataset.foreground
    delete document.documentElement.dataset.visible
    await rm(home, { recursive: true, force: true })
  }
})
