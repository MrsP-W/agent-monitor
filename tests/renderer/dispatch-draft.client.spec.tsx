// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { lookOf, openAsks, permitOptions, type BoardItem, type DispatchBridge, type DispatchRun, type GroupChat, type GroupFile, type GroupInfo, type GroupMessage, type GroupThing } from '../../src/shared/dispatch.ts'
import { groupTasks, taskOwners, taskParts } from '../../src/shared/group-tasks.ts'
import type { PreviewBridge } from '../../src/shared/preview.ts'
import { CHAT_REFRESH_MS, DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { retargeted } from '../../src/renderer/workbench/monitor/draft-view.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

/** 群页面：一个群一份草稿，对象定住以后不随刷新改；回答、送出、收尾交错时不发错、不丢字。 */

const t: WorkbenchText = (key, params) => (zh as Record<string, string>)[key]!.replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime(), min = 60_000
let seq = 0
const msg = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, ago: number, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++seq}`, at: Date.now() - ago * min, from, kind, text, ...more })
const run = (id: string, more: Partial<DispatchRun> = {}): DispatchRun => ({ id, agent: 'codex', role: 'write', model: '', title: id, dir: '', session: '', state: 'running', startedAt: now - min, lastAt: now, steps: [], files: 0, ...more })
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: `/x/${key}`, busy: false, waiting: false, ...more })
const thing = (key: string, title: string, more: Partial<GroupThing> = {}, info: Partial<GroupInfo> = {}) => group(key, { name: '网店', thing: { parent: '网店', title, state: 'open', openedAt: now - 30 * min, ...more }, ...info })

/** 假的后台：消息按真的规则归到各件事，任务和归属跟真的一样带上。 */
function bridge(chats: Record<string, Partial<GroupChat>> = {}, more: GroupInfo[] = []) {
  const list = [group('网店'), ...more], store = new Map(list.map(item => [item.key, { key: item.key, messages: [], runs: [], outside: [], tasks: [], ...chats[item.key] } as GroupChat]))
  const api = {
    store, list, boardItems: [] as BoardItem[], saved: new Map<string, GroupFile>(),
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [...api.list] })),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [...api.boardItems] })),
    chat: vi.fn<DispatchBridge['chat']>(async key => {
      const chat = store.get(key)
      if (!chat) return null
      const messages = [...chat.messages], owners = taskOwners(messages, taskParts(messages), chat.runs)
      return { ...chat, messages, owners, tasks: groupTasks(messages, chat.runs, !!chat.claude, 20, owners) }
    }),
    say: vi.fn<DispatchBridge['say']>(async (key, text, answer, files, look, _named, task, id) => {
      const chat = store.get(key)!, ask = chat.messages.find(item => item.id === answer), only = ask ? lookOf(chat.messages, ask) : look === true
      if (answer !== undefined && !openAsks(chat.messages).has(answer)) return 'failed'
      chat.messages.push(msg('me', 'say', text, 0, { ...id !== undefined && { id }, ...answer !== undefined && { answer }, ...files && { files: files.map(id => api.saved.get(id)!) }, ...only && { look: true as const }, ...task !== undefined && { task } }))
      return 'ok'
    }),
    attach: vi.fn<DispatchBridge['attach']>(async (_key, file) => { const saved: GroupFile = { id: `f${api.saved.size + 1}`, name: file.name, kind: 'file', size: file.size }; api.saved.set(saved.id, saved); return saved }),
    discard: vi.fn<DispatchBridge['discard']>(async () => true),
    openThing: vi.fn<DispatchBridge['openThing']>(async (key, text) => {
      const made = `${key}#new${api.list.length}`
      api.list = [...api.list, thing(made, text.slice(0, 20), { state: 'preparing', openedAt: Date.now() }, { busy: true })]
      store.set(made, { key: made, messages: [], runs: [], outside: [], tasks: [] })
      return { state: 'ok', key: made }
    }),
    hearing: undefined as ((text: string, done?: boolean) => void) | undefined,
    listen: vi.fn<DispatchBridge['listen']>(async () => 'ok'), stopListening: vi.fn<DispatchBridge['stopListening']>(async () => ({ text: '' })),
    onHearing: vi.fn<DispatchBridge['onHearing']>(listener => { api.hearing = (text, done = false) => listener(text, done); return () => { api.hearing = undefined } }),
    preview: vi.fn<DispatchBridge['preview']>(async () => null), halt: vi.fn<DispatchBridge['halt']>(async () => true), dropThing: vi.fn<DispatchBridge['dropThing']>(async () => true),
    detail: vi.fn<DispatchBridge['detail']>(async id => ({ run: run(id, { state: 'done' }), task: '审一遍', report: '还有两处没改好。' })),
    changes: vi.fn<DispatchBridge['changes']>(async () => null), rules: vi.fn<DispatchBridge['rules']>(async () => []), roles: vi.fn<DispatchBridge['roles']>(async () => null),
    decisions: vi.fn<DispatchBridge['decisions']>(async () => ({ at: Date.now(), items: [] })), recap: vi.fn<DispatchBridge['recap']>(async () => null), effect: vi.fn<DispatchBridge['effect']>(async () => null),
    previews: { read: vi.fn<PreviewBridge['read']>(async () => ({ kind: 'web', state: 'failed', why: 'crash', detail: '端口被占用' }) as never), onChange: () => () => {}, start: vi.fn(async () => true), stop: vi.fn(async () => true), openFile: vi.fn(async () => true), capture: vi.fn(async () => null) } as unknown as PreviewBridge,
  }
  return api
}
type Api = ReturnType<typeof bridge>
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const draw = async (api: Api, sessions?: MonitorSession[]) => { const page = render(<DispatchPage bridge={api as unknown as DispatchBridge} initial={{ at: now, groups: api.list }} t={t} sessions={sessions} />); await settle(); return page }
const enter = async () => { fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(button => button.querySelector('strong')?.textContent === '网店')!); await settle() }
const open = async (api: Api, sessions?: MonitorSession[]) => { const page = await draw(api, sessions); await enter(); return page }
const input = () => screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement
const type = (text: string) => fireEvent.change(input(), { target: { value: text } })
const block = (title: string) => screen.getByRole('region', { name: title })
const blocks = () => [...document.querySelectorAll<HTMLElement>('[data-block]:not([data-bare])')].map(node => [node.dataset.look, node.querySelector('h3')!.textContent])
const row = (title: string) => screen.getAllByRole('button').find(button => /\b_old_/u.test(button.parentElement!.className) && button.querySelector('b')?.textContent === title)!
const picker = () => screen.getByRole('combobox', { name: t('dispatch.sayTo') }) as HTMLSelectElement
const aimed = () => picker().selectedOptions[0]!.textContent
const aim = (label: string) => fireEvent.change(picker(), { target: { value: [...picker().options].find(item => item.textContent === label)!.value } })
const sendButton = () => screen.getByRole('button', { name: /^发送/u }) as HTMLButtonElement
const send = () => act(async () => { fireEvent.click(sendButton()) })
const enterKey = () => act(async () => { fireEvent.keyDown(input(), { key: 'Enter' }) })
const later = <T,>() => { let done!: (value: T) => void; const wait = new Promise<T>(resolve => { done = resolve }); return { wait, done } }
const pick = (...files: File[]) => act(async () => { const box = document.querySelector<HTMLInputElement>('input[type="file"]')!; Object.defineProperty(box, 'files', { value: files, configurable: true }); fireEvent.change(box) })
const look = (on: boolean) => screen.getAllByRole('radio').find(item => item.getAttribute('data-look') === String(on))!
const tray = () => within(screen.queryByRole('list', { name: t('dispatch.attach.list') }) ?? document.createElement('ul')).queryAllByRole('listitem').map(item => item.querySelector('b')?.textContent)
const permit = (id: string, ago: number, detail: string) => msg('claude', 'ask', `想做 ${detail}`, ago, { id, options: [...permitOptions], permit: { tool: 'Bash', detail } })
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory(); seq = 0 })
afterEach(() => { cleanup(); vi.useRealTimers() })

