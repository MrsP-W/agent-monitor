// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { MonitorSettingsBridge } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { EMPTY_MONITOR, type MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(params?.[name]))
const now = Date.parse('2026-12-02T08:00:00Z')
const activity = { steps: [], trace: [], files: [], file: null, failed: false, sending: false }
function mount(settingsFileDamaged = false) {
  const disabled = new Set<Parameters<MonitorSettingsBridge['set']>[0]>()
  let extraCodexHomes: string[] = []
  const get = async () => ({ version: '4.2.1', disabled: [...disabled], settingsFileDamaged, extraCodexHomes })
  const bridge: MonitorSettingsBridge = { get, async set(key, enabled) {
    settingsFileDamaged = false
    if (enabled) disabled.delete(key)
    else disabled.add(key)
    return get()
  }, async addCodexHome() {
    extraCodexHomes = ['/worker']
    return get()
  }, async removeCodexHome(path) {
    extraCodexHomes = extraCodexHomes.filter(root => root !== path)
    return get()
  } }
  const snapshot: MonitorSnapshot = {
    running: 1,
    health: { claude: { status: 'ok' }, codex: { status: 'error' }, antigravity: { status: 'missing' } },
    usage: { widgetUpdatedAt: now - 300_000 },
    sessions: [
      { id: 'claude:a', agent: 'claude', title: '待答复会话', surface: 'cli', status: 'running', startedAt: now, cwd: '', prompt: '', files: [],
        steps: [{ id: 'ask', action: 'read', label: 'one.ts', at: now, status: 'done' }], attention: { kind: 'approval', at: now } },
      { id: 'codex:b', agent: 'codex', title: '测试失败会话', surface: 'cli', status: 'error', startedAt: now, cwd: '', prompt: '', files: [],
        steps: [{ id: 'fail', action: 'command', label: 'npm test', at: now, status: 'error' }], attention: { kind: 'error', at: now } },
    ],
  }
  const props = () => <WorkbenchShell t={t} useActivity={select => select(activity)} useMonitor={select => select(snapshot)}
    sessionOf={() => undefined} settingsBridge={bridge} installations={{ harness: true, assistantExecutable: true }} openHarness={async () => true}
    SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
  const view = render(props())
  // The header and the settings page carry the same theme control; any copy may be clicked.
  const click = (name: string) => fireEvent.click(view.getAllByRole('button', { name })[0]!)
  return { view, click, open: async () => { click('设置'); await view.findByText('4.2.1') }, refresh: () => view.rerender(props()) }
}

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('follows the live system theme, remembers the selection and lets the toolbar override it', async () => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => query)
  const { view, click, open } = mount()
  await open()
  const themeGroups = () => view.getAllByRole('group', { name: zh['monitor.theme'] })
  /** Every theme control on the page lists day, night, system in that order and agrees on the selection. */
  const pressed = (name: string) => {
    const states = themeGroups().map((group) => {
      expect(within(group).getAllByRole('button').map(button => button.textContent)).toEqual(['日间', '夜间', '跟随系统'])
      return within(group).getByRole('button', { name }).getAttribute('aria-pressed')
    })
    expect(new Set(states).size).toBe(1)
    return states[0]
  }
  expect(themeGroups()).toHaveLength(2)
  expect(pressed('日间')).toBe('true')
  click('夜间')
  expect(view.container.querySelector('[data-theme=night]')).toBeTruthy()
  click('跟随系统')
  expect(view.container.querySelector('[data-theme=night]')).toBeNull()
  click('总览')
  expect(themeGroups()).toHaveLength(1)
  expect(pressed('跟随系统')).toBe('true')
  act(() => { query.matches = true; query.dispatchEvent(new Event('change')) })
  expect(view.container.querySelector('[data-theme=night]')).toBeTruthy()
  expect(pressed('跟随系统')).toBe('true')
  expect(localStorage.getItem('dsh-monitor-theme')).toBe('system')
  view.unmount()
  const next = mount()
  await next.open()
  expect(next.view.getAllByRole('button', { name: '跟随系统', pressed: true })).toHaveLength(2)
  next.click('总览')
  next.click('日间')
  act(() => { query.matches = false; query.dispatchEvent(new Event('change')); query.matches = true; query.dispatchEvent(new Event('change')) })
  await next.open()
  expect(next.view.getAllByRole('button', { name: '日间', pressed: true })).toHaveLength(2)
  expect(next.view.container.querySelector('[data-theme=night]')).toBeNull()
})

