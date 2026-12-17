// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DispatchBridge, DispatchRun } from '../../src/shared/dispatch.ts'
import { maxIdeaLength } from '../../src/shared/dispatch.ts'
import { DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory, type DispatchPageProps } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime()
const min = 60_000
const uuid = '00000001-aaaa-bbbb-cccc-000000000001'
const main: MonitorSession = { id: `claude:/h/${uuid}.jsonl`, agent: 'claude', surface: 'cli', title: '网店优惠券', cwd: '/Users/me/shop-web', startedAt: now - 60 * min, status: 'done', prompt: '', steps: [], files: [],
  plan: [{ text: '拆活', owner: 'claude', status: 'completed' }, { text: '算钱', owner: 'codex', status: 'in_progress' }, { text: '代码审查', owner: 'codex', status: 'pending' }] }
const run = (id: string, state: DispatchRun['state'], more: Partial<DispatchRun> = {}): DispatchRun =>
  ({ id, agent: 'codex', role: 'write', model: 'GPT-6.3 Astra', title: '优惠金额计算', dir: '/Users/me/shop-web', session: uuid, state, startedAt: now - 41 * min, lastAt: now - 20_000,
    steps: [{ at: now - 30 * min, kind: 'say', text: '打算加在满减之后。' }, { at: now - min, kind: 'test', text: 'pnpm test' }], files: 6, ...more })
function bridge(runs: DispatchRun[] = [run('codex-worker/a', 'running')]) {
  return {
    state: vi.fn<DispatchBridge['state']>(async () => ({ at: Date.now(), runs })),
    detail: vi.fn<DispatchBridge['detail']>(async id => ({ run: runs.find(item => item.id === id)!, task: '按优惠券减钱，见 [说明](https://example.com/a) ![图](https://example.com/b.png)', report: '' })),
    stop: vi.fn<DispatchBridge['stop']>(async () => 'stopped'),
    pickFolder: vi.fn<DispatchBridge['pickFolder']>(async () => '/Users/me/shop-web'),
    start: vi.fn<DispatchBridge['start']>(async () => true),
  }
}
const props = (more: Partial<DispatchPageProps> = {}): DispatchPageProps => ({ bridge: bridge(), sessions: [main], running: new Set([main.id]), needs: [], agents: ['codex', 'claude', 'antigravity'], t, nameOf: item => item.title, onOpen: vi.fn(), ...more })
const foreground = (on: boolean) => act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) })
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory() })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; vi.useRealTimers() })

it('每 5 秒取一次，窗口不在前面或离开页面就停，取失败留着上次的内容', async () => {
  const api = bridge()
  const page = render(<DispatchPage {...props({ bridge: api })} />)
  await settle()
  expect(api.state).toHaveBeenCalledTimes(1)
  expect(page.getByRole('button', { name: '在做：优惠金额计算' })).toBeTruthy()
  api.state.mockRejectedValueOnce(new Error('读不到'))
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS) })
  expect(api.state).toHaveBeenCalledTimes(2)
  expect(page.getByRole('button', { name: '在做：优惠金额计算' })).toBeTruthy()
  foreground(false)
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS * 3) })
  expect(api.state).toHaveBeenCalledTimes(2)
  foreground(true)
  await settle()
  expect(api.state).toHaveBeenCalledTimes(3)
  page.unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS * 3) })
  expect(api.state).toHaveBeenCalledTimes(3)
})

