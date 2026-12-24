// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Criterion } from '../../src/shared/acceptance.ts'
import type { ChangesSnapshot } from '../../src/shared/changes.ts'
import { lookOf, openAsks, permitOptions, type BoardItem, type DispatchBridge, type DispatchRun, type GroupChat, type GroupFile, type GroupInfo, type GroupMessage, type GroupThing } from '../../src/shared/dispatch.ts'
import { groupTasks, taskOwners, taskParts } from '../../src/shared/group-tasks.ts'
import type { PreviewBridge } from '../../src/shared/preview.ts'
import { CHAT_REFRESH_MS, DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { asksProgress } from '../../src/renderer/workbench/monitor/things-view.ts'
import { aimNew, checkSend, markIn, markOf, ownOf, quoteInto, retext, EMPTY_DRAFT } from '../../src/renderer/workbench/monitor/draft-view.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

/** 发话的五样：说给谁、哪件事、答哪题、权限、谁亲手写的。每个入口发出去的都要对，情况变了先让他看。 */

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
    accepts: {} as Record<string, Criterion[]>, store, list, boardItems: [] as BoardItem[], saved: new Map<string, GroupFile>(),
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [...api.list] })),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [...api.boardItems] })),
    chat: vi.fn<DispatchBridge['chat']>(async key => {
      const chat = store.get(key)
      if (!chat) return null
      const messages = [...chat.messages], owners = taskOwners(messages, taskParts(messages), chat.runs)
      return { ...chat, messages, owners, tasks: groupTasks(messages, chat.runs, !!chat.claude, 20, owners).map(task => api.accepts[task.id] ? { ...task, acceptance: { items: api.accepts[task.id]!, doer: ['codex' as const] } } : task) }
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
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory(); seq = 0 })
afterEach(() => { cleanup(); vi.useRealTimers() })


const unmet = (id: string, text = `${id}的标准`, why = '金额不对'): Criterion => ({ id, text, state: 'unmet', why, proof: [{ kind: 'seen', by: 'me', at: now, text: '看过' }] })
const listOf = (task: string) => [...document.querySelectorAll<HTMLElement>('[data-accept]')].find(node => node.dataset.accept === task)!
const click = (box: HTMLElement, name: string | RegExp) => act(async () => { fireEvent.click(within(box).getByRole('button', { name })) })
const said = (api: Api, n = 0) => { const call = api.say.mock.calls[n]!; return { key: call[0], text: call[1], ask: call[2], look: call[4], named: call[5], task: call[6] } }
const status = () => document.querySelector('[data-wait][role=status]')?.textContent ?? ''
const more = async (name: string) => { const button = screen.getByRole('button', { name: t('dispatch.group.more') }); if (button.getAttribute('aria-expanded') === 'false') fireEvent.click(button); await act(async () => { fireEvent.click(within(button.parentElement!).getByRole('button', { name })) }); await settle() }
/** 副本里先做甲、再做乙，乙正在问颜色。 */
const pair = (ask = true) => [msg('me', 'say', '甲', 90, { id: '甲' }), msg('claude', 'plan', '甲的分工', 89, { id: '甲分工', goal: '甲', tasks: [{ from: 'codex', text: '改甲' }] }), msg('claude', 'summary', '甲好了', 80), msg('me', 'say', '乙', 60, { id: '乙', task: 'new' }),
  msg('claude', 'plan', '乙的分工', 59, { id: '乙分工', goal: '乙', tasks: [{ from: 'codex', text: '改乙' }] }), ...ask ? [msg('claude', 'ask', '用红的还是蓝的？', 5, { id: '问', options: ['红', '蓝'] })] : []]

/* ── 挡上线 1：副本没读到 ── */
it('副本的对话还没读到：能起草，按钮和回车都发不出去，写明在等什么；读到有没见过的题，先看过、写明会回答哪一题才发', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' }), msg('claude', 'ask', '删掉旧数据？', 10, { id: 'q' })] } }, [thing('网店#乙', '乙')]), wait = later<void>(), read = api.chat.getMockImplementation()!
  api.chat.mockImplementation(async key => { if (key === '网店#乙') await wait.wait; return read(key) })
  await open(api)
  aim('接着「乙」'); type('可以')
  await enterKey()
  expect([input().value, sendButton().disabled, api.say.mock.calls.length]).toEqual(['可以', true, 0])
  expect(status()).toContain(t('dispatch.sayTo.reading', { title: '乙' }))
  await act(async () => { wait.done() }); await settle()
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(status()).toContain(t('dispatch.sayTo.stale.asked', { title: '乙' }))
  expect(status()).not.toContain(t('dispatch.sayTo.reading', { title: '乙' }))
  expect(screen.queryByRole('button', { name: t('dispatch.sayTo.confirm') })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.sayTo.answer', { ask: '删掉旧数据？' }) }))
  await send()
  expect(said(api)).toMatchObject({ key: '网店#乙', ask: 'q', task: 'y' })
})
it('副本的对话读取失败：一直不发，写明读不到；读到了没有新题就带着最近一件发', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] } }, [thing('网店#乙', '乙')]), read = api.chat.getMockImplementation()!
  let bad = true
  api.chat.mockImplementation(async key => { if (key === '网店#乙' && bad) throw new Error('读不到'); return read(key) })
  await open(api)
  aim('接着「乙」'); type('可以')
  await enterKey(); await tick(CHAT_REFRESH_MS); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(status()).toContain(t('dispatch.sayTo.unread', { title: '乙' }))
  bad = false
  await tick(CHAT_REFRESH_MS)
  await send()
  expect(said(api)).toMatchObject({ key: '网店#乙', ask: undefined, task: 'y' })
})
it('原来那段对话读不到时，副本里来了新题照样先拦住', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] } }, [thing('网店#乙', '乙')]), read = api.chat.getMockImplementation()!
  api.chat.mockImplementation(async key => key === '网店' ? null : read(key))
  await open(api)
  aim('接着「乙」'); type('可以')
  api.store.get('网店#乙')!.messages.push(msg('claude', 'ask', '删掉旧数据？', 0, { id: 'q' }))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(status()).toContain(t('dispatch.sayTo.stale.asked', { title: '乙' }))
})
it('发送前最后一道：没有编号又没读到过、或有没看过的题，就定不出发给哪件；读到过、确实一件都没有的才不带编号', () => {
  const aim = { id: '副本', key: '副本', look: false, seen: [] }, chat = (messages: GroupMessage[], tasks: GroupChat['tasks'] = []): GroupChat => ({ key: '副本', messages, runs: [], outside: [], tasks })
  const ask = msg('claude', 'ask', '删？', 1, { id: 'q' }), empty = chat([])
  expect(markOf(aim, undefined)).toBeUndefined()
  expect(markOf(aim, chat([ask]))).toBeUndefined()
  expect(markOf({ ...aim, unread: true, task: 'x' }, chat([ask]))).toBeUndefined()
  expect(markOf(aim, empty)).toEqual({ empty })
  expect(markIn(chat([], groupTasks([msg('me', 'say', '乙', 1, { id: 'y' })], [], false)))).toEqual({ task: 'y' })
})

