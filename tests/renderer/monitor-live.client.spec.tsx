// @vitest-environment jsdom
/** Synthetic local transcript exercises discovery, polling, store and the rendered workbench. */
import { appendFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '../fixtures/snapshot-store.ts'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import * as events from '../../src/renderer/workbench/monitor/events.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { EMPTY_MONITOR, MONITOR_READ_MAX, type MonitorBridge, type MonitorLog } from '../../src/renderer/workbench/monitor/model.ts'
import type { WorkbenchView } from '../../src/renderer/workbench/activity.ts'

/** One chip of the single source filter. Its name carries the live status after the product name. */
function sourceFilter(name: string): HTMLElement {
  return within(screen.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: new RegExp(`^${name}( |$)`, 'u') })
}

const activity: WorkbenchView = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const t: WorkbenchText = (key, params) =>
  zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const SessionProvider: WorkbenchShellProps['SessionProvider'] = ({ children }) => <>{children}</>
const renderSlot: WorkbenchShellProps['renderSlot'] = () => null
const line = (value: unknown) => `${JSON.stringify(value)}\n`
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('同项目并行原生卡在卡点、需要关注、左栏和托盘上报中逐项计数', async () => {
  const at = Date.now() - 2 * 60 * 60_000
  const cwd = '/private/演示-token=secret ' + '项'.repeat(40)
  const sibling = line({ type: 'assistant', cwd, timestamp: at + 1, message: { content: [] } })
  let body = line({ type: 'assistant', cwd, timestamp: at - 24 * 60 * 60_000, message: { content: [
    { type: 'tool_use', id: 'old', name: 'AskUserQuestion', input: {} },
  ] } }) + line({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: { questions: [{ question: '🙂'.repeat(64) }] } },
    { type: 'tool_use', id: 'another', name: 'AskUserQuestion', input: {} },
    { type: 'tool_use', id: 'test', name: 'Bash', input: { command: 'npm test' } },
  ] } }) + line({ type: 'user', timestamp: at + 1, message: { content: [
    { type: 'tool_result', tool_use_id: 'test', is_error: true },
  ] } })
  let wake = () => {}
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async () => true)
  const bridge: MonitorBridge = {
    files: async () => [body, sibling].map((text, i) => ({ path: '/' + i, product: 'claude', identity: String(i),
      size: Buffer.byteLength(text), stamp: String(Buffer.byteLength(text)) })),
    read: async (path, offset, max) => {
      const bytes = Buffer.from(path === '/0' ? body : sibling)
      const chunk = bytes.subarray(offset, offset + max)
      return { data: chunk, bytes: chunk.length, version: String(bytes.length), size: bytes.length }
    },
    usage: async () => ({}), readText: async () => null, reportAttention: report,
    subscribe(listener) { wake = listener; return () => { wake = () => {} } },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => select(useSyncExternalStore(store.subscribe, store.getSnapshot))
  const view = render(<WorkbenchShell t={t} useActivity={select => select(activity)} useMonitor={useMonitor}
    sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  const stop = startMonitor(store.set)
  try {
    const expectItems = async (ids: string[]) => {
      await waitFor(() => {
        const issues = report.mock.lastCall?.[0] ?? []
        expect(issues.map(item => item.issueId).sort()).toEqual(ids)
        expect(view.container.querySelector('[data-attention-menu] > summary')?.textContent).toBe('等你处理 · ' + ids.length)
        expect(within(view.getByRole('navigation')).getByRole('button', { name: '等你处理 · ' + ids.length })).toBeTruthy()
      })
    }
    const offset = Buffer.byteLength(body.split('\n')[0]!) + 1
    const ask = `approval:0:question:byte:${offset}:0`, another = `approval:0:question:byte:${offset}:1`
    await expectItems([ask, another])
    expect(report.mock.lastCall?.[0].find(issue => issue.issueId === ask)).toMatchObject({
      nativeKind: 'question', question: '🙂'.repeat(60), project: ('演示-token=[redacted:credential] ' + '项'.repeat(40)).slice(0, 40),
    })
    fireEvent.click(view.container.querySelector('[data-monitor-region="stuck"] > button')!)
    expect(view.container.querySelectorAll('article[data-kind="question"]')).toHaveLength(2)
    const summary = view.container.querySelector('[data-attention-menu] > summary')!
    expect(summary.textContent).toBe('等你处理 · 2')
    fireEvent.click(summary)
    const menu = within(summary.closest('details')!)
    expect(menu.getAllByRole('button', { name: /等你选择/u })).toHaveLength(2)
    expect(menu.queryByRole('button', { name: /运行测试/u })).toBeNull()
    body += line({ type: 'user', timestamp: at + 2, message: { content: [{ type: 'tool_result', tool_use_id: 'ask' }] } })
    act(() => wake())
    await expectItems([another])
    body += line({ type: 'user', timestamp: at + 3, message: { content: [{ type: 'tool_result', tool_use_id: 'another' }] } })
    act(() => wake())
    await waitFor(() => expect(report.mock.lastCall?.[0]).toEqual([]))
    expect(view.queryByText(/等你处理 ·/u)).toBeNull()
  } finally { stop() }
})

