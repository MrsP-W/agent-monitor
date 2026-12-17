// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText, type DispatchBridge, type DispatchRun, type GroupChat, type GroupFile, type GroupInfo, type GroupMessage } from '../../src/shared/dispatch.ts'
import { CHAT_REFRESH_MS, DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { DISPATCH_NAV_MS, WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime()
const min = 60_000
let seq = 0
const msg = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, ago: number, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++seq}`, at: now - ago * min, from, kind, text, ...more })
const run = (id: string, state: DispatchRun['state'] = 'running', more: Partial<DispatchRun> = {}): DispatchRun =>
  ({ id, agent: 'codex', role: 'write', model: 'gpt-6.3-astra', title: '优惠金额计算', dir: '/Users/me/shop-web', session: '', state, startedAt: now - 41 * min, lastAt: now - 20_000,
    steps: [{ at: now - 30 * min, kind: 'say', text: '打算加在满减之后。' }, { at: now - min, kind: 'test', text: 'pnpm test' }], files: 6, ...more })
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: `/Users/me/${key}`, busy: false, waiting: false, ...more })

/** 假的后台：说的话记进群里，下一次取聊天就能读回来。 */
function bridge(groups: GroupInfo[] = [group('网店')], chats: Record<string, Partial<GroupChat>> = {}) {
  const store = new Map(groups.map(item => [item.key, { key: item.key, messages: [], runs: [], ...chats[item.key] } as GroupChat]))
  const api = {
    store, list: groups,
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [...api.list] })),
    chat: vi.fn<DispatchBridge['chat']>(async key => { const chat = store.get(key); return chat ? { ...chat, messages: [...chat.messages], runs: [...chat.runs] } : null }),
    say: vi.fn<DispatchBridge['say']>(async (key, text, answer, files) => {
      store.get(key)!.messages.push(msg('me', 'say', text, 0, { ...answer !== undefined && { answer }, ...files && { files: files.map(id => api.saved.get(id)!) } })); return 'ok' }),
    /** 存下的附件；图片的缩略图就是它的 id。 */
    saved: new Map<string, GroupFile>(),
    attach: vi.fn<DispatchBridge['attach']>(async (_key, file) => {
      const saved: GroupFile = { id: `f${api.saved.size + 1}`, name: file.name, kind: file.type.startsWith('image/') ? 'image' : 'file', size: file.size }
      api.saved.set(saved.id, saved); return saved }),
    preview: vi.fn<DispatchBridge['preview']>(async id => api.saved.get(id)?.kind === 'image' ? `data:image/png;base64,${id}` : null),
    openFile: vi.fn<DispatchBridge['openFile']>(async () => true),
    hearing: undefined as ((text: string, done?: boolean) => void) | undefined,
    listen: vi.fn<DispatchBridge['listen']>(async () => 'ok'),
    stopListening: vi.fn<DispatchBridge['stopListening']>(async () => ({ text: '' })),
    onHearing: vi.fn<DispatchBridge['onHearing']>(listener => { const own = (text: string, done = false) => listener(text, done); api.hearing = own; return () => { if (api.hearing === own) api.hearing = undefined } }),
    halt: vi.fn<DispatchBridge['halt']>(async () => true),
    addFolder: vi.fn<DispatchBridge['addFolder']>(async () => null),
    detail: vi.fn<DispatchBridge['detail']>(async id => ({ run: [...store.values()].flatMap(chat => chat.runs).find(item => item.id === id) ?? run(id, 'done', { endedAt: now - 5 * min }),
      task: '按优惠券减钱，见 [说明](https://example.com/a) ![图](https://example.com/b.png)', report: '都改好了。' })),
    stop: vi.fn<DispatchBridge['stop']>(async () => 'stopped'),
  }
  return api
}
const foreground = (on: boolean) => act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) })
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const input = () => screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement
const type = (text: string) => fireEvent.change(input(), { target: { value: text } })
const feedText = () => screen.getAllByRole('article').map(item => item.textContent)
async function open(api: ReturnType<typeof bridge>) {
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  return page
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory(); seq = 0 })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; vi.useRealTimers() })

it('群清单 5 秒、当前群 2 秒取一次；窗口不在前面或离开页面就停，取失败留着上次的内容', async () => {
  const api = bridge([group('网店', { last: msg('codex', 'report', '改好了。还有别的', 3) })], { 网店: { messages: [msg('codex', 'report', '改好了。', 3)] } })
  const page = await open(api)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([1, 1])
  expect(api.chat).toHaveBeenLastCalledWith('网店')
  api.chat.mockRejectedValueOnce(new Error('读不到'))
  await tick(CHAT_REFRESH_MS)
  expect(api.chat).toHaveBeenCalledTimes(2)
  expect(feedText()).toEqual(['CXCodex汇报14:57改好了。'])
  await tick(DISPATCH_REFRESH_MS - CHAT_REFRESH_MS)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([2, 3])
  foreground(false)
  await tick(DISPATCH_REFRESH_MS * 3)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([2, 3])
  foreground(true)
  await settle()
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([3, 4])
  page.unmount()
  await tick(DISPATCH_REFRESH_MS * 3)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([3, 4])
})

it('群清单照接口的顺序列：最后一句、时间和状态；先看等回话的群；加文件夹后切到新群', async () => {
  const api = bridge([
    group('书店', { last: msg('claude', 'summary', '全做完了。不用你做什么', 100) }),
    group('shop', { busy: true, last: msg('codex', 'say', '正在核对', 5) }),
    group('总指挥', { busy: true, waiting: true, last: msg('claude', 'ask', '要不要只显示 30 天？', 1) }),
    group('旧项目', { last: msg('me', 'say', '收拾一下', 60 * 26) }),
    group('新的'),
  ])
  const page = await open(api)
  const rows = within(page.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('listitem')
  expect(rows.map(item => item.textContent)).toEqual(['书书店13:20Claude Code全做完了。', 'Sshop14:55Codex正在核对在干活', '总总指挥14:59Claude Code要不要只显示 30 天？等你拍板', '旧旧项目昨天总指挥收拾一下', '新新的说一句就开工'])
  expect(within(rows[2]!).getByRole('button').getAttribute('aria-current')).toBe('true')
  expect(page.getByRole('region', { name: '总指挥' })).toBeTruthy()
  fireEvent.click(within(rows[4]!).getByRole('button'))
  await settle()
  // 空群写一句怎么用，输入框直接能打字。
  expect(page.getByRole('heading', { name: t('dispatch.empty.title') })).toBeTruthy()
  expect(document.activeElement).toBe(input())
  api.addFolder.mockResolvedValueOnce('刚加的')
  api.list = [...api.list, group('刚加的')]
  api.store.set('刚加的', { key: '刚加的', messages: [], runs: [] })
  await act(async () => { fireEvent.click(page.getByRole('button', { name: t('dispatch.addFolder') })) })
  await settle()
  expect(page.getByRole('region', { name: '刚加的' })).toBeTruthy()
  expect(api.chat).toHaveBeenLastCalledWith('刚加的')
})

it('回车发送、Shift 加回车换行、输入法选词的回车不发；发出去马上显示并清空，没发出去把字还回来并说原因', async () => {
  const api = bridge()
  await open(api)
  expect((screen.getByRole('button', { name: /^发送/u }) as HTMLButtonElement).disabled).toBe(true)
  type('做个优惠券')
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })
  fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })
  expect(api.say).not.toHaveBeenCalled()
  let sent!: (value: 'ok') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { sent = resolve }))
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).toHaveBeenCalledWith('网店', '做个优惠券', undefined)
  // 还没送到就已经显示出来，输入框也空了。
  expect(feedText()).toEqual(['总总指挥15:00做个优惠券'])
  expect(input().value).toBe('')
  api.store.get('网店')!.messages.push(msg('me', 'say', '做个优惠券', 0))
  const before = [api.groups.mock.calls.length, api.chat.mock.calls.length]
  await act(async () => { sent('ok') })
  await settle()
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([before[0]! + 1, before[1]! + 1])
  expect(feedText()).toEqual(['总总指挥15:00做个优惠券'])
  for (const [result, reason] of [['not-installed', '没发出去：这台电脑还没装 Claude Code。装好后再点发送。'], ['signed-out', '没发出去：Claude Code 还没登录。先登录好，回来再点发送。'], ['folder-missing', '没发出去：找不到这个群的文件夹了。把它放回原处，或点「加文件夹」重选新位置。'], ['failed', '没发出去，再发一次。']] as const) {
    api.say.mockResolvedValueOnce(result)
    type('  再加个满减  ')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发送/u })) })
    expect(api.say).toHaveBeenLastCalledWith('网店', '再加个满减', undefined)
    expect(screen.getByRole('alert').textContent).toBe(reason)
    expect(input().value).toBe('再加个满减')
    expect(feedText()).toHaveLength(1)
  }
  // 接着改字，原因就收起。
  type('再加个满减吧')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('拍板的选项是按钮，第一个是推荐的；点了等于在群里说这句话，回过之后按钮消失', async () => {
  const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [
    msg('me', 'say', '弄快点', 20), msg('claude', 'ask', '旧问题？', 18, { options: ['早先的选项'] }), msg('me', 'say', '按你说的', 17),
    msg('claude', 'ask', '**要不要只显示 30 天？**\n我建议 30 天。', 2, { options: ['只显示 30 天', '全部显示'] })] } })
  await open(api)
  expect(screen.queryByRole('button', { name: '早先的选项' })).toBeNull()
  const ask = screen.getAllByRole('article').at(-1)!
  expect(ask.textContent).toBe('CCClaude Code等你拍板14:58要不要只显示 30 天？\n我建议 30 天。只显示 30 天全部显示或者在下面直接回一句')
  expect(ask.getAttribute('data-kind')).toBe('ask')
  expect(within(ask).getAllByRole('button').map(button => [button.textContent, button.hasAttribute('data-solid')])).toEqual([['只显示 30 天', true], ['全部显示', false]])
  type('写了一半')
  await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: '全部显示' })) })
  await settle()
  expect(api.say).toHaveBeenCalledWith('网店', '全部显示', api.store.get('网店')!.messages[3]!.id)
  expect(screen.queryByRole('button', { name: '全部显示' })).toBeNull()
  expect(screen.getAllByRole('article').at(-2)!.getAttribute('data-kind')).toBe('asked')
  expect(feedText().at(-1)).toBe('总总指挥15:00全部显示')
  // 点选项不动输入框里写了一半的话。
  expect(input().value).toBe('写了一半')
})

it('两个问题同时等着时，点哪个回哪个，另一个还留着；自己打字回的算都回过', async () => {
  const api = bridge(undefined, { 网店: { messages: [msg('claude', 'ask', '清空测试库吗？', 5, { options: ['同意'] }), msg('claude', 'ask', '清空生产库吗？', 4, { options: ['同意'] })] } })
  await open(api)
  const [first, second] = api.store.get('网店')!.messages.map(message => message.id)
  await act(async () => { fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: '同意' })) })
  await settle()
  expect(api.say).toHaveBeenCalledWith('网店', '同意', first)
  expect(second).not.toBe(first)
  expect(screen.getAllByRole('article').map(item => item.getAttribute('data-kind'))).toEqual(['asked', 'ask', null])
  type('都先别动')
  fireEvent.keyDown(input(), { key: 'Enter' })
  await settle()
  expect(screen.queryByRole('button', { name: '同意' })).toBeNull()
})

it('太长的话不发也不截：没发出去的和新写的合在一起，一个字不少', async () => {
  const api = bridge(), long = '长'.repeat(maxGroupText - 1), reply = Promise.withResolvers<'failed'>()
  await open(api)
  api.say.mockReturnValueOnce(reply.promise)
  type(long)
  fireEvent.keyDown(input(), { key: 'Enter' })
  type('先别发布')
  await act(async () => { reply.resolve('failed') })
  expect(input().value).toBe(long + '\n先别发布')
  expect(screen.getByRole('alert').textContent).toBe('太长了，一次最多 8000 字，现在 8004 字。删短一些，或分几次说。')
  expect((screen.getByRole('button', { name: /^发送/u }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(input().value).toContain('先别发布')
})

it('点了系统通知进来，切到发通知的那个群；同一次通知只切一回', async () => {
  const api = bridge([group('网店'), group('总指挥')])
  await open(api)
  expect(screen.getByRole('heading', { level: 2, name: '网店' })).not.toBeNull()
  const focus = { key: '总指挥', at: now }
  api.groups.mockImplementation(async () => ({ at: Date.now(), groups: [...api.list], focus }))
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS) })
  expect(screen.getByRole('heading', { level: 2, name: '总指挥' })).not.toBeNull()
  await act(async () => { fireEvent.click(within(screen.getByRole('navigation', { name: '项目群' })).getByRole('button', { name: /网店/u })) })
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS) })
  expect(screen.getByRole('heading', { level: 2, name: '网店' })).not.toBeNull()
})

it('群清单和聊天之间能拖动调宽：记住拖到的宽度，两头有限度，双击回到默认', async () => {
  localStorage.clear()
  let resized = () => {}
  vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { resized = run } observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }))
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  const page = await open(bridge())
  act(() => resized())
  const bar = () => page.getByRole('separator', { name: '调整项目群清单宽度' })
  const value = () => Number(bar().getAttribute('aria-valuenow'))
  expect(value()).toBe(267)
  const drag = (by: number) => { fireEvent.pointerDown(bar(), { button: 0, pointerId: 1, clientX: 300 }); fireEvent.pointerMove(bar(), { pointerId: 1, clientX: 300 + by }); fireEvent.pointerUp(bar(), { pointerId: 1 }) }
  drag(80)
  expect([value(), localStorage.getItem('dsh-dispatch-groups')]).toEqual([347, '347'])
  drag(900)
  expect(value()).toBe(480)
  drag(-900)
  expect(value()).toBe(180)
  fireEvent.doubleClick(bar())
  expect([value(), localStorage.getItem('dsh-dispatch-groups')]).toEqual([267, null])
})

it('分工画成对齐的几行，Claude Code 自己那行写「我自己」；群里的话是 Markdown，链接和图片只当文字', async () => {
  const api = bridge(undefined, { 网店: { messages: [msg('claude', 'plan', '这样分：', 5, { tasks: [{ from: 'antigravity', text: '先查清慢在哪' }, { from: 'codex', text: '改掉' }, { from: 'claude', text: '做界面' }] }),
    msg('codex', 'failed', '没改成，见 [日志](https://example.com/a) ![图](https://example.com/b.png)\n- `a.ts` 报错', 2), msg('antigravity', 'stopped', '停了', 1), msg('claude', 'say', '知道了', 1)] } })
  await open(api)
  const [plan, failed, stopped, said] = screen.getAllByRole('article')
  expect(within(plan!).getAllByRole('term').map(item => item.textContent)).toEqual(['Antigravity', 'Codex', '我自己'])
  expect(within(plan!).getAllByRole('definition').map(item => item.textContent)).toEqual(['先查清慢在哪', '改掉', '做界面'])
  expect(failed!.querySelector('a, img, [role="link"]')).toBeNull()
  expect(failed!.textContent).toContain('没改成，见')
  expect(failed!.querySelector('li code')?.textContent).toBe('a.ts')
  expect([plan, failed, stopped, said].map(item => item!.querySelector('p span[data-s]')?.textContent)).toEqual(['分工', '出错', '已停下', undefined])
})

it('正在干的每件一条，排在所有消息后面，内容原地换；很久没动静有提醒；Claude Code 自己那条没有看细节', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 50)], runs: [run('codex-worker/a')], claude: { text: '在做界面', startedAt: now - 12 * min, lastAt: now - min } } })
  await open(api)
  expect(feedText()).toEqual(['总总指挥14:10弄快点', 'CXCodex在干活14:59 更新打算加在满减之后。在跑测试干了 41 分钟看细节', 'CCClaude Code在干活14:59 更新在做界面干了 12 分钟'])
  const live = screen.getAllByRole('article')[1]!
  const chat = api.store.get('网店')!
  chat.runs = [run('codex-worker/a', 'running', { lastAt: now - 11 * min, steps: [{ at: now - 11 * min, kind: 'say', text: '改完了，准备交回。' }] })]
  chat.messages.push(msg('antigravity', 'report', '查清了。', 0))
  delete chat.claude
  await tick(CHAT_REFRESH_MS)
  expect(feedText().slice(1)).toEqual(['AGAntigravity汇报15:00查清了。', 'CXCodex在干活14:49 更新改完了，准备交回。干了 41 分钟▲ 11 分钟没动静看细节'])
  // 还是原来那一条，不是新增的。
  expect(screen.getAllByRole('article')[2]).toBe(live)
  fireEvent.click(within(live).getByRole('button', { name: '▲ 11 分钟没动静' }))
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
})

it('较早的事有了总结就缩成一行，点开是完整消息，再点收起；最新的那件和没总结的不缩', async () => {
  const api = bridge(undefined, { 网店: { messages: [
    msg('me', 'say', '夜间灰字看不清', 200), msg('claude', 'plan', '我来改', 199), msg('claude', 'summary', '灰字都提亮了。已经上线', 150),
    msg('me', 'say', '没总结的事', 100), msg('codex', 'report', '做了一半', 90),
    msg('me', 'say', '弄快点', 20), msg('claude', 'summary', '快了。', 1)] } })
  await open(api)
  const fold = screen.getByRole('button', { expanded: false })
  expect(fold.textContent).toBe('11:40总指挥：夜间灰字看不清总结Claude Code灰字都提亮了。12:30')
  expect(feedText()).toEqual(['总总指挥13:20没总结的事', 'CXCodex汇报13:30做了一半', '总总指挥14:40弄快点', 'CCClaude Code总结14:59快了。'])
  fireEvent.click(fold)
  expect(feedText().slice(0, 3)).toEqual(['总总指挥11:40夜间灰字看不清', 'CCClaude Code分工11:41我来改', 'CCClaude Code总结12:30灰字都提亮了。已经上线'])
  fireEvent.click(screen.getByRole('button', { expanded: true, name: /收起这件事/u }))
  expect(feedText()).toHaveLength(4)
})

it('汇报右下角有看细节：任务里的链接和图片只当文字；停下这件活要确认，按下后不能重复点，没停下来有提示', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('antigravity', 'report', '查清了。慢在两处', 9, { run: 'agy-ask/z' })], runs: [run('codex-worker/a')] } })
  const page = await open(api)
  // 做完的活：看交回的报告，没有停下。
  fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: t('dispatch.detail') }))
  await settle()
  expect(api.detail).toHaveBeenLastCalledWith('agy-ask/z')
  let drawer = page.getByRole('complementary', { name: t('dispatch.drawer') })
  expect(drawer.textContent).toContain('做完')
  expect(drawer.textContent).toContain('都改好了。')
  expect(within(drawer).queryByRole('button', { name: t('dispatch.stop') })).toBeNull()
  fireEvent.click(within(screen.getAllByRole('article')[1]!).getByRole('button', { name: t('dispatch.detail') }))
  await settle()
  drawer = page.getByRole('complementary', { name: t('dispatch.drawer') })
  expect(api.detail).toHaveBeenLastCalledWith('codex-worker/a')
  expect(drawer.textContent).toContain('打算加在满减之后。在跑测试')
  expect(drawer.textContent).toContain('GPT-6.3 Astra')
  expect(drawer.textContent).toContain('按优惠券减钱')
  expect(drawer.querySelector('a, img, [role="link"]')).toBeNull()
  const asked = api.detail.mock.calls.length
  await tick(DISPATCH_REFRESH_MS)
  expect(api.detail).toHaveBeenCalledTimes(asked + 1)
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stop') }))
  const confirm = within(drawer).getByRole('alertdialog')
  expect(confirm.textContent).toBe('停下「优惠金额计算」？Codex 会停下这件活，已经改的文件留着，由 Claude Code 接着处理。停下先不停')
  // Esc 先只收起确认。
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(within(drawer).queryByRole('alertdialog')).toBeNull()
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stop') }))
  let finish!: (value: 'failed' | 'stopped') => void
  api.stop.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stopYes') }))
  expect((within(drawer).getByRole('button', { name: t('dispatch.stopping') }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stopping') }))
  expect(api.stop).toHaveBeenCalledTimes(1)
  await act(async () => { finish('failed') })
  expect(page.getByRole('alert').textContent).toBe('没停下来，再试一次，或点右上角的「都停下」')
  const before = [api.groups.mock.calls.length, api.chat.mock.calls.length]
  await act(async () => { fireEvent.click(within(drawer).getByRole('button', { name: t('dispatch.stopYes') })) })
  expect(api.stop).toHaveBeenCalledTimes(2)
  expect(api.stop).toHaveBeenLastCalledWith('codex-worker/a')
  expect(within(drawer).queryByRole('alertdialog')).toBeNull()
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([before[0]! + 1, before[1]! + 1])
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('complementary')).toBeNull()
})

it('有人在干活才有「都停下」，点了要确认；Esc 先收起确认再关滑出栏；没停下来有提示', async () => {
  const api = bridge([group('网店', { busy: true }), group('闲着')], { 网店: { runs: [run('codex-worker/a')] } })
  const page = await open(api)
  fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: t('dispatch.detail') }))
  fireEvent.click(page.getByRole('button', { name: t('dispatch.halt') }))
  const confirm = page.getByRole('alertdialog', { name: t('dispatch.halt') })
  expect(confirm.textContent).toBe('让「网店」里的三家都停下？在干的活会停下，已经改的文件留着。再说一句就能接着干。都停下先不停')
  expect(api.halt).not.toHaveBeenCalled()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('alertdialog')).toBeNull()
  expect(page.getByRole('complementary')).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.queryByRole('complementary')).toBeNull()
  fireEvent.click(page.getByRole('button', { name: t('dispatch.halt') }))
  api.halt.mockResolvedValueOnce(false)
  await act(async () => { fireEvent.click(within(page.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.halt') })) })
  expect(api.halt).toHaveBeenLastCalledWith('网店')
  expect(page.getByRole('alert').textContent).toBe('没全停下来，再试一次')
  const before = [api.groups.mock.calls.length, api.chat.mock.calls.length]
  await act(async () => { fireEvent.click(within(page.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.halt') })) })
  expect(api.halt).toHaveBeenCalledTimes(2)
  expect(page.queryByRole('alertdialog')).toBeNull()
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([before[0]! + 1, before[1]! + 1])
  fireEvent.click(within(page.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: /闲着/u }))
  await settle()
  expect(page.queryByRole('button', { name: t('dispatch.halt') })).toBeNull()
})

it('每个群各自记住没发出去的草稿，切群、换页都不丢；选中的群和点开的活换页回来还在', async () => {
  const api = bridge([group('网店', { busy: true }), group('知识库')], { 网店: { runs: [run('codex-worker/a')] } })
  const page = await open(api)
  const pick = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: new RegExp(name, 'u') }))
  type('网店的半句')
  pick('知识库')
  await settle()
  expect(input().value).toBe('')
  type('知识库的半句')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.back') }))
  expect(page.container.querySelector('[data-monitor-region="dispatch"]')!.getAttribute('data-view')).toBe('list')
  pick('网店')
  expect(page.container.querySelector('[data-monitor-region="dispatch"]')!.getAttribute('data-view')).toBe('chat')
  expect(input().value).toBe('网店的半句')
  fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: t('dispatch.detail') }))
  page.unmount()
  await open(api)
  expect(screen.getByRole('region', { name: '网店' })).toBeTruthy()
  expect(input().value).toBe('网店的半句')
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
  pick('知识库')
  expect(input().value).toBe('知识库的半句')
  expect(screen.queryByRole('complementary')).toBeNull()
})

it('往上翻着看时新消息不拉着滚，底部出现「有新消息」；在底部附近就跟着滚', async () => {
  const api = bridge(undefined, { 网店: { messages: [msg('me', 'say', '弄快点', 9)] } })
  const page = await open(api)
  const feed = page.container.querySelector('article')!.parentElement!.parentElement!
  let top = 0
  Object.defineProperties(feed, { scrollHeight: { get: () => 1000 }, clientHeight: { get: () => 300 }, scrollTop: { get: () => top, set: value => { top = value } } })
  top = 200
  fireEvent.scroll(feed)
  api.store.get('网店')!.messages.push(msg('codex', 'report', '改好了。', 0))
  await tick(CHAT_REFRESH_MS)
  expect(top).toBe(200)
  fireEvent.click(page.getByRole('button', { name: t('dispatch.fresh') }))
  expect(top).toBe(1000)
  expect(page.queryByRole('button', { name: t('dispatch.fresh') })).toBeNull()
  top = 660
  fireEvent.scroll(feed)
  api.store.get('网店')!.messages.push(msg('claude', 'summary', '全做完了。', 0))
  await tick(CHAT_REFRESH_MS)
  expect(top).toBe(1000)
  expect(page.queryByRole('button', { name: t('dispatch.fresh') })).toBeNull()
  // 往上翻着时自己说了话，也回到底部。
  top = 0
  fireEvent.scroll(feed)
  type('好')
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(top).toBe(1000)
})

it('点名：点头部的三家把「@名字」写进光标处；打 @ 弹出清单，上下键选、回车是选人不是发送，Esc 收起；消息里的 @名字 上那一家的颜色', async () => {
  // jsdom 没有文字高亮，补一个最小的，只看标了哪些字。
  const marks = new Map<string, Set<Range>>()
  vi.stubGlobal('Highlight', class extends Set<Range> {})
  vi.stubGlobal('CSS', { highlights: marks })
  const api = bridge(undefined, { 网店: { messages: [msg('me', 'say', '@Codex 改一下，@Antigravity 先查', 5), msg('claude', 'plan', '好，@Codex 来改 **@Codex**', 4)] } })
  const page = await open(api)
  const marked = (agent: string) => [...marks.get(`dispatch-at-${agent}`) ?? []].map(range => `${range.startContainer.parentElement!.closest('article')!.getAttribute('data-agent')}:${range.toString()}`)
  expect([marked('codex'), marked('antigravity'), marked('claude')]).toEqual([['me:@Codex', 'claude:@Codex', 'claude:@Codex'], ['me:@Antigravity'], []])
  const members = within(page.getByRole('group', { name: t('dispatch.members') }))
  expect(members.getAllByRole('button').map(button => [button.textContent, button.title])).toEqual([['CCClaude Code', '点名让 Claude Code 干'], ['CXCodex', '点名让 Codex 干'], ['AGAntigravity', '点名让 Antigravity 干']])
  type('先查再改')
  input().setSelectionRange(2, 2)
  fireEvent.click(members.getByRole('button', { name: /Codex/u }))
  expect(input().value).toBe('先查 @Codex 再改')
  expect([document.activeElement === input(), input().selectionStart]).toEqual([true, 10])
  const typeAt = (text: string) => fireEvent.change(input(), { target: { value: text, selectionStart: text.length, selectionEnd: text.length } })
  typeAt('让 @')
  const list = () => page.queryByRole('listbox', { name: t('dispatch.mention') })
  expect(within(list()!).getAllByRole('option').map(item => [item.textContent, item.getAttribute('aria-selected')])).toEqual([['CC@Claude Code', 'true'], ['CX@Codex', 'false'], ['AG@Antigravity', 'false']])
  // 输入法选词的回车什么都不触发。
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })
  expect(list()).not.toBeNull()
  fireEvent.keyDown(input(), { key: 'ArrowUp' })
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).not.toHaveBeenCalled()
  expect(input().value).toBe('让 @Antigravity ')
  expect(list()).toBeNull()
  typeAt('让 @Antigravity 查，@c')
  expect(within(list()!).getAllByRole('option').map(item => item.textContent)).toEqual(['CC@Claude Code', 'CX@Codex'])
  fireEvent.mouseDown(within(list()!).getByRole('option', { name: /Codex/u }))
  expect(input().value).toBe('让 @Antigravity 查，@Codex ')
  // Esc 收起清单；没有对得上的人就不弹，回车照常发送。
  typeAt('@')
  fireEvent.keyDown(input(), { key: 'Escape' })
  expect(list()).toBeNull()
  typeAt('@没这个人')
  expect(list()).toBeNull()
  await act(async () => { fireEvent.keyDown(input(), { key: 'Enter' }) })
  expect(api.say).toHaveBeenCalledWith('网店', '@没这个人', undefined)
  vi.unstubAllGlobals()
})

function shell(dispatch: WorkbenchShellProps['dispatch']) {
  const snapshot: MonitorSnapshot = { sessions: [], running: 0, ready: true }
  return render(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })} useMonitor={select => select(snapshot)}
    dispatch={dispatch} projectUsage={async () => null} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
}
const navNames = () => within(screen.getByRole('navigation', { name: t('rail.label') })).getAllByRole('button').map(button => button.getAttribute('aria-label'))
  .filter(name => [t('monitor.overview'), t('dispatch.title'), t('dispatch.navWaiting'), t('usage.title'), t('monitor.sources'), t('rail.settings')].includes(name ?? ''))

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
  none.groups.mockResolvedValue(null)
  shell(none)
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '项目用量', '来源', '设置'])
  cleanup()
  shell(undefined)
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '项目用量', '来源', '设置'])
})

it('有群在等回话时左栏「调度」带一个小标记和读屏说明；不在调度页也每 15 秒看一次，窗口不在前面就停', async () => {
  const api = bridge([group('网店')])
  shell(api)
  await settle()
  const nav = () => screen.getByRole('navigation', { name: t('rail.label') })
  expect(within(nav()).getByRole('button', { name: '调度' }).querySelector('[data-nav-mark]')).toBeNull()
  api.list = [group('网店', { waiting: true })]
  await tick(DISPATCH_NAV_MS)
  expect(api.groups).toHaveBeenCalledTimes(2)
  expect(within(nav()).getByRole('button', { name: '调度，有群等你拍板' }).querySelector('[data-nav-mark]')).not.toBeNull()
  foreground(false)
  await tick(DISPATCH_NAV_MS * 3)
  expect(api.groups).toHaveBeenCalledTimes(2)
  api.list = [group('网店')]
  foreground(true)
  await settle()
  expect(within(nav()).getByRole('button', { name: '调度' }).querySelector('[data-nav-mark]')).toBeNull()
})

const file = (name: string, type: string, size = 2048) => { const item = new File(['x'], name, { type }); Object.defineProperty(item, 'size', { value: size }); return item }
const pickFiles = (...files: File[]) => act(async () => {
  const box = document.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(box, 'files', { value: files, configurable: true })
  fireEvent.change(box)
  await vi.advanceTimersByTimeAsync(0)
})
const tray = () => screen.queryByRole('list', { name: t('dispatch.attach.list') })
const sendButton = () => screen.getByRole('button', { name: /^发送/u }) as HTMLButtonElement

it('附件：选了文件马上排在输入框上方，图片是缩略图、文件写名字和大小；能去掉；只有附件也能发，随这句话带上 id', async () => {
  const api = bridge()
  await open(api)
  expect(screen.getByRole('button', { name: t('dispatch.attach') }).getAttribute('title')).toBe(t('dispatch.attach'))
  let saved!: (value: GroupFile) => void
  api.attach.mockImplementationOnce(() => new Promise(resolve => { saved = resolve }))
  await pickFiles(file('截图.png', 'image/png'), file('需求.pdf', 'application/pdf', 3 * 1024 * 1024), file('多余.txt', 'text/plain'))
  // 第一个还在存：淡一点，写着正在添加，这时不能发。
  let items = within(tray()!).getAllByRole('listitem')
  expect(items).toHaveLength(3)
  expect(items[0]!.getAttribute('aria-busy')).toBe('true')
  expect(items[0]!.textContent).toBe('截图.png正在添加…')
  expect(items[1]!.textContent).toBe('需求.pdf3 MB')
  expect(sendButton().disabled).toBe(true)
  api.saved.set('f9', { id: 'f9', name: '截图.png', kind: 'image', size: 2048 })
  await act(async () => { saved({ id: 'f9', name: '截图.png', kind: 'image', size: 2048 }) })
  await settle()
  items = within(tray()!).getAllByRole('listitem')
  expect(items[0]!.querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,f9')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.attach.remove', { name: '多余.txt' }) }))
  expect(within(tray()!).getAllByRole('listitem')).toHaveLength(2)
  expect(sendButton().disabled).toBe(false)
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenCalledWith('网店', '', undefined, ['f9', 'f1'])
  expect(tray()).toBeNull()
  await settle()
  // 发出去的那条带着附件：图片显示缩略图，文件是卡片，点了用系统程序打开。
  const [mine] = screen.getAllByRole('article')
  expect(within(mine!).getByRole('button', { name: t('dispatch.file.open', { name: '截图.png' }) }).querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,f9')
  const card = within(mine!).getByRole('button', { name: t('dispatch.file.open', { name: '需求.pdf' }) })
  expect(card.textContent).toBe('需求.pdf3 MB')
  fireEvent.click(card)
  expect(api.openFile).toHaveBeenCalledWith('f1')
})

it('附件：太大的、没存上的、超过个数的都说清原因；切群不串，发送失败附件不丢', async () => {
  const api = bridge([group('网店'), group('知识库')])
  await open(api)
  await pickFiles(file('录像.mov', 'video/quicktime', maxGroupFileBytes + 1))
  expect(screen.getByRole('alert').textContent).toBe('「录像.mov」太大了，单个不超过 20 MB。')
  expect(api.attach).not.toHaveBeenCalled()
  expect(tray()).toBeNull()
  api.attach.mockResolvedValueOnce('too-big')
  await pickFiles(file('大表.xlsx', 'application/vnd.ms-excel'))
  expect(screen.getByRole('alert').textContent).toBe('「大表.xlsx」太大了，单个不超过 20 MB。')
  api.attach.mockResolvedValueOnce('failed')
  await pickFiles(file('坏的.zip', 'application/zip'))
  expect(screen.getByRole('alert').textContent).toBe('「坏的.zip」没加上，再试一次。')
  expect(tray()).toBeNull()
  await pickFiles(...Array.from({ length: maxGroupFiles + 2 }, (_, index) => file(`${index}.txt`, 'text/plain')))
  expect(within(tray()!).getAllByRole('listitem')).toHaveLength(maxGroupFiles)
  expect(screen.getByRole('alert').textContent).toBe(`一句话最多带 ${maxGroupFiles} 个附件，多出来的没加上。`)
  expect((screen.getByRole('button', { name: t('dispatch.attach') }) as HTMLButtonElement).disabled).toBe(true)
  const pick = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: new RegExp(name, 'u') }))
  pick('知识库')
  await settle()
  expect(tray()).toBeNull()
  pick('网店')
  await settle()
  expect(within(tray()!).getAllByRole('listitem')).toHaveLength(maxGroupFiles)
  api.say.mockResolvedValueOnce('failed')
  type('看看这些')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '看看这些', undefined, expect.any(Array))
  expect(screen.getByRole('alert').textContent).toBe('没发出去，再发一次。')
  expect(input().value).toBe('看看这些')
  expect(within(tray()!).getAllByRole('listitem')).toHaveLength(maxGroupFiles)
})

it('附件：拖进来有高亮，松手就加；输入框里粘贴截图也算；图片缩略图取不到时显示成文件名', async () => {
  const api = bridge()
  const page = await open(api)
  const chat = page.getByRole('region', { name: '网店' }), form = page.container.querySelector('form')!
  const shot = file('image.png', 'image/png')
  fireEvent.dragEnter(chat, { dataTransfer: { types: ['Files'], files: [] } })
  expect(form.hasAttribute('data-drop')).toBe(true)
  expect(form.textContent).toContain(t('dispatch.attach.drop'))
  await act(async () => { fireEvent.drop(chat, { dataTransfer: { types: ['Files'], files: [file('说明.md', 'text/markdown')] } }) })
  expect(form.hasAttribute('data-drop')).toBe(false)
  api.preview.mockResolvedValue(null)
  await act(async () => { fireEvent.paste(input(), { clipboardData: { files: [shot], types: ['Files'] } }) })
  await settle()
  expect(api.attach.mock.calls.map(call => call[1].name)).toEqual(['说明.md', 'image.png'])
  expect(within(tray()!).getAllByRole('listitem').map(item => item.textContent)).toEqual(['说明.md2 KB', 'image.png2 KB'])
  // 发出去以后，消息里取不到缩略图的图片退回文件卡片。
  await act(async () => { fireEvent.click(sendButton()) })
  await settle()
  expect(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: t('dispatch.file.open', { name: 'image.png' }) }).textContent).toBe('image.png2 KB')
})

it('消息里的图片附件先占位再显示缩略图；只发了附件的话在群清单里写成「[图片]」', async () => {
  const image: GroupFile = { id: 'p1', name: '首页.png', kind: 'image', size: 5000 }
  const api = bridge([group('网店', { last: msg('me', 'say', '', 1, { files: [image] }) })], { 网店: { messages: [msg('me', 'say', '首页这样改', 1, { files: [image] })] } })
  let shown!: (url: string) => void
  api.preview.mockImplementationOnce(() => new Promise(resolve => { shown = resolve }))
  await open(api)
  expect(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: /网店/u }).textContent).toContain('总指挥[图片]')
  const shot = screen.getByRole('button', { name: t('dispatch.file.open', { name: '首页.png' }) })
  expect(shot.querySelector('img')).toBeNull()
  expect(shot.querySelector('span')).not.toBeNull()
  await act(async () => { shown('data:image/png;base64,p1') })
  expect(shot.querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,p1')
  expect(screen.getAllByRole('article')[0]!.textContent).toContain('首页这样改')
})

it('话筒：边说边出的字接在原有草稿后面，录音中有计时；Esc 先停录音，最终的字留在输入框不发送', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { runs: [run('codex-worker/a')] } })
  await open(api)
  fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: t('dispatch.detail') }))
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
  type('首页')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  const stop = screen.getByRole('button', { name: t('dispatch.mic.stop') })
  expect(stop.textContent).toBe('0:00')
  expect(input().readOnly).toBe(true)
  act(() => api.hearing!('加一个'))
  expect(input().value).toBe('首页加一个')
  act(() => api.hearing!('加一个搜索框'))
  expect(input().value).toBe('首页加一个搜索框')
  await tick(3_000)
  expect(screen.getByRole('button', { name: t('dispatch.mic.stop') }).textContent).toBe('0:03')
  api.stopListening.mockResolvedValueOnce({ text: '加一个搜索框。' })
  await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
  // 第一下 Esc 只停录音，滑出栏还开着。
  expect(api.stopListening).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
  expect(input().value).toBe('首页加一个搜索框。')
  expect(input().readOnly).toBe(false)
  expect(document.activeElement).toBe(input())
  expect(input().selectionStart).toBe(input().value.length)
  expect(api.say).not.toHaveBeenCalled()
  expect(api.hearing).toBeUndefined()
  // 英文接英文时中间空一格；再点一下话筒停下。
  type('add')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  act(() => api.hearing!('search'))
  expect(input().value).toBe('add search')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.stop') })) })
  expect(input().value).toBe('add search')
})

it('话筒：没权限、本机不支持、正被占用时说清怎么办；切群时停下，听到的字留在原来的群', async () => {
  const api = bridge([group('网店'), group('知识库')])
  await open(api)
  const mic = () => screen.getByRole('button', { name: t('dispatch.mic.start') })
  for (const [result, reason] of [['denied', t('dispatch.mic.denied')], ['unavailable', t('dispatch.mic.unavailable')], ['busy', t('dispatch.mic.busy')], ['failed', t('dispatch.mic.failed')]] as const) {
    api.listen.mockResolvedValueOnce(result)
    await act(async () => { fireEvent.click(mic()) })
    expect(screen.getByRole('alert').textContent).toBe(reason)
    expect(api.hearing).toBeUndefined()
  }
  expect(t('dispatch.mic.denied')).toContain('系统设置 → 隐私与安全性')
  expect(t('dispatch.mic.unavailable')).toContain('按两下 Fn')
  await act(async () => { fireEvent.click(mic()) })
  act(() => api.hearing!('先记一下'))
  api.stopListening.mockResolvedValueOnce({ text: '先记一下这个' })
  const pick = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: new RegExp(name, 'u') }))
  pick('知识库')
  await settle()
  expect(api.stopListening).toHaveBeenCalledTimes(1)
  expect(input().value).toBe('')
  pick('网店')
  await settle()
  expect(input().value).toBe('先记一下这个')
})

it('附件：发送中离开调度页、发送失败后回来，退回的附件和草稿看得见，下一句只带看得见的附件', async () => {
  const api = bridge()
  const page = await open(api)
  await pickFiles(file('截图.png', 'image/png'))
  await settle()
  type('看这张图')
  let answer!: (value: 'failed') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  await act(async () => { fireEvent.click(sendButton()) })
  page.unmount()
  await act(async () => { answer('failed') })
  await open(api)
  expect(within(tray()!).getAllByRole('listitem')).toHaveLength(1)
  expect(input().value).toBe('看这张图')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.attach.remove', { name: '截图.png' }) }))
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '看这张图', undefined)
})

it('话筒：点了停止、最终文字回来前不能改也不能发；助手自己停下时界面收尾', async () => {
  const api = bridge()
  await open(api)
  type('首页')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  act(() => api.hearing!('加搜索'))
  let final!: (value: { text: string }) => void
  api.stopListening.mockImplementationOnce(() => new Promise(resolve => { final = resolve }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.stop') })) })
  expect(input().readOnly).toBe(true)
  expect(sendButton().disabled).toBe(true)
  await act(async () => { final({ text: '加搜索框' }) })
  expect(input().value).toBe('首页加搜索框')
  expect(input().readOnly).toBe(false)
  // 到五分钟助手自己停了：退出录音状态，最终文字从停止那一步取回。
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  api.stopListening.mockResolvedValueOnce({ text: '。' })
  await act(async () => { api.hearing!('', true) })
  expect(screen.getByRole('button', { name: t('dispatch.mic.start') })).toBeTruthy()
  expect(input().value).toBe('首页加搜索框。')
})