/* ── 挡上线 2：从「更多」进去 ── */
const place = { id: '/x/网店', main: true, folder: '网店', branch: 'main', stamp: 's1', files: ['a.ts', 'b.ts'].map(path => ({ path, kind: 'edited', added: 1, removed: 0 })), commits: [] }
const inChanges = () => screen.getByRole('region', { name: t('dispatch.changes') })
const jot = async (text: string) => {
  fireEvent.click(within(inChanges()).getByRole('button', { name: t('dispatch.changes.note.file') }))
  fireEvent.change(within(inChanges()).getByRole('textbox', { name: t('dispatch.changes.note.label') }), { target: { value: text } })
  await click(inChanges(), t('dispatch.changes.note.save'))
}
const changing = (messages: GroupMessage[]) => { const api = bridge({ 网店: { repo: true, messages } }); api.changes.mockImplementation(async () => ({ at: Date.now(), places: [place] }) as unknown as ChangesSnapshot); return Object.assign(api, { changeText: vi.fn(async () => ({ hunks: [[{ kind: 'same', text: '一行', was: 1, now: 1 }]] })) }) }
const leave = async () => { fireEvent.keyDown(document, { key: 'Escape' }); await settle() }
it('「看改动」从「更多」进去：意见记在那时的那件上，和从块进去是同一份；换了事不带走，另有入口看到、发出或删掉', async () => {
  const api = changing([msg('me', 'say', '做甲', 30, { id: 'a' })])
  await open(api)
  await more(t('dispatch.changes')); await jot('甲：改名'); await leave()
  const count = (title: string) => within(block(title)).queryByRole('img', { name: t('dispatch.changes.pending', { n: 1 }) })
  expect(count('做甲')).toBeTruthy()
  api.store.get('网店')!.messages.push(msg('claude', 'summary', '甲好了。', 0), msg('me', 'say', '做乙', 0, { id: 'b', task: 'new' }))
  await tick(CHAT_REFRESH_MS)
  expect(count('做乙')).toBeNull()
  await more(t('dispatch.changes'))
  expect(inChanges().textContent).not.toContain('甲：改名')
  await jot('乙：补测试')
  expect(inChanges().textContent).toContain(t('dispatch.panel.to', { title: '做乙' }))
  await click(inChanges(), t('dispatch.changes.send')); await settle()
  expect(said(api)).toMatchObject({ task: 'b', ask: undefined, named: '乙：补测试' })
  expect(said(api).text).not.toContain('甲：改名')
  // 甲早就收起了：从「更多」里也能到它那一份。
  await more(t('dispatch.changes'))
  await click(inChanges(), t('dispatch.panel.other', { title: '做甲', n: 1 }))
  expect(inChanges().textContent).toContain(t('dispatch.panel.to', { title: '做甲' }))
  await click(inChanges(), t('dispatch.changes.send')); await settle()
  expect(said(api, 1)).toMatchObject({ task: 'a', named: '甲：改名' })
})
it('都做完了从「更多」记的意见是给新的一件：发出去成立后，剩下的跟着那件走，不带进再下一件', async () => {
  const api = changing([msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 20)])
  await open(api)
  await more(t('dispatch.changes')); await jot('先改名')
  const wait = later<void>(), say = api.say.getMockImplementation()!
  api.say.mockImplementationOnce(async (...args) => { await wait.wait; return say(...args) })
  await click(inChanges(), t('dispatch.changes.send'))
  // 等结果时又写了一条。
  fireEvent.click(within(inChanges()).getAllByRole('button').find(button => button.title === 'b.ts')!); await settle(); await jot('再补测试')
  await leave()
  await act(async () => { wait.done() }); await settle(); await tick(CHAT_REFRESH_MS)
  expect(said(api).task).toBe('new')
  const made = api.store.get('网店')!.messages.at(-1)!
  await more(t('dispatch.changes'))
  await click(inChanges(), t('dispatch.changes.send')); await settle()
  expect(said(api, 1).task).toBe(made.id)
})
it('「看效果」从「更多」进去也一样；原来那段对话还没读到时先不进，免得定错发给哪件', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] } }), wait = later<void>(), read = api.chat.getMockImplementation()!
  api.list[0] = { ...api.list[0]!, last: msg('claude', 'say', '在做', 1) }
  api.chat.mockImplementation(async key => { await wait.wait; return read(key) })
  await open(api)
  await more(t('dispatch.preview'))
  expect(screen.queryByRole('region', { name: t('dispatch.preview') })).toBeNull()
  await act(async () => { wait.done() }); await settle()
  await more(t('dispatch.preview'))
  expect(screen.getByRole('region', { name: t('dispatch.preview') }).textContent).toContain(t('dispatch.panel.to', { title: '做甲' }))
})