it('reuses the session array and groups events only when the transcript changes across polls', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  const groups = vi.spyOn(events, 'groupRecentEvents')
  const tool = (id: string) => line({ timestamp: now, type: 'assistant', message: { content: [
    { type: 'tool_use', id, name: 'Bash', input: { command: id } },
  ] } })
  let body = tool('first')
  const files = vi.fn<MonitorBridge['files']>(async () => [
    { path: '/events', product: 'claude', identity: 'events', size: body.length, stamp: String(body.length) },
  ])
  let tokens = 5
  const translate = vi.fn(t)
  let wake = () => {}
  const bridge: MonitorBridge = {
    files, usage: async () => ({ widgetUpdatedAt: now, codex: { tokens } }),
    health: async () => ({ codex: 'ok', claude: 'ok', antigravity: 'ok' }), readText: async () => null, subscribe: listener => { wake = listener; return () => {} },
    read: async (_path, offset, max) => {
      const text = body.slice(offset, offset + max)
      return { data: Buffer.from(text), bytes: text.length, version: String(body.length), size: body.length }
    },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()))
  const reads = vi.spyOn(bridge, 'read')
  const publish = vi.fn(store.set)
  const stop = startMonitor(publish)
  try {
    const view = render(<WorkbenchShell t={translate} useActivity={select => select(activity)} useMonitor={useMonitor}
      sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await advance(0)
    const sessions = store.getSnapshot().sessions
    expect(sessions).toHaveLength(1)
    expect(view.container.querySelectorAll('[data-workbench-trace]')).toHaveLength(1)
    groups.mockClear()
    files.mockClear()
    reads.mockClear()
    publish.mockClear()
    const original = store.getSnapshot()
    translate.mockClear()
    await advance(29_999)
    expect(files).not.toHaveBeenCalled()
    await advance(1)
    expect(files).toHaveBeenCalledOnce()
    wake()
    await advance(0)
    expect(reads).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(store.getSnapshot()).toBe(original)
    expect(groups).toHaveBeenCalledTimes(0)
    await advance(30_000)
    expect(view.container.textContent).toContain(t('monitor.usageAgeMinutes', { n: 1 }))
    expect(publish).not.toHaveBeenCalled()
    tokens++
    await advance(30_000)
    expect(store.getSnapshot().usage?.codex?.tokens).toBe(tokens)
    expect(translate.mock.calls.map(([key]) => key)).not.toContain('monitor.events')
    expect(translate.mock.calls.map(([key]) => key)).not.toContain('monitor.chat')
    body += tool('second')
    wake()
    await advance(0)
    expect(store.getSnapshot().sessions).not.toBe(sessions)
    expect(groups).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[data-workbench-trace$=":second"]')).toBeTruthy()
  } finally { stop(); groups.mockRestore(); vi.useRealTimers() }
})

it('用量还在数时隔 1 秒再问一次，数完马上显示；窗口不在最前面也一样，看不见时不问', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  const page = document.documentElement.dataset
  page.visible = 'true'; page.foreground = 'false'
  const usage = vi.fn<NonNullable<MonitorBridge['usage']>>()
    .mockResolvedValue({ codex: { tokens: 1600 } }).mockResolvedValueOnce({ codex: { tokens: 1000, incomplete: true }, counting: true })
    .mockResolvedValueOnce({ codex: { tokens: 1000, incomplete: true }, counting: true })
  vi.stubGlobal('dshDesktop', { generationMonitor: { files: async () => [], usage, health: async () => ({ codex: 'ok', claude: 'ok', antigravity: 'ok' }),
    readText: async () => null, subscribe: () => () => {}, read: async () => null } satisfies MonitorBridge })
  const store = createSnapshotStore(EMPTY_MONITOR), stop = startMonitor(store.set)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot().usage).toMatchObject({ codex: { tokens: 1000 } })
    page.visible = 'false'
    window.dispatchEvent(new Event('monitor-visible'))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(usage).toHaveBeenCalledTimes(1)
    page.visible = 'true'
    window.dispatchEvent(new Event('monitor-visible'))
    await vi.advanceTimersByTimeAsync(0)
    expect(usage).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(store.getSnapshot().usage).toMatchObject({ codex: { tokens: 1600 } })
    expect(store.getSnapshot().usage?.counting, '数完了').toBeUndefined()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(usage).toHaveBeenCalledTimes(3)
  } finally { stop(); delete page.visible; delete page.foreground; vi.useRealTimers() }
})

it('同一清单错误连续出现时，原有快照只发布一次错误状态', async () => {
  vi.useFakeTimers()
  const files = vi.fn<MonitorBridge['files']>(async () => [])
  let wake = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files, subscribe(listener: () => void) { wake = listener; return () => {} },
  } })
  const publish = vi.fn()
  const stop = startMonitor(publish)
  try {
    await vi.advanceTimersByTimeAsync(0)
    files.mockRejectedValue(new Error('清单暂时不可读'))
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(publish.mock.lastCall?.[0]?.health.codex.status).toBe('error')
    publish.mockClear()
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).not.toHaveBeenCalled()
  } finally { stop(); vi.useRealTimers() }
})

it('shows database usage while the widget waits and displays its quota on the next poll', async () => {
  const now = Date.now()
  const quota = { source: 'codexbar' as const, observedAt: now, usedPercent: 25, windowMinutes: 300, resetsAt: now + 3_600_000 }
  const usage = vi.fn<MonitorBridge['usage']>()
    .mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve({ widgetState: 'pending', antigravity: { tokens: 73 } }), 3_000)
    }))
    .mockResolvedValueOnce({ antigravity: { tokens: 73, quotas: [quota] } })
    .mockRejectedValueOnce(new Error('usage read failed'))
    .mockResolvedValue({ antigravity: { tokens: 73 } })
  const text = line({ timestamp: new Date(now).toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 20, window_minutes: 300 } } } })
  const bridge: MonitorBridge = {
    usage, files: async () => [{ path: '/codex', product: 'codex', identity: 'c', size: text.length, stamp: '1' }],
    read: async (_path, offset) => ({
      data: Buffer.from(text.slice(offset)), bytes: text.length - offset, version: String(text.length), size: text.length,
    }),
    readText: async () => null, subscribe: () => () => {},
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  vi.useFakeTimers()
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = selector => selector(useSyncExternalStore(store.subscribe, store.getSnapshot))
  const stop = startMonitor(snapshot => store.set(snapshot))
  try {
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(activity)}
      useMonitor={useMonitor} sessionOf={() => undefined}
      SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const card = (agent: string) => view.container.querySelector<HTMLElement>(`button[data-agent="${agent}"]`)!
    const reading = () => view.queryAllByText('正在读取额度').length
    await act(async () => { await vi.advanceTimersByTimeAsync(2_999) })
    expect(reading()).toBe(2)
    expect(card('antigravity').textContent, '额度还没读到时写读取中，不写未提供').toContain('5 小时读取中')
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(card('antigravity').textContent).toContain('全期用量 73')
    expect(view.getByText(zh['monitor.codexBarPermission'])).toBeTruthy()
    expect(card('codex').getAttribute('aria-label')).toContain('5 小时额度剩余 80%')

    await act(async () => { await vi.advanceTimersByTimeAsync(27_000) })
    expect(usage).toHaveBeenCalledTimes(2)
    expect(card('antigravity').textContent).toContain('全期用量 73')
    expect(card('antigravity').getAttribute('aria-label')).toContain('5 小时额度剩余 75%')
    expect(card('antigravity').querySelector<HTMLElement>('[data-window="fiveHour"] i')!.style.width).toBe('75%')
    expect(reading()).toBe(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(within(card('antigravity')).getByText('读取失败')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(within(card('antigravity')).queryByText('读取失败')).toBeNull()
    expect(card('antigravity').textContent).toContain('5 小时未提供')
  } finally { stop(); vi.useRealTimers() }
})