/* ── 1 ── */
it('群里：两条授权排着队，点了第一条，它留在原位停用到读回来；补上来的第二条一小会儿内点不动，不会被连点放行', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '清理', 9), permit('p1', 5, 'rm a'), permit('p2', 4, 'rm b')] } })
  await open(api)
  const allow = () => screen.getAllByRole('button', { name: permitOptions[0] }) as HTMLButtonElement[]
  const wait = later<'ok'>()
  api.say.mockImplementationOnce(async (key, text, answer) => { await wait.wait; api.store.get(key)!.messages.push(msg('me', 'say', text, 0, { answer: answer! })); return 'ok' })
  act(() => { allow()[0]!.click(); allow()[0]!.click() })
  act(() => { allow()[0]!.click(); allow().at(-1)!.click() })
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['p1'])
  // 第一条还在原位。
  expect(document.querySelector('[data-msg="p1"]')).toBeTruthy()
  expect(allow().map(button => button.disabled)).toEqual([true, true])
  await act(async () => { wait.done('ok') })
  await settle()
  // 读回来了，第二条补到原位：马上再点也不算。
  expect(document.querySelector('[data-permit] [data-msg="p1"], section[data-msg="p1"]')).toBeNull()
  act(() => { allow()[0]!.click() })
  expect(api.say).toHaveBeenCalledTimes(1)
  await tick(1_000)
  await act(async () => { allow()[0]!.click() })
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['p1', 'p2'])
})
it('总看板：同一套，回执很快时补上来的下一条也不会被连点放行', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '清理', 9), permit('p1', 5, 'rm a'), permit('p2', 4, 'rm b')] } })
  const card = (id: string): BoardItem => ({ id: `b-${id}`, kind: 'ask', project: '网店', projectName: '网店', from: 'claude', text: `想做 ${id}`, at: now, source: { type: 'message', id }, options: [...permitOptions], permit: { tool: 'Bash', detail: id } }) as BoardItem
  api.boardItems = [card('p1'), card('p2')]
  await draw(api)
  const allow = () => screen.getAllByRole('button', { name: new RegExp(permitOptions[0], 'u') }) as HTMLButtonElement[]
  act(() => { allow()[0]!.click() })
  api.boardItems = [card('p2')]
  await settle(); await settle()
  act(() => { allow()[0]!.click() })
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['p1'])
  await tick(DISPATCH_REFRESH_MS + 1_000)
  await act(async () => { allow()[0]!.click() })
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['p1', 'p2'])
})

