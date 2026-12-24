import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import childProcess from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CodexBarRecovery } from '../../src/main/codexbar-recovery.ts'
import type { LocalUsageSnapshot } from '../../src/main/ipc.ts'
import { pollMonitor } from '../../src/renderer/workbench/monitor/poll.ts'
import { usageAlertReport, usageStatus } from '../../src/renderer/workbench/monitor/usage-alerts.ts'
import { USAGE_STALE_MS } from '../../src/shared/usage-alerts.ts'
import { standaloneFixture, writeWidgetQuota } from './monitor-standalone-fixture.ts'

const minute = 60_000
const noMatch = Object.assign(new Error('没有匹配进程'), { code: 1 })
const missingBundle = Object.assign(new Error('打开失败'), { code: 1, stderr: "Unable to find application with bundle identifier 'com.steipete.codexbar'" })
const check = ['/usr/bin/pgrep', [...(process.getuid ? ['-u', String(process.getuid())] : []), '-x', 'CodexBar'], { timeout: 10_000 }] as const
const open = ['/usr/bin/open', ['-g', '-b', 'com.steipete.codexbar'], { timeout: 10_000 }] as const
function reading(observedAt: number): LocalUsageSnapshot {
  return { claude: { quotas: [{ source: 'codexbar', observedAt, usedPercent: 25 }] } }
}

it('只用最近的有效额度读数，超过过期阈值且进程退出才打开，满十分钟才能再试', async () => {
  let now = Date.now()
  const initial = now
  const run = vi.fn(async (file: string) => { if (file === check[0]) throw noMatch })
  const notify = vi.fn(() => true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  await recovery.observe({ widgetUpdatedAt: now - USAGE_STALE_MS - 1 }, now)
  await recovery.observe({ ...reading(now - USAGE_STALE_MS), codex: reading(now - USAGE_STALE_MS - minute).claude! }, now)
  expect(run).not.toHaveBeenCalled()
  now++
  await recovery.observe({ widgetUpdatedAt: now }, now)
  expect(run.mock.calls).toEqual([check, open])
  now += 3 * minute - 1
  await recovery.observe({}, now)
  expect(notify).not.toHaveBeenCalled()
  now++
  await recovery.observe({}, now)
  expect(notify.mock.calls).toEqual([['unrecovered', initial - USAGE_STALE_MS]])
  await recovery.observe(reading(initial - USAGE_STALE_MS), now)
  expect(notify.mock.calls).toEqual([['unrecovered', initial - USAGE_STALE_MS]])
  now += 7 * minute - 1
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open])
  now++
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check, open])
  expect(notify).toHaveBeenCalledOnce()
  now += 20 * minute
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check, open])
  await recovery.observe(reading(now), now)
  now += USAGE_STALE_MS + 1
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check, open, check, open])
})

it.each(['恢复', '退出'])('并发采样只检查一次，%s后的旧检查或旧打开结果不能触发动作', async action => {
  const now = Date.now()
  const stale = reading(now - USAGE_STALE_MS - 1)
  for (const command of [check, open]) {
    const pending = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const run = vi.fn(async (file: string) => {
      if (file === command[0]) {
        started.resolve()
        return pending.promise
      }
      throw noMatch
    })
    const notify = vi.fn(() => true)
    const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
    const first = recovery.observe(stale, now)
    await started.promise
    await recovery.observe(stale, now)
    if (action === '退出') recovery.dispose()
    else await recovery.observe(reading(now), now)
    pending.reject(noMatch)
    await first
    await recovery.observe(stale, now)
    expect(run.mock.calls).toEqual(command === check ? [check] : [check, open])
    expect(notify).not.toHaveBeenCalled()
  }
})

it.each([
  ['出错', Object.assign(new Error('检查失败'), { code: 2 })],
  ['超时', Object.assign(new Error('检查超时'), { killed: true, code: 1 })],
] as const)('进程检查%s不尝试打开，下一次检查可以继续', async (_, error) => {
  const now = Date.now()
  const run = vi.fn().mockRejectedValueOnce(error)
    .mockRejectedValueOnce(noMatch).mockResolvedValueOnce(undefined)
  const notify = vi.fn(() => true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  await recovery.observe(reading(now - USAGE_STALE_MS - 1), now)
  expect(run.mock.calls).toEqual([check])
  expect(notify).not.toHaveBeenCalled()
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, check, open])
})