it.each(['observed', 'last30days'] as const)('keeps widget readings and updates the database during pending refreshes (%s tokens)', async (tokenScope) => {
  const now = Date.parse('2026-12-02T08:00:00Z')
  vi.useFakeTimers({ now })
  const observedAt = now - 60_000
  const tokenObservedAt = now - 90_000
  const quotas = [{ source: 'codexbar' as const, usedPercent: 25, observedAt, windowMinutes: 10080, resetsAt: now + 6 * 86_400_000 }]
  const daily = [{ dayKey: '2026-12-01', tokens: 5, costUSD: 1 }]
  const cost = { currency: 'USD', amount: 19.25, kind: 'estimate', scope: 'last30days' } as const
  const claude = { tokens: 987, tokenScope: 'last30days' as const, tokenObservedAt, observedAt, quotas, cost }
  const usage = vi.fn<MonitorBridge['usage']>()
    .mockResolvedValueOnce({ codex: { quotas }, claude, antigravity: { observedAt, quotas, daily, tokenScope, tokens: 73, todayTokens: 8 } })
    .mockResolvedValueOnce({ widgetState: 'pending', antigravity: { tokens: 95, tokenScope: 'observed', todayTokens: 12, observedAt: now + 30_000 } })
    .mockResolvedValueOnce({ widgetState: 'pending', antigravity: { tokens: 101, tokenScope: 'observed', observedAt: now + 60_000 } })
    .mockResolvedValue({ claude: { ...claude, cost: { ...cost, amount: 20 }, observedAt: now + 90_000 } })
  const bridge: MonitorBridge = {
    usage, files: async () => [], read: async () => null, readText: async () => null, subscribe: () => () => {},
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => select(useSyncExternalStore(store.subscribe, store.getSnapshot))
  const stop = startMonitor(store.set)
  try {
    const view = render(<WorkbenchShell t={t} useActivity={select => select(activity)}
      useMonitor={useMonitor} sessionOf={() => undefined}
      SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await advance(0)
    const card = view.container.querySelector<HTMLElement>('button[data-agent="claude"]')!
    expect(card.getAttribute('aria-label')).toContain('本周额度剩余 75%')
    expect(card.textContent).toContain('30 天用量 987 · 折算 $19')
    for (const databaseTokens of [95, 101]) {
      await advance(30_000)
      const current = store.getSnapshot().usage
      // The pending sample only carries the database scan: quotas and the daily series stay from the last widget read.
      expect(current).toMatchObject({ widgetState: 'pending', codex: { quotas }, claude,
        antigravity: { quotas, daily, observedAt, tokenScope, tokens: tokenScope === 'last30days' ? 73 : databaseTokens } })
      expect(current?.antigravity?.todayTokens).toBe(databaseTokens === 95 ? 12 : undefined)
      expect(card.textContent).toContain('30 天用量 987 · 折算 $19')
      expect(card.getAttribute('aria-label')).toContain('本周额度剩余 75%')
      expect(view.getByText('正在读取额度')).toBeTruthy()
      expect(view.queryByText(zh['monitor.codexBarPermission'])).toBeNull()
    }
    await advance(30_000)
    expect(card.textContent).toContain('30 天用量 987 · 折算 $20')
    expect(view.queryByText('正在读取额度')).toBeNull()
    expect(store.getSnapshot().usage?.antigravity?.quotas).toBeUndefined()
  } finally { stop(); vi.useRealTimers() }
})

it('移除记录目录后，在途的旧用量不用，马上重读，等待时也不留旧合计', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-02T08:00:00Z') })
  const codex = { tokens: 16, tokenScope: 'last30days' as const, cost: { currency: 'USD', amount: 16, kind: 'estimate', scope: 'last30days' } as const }
  let changed = (_revoked?: readonly string[]) => {}, late = (_value: object) => {}
  const usage = vi.fn()
    .mockResolvedValueOnce({ codex })
    .mockReturnValueOnce(new Promise(done => { late = done }))
    .mockResolvedValueOnce({ widgetState: 'pending' })
    .mockResolvedValue({ codex: { ...codex, tokens: 10 } })
  vi.stubGlobal('dshDesktop', { generationMonitor: { usage, files: async () => [], subscribe: (listener: typeof changed) => { changed = listener; return () => {} } } })
  const store = createSnapshotStore(EMPTY_MONITOR), stop = startMonitor(store.set)
  const now = () => store.getSnapshot().usage?.codex
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(now()?.tokens).toBe(16)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(usage).toHaveBeenCalledTimes(2)
    changed(['/移除的目录'])
    late({ codex })
    await vi.advanceTimersByTimeAsync(0)
    expect(usage).toHaveBeenCalledTimes(3)
    expect(now()?.tokens).toBeUndefined()
    expect(now()?.cost).toBeUndefined()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(now()?.tokens).toBe(10)
  } finally { stop(); vi.useRealTimers() }
})

it('等待 CodexBar 时，保留旧用量但使用本次 agy 额度', async () => {
  const now = Date.parse('2020-01-01T12:00:00Z')
  vi.useFakeTimers({ now })
  const old = { source: 'codexbar' as const, usedPercent: 100, observedAt: now, windowMinutes: 10080 }
  const fresh = { ...old, group: 'Gemini' as const, usedPercent: 37.5, observedAt: now + 30_000 }
  const usage = vi.fn<MonitorBridge['usage']>()
    .mockResolvedValueOnce({ antigravity: { observedAt: now, quotas: [old], tokenScope: 'last30days', tokens: 73 } })
    .mockResolvedValueOnce({ widgetState: 'pending', antigravity: { observedAt: fresh.observedAt, groupedQuotas: true, quotas: [fresh] } })
  vi.stubGlobal('dshDesktop', { generationMonitor: { usage, files: async () => [], subscribe: () => () => {} } })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const stop = startMonitor(store.set)
  try {
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.getSnapshot().usage?.antigravity).toMatchObject({
      groupedQuotas: true, observedAt: fresh.observedAt, quotas: [fresh], tokenScope: 'last30days', tokens: 73,
    })
  } finally { stop(); vi.useRealTimers() }
})