/* ── 挡上线 3、4：清单意见 ── */
it('同一份副本里两件各有清单：正在回答乙的题时，点甲的「让他们改」不接在后面，草稿、对象、题号都不动', async () => {
  const api = bridge({ '网店#1': { messages: pair() } }, [thing('网店#1', '副本')])
  api.accepts = { 甲: [unmet('旧')], 乙: [unmet('新')] }
  await open(api)
  type('蓝的吧')
  fireEvent.click(within(block('副本')).getByRole('button', { expanded: false, name: /^甲/u }))
  for (const task of ['甲', '乙']) {
    await click(listOf(task), t('dispatch.accept.fix'))
    expect(input().value).toBe('蓝的吧')
    expect(screen.getByText(t('dispatch.accept.hold'))).toBeTruthy()
  }
  await send()
  expect(said(api)).toEqual({ key: '网店#1', text: '蓝的吧', ask: '问', look: false, named: undefined, task: '乙' })
})
it('同一份副本里甲的意见写着时，点乙的「让他们改」也不混；同一件的才接在后面', async () => {
  const api = bridge({ '网店#1': { messages: pair() } }, [thing('网店#1', '副本')])
  api.accepts = { 甲: [unmet('旧一'), unmet('旧二')], 乙: [unmet('新')] }
  await open(api)
  fireEvent.click(within(block('副本')).getByRole('button', { expanded: false, name: /^甲/u }))
  const fixes = () => within(listOf('甲')).getAllByRole('button', { name: t('dispatch.accept.fix') })
  await act(async () => { fireEvent.click(fixes()[0]!) })
  const one = input().value
  await click(listOf('乙'), t('dispatch.accept.fix'))
  expect(input().value).toBe(one)
  await act(async () => { fireEvent.click(fixes()[1]!) })
  expect(input().value.split('\n')).toHaveLength(2)
  await send()
  expect(said(api)).toMatchObject({ ask: undefined, task: '甲' })
})
it.each(['群里', '副本'])('%s：清单意见写好后来了新题，点「知道了」仍是意见：不带题号、不换任务，那一题还等着；点「接着说」也不变成回答', async where => {
  const key = where === '群里' ? '网店' : '网店#1'
  const api = bridge({ [key]: { messages: pair(false) } }, where === '群里' ? [] : [thing('网店#1', '副本')])
  api.accepts = { 甲: [unmet('旧')], 乙: [unmet('新')] }
  await open(api)
  const id = where === '群里' ? '乙' : '甲'
  if (where === '副本') fireEvent.click(within(block('副本')).getByRole('button', { expanded: false, name: /^甲/u }))
  await click(listOf(id), t('dispatch.accept.fix'))
  api.store.get(key)!.messages.push(msg('claude', 'ask', '删掉旧的？', 0, { id: '新题' }))
  await tick(CHAT_REFRESH_MS)
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  await click(block(where === '群里' ? '乙' : '副本'), t('dispatch.block.talk'))
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.sayTo.confirm') }))
  expect(document.body.textContent).toContain(t('dispatch.sayTo.aside'))
  await send()
  expect(said(api)).toMatchObject({ key, ask: undefined, task: id })
  expect(openAsks(api.store.get(key)!.messages).has('新题')).toBe(true)
})
it('清单意见换说给正在问问题的另一件，也不算回答；清空重写才恢复成普通的话', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '甲', 90, { id: '甲' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' }), msg('claude', 'ask', '第一题？', 10, { id: 'q' })] } }, [thing('网店#乙', '乙')])
  api.accepts = { 甲: [unmet('旧')] }
  await open(api)
  await click(listOf('甲'), t('dispatch.accept.fix'))
  aim('接着「乙」')
  await send()
  expect(said(api)).toMatchObject({ key: '网店#乙', ask: undefined, task: 'y' })
  await settle()
  aim('接着「甲」'); await click(listOf('甲'), t('dispatch.accept.fix'))
  type(''); aim('接着「乙」'); type('可以')
  await send()
  expect(said(api, 1)).toMatchObject({ key: '网店#乙', ask: 'q', named: undefined })
})

/* ── 建议 ── */
it('手打的回答也一次只回一题：上一题送到以前，按钮和回车都发不出第二个回答；送到后能接着回', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1', options: ['好'] }), msg('claude', 'ask', '第二题？', 10, { id: 'q2', options: ['行'] })] } })
  await open(api)
  const wait = later<void>(), say = api.say.getMockImplementation()!
  api.say.mockImplementationOnce(async (...args) => { await wait.wait; return say(...args) })
  type('第一句'); await send()
  type('第二句'); await enterKey()
  expect([api.say.mock.calls.map(call => call[2]), input().value, sendButton().disabled]).toEqual([['q2'], '第二句', true])
  expect(status()).toContain(t('dispatch.sayTo.answerWait'))
  expect((screen.getAllByRole('button', { name: /选「/u }) as HTMLButtonElement[]).every(button => button.disabled)).toBe(true)
  await act(async () => { wait.done() }); await settle(); await tick(1_000)
  await send()
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['q2', 'q1'])
})
it('手打的回答没送出去：放开限制，能再发', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' })] } })
  await open(api)
  api.say.mockImplementationOnce(async () => 'failed')
  type('好'); await send(); await send()
  expect(api.say.mock.calls.map(call => call[2])).toEqual(['q1', 'q1'])
})
it('副本的「看过程」：清单只跟着它自己那件的分工；只有旧的那件列过标准时，收着并写明是哪件', async () => {
  const api = bridge({ '网店#1': { messages: pair() } }, [thing('网店#1', '副本')])
  api.accepts = { 甲: [unmet('旧')] }
  await open(api)
  const box = block('副本')
  expect(listOf('甲')).toBeUndefined()
  expect(within(box).getByRole('button', { expanded: false, name: /^甲/u })).toBeTruthy()
  fireEvent.click(within(box).getByRole('button', { name: /^看过程/u }))
  const plan = (id: string) => box.querySelector<HTMLElement>(`[data-msg="${id}"]`)!.textContent
  expect(plan('乙分工')).not.toContain(t('dispatch.accept.title'))
  expect(plan('甲分工')).toContain('旧的标准')
})
it('直接问进度：没选「新的一件」就问最近那件，不开新任务，也不占用它在问的题；自己选了新的一件照旧', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 20)] } })
  await open(api)
  type('进度怎么样了？')
  expect(aimed()).toBe('接着「做甲」')
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: undefined, task: 'a' })
  await settle()
  api.store.get('网店')!.messages.push(msg('claude', 'summary', '还是好的。', 0)); await tick(CHAT_REFRESH_MS)
  aim(t('dispatch.sayTo.new')); type('进度怎么样了？'); await send()
  expect(said(api, 1).task).toBe('new')
  cleanup(); resetDispatchMemory()
  // 几件一起做时问最近有动静的那件；接着往下写成别的话，又回到新的一件。
  const many = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' })] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' }), msg('claude', 'ask', '第一题？', 10, { id: 'q' })] } }, [thing('网店#乙', '乙')])
  await open(many)
  type('做完了吗？')
  expect(aimed()).toBe('接着「乙」')
  type('做完了吗？没有就再加一页')
  expect(aimed()).toBe(t('dispatch.sayTo.new'))
  type('做完了吗？'); await send()
  expect(said(many)).toMatchObject({ key: '网店#乙', ask: undefined, task: 'y' })
})
it('界面和后台认「问进度」的规则一字不差', () => {
  const rule = (file: string, name: string) => { const text = readFileSync(join(import.meta.dirname, '../../src', file), 'utf8'), at = text.indexOf(`function ${name}(`); return text.slice(text.indexOf('{\n', at), text.indexOf('\n}', at)) }
  expect(rule('renderer/workbench/monitor/things-view.ts', 'asksProgress')).toBe(rule('main/groups.ts', 'progressQuery'))
  expect(['进度怎么样了', '做完了吗', '好了', '进度条改蓝'].map(asksProgress)).toEqual([true, true, false, false])
})
it('从旧的那件进「看改动」：提交说明默认写它的目标；改过的说明也只算在它名下', async () => {
  const api = changing([msg('me', 'say', '做甲', 90, { id: 'a' }), msg('claude', 'summary', '甲好了。', 80), msg('me', 'say', '做乙', 30, { id: 'b', task: 'new' })])
  await open(api)
  fireEvent.click(row('做甲')); await click(block('做甲'), t('dispatch.changes')); await settle()
  const text = () => within(inChanges()).getByRole('textbox', { name: t('dispatch.changes.commit.label') }) as HTMLTextAreaElement
  expect(text().value).toBe('做甲')
  fireEvent.change(text(), { target: { value: '甲的说明' } }); await leave()
  await click(block('做乙'), t('dispatch.changes')); await settle()
  expect(text().value).toBe('做乙')
})
it('清单里引用的 @ 不算点名，他自己写的才算；改动引用的那段，改的字算他写的', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '甲', 90, { id: '甲' })] } })
  api.accepts = { 甲: [unmet('旧', '让 @Codex 写的按钮能点', '@Antigravity 说点不动')] }
  await open(api)
  await click(listOf('甲'), t('dispatch.accept.fix'))
  await send()
  expect(said(api).text).toContain('@Codex')
  expect(said(api).named).toBe('')
  await settle()
  await click(listOf('甲'), t('dispatch.accept.fix'))
  type(`${input().value}\n@Claude 看一眼`); await send()
  expect(said(api, 1).named).toBe('@Claude 看一眼')
})
it('引用清单的话改成另开一件，也写明哪些是他写的', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '甲', 90, { id: '甲' })] } })
  api.accepts = { 甲: [unmet('旧', '让 @Codex 写的按钮能点')] }
  await open(api)
  await click(listOf('甲'), t('dispatch.accept.fix'))
  aim(t('dispatch.sayTo.new')); await send()
  expect(api.say).not.toHaveBeenCalled()
  expect(api.openThing.mock.calls[0]).toEqual(['网店', expect.stringContaining('@Codex'), undefined, false, '', expect.any(String)])
})
it('引用段跟着改动走：前面、后面、中间改字都分得清哪些是他写的；清空就不再是意见', () => {
  const quoted = quoteInto({ ...EMPTY_DRAFT, text: '先说一句' }, '请改「@Codex」')
  expect([quoted.text, ownOf(quoted), quoted.aside]).toEqual(['先说一句\n请改「@Codex」', '先说一句', true])
  const front = retext(quoted, `啊${quoted.text}`)
  expect(ownOf(front)).toBe('啊先说一句')
  const middle = retext(front, front.text.replace('请改', '请马上改'))
  expect(ownOf(middle)).toBe('啊先说一句\n马上')
  expect(retext(middle, '').aside).toBeUndefined()
  expect(ownOf({ ...EMPTY_DRAFT, text: '普通的话 @Codex' })).toBeUndefined()
})
it('界面里只有一处直接调后台的发话接口：别的入口都要先写清说给谁、哪件事、答哪题、权限和谁写的', () => {
  const root = join(import.meta.dirname, '../../src/renderer'), hits = (name: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/u.test(file)).flatMap(file => Array.from({ length: readFileSync(join(root, file), 'utf8').split(`bridge.${name}(`).length - 1 }, () => file))
  expect(hits('say'), '发话请用 monitor/draft-view.ts 的 sendLetter').toEqual(['workbench/monitor/draft-view.ts'])
  expect(hits('openThing')).toEqual(['workbench/DispatchPage.tsx'])
})