it('重开后三分钟内读到新鲜额度就取消提醒，下次断更可再次打开', async () => {
  let now = Date.now()
  const run = vi.fn(async (file: string) => { if (file === check[0]) throw noMatch })
  const notify = vi.fn(() => true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  await recovery.observe(reading(now - USAGE_STALE_MS - 1), now)
  now += 2 * minute
  await recovery.observe(reading(now), now)
  now += minute
  await recovery.observe({}, now)
  expect(notify).not.toHaveBeenCalled()
  expect(run.mock.calls).toEqual([check, open])
  now += USAGE_STALE_MS
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check, open])
  expect(notify).not.toHaveBeenCalled()
})

it.each([true, false])('SQLite 晚 200ms 返回，按快照是否在满三分钟前读完（%s）判定恢复', async beforeDeadline => {
  const home = await mkdtemp(join(tmpdir(), 'codexbar-read-time-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  let quotaAt = now - USAGE_STALE_MS - 1
  let holdWidget = false
  let finishWidget!: () => void
  const read = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
    const done = args.at(-1)
    if (args[0] !== '/bin/sh' || typeof done !== 'function') throw new Error('预期读取额度快照')
    finishWidget = () => done(null, JSON.stringify({ entries: [
      { provider: 'codex', updatedAt: new Date(quotaAt).toISOString(), primary: { usedPercent: 50 } },
    ] }), '')
    if (!holdWidget) finishWidget()
    return new childProcess.ChildProcess()
  })
  onTestFinished(() => read.mockRestore())
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  host.codexBarRun.mockRejectedValueOnce(noMatch)
  await host.bridge.usage()
  await vi.waitFor(() => expect(host.codexBarRun.mock.calls).toEqual([check, open]))
  const worker = Promise.withResolvers<Worker>()
  const post = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker) { worker.resolve(this) })
  onTestFinished(() => post.mockRestore())
  host.window.emit('ready-to-show')
  now += 3 * minute - 100
  holdWidget = !beforeDeadline
  const sample = host.bridge.usage()
  const sqlite = await worker.promise
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(host.notify).not.toHaveBeenCalled()
  now += 200
  if (holdWidget) {
    finishWidget()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  // 门槛后 100ms 旧读数已经判定，150ms 时下一次快照确认恢复，200ms 时 SQLite 才返回。
  expect(host.notify).toHaveBeenCalledTimes(beforeDeadline ? 0 : 1)
  now += 50
  quotaAt = now
  holdWidget = false
  host.window.hide()
  await host.bridge.usage()
  now += 50
  sqlite.emit('message', { state: 'missing' })
  await sample
  expect(host.notify).toHaveBeenCalledTimes(beforeDeadline ? 0 : 1)
})

it.each(['空条目', '无有效额度', 'ENOENT'])('重开后快照持续为%s，满三分钟提醒一次', async outcome => {
  const home = await mkdtemp(join(tmpdir(), 'codexbar-empty-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  await mkdir(join(home, 'Applications/CodexBar.app'), { recursive: true })
  const stale = new Date(now - USAGE_STALE_MS - 1).toISOString()
  let initial = true
  const read = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
    const done = args.at(-1)
    if (args[0] !== '/bin/sh' || typeof done !== 'function') throw new Error('预期读取额度快照')
    if (!initial && outcome === 'ENOENT') done(new Error('快照不存在'), '', 'No such file or directory')
    else {
      const entries = initial ? [{ provider: 'claude', updatedAt: stale, primary: { usedPercent: 25 } }]
        : outcome === '空条目' ? [] : [{ provider: 'claude', updatedAt: new Date(now).toISOString() }]
      done(null, JSON.stringify({ entries }), '')
    }
    return new childProcess.ChildProcess()
  })
  onTestFinished(() => read.mockRestore())
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  host.codexBarRun.mockRejectedValueOnce(noMatch)
  await host.bridge.usage()
  await vi.waitFor(() => expect(host.codexBarRun.mock.calls).toEqual([check, open]))
  initial = false
  now += 3 * minute - 1
  await host.bridge.usage()
  expect(host.notify).not.toHaveBeenCalled()
  now++
  await host.bridge.usage()
  expect(host.notify).toHaveBeenCalledOnce()
  for (let i = 0; i < 30; i++) {
    now += 30_000
    await host.bridge.usage()
  }
  expect(host.notify).toHaveBeenCalledOnce()
  expect(host.codexBarRun.mock.calls.filter(([file]) => file === open[0])).toHaveLength(1)
})