it('publishes discovered transcript and live selected file updates without losing the view', async () => {
  const hostModulePath = pathToFileURL(resolve('src/main/generation-monitor.ts')).href
  const host: {
    listGenerationLogs(now: Date, env: NodeJS.ProcessEnv, home: string): Promise<readonly Pick<MonitorLog, 'path' | 'product'>[]>
    readGenerationSlice(path: string, offset: number, max: number, roots: readonly string[]): ReturnType<MonitorBridge['read']>
  } = await import(/* @vite-ignore */ hostModulePath)
  const { listGenerationLogs, readGenerationSlice } = host
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-live-'))
  const project = join(home, 'project')
  const logDir = join(home, '.claude', 'projects', 'demo')
  await mkdir(project, { recursive: true })
  await mkdir(logDir, { recursive: true })
  const file = join(project, 'demo.ts')
  const log = join(logDir, 'session.jsonl')
  await writeFile(file, 'export const first = 1\n')
  await writeFile(log, line({ type: 'user', cwd: project, timestamp: Date.now() - 1000, message: { content: '演示实时更新' } }))
  let wake: () => void = () => {}
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => Promise.all((await listGenerationLogs(new Date(), {}, home)).map(async (log) => {
      const info = await stat(log.path)
      return { ...log, identity: `${info.dev}:${info.ino}`, size: info.size, stamp: String(info.mtimeMs) }
    })),
    read: (path, offset, max) => readGenerationSlice(path, offset, max, [home]),
    readText: async (path, max) => (slice => slice && new TextDecoder().decode(slice.data))(await readGenerationSlice(path, 0, max, [home])),
    subscribe: (listener) => { wake = listener; return () => { wake = () => {} } },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = selector => selector(useSyncExternalStore(store.subscribe, store.getSnapshot))
  const view = render(<WorkbenchShell t={t} useActivity={selector => selector(activity)}
    useMonitor={useMonitor} sessionOf={() => undefined}
    SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  const stop = startMonitor(snapshot => store.set(snapshot))
  try {
    await waitFor(() => expect(view.getByText(/1 个会话/u)).toBeTruthy())
    expect(store.getSnapshot().sessions[0]?.agent).toBe('claude')
    const sessionId = store.getSnapshot().sessions[0]!.id
    await appendFile(log, line({ type: 'assistant', cwd: project, timestamp: Date.now(), message: { content: [
      { type: 'tool_use', id: 'write-1', name: 'Write', input: { file_path: 'demo.ts' } },
    ] } }))
    act(() => wake())
    await waitFor(() => expect(store.getSnapshot().sessions[0]?.steps[0]?.status).toBe('running'))
    expect(document.querySelectorAll('[data-monitor-region="events"] [data-workbench-trace]')).toHaveLength(1)
    expect(document.querySelector('[data-monitor-region="events"]')?.textContent).toContain('demo.ts')
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'demo.ts' } })
    fireEvent.click(view.getByRole('button', { name: /文件 · demo.ts/u }))
    await waitFor(() => expect(view.getByLabelText(zh['editor.label']).textContent).toContain('export const first = 1'))
    const search = view.getByRole('searchbox', { name: zh['monitor.search'] })
    fireEvent.change(search, { target: { value: '演示' } })
    search.focus()
    await appendFile(file, 'export const second = 2\n')
    await appendFile(log, line({ type: 'user', timestamp: Date.now(), message: { content: [
      { type: 'tool_result', tool_use_id: 'write-1', is_error: false },
    ] } }))
    act(() => wake())
    await waitFor(() => expect(view.getByLabelText(zh['editor.label']).textContent).toContain('export const second = 2'))
    expect(store.getSnapshot().sessions[0]?.steps[0]?.status).toBe('done')
    expect(view.getByRole('searchbox', { name: zh['monitor.search'] })).toBe(search)
    expect(document.activeElement).toBe(search)
    expect((search as HTMLInputElement).value).toBe('演示')
    await appendFile(log, line({ type: 'assistant', timestamp: Date.now(), message: { stop_reason: 'end_turn', content: [] } }))
    act(() => wake())
    await waitFor(() => expect(store.getSnapshot().sessions[0]?.status).toBe('done'))
    fireEvent.click(view.getByRole('button', { name: /返回总览/u }))
    expect(view.getByRole('log').textContent).toContain('演示实时更新')
  } finally { stop() }
})