/* ── 写字途中来了新题 ── */
const chip = (name: string) => screen.queryByRole('button', { name })
const answerTo = (ask: string) => t('dispatch.sayTo.answer', { ask }), keepTo = (ask: string) => t('dispatch.sayTo.keep', { ask }), willTo = (ask: string) => t('dispatch.sayTo.will', { ask })
const permit = (id: string) => msg('claude', 'ask', '想做 rm', 0, { id, options: [...permitOptions], permit: { tool: 'Bash', detail: 'rm' } })
const ask = (id: string, text: string) => msg('claude', 'ask', text, 0, { id })
/** 群里的甲（要的话先问第一题），旁边另开着乙。 */
const beside = (first: boolean) => bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), ...first ? [msg('claude', 'ask', '第一题？', 20, { id: 'q1' })] : []] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] } }, [thing('网店#乙', '乙')])
const arrive = async (api: Api, ...messages: GroupMessage[]) => { api.store.get('网店')!.messages.push(...messages); await tick(CHAT_REFRESH_MS) }
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
/** 三条会绕过「先看一眼」的路。 */
const detours: [string, (api: Api, text: string, late: GroupMessage) => Promise<void>][] = [
  ['新题来了以后换走再换回来', async (api, _, late) => { await arrive(api, late); aim('接着「乙」'); await settle(); aim('接着「做甲」'); await settle() }],
  ['先换走，新题才来，再换回来', async (api, _, late) => { aim('接着「乙」'); await settle(); await arrive(api, late); aim('接着「做甲」'); await settle() }],
  ['新题来了以后清空，重打同样的字', async (api, text, late) => { await arrive(api, late); type(''); await settle(); type(text); await settle() }],
]
it.each(detours)('普通的话，%s：仍先停住，不会变成回答；点「不算回答」照原意发，那一题还等着', async (_, detour) => {
  const api = beside(false)
  await open(api)
  aim('接着「做甲」'); type('可以')
  await detour(api, '可以', ask('q2', '第二题？'))
  await enterKey()
  expect([api.say.mock.calls.length, input().value, aimed()]).toEqual([0, '可以', '接着「做甲」'])
  expect(status()).toContain(t('dispatch.sayTo.stale.asked', { title: '做甲' }))
  expect(document.body.textContent).not.toContain(willTo('第二题？'))
  expect(chip(answerTo('第二题？'))).toBeTruthy()
  await press(t('dispatch.sayTo.plain'))
  expect(document.body.textContent).toContain(t('dispatch.sayTo.notAnswer'))
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: undefined, task: 'a' })
  expect(openAsks(api.store.get('网店')!.messages).has('q2')).toBe(true)
})
it.each(detours)('在回答第一题，%s：还是答第一题，先停住；点「继续回答」题号不变', async (_, detour) => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); type('可以')
  await detour(api, '可以', ask('q2', '第二题？'))
  await enterKey()
  expect([api.say.mock.calls.length, input().value]).toEqual([0, '可以'])
  expect(document.body.textContent).toContain(willTo('第一题？'))
  expect([chip(answerTo('第二题？')) !== null, chip(t('dispatch.sayTo.plain'))]).toEqual([true, null])
  await press(keepTo('第一题？'))
  expect(status()).toBe('')
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: 'q1', task: 'a' })
})
it('在回答第一题时来了第二题：点「改成回答」才答第二题，旁边跟着改写', async () => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); type('可以')
  await arrive(api, ask('q2', '第二题？'))
  await press(answerTo('第二题？'))
  expect(document.body.textContent).toContain(willTo('第二题？'))
  await send()
  expect(said(api)).toMatchObject({ ask: 'q2', task: 'a' })
})
it('换走以后第一题已经不用答了，又来了第二题：换回来不顶替，先问他', async () => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); type('可以'); aim('接着「乙」')
  await arrive(api, msg('me', 'say', '好', 0, { answer: 'q1' }), ask('q2', '第二题？'))
  aim('接着「做甲」'); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect([chip(keepTo('第一题？')), chip(answerTo('第二题？')) !== null, chip(t('dispatch.sayTo.plain')) !== null]).toEqual([null, true, true])
  await press(t('dispatch.sayTo.plain')); await send()
  expect(said(api)).toMatchObject({ ask: undefined, task: 'a' })
})
it('在乙那边写字时甲来了新题，头一回换到甲也算没看过', async () => {
  const api = beside(false)
  await open(api)
  aim('接着「乙」'); type('可以')
  await arrive(api, ask('q2', '第二题？'))
  aim('接着「做甲」'); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(chip(answerTo('第二题？'))).toBeTruthy()
})
it('只有附件的草稿，新题来了以后去掉再加：也先停住', async () => {
  const api = beside(false)
  await open(api)
  aim('接着「做甲」'); await pick(new File(['x'], '图.txt'))
  await arrive(api, ask('q2', '第二题？'))
  await press(t('dispatch.attach.remove', { name: '图.txt' })); await pick(new File(['x'], '图.txt')); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(chip(answerTo('第二题？'))).toBeTruthy()
})
it('进群时就有两题在等：没写字也写明答哪题；问进度的话不写；新的一件不写', async () => {
  const long = '第二题要不要把旧的订单导出文件全部删掉再重新生成一遍并且通知所有的人？'
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' }), msg('claude', 'ask', long, 10, { id: 'q2' })] } })
  await open(api)
  const will = () => [...document.querySelectorAll('form span')].find(node => node.textContent!.startsWith('会回答'))?.textContent
  expect(will()).toMatch(/^会回答「第二题要不要.*…」$/u)
  expect(will()!.length).toBeLessThan(32)
  type('可以'); expect(will()).toContain('第二题')
  type('进度怎么样了'); expect(will()).toBeUndefined()
  type('可以'); aim(t('dispatch.sayTo.new')); expect(will()).toBeUndefined()
  aim('接着「做甲」'); expect(will()).toContain('第二题')
  await send()
  expect(said(api).ask).toBe('q2')
})
it('照原意发不顺带把授权作废：新题和授权一起来，看过新题以后授权再单独确认一次', async () => {
  const api = beside(false)
  await open(api)
  aim('接着「做甲」'); type('可以')
  await arrive(api, ask('q2', '第二题？'), permit('p'))
  await press(t('dispatch.sayTo.plain')); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(status()).toContain(t('dispatch.sayTo.stale.permit', { title: '做甲' }))
  await press(t('dispatch.sayTo.deny')); await send()
  expect(said(api)).toMatchObject({ ask: undefined, task: 'a' })
})
it('继续回答不影响授权；那一题没了、改成普通的话时，授权要重新确认', async () => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); type('可以')
  await arrive(api, permit('p'))
  await press(keepTo('第一题？'))
  expect([status(), sendButton().disabled]).toEqual(['', false])
  await arrive(api, msg('me', 'say', '好', 0, { answer: 'q1' }))
  expect(status()).toContain(t('dispatch.sayTo.stale.answered'))
  await press(t('dispatch.sayTo.confirm')); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(status()).toContain(t('dispatch.sayTo.stale.permit', { title: '做甲' }))
})
it.each(detours.slice(0, 2))('清单意见，%s：仍是意见，只问看过没有', async (_, detour) => {
  const api = beside(false)
  api.accepts = { a: [unmet('旧')] }
  await open(api)
  await click(listOf('a'), t('dispatch.accept.fix'))
  await detour(api, input().value, ask('q2', '第二题？'))
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect([chip(answerTo('第二题？')), chip(t('dispatch.sayTo.plain'))]).toEqual([null, null])
  await press(t('dispatch.sayTo.confirm')); await send()
  expect(said(api)).toMatchObject({ ask: undefined, named: '', task: 'a' })
})
it.each([['不算回答', false, undefined], ['继续回答第一题', true, 'q1']] as const)('看过新题选了「%s」，再换走换回来：还是他选的那样', async (_, first, kept) => {
  const api = beside(first)
  await open(api)
  aim('接着「做甲」'); type('可以')
  await arrive(api, ask('q2', '第二题？'))
  await press(first ? keepTo('第一题？') : t('dispatch.sayTo.plain'))
  aim('接着「乙」'); await settle(); aim('接着「做甲」'); await settle()
  expect(document.body.textContent).not.toContain(willTo('第二题？'))
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: kept, task: 'a' })
})
it('原来在回答第一题，换到乙接上一句清单意见，再换回来：整句都是意见，不带题号', async () => {
  const api = beside(true)
  api.accepts = { y: [unmet('旧')] }
  await open(api)
  aim('接着「做甲」'); type('可以'); aim('接着「乙」')
  await click(listOf('y'), t('dispatch.accept.fix'))
  aim('接着「做甲」'); await settle()
  expect(document.body.textContent).not.toContain(willTo('第一题？'))
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: undefined, named: '可以', task: 'a' })
})
it('清空以后新题才来，或新题已经不在等了：照平常重新开始，不再拦', async () => {
  const api = beside(false)
  await open(api)
  aim('接着「做甲」'); type('可以'); type('')
  await arrive(api, ask('q2', '第二题？'))
  type('可以')
  expect(document.body.textContent).toContain(willTo('第二题？'))
  expect(sendButton().disabled).toBe(false)
  await arrive(api, ask('q3', '第三题？')); type(''); await settle()
  await arrive(api, msg('me', 'say', '好', 0, { answer: 'q3' }))
  type('可以')
  expect(status()).toBe('')
  await send()
  expect(said(api).ask).toBe('q2')
})

