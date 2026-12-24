// @vitest-environment jsdom
/** 模型设置里分成「连接」和「默认模型」两块：存其中一块，另一块没存的内容要留着。 */
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelSettings, type ModelSettingsBridge, type ModelSnapshot, type ProviderView } from '../../src/renderer/workbench/ModelSettings.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'

afterEach(() => { cleanup(); sessionStorage.clear() })
const provider = (route: string, extra: Partial<ProviderView> = {}): ProviderView => ({ dynamic: false, route, api: '', baseURL: '', fallbackURL: 'https://api.example', maxTokens: null,
  shared: false, endpointSource: 'catalogEndpoint', models: [], efforts: { flash: ['off', 'high'], pro: ['high'] }, source: 'none', canClear: false, keyLocked: false, ...extra })
const data: ModelSnapshot = {
  inheritanceUnavailable: false, pending: null, profile: '/fixture/desktop', version: 'one', protocols: ['openai-completions'],
  official: provider('official'), providers: [provider('studio', { baseURL: 'https://studio.example' })], defaults: { provider: 'official', model: 'flash', reasoningEffort: '' },
  dynamic: { defaults: false, providers: false }, covered: { official: false, providers: false, defaults: false },
}
const next = (extra: Partial<ModelSnapshot> = {}): ModelSnapshot => ({ ...data, version: 'two', ...extra })

async function open() {
  const read = vi.fn<ModelSettingsBridge['read']>().mockResolvedValue({ ok: true, data })
  const save = vi.fn<ModelSettingsBridge['save']>().mockResolvedValue({ ok: true, data: { ticket: null } })
  const key = vi.fn<ModelSettingsBridge['key']>().mockResolvedValue({ ok: true, data: null })
  const view = render(<ModelSettings bridge={{ read, save, key }} t={name => zh[name]} />)
  await view.findByText(data.profile)
  const field = (name: keyof typeof zh) => view.getByLabelText(zh[name]) as HTMLInputElement
  const type = (name: keyof typeof zh, value: string) => fireEvent.change(field(name), { target: { value } })
  const pick = (route: string) => fireEvent.change(view.getAllByLabelText(zh['model.provider'])[0]!, { target: { value: route } })
  const submit = (part: '连接' | '默认模型') => fireEvent.click(view.getAllByRole('button', { name: zh['model.save'] })[part === '连接' ? 0 : 1]!)
  const again = (snapshot: ModelSnapshot) => read.mockResolvedValue({ ok: true, data: snapshot })
  return { view, read, save, key, field, type, pick, submit, again }
}
type Page = Awaited<ReturnType<typeof open>>
const saved = (page: Page) => waitFor(() => expect(page.view.getByRole('status').textContent).toBe(zh['model.saved']))
const typed = (page: Page) => [page.field('model.endpoint').value, page.field('model.key').value]

it.each(['official', 'studio'])('存默认模型后，%s 没存的地址和密钥还在', async route => {
  const page = await open()
  page.pick(route)
  page.type('model.endpoint', 'https://draft.example')
  page.type('model.key', 'fixture-key')
  page.type('model.model', 'pro')
  page.again(next({ defaults: { provider: 'official', model: 'pro', reasoningEffort: '' } }))
  page.submit('默认模型')
  await saved(page)
  expect(typed(page)).toEqual(['https://draft.example', 'fixture-key'])
  expect(page.field('model.model').value).toBe('pro')
  // 接着存连接，用的是新版本。
  page.submit('连接')
  await waitFor(() => expect(page.save).toHaveBeenCalledTimes(2))
  expect(page.save.mock.calls[1]![0]).toMatchObject({ version: 'two', key: 'set', value: 'fixture-key' })
})

it('存默认模型时，正在填的新增服务商留在原处，重新打开也还在', async () => {
  const page = await open()
  page.pick('')
  page.type('model.route', 'gateway')
  page.type('model.endpoint', 'https://gateway.example')
  page.type('model.key', 'fixture-key')
  page.again(next())
  page.submit('默认模型')
  await saved(page)
  expect(page.field('model.route').value).toBe('gateway')
  expect(typed(page)).toEqual(['https://gateway.example', 'fixture-key'])
  page.view.unmount()
  const { read } = page
  const reopened = render(<ModelSettings bridge={{ read, save: page.save, key: page.key }} t={name => zh[name]} />)
  expect((await reopened.findByLabelText(zh['model.route']) as HTMLInputElement).value).toBe('gateway')
  expect((reopened.getByLabelText(zh['model.key']) as HTMLInputElement).value).toBe('')
})