it('discovers and incrementally renders three isolated providers and a changing file', async () => {
  const hostModulePath = pathToFileURL(resolve('src/main/generation-monitor.ts')).href
  const host: {
    listGenerationLogs(now: Date, env: NodeJS.ProcessEnv, home: string): Promise<readonly Pick<MonitorLog, 'path' | 'product'>[]>
    discoveredGenerationLogs(logs: readonly Pick<MonitorLog, 'path' | 'product'>[], env: NodeJS.ProcessEnv, home: string): Promise<Map<string, { dev: number; ino: number; size: number; stamp: string }>>
    readGenerationSlice(path: string, offset: number, max: number, roots: readonly string[]): ReturnType<MonitorBridge['read']>
  } = await import(/* @vite-ignore */ hostModulePath)
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-three-sources-'))
  const project = join(home, 'project')
  const date = new Date()
  const codexDir = join(home, '.codex', 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'))
  const agDir = join(home, '.gemini', 'antigravity', 'brain', 'demo', '.system_generated', 'logs')
  const claudeDir = join(home, '.claude', 'projects', 'demo')
  await Promise.all([project, codexDir, agDir, claudeDir].map(path => mkdir(path, { recursive: true })))
  const codexLog = join(codexDir, 'rollout-2026-demo.jsonl')
  const agLog = join(agDir, 'transcript_full.jsonl')
  const claudeLog = join(claudeDir, 'session.jsonl')
  const codexFile = join(project, 'codex-demo.ts')
  const agFile = join(project, 'ag-demo.ts')
  const claudeFile = join(project, 'claude-demo.ts')
  await Promise.all([codexFile, agFile, claudeFile].map(path => writeFile(path, 'export const before = 1\n')))
  await writeFile(codexLog, [
    line({ timestamp: Date.now(), type: 'session_meta', payload: { id: 'demo-codex', cwd: project, source: 'desktop' } }),
    line({ timestamp: Date.now(), type: 'event_msg', payload: { type: 'task_started' } }),
    line({ timestamp: Date.now(), type: 'event_msg', payload: { type: 'user_message', message: 'Codex 演示' } }),
  ].join(''))
  await writeFile(agLog, line({ source: 'USER', timestamp: Date.now(), content: 'Antigravity 演示', status: 'DONE' }))
  await writeFile(claudeLog, line({ type: 'user', cwd: project, timestamp: Date.now(), message: { content: 'Claude 演示' } }))
  let wake: () => void = () => {}
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => {
      const logs = await host.listGenerationLogs(new Date(), {}, home)
      const allowed = await host.discoveredGenerationLogs(logs, {}, home)
      return logs.flatMap((log) => { const identity = allowed.get(log.path); return identity ? [{ ...log, identity: `${identity.dev}:${identity.ino}`, size: identity.size, stamp: identity.stamp }] : [] })
    },
    read: (path, offset, max) => host.readGenerationSlice(path, offset, max, [home]),
    readText: async (path, max) => (slice => slice && new TextDecoder().decode(slice.data))(await host.readGenerationSlice(path, 0, max, [home])),
    subscribe: (listener) => { wake = listener; return () => { wake = () => {} } },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = selector => selector(useSyncExternalStore(store.subscribe, store.getSnapshot))
  const view = render(<WorkbenchShell t={t} useActivity={selector => selector(activity)}
    useMonitor={useMonitor} sessionOf={() => undefined}
    SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  const stop = startMonitor(snapshot => store.set(snapshot))
  const session = (agent: 'codex' | 'antigravity' | 'claude') => store.getSnapshot().sessions.find(item => item.agent === agent)
  try {
    await waitFor(() => expect(store.getSnapshot().sessions.map(item => item.agent).sort()).toEqual(['antigravity', 'claude', 'codex']))
    await Promise.all([
      appendFile(codexLog, line({ timestamp: Date.now(), type: 'event_msg', payload: { type: 'patch_apply_end', changes: { [codexFile]: { type: 'add' } } } })),
      appendFile(agLog, line({ step_index: 1, timestamp: Date.now(), source: 'MODEL', status: 'RUNNING', tool_calls: [{ name: 'write_to_file', args: { TargetFile: agFile } }] })),
      appendFile(claudeLog, line({ timestamp: Date.now(), type: 'assistant', message: { content: [{ type: 'tool_use', id: 'claude-write', name: 'Write', input: { file_path: claudeFile } }] } })),
    ])
    act(() => wake())
    await waitFor(() => expect(['codex', 'antigravity', 'claude'].map(agent => session(agent as 'codex' | 'antigravity' | 'claude')?.steps.length)).toEqual([1, 1, 1]))
    expect(document.querySelectorAll('[data-monitor-region="events"] [data-workbench-trace]')).toHaveLength(3)
    expect(document.querySelector('[data-monitor-region="events"]')?.textContent).toContain('codex-demo.ts')
    expect(document.querySelector('[data-monitor-region="events"]')?.textContent).toContain('ag-demo.ts')
    expect(document.querySelector('[data-monitor-region="events"]')?.textContent).toContain('claude-demo.ts')
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'codex-demo.ts' } })
    fireEvent.click(view.getByRole('button', { name: /文件 ·/u }))
    await waitFor(() => expect(view.getByLabelText(zh['editor.label']).textContent).toContain('before = 1'))
    await appendFile(codexFile, 'export const after = 2\n')
    await appendFile(codexLog, line({ timestamp: Date.now(), type: 'event_msg', payload: { type: 'exec_command_end', command: 'npm test', exit_code: 1 } }))
    act(() => wake())
    await waitFor(() => expect(view.getByLabelText(zh['editor.label']).textContent).toContain('after = 2'))
    await waitFor(() => expect(session('codex')?.steps.at(-1)?.status).toBe('error'))
    expect(session('antigravity')?.steps[0]?.status).toBe('running')
    expect(session('claude')?.steps[0]?.status).toBe('running')
    await appendFile(agLog, line({ step_index: 1, timestamp: Date.now(), source: 'MODEL', status: 'ERROR', tool_calls: [{ name: 'write_to_file', args: { TargetFile: agFile } }] }))
    act(() => wake())
    await waitFor(() => expect(session('antigravity')?.steps[0]?.status).toBe('error'))
    expect(session('antigravity')?.status).toBe('error')
    await appendFile(agLog, line({ step_index: 1, timestamp: Date.now(), source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'write_to_file', args: { TargetFile: agFile } }] }))
    act(() => wake())
    await waitFor(() => expect(session('antigravity')?.steps[0]?.status).toBe('done'))
    expect(session('antigravity')?.status).toBe('done')
    expect(session('antigravity')?.steps).toHaveLength(1)
    fireEvent.click(view.getByRole('button', { name: /返回总览/u }))
    expect(document.querySelector('[data-monitor-region="events"]')?.textContent).toContain('运行测试')
    fireEvent.click(sourceFilter(zh['monitor.codex']))
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Codex 演示'))
    await appendFile(codexLog, line({ timestamp: Date.now(), type: 'event_msg', payload: { type: 'agent_message', message: 'Codex 新回复' } }))
    act(() => wake())
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Codex 新回复'))
    fireEvent.click(sourceFilter(zh['monitor.ag']))
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Antigravity 演示'))
    expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).not.toContain('Codex 新回复')
    await appendFile(agLog, line({ timestamp: Date.now(), source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Antigravity 新回复' }))
    act(() => wake())
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Antigravity 新回复'))
    fireEvent.click(sourceFilter(zh['monitor.claude']))
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Claude 演示'))
    await appendFile(claudeLog, line({ timestamp: Date.now(), type: 'assistant', message: { content: [{ type: 'text', text: 'Claude 新回复' }] } }))
    act(() => wake())
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Claude 新回复'))
    fireEvent.click(sourceFilter(zh['monitor.codex']))
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('Codex 新回复'))
    await rename(codexLog, `${codexLog}.old`)
    await writeFile(codexLog, [
      line({ timestamp: Date.now(), type: 'session_meta', payload: { id: 'new-demo', cwd: project } }),
      line({ timestamp: Date.now(), type: 'event_msg', payload: { type: 'user_message', message: '替换后的全新会话 ' + '新'.repeat(300) } }),
    ].join(''))
    act(() => wake())
    await waitFor(() => expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).toContain('替换后的全新会话'))
    expect(document.querySelector('[data-monitor-region="conversation"]')?.textContent).not.toContain('Codex 新回复')
  } finally { stop() }
})

