// @vitest-environment jsdom
/** Profile revision, credential feedback and scoped submission through the standalone bridge. */
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelSettings, type ModelSettingsBridge, type ModelSnapshot } from '../../src/renderer/workbench/ModelSettings.tsx'
import { WorkbenchShell, useLocalInstallations, type WorkbenchShellProps } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { EMPTY_MONITOR } from '../../src/renderer/workbench/monitor/model.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear() })
const data: ModelSnapshot = {
  inheritanceUnavailable: false, pending: null, profile: '/fixture/profiles/desktop', version: 'one', protocols: ['openai-completions'],
  official: { dynamic: false, route: 'deepseek-official', api: '', baseURL: '', fallbackURL: 'https://api.deepseek.com/anthropic', maxTokens: null,
    shared: false, endpointSource: 'catalogEndpoint', models: [], efforts: { flash: ['off', 'high'] }, source: 'homeEnv', canClear: false, keyLocked: false },
  providers: [], defaults: { provider: 'deepseek-official', model: 'flash', reasoningEffort: '' },
  dynamic: { defaults: false, providers: false },
  covered: { official: false, providers: false, defaults: false },
}
function mockBridge(snapshot = data) {
  const read = vi.fn<ModelSettingsBridge['read']>().mockResolvedValue({ ok: true, data: snapshot })
  const save = vi.fn<ModelSettingsBridge['save']>().mockResolvedValue({ ok: true, data: { ticket: null } })
  const key = vi.fn<ModelSettingsBridge['key']>().mockResolvedValue({ ok: true, data: null })
  return { read, save, key }
}
function open(snapshot = data) {
  const bridge = mockBridge(snapshot)
  const view = render(<ModelSettings bridge={bridge} t={k => zh[k]} />)
  return { ...bridge, view }
}
it('shows the desktop profile and detected fallback without offering to erase an environment key', async () => {
  const { view } = open()
  await view.findByText(data.profile)
  expect(view.getByText(zh['model.homeEnv'])).toBeTruthy()
  expect(view.getByText(zh['model.localOnly'])).toBeTruthy()
  expect(view.queryByRole('button', { name: zh['model.clear'] })).toBeNull()
  expect((view.getByLabelText(zh['model.key']) as HTMLInputElement).type).toBe('password')
})
it.each([
  ['writeKey', '新密钥未保存，原设置仍然生效。可以重试。'],
  ['switchSettings', '新设置未启用，原设置仍然生效。可以重试。'],
  ['removeOldKey', '新设置已生效，旧密钥还没清除。可以重试清除。'],
  ['clearKey', '密钥还没清除，原设置仍然生效。可以重试。'],
] as const)('显示 %s 对应的保存结果，重新打开后仍能继续', async (step, notice) => {
  const { view, save, key } = open()
  save.mockResolvedValue({ ok: true, data: { ticket: 'receipt' } })
  key.mockResolvedValueOnce({ ok: false, error: step })
  fireEvent.change(await view.findByLabelText(zh['model.endpoint']), { target: { value: 'https://new.example' } })
  expect(view.getByText(zh['model.rekey'])).toBeTruthy()
  fireEvent.change(view.getByLabelText(zh['model.key']), { target: { value: 'fixture-key' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  await view.findByText(notice)
  expect(save.mock.calls[0]?.[0].value).toBe('fixture-key')
  view.unmount()
  const restored = open({ ...data, pending: { route: 'deepseek-official', ticket: 'receipt', step } })
  await restored.view.findByText(notice)
  fireEvent.click(restored.view.getByRole('button', { name: zh['model.retry'] }))
  restored.read.mockResolvedValue({ ok: true, data })
  await restored.view.findByRole('status')
  expect(save).toHaveBeenCalledTimes(1)
  expect(key.mock.calls).toEqual([[{ ticket: 'receipt' }]])
  expect(restored.key.mock.calls).toEqual([[{ ticket: 'receipt' }]])
  expect(restored.save).not.toHaveBeenCalled()
  await waitFor(() => expect((restored.view.getByLabelText(zh['model.key']) as HTMLInputElement).value).toBe(''))
})
it('保存设置失败后保留表单，点保存可重试', async () => {
  const { view, save, key } = open()
  const endpoint = await view.findByLabelText(zh['model.endpoint'])
  fireEvent.change(endpoint, { target: { value: 'https://draft.example' } })
  save.mockResolvedValueOnce({ ok: false, error: 'switchSettings' })
  const button = view.getAllByRole('button', { name: zh['model.save'] })[0]!
  fireEvent.click(button)
  await view.findByText('新设置未启用，原设置仍然生效。可以重试。')
  expect(view.getByDisplayValue('https://draft.example')).toBe(endpoint)
  fireEvent.click(button)
  await view.findByText(zh['model.saved'])
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0])
  expect(key).not.toHaveBeenCalled()
})

it('未收到保存结果时提示重试，由原票据继续核对', async () => {
  const { view, save, key } = open()
  save.mockResolvedValueOnce({ ok: true, data: { ticket: 'receipt' } })
  key.mockRejectedValueOnce(new Error('模拟回执丢失'))
  fireEvent.change(await view.findByLabelText(zh['model.key']), { target: { value: 'fixture-key' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  await view.findByText('暂时无法确认保存结果。请重试。')
  fireEvent.click(view.getByRole('button', { name: zh['model.retry'] }))
  await view.findByText(zh['model.saved'])
  expect(key.mock.calls).toEqual([[{ ticket: 'receipt' }], [{ ticket: 'receipt' }]])
  expect(save).toHaveBeenCalledTimes(1)
})
it.each(['rejection', 'error reply'])('retries the settings read after a saved key and a read %s', async (failure) => {
  const bridge = mockBridge()
  const { read, save, key } = bridge
  const page = openSettingsPage(bridge).view
  const view = within(page.getByRole('region', { name: zh['monitor.harnessModels'] }))
  const input = await view.findByLabelText(zh['model.key'])
  save.mockResolvedValueOnce({ ok: true, data: { ticket: 'receipt' } })
  if (failure === 'rejection') read.mockRejectedValueOnce(new Error('fixture read failed'))
  else read.mockResolvedValueOnce({ ok: false, error: 'unavailable' })
  fireEvent.change(input, { target: { value: 'fixture-key' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  const alert = await view.findByRole('alert')
  expect(alert.textContent).toContain('更改已保存，但未能重新读取设置。')
  expect(view.queryByLabelText(zh['model.key'])).toBeNull()
  read.mockResolvedValueOnce({ ok: true, data: { ...data, official: { ...data.official, source: 'saved', canClear: true } } })
  fireEvent.click(within(alert).getByRole('button', { name: zh['model.retry'] }))
  await view.findByRole('button', { name: zh['model.clear'] })
  expect(view.getByRole('status').textContent).toBe(zh['model.saved'])
  expect(read).toHaveBeenCalledTimes(3)
  expect(save).toHaveBeenCalledTimes(1)
  expect(key.mock.calls).toEqual([[{ ticket: 'receipt' }]])
})

it.each([
  ['covered', '设置已被覆盖。', 'covered'],
  ['shared', '其他设置也在用这把密钥，已保留。', 'partialShared'],
  ['stale', '设置已变化。', 'partialStale'],
] as const)('重新读取失败时保留 %s 提示，重试只读取设置', async (error, outcome, recovered) => {
  const { view, read, save, key } = open()
  const input = await view.findByLabelText(zh['model.key'])
  save.mockResolvedValueOnce({ ok: true, data: { ticket: 'receipt' } })
  key.mockResolvedValueOnce({ ok: false, error })
  read.mockRejectedValueOnce(new Error('fixture read failed')).mockResolvedValueOnce({ ok: false, error: 'unavailable' })
  fireEvent.change(input, { target: { value: 'fixture-key' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  const notice = outcome + '未能重新读取设置，请重试读取。'
  for (const calls of [2, 3]) {
    await view.findByText(notice)
    const retry = view.getByRole('button', { name: zh['model.retry'] })
    await waitFor(() => expect(retry.matches(':disabled')).toBe(false))
    expect(read).toHaveBeenCalledTimes(calls)
    expect(view.queryByLabelText(zh['model.key'])).toBeNull()
    fireEvent.click(retry)
  }
  await view.findByText(zh[`model.${recovered}`])
  expect(read).toHaveBeenCalledTimes(4)
  expect(save).toHaveBeenCalledTimes(1)
  expect(key.mock.calls).toEqual([[{ ticket: 'receipt' }]])
})

it('密钥票据被覆盖后立即读取当前设置，恢复表单并锁住被覆盖的字段', async () => {
  const { view, save, key, read } = open()
  const input = await view.findByLabelText(zh['model.key'])
  save.mockResolvedValueOnce({ ok: true, data: { ticket: 'receipt' } })
  key.mockResolvedValueOnce({ ok: false, error: 'covered' })
  read.mockResolvedValueOnce({ ok: true, data: { ...data, version: 'two', covered: { ...data.covered, official: true } } })
  fireEvent.change(input, { target: { value: 'fixture-key' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  const alert = await view.findByRole('alert')
  expect(alert.textContent).toBe(zh['model.covered'])
  expect(view.getByLabelText(zh['model.key']).matches(':disabled')).toBe(true)
  expect(view.queryByRole('button', { name: zh['model.retry'] })).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
  expect(key.mock.calls).toEqual([[{ ticket: 'receipt' }]])
})

it.each(['unavailable', 'inheritance'] as const)('reloads the open settings form after a %s save error', async (error) => {
  const { view, read, save, key } = open()
  const endpoint = await view.findByLabelText(zh['model.endpoint'])
  fireEvent.change(endpoint, { target: { value: 'https://draft.example' } })
  save.mockResolvedValueOnce({ ok: false, error })
  const form = endpoint.closest('form')
  if (!form) throw new Error('Missing connection form')
  fireEvent.click(within(form).getByRole('button', { name: zh['model.save'] }))
  const alert = await view.findByRole('alert')
  expect(alert.textContent).toContain(zh[`model.${error}`])
  expect(view.getByDisplayValue('https://draft.example')).toBe(endpoint)
  read.mockResolvedValueOnce({ ok: true, data: { ...data, official: { ...data.official, baseURL: 'https://recovered.example' } } })
  fireEvent.click(within(alert).getByRole('button', { name: zh['model.retry'] }))
  await view.findByDisplayValue('https://recovered.example')
  expect(view.queryByRole('alert')).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledTimes(1)
  expect(key).not.toHaveBeenCalled()
})

it('reloads a stale revision and locks the overridden section', async () => {
  const { view, read, save } = open()
  await view.findByText(data.profile)
  save.mockResolvedValueOnce({ ok: false, error: 'stale' })
  read.mockResolvedValueOnce({ ok: true, data: { ...data, version: 'two', covered: { ...data.covered, official: true } } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  await view.findByText(zh['model.stale'])
  expect(view.getByLabelText(zh['model.key']).matches(':disabled')).toBe(true)
  expect(view.getByText(zh['model.covered'])).toBeTruthy()
  expect(view.getByLabelText(zh['model.model']).matches(':disabled')).toBe(false)
})
it('submits typed route and model IDs, and only offers configured defaults', async () => {
  const { view, save } = open()
  await view.findByText(data.profile)
  fireEvent.change(view.getAllByLabelText(zh['model.provider'])[0]!, { target: { value: '' } })
  fireEvent.change(view.getByLabelText(zh['model.route']), { target: { value: 'studio' } })
  fireEvent.change(view.getByLabelText(zh['model.endpoint']), { target: { value: 'https://studio.test' } })
  fireEvent.change(view.getByLabelText(zh['model.models']), { target: { value: 'one\ntwo' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  await waitFor(() => expect(save).toHaveBeenCalledWith({ version: 'one', key: 'keep', change: {
    kind: 'add', route: 'studio', api: 'openai-completions', baseURL: 'https://studio.test', models: ['one', 'two'],
  } }))
  expect(within(view.getByLabelText(zh['model.model'])).getAllByRole('option').map(o => o.textContent)).toEqual(['flash'])
})

it('selects the new default provider’s first model and clears the previous reasoning effort', async () => {
  const provider = { ...data.official, route: 'studio', efforts: { first: ['low'], second: [] } }
  const { view, save } = open({ ...data, providers: [provider], defaults: { ...data.defaults, reasoningEffort: 'high' } })
  await view.findByText(data.profile)
  const form = view.getByRole('heading', { name: zh['model.defaults'] }).closest('form')
  if (!form) throw new Error('Missing defaults form')
  fireEvent.change(within(form).getByLabelText(zh['model.provider']), { target: { value: 'studio' } })
  fireEvent.click(within(form).getByRole('button', { name: zh['model.save'] }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({
    version: data.version, key: 'keep', change: { kind: 'defaults', provider: 'studio', model: 'first', reasoningEffort: '' },
  }))
})

it('confirms the detected destination before setting a separate desktop key', async () => {
  const official = { ...data.official, shared: true, source: 'saved' as const, endpointSource: 'loginShell' as const, fallbackURL: 'https://gateway.test' }
  const { view, save } = open({ ...data, official })
  await view.findByText(zh['model.shared'])
  expect(view.getByLabelText(zh['model.key']).matches(':disabled')).toBe(true)
  expect(view.getByText(official.fallbackURL)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: zh['model.separate'] }))
  fireEvent.click(view.getByRole('button', { name: zh['model.confirmAddress'] }))
  fireEvent.change(view.getByLabelText(zh['model.key']), { target: { value: 'fixture-new' } })
  fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[0]!)
  await waitFor(() => expect(save).toHaveBeenCalledWith({ version: 'one', key: 'separate', value: 'fixture-new',
    change: { kind: 'official', baseURL: official.fallbackURL, maxTokens: null } }))
})

it('excludes a previously selected unserviceable route and disables editing without bundle data', async () => {
  const broken = { ...data.official, route: 'broken', efforts: {} }
  const { view } = open({ ...data, inheritanceUnavailable: true, defaults: { ...data.defaults, provider: 'broken' }, providers: [broken] })
  await view.findByText(zh['model.inheritance'])
  const defaults = view.getAllByLabelText(zh['model.provider'])[1]!
  expect(within(defaults).queryByRole('option', { name: 'broken' })).toBeNull()
  expect(view.getByLabelText(zh['model.key']).matches(':disabled')).toBe(true)
})

function openSettingsPage(bridge: ModelSettingsBridge, harness = true) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('innerWidth', 390)
  const preferences = {
    get: vi.fn(async () => ({ version: '5.6.1', disabled: [] })),
    set: vi.fn(async () => ({ version: '5.6.1', disabled: ['approval'] as const })),
  }
  const launch = vi.fn()
  const view = render(<WorkbenchShell t={key => zh[key]}
    useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })}
    useMonitor={select => select(EMPTY_MONITOR)} sessionOf={() => undefined}
    SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} installations={{ harness, assistantExecutable: true }} openHarness={launch} settingsBridge={preferences}
    renderModelSettings={() => <ModelSettings t={key => zh[key]} bridge={bridge} />} />)
  fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
  return { view, preferences, launch }
}

it('embeds the editor in its own settings group and keeps its draft while changing monitor preferences', async () => {
  const bridge = mockBridge()
  const { view, preferences, launch } = openSettingsPage(bridge)
  await view.findByText(data.profile)
  expect(view.queryByText(zh['monitor.harnessOpen'])).toBeNull()
  const settings = within(view.container.querySelector<HTMLElement>('[data-monitor-region="settings"]')!)
  expect(settings.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([
    zh['monitor.appearance'], zh['monitor.notifications'], zh['monitor.startup'], zh['monitor.dataSources'], zh['monitor.harnessModels'], zh['monitor.about'],
  ])
  const modelGroup = settings.getByRole('region', { name: zh['monitor.harnessModels'] })
  fireEvent.change(within(modelGroup).getByLabelText(zh['model.key']), { target: { value: 'draft' } })
  fireEvent.click(settings.getByRole('switch', { name: zh['monitor.notify.approval'] }))
  await settings.findByRole('switch', { name: zh['monitor.notify.approval'], checked: false })
  expect(preferences.set).toHaveBeenCalledWith('approval', false)
  for (const theme of ['monitor.night', 'monitor.day'] as const) {
    fireEvent.click(settings.getByRole('button', { name: zh[theme] }))
    expect((settings.getByLabelText(zh['model.key']) as HTMLInputElement).value).toBe('draft')
  }
  expect(bridge.read).toHaveBeenCalledTimes(1)
  expect(launch).not.toHaveBeenCalled()
})

it.each(['保存', '取消', '换版', '换配置'])('重载后恢复新增供应商表单，密钥始终留空，%s 清除草稿', async action => {
  const bridge = mockBridge()
  const edit = (view: ReturnType<typeof render>, label: keyof typeof zh, value: string) =>
    fireEvent.change(view.getByLabelText(zh[label]), { target: { value } })
  let page = openSettingsPage(bridge).view
  await page.findByText(data.profile)
  fireEvent.change(page.getAllByLabelText(zh['model.provider'])[0]!, { target: { value: '' } })
  edit(page, 'model.route', 'studio')
  for (const address of ['https://user:url-secret@gateway.test', 'https://gateway.test?key=url-secret']) {
    edit(page, 'model.endpoint', address)
    expect(JSON.stringify(sessionStorage)).not.toContain('url-secret')
  }
  edit(page, 'model.endpoint', 'https://gateway.test/v1')
  edit(page, 'model.models', 'first\nsecond')
  edit(page, 'model.key', 'test-secret')
  expect(JSON.stringify(sessionStorage)).not.toContain('test-secret')
  bridge.save.mockResolvedValueOnce({ ok: false, error: 'invalid' })
  fireEvent.click(page.getAllByRole('button', { name: zh['model.save'] })[0]!)
  await page.findByText(zh['model.invalid'])
  page.unmount()
  page = openSettingsPage(bridge).view
  await page.findByText(data.profile)
  expect((page.getByLabelText(zh['model.route']) as HTMLInputElement).value).toBe('studio')
  expect((page.getByLabelText(zh['model.endpoint']) as HTMLInputElement).value).toBe('https://gateway.test/v1')
  expect((page.getByLabelText(zh['model.models']) as HTMLTextAreaElement).value).toBe('first\nsecond')
  expect((page.getByLabelText(zh['model.key']) as HTMLInputElement).value).toBe('')
  const provider = page.getAllByLabelText(zh['model.provider'])[0]!
  fireEvent.change(provider, { target: { value: data.official.route } })
  fireEvent.change(provider, { target: { value: '' } })
  expect((page.getByLabelText(zh['model.route']) as HTMLInputElement).value).toBe('studio')
  if (action === '保存') {
    fireEvent.click(page.getAllByRole('button', { name: zh['model.save'] })[0]!)
    await page.findByText(zh['model.saved'])
    expect(bridge.save).toHaveBeenLastCalledWith({ key: 'keep', version: data.version,
      change: { kind: 'add', route: 'studio', baseURL: 'https://gateway.test/v1', api: data.protocols[0], models: ['first', 'second'] } })
  } else if (action === '取消') {
    fireEvent.click(page.getByRole('button', { name: zh['model.cancel'] }))
  } else {
    const changed = action === '换版' ? { ...data, version: 'two' } : { ...data, profile: '/another' }
    bridge.read.mockResolvedValueOnce({ ok: true, data: changed })
  }
  page.unmount()
  page = openSettingsPage(bridge).view
  await page.findByLabelText(zh['model.endpoint'])
  expect(page.queryByLabelText(zh['model.route'])).toBeNull()
  expect(JSON.stringify(sessionStorage)).not.toContain('gateway.test')
})

it('没装 Harness 时设置隐藏编辑器和外部入口，也不读取模型', async () => {
  const bridge = mockBridge()
  const { view, launch } = openSettingsPage(bridge, false)
  await view.findByText('5.6.1')
  expect(view.queryByText(zh['monitor.harnessModels'])).toBeNull()
  expect(view.queryByText(zh['monitor.harnessOpen'])).toBeNull()
  expect(bridge.read).not.toHaveBeenCalled()
  expect(launch).not.toHaveBeenCalled()
})

function HostSettings(props: Partial<WorkbenchShellProps>) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  return <WorkbenchShell t={key => zh[key]}
    useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })}
    useMonitor={select => select(EMPTY_MONITOR)} sessionOf={() => undefined}
    SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} {...props} />
}

it.each(['编辑器', '启动按钮'])('宿主未传安装状态时保留 Harness %s', async entry => {
  const open = vi.fn(async () => true)
  const view = render(<HostSettings {...(entry === '编辑器' ? { renderModelSettings: () => <b>宿主模型设置</b> } : { openHarness: open })} />)
  fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
  if (entry === '编辑器') expect(view.getByText('宿主模型设置')).toBeTruthy()
  else {
    fireEvent.click(view.getByRole('button', { name: zh['monitor.harnessOpen'] }))
    await waitFor(() => expect(open).toHaveBeenCalledOnce())
  }
})

it('窗口恢复可见和进入设置时重查安装状态，失败可重试，过期结果不覆盖新结果', async () => {
  const installed = { harness: true, assistantExecutable: true }
  const absent = { harness: false, assistantExecutable: false }
  const old = Promise.withResolvers<typeof installed>()
  const read = vi.fn().mockResolvedValueOnce(absent).mockRejectedValueOnce(new Error('读取失败'))
    .mockReturnValueOnce(old.promise).mockResolvedValueOnce(installed).mockResolvedValueOnce(absent)
  const visibility = (value: boolean) => {
    document.documentElement.dataset.visible = String(value)
    fireEvent(window, new Event('monitor-visible'))
  }
  const previous = document.documentElement.dataset.visible
  try {
    visibility(true)
    function StandaloneSettings() {
      const { installations, refreshInstallations } = useLocalInstallations(read)
      return <HostSettings installations={installations} onEnterSettings={refreshInstallations}
        renderModelSettings={installations?.harness ? () => <b>宿主模型设置</b> : undefined} />
    }
    const view = render(<StandaloneSettings />)
    await act(async () => {})
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    await act(async () => {})
    expect(read).toHaveBeenCalledTimes(2)
    expect(view.queryByText('宿主模型设置')).toBeNull()
    visibility(false)
    expect(read).toHaveBeenCalledTimes(2)
    visibility(true)
    visibility(true)
    expect(read).toHaveBeenCalledTimes(3)
    fireEvent.click(view.getByRole('button', { name: zh['monitor.overview'] }))
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    expect(await view.findByText('宿主模型设置')).toBeTruthy()
    await act(async () => { old.resolve(absent) })
    expect(view.getByText('宿主模型设置')).toBeTruthy()
    visibility(false)
    visibility(true)
    await waitFor(() => expect(view.queryByText('宿主模型设置')).toBeNull())
    expect(read).toHaveBeenCalledTimes(5)
  } finally {
    if (previous === undefined) delete document.documentElement.dataset.visible
    else document.documentElement.dataset.visible = previous
  }
})