it('lists the selected Codex directory and removes it in settings', async () => {
  const { view, open } = mount()
  await open()
  fireEvent.click(view.getByText('添加目录…'))
  await view.findByText('/worker')
  await act(async () => fireEvent.click(view.getByRole('button', { name: '移除' })))
  expect(view.queryByText('/worker')).toBeNull()
})

it('shows the defaults and recovery notice when saved settings, theme and pins are damaged', async () => {
  localStorage.setItem('dsh-monitor-theme', '{}')
  const { view, open } = mount(true)
  await open()
  const warning = '设置文件损坏，已按默认设置启动'
  expect(view.getByRole('status').textContent).toBe(warning)
  expect(view.getAllByRole('button', { name: '日间', pressed: true })).toHaveLength(2)
  expect(view.getAllByRole('switch', { checked: true })).toHaveLength(6)
  fireEvent.click(view.getByRole('switch', { name: '等你处理时提醒' }))
  await view.findByRole('switch', { name: '等你处理时提醒', checked: false })
  expect(view.queryByText(warning)).toBeNull()
})

it('shows all six groups, the app version, health and the age of the actual CodexBar snapshot', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const { view, open, refresh } = mount()
  await open()
  expect(view.getAllByRole('heading', { level: 3 }).map(item => item.textContent)).toEqual(['外观', '提醒', '启动和窗口', '数据来源', '模型与提供方', '关于'])
  expect(view.getAllByRole('switch', { checked: true })).toHaveLength(6)
  expect(view.getByText(t('monitor.privacy', { hub: '' }))).toBeTruthy()
  // 当天只写几点几分。
  const at = new Date(now - 300_000), time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  expect(view.getByText('上次更新 ' + time)).toBeTruthy()
  clock.mockReturnValue(now + 1)
  refresh()
  expect(view.getByText('上次更新 ' + time + ' · 已超过 5 分钟')).toBeTruthy()
  const row = view.getByRole('switch', { name: '显示 Claude Code' }).closest('label')!
  expect(row.textContent).toContain('检查正常 · 会话 1 · ')
})

it('keeps muted types in attention and removes a hidden source from every overview projection', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { view, click, open } = mount()
  await open()
  async function toggle(name: string) {
    await act(async () => { fireEvent.click(view.getByRole('switch', { name })) })
  }
  await toggle('出错或中途停下时提醒')
  await toggle('等你处理时提醒')
  click('总览')
  expect(view.getByText('等你处理 · 1 · 出错 1')).toBeTruthy()
  await open()
  await toggle('显示 Claude Code')
  click('总览')
  expect(view.getByText('出错 · 1')).toBeTruthy()
  expect(view.getByText(/1 个会话/u)).toBeTruthy()
  const bar = within(view.container.querySelector('[data-monitor-region="source-status"]') as HTMLElement)
  expect(bar.queryByRole('button', { name: /Claude Code/u })).toBeNull()
  const board = view.container.querySelector('[data-monitor-region="overview"]')!
  expect(board.textContent).not.toContain('待答复会话')
  expect(board.textContent).not.toContain('one.ts')
  expect(board.textContent).toContain('运行测试')
  fireEvent.change(view.getByRole('searchbox'), { target: { value: '待答复会话' } })
  expect(view.getByText(zh['monitor.noMatches'])).toBeTruthy()
  fireEvent.change(view.getByRole('searchbox'), { target: { value: '' } })
  // 关掉的一家在设置里仍写着它有几个会话。
  await open()
  expect(view.getByRole('switch', { name: '显示 Claude Code' }).closest('label')!.textContent).toContain('会话 1')
  await toggle('显示 Claude Code')
  click('总览')
  expect(view.getByText('等你处理 · 1 · 出错 1')).toBeTruthy()
})

