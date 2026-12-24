// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Acceptance, Criterion } from '../../src/shared/acceptance.ts'
import type { ChangesSnapshot } from '../../src/shared/changes.ts'
import type { CommitteeSnapshot } from '../../src/shared/committee.ts'
import type { DispatchBridge, GroupChat, GroupInfo, GroupMessage, GroupThing } from '../../src/shared/dispatch.ts'
import { groupTasks, taskOwners, taskParts } from '../../src/shared/group-tasks.ts'
import { CHAT_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

/** 群页面：每件事带自己的验收清单，清单上的操作只对那一件起作用。 */

const t: WorkbenchText = (key, params) => (zh as Record<string, string>)[key]!.replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime(), min = 60_000, day = 1440
let seq = 0
const msg = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, ago: number, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++seq}`, at: Date.now() - ago * min, from, kind, text, ...more })
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: `/x/${key}`, busy: false, waiting: false, ...more })
const thing = (key: string, title: string, more: Partial<GroupThing> = {}) => group(key, { name: '网店', thing: { parent: '网店', title, state: 'open', openedAt: now - 30 * min, ...more } })
const unsure = (id: string, text = `${id}的标准`): Criterion => ({ id, text, state: 'unsure', why: '缺少依据' })
const unmet = (id: string, text = `${id}的标准`): Criterion => ({ id, text, state: 'unmet', why: '金额不对', proof: [{ kind: 'seen', by: 'me', at: now, text: '看过' }] })
const met = (id: string, text = `${id}的标准`): Criterion => ({ id, text, state: 'met', proof: [{ kind: 'seen', by: 'me', at: now, text: '看过' }] })

function bridge(chats: Record<string, Partial<GroupChat>>, accepts: Record<string, Criterion[]>, more: GroupInfo[] = []) {
  const list = [group('网店'), ...more], store = new Map(list.map(item => [item.key, { key: item.key, messages: [], runs: [], outside: [], tasks: [], repo: true, ...chats[item.key] } as GroupChat]))
  const place = { id: '/x/网店', main: true, folder: '网店', branch: 'main', stamp: 's1', files: [{ path: 'a.ts', kind: 'edited', added: 1, removed: 0 }], commits: [] }
  const api = {
    store, list, accepts, hidden: undefined as true | undefined, registry: undefined as 'restored' | 'broken' | 'unreadable' | undefined,
    groups: vi.fn(async () => ({ at: Date.now(), groups: [...api.list], ...(api.hidden && { hidden: true as const }), ...(api.registry && { registry: api.registry, folder: '~/资料库/groups' }) })),
    board: vi.fn(async () => ({ at: Date.now(), items: [] })),
    chat: vi.fn(async (key: string) => {
      const chat = store.get(key)
      if (!chat) return null
      const messages = [...chat.messages], owners = taskOwners(messages, taskParts(messages), chat.runs)
      return { ...chat, messages, owners, tasks: groupTasks(messages, chat.runs, !!chat.claude, 20, owners).map(task => api.accepts[task.id] ? { ...task, acceptance: { items: api.accepts[task.id]!, doer: ['codex'] } satisfies Acceptance } : task) }
    }),
    say: vi.fn<DispatchBridge['say']>(async (key, text, answer, _files, _look, _named, task) => { store.get(key)!.messages.push(msg('me', 'say', text, 0, { ...answer !== undefined && { answer }, ...task !== undefined && { task } })); return 'ok' }),
    judge: vi.fn(async (_key: string, task: string, criterion: string, verdict: 'met' | 'unmet') => { api.accepts = { ...api.accepts, [task]: api.accepts[task]!.map(item => item.id === criterion ? verdict === 'met' ? met(item.id, item.text) : unmet(item.id, item.text) : item) }; return true }),
    preview: vi.fn(async () => null), rules: vi.fn(async () => []), halt: vi.fn(async () => true), dropThing: vi.fn(async () => true), onHearing: () => () => {},
    changes: vi.fn(async () => ({ at: Date.now(), places: [place] }) as unknown as ChangesSnapshot), changeText: vi.fn(async () => null),
    decisions: vi.fn(async () => ({ at: Date.now(), items: [] })), recap: vi.fn(async () => null), effect: vi.fn(async () => null),
    committee: undefined as unknown,
  }
  return api
}
type Api = ReturnType<typeof bridge>
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const draw = async (api: Api) => { const page = render(<DispatchPage bridge={api as unknown as DispatchBridge} t={t} />); await settle(); return page }
const open = async (api: Api) => { const page = await draw(api); fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button').find(button => button.querySelector('strong')?.textContent === '网店')!); await settle(); return page }
const input = () => screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement
const type = (text: string) => fireEvent.change(input(), { target: { value: text } })
const block = (id: string) => [...document.querySelectorAll<HTMLElement>('[data-block]')].find(node => node.dataset.block === id)
const list = (task: string) => [...document.querySelectorAll<HTMLElement>('[data-accept]')].find(node => node.dataset.accept === task)
const click = (box: HTMLElement, name: string) => act(async () => { fireEvent.click(within(box).getByRole('button', { name })) })
const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发送/u })) })
const target = () => (screen.getByRole('combobox', { name: t('dispatch.sayTo') }) as HTMLSelectElement).value
const before = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
/** 甲早就做完，乙正等他拍板。 */
const two = () => [msg('me', 'say', '甲', 90, { id: '甲' }), msg('claude', 'summary', '甲好了', 80), msg('me', 'say', '乙', 60, { id: '乙', task: 'new' }),
  msg('claude', 'plan', '分一步', 59, { goal: '做乙', tasks: [{ from: 'codex', text: '改代码' }] }), msg('codex', 'report', '改好了', 40, { results: [{ name: '说明.md', kind: 'file', target: '/x/说明.md' }] }), msg('claude', 'ask', '用红的还是蓝的？', 5, { id: '问', options: ['红', '蓝'] })]
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory(); seq = 0 })
afterEach(() => { cleanup(); vi.useRealTimers() })

it('清单在那件事的「做到哪」和「成果」之间，排在要他拍板的问题后面；没列标准的不留空位', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 乙: [unsure('颜色')] })
  await open(api)
  const heads = within(block('乙')!).getAllByRole('heading', { level: 4 }).map(item => item.textContent)
  expect(heads.filter(text => [t('dispatch.task.steps'), t('dispatch.accept.title'), t('dispatch.results')].includes(text!))).toEqual([t('dispatch.task.steps'), t('dispatch.accept.title'), t('dispatch.results')])
  expect(before(document.querySelector('[data-msg="问"]')!, list('乙')!)).toBe(true)
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /甲/u }))
  await settle()
  expect(block('甲')!.querySelector('[data-accept]')).toBeNull()
})

it('「让他们改」放进输入框、说给那件事：带那件的编号，不算回答它还在等的问题；不自己发', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 乙: [unmet('金额')] })
  await open(api)
  await click(list('乙')!, t('dispatch.accept.fix'))
  expect(api.say).not.toHaveBeenCalled()
  expect(input().value).toBe(t('dispatch.accept.fixText', { text: '金额的标准', why: '金额不对' }))
  expect(document.activeElement).toBe(input())
  expect(input().selectionStart).toBe(input().value.length)
  expect(target()).toBe('乙')
  await send()
  expect(api.say.mock.calls[0]!.slice(0, 3)).toEqual(['网店', input().value || t('dispatch.accept.fixText', { text: '金额的标准', why: '金额不对' }), undefined])
  expect(api.say.mock.calls[0]![6]).toBe('乙')
})

it('改标准：每条后面给「改」「删」，把原文带进输入框；清单里排在前面的和分工下面的都一样，只剩一条不给删', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 乙: [met('一', '有金额'), unmet('二', '能退款')] })
  await open(api)
  const quoted = async (box: HTMLElement, name: string) => { type(''); await click(box, name); return [input().value, target()] }
  const drop = (text: string) => t('dispatch.accept.dropOneLabel', { text }), change = (text: string) => t('dispatch.accept.editOneLabel', { text })
  expect(within(list('乙')!).queryByRole('button', { name: drop('能退款') })).toBeNull()
  type('')
  await click(list('乙')!, t('dispatch.accept.edit'))
  expect(input().value).toBe('')
  expect(await quoted(list('乙')!.querySelector('li')!, drop('能退款'))).toEqual(['删掉这条标准：「能退款」', '乙'])
  expect(await quoted(list('乙')!, change('有金额'))).toEqual(['「有金额」这条标准改成：', '乙'])
  expect(await quoted(list('乙')!, t('dispatch.accept.add'))).toEqual([t('dispatch.accept.addText'), '乙'])
  await click(list('乙')!, t('dispatch.accept.editDone'))
  expect(within(list('乙')!).queryByRole('button', { name: drop('能退款') })).toBeNull()
  // 看过程时分工下面那份同样能改。
  await act(async () => { fireEvent.click(within(block('乙')!).getByRole('button', { name: /^看过程/u })) })
  const plan = document.querySelector<HTMLElement>('[data-block] ol')!.parentElement!
  await click(plan, t('dispatch.accept.edit'))
  expect(await quoted(plan, drop('有金额'))).toEqual(['删掉这条标准：「有金额」', '乙'])
  api.accepts = { 乙: [met('一', '有金额')] }
  await tick(CHAT_REFRESH_MS)
  await click(list('乙')!, t('dispatch.accept.edit'))
  expect(within(list('乙')!).getByRole('button', { name: change('有金额') })).toBeTruthy()
  expect(within(list('乙')!).queryByRole('button', { name: drop('有金额') })).toBeNull()
})

it('做完的旧事展开也有清单，「让他们改」发给它，不发给正在做的那件', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 甲: [unmet('旧')], 乙: [unsure('新')] })
  await open(api)
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /甲/u }))
  await settle()
  await click(list('甲')!, t('dispatch.accept.fix'))
  await send()
  expect(api.say.mock.calls[0]![6]).toBe('甲')
})

it('输入框里写着给别的事的话：清单上的按钮不动它、不改对象，说一声；正在答题的也不接，同一件的意见才接在后面另起一行', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 甲: [unmet('旧')], 乙: [unmet('新')] })
  await open(api)
  type('蓝的吧')
  const to = target()
  expect(to).toBe('乙')
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /甲/u }))
  await settle()
  await click(list('甲')!, t('dispatch.accept.fix'))
  expect([input().value, target()]).toEqual(['蓝的吧', to])
  expect(screen.getByText(t('dispatch.accept.hold'))).toBeTruthy()
  // 「蓝的吧」是在回答问题：意见接在后面就混进答案里了。
  await click(list('乙')!, t('dispatch.accept.fix'))
  expect([input().value, target()]).toEqual(['蓝的吧', to])
  type('')
  await click(list('乙')!, t('dispatch.accept.fix'))
  await click(list('乙')!, t('dispatch.accept.fix'))
  const line = t('dispatch.accept.fixText', { text: '新的标准', why: '金额不对' })
  expect(input().value).toBe(`${line}\n${line}`)
})

it('亲眼看过下结论：带对话和那件的编号，只改那一条；「还不对」等记下以后照最新的草稿放字，途中写了给别的事的话就不动', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 甲: [unsure('同号', '甲要快')], 乙: [unsure('同号', '乙要快')] })
  await open(api)
  await click(list('乙')!, t('dispatch.accept.seen'))
  await settle()
  expect(api.judge.mock.calls).toEqual([['网店', '乙', '同号', 'met']])
  expect(list('乙')!.textContent).toContain(t('dispatch.accept.state.met'))
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /甲/u }))
  await settle()
  expect(list('甲')!.textContent).toContain(t('dispatch.accept.state.unsure'))
  let done!: (ok: boolean) => void
  api.judge.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await click(list('甲')!, t('dispatch.accept.wrong'))
  type('蓝的吧')
  await act(async () => { done(true) })
  expect([input().value, target()]).toEqual(['蓝的吧', '乙'])
  expect(api.judge.mock.calls[1]).toEqual(['网店', '甲', '同号', 'unmet'])
})

it('做完了但标准没全过：不写「做完了」，隔天也还摊开；都过了才按天收起', async () => {
  const api = bridge({ 网店: { messages: [msg('me', 'say', '甲', 2 * day, { id: '甲' }), msg('claude', 'summary', '好了', 2 * day - 5)] } }, { 甲: [unsure('一')] })
  await open(api)
  expect(block('甲')!.querySelector('header')!.textContent).toContain(t('dispatch.block.short'))
  expect(screen.getByText(t('dispatch.group.short', { n: 1 }))).toBeTruthy()
  api.accepts = { 甲: [met('一')] }
  await tick(CHAT_REFRESH_MS)
  expect(document.querySelector('[data-block]:not([data-bare])')).toBeNull()
})

it('另开的事里先后做过两件：各带各的清单，旧的收成一行；收尾后只能看，不再给按钮', async () => {
  const messages = () => [msg('me', 'say', '甲', 90, { id: '甲' }), msg('claude', 'summary', '甲好了', 80), msg('me', 'say', '乙', 60, { id: '乙', task: 'new' }), msg('claude', 'summary', '乙好了', 40)]
  const api = bridge({ '网店#1': { messages: messages() } }, { 甲: [unmet('旧')], 乙: [unsure('新')] }, [thing('网店#1', '副本')])
  await open(api)
  expect(list('乙')!.textContent).toContain('新的标准')
  expect(list('甲')).toBeUndefined()
  fireEvent.click(within(block('网店#1')!).getByRole('button', { expanded: false, name: /甲/u }))
  await click(list('甲')!, t('dispatch.accept.fix'))
  await send()
  expect([api.say.mock.calls[0]![0], api.say.mock.calls[0]![6]]).toEqual(['网店#1', '甲'])
  cleanup(); resetDispatchMemory()
  const shut = bridge({ '网店#1': { messages: messages() } }, { 甲: [unmet('旧')], 乙: [unsure('新')] }, [thing('网店#1', '副本', { state: 'merged', closedAt: now - min })])
  await open(shut)
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /副本/u }))
  await settle(); await settle()
  expect(list('乙')!.textContent).toContain('新的标准')
  expect(within(list('乙')!).queryAllByRole('button')).toEqual([])
})

it('从一件事点「看改动」：提交旁提醒的是那件的标准，不拦；点「回去看」停在那件的清单上', async () => {
  const api = bridge({ 网店: { messages: two() } }, { 甲: [unsure('旧')], 乙: [unsure('新')] })
  await open(api)
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /甲/u }))
  await settle()
  await click(block('甲')!, t('dispatch.changes'))
  await settle()
  const page = screen.getByRole('region', { name: t('dispatch.changes') })
  expect(page.textContent).toContain('旧的标准')
  expect(page.textContent).not.toContain('新的标准')
  await click(page, t('dispatch.accept.merge.open'))
  await settle()
  expect((document.activeElement as HTMLElement).dataset.accept).toBe('甲')
})

it('还没有委员会立的项目：清单和看板写明去哪立项；藏着旧项目群时说一声都留着，没藏就不提', async () => {
  const committee = { read: vi.fn(async () => ({ at: now, cases: [], waiting: [], members: [], models: { claude: [], codex: [], antigravity: [] } }) as unknown as CommitteeSnapshot), onChange: () => () => {} }
  for (const hidden of [true, undefined] as const) {
    const api = bridge({}, {})
    api.list = []; api.hidden = hidden; api.committee = committee
    await draw(api); await settle()
    expect(screen.getByText(t('dispatch.noProjects.list'))).toBeTruthy()
    const board = screen.getByRole('region', { name: t('dispatch.board') })
    expect(within(board).getByRole('heading', { name: t('dispatch.noProjects') })).toBeTruthy()
    expect(board.textContent!.includes(t('dispatch.noProjects.kept'))).toBe(hidden === true)
    expect(within(board).getByRole('button', { name: t('dispatch.noProjects.go') })).toBeTruthy()
    cleanup(); resetDispatchMemory()
  }
})

it('群登记坏了：换回上一份的说一声、看过能收起；没有上一份的写明原因，不说成还没有项目', async () => {
  const committee = { read: vi.fn(async () => ({ at: now, cases: [], waiting: [], members: [], models: { claude: [], codex: [], antigravity: [] } }) as unknown as CommitteeSnapshot), onChange: () => () => {} }
  const api = bridge({}, {})
  api.committee = committee; api.registry = 'restored'
  await draw(api); await settle()
  const board = screen.getByRole('region', { name: t('dispatch.board') })
  expect(within(board).getByText(t('dispatch.registry.restored'))).toBeTruthy()
  await click(board, t('dispatch.registry.close'))
  expect(within(board).queryByText(t('dispatch.registry.restored'))).toBeNull()
  cleanup(); resetDispatchMemory()
  for (const [state, why] of [['broken', 'dispatch.registry.why'], ['unreadable', 'dispatch.registry.whyUnreadable']] as const) {
    api.list = []; api.registry = state
    await draw(api); await settle()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe(t('dispatch.registry.broken') + t(why) + t('dispatch.registry.find', { folder: '~/资料库/groups' }))
    // 普通使用者要知道文件在哪、怎么找回。
    expect(alert.textContent).toContain('~/资料库/groups')
    expect(alert.textContent).toContain('groups.json')
    expect(screen.queryByText(t('dispatch.noProjects'))).toBeNull()
    expect(screen.queryByText(t('dispatch.noProjects.list'))).toBeNull()
    cleanup(); resetDispatchMemory()
  }
})