it.each([
  [missingBundle, '剩余额度由 CodexBar 提供。装上并打开它后，这里会显示各家还剩多少。'],
  [Object.assign(new Error('打开超时'), { killed: true }), 'CodexBar 无法自动打开，额度数据停了。请手动打开 CodexBar。'],
] as const)('恢复失败与原断更提醒共用名额，新鲜快照后按实际失败原因通知：%s', async (error, body) => {
  const home = await mkdtemp(join(tmpdir(), 'codexbar-recovery-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  onTestFinished(() => clock.mockRestore())
  const staleSince = now - 35 * minute
  await writeWidgetQuota(home, staleSince)
  host.codexBarRun.mockRejectedValueOnce(noMatch)
  await host.bridge.usage()
  await vi.waitFor(() => expect(host.codexBarRun.mock.calls).toEqual([check, open]))
  await host.bridge.reportUsageAlerts([])
  await host.bridge.reportUsageAlerts([{ kind: 'stale', staleSince }])
  now += 3 * minute - 1
  await host.bridge.usage()
  expect(host.notify).not.toHaveBeenCalled()
  now++
  await host.bridge.usage()
  expect(host.notify.mock.calls).toEqual([[{ title: '额度数据停了', body: 'CodexBar 没在更新额度，自动重新打开也没恢复。请看一下 CodexBar。' }]])
  now += 7 * minute
  await host.bridge.usage()
  expect(host.codexBarRun.mock.calls).toEqual([check, open, check])
  expect(host.notify).toHaveBeenCalledOnce()
  await writeWidgetQuota(home, now)
  await host.bridge.usage()
  now += USAGE_STALE_MS + 1
  host.codexBarRun.mockRejectedValueOnce(noMatch).mockRejectedValueOnce(error)
  await host.bridge.usage()
  await vi.waitFor(() => expect(host.notify.mock.lastCall).toEqual([{ title: error === missingBundle ? '没装 CodexBar' : '额度数据停了', body }]))
  await host.bridge.usage()
  expect(host.notify).toHaveBeenCalledTimes(2)
  host.window.hide()
  host.notifications.at(-1)!.emit('click')
  expect(host.window.hidden).toBe(false)
})

it('打开命令未返回时不计三分钟，命令成功才开始等待恢复', async () => {
  let now = Date.now()
  const started = Promise.withResolvers<void>()
  const launched = Promise.withResolvers<void>()
  const run = vi.fn(async (file: string) => {
    if (file === check[0]) throw noMatch
    started.resolve()
    return launched.promise
  })
  const notify = vi.fn(() => true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  const first = recovery.observe(reading(now - USAGE_STALE_MS - 1), now)
  await started.promise
  now += 4 * minute
  await recovery.observe({}, now)
  expect(notify).not.toHaveBeenCalled()
  launched.resolve()
  await first
  now += 3 * minute - 1
  await recovery.observe({}, now)
  expect(notify).not.toHaveBeenCalled()
  now++
  await recovery.observe(reading(now - USAGE_STALE_MS - 1), now)
  expect(notify.mock.calls).toEqual([['unrecovered', expect.any(Number)]])
  expect(run.mock.calls).toEqual([check, open])
})

it('pending 不读取时钟或额度，不触发、重置或推进本段恢复', async () => {
  let now = Date.now()
  const clock = vi.fn(() => now)
  const run = vi.fn(async (file: string) => { if (file === check[0]) throw noMatch })
  const notify = vi.fn(() => true)
  const recovery = new CodexBarRecovery(notify, () => true, run, clock)
  const stale = reading(now - USAGE_STALE_MS - 1)
  await recovery.observe({ ...stale, widgetState: 'pending' }, now)
  await recovery.observe({}, now)
  expect(clock).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  await recovery.observe(stale, now)
  now += 3 * minute
  clock.mockClear()
  await recovery.observe({ ...reading(now), widgetState: 'pending' }, now)
  expect(clock).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
  await recovery.observe(stale, now)
  expect(notify.mock.calls).toEqual([['unrecovered', expect.any(Number)]])
  expect(run.mock.calls).toEqual([check, open])
})

it('快照读取出错时不判断，重开后读不到新额度不误报没恢复', async () => {
  let now = Date.now()
  const run = vi.fn(async (file: string) => { if (file === check[0]) throw noMatch })
  const notify = vi.fn(() => true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  const stale = reading(now - USAGE_STALE_MS - 1)
  await recovery.observe(stale, now)
  now += 3 * minute
  await recovery.observe({ codex: { state: 'error' }, claude: { state: 'error' }, antigravity: { state: 'error' } }, now)
  expect(notify).not.toHaveBeenCalled()
  await recovery.observe(reading(now), now)
  expect(notify).not.toHaveBeenCalled()
  expect(run.mock.calls).toEqual([check, open])
})

it.each([true, false])('明确缺少 bundle 后本段不再打开，补发前复核当前进程：运行中 %s', async running => {
  let now = Date.now()
  const run = vi.fn().mockRejectedValueOnce(noMatch).mockRejectedValueOnce(missingBundle)
  const notify = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  const observedAt = now - USAGE_STALE_MS - 1
  await recovery.observe(reading(observedAt), now)
  expect(notify.mock.calls).toEqual([['missing', observedAt]])
  notify.mockClear()
  now += 11 * minute
  if (running) run.mockResolvedValueOnce(undefined)
  else run.mockRejectedValueOnce(noMatch)
  await recovery.observe({}, now)
  expect(notify.mock.calls).toEqual(running ? [] : [['missing', observedAt]])
  now += 10 * minute
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check])
  await recovery.observe(reading(now), now)
  now += USAGE_STALE_MS + 1
  run.mockRejectedValueOnce(noMatch).mockResolvedValueOnce(undefined)
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check, check, open])
})