it('replaces selected conversation after a same-inode same-size rewrite', async () => {
  const path = '/fixture/session.jsonl'
  const row = (text: string) => line({ type: 'user', timestamp: Date.now(), message: { content: text } })
  let body = row('旧回答'), stamp = 'before', wake = () => {}
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => [{ path, product: 'claude', identity: 'same', size: new TextEncoder().encode(body).length, stamp }],
    read: async (_path, offset, max) => {
      const bytes = new TextEncoder().encode(body)
      const part = bytes.slice(offset, offset + max)
      return { data: part, bytes: part.length, version: String(bytes.length), size: bytes.length }
    },
    readText: async () => null, subscribe: (listener) => { wake = listener; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const stop = startMonitor(snapshot => store.set(snapshot))
  try {
    await waitFor(() => expect(store.getSnapshot().sessions).toHaveLength(1))
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: [`claude:${path}`] }))
    await waitFor(() => expect(store.getSnapshot().conversations?.[`claude:${path}`]?.messages[0]?.text).toBe('旧回答'))
    body = body.replace('旧回答', '新回答'); stamp = 'after'; wake()
    await waitFor(() => expect(store.getSnapshot().conversations?.[`claude:${path}`]?.messages[0]?.text).toBe('新回答'))
    expect(store.getSnapshot().conversations?.[`claude:${path}`]?.messages[0]?.text).toBe('新回答')
  } finally { stop() }
})

it('读取失败后重新读取并完整显示最新回复', async () => {
  vi.useFakeTimers()
  const id = 'codex:/large'
  const record = (type: string, payload: object) => line({ type, payload })
  const long = 'x'.repeat(228_339)
  const bytes = Buffer.from(record('session_meta', { id: 'large' }) + record('padding', { text: long }).repeat(24)
    + record('event_msg', { type: 'agent_message', message: long }))
  let wake = () => {}
  let rejectBody = true
  const visibleStart = bytes.indexOf(10, bytes.length - MONITOR_READ_MAX) + 1
  const read = vi.fn<MonitorBridge['read']>(async (_path, offset, max) => {
    if (offset === visibleStart && rejectBody) throw new Error('fixture read failure')
    const part = bytes.subarray(offset, offset + max)
    return { data: part, bytes: part.length, size: bytes.length, version: '1' }
  })
  const bridge: MonitorBridge = {
    read, files: async () => [{ path: '/large', product: 'codex', identity: 'large', size: bytes.length, stamp: '1' }],
    usage: async () => null, readText: async () => null, subscribe(listener) { wake = listener; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => select(useSyncExternalStore(store.subscribe, store.getSnapshot))
  const view = render(<WorkbenchShell t={t} useActivity={select => select(activity)} useMonitor={useMonitor}
    sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  const stop = startMonitor(store.set)
  const log = view.getByRole('log')
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(store.getSnapshot().conversations?.[id]?.error).toBe(true)
    expect(log.textContent).toBe(zh['monitor.chatError'])
    // 摘要的头尾三次读取、中段两次读取，以及对话首次读取失败。
    expect(read).toHaveBeenCalledTimes(6)
    rejectBody = false
    await act(async () => { wake(); await vi.advanceTimersByTimeAsync(0) })
    expect(store.getSnapshot().conversations?.[id]?.error).toBeUndefined()
    expect(log.querySelector('article p')?.textContent).toBe(long)
    expect(within(log).queryByText(zh['monitor.chatTruncated'])).toBeNull()
    expect(read).toHaveBeenCalledTimes(9)
    await act(async () => { wake(); await vi.advanceTimersByTimeAsync(0) })
    expect(read).toHaveBeenCalledTimes(9)
  } finally { stop(); vi.useRealTimers() }
})

it('后台持续采样并冻结显示，聚焦后五个视图同步到最新运行数', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  document.documentElement.dataset.foreground = 'true'
  document.documentElement.dataset.visible = 'true'
  const id = 'claude:/session'
  let body = line({ type: 'assistant', timestamp: now - 100, message: { stop_reason: 'end_turn', content: [] } })
  let working = false
  const processes = vi.fn<NonNullable<MonitorBridge['processes']>>(async () => ({
    codex: working ? [{ pid: 21, kind: 'cli', busy: true }] : [],
    claude: working ? [{ pid: 22, kind: 'cli', busy: true, sessionId: id }] : [],
    antigravity: [{ pid: 23, kind: 'desktop' }],
  }))
  let usedPercent = 40
  const reportUsageAlerts = vi.fn(async () => true)
  let wake = () => {}
  const bridge: MonitorBridge = {
    files: async () => [{ product: 'claude', path: '/session', identity: 'log', size: body.length, stamp: String(body.length) }],
    processes, read: async (_path, offset, max) => {
      const text = body.slice(offset, offset + max); return { bytes: text.length, size: body.length, data: Buffer.from(text), version: String(body.length) }
    }, readText: async () => null,
    usage: async () => ({ codex: { quotas: [{ source: 'codexbar', windowMinutes: 300, usedPercent, observedAt: Date.now(), resetsAt: now + 3_600_000 }] } }),
    subscribe: listener => { wake = listener; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()))
  const view = render(<WorkbenchShell t={t} reportUsageAlerts={reportUsageAlerts} useActivity={select => select(activity)} useMonitor={useMonitor}
    sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  const dispatch = () => JSON.parse(view.container.querySelector<HTMLElement>('[data-dispatch-wave]')!.dataset.dispatch!)
  const stop = startMonitor(store.set)
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const check = (codex: number, claude: number) => {
    expect(store.getSnapshot().running).toBe(codex + claude)
    expect(dispatch()).toMatchObject({ active: codex + claude, sources: [{ active: codex }, { active: 0 }, { active: claude }] })
    for (const [agent, count, label] of [['claude', claude, 'Claude Code'], ['codex', codex, 'Codex'], ['antigravity', 0, 'Antigravity']] as const) {
      expect(sourceFilter(label).dataset.state).toBe(count ? 'running' : 'idle')
      expect(view.container.querySelector('button[data-agent="' + agent + '"]')?.textContent).toContain(count + ' 运行')
    }
    // 正在运行的清单在调度中心，没关联到会话的进程（这里的 Codex）也只在那里列出，对话区不重复。
    expect(view.container.querySelectorAll('[data-stream-running]')).toHaveLength(claude)
    expect(view.container.querySelectorAll('[data-monitor-region="activity"] li[data-event-state="running"]')).toHaveLength(codex + claude)
  }
  try {
    await advance(0)
    check(0, 0)
    // Desktop resumes tool work after end_turn without another ordinary user prompt.
    body += line({ type: 'assistant', timestamp: now, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: {} }] } })
    wake()
    await advance(0)
    check(0, 1)
    const foreground = (value: boolean) => act(() => {
      document.documentElement.dataset.foreground = String(value)
      window.dispatchEvent(new Event('monitor-foreground'))
    })
    foreground(false)
    await advance(0)
    working = true
    const samples = processes.mock.calls.length
    usedPercent = 95
    await advance(30_000)
    expect(processes).toHaveBeenCalledTimes(samples + 6)
    await act(async () => { wake(); await vi.advanceTimersByTimeAsync(0) })
    expect(reportUsageAlerts).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ agent: 'codex', kind: 'low', left: 5 })]))
    expect(store.getSnapshot().running).toBe(2)
    // 失焦时画面不重绘会话，但进程换新，新起的进程也要算进运行数。
    expect(dispatch()).toMatchObject({ active: 2 })
    foreground(true)
    await advance(0)
    check(1, 1)
    expect(view.getByRole('log').textContent).not.toContain('编号\u00a021')
    const activity = view.container.querySelector('[data-monitor-region="activity"]')!
    expect(activity.textContent).toContain('正在运行 · 还没匹配到对话记录，暂不能点开')
    expect(activity.querySelector('[data-unlinked]')?.getAttribute('title')).toContain('21')
    vi.setSystemTime(now + 181_000)
    await advance(30_000)
    check(1, 1) // The process still owns this expired log.
    working = false
    await advance(30_000)
    check(0, 0)
    expect(processes.mock.calls.length).toBeGreaterThanOrEqual(4)
  } finally { stop(); delete document.documentElement.dataset.foreground; delete document.documentElement.dataset.visible; vi.useRealTimers() }
})