/* ── 说话框和真正发的时候看同一份核对：按钮亮着就发得出去，发不出去就写着为什么 ── */
/** 归不进哪件事的早先一问，和后来的甲各有一题在等。 */
const strayAsk = () => bridge({ 网店: { messages: [msg('claude', 'ask', '早先一题？', 40, { id: 'q0' }), msg('me', 'say', '做甲', 30, { id: 'a', task: 'new' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' })] } })
const early = () => t('dispatch.block.early')
it('回答「更早的消息」里的题：写字途中别的事来了新题也照样发得出去，只答选的那一题', async () => {
  const api = strayAsk()
  await open(api)
  aim(`接着「${early()}」`); type('可以')
  await arrive(api, ask('q2', '第二题？'))
  expect([document.body.textContent!.includes(willTo('早先一题？')), status(), sendButton().disabled]).toEqual([true, '', false])
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: 'q0', task: undefined })
  expect([...openAsks(api.store.get('网店')!.messages)]).toEqual(['q1', 'q2'])
})
it('副本没读到时写「进度怎么样了」，读到后有授权在等：照样发得出去，不当成回答', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' }), permit('p')] } }, [thing('网店#乙', '乙')]), wait = later<void>(), read = api.chat.getMockImplementation()!
  api.chat.mockImplementation(async key => { if (key === '网店#乙') await wait.wait; return read(key) })
  await open(api)
  aim('接着「乙」'); type('进度怎么样了')
  expect(sendButton().disabled).toBe(true)
  await act(async () => { wait.done() }); await settle()
  expect([status(), sendButton().disabled]).toEqual(['', false])
  await send()
  expect(said(api)).toMatchObject({ key: '网店#乙', ask: undefined, task: 'y' })
})
it('问进度时来了新题：不拦，也不说能改成回答；接着写成别的话才停住', async () => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); type('进度怎么样了')
  await arrive(api, ask('q2', '第二题？'))
  expect([status(), chip(answerTo('第二题？')), sendButton().disabled]).toEqual(['', null, false])
  type('进度怎么样了，再加一页')
  expect([sendButton().disabled, chip(answerTo('第二题？')) !== null]).toEqual([true, true])
  // 原来在答的第一题跟着带上，后台按问进度办，不算回答；它不用答了就不再带。
  type('进度怎么样了'); await arrive(api, msg('me', 'say', '好', 0, { answer: 'q1' }))
  expect(status()).toBe('')
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: undefined, task: 'a' })
  expect([...openAsks(api.store.get('网店')!.messages)]).toEqual(['q2'])
})
it('先写「进度怎么样了」再选「新的一件事」：选得上，照新的一件发', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 20)] } })
  await open(api)
  type('进度怎么样了？')
  expect(aimed()).toBe('接着「做甲」')
  aim(t('dispatch.sayTo.new'))
  expect(aimed()).toBe(t('dispatch.sayTo.new'))
  await send()
  expect(said(api).task).toBe('new')
})
it('问进度没发成，改写成别的话：回到原来选的对象，不会发给刚才问的那件', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 20)] } })
  await open(api)
  type('进度怎么样了？')
  api.say.mockResolvedValueOnce('failed')
  await send(); await settle()
  expect(input().value).toBe('进度怎么样了？')
  type('加一个导出按钮')
  expect(aimed()).toBe(t('dispatch.sayTo.new'))
  await send()
  expect(said(api, 1).task).toBe('new')
})
it('答题只放附件、没写字：不让发，写明要补几个字；补了就能发', async () => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); await pick(new File(['x'], '图.txt'))
  expect([sendButton().disabled, status()]).toEqual([true, t('dispatch.sayTo.words')])
  await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  type('按图上的来')
  expect(status()).toBe('')
  await send()
  expect(said(api)).toMatchObject({ ask: 'q1', text: '按图上的来' })
})
it('另开一份副本：写着时说明没提交的改动不会带过去；只放附件没写字，写明先写一句', async () => {
  const api = beside(false)
  await open(api)
  expect(document.body.textContent).not.toContain(t('dispatch.sayTo.apartNote'))
  aim(t('dispatch.sayTo.new')); await pick(new File(['x'], '图.txt'))
  expect([sendButton().disabled, status()]).toEqual([true, t('dispatch.thing.new.needText')])
  type('做丙')
  expect([sendButton().disabled, status()]).toEqual([false, ''])
  expect(document.body.textContent).toContain(t('dispatch.sayTo.apartNote'))
  aim('接着「做甲」'); await settle()
  expect(document.body.textContent).not.toContain(t('dispatch.sayTo.apartNote'))
})