/* ── 2 ── */
it('新的一件第一句还没读回来时接着写：字和附件留着，不拿临时编号去发；读回来就接着那一件，展开的也还开着', async () => {
  const api = bridge()
  await open(api)
  const wait = later<'ok'>()
  api.say.mockImplementationOnce(async (key, text) => { await wait.wait; api.store.get(key)!.messages.push(msg('me', 'say', text, 0, { id: 'a', task: 'new' })); return 'ok' })
  type('开始做甲')
  await send()
  type('第二句')
  await pick(new File(['x'], '图.txt'))
  fireEvent.click(within(block('开始做甲')).getByRole('button', { name: /^看过程/u }))
  expect([...picker().options].filter(item => !item.disabled).map(item => item.value)).toEqual([''])
  await enterKey()
  expect(api.say).toHaveBeenCalledTimes(1)
  await act(async () => { wait.done('ok') })
  await settle()
  expect([input().value, tray(), aimed()]).toEqual(['第二句', ['图.txt'], '接着「开始做甲」'])
  expect(within(block('开始做甲')).getByRole('button', { name: /^看过程/u }).getAttribute('aria-expanded')).toBe('true')
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店', '第二句', undefined, ['f1'], false, undefined, 'a', expect.any(String))
})
it('同样的话早就说过：旧的那句不当成刚发的回执', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '检查一遍', 60, { id: 'old' }), msg('claude', 'summary', '没问题。', 50)] } })
  await open(api)
  const wait = later<'ok'>()
  api.say.mockImplementationOnce(() => wait.wait)
  type('检查一遍')
  await send()
  await act(async () => { wait.done('ok') })
  await tick(CHAT_REFRESH_MS)
  // 后台还没记下这一句：它仍旧单独一块，旧的那件也还在。
  expect(blocks()).toEqual([['running', '检查一遍']])
  expect(row('检查一遍')).toBeTruthy()
})

/* ── 3 ── */
it('甲发得慢，途中选了乙：甲的回执不动他新选的，接下来的话发给乙', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20)] } }, [thing('网店#乙', '乙')])
  await open(api)
  aim('接着「做甲」')
  const wait = later<'ok'>()
  api.say.mockImplementationOnce(() => wait.wait)
  type('给甲')
  await send()
  aim('接着「乙」')
  await act(async () => { wait.done('ok') })
  await settle()
  expect(aimed()).toBe('接着「乙」')
  type('给乙')
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店#乙', '给乙', undefined, undefined, false, undefined, api.store.get('网店#乙')!.messages[0]!.id, expect.any(String))
})
it('写给甲的只看不改草稿，甲合回了、只剩乙：不自动改投；字和权限留着，发送停用，重新选了才发', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做乙', 30, { id: 'two' })] }, '网店#甲': { messages: [msg('me', 'say', '甲', 20)] } }, [thing('网店#甲', '甲')])
  await open(api)
  aim('接着「甲」')
  fireEvent.click(look(true))
  type('改甲的文件')
  api.list = [api.list[0]!, thing('网店#甲', '甲', { state: 'merged', closedAt: now })]
  await tick(DISPATCH_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect([input().value, sendButton().disabled, look(true).getAttribute('aria-checked')]).toEqual(['改甲的文件', true, 'true'])
  expect(screen.getByRole('status').textContent).toContain(t('dispatch.sayTo.stale.gone', { title: '甲' }))
  aim('接着「做乙」')
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店', '改甲的文件', undefined, undefined, true, undefined, 'two', expect.any(String))
})

/* ── 4 ── */
it('正在回答第一题时冒出第二题：不换题、不换权限，先停住；他看过确认才发', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a', look: true }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' })] } })
  await open(api)
  type('可以')
  api.store.get('网店')!.messages.push(msg('me', 'say', '另外', 1, { id: 'go', task: 'a' }), msg('claude', 'ask', '第二题？', 0, { id: 'q2', origin: 'go' }))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain(t('dispatch.sayTo.stale.asked', { title: '做甲' }))
  expect(input().value).toBe('可以')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.sayTo.answer', { ask: '第二题？' }) }))
  await send()
  expect(api.say.mock.calls[0]![2]).toBe('q2')
})
it('起草时没有问题，发之前冒出一题：不当成它的回答；那一题被答掉了，也要他再看一眼', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] } })
  await open(api)
  type('再加一行')
  api.store.get('网店')!.messages.push(msg('claude', 'ask', '删掉旧的？', 0, { id: 'q' }))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  type('')
  type('可以')
  // 清空重打也不算看过新题：他点了改成回答，才算答它。
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.sayTo.answer', { ask: '删掉旧的？' }) }))
  api.store.get('网店')!.messages.push(msg('me', 'say', '删', 0, { answer: 'q' }))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain(t('dispatch.sayTo.stale.answered'))
})
it('写新的一件时定住在哪做：原来那件做完了要他确认，旁边一直写着在哪做', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] } })
  await open(api)
  aim(t('dispatch.sayTo.new'))
  type('做乙')
  expect(picker().parentElement!.textContent).toContain(t('dispatch.sayTo.apart'))
  api.store.get('网店')!.messages.push(msg('claude', 'summary', '甲好了。', 0))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect([api.say.mock.calls.length, api.openThing.mock.calls.length]).toEqual([0, 0])
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.sayTo.confirm') }))
  expect(picker().parentElement!.textContent).toContain(t('dispatch.sayTo.inPlace'))
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店', '做乙', undefined, undefined, false, undefined, 'new', expect.any(String))
})