it.each([
  ['LSCopyApplicationURLsForBundleIdentifier() failed while trying to determine the application with bundle identifier com.steipete.codexbar.', 'missing'],
  ['Error Domain=NSOSStatusErrorDomain Code=-10814', 'missing'],
  ['Error Domain=RBSRequestErrorDomain Code=5 "Launch failed"', 'open-failed'],
  ['Unable to find application named com.steipete.codexbar.helper', 'open-failed'],
])('按 open 的退出诊断区分找不到应用和其他错误：%s', async (stderr, reason) => {
  const now = Date.now()
  const observedAt = now - USAGE_STALE_MS - 1
  const run = vi.fn().mockRejectedValueOnce(noMatch).mockRejectedValueOnce(Object.assign(new Error('打开失败'), { code: 1, stderr }))
  const notify = vi.fn(() => true)
  await new CodexBarRecovery(notify, () => true, run, () => now).observe(reading(observedAt), now)
  expect(notify.mock.calls).toEqual([[reason, observedAt]])
})

it('重试到期先用本次打开结果，不补发前一次超时通知', async () => {
  let now = Date.now()
  const run = vi.fn().mockRejectedValueOnce(noMatch).mockRejectedValueOnce(Object.assign(new Error('超时'), { killed: true }))
    .mockRejectedValueOnce(noMatch).mockResolvedValueOnce(undefined)
  const notify = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  const recovery = new CodexBarRecovery(notify, () => true, run, () => now)
  const observedAt = now - USAGE_STALE_MS - 1
  await recovery.observe(reading(observedAt), now)
  now += 10 * minute
  await recovery.observe({}, now)
  expect(run.mock.calls).toEqual([check, open, check, open])
  expect(notify.mock.calls).toEqual([['open-failed', observedAt]])
  now += 3 * minute
  await recovery.observe(reading(observedAt), now)
  expect(notify.mock.calls[1]).toEqual(['unrecovered', observedAt])
})