it('这一版没有分工按钮；没有项目时是空状态，新项目两样都有才能开始，关掉后想法还在', async () => {
  const api = bridge([])
  const page = render(<DispatchPage {...props({ bridge: api, sessions: [], running: new Set() })} />)
  await settle()
  expect(page.queryByText('分工')).toBeNull()
  expect(page.getByRole('heading', { name: t('dispatch.empty.title') })).toBeTruthy()
  fireEvent.click(page.getAllByRole('button', { name: t('dispatch.new') })[0]!)
  const dialog = page.getByRole('dialog', { name: t('dispatch.new') })
  const idea = within(dialog).getByRole('textbox', { name: t('dispatch.new.idea') }) as HTMLTextAreaElement
  const start = within(dialog).getByRole('button', { name: t('dispatch.new.start') }) as HTMLButtonElement
  expect(idea.maxLength).toBe(maxIdeaLength)
  expect(start.disabled).toBe(true)
  fireEvent.change(idea, { target: { value: '  做个小工具  ' } })
  expect(start.disabled).toBe(true)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('dialog')).toBeNull()
  fireEvent.click(page.getAllByRole('button', { name: t('dispatch.new') })[0]!)
  expect((page.getByRole('textbox', { name: t('dispatch.new.idea') }) as HTMLTextAreaElement).value).toBe('  做个小工具  ')
  await act(async () => { fireEvent.click(page.getByRole('button', { name: t('dispatch.new.pick') })) })
  api.start.mockResolvedValueOnce(false)
  await act(async () => { fireEvent.click(page.getByRole('button', { name: t('dispatch.new.start') })) })
  expect(api.start).toHaveBeenLastCalledWith('做个小工具', '/Users/me/shop-web')
  expect(within(page.getByRole('dialog')).getByRole('alert').textContent).toBe('没打开 Claude 桌面应用，请确认已安装')
  // 正在打开时不能接着改、也关不掉，免得后写的字丢了。
  let opened!: (ok: boolean) => void
  api.start.mockImplementationOnce(() => new Promise(resolve => { opened = resolve }))
  await act(async () => { fireEvent.click(page.getByRole('button', { name: t('dispatch.new.start') })) })
  expect((page.getByRole('textbox', { name: t('dispatch.new.idea') }) as HTMLTextAreaElement).readOnly).toBe(true)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('dialog')).not.toBeNull()
  await act(async () => { opened(true) })
  expect(page.queryByRole('dialog')).toBeNull()
  expect(page.getByRole('status').textContent).toBe('已在 Claude Code 打开，按发送就开始')
})