/* ── 5 ── */
it('录音中、附件还在存时，卡片上的「接着说」和下拉一样不能点', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20)] } }, [thing('网店#乙', '乙')])
  await open(api)
  aim('接着「做甲」')
  const talk = () => within(block('乙')).getByRole('button', { name: t('dispatch.block.talk') }) as HTMLButtonElement
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  expect([talk().disabled, picker().disabled]).toEqual([true, true])
  act(() => { talk().click(); api.hearing!('改标题') })
  api.stopListening.mockResolvedValueOnce({ text: '改标题' })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.stop') })) })
  expect([aimed(), input().value, talk().disabled]).toEqual(['接着「做甲」', '改标题', false])
  const wait = later<GroupFile>()
  api.attach.mockImplementationOnce(() => wait.wait)
  await pick(new File(['x'], '图.txt'))
  expect([talk().disabled, picker().disabled]).toEqual([true, true])
  act(() => { talk().click() })
  api.saved.set('f9', { id: 'f9', name: '图.txt', kind: 'file', size: 1 })
  await act(async () => { wait.done(api.saved.get('f9')!) })
  expect([aimed(), tray(), talk().disabled]).toEqual(['接着「做甲」', ['图.txt'], false])
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店', '改标题', undefined, ['f9'], false, undefined, 'a', expect.any(String))
})
it('带着附件换到另一份副本：新的全部存好才删旧的；有一个没存上就保持原样并说一声', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20)] } }, [thing('网店#乙', '乙')])
  await open(api)
  aim('接着「做甲」')
  await pick(new File(['x'], '一.txt'), new File(['y'], '二.txt'))
  api.attach.mockImplementationOnce(async () => ({ id: 'n1', name: '一.txt', kind: 'file', size: 1 })).mockImplementationOnce(async () => 'failed')
  await act(async () => { aim('接着「乙」') })
  expect([aimed(), tray()]).toEqual(['接着「做甲」', ['一.txt', '二.txt']])
  expect(api.discard.mock.calls).toEqual([['网店#乙', 'n1']])
  expect(screen.getByRole('alert').textContent).toContain(t('dispatch.attach.moveFailed'))
  await act(async () => { aim('接着「乙」') })
  expect([aimed(), tray()]).toEqual(['接着「乙」', ['一.txt', '二.txt']])
  expect(api.discard.mock.calls.slice(1)).toEqual([['网店', 'f1'], ['网店', 'f2']])
  type('照这个')
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店#乙', '照这个', undefined, ['f3', 'f4'], false, undefined, api.store.get('网店#乙')!.messages[0]!.id, expect.any(String))
})

/* ── 6 ── */
const long = '把结算页改成一步完成，地址、支付、发票都放在同一页，还要能返回修改'
async function apart(api: Api) {
  aim(t('dispatch.sayTo.new'))
  await pick(new File(['x'], '需求.txt'))
  type(long)
  fireEvent.click(look(true))
  await send()
  await tick(DISPATCH_REFRESH_MS)
  expect(input().value).toBe('')
  return api.list.at(-1)!
}
it.each([['副本建好了但第一句没送到', 'open'], ['副本没建成', 'failed']] as const)('另开的事，%s：不再写着正在处理，原话和附件都在，离开再回来还能放回输入框重发', async (_name, state) => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] } })
  const page = await open(api), made = await apart(api)
  api.list = [...api.list.slice(0, -1), { ...made, busy: false, thing: { ...made.thing!, state } }]
  api.store.get(made.key)!.messages.push(msg('claude', 'failed', '第一句话没能送给 Claude Code。', 0))
  await tick(DISPATCH_REFRESH_MS + CHAT_REFRESH_MS)
  const box = () => block(made.thing!.title)
  expect(box().dataset.look).toBe('failed')
  expect(box().textContent).toContain(long)
  expect(box().textContent).toContain('需求.txt')
  page.unmount()
  await draw(api)
  if (!screen.queryByRole('textbox', { name: t('dispatch.say.label') })) await enter()
  expect(box().textContent).toContain(long)
  await act(async () => { fireEvent.click(within(box()).getByRole('button', { name: t('dispatch.unsent.back') })) })
  expect([input().value, tray(), look(true).getAttribute('aria-checked')]).toEqual([long, ['需求.txt'], 'true'])
  await send()
  // 副本还在就发给它；没建成的重新另开。附件按要去的那段对话重新存过。
  if (state === 'open') expect(api.say).toHaveBeenLastCalledWith(made.key, long, undefined, ['f2'], true, undefined, undefined, expect.any(String))
  else expect(api.openThing).toHaveBeenLastCalledWith('网店', long, ['f2'], true, undefined, expect.any(String))
  expect(api.attach.mock.calls.at(-1)![0]).toBe(state === 'open' ? made.key : '网店')
})
it('没发出去时输入框里已经写了别的：新写的不动，没发出去的单独留着，清空后能放回来', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20)] } }, [thing('网店#乙', '乙')])
  await open(api)
  aim('接着「做甲」')
  const wait = later<'failed'>()
  api.say.mockImplementationOnce(() => wait.wait)
  type('给甲的')
  await send()
  aim('接着「乙」')
  type('给乙的')
  await act(async () => { wait.done('failed') })
  expect([input().value, aimed()]).toEqual(['给乙的', '接着「乙」'])
  const back = () => screen.getByRole('button', { name: t('dispatch.unsent.back') }) as HTMLButtonElement
  expect(back().disabled).toBe(true)
  await send()
  await act(async () => { fireEvent.click(back()) })
  expect([input().value, aimed()]).toEqual(['给甲的', '接着「做甲」'])
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店', '给甲的', undefined, undefined, false, undefined, 'a', expect.any(String))
})

/* ── 7 ── */
it('从旧的那件点「看效果」「看改动」：意见和「让他们修」都发给那一件；从「更多」进去写明发给哪件', async () => {
  const api = bridge({ 网店: { repo: true, messages: [msg('me', 'say', '做甲', 300, { id: 'a' }), msg('claude', 'summary', '甲好了。', 290), msg('me', 'say', '做乙', 30, { id: 'b', task: 'new' })] } })
  await open(api)
  fireEvent.click(row('做甲'))
  await act(async () => { fireEvent.click(within(block('做甲')).getByRole('button', { name: t('dispatch.preview') })) })
  await settle()
  const footer = screen.getByRole('region', { name: t('dispatch.preview') }).textContent
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.preview.fix') })) })
  await settle()
  expect(api.say.mock.calls.at(-1)![6]).toBe('a')
  expect(footer).toContain(t('dispatch.panel.to', { title: '做甲' }))
  const more = async (name: string) => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.group.more') })); await act(async () => { fireEvent.click(within(screen.getByRole('button', { name: t('dispatch.group.more') }).parentElement!).getByRole('button', { name })) }); await settle() }
  api.store.get('网店')!.messages.push(msg('claude', 'summary', '修好了。', 0), msg('me', 'say', '接着乙', 0, { task: 'b' }))
  await tick(CHAT_REFRESH_MS)
  await more(t('dispatch.preview'))
  expect(screen.getByRole('region', { name: t('dispatch.preview') }).textContent).toContain(t('dispatch.panel.to', { title: '做乙' }))
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  await more(t('dispatch.changes'))
  expect(screen.getByRole('region', { name: t('dispatch.changes') })).toBeTruthy()
})

