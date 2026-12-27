// @vitest-environment jsdom
import { sameDispatchData } from '../../src/renderer/workbench/DispatchParts.tsx'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import { usageStatus } from '../../src/renderer/workbench/monitor/usage-alerts.ts'
import { USAGE_STALE_MS } from '../../src/shared/usage-alerts.ts'
import { EMPTY_MONITOR, type MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { expect, it, vi } from 'vitest'
import { idle } from '../../scripts/perf-probe/idle.tsx'

it('静止两分钟只检查额度，不再轮询清单，相同业务数据不发布也不提交', async () => {
  const counts = await idle()
  console.log('静止两分钟', counts)
  expect(counts).toEqual({ 清单: 0, 用量: 4, 发布: 0, 提交: 0 })
})

it('清单只忽略最外层采样时刻，群内时间和状态变化仍更新', () => {
  const old = { at: 1, rooms: [{ at: 1, active: true }] }
  expect(sameDispatchData(old, { ...old, at: 2 })).toBe(true)
  expect(sameDispatchData(old, { at: 2, rooms: [{ at: 2, active: true }] })).toBe(false)
  expect(sameDispatchData(old, { at: 2, rooms: [{ at: 1, active: false }] })).toBe(false)
  expect(sameDispatchData({ at: 1 }, { at: 2 })).toBe(false)
})

it('命中本地缓存仍通知采样，额度按实际时间过期和恢复', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  let observedAt = now - USAGE_STALE_MS, snapshot: MonitorSnapshot = EMPTY_MONITOR
  const usage = async () => ({ antigravity: { observedAt: Date.now(), quotas: [{ source: 'codexbar', usedPercent: 42, observedAt }] } })
  vi.stubGlobal('dshDesktop', { generationMonitor: { usage, files: async () => [], subscribe: () => () => {} } })
  const sampled = vi.fn()
  window.addEventListener('monitor-usage-sampled', sampled)
  const stop = startMonitor(next => { snapshot = next })
  try {
    await vi.advanceTimersByTimeAsync(0)
    const first = snapshot
    expect(usageStatus(snapshot.usage, Date.now()).allStale).toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(snapshot).toBe(first)
    expect(sampled).toHaveBeenCalledTimes(1)
    expect(usageStatus(snapshot.usage, Date.now()).allStale).toBe(true)
    observedAt = Date.now()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(snapshot).not.toBe(first)
    expect(usageStatus(snapshot.usage, Date.now()).allStale).toBe(false)
  } finally {
    stop()
    window.removeEventListener('monitor-usage-sampled', sampled)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it('会话退出清单时释放已结束的续跑记录，仍在清单时保留', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  const data = Buffer.from(JSON.stringify({ type: 'assistant', timestamp: now, message: { content: [] } }) + '\n')
  const file = { product: 'claude', path: '/demo', identity: 'demo', size: data.length, stamp: '1' }
  let listed = true, wake = () => {}, snapshot: MonitorSnapshot = EMPTY_MONITOR
  let emit = (_task: NonNullable<MonitorSnapshot['resumeTasks']>[number]) => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => listed ? [file] : [],
    read: async () => ({ data, bytes: data.length, size: data.length, version: '1' }),
    health: async () => ({ codex: 'ok', claude: 'ok', antigravity: 'ok' }),
    subscribe(listener: typeof wake) { wake = listener; return () => {} },
    chat: { state: async () => ({ tasks: [] }), subscribe(listener: typeof emit) { emit = listener; return () => {} } },
  } })
  const stop = startMonitor(next => { snapshot = next })
  try {
    await vi.advanceTimersByTimeAsync(0)
    const task = { taskId: '1', requestId: '1', agent: 'claude', mode: 'resume', sessionId: snapshot.sessions[0]!.id,
      startedAt: now - 1000, endedAt: now, phase: 'failed', exitCode: 1 } as const
    emit(task)
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshot.resumeTasks).toEqual([task])
    listed = false
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshot.sessions).toHaveLength(0)
    expect(snapshot.resumeTasks).toEqual([])
  } finally {
    stop()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
