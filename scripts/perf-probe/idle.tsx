import { Profiler, useSyncExternalStore } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { vi } from 'vitest'
import { createSnapshotStore } from '../../tests/fixtures/snapshot-store.ts'
import { WorkbenchShell, type WorkbenchShellProps } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { startMonitor, zh } from '../../src/renderer/workbench/start-monitor.ts'
import { EMPTY_MONITOR } from '../../src/renderer/workbench/monitor/model.ts'

export async function idle() {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()))
  const list = vi.fn(async () => null)
  const usage = vi.fn(async () => ({ antigravity: { observedAt: Date.now(), tokens: 3, state: 'ok' } }))
  vi.stubGlobal('dshDesktop', { generationMonitor: { usage, files: async () => [], subscribe: () => () => {} } })
  const publish = vi.fn(store.set)
  const stop = startMonitor(publish)
  let commits = 0
  try {
    render(<Profiler id="总览" onRender={() => commits++}>
      <WorkbenchShell t={key => zh[key]} useMonitor={useMonitor} dispatch={{ committee: { read: list, onChange: () => () => {} } } as unknown as WorkbenchShellProps['dispatch']}
        useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })}
        sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
    </Profiler>)
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await advance(0)
    commits = 0
    for (const fn of [list, usage, publish]) fn.mockClear()
    for (let i = 0; i < 120; i++) await advance(1000)
    return { 清单: list.mock.calls.length, 用量: usage.mock.calls.length, 发布: publish.mock.calls.length, 提交: commits }
  } finally {
    stop()
    cleanup()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
}