it('填了一半新增服务商，转去存别的连接，回来还在', async () => {
  const page = await open()
  page.pick('')
  page.type('model.route', 'gateway')
  page.pick('studio')
  page.type('model.endpoint', 'https://moved.example')
  page.again(next({ providers: [provider('studio', { baseURL: 'https://moved.example' })] }))
  page.submit('连接')
  await saved(page)
  expect(page.field('model.endpoint').value).toBe('https://moved.example')
  page.pick('')
  expect(page.field('model.route').value).toBe('gateway')
})

it.each([['不换密钥', null], ['换密钥', 'receipt']])('存连接（%s）后，没存的默认模型选择还在', async (_, ticket) => {
  const page = await open()
  page.type('model.model', 'pro')
  page.type('model.effort', 'high')
  page.type('model.endpoint', 'https://moved.example')
  page.save.mockResolvedValue({ ok: true, data: { ticket } })
  page.again(next({ official: provider('official', { baseURL: 'https://moved.example' }) }))
  page.submit('连接')
  await saved(page)
  expect([page.field('model.model').value, page.field('model.effort').value]).toEqual(['pro', 'high'])
  expect(typed(page)).toEqual(['https://moved.example', ''])
})

it('选中的默认模型随连接一起没了时，回到现在用的那个', async () => {
  const page = await open()
  fireEvent.change(page.view.getAllByLabelText(zh['model.provider'])[1]!, { target: { value: 'studio' } })
  page.pick('studio')
  fireEvent.click(page.view.getByRole('button', { name: zh['model.remove'] }))
  page.again(next({ providers: [] }))
  fireEvent.click(page.view.getByRole('button', { name: zh['model.confirmRemove'] }))
  await saved(page)
  expect((page.view.getAllByLabelText(zh['model.provider'])[1] as HTMLSelectElement).value).toBe('official')
  expect(page.field('model.model').value).toBe('flash')
})

it('存默认模型后没能重新读取时，没存的连接先锁住不丢，读到以后接着填', async () => {
  const page = await open()
  page.type('model.endpoint', 'https://draft.example')
  page.type('model.key', 'fixture-key')
  page.read.mockResolvedValueOnce({ ok: false, error: 'unavailable' })
  page.submit('默认模型')
  const alert = await page.view.findByRole('alert')
  expect(alert.textContent).toContain(zh['model.savedReloadFailed'])
  await waitFor(() => expect(within(alert).getByRole('button').matches(':disabled')).toBe(false))
  expect(page.field('model.key').matches(':disabled')).toBe(true)
  page.again(next())
  fireEvent.click(within(alert).getByRole('button', { name: zh['model.retry'] }))
  await saved(page)
  expect(typed(page)).toEqual(['https://draft.example', 'fixture-key'])
  expect(page.field('model.key').matches(':disabled')).toBe(false)
})

it('连接或默认模型已经在别处改过时，按现在的设置重新显示', async () => {
  const page = await open()
  page.type('model.endpoint', 'https://draft.example')
  page.type('model.key', 'fixture-key')
  page.again(next({ official: provider('official', { baseURL: 'https://elsewhere.example' }) }))
  page.submit('默认模型')
  await saved(page)
  expect(typed(page)).toEqual(['https://elsewhere.example', ''])
  page.type('model.model', 'pro')
  page.again(next({ version: 'three', defaults: { provider: 'studio', model: 'flash', reasoningEffort: 'high' } }))
  page.submit('连接')
  await waitFor(() => expect(page.read).toHaveBeenCalledTimes(3))
  await saved(page)
  expect((page.view.getAllByLabelText(zh['model.provider'])[1] as HTMLSelectElement).value).toBe('studio')
  expect([page.field('model.model').value, page.field('model.effort').value]).toEqual(['flash', 'high'])
})