/* ── 没法另开副本，改在原来那段对话里做：和普通发送走同一次核对 ── */
const hereButton = () => chip(t('dispatch.sayTo.here'))
/** 群里的甲正在问第一题，旁边的乙也有一题在等；他写「可以」要新开一件，项目没有版本记录，没开成。 */
const refused = async (...more: GroupMessage[]) => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' }), ...more] }, '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' }), msg('claude', 'ask', '乙的题？', 10, { id: 'qy' })] } }, [thing('网店#乙', '乙')])
  api.openThing.mockResolvedValue({ state: 'no-repo' })
  await open(api)
  aim(t('dispatch.sayTo.new')); type('可以')
  await send(); await settle()
  expect([document.body.textContent!.includes(t('dispatch.thing.open.no-repo')), hereButton() !== null, api.say.mock.calls.length]).toEqual([true, true, 0])
  return api
}
it.each([['群里的甲', '接着「做甲」', '第一题？', { key: '网店', ask: 'q1', task: 'a' }], ['另开的乙', '接着「乙」', '乙的题？', { key: '网店#乙', ask: 'qy', task: 'y' }]] as const)('没开成以后换成说给%s：那条提示和按钮都收走，发出去的是回答它那一题；换回新的一件也不留旧提示', async (_, label, title, sent) => {
  const api = await refused()
  aim(label); await settle()
  expect([hereButton(), screen.queryByRole('alert'), document.body.textContent!.includes(willTo(title))]).toEqual([null, null, true])
  aim(t('dispatch.sayTo.new')); await settle()
  expect([hereButton(), screen.queryByRole('alert')]).toEqual([null, null])
  aim(label); await settle(); await send()
  expect(said(api)).toMatchObject({ text: '可以', ...sent })
  expect(api.say).toHaveBeenCalledOnce()
})
it('普通的话没发成，换了说给谁：上一次没发成的提示也收走', async () => {
  const api = beside(false)
  await open(api)
  aim('接着「做甲」'); type('可以')
  api.say.mockResolvedValueOnce('failed')
  await send(); await settle()
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.say.failed'))
  aim('接着「乙」'); await settle()
  expect(screen.queryByRole('alert')).toBeNull()
})
it.each([['动笔前就在等', true], ['没开成以后才来', false]] as const)('就在这段对话里接着做，授权%s：先不发，写明现在发就算不允许；点了「不允许，照发这句」才发成新的一件', async (_, early) => {
  const api = await refused(...early ? [permit('p')] : [])
  if (!early) await arrive(api, permit('p'))
  await press(t('dispatch.sayTo.here')); await enterKey()
  expect([api.say.mock.calls.length, sendButton().disabled, input().value, aimed(), hereButton()]).toEqual([0, true, '可以', t('dispatch.sayTo.new'), null])
  expect(status()).toContain(t('dispatch.sayTo.stale.permit', { title: '做甲' }))
  expect([document.body.textContent!.includes(t('dispatch.sayTo.inPlace')), document.activeElement === input()]).toEqual([true, true])
  await press(t('dispatch.sayTo.deny'))
  expect([status(), sendButton().disabled, document.body.textContent!.includes(t('dispatch.sayTo.permit'))]).toEqual(['', false, true])
  await send()
  expect(said(api)).toMatchObject({ key: '网店', text: '可以', ask: undefined, task: 'new' })
  expect(api.openThing).toHaveBeenCalledOnce()
})
it('就在这段对话里接着做，等着的授权先答了：不用再确认，直接能发', async () => {
  const api = await refused(permit('p'))
  await press(t('dispatch.sayTo.here'))
  expect(sendButton().disabled).toBe(true)
  await arrive(api, msg('me', 'say', permitOptions[0], 0, { answer: 'p' }))
  expect([status(), sendButton().disabled]).toEqual(['', false])
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: undefined, task: 'new' })
})
it.each([['接着「做甲」', { key: '网店', ask: 'q1', task: 'a' }], ['接着「乙」', { key: '网店#乙', ask: 'qy', task: 'y' }]] as const)('点过「就在这段对话里接着做」又换成%s：早就在等的授权不说成刚来的，直接能发；之后真来了新题才拦', async (label, sent) => {
  const api = await refused(permit('p'))
  await press(t('dispatch.sayTo.here')); await settle()
  expect(status()).toContain(t('dispatch.sayTo.stale.permit', { title: '做甲' }))
  aim(label); await settle()
  expect([status(), sendButton().disabled]).toEqual(['', false])
  // 换来换去也一样，换回新的一件再点一次仍要确认。
  aim(t('dispatch.sayTo.new')); await settle(); aim(label); await settle()
  expect(status()).toBe('')
  if (sent.key === '网店') {
    await arrive(api, ask('q9', '新来的题？'))
    expect(status()).toContain(t('dispatch.sayTo.stale.asked', { title: '做甲' }))
    await press(t('dispatch.sayTo.keep', { ask: '第一题？' }))
  }
  await send()
  expect(said(api)).toMatchObject({ text: '可以', ...sent })
})
it('点过「就在这段对话里接着做」以后清空重写：早就在等的授权仍算看过', async () => {
  const api = await refused(permit('p'))
  await press(t('dispatch.sayTo.here')); await settle()
  type(''); await settle()
  aim('接着「做甲」'); type('可以'); await settle()
  expect([status(), sendButton().disabled]).toEqual(['', false])
  await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: 'q1', task: 'a' })
})
it('就在这段对话里接着做，没送到：还是在这段里做，再发一次不会又去另开', async () => {
  const api = await refused()
  api.say.mockResolvedValueOnce('failed')
  await press(t('dispatch.sayTo.here')); await settle()
  expect([input().value, screen.getByRole('alert').textContent, document.body.textContent!.includes(t('dispatch.sayTo.inPlace'))]).toEqual(['可以', t('dispatch.say.failed'), true])
  await send()
  expect(said(api, 1)).toMatchObject({ key: '网店', ask: undefined, task: 'new' })
  expect(api.openThing).toHaveBeenCalledOnce()
})
it('就在这段对话里接着做，写的是「进度怎么样了」：后台当新的一件办、授权一样会作废，也要先确认', async () => {
  const api = await refused(permit('p'))
  type('进度怎么样了'); await send(); await settle()
  await press(t('dispatch.sayTo.here')); await enterKey()
  expect(api.say).not.toHaveBeenCalled()
  expect(status()).toContain(t('dispatch.sayTo.stale.permit', { title: '做甲' }))
})
it('改在原来那段里做，那段对话没读到时定不出能不能发', () => {
  const draft = { ...EMPTY_DRAFT, text: '可以' }, scene = { known: false, alive: false, waits: [], apart: true, sending: false, queued: false, full: false }
  const here = { ...aimNew('网店', false, false, true, []), here: true as const }
  expect(checkSend(draft, here, { ...scene, chat: undefined })).toEqual({ stop: 'unread' })
  expect(checkSend(draft, here, { ...scene, known: true, chat: { key: '网店', messages: [], runs: [], outside: [], tasks: [] } })).toEqual({ to: { task: 'new' } })
})