/* ── 建议 ── */
it('较早的失败仍摊开并计入群头；不同年份的同一天分开；结论只取最近一次要求之后的', async () => {
  const day = 1440
  const api = bridge({ 网店: { messages: [msg('me', 'say', '去年的', 400 * day, { id: 'y' }), msg('claude', 'summary', '好了。', 400 * day - 5), msg('me', 'say', '同月同日', 35 * day, { id: 'z' }), msg('claude', 'summary', '好了。', 35 * day - 5),
    msg('me', 'say', '坏掉的', 9 * day, { id: 'x', task: 'new' }), msg('codex', 'failed', '没跑成', 9 * day - 5),
    msg('me', 'say', '检查', 60, { id: 'c', task: 'new' }), msg('claude', 'summary', '已通过', 50), msg('me', 'say', '再查一次', 40, { task: 'c' }), msg('claude', 'report', '未通过', 30)] } })
  await open(api)
  expect(blocks()).toEqual([['failed', '坏掉的'], ['done', '检查']])
  expect(screen.getByRole('heading', { level: 2, name: '网店' }).nextElementSibling!.textContent).toContain('1 件出错')
  expect(block('检查').textContent).toContain('结论未通过')
  expect(block('检查').textContent).not.toContain('已通过')
  expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent).slice(-2)).toEqual(['11/12', '2025/11/12'])
})
it('跳到某件事：没有草稿就说给它，有草稿不动；同名的两件在选项里写时间', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '补测试', 300, { id: 'a' }), msg('codex', 'failed', '没跑成', 290, { id: 'bad' })] }, '网店#乙': { messages: [msg('me', 'say', '补测试', 20)], runs: [run('r')] } }, [thing('网店#乙', '补测试', {}, { busy: true })])
  api.boardItems = [{ id: 'b', kind: 'blocked', project: '网店', projectName: '网店', from: 'codex', text: '没跑成', at: now, source: { type: 'message', id: 'bad' } } as BoardItem]
  await draw(api)
  const jump = async () => { fireEvent.click(screen.getByRole('button', { name: /没跑成/u })); await settle(); await settle() }
  await jump()
  expect([...picker().options].map(item => item.textContent)).toEqual([t('dispatch.sayTo.new'), '接着「补测试」（10:00）', '接着「补测试」（14:30）'])
  expect(picker().value).toBe('a')
  picker().value = '网店#乙'; fireEvent.change(picker())
  type('写着')
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(button => button.textContent!.includes(t('dispatch.board')))!)
  await settle()
  await jump()
  expect([picker().value, input().value]).toEqual(['网店#乙', '写着'])
})
it('带派活编号的拍板能看细节；总看板的拍板也分成问题、选项和背景，原文一句不少', async () => {
  const text = '**现在上线吗？**\n**上线**：还有两处没改。\n**再改改**：晚一天。\n背景：审了两轮。', options = ['上线', '再改改']
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30), msg('codex', 'ask', text, 5, { id: 'q', run: 'review/1', options })] } })
  api.boardItems = [{ id: 'b', kind: 'ask', project: '网店', projectName: '网店', from: 'codex', text, at: now, source: { type: 'message', id: 'q' }, options } as BoardItem]
  await draw(api)
  const card = screen.getByRole('article')
  expect(within(card).getAllByRole('listitem').map(item => item.textContent)).toEqual(['上线推荐还有两处没改。选这个', '再改改晚一天。选这个'])
  fireEvent.click(within(card).getByRole('button', { name: /^看背景/u }))
  expect(card.textContent).toContain('审了两轮')
  await enter()
  fireEvent.click(within(block('做甲')).getByRole('button', { name: t('dispatch.detail') }))
  await settle()
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') }).textContent).toContain('还有两处没改好')
})
it('停下写清会停哪些：同一段对话里的两件一起停；等授权但还占着的副本能单独停', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('me', 'say', '做乙', 20, { id: 'b', task: 'new' })], runs: [run('r1', { startedAt: now - 25 * min }), run('r2', { startedAt: now - 10 * min })] }, '网店#丙': { messages: [msg('me', 'say', '丙', 9), permit('p', 1, 'rm a')] } },
    [thing('网店#丙', '丙', {}, { busy: true, waiting: true })])
  await open(api)
  fireEvent.click(within(block('做甲')).getByRole('button', { name: t('dispatch.block.haltMany', { n: 2 }) }))
  expect(screen.getByRole('alertdialog').textContent).toContain('停下「做乙」「做甲」？')
  fireEvent.click(within(block('丙')).getByRole('button', { name: t('dispatch.block.halt') }))
  await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.block.halt') })) })
  expect(api.halt.mock.calls).toEqual([['网店#丙']])
})
/** 同一段对话里先做甲、再做乙，都在跑。 */
const twoRunning = (more: GroupInfo[] = []) => bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('me', 'say', '做乙', 20, { id: 'b', task: 'new' })], runs: [run('r1', { startedAt: now - 25 * min }), run('r2', { startedAt: now - 10 * min })] } }, more)
const asking = () => screen.queryByRole('alertdialog')
it('停下的确认框开着时名单变了：做完的那件不再写，写的就是真要停的；一件都不剩就收起', async () => {
  const api = twoRunning()
  await open(api)
  fireEvent.click(within(block('做乙')).getByRole('button', { name: t('dispatch.block.haltMany', { n: 2 }) }))
  const chat = api.store.get('网店')!
  chat.runs.pop(); chat.messages.push(msg('claude', 'summary', '乙好了。', 0, { task: 'b' }))
  await tick(CHAT_REFRESH_MS)
  expect([asking()!.textContent!.includes('停下「做甲」？'), asking()!.textContent!.includes('做乙')]).toEqual([true, false])
  await act(async () => { fireEvent.click(within(asking()!).getByRole('button', { name: t('dispatch.block.halt') })) })
  expect(api.halt.mock.calls).toEqual([['网店']])
  cleanup(); resetDispatchMemory()
  const all = twoRunning()
  await open(all)
  fireEvent.click(within(block('做乙')).getByRole('button', { name: t('dispatch.block.haltMany', { n: 2 }) }))
  all.store.get('网店')!.runs.length = 0; all.store.get('网店')!.messages.push(msg('claude', 'summary', '都好了。', 0))
  await tick(CHAT_REFRESH_MS)
  expect(asking()).toBeNull()
})
it('「都停下」的确认框开着时又有一件开工：没点到的那件不写进名单，也不停它', async () => {
  const api = twoRunning([thing('网店#丙', '丙')])
  await open(api)
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.halt') }))
  api.store.get('网店#丙')!.messages.push(msg('me', 'say', '丙', 0, { id: 'c' })); api.store.get('网店#丙')!.runs.push(run('r3', { startedAt: Date.now() }))
  await tick(CHAT_REFRESH_MS)
  expect(blocks().map(item => item.join())).toContain('running,丙')
  expect([asking()!.textContent!.includes('「做甲」'), asking()!.textContent!.includes('「丙」')]).toEqual([true, false])
  await act(async () => { fireEvent.click(within(asking()!).getByRole('button', { name: t('dispatch.halt') })) })
  expect(api.halt.mock.calls).toEqual([['网店']])
})
it('正在看过程的那件移进历史时仍开着；不在最上面时来了要他处理的新事，给一个能点的跳转', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '好了。', 20)] } })
  const page = await open(api)
  fireEvent.click(within(block('做甲')).getByRole('button', { name: /^看过程/u }))
  api.store.get('网店')!.messages.push(msg('me', 'say', '做乙', 0, { id: 'b', task: 'new' }))
  await tick(CHAT_REFRESH_MS)
  expect(row('做甲').getAttribute('aria-expanded')).toBe('true')
  const jump = () => screen.queryByRole('button', { name: t('dispatch.group.jump') })
  const stream = page.container.querySelector<HTMLElement>('[class*=stream]')!
  let top = 400
  Object.defineProperty(stream, 'scrollTop', { get: () => top, set: value => { top = value }, configurable: true })
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return (this as HTMLElement).dataset.msg === 'q' ? new DOMRect(0, -300, 500, 100) : new DOMRect(0, 0, 500, 400) })
  try {
    fireEvent.scroll(stream)
    expect(jump()).toBeNull()
    api.store.get('网店')!.messages.push(msg('claude', 'ask', '留哪一版？', 0, { id: 'q', options: ['新版', '旧版'] }))
    await tick(CHAT_REFRESH_MS)
    fireEvent.click(jump()!)
    await settle()
    expect((document.activeElement as HTMLElement).dataset.msg).toBe('q')
    expect(jump()).toBeNull()
  } finally { rect.mockRestore() }
})
it('别的对话在副本文件夹里动手也提醒，同一段只算一次', async () => {
  const api = bridge({}, [thing('网店#乙', '乙')])
  const session = (id: string, cwd: string) => ({ id, agent: 'codex', surface: 'cli', title: id, cwd, startedAt: now, activityAt: now, status: 'running' }) as unknown as MonitorSession
  await open(api, [session('codex:1', '/x/网店#乙'), session('codex:2', '/x/网店/src')])
  expect(screen.getAllByRole('note')[0]!.textContent).toContain(t('dispatch.rival.many', { n: 2 }))
})