it.each(['失焦', '隐藏'])('%s时仅由主进程唤醒，也能收到新问题和低额度通知', async mode => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-background-alerts-'))
  const file = join(home, '.claude/projects/demo/session.jsonl')
  await mkdir(join(file, '..'), { recursive: true })
  const now = Date.now()
  await writeFile(file, line({ type: 'user', timestamp: now, message: { content: '开始' } }))
  vi.useFakeTimers({ now })
  // 打包主进程时，让 esbuild 与文本编码器使用同一环境的字节数组。
  vi.stubGlobal('Uint8Array', new TextEncoder().encode('').constructor)
  const { standaloneFixture } = await import('../main/monitor-standalone-fixture.ts')
  const host = await standaloneFixture(home, () => { throw new Error('无文件监听') })
  let stop = () => {}
  try {
    host.window.emit('ready-to-show')
    if (mode === '隐藏') host.window.hide()
    else { host.window.focused = false; host.window.emit('blur') }
    Object.assign(document.documentElement.dataset, host.pageDocument.documentElement.dataset)
    expect(document.documentElement.dataset.foreground).toBe('false')
    let reported = Promise.withResolvers<void>()
    let usedPercent = 50
    const bridge: MonitorBridge = {
      ...host.bridge, processes: async () => null,
      usage: async () => ({ codex: { quotas: [{ source: 'codexbar', windowMinutes: 300, usedPercent, observedAt: Date.now() }] } }),
      reportAttention: async (...args) => {
        const result = await host.bridge.reportAttention(...args)
        reported.resolve()
        return result
      },
    }
    vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
    const store = createSnapshotStore(EMPTY_MONITOR)
    const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()))
    render(<WorkbenchShell t={t} useActivity={select => select(activity)} useMonitor={useMonitor}
      reportUsageAlerts={host.bridge.reportUsageAlerts} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    await act(async () => { stop = startMonitor(store.set); await reported.promise })
    expect(host.notify).not.toHaveBeenCalled()
    await appendFile(file, line({ type: 'assistant', timestamp: now + 1, message: { content: [
      { type: 'tool_use', id: 'ask', name: 'AskUserQuestion', input: { questions: [{ question: '继续处理吗？' }] } },
    ] } }))
    usedPercent = 95
    for (let tick = 1; tick <= 3; tick++) {
      reported = Promise.withResolvers<void>()
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); await reported.promise })
    }
    expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
    expect(host.notify.mock.calls.map(([notice]) => notice)).toEqual([
      expect.objectContaining({ body: '继续处理吗？' }),
      expect.objectContaining({ title: 'Codex 额度只剩 5%' }),
    ])
  } finally {
    stop(); host.dispose(); vi.useRealTimers()
    delete document.documentElement.dataset.foreground
    delete document.documentElement.dataset.visible
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

it('隐藏时继续日志、额度和提醒，恢复可见立即补一次进程采样', async () => {
  vi.useFakeTimers()
  const first = Promise.withResolvers<null>()
  const processes = vi.fn(async () => null).mockImplementationOnce(() => first.promise)
  const files = vi.fn(async () => [])
  const usage = vi.fn(async () => null)
  const reportAttention = vi.fn(async () => true)
  let wake = () => {}
  document.documentElement.dataset.foreground = 'false'
  const show = (value: boolean) => {
    document.documentElement.dataset.visible = String(value)
    window.dispatchEvent(new Event('monitor-visible'))
  }
  show(false)
  vi.stubGlobal('dshDesktop', { generationMonitor: { files, usage, processes, reportAttention, subscribe: (listener: () => void) => { wake = listener; return () => {} } } })
  const stop = startMonitor(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    for (let tick = 0; tick < 3; tick++) {
      await vi.advanceTimersByTimeAsync(10_000)
      wake()
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(processes).not.toHaveBeenCalled()
    expect(usage).toHaveBeenCalledTimes(2)
    expect(files.mock.calls.length).toBeGreaterThan(2)
    expect(reportAttention.mock.calls.length).toBeGreaterThan(2)
    show(true)
    expect(processes).toHaveBeenCalledOnce()
    show(false)
    show(true)
    show(true)
    first.resolve(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(processes).toHaveBeenCalledTimes(2)
    show(false)
    await vi.advanceTimersByTimeAsync(6000)
    expect(processes).toHaveBeenCalledTimes(2)
    stop()
    show(true)
    expect(processes).toHaveBeenCalledTimes(2)
  } finally { stop(); delete document.documentElement.dataset.foreground; delete document.documentElement.dataset.visible; vi.useRealTimers() }
})

it('从进程采样完成起节流三秒，下一轮查询越过主进程缓存截止时间', async () => {
  vi.useFakeTimers({ now: 0 })
  document.documentElement.dataset.visible = 'true'
  const first = Promise.withResolvers<null>()
  const processes = vi.fn(async () => null).mockImplementationOnce(() => first.promise)
  let wake = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: { processes, files: async () => [],
    subscribe(listener: () => void) { wake = listener; return () => {} } } })
  const stop = startMonitor(() => {})
  try {
    await vi.advanceTimersByTimeAsync(50)
    first.resolve(null)
    await vi.advanceTimersByTimeAsync(2950)
    wake()
    expect(processes).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1500)
    wake()
    expect(processes).toHaveBeenCalledTimes(2)
  } finally { stop(); delete document.documentElement.dataset.visible; vi.useRealTimers() }
})