it('点开在做的活看详情，任务里的链接和图片只当文字；停下要确认，按下后不能重复点，没停下来有提示', async () => {
  const api = bridge()
  const page = render(<DispatchPage {...props({ bridge: api })} />)
  await settle()
  fireEvent.click(page.getByRole('button', { name: '在做：优惠金额计算' }))
  await settle()
  const drawer = page.getByRole('complementary', { name: t('dispatch.drawer') })
  expect(api.detail).toHaveBeenCalledWith('codex-worker/a')
  expect(drawer.textContent).toContain('打算加在满减之后。在跑测试')
  expect(drawer.textContent).toContain('按优惠券减钱')
  expect(drawer.querySelector('a, img, [role="link"]')).toBeNull()
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS) })
  expect(api.detail).toHaveBeenCalledTimes(2)
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stop') }))
  const confirm = within(drawer).getByRole('alertdialog')
  expect(confirm.textContent).toBe('停下「优惠金额计算」？Codex 会停下，已经改的文件留着。Claude Code 会收到这件活结束的通知。停下先不停')
  // Esc 先只收起确认。
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(within(drawer).queryByRole('alertdialog')).toBeNull()
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stop') }))
  let finish!: (value: 'failed' | 'stopped') => void
  api.stop.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const yes = within(drawer).getByRole('button', { name: t('dispatch.stopYes') })
  fireEvent.click(yes)
  expect((within(drawer).getByRole('button', { name: t('dispatch.stopping') }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stopping') }))
  expect(api.stop).toHaveBeenCalledTimes(1)
  await act(async () => { finish('failed') })
  expect(page.getByRole('alert').textContent).toBe('没停下来，再试一次，或去 Claude Code 里停下')
  const before = api.state.mock.calls.length
  await act(async () => { fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stopYes') })) })
  expect(api.stop).toHaveBeenCalledTimes(2)
  expect(within(drawer).queryByRole('alertdialog')).toBeNull()
  expect(api.state.mock.calls.length).toBe(before + 1)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('complementary')).toBeNull()
})

it('需要你的项目能跳回对话，跳不回去按现有说法提示；Claude 的活和排队的活没有停下', async () => {
  const openSession = vi.fn<NonNullable<DispatchPageProps['openSession']>>(async () => ({ ok: true }))
  const page = render(<DispatchPage {...props({ openSession, running: new Set(), needs: [{ sessionId: main.id, kind: 'wait', text: '能不能和满减一起用？', at: now - 12 * min, decisionId: 'approval:1' }] })} />)
  await settle()
  const need = page.getByRole('region', { name: t('dispatch.need') })
  expect(need.textContent).toContain('Claude Code 等你定：能不能和满减一起用？')
  expect(need.textContent).toContain('等了 12 分钟')
  await act(async () => { fireEvent.click(within(need).getByRole('button', { name: t('dispatch.answer') })) })
  expect(openSession).toHaveBeenCalledWith(main.id, 'approval:1')
  openSession.mockResolvedValueOnce({ ok: false, reason: 'missing-window' })
  await act(async () => { fireEvent.click(within(need).getByRole('button', { name: t('dispatch.answer') })) })
  expect(page.getByRole('alert').textContent).toBe('没找到原窗口，请在 Claude Code 里打开')
  fireEvent.click(page.getByRole('button', { name: '等你：算钱' }))
  expect(within(page.getByRole('complementary')).queryByRole('button', { name: t('dispatch.stop') })).toBeNull()
  fireEvent.click(page.getByRole('button', { name: '排队：代码审查' }))
  expect(page.getByRole('complementary').textContent).toContain(t('dispatch.notSent'))
  expect(within(page.getByRole('complementary')).queryByRole('button', { name: t('dispatch.stop') })).toBeNull()
})

it('点进助手和项目，Esc 回首页；关掉的助手没有列', async () => {
  const page = render(<DispatchPage {...props({ agents: ['codex', 'claude'] })} />)
  await settle()
  expect(page.queryByRole('region', { name: 'Antigravity' })).toBeNull()
  fireEvent.click(page.getByRole('button', { name: t('dispatch.agentOpen', { name: 'Codex' }) }))
  expect(page.getByRole('group', { name: t('dispatch.tabs.agents') }).textContent).toBe('01 Codex03 Claude Code')
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(page.getAllByRole('button', { name: t('dispatch.projectOpen', { name: '网店优惠券' }) })[0]!)
  expect(page.container.textContent).toContain('做完 1/3 件')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('group', { name: t('dispatch.tabs.projects') })).toBeNull()
})

function shell(dispatch: WorkbenchShellProps['dispatch']) {
  const snapshot: MonitorSnapshot = { sessions: [main], running: 0, ready: true }
  return render(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })} useMonitor={select => select(snapshot)}
    dispatch={dispatch} projectUsage={async () => null} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
}
const navNames = () => within(screen.getByRole('navigation', { name: t('rail.label') })).getAllByRole('button').map(button => button.getAttribute('aria-label'))
  .filter(name => [t('monitor.overview'), t('dispatch.title'), t('usage.title'), t('monitor.sources'), t('rail.settings')].includes(name ?? ''))

it('左栏顺序是总览、调度、项目用量、来源、设置；没装派活脚本或宿主没有这项能力时不出现调度', async () => {
  vi.useRealTimers()
  const view = shell(bridge())
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '调度', '项目用量', '来源', '设置'])
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.title') }))
  expect(screen.getByRole('button', { name: t('dispatch.title') }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('region', { name: t('dispatch.title') })).toBeTruthy()
  view.unmount()
  const none = bridge()
  none.state.mockResolvedValue(null)
  shell(none)
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '项目用量', '来源', '设置'])
  cleanup()
  shell(undefined)
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '项目用量', '来源', '设置'])
})