/* ── 第二轮审查 ── */
const twoFiles = () => bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] } }, [thing('网店#乙', '乙')])
it.each(['下拉', '接着说'])('带着附件换对象（%s）：转存期间「只看不改」、@、录音和打字都停用，鼠标键盘都切不动；转存完按画面上选着的发', async way => {
  const api = twoFiles()
  await open(api)
  aim('接着「做甲」')
  fireEvent.click(look(true))
  await pick(new File(['x'], '图.txt'))
  const wait = later<GroupFile>()
  api.attach.mockImplementationOnce(() => wait.wait)
  await act(async () => { if (way === '下拉') aim('接着「乙」'); else within(block('乙')).getByRole<HTMLButtonElement>('button', { name: t('dispatch.block.talk') }).click() })
  const shut = () => [look(true), look(false), screen.getByRole('button', { name: t('dispatch.mention') }), screen.getByRole('button', { name: t('dispatch.mic.start') }), picker()].map(item => (item as HTMLButtonElement).disabled)
  expect([shut(), input().readOnly]).toEqual([[true, true, true, true, true], true])
  fireEvent.click(look(false))
  fireEvent.keyDown(look(true), { key: 'ArrowLeft' })
  expect(look(true).getAttribute('aria-checked')).toBe('true')
  api.saved.set('n1', { id: 'n1', name: '图.txt', kind: 'file', size: 1 })
  await act(async () => { wait.done(api.saved.get('n1')!) })
  expect([shut(), input().readOnly, aimed()]).toEqual([[false, false, false, false, false], false, '接着「乙」'])
  fireEvent.click(look(false)); fireEvent.click(look(true))
  await send()
  expect(api.say.mock.calls[0]!.slice(0, 5)).toEqual(['网店#乙', '', undefined, ['n1'], true])
})
it('转存附件期间草稿里的权限变了：完成时照草稿当时的来，不用旧的盖回去', () => {
  const aim = { id: 'y', key: 'y', look: false, seen: [] }, file = { local: 'l', name: '图', size: 1, image: false, raw: new File([], '图'), owner: 'y' }
  expect(retargeted({ text: '字', files: [], moving: true, look: true, aim: { id: 'a', key: 'k', look: true, seen: [] } }, aim, [file])).toEqual({ text: '字', files: [file], moving: false, look: true, aim: { ...aim, look: true } })
  expect(retargeted({ text: '字', files: [], moving: true }, aim, [file]).aim).toEqual(aim)
})

