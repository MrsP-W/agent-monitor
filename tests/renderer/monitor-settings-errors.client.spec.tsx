// @vitest-environment jsdom
/** 设置读不到或存不上时：说清楚、能重试，打好的字不丢。 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { MonitorSettingsBridge } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { EMPTY_MONITOR } from '../../src/renderer/workbench/monitor/model.ts'

afterEach(() => { cleanup(); localStorage.clear() })
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(params?.[name]))
type Settings = Awaited<ReturnType<MonitorSettingsBridge['get']>>
const settings = (words: readonly string[] = [], openAtLogin: 'on' | 'needs-approval' = 'on'): Settings => ({ version: '6.0.0', disabled: [], options: { quota: true, done: true, openAtLogin },
  explain: { enabled: true, projects: [], sensitiveWords: words, monthTokens: 0, monthLimit: 1000, month: '2026-12' } })

async function mount(extra: Partial<MonitorSettingsBridge> = {}) {
  const get = vi.fn<MonitorSettingsBridge['get']>().mockResolvedValue(settings())
  const bridge = { get, set: vi.fn(async () => settings()), ...extra }
  const view = render(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, failed: false, sending: false })} useMonitor={select => select(EMPTY_MONITOR)}
    sessionOf={() => undefined} settingsBridge={bridge} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
  const click = (name: string) => act(async () => { fireEvent.click(view.getAllByRole('button', { name })[0]!) })
  return { view, get, click, open: () => click(zh['rail.settings']), switches: () => view.getAllByRole<HTMLInputElement>('switch') }
}

it('读不到设置时能重试，读到以后开关可用、错误消失', async () => {
  const get = vi.fn<MonitorSettingsBridge['get']>().mockRejectedValueOnce(new Error('模拟读取失败')).mockRejectedValueOnce(new Error('模拟读取失败')).mockResolvedValue(settings())
  const { view, open, click, switches } = await mount({ get })
  await open()
  expect(view.getByRole('alert').textContent).toContain(zh['monitor.settingsError'])
  expect(switches().every(item => item.disabled)).toBe(true)
  await click(zh['model.retry'])
  expect(view.getByRole('alert').textContent).toContain(zh['monitor.settingsError'])
  await click(zh['model.retry'])
  expect(get).toHaveBeenCalledTimes(3)
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.queryByRole('button', { name: zh['model.retry'] })).toBeNull()
  expect(switches().every(item => !item.disabled)).toBe(true)
})

it.each([['monitor-settings-changed', 'on'], ['focus', 'needs-approval']] as const)('后来由 %s 重新读到设置时，错误跟着消失；存不上时不给重试读取', async (event, login) => {
  const set = vi.fn(async () => { throw new Error('模拟写入失败') })
  const get = vi.fn<MonitorSettingsBridge['get']>().mockResolvedValue(settings([], login))
  const { view, open, switches } = await mount({ get, set })
  await open()
  await act(async () => { fireEvent.click(switches()[0]!) })
  expect(view.getByRole('alert').textContent).toBe(zh['monitor.settingsError'])
  await act(async () => { window.dispatchEvent(new Event(event)) })
  expect(view.queryByRole('alert')).toBeNull()
})

it('敏感词没存上时留在输入框里，存上了才清空', async () => {
  const addExplainWord = vi.fn(async (word: string) => settings([word])).mockRejectedValueOnce(new Error('模拟磁盘已满'))
  const { view, open, click } = await mount({ addExplainWord })
  await open()
  const input = view.getByRole<HTMLInputElement>('textbox', { name: zh['explain.wordInput'] })
  fireEvent.change(input, { target: { value: '示例词' } })
  await click(zh['explain.addWord'])
  expect(view.getByRole('alert')).toBeTruthy()
  expect(input.value).toBe('示例词')
  await click(zh['explain.addWord'])
  expect(addExplainWord.mock.calls).toEqual([['示例词'], ['示例词']])
  expect(view.queryByRole('alert')).toBeNull()
  expect(input.value).toBe('')
  expect(view.getByText('示例词')).toBeTruthy()
})

it.each(['退回失败', '报错'])('解读密钥没存上（%s）时不用重新粘贴，存上了才清空', async how => {
  const status = { source: 'own' as const, harnessInstalled: false, ownSaved: false, readable: false }
  const explainKey = vi.fn<NonNullable<MonitorSettingsBridge['explainKey']>>().mockResolvedValue({ ok: true, status })
  const { view, open } = await mount({ explainKey })
  await open()
  const group = within(view.getByRole('region', { name: zh['explain.title'] }))
  const input = () => group.queryByLabelText<HTMLInputElement>(zh['explain.keyOption.own'], { selector: 'input[type="password"]' })
  const save = () => act(async () => { fireEvent.submit(input()!.closest('form')!) })
  fireEvent.change(input()!, { target: { value: 'synthetic-key' } })
  if (how === '报错') explainKey.mockRejectedValueOnce(new Error('模拟写入失败'))
  else explainKey.mockResolvedValueOnce({ ok: false, reason: 'keySettings' })
  await save()
  expect(group.getByRole('alert').textContent).toContain(zh['explain.keySettings'])
  expect(input()!.value).toBe('synthetic-key')
  explainKey.mockResolvedValueOnce({ ok: true, status: { ...status, ownSaved: true, readable: true } })
  await save()
  expect(explainKey).toHaveBeenLastCalledWith('save', 'synthetic-key')
  expect(input()).toBeNull()
  fireEvent.click(group.getByRole('button', { name: zh['explain.replaceKey'] }))
  expect(input()!.value).toBe('')
})