it('额外的 Codex 目录失效时，设置里 Codex 那一行写明要重新选择；没有失效时照常显示检查结果', async () => {
  const shell = (invalid: readonly string[]) => <WorkbenchShell t={t} useActivity={select => select(activity)}
    useMonitor={select => select(EMPTY_MONITOR)} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null}
    settingsBridge={{ get: async () => ({ version: '5.46.0', disabled: [], extraCodexHomes: ['/外接盘/codex'], ...(invalid.length && { invalidCodexHomes: invalid }) }), set: async () => ({ version: '5.46.0', disabled: [] }) }} />
  const row = async (invalid: readonly string[]) => {
    const view = render(shell(invalid))
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    await act(async () => {})
    const text = (agent: string) => view.container.querySelector(`[data-source='${agent}']`)!.textContent!
    const got = { codex: text('codex'), claude: text('claude'), page: view.container.textContent! }
    view.unmount()
    return got
  }
  const fine = await row([])
  expect(fine.page).not.toContain('有目录需要重新选择')
  const lost = await row(['/外接盘/codex'])
  expect(lost.codex).toContain('有目录需要重新选择')
  expect(lost.codex).not.toContain(zh['monitor.sourceUnchecked'])
  expect(lost.claude).not.toContain('有目录需要重新选择')
  expect(lost.page).toContain('目录已变更或不可用，请重新选择')
})

it('额度、做完和开机打开各有开关，登录项待批准时说明去哪里允许，最新版本在浏览器里打开', async () => {
  let options = { quota: true, done: false, float: true, openAtLogin: 'off' as 'on' | 'off' | 'needs-approval' }
  const settings = () => ({ version: '5.26.0', disabled: [] as const, options })
  const setOption = vi.fn(async (name: string, enabled: boolean) => {
    options = { ...options, [name]: name === 'openAtLogin' ? 'needs-approval' : enabled }
    return settings()
  })
  const open = vi.fn()
  const view = render(<MarkdownDelegateProvider openExternalLink={open}><WorkbenchShell t={t} useActivity={select => select(activity)}
    useMonitor={select => select(EMPTY_MONITOR)} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null}
    settingsBridge={{ get: async () => settings(), set: async () => settings(), setOption }} /></MarkdownDelegateProvider>)
  fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
  const toggle = (name: string, checked: boolean) => view.findByRole('switch', { name, checked })
  await toggle('额度快用完时提醒', true)
  fireEvent.click(await toggle('任务做完时提醒', false))
  await toggle('任务做完时提醒', true)
  fireEvent.click(await toggle('开机时自动打开', false))
  await toggle('开机时自动打开', true)
  fireEvent.click(await toggle('显示桌面浮标', true))
  await toggle('显示桌面浮标', false)
  expect(setOption.mock.calls).toEqual([['done', true], ['openAtLogin', true], ['float', false]])
  expect(view.getByText(zh['monitor.option.needsApproval'])).toBeTruthy()
  options = { ...options, openAtLogin: 'on' }
  fireEvent.focus(window)
  await waitFor(() => expect(view.queryByText(zh['monitor.option.needsApproval'])).toBeNull())
  fireEvent.click(view.getByRole('button', { name: '查看最新版本' }))
  expect(open).toHaveBeenCalledWith('https://github.com/MrsP-W/agent-monitor/releases/latest')
})

it('设置里的开关都在文字左边：放右边的话，宽窗口里字和开关隔着一大段空', async () => {
  const { view, open } = mount()
  await open()
  const switches = view.getAllByRole('switch')
  expect(switches.length).toBeGreaterThanOrEqual(6)
  for (const one of switches) expect(one.closest('label')!.firstElementChild).toBe(one)
})