it('另开的事：说话定住起草时那段最近的一件；没看到的新题不会被这句话答掉', async () => {
  const api = twoFiles()
  await open(api)
  aim('接着「乙」')
  type('可以')
  // 新题已经在后台，页面还没读到。
  api.store.get('网店#乙')!.messages.push(msg('claude', 'ask', '删掉旧数据？', 0, { id: 'q2' }))
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店#乙', '可以', undefined, undefined, false, undefined, 'y', expect.any(String))
  expect(openAsks(api.store.get('网店#乙')!.messages).has('q2')).toBe(true)
})
it('另开的事里有题要答：题号和它所在的那一件一起带上；发之前又来一题，先停住等他确认', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' }), msg('claude', 'ask', '第一题？', 10, { id: 'q1' }), msg('me', 'say', '另一件', 5, { id: 'z', task: 'new' })] } }, [thing('网店#乙', '乙')])
  await open(api)
  aim('接着「乙」')
  type('可以')
  api.store.get('网店#乙')!.messages.push(msg('claude', 'ask', '第二题？', 0, { id: 'q2', origin: 'z' }))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain(t('dispatch.sayTo.stale.asked', { title: '乙' }))
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.sayTo.answer', { ask: '第二题？' }) }))
  await send()
  expect([api.say.mock.calls[0]![2], api.say.mock.calls[0]![6]]).toEqual(['q2', 'z'])
})
it('另开的事还没有任何事时照旧不带编号；从它的「看效果」发的也带上最近一件', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] }, '网店#丙': {} }, [thing('网店#乙', '乙'), thing('网店#丙', '丙')])
  await open(api)
  aim('接着「丙」')
  type('开始')
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店#丙', '开始', undefined, undefined, false, undefined, undefined, expect.any(String))
  await act(async () => { fireEvent.click(within(block('乙')).getByRole('button', { name: t('dispatch.preview') })) })
  await settle()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.preview.fix') })) })
  await settle()
  expect([api.say.mock.calls.at(-1)![0], api.say.mock.calls.at(-1)![6]]).toEqual(['网店#乙', 'y'])
})

it('不要了没建成的那件：没送到的原话和附件移到说话框上面，还能放回去重发', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] } })
  await open(api)
  const made = await apart(api)
  api.list = [...api.list.slice(0, -1), { ...made, busy: false, thing: { ...made.thing!, state: 'failed' } }]
  await tick(DISPATCH_REFRESH_MS + CHAT_REFRESH_MS)
  fireEvent.click(within(block(made.thing!.title)).getByRole('button', { name: t('dispatch.thing.dropLabel', { title: made.thing!.title }) }))
  await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.thing.dropYes') })) })
  const box = screen.getByRole('group', { name: t('dispatch.unsent.title') })
  expect(box.closest('[data-block]')).toBeNull()
  expect(box.textContent).toContain(long); expect(box.textContent).toContain('需求.txt')
  await act(async () => { fireEvent.click(within(box).getByRole('button', { name: t('dispatch.unsent.back') })) })
  expect([input().value, tray(), aimed(), look(true).getAttribute('aria-checked')]).toEqual([long, ['需求.txt'], t('dispatch.sayTo.new'), 'true'])
  await send()
  expect(api.openThing).toHaveBeenCalledTimes(2)
})
it.each([['存好了', true], ['没存上', false]] as const)('放回输入框要重新存附件：存的时候锁住输入；%s，期间写下的字都还在', async (_name, ok) => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] } })
  await open(api)
  const made = await apart(api)
  api.list = [...api.list.slice(0, -1), { ...made, busy: false, thing: { ...made.thing!, state: 'failed' } }]
  await tick(DISPATCH_REFRESH_MS + CHAT_REFRESH_MS)
  const wait = later<GroupFile | 'failed'>()
  api.attach.mockImplementationOnce(() => wait.wait)
  const back = () => screen.queryByRole('button', { name: t('dispatch.unsent.back') }) as HTMLButtonElement | null
  await act(async () => { fireEvent.click(back()!) })
  expect([input().readOnly, sendButton().disabled, picker().disabled]).toEqual([true, true, true])
  type('新写的')
  await act(async () => { wait.done(ok ? { id: 'n1', name: '需求.txt', kind: 'file', size: 1 } : 'failed') })
  expect(input().readOnly).toBe(false)
  expect(input().value).toContain('新写的')
  if (ok) { expect(input().value).toContain(long); expect([tray(), back()]).toEqual([['需求.txt'], null]) }
  else { expect([input().value, tray(), back() !== null]).toEqual(['新写的', [], true]); expect(screen.getByRole('alert').textContent).toBe(t('dispatch.unsent.failed')) }
})
it('没送到的话原来说给另开的一件，那件已经收尾：放回来时附件存到群里，要他重新选对象', async () => {
  const api = twoFiles()
  await open(api)
  aim('接着「乙」')
  await pick(new File(['x'], '图.txt'))
  const wait = later<'failed'>()
  api.say.mockImplementationOnce(() => wait.wait)
  await send()
  type('别的')
  await act(async () => { wait.done('failed') })
  api.list = [api.list[0]!, thing('网店#乙', '乙', { state: 'merged', closedAt: now })]
  await tick(DISPATCH_REFRESH_MS)
  type('')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.unsent.back') })) })
  expect([api.attach.mock.calls.at(-1)![0], tray(), sendButton().disabled]).toEqual(['网店', ['图.txt'], true])
  expect(document.body.textContent).toContain(t('dispatch.sayTo.stale.gone', { title: '乙' }))
})