it('可见期空闲时每五秒核对退出的 PID，结果不变时不发布，隐藏前的在途结果失效', async () => {
  vi.useFakeTimers()
  document.documentElement.dataset.visible = 'true'
  const busy = { codex: [], antigravity: [], claude: [{ pid: 90751, kind: 'cli' as const, busy: true as const }] }
  const empty = { ...busy, claude: [] }
  const stale = Promise.withResolvers<typeof busy>()
  const fresh = Promise.withResolvers<typeof empty>()
  const processes = vi.fn(async () => busy)
  const files = vi.fn(async () => [])
  const publish = vi.fn()
  vi.stubGlobal('dshDesktop', { generationMonitor: { processes, files, subscribe: () => () => {} } })
  const show = (visible: boolean) => {
    document.documentElement.dataset.visible = String(visible)
    window.dispatchEvent(new Event('monitor-visible'))
  }
  const stop = startMonitor(publish)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ processes: busy, running: 1 })
    publish.mockClear()
    await vi.advanceTimersByTimeAsync(5000)
    expect(processes).toHaveBeenCalledTimes(2)
    expect(publish).not.toHaveBeenCalled()
    processes.mockResolvedValueOnce(empty)
    await vi.advanceTimersByTimeAsync(5000)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ processes: empty, running: 0 })
    expect(files).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5000)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ processes: busy, running: 1 })
    processes.mockImplementationOnce(() => stale.promise).mockImplementationOnce(() => fresh.promise)
    await vi.advanceTimersByTimeAsync(5000)
    show(false)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ processes: null, running: 0 })
    publish.mockClear()
    show(true)
    stale.resolve(busy)
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).not.toHaveBeenCalled()
    fresh.resolve(empty)
    await vi.advanceTimersByTimeAsync(0)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ processes: empty, running: 0 })
    const calls = processes.mock.calls.length
    stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(processes).toHaveBeenCalledTimes(calls)
  } finally { stop(); delete document.documentElement.dataset.visible; vi.useRealTimers() }
})

it('无关联进程的 Antigravity 会话到期时用现有快照更新运行数', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  const text = line({ timestamp: now - 1234, type: 'tool', step_index: 1, status: 'RUNNING', tool_calls: [{ name: 'run_command' }] })
  const read = vi.fn(async () => ({ data: Buffer.from(text), bytes: text.length, size: text.length, version: '1' }))
  const files = vi.fn(async () => [{ path: '/ag', product: 'antigravity', identity: 'a', size: text.length, stamp: '1' }])
  vi.stubGlobal('dshDesktop', { generationMonitor: { files, read, subscribe: () => () => {} } })
  const publish = vi.fn()
  const stop = startMonitor(publish)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(publish.mock.lastCall?.[0].running).toBe(1)
    read.mockClear()
    publish.mockClear()
    await vi.advanceTimersByTimeAsync(180_000 - 1234 - 1)
    expect(publish).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(publish.mock.lastCall?.[0].running).toBe(0)
    expect(files).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(publish).toHaveBeenCalledOnce()
    expect(read).not.toHaveBeenCalled()
  } finally { stop(); vi.useRealTimers() }
})

it('清单内容相同时只刷新设置里各来源的最近检查成功时间', async () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  const health = { codex: 'ok', claude: 'ok', antigravity: 'missing' }
  vi.stubGlobal('dshDesktop', { generationMonitor: { files: async () => [], health: async () => health, subscribe: () => () => {} } })
  const store = createSnapshotStore(EMPTY_MONITOR)
  const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()))
  const publish = vi.fn(store.set)
  const translate = vi.fn(t)
  const stop = startMonitor(publish)
  try {
    const view = render(<WorkbenchShell t={translate} useActivity={select => select(activity)} useMonitor={useMonitor}
      sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    await act(async () => vi.advanceTimersByTimeAsync(0))
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    const clock = (at: number) => { const date = new Date(at); return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` }
    const checked = (at: number) => t('monitor.sourceChecked', { time: clock(at) })
    const sources = (text: string) => [...view.container.querySelectorAll('[data-source]')].filter(row => row.textContent!.includes(text)).map(row => row.getAttribute('data-source'))
    expect(sources(checked(now))).toEqual(['codex', 'claude'])
    publish.mockClear()
    translate.mockClear()
    // 每 30 秒查一次，写到分钟：过一分钟才看得出变化。
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(sources(checked(now + 60_000))).toEqual(['codex', 'claude'])
    expect(sources(zh['monitor.sourceNeverChecked'])).toEqual(['antigravity'])
    expect(publish).not.toHaveBeenCalled()
    expect(translate.mock.calls.map(([key]) => key)).not.toContain('monitor.sourcesNote')
  } finally { stop(); vi.useRealTimers() }
})
