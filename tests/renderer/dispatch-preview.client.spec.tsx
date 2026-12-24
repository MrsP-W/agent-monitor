// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maxGroupFiles, maxGroupText, type DispatchBridge, type DispatchRun, type GroupChat, type GroupFile, type GroupInfo, type GroupMessage, type GroupSay } from '../../src/shared/dispatch.ts'
import { groupTasks } from '../../src/shared/group-tasks.ts'
import { mentions } from '../../src/main/direct-dispatch.ts'
import type { ChangesSnapshot } from '../../src/shared/changes.ts'
import type { PreviewAsk, PreviewBridge, PreviewSnapshot, PreviewSpot, PreviewTell } from '../../src/shared/preview.ts'
import { DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { forgetPreview, movePreview, previewUnsent } from '../../src/renderer/workbench/DispatchPreview.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { ProjectSnapshot } from '../../src/shared/project.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { notesDisk, quits } from './notes-disk.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 22, 15).getTime(), min = 60_000
const URL_ = 'http://127.0.0.1:5173/', ORIGIN = 'http://127.0.0.1:5173'
let seq = 0
const msg = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++seq}`, at: Date.now(), from, kind, text, ...more })
const run = (id: string): DispatchRun => ({ id, agent: 'antigravity', role: 'write', model: 'm', title: '照着意见改', dir: '/Users/me/shop', session: '', state: 'running', startedAt: now, lastAt: now, steps: [], files: 1 })
const spot = (what: string, more: Partial<PreviewSpot> = {}): PreviewSpot => ({ page: '/', pageName: '首页', path: `body>${what}`, what, dx: .5, dy: .5, ...more })

/** 假的后台：群忙不忙、项目跑没跑、截图和存附件的结果都能在测试里换。 */
function bridge(snapshot: PreviewSnapshot | null = { kind: 'web', state: 'running', url: URL_ }) {
  const info: GroupInfo = { key: '网店', name: '网店', dir: '/Users/me/shop', busy: false, waiting: false }
  const chat: GroupChat = { key: '网店', messages: [{ ...msg('me', 'say', '做个首页'), at: now - 20 * min }, { ...msg('claude', 'summary', '首页做好了'), at: now - 10 * min }], runs: [], outside: [], tasks: [] }
  const listeners = new Set<(key: string) => void>()
  const previews = {
    read: vi.fn<PreviewBridge['read']>(async () => api.snap), onChange: vi.fn<PreviewBridge['onChange']>(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }),
    start: vi.fn<PreviewBridge['start']>(async () => true), stop: vi.fn<PreviewBridge['stop']>(async () => true), openFile: vi.fn<PreviewBridge['openFile']>(async () => true),
    capture: vi.fn<PreviewBridge['capture']>(async () => { api.seen.push(document.querySelector('[data-snapping]') !== null); return new Uint8Array([137, 80, 78, 71]) }),
  }
  const api = {
    info, now: chat, snap: snapshot, said: 'ok' as GroupSay, seen: [] as boolean[],
    async become(next: PreviewSnapshot | null) { api.snap = next; for (const listener of listeners) listener('网店'); await settle() },
    previews: previews as typeof previews | undefined,
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [{ ...info }] })),
    chat: vi.fn<DispatchBridge['chat']>(async () => ({ ...chat, messages: [...chat.messages], runs: [...chat.runs], tasks: groupTasks(chat.messages, chat.runs, chat.claude !== undefined) })),
    say: vi.fn<DispatchBridge['say']>(async (_key, text, _ask, files, _look, _named, task) => { if (api.said === 'ok') chat.messages.push(msg('me', 'say', text, { ...(task && { task }), ...(files && { files: files.map(id => ({ id, name: id.slice(2), kind: 'image' as const, size: 4 })) }) })); return api.said }),
    attach: vi.fn<DispatchBridge['attach']>(async (_key, file) => ({ id: `f-${file.name}`, name: file.name, kind: 'image', size: file.size }) satisfies GroupFile),
    discard: vi.fn<DispatchBridge['discard']>(async () => true),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [] })), decisions: vi.fn<DispatchBridge['decisions']>(async () => ({ at: Date.now(), items: [] })),
    rules: vi.fn<DispatchBridge['rules']>(async () => []), recap: vi.fn<DispatchBridge['recap']>(async () => null), effect: vi.fn<DispatchBridge['effect']>(async () => null),
    roles: vi.fn<DispatchBridge['roles']>(async () => null), onHearing: vi.fn<DispatchBridge['onHearing']>(() => () => {}), preview: vi.fn<DispatchBridge['preview']>(async () => null),
  }
  return api
}
type Api = ReturnType<typeof bridge>
/** 一小步一小步走，每步之间让界面先画出来：截图要等标记画好。 */
const tick = async (ms: number) => { for (let left = ms; left >= 0; left -= 20) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 20)) }) }
const settle = () => tick(0)
const refresh = () => tick(DISPATCH_REFRESH_MS + 100)
const panel = () => within(screen.getByRole('region', { name: t('dispatch.preview') }))
const button = (name: string | RegExp) => panel().getByRole('button', { name }) as HTMLButtonElement
/** 整个项目的入口收在「更多」里：先点开再找。 */
const menu = () => { const more = screen.queryByRole('button', { name: t('dispatch.group.more') }); if (more?.getAttribute('aria-expanded') === 'false') fireEvent.click(more); return more && document.getElementById(more.getAttribute('aria-controls')!) }
const entry = () => within(menu()!).getByRole('button', { name: t('dispatch.preview') })
const view = () => panel().getByTitle(t('dispatch.preview.page')) as HTMLIFrameElement
const box = () => panel().getByRole('textbox') as HTMLTextAreaElement

/** 页面那一侧：记下面板问的话，按要跟踪的位置回报在哪。 */
let asks: { ask: PreviewAsk; to: string }[] = []
let spots: { id: string; spot: PreviewSpot }[] = []
let answers = true
const tell = (message: Record<string, unknown>, more: { source?: Window | null; origin?: string } = {}) => act(() => { window.dispatchEvent(new MessageEvent('message', { data: { preview: 'tell', ...message }, source: view().contentWindow, origin: ORIGIN, ...more })) })
function hook() {
  const target = view().contentWindow!
  vi.spyOn(target, 'postMessage').mockImplementation(((ask: PreviewAsk, to: string) => {
    asks.push({ ask, to })
    if (ask.type === 'track') spots = ask.spots
    if (answers && ask.type !== 'picking') setTimeout(() => {
      if (target.closed || !document.querySelector('iframe')) return
      window.dispatchEvent(new MessageEvent('message', { data: { preview: 'tell', type: 'places', places: Object.fromEntries(spots.map((one, index) => [one.id, { x: 40 + index * 30, y: 60 }])) } satisfies PreviewTell, source: target, origin: ORIGIN }))
    }, 1)
  }) as typeof target.postMessage)
}
async function open(api: Api, ready = true) {
  const page = render(<DispatchPage bridge={api as unknown as DispatchBridge} initial={{ at: now, groups: [api.info] }} t={t} />)
  await settle()
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(one => one.querySelector('strong')?.textContent === '网店')!)
  await settle()
  await enter(ready)
  return page
}
/** thing 是从另开的哪件事那一块进去。 */
async function enter(ready = true, thing?: string) {
  fireEvent.click(thing ? within(screen.getByRole('region', { name: thing })).getByRole('button', { name: t('dispatch.preview') }) : entry()); await settle()
  if (document.querySelector('iframe') && ready) { hook(); tell({ type: 'ready' }); await tick(5) }
}
/** 指着一处写一条，点「先记下」，等画面截好。 */
async function note(what: string, text: string, wait = 1000) {
  if (button(t('dispatch.preview.pick')).getAttribute('aria-pressed') !== 'true') fireEvent.click(button(t('dispatch.preview.pick')))
  tell({ type: 'picked', spot: spot(what) }); await settle()
  fireEvent.change(box(), { target: { value: text } })
  fireEvent.click(button(t('dispatch.changes.note.save')))
  await tick(wait)
}
const send = async () => { fireEvent.click(button(t('dispatch.changes.send'))); await tick(50) }
/** 群里干活：忙起来，或者说完总结歇下。 */
async function work(api: Api, busy: boolean, summary?: string) { api.info.busy = busy; api.now.runs = busy ? [run('r1')] : []; if (summary) api.now.messages.push(msg('claude', 'summary', summary)); await refresh() }
const checks = (n: number) => panel().queryByRole('region', { name: t('dispatch.preview.check', { n }) })
/** 一条意见发出去、改好、回到逐条看。 */
async function round(api: Api) {
  await open(api); await note('按钮', '按钮太淡'); await send()
  await work(api, true); await work(api, false, '改好了'); await enter()
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory(); asks = []; spots = []; answers = true; seq = 0
  URL.createObjectURL = vi.fn(() => `blob:shot-${++seq}`); URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1120); vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 10.4, y: 20.2, left: 10.4, top: 20.2, width: 800.4, height: 500, right: 810.8, bottom: 520.2, toJSON: () => ({}) })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

it('后台没有「看效果」时，群名旁和总结末尾都没有入口', async () => {
  const api = bridge(); api.previews = undefined
  render(<DispatchPage bridge={api as unknown as DispatchBridge} initial={{ at: now, groups: [api.info] }} t={t} />)
  await settle()
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(one => one.querySelector('strong')?.textContent === '网店')!); await settle()
  expect(screen.getByText('首页做好了')).toBeTruthy()
  expect(screen.queryByRole('button', { name: t('dispatch.preview') })).toBeNull()
})

it('没跑过点「跑起来」，启动时看得到走到哪一步，能停下；跑着才有页面和意见', async () => {
  const api = bridge({ kind: 'web', state: 'idle' })
  await open(api)
  expect(panel().queryByRole('button', { name: t('dispatch.changes.send') })).toBeNull()
  fireEvent.click(button(t('dispatch.preview.start')))
  expect(api.previews!.start).toHaveBeenCalledWith('网店')
  await api.become({ kind: 'web', state: 'starting', step: 'prepare' })
  expect(panel().getAllByRole('listitem').map(item => item.dataset.state)).toEqual(['done', 'now', 'next'])
  fireEvent.click(button(t('dispatch.preview.stop')))
  expect(api.previews!.stop).toHaveBeenCalledWith('网店')
  await api.become({ kind: 'web', state: 'running', url: URL_ })
  expect(view().getAttribute('src')).toBe(URL_)
  expect(button(t('dispatch.changes.send')).disabled).toBe(true)
})

it('没跑起来：说清原因，原始报错收着，「让他们修」把原因和报错发回去', async () => {
  const api = bridge({ kind: 'web', state: 'failed', why: 'missing', detail: "Cannot find package 'vite'" })
  await open(api)
  expect(panel().getByRole('alert').textContent).toContain(t('dispatch.preview.why.missing'))
  expect(panel().queryByText("Cannot find package 'vite'")).toBeNull()
  fireEvent.click(button(t('dispatch.preview.detail')))
  expect(panel().getByText("Cannot find package 'vite'")).toBeTruthy()
  fireEvent.click(button(t('dispatch.preview.retry')))
  expect(api.previews!.start).toHaveBeenCalledTimes(1)
  fireEvent.click(button(t('dispatch.preview.fix'))); await settle()
  expect(api.say.mock.calls[0]![1]).toContain("Cannot find package 'vite'")
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
})

it('不是网页：脚本看输出和文件，桌面应用在自己窗口里看，认不出来说怎么办；都没有写意见', async () => {
  const api = bridge({ kind: 'script', state: 'idle', output: { at: now - min, text: '合计 128 单', files: ['销量.xlsx'] } })
  await open(api)
  expect(panel().getByText('合计 128 单')).toBeTruthy()
  fireEvent.click(button(/销量\.xlsx/u))
  expect(api.previews!.openFile).toHaveBeenCalledWith('网店', 0)
  await api.become({ kind: 'app', state: 'idle' })
  fireEvent.click(button(t('dispatch.preview.app.open')))
  expect(api.previews!.start).toHaveBeenCalledTimes(1)
  await api.become({ kind: 'app', state: 'running' })
  expect(panel().getByText(t('dispatch.preview.app.on.title'))).toBeTruthy()
  await api.become(null)
  expect(panel().getByText(t('dispatch.preview.none.title'))).toBeTruthy()
  expect(panel().queryByRole('button', { name: t('dispatch.preview.pick') })).toBeNull()
})

it('页面只给要用的权限，不能弹新窗口、改主页面、下载', async () => {
  await open(bridge())
  expect(view().getAttribute('sandbox')!.split(' ').sort()).toEqual(['allow-forms', 'allow-modals', 'allow-same-origin', 'allow-scripts'])
})

it('只听这个页面、这个地址说的话，问话也只发给这个地址', async () => {
  await open(bridge())
  fireEvent.click(button(t('dispatch.preview.pick'))); await settle()
  tell({ type: 'picked', spot: spot('标题') }, { origin: 'https://other.example' })
  tell({ type: 'picked', spot: spot('标题') }, { source: window })
  expect(panel().queryByRole('textbox')).toBeNull()
  tell({ type: 'picked', spot: spot('标题') })
  expect(box()).toBeTruthy()
  expect(asks.length).toBeGreaterThan(0)
  expect(new Set(asks.map(item => item.to))).toEqual(new Set([ORIGIN]))
})

it('页面每说一次准备好了，都重新告诉它写意见开没开、要跟踪哪些位置；标记先收起，等它回报位置再摆', async () => {
  await open(bridge())
  await note('标题', '字写错了')
  const pin = () => panel().queryByRole('button', { name: t('dispatch.preview.pin', { n: 1, text: '字写错了' }) })
  expect(pin()).toBeTruthy()
  // 整页跳转以后脚本是新的，跳几次就要重说几次。
  for (let turn = 0; turn < 2; turn++) {
    asks = []; answers = false
    tell({ type: 'ready' }); await tick(100)
    expect(asks.map(item => item.ask).filter(ask => ask.type !== 'show')).toEqual([
      { preview: 'ask', type: 'picking', on: true }, { preview: 'ask', type: 'track', spots: [{ id: expect.any(String), spot: spot('标题') }] }])
    expect(pin()).toBeNull()
    tell({ type: 'places', places: { [spots[0]!.id]: { x: 80, y: 90 } } })
    expect(pin()).toBeTruthy()
  }
})

it('页面一直没准备好也不卡住：说一声，已经记下的意见照样能发，关掉面板没有报错', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了')
  fireEvent.click(button(t('dispatch.preview.reload'))); await settle()
  if (button(t('dispatch.preview.pick')).getAttribute('aria-pressed') !== 'true') fireEvent.click(button(t('dispatch.preview.pick')))
  expect(panel().getByText(t('dispatch.preview.pick.wait'))).toBeTruthy()
  await send()
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
})

it('意见能写、改、删、一起发回去；发成后回到群聊', async () => {
  const api = bridge()
  await open(api)
  await note('标题', '字写错了'); await note('按钮', '太淡'); await note('价格', '太小')
  fireEvent.click(button(t('dispatch.changes.notes', { n: 3 })))
  fireEvent.click(button(t('dispatch.changes.note.editLabel', { text: '太小' }))); await settle()
  fireEvent.change(box(), { target: { value: '放大' } }); fireEvent.keyDown(box(), { key: 'Enter' }); await settle()
  fireEvent.click(button(t('dispatch.changes.note.removeLabel', { text: '太淡' }))); await settle()
  // 改文字不重截；号码和截图里的标记对得上，删掉中间一条后面的号不变。
  expect(api.previews!.capture).toHaveBeenCalledTimes(3)
  await send()
  const [key, text, ask, files, look] = api.say.mock.calls[0]!
  expect([key, ask, look]).toEqual(['网店', undefined, false])
  expect(files).toEqual(['f-意见1.png', 'f-意见3.png'])
  expect(text).toContain('2 条意见'); expect(text).toContain('1. 首页 · 标题'); expect(text).toContain('3. 首页 · 价格'); expect(text).toContain('放大'); expect(text).toContain('意见3.png'); expect(text).not.toContain('太淡')
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
})

it('没点「先记下」的字换页回来还在，这时不能发', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了')
  tell({ type: 'picked', spot: spot('按钮') }); await settle()
  fireEvent.change(box(), { target: { value: '写到一半' } })
  expect(button(t('dispatch.changes.send')).disabled).toBe(true)
  fireEvent.click(button(t('dispatch.changes.back'))); await settle(); await enter()
  expect(box().value).toBe('写到一半')
})

it('截的是预览区，这时意见框和上次意见的标记都让开；待发列表里看得出带了图', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了')
  expect(api.previews!.capture).toHaveBeenCalledWith('网店', { x: 10, y: 20, width: 800, height: 500 })
  expect(api.seen).toEqual([true])
  expect(document.querySelector('[data-snapping]')).toBeNull()
  fireEvent.click(button(t('dispatch.changes.notes', { n: 1 })))
  expect(panel().getByRole('img', { name: t('dispatch.preview.shot', { n: 1 }) })).toBeTruthy()
  fireEvent.click(button(t('dispatch.changes.note.removeLabel', { text: '字写错了' }))); await settle()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
  // 还没存成附件的，不用去后台删。
  expect(api.discard).not.toHaveBeenCalled()
})

it('截不到、一直没回话、附件存不下，都只发文字', async () => {
  const api = bridge()
  await open(api)
  api.previews!.capture.mockResolvedValueOnce(null); await note('标题', '第一条')
  api.previews!.capture.mockRejectedValueOnce(new Error('没截到')); await note('按钮', '第二条')
  api.previews!.capture.mockImplementationOnce(() => new Promise(() => {})); await note('价格', '第三条', 5000)
  await note('图片', '第四条')
  api.attach.mockResolvedValue('failed')
  await send()
  expect(api.attach).toHaveBeenCalledTimes(1)
  expect(api.say.mock.calls[0]![3]).toBeUndefined()
  expect(api.say.mock.calls[0]![1]).not.toContain('.png')
})

it('刚记下就发：等这一张截完再发', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了', 0)
  await send(); await tick(1000)
  expect(api.say.mock.calls[0]![3]).toEqual(['f-意见1.png'])
})

it('附件最多带 10 张，多出来的写明没有图', async () => {
  const api = bridge()
  await open(api)
  for (let n = 1; n <= maxGroupFiles + 2; n++) await note(`第${n}处`, `意见${n}`)
  await send()
  const [, text, , files] = api.say.mock.calls[0]!
  expect(files).toHaveLength(maxGroupFiles)
  expect(text).toContain(t('dispatch.preview.say.noShot', { list: '11、12' }))
  expect(text).not.toContain('意见11.png')
})

it.each([['checking', '没发出去：正在检查合回后的样子，查完再发。急的话先去「看改动」点「停下检查」。'], ['limit', '没发出去：被用量上限挡住了。先回到群里，在说话框上面选怎么办，再回来发。']] as const)('看效果里发意见，后台回 %s：写明原因，意见留着', async (state, why) => {
  const api = bridge()
  await open(api); await note('按钮', '按钮太淡')
  api.said = state; await send()
  expect(panel().getByText(`${why}意见都还留着。`)).toBeTruthy()
  expect(previewUnsent('网店')).toBe(1)
  api.said = 'ok'; await send()
  expect(previewUnsent('网店')).toBe(0)
})

it('发意见被用量上限挡住，回群里加过再回来：红字收走，意见还在', async () => {
  const api = bridge(), calm: ProjectSnapshot = { limits: { used: 0 }, broken: [], letters: [] }, why = `${t('dispatch.aside.limit')}意见都还留着。`
  let current = calm, changed = (_key: string) => {}
  const project = { ...notesDisk().project, clearLetter: async () => true, read: async () => current, onChange: (listener: typeof changed) => { changed = listener; return () => {} } }
  const read = async (next: ProjectSnapshot) => { current = next; act(() => changed('网店')); await settle() }
  await open(Object.assign(api, { project })); await note('按钮', '按钮太淡')
  api.said = 'limit'; await send()
  await read({ ...calm, limits: { used: 3, hit: { kind: 'day', used: 3, max: 2, digest: '卡一' } } })
  expect(panel().getByText(why)).toBeTruthy()
  await leave()
  await read(calm)
  await enter()
  expect(panel().queryByText(why)).toBeNull()
  expect(previewUnsent('网店')).toBe(1)
})

it('没发出去：意见和图都留着，说明原因，再发一次不重复存附件；这时删掉的，存下的图也删掉', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了'); await note('按钮', '太淡')
  api.said = 'failed'
  await send()
  expect(panel().getByRole('alert').textContent).toContain(t('dispatch.say.failed'))
  fireEvent.click(button(t('dispatch.changes.notes', { n: 2 })))
  expect(panel().getAllByRole('img', { name: /./u }).length).toBeGreaterThanOrEqual(2)
  fireEvent.click(button(t('dispatch.changes.note.removeLabel', { text: '太淡' }))); await settle()
  expect(api.discard).toHaveBeenCalledWith('网店', 'f-意见2.png')
  api.said = 'ok'
  await send()
  expect(api.attach).toHaveBeenCalledTimes(2)
  expect(api.say.mock.calls[1]![3]).toEqual(['f-意见1.png'])
})

it('中间的汇报不算改好：等总结出来、没人在干活、没有等拍板的才请他逐条看', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了'); await send()
  const count = () => menu() && within(menu()!).queryByRole('img', { name: t('dispatch.preview.toCheck', { n: 1 }) })
  await work(api, true); api.now.messages.push(msg('claude', 'plan', '分给 Antigravity', { goal: '照着意见改', tasks: [{ from: 'antigravity', text: '改' }] }), msg('antigravity', 'report', '改了一半')); await refresh()
  expect(count()).toBeNull()
  // 群自己说不忙了，但还有活在跑、Claude 还在说、还有问题没回，都不算。
  api.info.busy = false; await refresh(); expect(count()).toBeNull()
  api.now.runs = []; api.now.claude = { text: '正在核对', startedAt: now, lastAt: now }; await refresh(); expect(count()).toBeNull()
  delete api.now.claude; const ask = msg('claude', 'ask', '用哪个颜色？', { options: ['红', '蓝'] }); api.now.messages.push(ask); await refresh(); expect(count()).toBeNull()
  api.info.waiting = true; await refresh(); expect(count()).toBeNull()
  // 刚回完话、他们还没忙起来的那一下也不算。
  api.info.waiting = false; api.now.messages.push(msg('me', 'say', '红', { answer: ask.id })); await refresh(); expect(count()).toBeNull()
  api.now.messages.push(msg('claude', 'summary', '都改好了')); await refresh()
  expect(count()).toBeTruthy()
  await enter()
  expect(checks(1)).toBeTruthy()
})

it('正在逐条看时又忙起来，列表不消失；新发出去的意见另等下一轮', async () => {
  const api = bridge()
  await round(api)
  expect(checks(1)).toBeTruthy()
  await work(api, true)
  expect(checks(1)).toBeTruthy()
  await note('标题', '字写错了'); await send(); await work(api, true)
  expect(within(menu()!).getByRole('img', { name: t('dispatch.preview.toCheck', { n: 1 }) })).toBeTruthy()
  await enter()
  fireEvent.click(button(t('dispatch.preview.check.okLabel', { text: '按钮太淡' }))); await settle()
  expect(checks(1)).toBeNull()
})

it('「还不对」当场补一句：取消还是没判，补了就记进待发，写明是上次哪一条', async () => {
  const api = bridge()
  await round(api)
  const no = () => button(t('dispatch.preview.check.noLabel', { text: '按钮太淡' }))
  fireEvent.click(no()); await settle()
  const item = checks(1)!.querySelector('li')!
  expect(item.contains(box())).toBe(true)
  fireEvent.keyDown(box(), { key: 'Escape' }); await settle()
  expect(panel().queryByRole('textbox')).toBeNull(); expect(no()).toBeTruthy()
  fireEvent.click(no()); await settle()
  fireEvent.click(within(checks(1)!).getByRole('button', { name: t('dispatch.changes.note.cancel') })); await settle()
  expect(no()).toBeTruthy()
  fireEvent.click(no()); await settle()
  fireEvent.change(box(), { target: { value: '再深一点' } }); await settle()
  fireEvent.click(within(checks(1)!).getByRole('button', { name: t('dispatch.changes.note.save') })); await tick(1500)
  expect(checks(1)).toBeNull()
  expect(api.previews!.capture).toHaveBeenCalledTimes(2)
  await send()
  const [, text, , files] = api.say.mock.calls[1]!
  expect(text).toContain(t('dispatch.preview.say.again', { time: '15:00', n: 1, text: '按钮太淡' })); expect(text).toContain('再深一点'); expect(files).toEqual(['f-意见1.png'])
})

it('「还不对」可以不补；下一轮还不对，也不重复叠「还不对」', async () => {
  const api = bridge()
  await round(api)
  for (let turn = 0; turn < 2; turn++) {
    fireEvent.click(button(t('dispatch.preview.check.noLabel', { text: '按钮太淡' }))); await settle()
    fireEvent.keyDown(box(), { key: 'Enter' }); await tick(1500)
    expect(button(t('dispatch.changes.notes', { n: 1 }))).toBeTruthy()
    await send()
    const text = api.say.mock.calls.at(-1)![1]
    expect(text.match(/还不对/gu)).toHaveLength(1); expect(text).toContain('按钮太淡')
    await work(api, true); await work(api, false, '又改了'); await enter()
  }
})

it('「还不对」里写了没记下的话，换页回来还在，先记下或取消才能发', async () => {
  const api = bridge()
  await round(api); await note('标题', '字写错了')
  fireEvent.click(button(t('dispatch.preview.check.noLabel', { text: '按钮太淡' }))); await settle()
  fireEvent.change(box(), { target: { value: '再深一点' } }); await settle()
  expect(button(t('dispatch.changes.send')).disabled).toBe(true)
  fireEvent.click(button(t('dispatch.changes.back'))); await settle(); await enter()
  expect(box().value).toBe('再深一点')
})

it('去看手机宽度下写的那条：换好宽度、页面排好以后再滚一次', async () => {
  await open(bridge())
  fireEvent.click(panel().getByRole('radio', { name: t('dispatch.preview.width.phone') })); await settle()
  await note('标题', '字写错了')
  fireEvent.click(panel().getByRole('radio', { name: t('dispatch.preview.width.wide') })); await tick(1000)
  fireEvent.click(button(t('dispatch.changes.notes', { n: 1 })))
  asks = []
  fireEvent.click(button(t('dispatch.preview.note.open', { n: 1 }))); await tick(200)
  expect(view().style.width).toBe('390px')
  expect(asks.filter(item => item.ask.type === 'show')).toHaveLength(2)
})

it('按宽度切换和 Esc：先收意见框，再退出写意见，再按才回群聊', async () => {
  await open(bridge())
  fireEvent.click(panel().getByRole('radio', { name: t('dispatch.preview.width.phone') })); await settle()
  expect(view().style.width).toBe('390px')
  fireEvent.click(button(t('dispatch.preview.pick'))); tell({ type: 'picked', spot: spot('标题') }); await settle()
  fireEvent.keyDown(box(), { key: 'Escape' }); await settle()
  expect(panel().queryByRole('textbox')).toBeNull(); expect(button(t('dispatch.preview.pick')).getAttribute('aria-pressed')).toBe('true')
  tell({ type: 'escape' }); await settle()
  expect(button(t('dispatch.preview.pick')).getAttribute('aria-pressed')).toBe('false')
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
})

it('写意见时，输入法选词按 Esc 只取消候选，不收起意见框、不退回群聊', async () => {
  await open(bridge())
  fireEvent.click(button(t('dispatch.preview.pick'))); tell({ type: 'picked', spot: spot('标题') }); await settle()
  fireEvent.change(box(), { target: { value: '太' } })
  fireEvent.keyDown(box(), { key: 'Escape', isComposing: true }); await settle()
  expect((box() as HTMLTextAreaElement).value).toBe('太')
})

/** 群里另开的一件事：它自己的 key，能看改动、能合回、能不要。 */
function thingBridge(auto?: string) {
  const api = bridge(), thing: GroupInfo = { key: '事', name: '网店', dir: '/Users/me/copy', busy: false, waiting: false, thing: { parent: '网店', title: '优惠弹窗', state: 'open', openedAt: now - min, ...(auto !== undefined && { auto }) } }
  const list = [api.info, thing], snap: ChangesSnapshot = { at: now, places: [{ id: thing.dir, stamp: 's1', files: [{ path: 'a.ts', kind: 'edited', added: 1, removed: 0 }], commits: [] }] }
  return Object.assign(api, { thing, groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: list.map(item => ({ ...item })) })),
    changes: vi.fn<DispatchBridge['changes']>(async () => snap), changeText: vi.fn<DispatchBridge['changeText']>(async () => ({ hunks: [] })),
    mergeThing: vi.fn<DispatchBridge['mergeThing']>(async () => ({ state: 'ok', sha: 'abc' })), dropThing: vi.fn<DispatchBridge['dropThing']>(async () => true) })
}
async function openThing(api: ReturnType<typeof thingBridge>) {
  render(<DispatchPage bridge={api as unknown as DispatchBridge} initial={{ at: now, groups: [api.info, api.thing] }} t={t} />); await settle()
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(one => one.querySelector('strong')?.textContent === '网店')!); await settle()
}
const sendButton = () => button(t('dispatch.changes.send'))
const askNow = (api: Api) => api.now.messages.push(msg('claude', 'ask', '红色还是蓝色？', { options: ['红', '蓝'] }))

it('群里有事等他定时不发意见：都留着，说明原因，能回群聊；发出前一刻才冒出来的也拦住', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了')
  // 界面还没读到，点下去那一刻群里刚问了一句。
  askNow(api)
  await send()
  expect(api.say).not.toHaveBeenCalled()
  await refresh()
  expect(sendButton().disabled).toBe(true)
  expect(panel().getByText(new RegExp(t('dispatch.say.held'), 'u'))).toBeTruthy()
  expect(button(t('dispatch.changes.notes', { n: 1 }))).toBeTruthy()
  fireEvent.click(panel().getAllByRole('button', { name: t('dispatch.changes.back') }).at(-1)!); await settle()
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
  api.now.messages.push(msg('me', 'say', '红')); await refresh(); await enter()
  await send()
  expect(api.say).toHaveBeenCalledTimes(1)
})

it('群里有等授权的事时，「让他们修」也不发', async () => {
  const api = bridge({ kind: 'web', state: 'failed', why: 'crash', detail: '出错了' })
  await open(api)
  askNow(api)
  fireEvent.click(button(t('dispatch.preview.fix'))); await tick(50)
  expect(api.say).not.toHaveBeenCalled()
  await refresh()
  expect(button(t('dispatch.preview.fix')).disabled).toBe(true)
})

it('页面上的字、报错和以前的意见里有 @ 某一家，不会被当成点名派活；他这次亲手写的照旧算', async () => {
  const api = bridge()
  await open(api)
  api.previews!.capture.mockResolvedValue(null)
  await note('「@Codex」按钮', '这个 @antigravity 看一下'); await send()
  const named = (call: number) => mentions(api.say.mock.calls[call]![5]!)
  expect(named(0)).toEqual(['antigravity'])
  expect(api.say.mock.calls[0]![1]).toContain('「@Codex」按钮')
  await work(api, true); await work(api, false, '改好了'); await enter()
  fireEvent.click(button(t('dispatch.preview.check.noLabel', { text: '这个 @antigravity 看一下' }))); await settle()
  fireEvent.keyDown(box(), { key: 'Enter' }); await tick(1500); await send()
  expect(named(1)).toEqual([]); expect(api.say.mock.calls[1]![1]).toContain('这个 @antigravity 看一下')
  await api.become({ kind: 'web', state: 'failed', why: 'missing', detail: "Cannot find package '@codex/ui'" })
  await work(api, true); await work(api, false, '好了'); await enter()
  fireEvent.click(button(t('dispatch.preview.fix'))); await tick(50)
  expect(api.say).toHaveBeenCalledTimes(3); expect(named(2)).toEqual([]); expect(api.say.mock.calls[2]![1]).toContain("'@codex/ui'")
})

it('另开的事：看效果里有没发的意见就不能合回，说明是哪里的；「不要了」提醒会一起丢', async () => {
  const api = thingBridge()
  await openThing(api); await enter(true, '优惠弹窗'); await note('标题', '字写错了')
  tell({ type: 'picked', spot: spot('按钮') }); await settle(); fireEvent.change(box(), { target: { value: '写到一半' } })
  fireEvent.click(button(t('dispatch.thing.changes.back'))); await settle()
  fireEvent.click(within(screen.getByRole('region', { name: '优惠弹窗' })).getByRole('button', { name: /^看改动/u })); await tick(50)
  expect((screen.getByRole('button', { name: t('dispatch.thing.merge.go') }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText(t('dispatch.thing.merge.previewNotes'))).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.thing.changes.back') })); await settle()
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.thing.dropLabel', { title: '优惠弹窗' }) })); await settle()
  const dialog = screen.getByRole('alertdialog')
  expect(dialog.textContent).toContain(t('dispatch.thing.dropNotes', { n: 2 }))
  fireEvent.click(within(dialog).getByRole('button', { name: t('dispatch.thing.dropYes') })); await settle()
  expect(previewUnsent('事')).toBe(0); expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
})

it('用下拉换到另开的事看一眼再换回来：从哪件事进来的还记着，意见还在，新写的也发给它', async () => {
  const api = thingBridge()
  api.now.messages.splice(0, 2, msg('me', 'say', '做甲', { id: 'a', at: now - 20 * min }), msg('claude', 'summary', '甲好了', { at: now - 10 * min }), msg('me', 'say', '做乙', { id: 'b', task: 'new', at: now - 5 * min }))
  await openThing(api)
  await into('做甲'); await note('标题', '甲的字太小')
  const where = () => screen.getByRole('combobox', { name: t('dispatch.preview.place') })
  const swap = async (to: string) => { fireEvent.change(where(), { target: { value: to } }); await settle(); hook(); tell({ type: 'ready' }); await tick(5) }
  await swap('事'); await swap('网店')
  expect(button(t('dispatch.changes.notes', { n: 1 }))).toBeTruthy()
  await note('按钮', '甲的按钮太淡'); await send()
  const [key, text, , , , , task] = api.say.mock.calls[0]!
  expect([key, task, text.includes('甲的字太小'), text.includes('甲的按钮太淡')]).toEqual(['网店', 'a', true, true])
})

it.each(['dropped', 'merged'] as const)('不是他点「不要了」收尾的（%s）：没发的意见连同截图移到项目里，写一半的也在，能接着发', async how => {
  const api = thingBridge('r1')
  await openThing(api); await enter(true, '优惠弹窗'); await note('标题', '字写错了')
  tell({ type: 'picked', spot: spot('按钮') }); await settle(); fireEvent.change(box(), { target: { value: '写到一半' } })
  api.thing.thing!.state = how
  await refresh()
  expect(previewUnsent('事')).toBe(0); expect(previewUnsent('网店')).toBe(2)
  expect(screen.getByText(t('dispatch.preview.moved', { title: '优惠弹窗', n: 2 }))).toBeTruthy()
  expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(one => one.querySelector('strong')?.textContent === '网店')!); await settle()
  await enter(); await send()
  expect(api.say.mock.calls[0]![0]).toBe('网店')
  for (const words of ['1. 首页 · 标题', '字写错了', '2. 首页 · 按钮', '写到一半']) expect(api.say.mock.calls[0]![1]).toContain(words)
  expect(api.attach.mock.calls.map(call => call[0])).toEqual(['网店']); expect(previewUnsent('网店')).toBe(0)
})

it('移过去时编号和项目里已有的撞上：换新号，画着旧号的图不带', async () => {
  const api = thingBridge()
  await openThing(api); await enter(true, '优惠弹窗'); await note('标题', '副本里的')
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(one => one.querySelector('strong')?.textContent === '网店')!); await settle()
  await enter(); await note('按钮', '项目里的')
  api.thing.thing!.state = 'merged'; await refresh()
  await send()
  const said = api.say.mock.calls[0]![1]
  expect(said).toContain('1. 首页 · 按钮'); expect(said).toContain('2. 首页 · 标题'); expect(said).toContain(t('dispatch.preview.say.noShot', { list: '2' }))
})

it('发送期间改了同一条：新旧各算一条，判其中一条不带走另一条', async () => {
  const api = bridge()
  await open(api); await note('按钮', '按钮太淡')
  let done = (_: GroupSay) => {}
  const say = api.say.getMockImplementation()!
  api.say.mockImplementationOnce((...args) => new Promise(resolve => { done = () => resolve(say(...args)) }))
  await send()
  fireEvent.click(button(t('dispatch.changes.notes', { n: 1 })))
  fireEvent.click(button(t('dispatch.changes.note.editLabel', { text: '按钮太淡' }))); await settle()
  fireEvent.change(box(), { target: { value: '按钮要黑色' } }); fireEvent.keyDown(box(), { key: 'Enter' }); await settle()
  done('ok'); await tick(50)
  if (screen.queryByRole('region', { name: t('dispatch.preview') }) === null) await enter()
  await tick(1000); await send()
  await work(api, true); await work(api, false, '改好了'); await enter()
  expect(checks(2)).toBeTruthy()
  fireEvent.click(button(t('dispatch.preview.check.okLabel', { text: '按钮太淡' }))); await settle()
  expect(checks(1)!.textContent).toContain('按钮要黑色')
})

it.each(['宽度', '页面', '位置'])('截图中途%s变了，这张图不要，文字照发', async what => {
  const api = bridge()
  await open(api)
  api.previews!.capture.mockImplementationOnce(async () => {
    if (what === '宽度') setTimeout(() => fireEvent.click(panel().getByRole('radio', { name: t('dispatch.preview.width.phone') })), 0)
    else if (what === '页面') setTimeout(() => tell({ type: 'ready' }), 0)
    else setTimeout(() => tell({ type: 'places', places: { [spots[0]!.id]: { x: 300, y: 300 } } }), 0)
    return new Uint8Array([1])
  })
  await note('标题', '字写错了')
  await send()
  expect(api.previews!.capture).toHaveBeenCalledTimes(1); expect(api.attach).not.toHaveBeenCalled()
  expect(api.say.mock.calls[0]![1]).toContain('字写错了')
})

it('最后没做成、卡住了，不请他看；直接答完、没写总结的也算做完', async () => {
  const api = bridge(), count = () => menu() && within(menu()!).queryByRole('img', { name: t('dispatch.preview.toCheck', { n: 1 }) })
  await open(api); await note('标题', '字写错了'); await send()
  api.now.messages.push(msg('claude', 'plan', '分工', { goal: '改标题', tasks: [{ from: 'antigravity', text: '改' }] }), msg('antigravity', 'report', '改了一半'), msg('antigravity', 'failed', '没做成')); await refresh()
  expect(count()).toBeNull()
  api.now.messages.push(msg('me', 'say', '再试')); api.now.messages.push(msg('claude', 'summary', '这回好了')); await refresh()
  expect(count()).toBeTruthy()
  await enter(); fireEvent.click(button(t('dispatch.preview.check.okLabel', { text: '字写错了' })))
  // 看完了再进来写的，是给新的一件。
  fireEvent.click(button(t('dispatch.changes.back'))); await settle(); await enter()
  await note('按钮', '太淡'); await send(); api.now.messages.push(msg('claude', 'say', '改深了')); await refresh()
  expect(count()).toBeTruthy()
})

it('图没存全、说明变长放不下时，退回只发文字，不挡发送', async () => {
  const api = bridge()
  await open(api)
  await note('甲', '字'); await note('乙', '字')
  await send()
  const base = api.say.mock.calls[0]![1].length
  await enter()
  const fill = Math.floor((maxGroupText - base) / 2)
  await note('甲', '字'.repeat(fill + 1)); await note('乙', '字'.repeat(maxGroupText - base - fill + 1))
  api.attach.mockResolvedValueOnce('failed')
  await send()
  expect(api.say).toHaveBeenCalledTimes(2)
  expect(api.say.mock.calls[1]![1].length).toBeLessThanOrEqual(maxGroupText); expect(api.say.mock.calls[1]![3]).toBeUndefined()
})

it('附件一直存不完：到时间就只发文字，晚到的那份删掉', async () => {
  const api = bridge()
  await open(api); await note('标题', '字写错了')
  let late = (_: GroupFile) => {}
  api.attach.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
  await send(); await tick(11_000)
  expect(api.say.mock.calls[0]![3]).toBeUndefined()
  late({ id: '晚', name: '意见1.png', kind: 'image', size: 1 }); await settle()
  expect(api.discard).toHaveBeenCalledWith('网店', '晚')
})

it('超过 10 张的缩略图写明带不上；没有图的意见补上页面里的路径，不猜第几个', async () => {
  const api = bridge()
  await open(api)
  for (let n = 1; n <= maxGroupFiles + 1; n++) await note(`第${n}处`, `意见${n}`)
  fireEvent.click(button(t('dispatch.changes.notes', { n: 11 })))
  expect(panel().getByRole('img', { name: t('dispatch.preview.shot.over', { n: 11, max: 10, chars: maxGroupText }) })).toBeTruthy()
  await send()
  await enter(); api.previews!.capture.mockResolvedValue(null)
  tell({ type: 'picked', spot: spot('加入购物车', { path: 'main > div:nth-of-type(3) > button' }) }); await settle()
  if (!panel().queryByRole('textbox')) { fireEvent.click(button(t('dispatch.preview.pick'))); tell({ type: 'picked', spot: spot('加入购物车', { path: 'main > div:nth-of-type(3) > button' }) }); await settle() }
  fireEvent.change(box(), { target: { value: '太淡' } }); fireEvent.keyDown(box(), { key: 'Enter' }); await tick(1000); await send()
  expect(api.say.mock.calls[1]![1]).toContain('位置：main > div:nth-of-type(3) > button\n')
  expect(api.say.mock.calls[1]![1]).not.toContain('第 3 个')
})

it.each([{ kind: 'web', state: 'idle' }, { kind: 'web', state: 'failed', why: 'crash', detail: '错' }, null] as (PreviewSnapshot | null)[])('页面停了、没跑起来、认不出项目：写下的意见和草稿照样能改、能发', async next => {
  const api = bridge()
  await open(api); await note('标题', '字写错了')
  tell({ type: 'picked', spot: spot('按钮') }); await settle(); fireEvent.change(box(), { target: { value: '写到一半' } })
  await api.become(next)
  expect(box().value).toBe('写到一半'); expect(sendButton().disabled).toBe(true)
  fireEvent.keyDown(box(), { key: 'Enter' }); await settle()
  fireEvent.click(button(t('dispatch.changes.notes', { n: 2 })))
  fireEvent.click(button(t('dispatch.changes.note.editLabel', { text: '写到一半' }))); await settle()
  fireEvent.change(box(), { target: { value: '写完了' } }); fireEvent.keyDown(box(), { key: 'Enter' }); await settle()
  await send()
  expect(api.say.mock.calls[0]![1]).toContain('写完了')
})

it('前一批没看完又发一批：分开列，「还不对」写明是哪一次的第几条；点开哪条就滚到哪条', async () => {
  const api = bridge()
  await round(api)
  await tick(2 * min); await note('标题', '字写错了'); await send(); await work(api, true); await work(api, false, '又改好了'); await enter()
  const heads = within(checks(2)!).getAllByRole('heading', { level: 4 }).map(item => item.textContent)
  expect(heads).toHaveLength(2); expect(heads[0]).toMatch(/^15:0\d 发的 1 条$/u); expect(heads[1]).not.toBe(heads[0])
  const seen: string[] = []
  HTMLElement.prototype.scrollIntoView = function () { seen.push(this.dataset.doubt ?? '') }
  fireEvent.click(button(t('dispatch.preview.check.noLabel', { text: '字写错了' }))); await settle()
  fireEvent.click(button(t('dispatch.preview.check.noLabel', { text: '按钮太淡' }))); await settle()
  expect(new Set(seen).size).toBe(2)
  fireEvent.keyDown(within(checks(2)!).getAllByRole('textbox')[0]!, { key: 'Enter' }); await tick(1500)
  fireEvent.click(button(t('dispatch.changes.note.cancel'))); await settle(); await send()
  expect(api.say.mock.calls.at(-1)![1]).toMatch(/15:0\d 发的第 1 条，改了还不对：按钮太淡/u)
})

it('去看过以后自己在页面里换页，不会被拉回去', async () => {
  await open(bridge()); await note('标题', '字写错了')
  fireEvent.click(button(t('dispatch.changes.notes', { n: 1 })))
  fireEvent.click(button(t('dispatch.preview.note.open', { n: 1 }))); await tick(1000)
  asks = []; tell({ type: 'ready' }); await tick(200)
  expect(asks.some(item => item.ask.type === 'show')).toBe(false)
})

it('焦点在页面里按 Esc：收意见框，退出写意见，再按回群聊；写了字的不丢', async () => {
  await open(bridge())
  fireEvent.click(button(t('dispatch.preview.pick'))); tell({ type: 'picked', spot: spot('标题') }); await settle()
  tell({ type: 'escape' }); await settle()
  expect(panel().queryByRole('textbox')).toBeNull(); expect(button(t('dispatch.preview.pick')).getAttribute('aria-pressed')).toBe('true')
  tell({ type: 'picked', spot: spot('标题') }); await settle(); fireEvent.change(box(), { target: { value: '写了字' } })
  tell({ type: 'escape' }); await settle()
  expect(box().value).toBe('写了字'); expect(document.activeElement).toBe(box())
  fireEvent.keyDown(box(), { key: 'Escape' }); await settle()
  tell({ type: 'escape' }); await settle(); expect(button(t('dispatch.preview.pick')).getAttribute('aria-pressed')).toBe('false')
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: { preview: 'tell', type: 'escape' }, source: view().contentWindow, origin: ORIGIN })) }); await settle()
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
})

it('自动开工的那件事：下拉里标出来，发意见前写明发出去就算接手', async () => {
  await openThing(thingBridge('r1')); await enter(true, '优惠弹窗')
  expect(panel().getByRole('option', { name: t('dispatch.preview.place.auto', { title: '优惠弹窗' }) })).toBeTruthy()
  expect(panel().getByText(t('dispatch.preview.autoNote'))).toBeTruthy()
})

it.each([false, 'throw'])('没停下来要说一声，并重新读一次状态（%s）', async how => {
  const api = bridge()
  await open(api)
  if (how === 'throw') api.previews!.stop.mockRejectedValueOnce(new Error('没停')); else api.previews!.stop.mockResolvedValueOnce(false)
  const reads = api.previews!.read.mock.calls.length
  fireEvent.click(button(t('dispatch.preview.stop'))); await settle()
  expect(screen.getByText(t('dispatch.preview.stopFailed'))).toBeTruthy()
  expect(api.previews!.read.mock.calls.length).toBe(reads + 1)
})

/** 同一个群里的两件事，各从自己那一块进「看效果」。 */
async function into(title: string) {
  const row = screen.queryAllByRole('button', { expanded: false }).find(one => one.querySelector('b')?.textContent === title)
  if (row) { fireEvent.click(row); await settle() }
  await enter(true, title)
}
const leave = async () => { fireEvent.click(button(t('dispatch.changes.back'))); await settle() }
const counted = (box: HTMLElement) => within(box).queryByRole('img', { name: /条意见/u })?.textContent
it('同一个群的两件事各记各的意见：分开发、分开算，没发成的原因也不串；群头的入口算全群的', async () => {
  const api = bridge()
  api.now.messages.splice(0, 2, msg('me', 'say', '做甲', { id: 'a', at: now - 20 * min }), msg('claude', 'summary', '甲好了', { at: now - 19 * min }), msg('me', 'say', '做乙', { id: 'b', task: 'new', at: now - 10 * min }), msg('claude', 'summary', '乙好了', { at: now - 9 * min }))
  await open(api); await leave()
  await into('做甲'); await note('标题', '甲的字太小'); await leave()
  await into('做乙')
  expect(panel().queryByRole('button', { name: t('dispatch.changes.notes', { n: 1 }) })).toBeNull()
  await note('按钮', '乙的按钮太淡'); await note('价格', '乙的价格错了')
  api.said = 'failed'; await send()
  expect(panel().getByRole('alert')).toBeTruthy()
  await leave()
  expect([counted(screen.getByRole('region', { name: '做甲' })), counted(screen.getByRole('region', { name: '做乙' })), counted(menu()!)]).toEqual(['1', '2', '3'])
  await into('做甲')
  expect(panel().queryByRole('alert')).toBeNull()
  await leave(); await into('做乙')
  api.said = 'ok'; await send()
  const [key, text, , files, , , task] = api.say.mock.calls.at(-1)!
  expect([key, task, files]).toEqual(['网店', 'b', [expect.any(String), expect.any(String)]])
  expect(text).toContain('乙的按钮太淡'); expect(text).toContain('乙的价格错了'); expect(text).not.toContain('甲的字太小')
  expect(previewUnsent('网店')).toBe(1)
  await into('做甲'); await send()
  expect(api.say.mock.calls.at(-1)![1]).toContain('甲的字太小'); expect(api.say.mock.calls.at(-1)![6]).toBe('a')
  expect(previewUnsent('网店')).toBe(0)
})
it('从「更多」写的记在当时那件名下：换了事不带过去，点别的事那一条能换回去发', async () => {
  const api = bridge()
  api.now.messages.splice(0, 2, msg('me', 'say', '做甲', { id: 'a', at: now - 20 * min }))
  await open(api); await note('标题', '甲的字太小'); await leave()
  api.now.messages.push(msg('claude', 'summary', '甲好了'), msg('me', 'say', '做乙', { id: 'b', task: 'new' })); await refresh()
  await enter()
  expect(panel().queryByRole('button', { name: t('dispatch.changes.notes', { n: 1 }) })).toBeNull()
  await note('按钮', '乙的按钮太淡'); await send()
  expect([api.say.mock.calls[0]![6], api.say.mock.calls[0]![1].includes('甲的字太小')]).toEqual(['b', false])
  await enter(); fireEvent.click(button(t('dispatch.panel.other', { title: '做甲', n: 1 }))); await settle(); await send()
  expect([api.say.mock.calls[1]![6], api.say.mock.calls[1]![1].includes('甲的字太小')]).toEqual(['a', true])
})

/** 关掉再打开监控台：记在页面里的全没了，只剩存着的那些。 */
async function reopen(api: Api, disk: ReturnType<typeof notesDisk>) {
  const next = disk.reopened()
  cleanup(); resetDispatchMemory(); asks = []; spots = []
  await open(Object.assign(api, { project: next.project }))
  return next
}
const pile = (n: number) => within(panel().getByRole('list', { name: t('dispatch.changes.notes', { n }) }))

it.each(quits)('没发的意见和写了一半的，%s后重开都在：写明原来指的是哪里，不抢焦点，不多发一句话', async (_, quit) => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  await note('按钮', '按钮太淡')
  tell({ type: 'picked', spot: spot('标题') }); await settle()
  fireEvent.change(box(), { target: { value: '标题再大' } })
  await act(async () => { await quit() })
  expect(JSON.stringify([...disk.saved])).not.toContain('shot')
  await reopen(api, disk)
  expect(previewUnsent('网店')).toBe(2)
  expect(box().value).toBe('标题再大')
  expect(document.activeElement).not.toBe(box())
  expect(panel().getByText('首页 · 标题')).toBeTruthy()
  fireEvent.click(button(t('dispatch.changes.notes', { n: 1 })))
  expect(pile(1).getByText('按钮太淡')).toBeTruthy()
  expect(pile(1).getByText('首页 · 按钮')).toBeTruthy()
  expect(api.say).not.toHaveBeenCalled()
  // 接着写完，两条一起发得出去；没有截图的带上位置。
  fireEvent.click(button(t('dispatch.changes.note.save'))); await tick(1000); await send()
  expect(api.say.mock.calls[0]![1]).toContain('按钮太淡')
  expect(api.say.mock.calls[0]![1]).toContain('标题再大')
})

it('意见发出去以后马上删掉存着的，重开不会再出现', async () => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  await note('按钮', '按钮太淡')
  expect(disk.saved.size).toBe(1)
  await send()
  expect(disk.saved.size).toBe(0)
  await reopen(api, disk)
  expect(previewUnsent('网店')).toBe(0)
  expect(panel().queryByRole('textbox')).toBeNull()
})

it('「还不对」里补了一半的字，重开后那一条和补的字都在', async () => {
  const api = bridge(), disk = notesDisk()
  await round(Object.assign(api, { project: disk.project }))
  fireEvent.click(button(t('dispatch.preview.check.noLabel', { text: '按钮太淡' }))); await settle()
  fireEvent.change(box(), { target: { value: '还是看不清' } }); await tick(500)
  await reopen(api, disk)
  // 调度页打开时还没去取存着的，从「更多」进来先到新的一件；它记在原来那件名下，底下点一下就换过去。
  if (!checks(1)) { await refresh(); fireEvent.click(button(/^「.*」1 条$/su)); await settle() }
  expect(within(checks(1)!).getByText('按钮太淡')).toBeTruthy()
  expect(box().value).toBe('还是看不清')
  expect(document.activeElement).not.toBe(box())
})

it('重开后页面没跑着：写了一半的意见照样看得到、能记下', async () => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(button(t('dispatch.preview.pick'))); tell({ type: 'picked', spot: spot('标题') }); await settle()
  fireEvent.change(box(), { target: { value: '标题再大' } }); await tick(500)
  api.snap = { kind: 'web', state: 'idle' }
  await reopen(api, disk)
  expect(panel().getByText('首页 · 标题')).toBeTruthy()
  expect(box().value).toBe('标题再大')
  fireEvent.click(button(t('dispatch.changes.note.save'))); await settle()
  expect(button(t('dispatch.changes.notes', { n: 1 }))).toBeTruthy()
})

it.each([
  ['整份不对', { parts: 5 }], ['每一项都不对', { parts: [null, { from: 'new', notes: [{ id: 'a', n: 1, text: '没有位置' }, 4], sent: [{ id: 'b' }], draft: { text: '没有位置', spot: { page: '/' } } }] }],
])('存着的意见坏了（%s），页面照常打开、照常写', async (_, value) => {
  const api = bridge()
  await open(Object.assign(api, { project: notesDisk({ 'preview:网店': value }).project }))
  expect(previewUnsent('网店')).toBe(0)
  await note('按钮', '按钮太淡')
  expect(previewUnsent('网店')).toBe(1)
})

it('意见没存上，就在那个框里写明；记下以后写在底下，存上了收起', async () => {
  const api = bridge(), disk = notesDisk()
  disk.broken = true
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(button(t('dispatch.preview.pick'))); tell({ type: 'picked', spot: spot('标题') }); await settle()
  fireEvent.change(box(), { target: { value: '标题再大' } }); await tick(500)
  expect(within(box().closest('form')!).getByRole('alert').textContent).toBe(t('dispatch.notes.lost'))
  fireEvent.click(button(t('dispatch.changes.note.save'))); await tick(1000)
  expect(panel().getAllByText(t('dispatch.notes.lost'))).toHaveLength(1)
  disk.broken = false
  await note('按钮', '按钮太淡')
  expect(panel().queryByText(t('dispatch.notes.lost'))).toBeNull()
})

it('收尾后移到项目名下、没存上：原来那份不删；重开再移一次，不会一条变两条', async () => {
  const api = bridge(), one = { id: 'a', n: 1, spot: spot('按钮'), phone: false, text: '按钮太淡' }
  const disk = notesDisk({ 'preview:网店#1': { parts: [{ from: '', notes: [one], sent: [] }] } })
  await open(Object.assign(api, { project: disk.project }))
  disk.broken = true
  await act(async () => { movePreview('网店#1', '网店', api) })
  window.dispatchEvent(new Event('pagehide')); await settle()
  expect([...disk.saved.keys()]).toEqual(['preview:网店#1'])
  disk.broken = false
  window.dispatchEvent(new Event('pagehide')); await settle()
  expect([...disk.saved.keys()]).toEqual(['preview:网店'])
  // 存上了还没来得及删就断了：两边都有，再移一次还是一条。
  const both = notesDisk({ 'preview:网店#1': { parts: [{ from: '', notes: [one], sent: [] }] }, 'preview:网店': { parts: [{ from: 'new', notes: [one], sent: [] }] } })
  cleanup(); resetDispatchMemory()
  await open(Object.assign(api, { project: both.project }))
  await act(async () => { movePreview('网店#1', '网店', api) }); await settle()
  expect([...both.saved]).toEqual([['preview:网店', { parts: [{ from: 'new', notes: [one], sent: [] }] }]])
})

it('那件事收尾了，存着的意见跟着移到项目名下；点了「不要了」就一起删', async () => {
  const api = bridge(), one = { id: 'a', n: 1, spot: spot('按钮'), phone: false, text: '按钮太淡' }
  const disk = notesDisk({ 'preview:网店#1': { parts: [{ from: '', notes: [one], sent: [] }] }, 'preview:网店#2': { parts: [{ from: '', notes: [one], sent: [] }] } })
  await open(Object.assign(api, { project: disk.project }))
  await act(async () => { movePreview('网店#1', '网店', api); forgetPreview('网店#2', api) })
  expect([...disk.saved]).toEqual([['preview:网店', { parts: [{ from: 'new', notes: [one], sent: [] }] }]])
})