const permitCard = (id: string, project = '网店'): BoardItem => ({ id: `b-${project}-${id}`, kind: 'ask', project, projectName: project, from: 'claude', text: `想做 ${id}`, at: now, source: { type: 'message', id }, options: [...permitOptions], permit: { tool: 'Bash', detail: id } }) as BoardItem
const toBoard = async () => { fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(button => button.textContent!.includes(t('dispatch.board')))!); await settle() }
const allows = () => screen.getAllByRole('button', { name: new RegExp(permitOptions[0], 'u') }) as HTMLButtonElement[]
it('在群里看过再回总看板允许第一条：总看板刷新后第二条就能点，不拿停在旧处的群聊天判断', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '清理', 9), permit('p1', 5, 'rm a'), permit('p2', 4, 'rm b')] } })
  api.boardItems = [permitCard('p1'), permitCard('p2')]
  await open(api); await toBoard()
  await act(async () => { allows()[0]!.click() })
  api.boardItems = [permitCard('p2')]
  await tick(DISPATCH_REFRESH_MS)
  await tick(1_000)
  expect(allows().map(button => button.disabled)).toEqual([false])
  await act(async () => { allows()[0]!.click() })
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['p1', 'p2'])
})
it('总看板：发送之前就在路上的那次读取不算读回来；别的群有同号的题也不挡', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '清理', 9), permit('p1', 5, 'rm a')] }, 乙店: { messages: [msg('me', 'say', '清理', 9), permit('p1', 5, 'rm b')] } }, [group('乙店')])
  api.boardItems = [permitCard('p1'), permitCard('p1', '乙店')]
  await draw(api)
  const button = (project: string) => screen.getByRole('button', { name: t('dispatch.board.answer', { project, option: permitOptions[0] }) }) as HTMLButtonElement
  const old = later<void>(), next = later<void>(), rest = async () => ({ at: Date.now(), items: [permitCard('p1', '乙店')] })
  api.board.mockImplementationOnce(async () => { await old.wait; return rest() }).mockImplementationOnce(async () => { await next.wait; return rest() })
  await tick(DISPATCH_REFRESH_MS)
  await act(async () => { button('网店').click() })
  await act(async () => { old.done() })
  await tick(1_000)
  expect(button('乙店').disabled).toBe(true)
  await act(async () => { next.done() })
  await tick(1_000)
  expect(button('乙店').disabled).toBe(false)
})
it('刚在群里说完话就回总看板：总看板刷新过就能回答这个群的题，不用再进一次群', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '清理', 9, { id: 'a' })] } })
  await open(api)
  const wait = later<'ok'>()
  api.say.mockImplementationOnce(() => wait.wait)
  type('再快点')
  await send()
  api.boardItems = [permitCard('p1')]
  await toBoard()
  await tick(DISPATCH_REFRESH_MS)
  expect(allows()[0]!.disabled).toBe(true)
  await act(async () => { wait.done('ok') })
  await tick(DISPATCH_REFRESH_MS)
  expect(allows()[0]!.disabled).toBe(false)
  await act(async () => { allows()[0]!.click() })
  expect(api.say.mock.calls.at(-1)!.slice(0, 3)).toEqual(['网店', permitOptions[0], 'p1'])
})
it('从一件事的「看效果」发出去、等结果时进了另一件：不把那一件的发送对象改掉', async () => {
  const api = bridge({ 网店: { repo: true, messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 1)] } })
  await open(api)
  const menu = screen.getByRole('button', { name: t('dispatch.group.more') })
  fireEvent.click(menu)
  await act(async () => { fireEvent.click(within(menu.parentElement!).getByRole('button', { name: t('dispatch.preview') })) })
  await settle()
  const wait = later<'ok'>()
  api.say.mockImplementationOnce(() => wait.wait)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.preview.fix') })) })
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  if (screen.queryByRole('region', { name: '做甲' }) === null) fireEvent.click(row('做甲'))
  await act(async () => { fireEvent.click(within(block('做甲')).getByRole('button', { name: t('dispatch.preview') })) })
  await act(async () => { wait.done('ok') })
  await settle()
  expect(screen.getByRole('region', { name: t('dispatch.preview') }).textContent).toContain(t('dispatch.panel.to', { title: '做甲' }))
})
it('另开的事起草时对话还没取到：发的时候已经取到了，也带上最近一件', async () => {
  const api = twoFiles(), wait = later<void>(), read = api.chat.getMockImplementation()!
  api.chat.mockImplementation(async key => { if (key === '网店#乙') await wait.wait; return read(key) })
  await open(api)
  aim('接着「乙」')
  type('可以')
  await act(async () => { wait.done() })
  await settle()
  await send()
  expect(api.say).toHaveBeenLastCalledWith('网店#乙', '可以', undefined, undefined, false, undefined, 'y', expect.any(String))
})