/* ── 群里原来那段没读到 ── */
const unreadRoot = (messages: GroupMessage[]) => {
  const api = bridge({ 网店: { messages } }), wait = later<void>(), read = api.chat.getMockImplementation()!
  const now = { bad: false }
  api.chat.mockImplementation(async key => { await wait.wait; return now.bad ? null : read(key) })
  return Object.assign(api, { wait, now })
}
it('群里的对话还没读到：能写不能发，写明在等什么；读到有题在等，先让他看过', async () => {
  const api = unreadRoot([msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' })])
  await open(api)
  type('可以'); await enterKey()
  expect([api.say.mock.calls.length, api.openThing.mock.calls.length, status()]).toEqual([0, 0, t('dispatch.sayTo.readingAll')])
  await act(async () => { api.wait.done() }); await settle(); await enterKey()
  expect([api.say.mock.calls.length, api.openThing.mock.calls.length, input().value, aimed()]).toEqual([0, 0, '可以', '接着「做甲」'])
  await press(answerTo('第一题？')); await send()
  expect(said(api)).toMatchObject({ ask: 'q1', task: 'a' })
})
it('群里的对话读取失败：问进度也不会新开一件，写明读不到；读到以后问的是最近一件', async () => {
  const api = unreadRoot([msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 20)])
  api.now.bad = true; api.wait.done()
  await open(api)
  type('进度怎么样了'); await enterKey()
  expect([api.say.mock.calls.length, api.openThing.mock.calls.length, status()]).toEqual([0, 0, t('dispatch.sayTo.unreadAll')])
  api.now.bad = false; await tick(CHAT_REFRESH_MS)
  expect([status(), aimed()]).toEqual(['', '接着「做甲」'])
  await send()
  expect(said(api).task).toBe('a')
})
it('群里的对话一直读不到、也没有别的事可选：不是他选的不发；亲手选「新的一件事」就算数，读到以后也不改', async () => {
  const api = unreadRoot([msg('me', 'say', '做甲', 30, { id: 'a' })])
  api.now.bad = true; api.wait.done()
  await open(api)
  type('做个新的'); await enterKey(); await tick(CHAT_REFRESH_MS * 3)
  expect([api.say.mock.calls.length, aimed(), status()]).toEqual([0, t('dispatch.sayTo.later'), t('dispatch.sayTo.unreadAll')])
  aim(t('dispatch.sayTo.new')); await settle()
  expect([aimed(), status(), sendButton().disabled]).toEqual([t('dispatch.sayTo.new'), '', false])
  await send()
  expect(said(api)).toMatchObject({ key: '网店', text: '做个新的', ask: undefined, task: 'new' })
})
it('群里的对话一直读不到，点了「就在这段对话里接着做」：不再叫他选已经选着的「新的一件事」，写明读到才能发；读到以后直接能发', async () => {
  const api = unreadRoot([msg('me', 'say', '做甲', 30, { id: 'a' })])
  api.list[0] = { ...api.list[0]!, busy: true }
  api.openThing.mockResolvedValue({ state: 'no-repo' })
  api.now.bad = true; api.wait.done()
  await open(api)
  type('做个新的'); aim(t('dispatch.sayTo.new')); await settle()
  await send(); await settle()
  await press(t('dispatch.sayTo.here')); await settle()
  expect([aimed(), status(), sendButton().disabled, input().value, api.say.mock.calls.length]).toEqual([t('dispatch.sayTo.new'), t('dispatch.sayTo.unreadHere'), true, '做个新的', 0])
  expect(status()).not.toContain('选「新的一件事」')
  api.now.bad = false; await tick(CHAT_REFRESH_MS * 2)
  expect([status(), sendButton().disabled]).toEqual(['', false])
  await send()
  expect(said(api)).toMatchObject({ key: '网店', text: '做个新的', task: 'new' })
})
it('还没写字就先选了「新的一件事」，对话读不到也能发', async () => {
  const api = unreadRoot([msg('me', 'say', '做甲', 30, { id: 'a' })])
  api.now.bad = true; api.wait.done()
  await open(api)
  aim(t('dispatch.sayTo.new')); type('做个新的'); await send()
  expect(said(api)).toMatchObject({ text: '做个新的', task: 'new' })
})
it('群里的对话读不到、旁边只有一件另开的事：不默认说给它，也先不发；自己选了它就能发', async () => {
  const api = bridge({ '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] } }, [thing('网店#乙', '乙')]), read = api.chat.getMockImplementation()!
  api.chat.mockImplementation(async key => key === '网店' ? null : read(key))
  await open(api)
  type('可以'); await enterKey()
  expect([api.say.mock.calls.length, api.openThing.mock.calls.length, status()]).toEqual([0, 0, t('dispatch.sayTo.unreadAll')])
  aim('接着「乙」'); await send()
  expect(said(api)).toMatchObject({ key: '网店#乙', task: 'y' })
})

it.each([['读到以后写字', false, false], ['没读到就先写了字', true, false], ['没读到就先写了字、中途换过对象', true, true], ['带着附件', false, false, true]] as const)('群里的对话读到过一次、后来一直读不到，亲手选「新的一件事」选得上、发得出去：%s', async (_, early, detour, file = false) => {
  for (const before of [[msg('me', 'say', '做甲', 30, { id: 'a' })], [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'ask', '第一题？', 20, { id: 'q1' })], [msg('me', 'say', '做甲', 30, { id: 'a' }), msg('claude', 'summary', '甲好了。', 20)], []]) {
    resetDispatchMemory()
    const api = bridge({ 网店: { messages: before }, '网店#乙': { messages: [msg('me', 'say', '乙', 20, { id: 'y' })] } }, [thing('网店#乙', '乙')]), read = api.chat.getMockImplementation()!
    let bad = early
    api.chat.mockImplementation(async key => key === '网店' && bad ? null : read(key))
    await open(api)
    if (early) type('做个新的')
    if (detour) { aim('接着「乙」'); await settle() }
    bad = false; await tick(CHAT_REFRESH_MS)
    bad = true; await tick(CHAT_REFRESH_MS * 3)
    type('做个新的'); if (file) await pick(new File(['x'], '图.txt'))
    await settle()
    if (aimed() !== t('dispatch.sayTo.new')) aim(t('dispatch.sayTo.new'))
    await settle(); await tick(CHAT_REFRESH_MS)
    expect([aimed(), status(), sendButton().disabled]).toEqual([t('dispatch.sayTo.new'), '', false])
    await send()
    expect(api.say.mock.calls.length + api.openThing.mock.calls.length).toBe(1)
    cleanup()
  }
})

/* ── 清单意见 ── */
it.each([['先清空再写', ['', '蓝的']], ['整段换成别的话', ['蓝的']]] as const)('清单意见带着附件，%s：不再算意见，写明会回答它正在问的题', async (_, texts) => {
  const api = bridge({ '网店#乙': { messages: pair() } }, [thing('网店#乙', '乙')])
  api.accepts = { 乙: [unmet('旧')] }
  await open(api)
  await click(listOf('乙'), t('dispatch.accept.fix')); await pick(new File(['x'], '图.txt'))
  expect(document.body.textContent).toContain(t('dispatch.sayTo.aside'))
  for (const text of texts) type(text)
  expect(document.body.textContent).toContain(willTo('用红的还是蓝的？'))
  expect(document.body.textContent).not.toContain(t('dispatch.sayTo.aside'))
  await send()
  expect(said(api)).toMatchObject({ key: '网店#乙', ask: '问', task: '乙', named: undefined })
})
it('意见写着时来了新题，再整段换成别的话：新题仍要先看过', async () => {
  const api = beside(true)
  api.accepts = { a: [unmet('旧')] }
  await open(api)
  await click(listOf('a'), t('dispatch.accept.fix'))
  await arrive(api, ask('q2', '第二题？'))
  type('可以')
  expect([document.body.textContent!.includes(willTo('第一题？')), chip(answerTo('第二题？')) !== null, sendButton().disabled]).toEqual([true, true, true])
})

/* ── 清空重写 ── */
it('旁边另一件有没看过的题时清空重写：空着时这件又来一题，按最近的一题答，那一件的仍算没看过', async () => {
  const api = beside(true)
  await open(api)
  aim('接着「做甲」'); type('可以')
  api.store.get('网店#乙')!.messages.push(ask('y1', '乙的题？')); await tick(CHAT_REFRESH_MS)
  type(''); await settle()
  await arrive(api, ask('q2', '第二题？'))
  type('可以')
  expect([document.body.textContent!.includes(willTo('第二题？')), status()]).toEqual([true, ''])
  aim('接着「乙」'); await settle()
  expect([sendButton().disabled, chip(answerTo('乙的题？')) !== null]).toEqual([true, true])
  aim('接着「做甲」'); await settle(); await send()
  expect(said(api)).toMatchObject({ key: '网店', ask: 'q2', task: 'a' })
})