it('宿主没有 getuid 时仍按进程名检查', async () => {
  const now = Date.now()
  const run = vi.fn().mockResolvedValue(undefined)
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid')
  try {
    Reflect.deleteProperty(process, 'getuid')
    await new CodexBarRecovery(() => false, () => true, run, () => now).observe(reading(now - USAGE_STALE_MS - 1), now)
  } finally {
    if (descriptor) Object.defineProperty(process, 'getuid', descriptor)
  }
  expect(run.mock.calls).toEqual([['/usr/bin/pgrep', ['-x', 'CodexBar'], { timeout: 10_000 }]])
})

it('助手全关时跳过检查，检查期间关掉最后一个助手或退出也不会再打开', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codexbar-settings-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  const settings = host.bridge.settings!
  try {
    for (const source of ['codex', 'antigravity', 'claude'] as const) await settings.set(source, false)
    await writeWidgetQuota(home, Date.now() - USAGE_STALE_MS - 1)
    await host.bridge.usage()
    expect(host.codexBarRun).not.toHaveBeenCalled()
    for (const action of ['关闭', '退出']) {
      await settings.set('claude', true)
      const pending = Promise.withResolvers<void>()
      host.codexBarRun.mockImplementationOnce(() => pending.promise)
      await host.bridge.usage()
      expect(host.codexBarRun.mock.lastCall).toEqual(check)
      if (action === '关闭') await settings.set('claude', false)
      else host.dispose()
      pending.reject(noMatch)
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    expect(host.codexBarRun.mock.calls).toEqual([check, check])
    expect(host.notify).not.toHaveBeenCalled()
  } finally { host.dispose() }
})

it('静音期间新增目录切到本地日志断更，取消静音并采样后不再按旧上报通知', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codexbar-log-source-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const at = Date.now() - 40 * minute
  await writeWidgetQuota(home, at)
  const settings = host.bridge.settings!
  await host.bridge.reportUsageAlerts([])
  await settings.setOption('quota', false)
  await host.bridge.reportUsageAlerts([{ kind: 'stale', staleSince: at }])
  await host.bridge.usage()
  const extra = join(home, 'extra')
  const dir = join(extra, 'sessions/2026/12/06')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'rollout-extra.jsonl'), JSON.stringify({ type: 'event_msg', timestamp: at + minute,
    payload: { type: 'token_count', rate_limits: { primary: { window_minutes: 300, used_percent: 50 } } } }) + '\n')
  host.chooseRoot.mockResolvedValue({ canceled: false, filePaths: [extra] })
  await settings.addCodexHome()
  const logs = await pollMonitor(host.bridge, new Map(), Date.now())
  const status = usageStatus({ ...logs.usage, widgetQuotaAt: at }, Date.now())
  expect(status.staleSource).toBe('logs')
  await host.bridge.reportUsageAlerts(usageAlertReport(status, [{ agent: 'codex', slots: [] }]))
  await settings.setOption('quota', true)
  await host.bridge.usage()
  expect(host.notify).not.toHaveBeenCalled()
  await settings.removeCodexHome(extra)
  await host.bridge.reportUsageAlerts([{ kind: 'stale', staleSince: at }])
  await host.bridge.usage()
  expect(host.notify.mock.calls).toEqual([[{ title: '额度数据 40 分钟没更新', body: '请确认 CodexBar 在运行' }]])
})

it('确认未安装后连续采样不启动 CodexBar，也不发通知', async () => {
  const run = vi.fn(), notify = vi.fn()
  const recovery = new CodexBarRecovery(notify, () => true, run)
  const now = Date.now()
  await recovery.observe(reading(now), now)
  for (const minutes of [31, 41, 51]) {
    await recovery.observe({ widgetState: 'not-installed' }, now + minutes * minute)
  }
  expect(run).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
})
