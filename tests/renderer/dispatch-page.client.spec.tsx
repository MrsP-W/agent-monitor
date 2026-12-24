// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { contextLimits, defaultContextLimit, lookOf, maxGroupFileBytes, maxGroupFiles, maxGroupText, permitOptions, type BoardItem, type BoardSnapshot, type DispatchBridge, type DayRecap, type DispatchRun, type EffectAgentSummary, type GroupChat, type GroupContext, type GroupFile, type GroupInfo, type GroupThing, type GroupMessage, type GroupTask, type RoleId, type RoleSetting, type RolesSnapshot } from '../../src/shared/dispatch.ts'
import { groupTasks } from '../../src/shared/group-tasks.ts'
import { CHAT_REFRESH_MS, DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory, stampText } from '../../src/renderer/workbench/DispatchPage.tsx'
import { GROUP_CHANGED_MS, SIDE_REFRESH_MS } from '../../src/renderer/workbench/DispatchParts.tsx'
import { DefaultRoles, ROLE_SAVED_MS } from '../../src/renderer/workbench/DispatchRoles.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { dismiss } from '../../src/renderer/workbench/monitor/dismissed.ts'
import { nativePoints } from '../../src/renderer/workbench/monitor/stuck.ts'
import type { MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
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
  const store = new Map(groups.map(item => [item.key, { key: item.key, messages: [], runs: [], outside: [], tasks: [], ...chats[item.key] } satisfies GroupChat]))
  const api = {
    store, list: groups,
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [...api.list] })),
    /** 总看板上的事。 */
    boardItems: [] as BoardItem[],
    board: vi.fn<DispatchBridge['board']>(async (): Promise<BoardSnapshot | null> => ({ at: Date.now(), items: [...api.boardItems] })),
    decisions: vi.fn<DispatchBridge['decisions']>(async () => ({ at: Date.now(), items: [] })),
    recap: vi.fn<DispatchBridge['recap']>(async () => null),
    effect: vi.fn<DispatchBridge['effect']>(async () => null),
    chat: vi.fn<DispatchBridge['chat']>(async key => { const chat = store.get(key); return chat ? { ...chat, messages: [...chat.messages], runs: [...chat.runs], outside: [...chat.outside], tasks: [...chat.tasks] } : null }),
    say: vi.fn<DispatchBridge['say']>(async (key, text, answer, files, look, _named, task) => {
      // 和后台一样：点选项的不看 look，照问那一题时的来。
      const chat = store.get(key)!, ask = chat.messages.find(item => item.id === answer), only = ask ? lookOf(chat.messages, ask) : look === true
      chat.messages.push(msg('me', 'say', text, 0, { ...answer !== undefined && { answer }, ...files && { files: files.map(id => api.saved.get(id)!) }, ...only && { look: true as const }, ...task !== undefined && { task } })); return 'ok' }),
    /** 存下的附件；图片的缩略图就是它的 id。 */
    saved: new Map<string, GroupFile>(),
    attach: vi.fn<DispatchBridge['attach']>(async (_key, file) => {
      const saved: GroupFile = { id: `f${api.saved.size + 1}`, name: file.name, kind: file.type.startsWith('image/') ? 'image' : 'file', size: file.size }
      api.saved.set(saved.id, saved); return saved }),
    preview: vi.fn<DispatchBridge['preview']>(async id => api.saved.get(id)?.kind === 'image' ? `data:image/png;base64,${id}` : null),
    openFile: vi.fn<DispatchBridge['openFile']>(async () => true),
    openResult: vi.fn<DispatchBridge['openResult']>(async () => true),
    discard: vi.fn<DispatchBridge['discard']>(async () => true),
    hearing: undefined as ((text: string, done?: boolean) => void) | undefined,
    listen: vi.fn<DispatchBridge['listen']>(async () => 'ok'),
    stopListening: vi.fn<DispatchBridge['stopListening']>(async () => ({ text: '' })),
    onHearing: vi.fn<DispatchBridge['onHearing']>(listener => { const own = (text: string, done = false) => listener(text, done); api.hearing = own; return () => { if (api.hearing === own) api.hearing = undefined } }),
    halt: vi.fn<DispatchBridge['halt']>(async () => true),
    // 假的压缩：压到 2.1 万，记下这一次。
    compact: vi.fn<DispatchBridge['compact']>(async key => {
      const chat = store.get(key)!, before = chat.context
      if (before) chat.context = { ...before, used: 21_000, compactions: (before.compactions ?? 0) + 1, last: { at: Date.now(), before: before.used, after: 21_000, auto: false } }
      return 'ok'
    }),
     detail: vi.fn<DispatchBridge['detail']>(async id => ({ run: [...store.values()].flatMap(chat => chat.runs).find(item => item.id === id) ?? run(id, 'done', { endedAt: now - 5 * min }),
      task: '按优惠券减钱，见 [说明](https://example.com/a) ![图](https://example.com/b.png)', report: '都改好了。' })),
    stop: vi.fn<DispatchBridge['stop']>(async () => 'stopped'),
    changes: vi.fn<DispatchBridge['changes']>(async () => null),
    changeText: vi.fn<DispatchBridge['changeText']>(async () => null),
    commitChanges: vi.fn<DispatchBridge['commitChanges']>(async () => ({ state: 'failed' })),
    // 假的另开一件事：清单里多一件正在准备的，聊天里记下第一句。
    openThing: vi.fn<DispatchBridge['openThing']>(async (key, text, files, look, _named, id) => {
      const made = `${key}#${api.list.filter(item => item.thing).length + 1}`
      api.list = [...api.list, { key: made, name: key, dir: `/Users/me/.things/${made}`, busy: true, waiting: false, thing: { parent: key, title: text.length > 12 ? text.slice(0, 12) + '…' : text, state: 'preparing', openedAt: Date.now(), ...id !== undefined && { first: id } } }]
      store.set(made, { key: made, messages: [msg('me', 'say', text, 0, { ...files && { files: files.map(id => api.saved.get(id)!) }, ...look && { look: true as const } })], runs: [], outside: [], tasks: [] })
      return { state: 'ok', key: made }
    }),
    mergeThing: vi.fn<DispatchBridge['mergeThing']>(async () => ({ state: 'failed' })),
    dropThing: vi.fn<DispatchBridge['dropThing']>(async () => true),
    rules: vi.fn<DispatchBridge['rules']>(async () => []),
    /** 分工配置；null 表示派活脚本还不会读，入口不出现。 */
    roleSnap: null as RolesSnapshot | null,
    roles: vi.fn<DispatchBridge['roles']>(async () => api.roleSnap),
    // 假的保存：改掉那一行，恢复默认就回到最初那份。
    setRole: vi.fn<DispatchBridge['setRole']>(async (id, choice) => {
      const first = roleDefaults().roles.find(role => role.id === id)!
      api.roleSnap = { ...api.roleSnap!, roles: api.roleSnap!.roles.map(role => role.id !== id ? role : choice
        ? { id, agent: role.agent, ...role.context !== undefined && { context: role.context }, ...choice, changed: true }
        : { ...first, ...role.context !== undefined && { context: defaultContextLimit } }) }
      return api.roleSnap
    }),
  }
  return api
}
const role = (id: RoleId, model: string, effort: string, more: Partial<RoleSetting> = {}): RoleSetting => ({ id, agent: id.startsWith('claude') ? 'claude' : id.startsWith('codex') ? 'codex' : 'antigravity', model, effort, changed: false, ...more })
/** 接口给的顺序故意打乱，页面要自己按三家和角色排好。 */
const roleDefaults = (): RolesSnapshot => ({
  roles: [
    role('agy-copy', 'gemini-4-carbon', ''), role('agy-plan', 'gemini-4-neon', 'high'), role('agy-read', 'gemini-4-argon', 'medium'), role('agy-write', 'gemini-4-neon', 'low'),
    role('codex-review', 'gpt-6.3-astra', 'xhigh'), role('codex-read', 'gpt-6.3-astra', 'high'), role('codex-write', 'gpt-6.3-astra', 'high'),
    role('claude-ui', 'default', ''), role('claude-lead', 'claude-opus-5-5', 'default'),
  ],
  models: {
    claude: [{ id: 'default', name: '跟 Claude 的设置走', efforts: [] }, { id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'claude-fable-5-2', name: 'Fable 5.2', efforts: ['default', 'low', 'high'] }],
    codex: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gpt-6.3-mini', name: 'GPT-6.3 Mini', efforts: ['low', 'medium'] }],
    antigravity: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] }, { id: 'gemini-4-argon', name: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'] }, { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: [] }],
  },
})
const rolesButton = () => within(screen.getByRole('navigation', { name: t('dispatch.groups') })).queryByRole('button', { name: t('dispatch.roles') })
const modelBox = (name: string) => screen.getByRole('combobox', { name: t('dispatch.roleModelLabel', { role: name }) }) as HTMLSelectElement
const effortBox = (name: string) => screen.queryByRole('combobox', { name: t('dispatch.roleEffortLabel', { role: name }) }) as HTMLSelectElement | null
const optionTexts = (box: HTMLSelectElement) => [...box.options].map(option => option.textContent)
const shown = (box: HTMLSelectElement | null) => box && box.selectedOptions[0]?.textContent
const rowOf = (name: string) => modelBox(name).closest('li')!
async function defaultPage(api: ReturnType<typeof bridge>) {
  const back = vi.fn()
  const page = render(<DefaultRoles bridge={api} t={t} onBack={back} />)
  await settle()
  return { ...page, back }
}
async function openRoles(change: (snap: RolesSnapshot) => RolesSnapshot = snap => snap) {
  const api = bridge([group('网店'), group('知识库')])
  api.roleSnap = change(roleDefaults())
  const page = await defaultPage(api)
  return { api, page }
}
const foreground = (on: boolean) => act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) })
const visible = (on: boolean) => act(() => { document.documentElement.dataset.visible = String(on); window.dispatchEvent(new Event('monitor-visible')) })
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const input = () => screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement
const type = (text: string) => fireEvent.change(input(), { target: { value: text } })
/** 群页面里的一件事。 */
const blockAt = (id: string) => [...document.querySelectorAll<HTMLElement>('[data-block]')].find(node => node.dataset.block === id)
const block = (title: string) => screen.getByRole('region', { name: title })
/** 摊开着的每件事：状态、名字。 */
const blocks = () => [...document.querySelectorAll<HTMLElement>('[data-block]:not([data-bare])')].map(node => [node.dataset.look, node.querySelector('h3')!.textContent])
/** 按天收起的那些，一行一件。 */
const press = async (find: () => HTMLElement | null) => { const button = find()!; await act(async () => { fireEvent.click(button) }) }
const olds = () => screen.queryAllByRole('button').filter(button => /\b_old_/u.test(button.parentElement!.className))
/** 把「看过程」都点开。 */
const openLogs = () => { for (const button of screen.queryAllByRole('button', { name: /^看过程/u, expanded: false })) fireEvent.click(button) }
/** 过程里和正在干的每一条。 */
const feedText = () => { openLogs(); return screen.queryAllByRole('article').map(item => item.textContent) }
const asks = () => [...document.querySelectorAll<HTMLElement>('[data-msg][data-kind="ask"]')]
/** 没送到的那句上的「放回输入框」，和写着原话的那一块。 */
const putBack = () => screen.getByRole('button', { name: t('dispatch.unsent.back') }) as HTMLButtonElement
const lostText = () => screen.getByRole('group', { name: t('dispatch.unsent.title') }).querySelector('blockquote')!.textContent
const picker = () => screen.getByRole('combobox', { name: t('dispatch.sayTo') }) as HTMLSelectElement
/** 说给哪件事；不带名字是新的一件。 */
const aim = (title?: string) => { const option = [...picker().options].find(item => item.textContent === (title === undefined ? t('dispatch.sayTo.new') : t('dispatch.sayTo.old', { title })))!; fireEvent.change(picker(), { target: { value: option.value } }) }
const aimed = () => picker().selectedOptions[0]!.textContent
/** 整个项目的入口和用量收在「更多」里：先点开再找。 */
const menu = () => { const more = screen.queryByRole('button', { name: t('dispatch.group.more') }); if (more?.getAttribute('aria-expanded') === 'false') fireEvent.click(more); return more && document.getElementById(more.getAttribute('aria-controls')!) }
const nav = () => within(screen.getByRole('navigation', { name: t('dispatch.groups') }))
/** 群清单里某个群那一行（第一行是「全部项目」）。 */
const groupButton = (name: string) => nav().getAllByRole('listitem').slice(1).map(item => within(item).getByRole('button')).find(button => button.querySelector('strong')?.textContent === name)!
/** 打开调度页。进来默认停在「全部项目」；这一个测试里第一次打开时，按 into 点进一个群（默认是等回话的群，没有就是第一个），换页再回来不点。 */
async function open(api: ReturnType<typeof bridge>, into: string | null = (api.list.find(item => item.waiting) ?? api.list[0])?.key ?? null) {
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  if (!entered && into !== null) { fireEvent.click(groupButton(api.list.find(item => item.key === into)!.name)); await settle() }
  entered = true
  return page
}
let entered = false
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory(); seq = 0; entered = false })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; delete document.documentElement.dataset.visible; vi.useRealTimers() })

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

/** 后台会说哪个群变了：say 就是它说的那一声。 */
function telling(api: ReturnType<typeof bridge>) {
  const heard = new Set<(key: string) => void>()
  const onGroupChanged = vi.fn<NonNullable<DispatchBridge['onGroupChanged']>>(listener => { heard.add(listener); return () => { heard.delete(listener) } })
  return Object.assign(api, { heard, onGroupChanged, tell: (key: string) => act(() => { for (const listener of [...heard]) listener(key) }) })
}

it('后台说群有变化：0.15 秒内就取，连着变 20 次合并着取；别的群变了不取这个群；离开页面不再听', async () => {
  const api = telling(bridge([group('网店'), group('知识库')], { 网店: { messages: [msg('codex', 'report', '改好了。', 3)] } }))
  const page = await open(api, '网店')
  const counts = () => [api.groups, api.board, api.chat].map(item => item.mock.calls.length)
  const start = counts()
  api.store.get('网店')!.messages.push(msg('codex', 'report', '又改了一处。', 0))
  api.tell('网店')
  await tick(GROUP_CHANGED_MS - 1)
  expect(counts()).toEqual(start)
  await tick(1)
  expect(counts()).toEqual(start.map(n => n + 1))
  expect(feedText().join()).toContain('又改了一处。')

  for (let n = 0; n < 20; n++) { api.store.get('网店')!.messages.push(msg('codex', 'report', `第 ${n} 条。`, 0)); api.tell('网店'); await tick(20) }
  await tick(GROUP_CHANGED_MS)
  expect(api.chat.mock.calls.length - start[2]! - 1).toBeLessThanOrEqual(4)
  expect(feedText().join()).toContain('第 19 条。')

  const [groups, , chats] = counts()
  api.tell('知识库')
  await tick(GROUP_CHANGED_MS)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([groups! + 1, chats])
  page.unmount()
  expect(api.heard.size).toBe(0)
  await tick(DISPATCH_REFRESH_MS * 3)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([groups! + 1, chats])
})

it('后台漏说了一次，2 秒内定时取会补上', async () => {
  const api = telling(bridge([group('网店')], { 网店: { messages: [msg('codex', 'report', '改好了。', 3)] } }))
  await open(api)
  api.store.get('网店')!.messages.push(msg('codex', 'report', '没人说的这一条。', 0))
  await tick(CHAT_REFRESH_MS)
  expect(feedText().join()).toContain('没人说的这一条。')
  expect(api.chat).toHaveBeenCalledTimes(2)
})

it('窗口看得见但不在前面：后台一说就更新，有活在跑才另外每 10 秒取一次；看不见时全停，回来马上取', async () => {
  const api = telling(bridge([group('网店')], { 网店: { messages: [msg('codex', 'report', '改好了。', 3)] } }))
  await open(api)
  visible(true)
  foreground(false)
  await settle()
  const counts = () => [api.groups, api.board, api.chat].map(item => item.mock.calls.length)
  const idle = counts()
  await tick(SIDE_REFRESH_MS * 3)
  expect(counts()).toEqual(idle)

  api.list = [group('网店', { busy: true })]
  api.store.get('网店')!.messages.push(msg('codex', 'report', '放在旁边也看得到。', 0))
  api.tell('网店')
  await tick(GROUP_CHANGED_MS)
  expect(counts()).toEqual(idle.map(n => n + 1))
  expect(feedText().join()).toContain('放在旁边也看得到。')
  await tick(SIDE_REFRESH_MS)
  expect(counts()).toEqual(idle.map(n => n + 2))
  await tick(SIDE_REFRESH_MS)
  expect(counts()).toEqual(idle.map(n => n + 3))

  visible(false)
  expect(api.heard.size).toBe(0)
  await tick(SIDE_REFRESH_MS * 3)
  expect(counts()).toEqual(idle.map(n => n + 3))
  visible(true)
  await settle()
  expect(counts()).toEqual(idle.map(n => n + 4))
})

it('几天前的派活，详情里写清是哪天；记录有几行读不出来，群里写明', async () => {
  const day = 86_400_000, old = { ...run('codex-worker/a', 'done'), startedAt: now - 3 * day - 10 * min, lastAt: now - 3 * day, endedAt: now - 3 * day }
  const api = bridge([group('网店')], { 网店: { messages: [msg('me', 'say', '弄快点', 50)], lost: 2, outside: [old] } })
  api.detail.mockResolvedValue({ run: old, task: '改首页', report: '改好了' })
  await open(api)
  expect(screen.getByText(t('dispatch.group.lost', { n: 2 }))).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.outside', { n: 1 }) }))
  const row = screen.getByRole('button', { name: t('dispatch.outside.open', { title: old.title }) })
  expect(row.textContent).toContain(t('dispatch.returned', { time: stampText(old.endedAt, now, t) }))
  fireEvent.click(row)
  await settle()
  const text = screen.getByRole('complementary', { name: t('dispatch.drawer') }).textContent!
  for (const key of ['dispatch.sent', 'dispatch.returned'] as const) expect(text).toContain(t(key, { time: stampText(key === 'dispatch.sent' ? old.startedAt : old.endedAt, now, t) }))
  expect(stampText(old.endedAt, now, t)).toContain(t('dispatch.date', { m: 12, d: 14 }))
})

it('放在旁边看时，开着的细节和「自动开工」的提醒也跟着更新', async () => {
  const api = telling(bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 50)], runs: [run('codex-worker/a')] } }))
  await open(api)
  await press(() => screen.getByRole('button', { name: t('dispatch.detail') }))
  await settle()
  visible(true)
  foreground(false)
  await settle()
  const before = [api.detail.mock.calls.length, api.rules.mock.calls.length]
  api.list = [group('网店')]
  api.store.get('网店')!.runs = []
  api.tell('网店')
  await tick(GROUP_CHANGED_MS)
  expect([api.detail.mock.calls.length, api.rules.mock.calls.length]).toEqual(before.map(n => n + 1))
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') }).textContent).toContain(t('dispatch.returned', { time: '14:55' }))
  // 细节可能是从「全部项目」点开的别的群的活：哪个群变了都取；「自动开工」只管这个群。
  api.tell('知识库')
  await tick(GROUP_CHANGED_MS)
  expect([api.detail.mock.calls.length, api.rules.mock.calls.length]).toEqual([before[0]! + 2, before[1]! + 1])
})

it('后台没有这项通知时，窗口不在前面就停，和原来一样', async () => {
  const api = bridge([group('网店', { busy: true })])
  await open(api)
  visible(true)
  foreground(false)
  await tick(SIDE_REFRESH_MS * 3)
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([1, 1])
})

it('刚发出、后台还没收下的话：左边那个群马上写「在干活」，没送到就一起撤掉', async () => {
  const api = bridge([group('网店'), group('知识库')])
  await open(api, '网店')
  const busy = (name: string) => groupButton(name).textContent!.includes(t('dispatch.groupBusy'))
  let answer!: (value: 'ok' | 'failed') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  type('改首页')
  await press(() => screen.getByRole('button', { name: t('dispatch.say.send') }))
  expect([busy('网店'), busy('知识库')]).toEqual([true, false])
  await act(async () => { answer('failed') })
  expect(busy('网店')).toBe(false)
  expect(input().value).toBe('改首页')
})

/** 后台先把话记进群里，过一会儿才回「收下」：done 是它回的那一下。 */
function slow(api: ReturnType<typeof bridge>) {
  const real = api.say.getMockImplementation()!, wait: { done: (state?: 'ok' | 'failed') => Promise<void> } = { done: async () => {} }
  api.say.mockImplementationOnce(async (...args) => { await real(...args); return new Promise(resolve => { wait.done = (state = 'ok') => act(async () => { resolve(state) }) }) })
  return wait
}
const times = (text: string) => { openLogs(); return [...document.querySelectorAll<HTMLElement>('article[data-mine]')].filter(item => item.textContent!.includes(text)).length }

it('后台先记下这句话、过一会儿才回「收下」：群里只有一条，那件事一直写着在做；以前说过的同一句不算', async () => {
  const messages = [msg('me', 'say', '改首页', 30), msg('me', 'say', '改成蓝色', 20), msg('claude', 'summary', '改好了。', 10)]
  const chat = { messages, get tasks() { return groupTasks(messages, []) } }
  const api = telling(bridge([group('网店')], { 网店: chat }))
  await open(api)
  aim('改首页')
  const wait = slow(api), before = times('改成蓝色')
  type('改成蓝色')
  await press(() => screen.getByRole('button', { name: t('dispatch.say.send') }))
  expect(times('改成蓝色')).toBe(before + 1)
  const looks = blocks()
  api.tell('网店')
  await tick(GROUP_CHANGED_MS)
  expect(api.chat).toHaveBeenCalledTimes(2)
  expect(times('改成蓝色')).toBe(before + 1)
  expect(document.querySelectorAll('[data-mine][data-wait]')).toHaveLength(0)
  expect(blocks()).toEqual(looks)
  await wait.done()
  await settle()
  expect(times('改成蓝色')).toBe(before + 1)
  expect(api.say).toHaveBeenCalledTimes(1)
})

it('新的一件也只有一块；这时接着写的话跟着它，不说它没了，收下以后就能发', async () => {
  const api = telling(bridge([group('网店')]))
  await open(api)
  const wait = slow(api)
  type('改首页')
  await press(() => screen.getByRole('button', { name: t('dispatch.say.send') }))
  type('按钮大一点')
  const send = () => screen.getByRole('button', { name: t('dispatch.say.send') }) as HTMLButtonElement
  const note = document.body.textContent!.includes(t('dispatch.sayTo.waitNote'))
  expect([note, blocks()]).toEqual([true, [['running', '改首页']]])
  api.tell('网店')
  await tick(GROUP_CHANGED_MS)
  expect([blocks(), olds().length]).toEqual([[['running', '改首页']], 0])
  expect(document.body.textContent).toContain(t('dispatch.sayTo.waitNote'))
  expect(aimed()).toBe(t('dispatch.sayTo.wait'))
  await wait.done()
  await settle()
  expect(aimed()).toBe(t('dispatch.sayTo.old', { title: '改首页' }))
  await press(send)
  expect(api.say.mock.calls.at(-1)).toEqual(['网店', '按钮大一点', undefined, undefined, false, undefined, api.store.get('网店')!.messages[0]!.id, expect.any(String)])
})

it('连说两句一样的：各认各的，后一句先收下也不会少一条', async () => {
  const api = telling(bridge([group('网店')], { 网店: { messages: [msg('me', 'say', '改首页', 30)] } }))
  await open(api)
  aim('改首页')
  const send = async () => { type('再大一点'); await press(() => screen.getByRole('button', { name: t('dispatch.say.send') })) }
  const wait = slow(api)
  await send()
  api.tell('网店')
  await tick(GROUP_CHANGED_MS)
  expect(times('再大一点')).toBe(1)
  let done!: () => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { done = () => resolve('ok') }))
  await send()
  expect(times('再大一点')).toBe(2)
  await act(async () => { done() })
  await settle()
  expect(times('再大一点')).toBe(2)
  await wait.done()
  await settle()
  expect(times('再大一点')).toBe(2)
})

it('另开的一件已经在清单里、后台还没回「收下」：只有一块，原话还在', async () => {
  const api = telling(bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 50)], runs: [run('codex-worker/a')] } }))
  await open(api)
  const real = api.openThing.getMockImplementation()!
  let done!: () => void
  api.openThing.mockImplementationOnce(async (...args) => { const made = await real(...args); return new Promise(resolve => { done = () => resolve(made) }) })
  const mine = () => blocks().filter(([, title]) => title!.startsWith('把结算页'))
  aim()
  type('把结算页改成一步，原来那三步先留着，我看过再删')
  await press(() => screen.getByRole('button', { name: t('dispatch.say.send') }))
  expect(mine()).toHaveLength(1)
  api.tell('网店')
  await tick(GROUP_CHANGED_MS)
  expect(mine()).toHaveLength(1)
  expect(blockAt('网店#1')!.textContent).toContain('原来那三步先留着，我看过再删')
  await act(async () => { done() })
  await settle()
  expect(mine()).toHaveLength(1)
  expect(api.openThing).toHaveBeenCalledTimes(1)
})

it('群清单照接口的顺序列：最后一句、时间和状态；先看等回话的群', async () => {
  const api = bridge([
    group('书店', { last: msg('claude', 'summary', '全做完了。不用你做什么', 100) }),
    group('shop', { busy: true, last: msg('codex', 'say', '正在核对', 5) }),
    group('总指挥', { busy: true, waiting: true, last: msg('claude', 'ask', '要不要只显示 30 天？', 1) }),
    group('旧项目', { last: msg('me', 'say', '收拾一下', 60 * 26) }),
    group('新的'),
  ])
  const page = await open(api)
  const rows = within(page.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('listitem').slice(1)
  expect(rows.map(item => item.textContent)).toEqual(['书书店13:20Claude Code全做完了。', 'Sshop14:55Codex正在核对在干活', '总总指挥14:59Claude Code要不要只显示 30 天？等你拍板', '旧旧项目昨天总指挥收拾一下', '新新的说一句就开工'])
  expect(within(rows[2]!).getByRole('button').getAttribute('aria-current')).toBe('true')
  expect(page.getByRole('region', { name: '总指挥' })).toBeTruthy()
  fireEvent.click(within(rows[4]!).getByRole('button'))
  await settle()
  // 空群写一句怎么用，输入框直接能打字。
  expect(page.getByRole('heading', { name: t('dispatch.empty.title') })).toBeTruthy()
  expect(document.activeElement).toBe(input())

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
  expect(api.say).toHaveBeenCalledWith('网店', '做个优惠券', undefined, undefined, false, undefined, 'new', expect.any(String))
  // 还没送到就已经显示出来，输入框也空了。
  expect(blocks()).toEqual([['running', '做个优惠券']])
  expect(feedText()).toEqual(['总总指挥15:00做个优惠券'])
  expect(input().value).toBe('')
  api.store.get('网店')!.messages.push(msg('me', 'say', '做个优惠券', 0))
  const before = [api.groups.mock.calls.length, api.chat.mock.calls.length]
  await act(async () => { sent('ok') })
  await settle()
  expect([api.groups.mock.calls.length, api.chat.mock.calls.length]).toEqual([before[0]! + 1, before[1]! + 1])
  expect(blocks()).toEqual([['idle', '做个优惠券']])
  expect(feedText()).toEqual(['总总指挥15:00做个优惠券'])
  // 只有这一件没做完，接下来的话默认接着它说。
  const said = api.store.get('网店')!.messages[0]!.id
  expect(aimed()).toBe('接着「做个优惠券」')
  for (const [result, reason] of [['not-installed', '没发出去：这台电脑还没装 Claude Code。装好后再点发送。急的话在消息里加上 @Codex 或 @Antigravity 再发一次。'], ['signed-out', '没发出去：Claude Code 还没登录。先登录好，回来再点发送。急的话在消息里加上 @Codex 或 @Antigravity 再发一次。'], ['folder-missing', '没发出去：找不到这个项目的文件夹了。请把文件夹放回原处后再试。'], ['limit', t('dispatch.say.limit')], ['checking', t('dispatch.say.checking')], ['failed', '没发出去，再发一次。']] as const) {
    api.say.mockResolvedValueOnce(result)
    type('  再加个满减  ')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发送/u })) })
    expect(api.say).toHaveBeenLastCalledWith('网店', '再加个满减', undefined, undefined, false, undefined, said, expect.any(String))
    expect(screen.getByRole('alert').textContent).toBe(reason)
    expect(input().value).toBe('再加个满减')
    expect(feedText()).toHaveLength(1)
  }
  // 接着改字，原因就收起。
  type('再加个满减吧')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('拍板先写一句问题，再列选项，第一个是推荐的，背景收起；点了等于在群里说这句话，回过之后卡片消失', async () => {
  const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [
    msg('me', 'say', '弄快点', 20), msg('claude', 'ask', '旧问题？', 18, { options: ['早先的选项'] }), msg('me', 'say', '按你说的', 17),
    msg('claude', 'ask', '**要不要只显示 30 天？**\n**只显示 30 天**：打开快一倍。\n**全部显示**：还是现在这么慢。\n背景：表里有两年的记录。', 2, { options: ['只显示 30 天', '全部显示'] })] } })
  await open(api)
  expect(screen.queryByRole('button', { name: '选「早先的选项」' })).toBeNull()
  expect(asks()).toHaveLength(1)
  const ask = asks()[0]!
  expect(within(ask).getByRole('heading', { level: 4 }).textContent).toBe('要不要只显示 30 天？')
  expect(within(ask).getAllByRole('listitem').map(item => item.textContent)).toEqual(['只显示 30 天推荐打开快一倍。选这个', '全部显示还是现在这么慢。选这个'])
  expect(within(ask).getAllByRole('button', { name: /^选「/u }).map(button => [button.getAttribute('aria-label'), button.hasAttribute('data-solid')])).toEqual([['选「只显示 30 天」', true], ['选「全部显示」', false]])
  expect(document.getElementById(within(ask).getByRole('button', { name: '选「全部显示」' }).getAttribute('aria-describedby')!)!.textContent).toBe('还是现在这么慢。')
  expect(ask.textContent).not.toContain('两年的记录')
  fireEvent.click(within(ask).getByRole('button', { name: /^看背景/u }))
  expect(ask.textContent).toContain('两年的记录')
  type('写了一半')
  await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: '选「全部显示」' })) })
  await settle()
  expect(api.say).toHaveBeenCalledWith('网店', '全部显示', api.store.get('网店')!.messages[3]!.id)
  expect(asks()).toEqual([])
  openLogs()
  expect(screen.getAllByRole('article').at(-2)!.getAttribute('data-kind')).toBe('asked')
  expect(feedText().at(-1)).toBe('总总指挥15:00全部显示')
  // 点选项不动输入框里写了一半的话。
  expect(input().value).toBe('写了一半')
})

it('旧格式的拍板：没有选项后果、没有选项，都照原文显示，能直接回一句', async () => {
  const api = bridge(undefined, { 网店: { messages: [msg('me', 'say', '看看库存', 9), msg('claude', 'ask', '要改哪一版？\n我建议新版。', 5, { options: ['新版', '旧版'] })] } })
  await open(api)
  expect(within(asks()[0]!).getAllByRole('listitem').map(item => item.textContent)).toEqual(['新版推荐选这个', '旧版选这个'])
  api.store.get('网店')!.messages.push(msg('me', 'say', '新版', 1, { answer: api.store.get('网店')!.messages[1]!.id }), msg('claude', 'ask', '库存低于几件时提醒？', 0, { id: 'q' }))
  await tick(CHAT_REFRESH_MS)
  expect(asks()[0]!.textContent).toBe('库存低于几件时提醒？')
  expect(input().placeholder).toBe(t('dispatch.sayTo.ask'))
  type('五件')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '五件', 'q', undefined, false, undefined, api.store.get('网店')!.messages[0]!.id)
})

it('两个问题同时等着时，点哪个回哪个，另一个还留着；自己打字只关最近一道', async () => {
  const api = bridge(undefined, { 网店: { messages: [msg('claude', 'ask', '清空测试库吗？', 5, { options: ['同意'] }), msg('claude', 'ask', '清空生产库吗？', 4, { options: ['同意'] })] } })
  await open(api)
  const [first, second] = api.store.get('网店')!.messages.map(message => message.id)
  expect(second).not.toBe(first)
  // 自己打字只关最近一道，早先那一道还留着按钮。
  type('进度怎么样了？')
  fireEvent.keyDown(input(), { key: 'Enter' })
  await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店', '进度怎么样了？', second, undefined, false)
  expect(asks().map(item => item.dataset.msg)).toEqual([first])
  // 再点第一道题的选项，把剩下那一道也关掉。
  await act(async () => { fireEvent.click(within(asks()[0]!).getByRole('button', { name: '选「同意」' })) })
  await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店', '同意', first)
  expect(screen.queryByRole('button', { name: '选「同意」' })).toBeNull()
})

it('太长的话不发也不截；没发出去的单独留着，不动新写的，一个字不少', async () => {
  const api = bridge(), long = '长'.repeat(maxGroupText - 1), reply = Promise.withResolvers<'failed'>()
  await open(api)
  api.say.mockReturnValueOnce(reply.promise)
  type(long)
  fireEvent.keyDown(input(), { key: 'Enter' })
  aim()
  type('先别发布')
  await act(async () => { reply.resolve('failed') })
  expect(input().value).toBe('先别发布')
  type('')
  await act(async () => { fireEvent.click(putBack()) })
  expect(input().value).toBe(long)
  type(long + '\n先别发布')
  expect(screen.getByRole('alert').textContent).toBe('太长了，一次最多 8000 字，现在 8004 字。删短一些，或分几次说。')
  expect((screen.getByRole('button', { name: /^发送/u }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(input().value).toBe(long + '\n先别发布')
})

it('旧通知和记住的旧群都回到列表，不读取旧群、不替用户选择别的群', async () => {
  const api = bridge([group('网店')])
  const first = await open(api)
  first.unmount()
  api.chat.mockClear()
  api.list = [group('资料册')]
  const page = await open(api)
  const view = () => page.container.querySelector('[data-monitor-region="dispatch"]')!.getAttribute('data-view')
  expect(view()).toBe('list')
  expect(api.chat).not.toHaveBeenCalled()
  fireEvent.click(groupButton('资料册'))
  await settle()
  expect(view()).toBe('chat')
  api.groups.mockResolvedValue({ at: now, groups: api.list, focus: { key: '网店', at: now } })
  await tick(DISPATCH_REFRESH_MS)
  expect(view()).toBe('list')
  expect(groupButton('资料册').getAttribute('aria-current')).toBeNull()
  expect(api.chat.mock.calls.every(([key]) => key === '资料册')).toBe(true)
})

it('点了系统通知进来，切到发通知的那个群；同一次通知只切一回', async () => {
  const api = bridge([group('网店'), group('总指挥')])
  await open(api)
  expect(screen.getByRole('heading', { level: 2, name: '网店' })).not.toBeNull()
  const focus = { key: '总指挥', at: now }
  api.groups.mockImplementation(async () => ({ at: Date.now(), groups: [...api.list], focus }))
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS) })
  expect(screen.getByRole('heading', { level: 2, name: '总指挥' })).not.toBeNull()
  await act(async () => { fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: /网店/u })) })
  await act(async () => { await vi.advanceTimersByTimeAsync(DISPATCH_REFRESH_MS) })
  expect(screen.getByRole('heading', { level: 2, name: '网店' })).not.toBeNull()
})

it('群清单和聊天之间能拖动调宽：记住拖到的宽度，两头有限度，双击回到默认', async () => {
  localStorage.clear()
  // 页面和消息列表各有一个尺寸监听，尺寸变了都要叫到。
  const watching: (() => void)[] = [], resized = () => { for (const run of watching) run() }
  vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { watching.push(run) } observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }))
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  const page = await open(bridge())
  act(() => resized())
  const bar = () => page.getByRole('separator', { name: t('resize.groups') })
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
  openLogs()
  const [plan, failed, stopped, said] = screen.getAllByRole('article')
  expect(within(plan!).getAllByRole('term').map(item => item.textContent)).toEqual(['Antigravity', 'Codex', '我自己'])
  expect(within(plan!).getAllByRole('definition').map(item => item.textContent)).toEqual(['先查清慢在哪', '改掉', '做界面'])
  expect(failed!.querySelector('a, img, [role="link"]')).toBeNull()
  expect(failed!.textContent).toContain('没改成，见')
  expect(failed!.querySelector('li code')?.textContent).toBe('a.ts')
  expect([plan, failed, stopped, said].map(item => item!.querySelector('p span[data-s]')?.textContent)).toEqual(['分工', '出错', '已停下', undefined])
})

it('Claude 同一步做了 10 秒以上，后面写已经多久；换了一步重新算，没带几点开始的不写', async () => {
  const claude = { text: '正在跑命令', startedAt: now - 3 * min, lastAt: now, stepAt: now - 7_500 }
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 3)], claude } })
  await open(api)
  const line = () => document.querySelector('[data-kind=live] [data-live] p')!.textContent
  expect(line()).toBe('正在跑命令')
  await tick(2_000)
  expect(line()).toBe('正在跑命令')
  await tick(1_000)
  expect(line()).toBe('正在跑命令 · 已经 10 秒')
  await tick(30_000)
  expect(line()).toBe('正在跑命令 · 已经 40 秒')
  await tick(50_000)
  expect(line()).toBe('正在跑命令 · 已经 1 分钟')
  api.store.get('网店')!.claude = { ...claude, text: '正在想', stepAt: Date.now() }
  await tick(CHAT_REFRESH_MS)
  expect(line()).toBe('正在想')
  await tick(10_000)
  expect(line()).toBe('正在想 · 已经 12 秒')
  api.store.get('网店')!.claude = { text: '在做界面', startedAt: now - 3 * min, lastAt: now }
  await tick(CHAT_REFRESH_MS + 20_000)
  expect(line()).toBe('在做界面')
})

it('「已经多久」每秒只换那几个字，不重画整页；窗口看得见就接着走，看不见就停', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 3)], claude: { text: '正在跑命令', startedAt: now - 3 * min, lastAt: now, stepAt: now - 20_000 } } })
  let drawn = 0
  render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={(key, params) => { if (key === 'dispatch.groups') drawn++; return t(key, params) }} />)
  await settle()
  fireEvent.click(groupButton('网店'))
  await settle()
  const line = () => document.querySelector('[data-kind=live] [data-live] p')!.textContent
  // 不在前面时不定时取数，画面只剩这几个字在变。
  visible(true)
  foreground(false)
  await settle()
  const before = drawn
  await tick(20_000)
  expect(line()).toBe('正在跑命令 · 已经 40 秒')
  expect(drawn).toBe(before)
  visible(false)
  expect(vi.getTimerCount()).toBe(0)
  await tick(20_000)
  expect(line()).toBe('正在跑命令 · 已经 40 秒')
  visible(true)
  expect(line()).toBe('正在跑命令 · 已经 1 分钟')
})

it('正在干的每件一条，写在那件事里，内容原地换；很久没动静有提醒；Claude Code 自己那条没有看细节', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 50)], runs: [run('codex-worker/a')], claude: { text: '在做界面', startedAt: now - 12 * min, lastAt: now - min } } })
  await open(api)
  const lives = () => within(block('弄快点')).getAllByRole('article').filter(item => item.dataset.kind === 'live')
  expect(blocks()).toEqual([['running', '弄快点']])
  expect(lives().map(item => item.textContent)).toEqual(['CXCodex在干活14:59 更新打算加在满减之后。在跑测试干了 41 分钟看细节', 'CCClaude Code在干活14:59 更新在做界面干了 12 分钟'])
  const live = lives()[0]!
  const chat = api.store.get('网店')!
  chat.runs = [run('codex-worker/a', 'running', { lastAt: now - 11 * min, steps: [{ at: now - 11 * min, kind: 'say', text: '改完了，准备交回。' }] })]
  chat.messages.push(msg('antigravity', 'report', '查清了。', 0))
  delete chat.claude
  await tick(CHAT_REFRESH_MS)
  expect(lives().map(item => item.textContent)).toEqual(['CXCodex在干活14:49 更新改完了，准备交回。干了 41 分钟▲ 11 分钟没动静看细节'])
  // 中途交回的那句不用翻过程就看得到。
  expect(block('弄快点').textContent).toContain('查清了。')
  // 还是原来那一条，不是新增的。
  expect(lives()[0]).toBe(live)
  fireEvent.click(within(live).getByRole('button', { name: '▲ 11 分钟没动静' }))
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
})

it.each([['check', '写完了，正在验收'], ['review', '验收过了，正在审查']] as const)('脚本在 %s 时卡片和细节都写「%s」，不提没动静', async (gate, text) => {
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('me', 'say', '弄快点', 50)], runs: [run('codex-worker/a', 'running', { gate, lastAt: now - 11 * min, steps: [{ at: now - 11 * min, kind: 'say', text: '改完了，准备交回。' }] })] } })
  await open(api)
  const live = within(block('弄快点')).getAllByRole('article').find(item => item.dataset.kind === 'live')!
  expect(live.textContent).toContain(text)
  expect(live.textContent).not.toContain('没动静')
  fireEvent.click(within(live).getByRole('button', { name: '看细节' }))
  const drawer = screen.getByRole('complementary', { name: t('dispatch.drawer') })
  await tick(0)
  expect(drawer.textContent).toContain(text)
  expect(drawer.textContent).not.toMatch(/没动静|前有动静/u)
})

const talk = (id: string, title: string, cwd: string, ago: number, more: Partial<MonitorSession> = {}): MonitorSession =>
  ({ id, agent: 'claude', surface: 'cli', title, cwd, startedAt: now - 60 * min, status: 'done', prompt: '', steps: [], files: [], activityAt: now - ago * min, ...more })
const note = () => screen.queryByRole('note')
it('另有对话也在改这个项目时，群头下面提示一条，标题点了打开那段对话；群自己和派出去的活不算，没有时什么都不显示', async () => {
  const self = 'claude:/Users/me/.claude/projects/-Users-me-shop/s-网店.jsonl'
  const other = talk('claude:/Users/me/.claude/projects/-Users-me-shop/s-别的.jsonl', '把结算页改成两栏', '/Users/me/网店/.claude/worktrees/a', 3)
  // 群换过一段对话：旧的那段和现在这段都是群自己。
  const sessions = [other, talk(self, '群自己', '/Users/me/网店', 0, { status: 'running' }), talk('claude:/Users/me/.claude/projects/-Users-me-shop/s-旧的.jsonl', '群自己上一段', '/Users/me/网店', 1), talk('codex:1', '派出去的', '/Users/me/网店', 0, { agent: 'codex', surface: 'exec' }), talk('claude:书店', '书店那边', '/Users/me/书店', 1)]
  const opened = vi.fn<(session: MonitorSession) => void>()
  const api = bridge([group('网店', { sessions: ['s-旧的', 's-网店'] }), group('知识库')])
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} sessions={sessions} titleOf={session => session.title} onOpenSession={opened} />)
  await settle()
  fireEvent.click(groupButton('网店'))
  expect(note()!.textContent).toBe('Claude Code 里另有一个对话也在改这个项目：「把结算页改成两栏」，3 分钟前有动静。两边同时改容易撞车，最好等它做完再在这里开工。')
  // 提示在每件事上方；群清单里不加东西。
  expect(note()!.previousElementSibling).toBeNull()
  expect(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).queryByText(/另有/u)).toBeNull()
  fireEvent.click(within(note()!).getByRole('button', { name: '把结算页改成两栏' }))
  expect(opened).toHaveBeenCalledWith(other)

  // 那个对话 10 分钟没动静了，提示收起。
  page.rerender(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} sessions={[{ ...other, activityAt: now - 11 * min }]} titleOf={session => session.title} onOpenSession={opened} />)
  expect(note()).toBeNull()

  // 多个时说有几个，只列最近的两个。
  const many = [talk('codex:a', '甲', '/Users/me/网店', 5, { agent: 'codex', surface: 'desktop' }), talk('claude:b', '乙', '/Users/me/网店', 1), talk('claude:c', '丙', '/Users/me/网店/src', 8)]
  page.rerender(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} sessions={many} titleOf={session => session.title} onOpenSession={opened} />)
  expect(note()!.textContent).toBe('另有 3 个对话也在改这个项目：「乙」、「甲」等。两边同时改容易撞车，最好等它们做完再在这里开工。')
  expect(within(note()!).getAllByRole('button').map(button => button.textContent || button.getAttribute('aria-label'))).toEqual(['乙', '甲', t('dispatch.rival.close')])

  // 别的群的文件夹没人在动，不显示。
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: /知识库/u }))
  await settle()
  expect(screen.getByRole('heading', { level: 2, name: '知识库' })).toBeTruthy()
  expect(note()).toBeNull()
})

it('一件事一块：最近的一件摊开，更早的按天收成一行，点开是那件事，再点收起；过程默认收着', async () => {
  const api = bridge(undefined, { 网店: told([
    msg('me', 'say', '夜间灰字看不清', 1600), msg('claude', 'plan', '我来改', 1599), msg('claude', 'summary', '灰字都提亮了。已经上线', 1550),
    msg('me', 'say', '没总结的事', 100, { task: 'new' }), msg('codex', 'report', '做了一半', 90),
    msg('me', 'say', '弄快点', 20, { task: 'new' }), msg('claude', 'summary', '快了。', 1)]) })
  await open(api)
  expect(blocks()).toEqual([['done', '弄快点']])
  expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual(['弄快点', '今天', '昨天'])
  expect(olds().map(button => button.textContent)).toEqual(['停着没总结的事做了一半13:30', '做完了夜间灰字看不清灰字都提亮了。13:10'])
  expect(within(block('弄快点')).getByRole('button', { name: '看过程（2 条）' }).getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryAllByRole('article')).toEqual([])
  fireEvent.click(olds()[1]!)
  expect(block('夜间灰字看不清').textContent).toContain('灰字都提亮了。')
  fireEvent.click(within(block('夜间灰字看不清')).getByRole('button', { name: '看过程（3 条）' }))
  expect(screen.getAllByRole('article').map(item => item.textContent)).toEqual(['总总指挥12:20夜间灰字看不清'.replace('12:20', '昨天 12:20'), 'CCClaude Code分工昨天 12:21我来改', 'CCClaude Code总结昨天 13:10灰字都提亮了。已经上线'])
  fireEvent.click(olds()[1]!)
  expect(screen.queryByRole('region', { name: '夜间灰字看不清' })).toBeNull()
})

it('汇报右下角有看细节：任务里的链接和图片只当文字；停下这件活要确认，按下后不能重复点，没停下来有提示', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { messages: [msg('antigravity', 'report', '查清了。慢在两处', 9, { run: 'agy-ask/z' })], runs: [run('codex-worker/a')] } })
  const page = await open(api)
  // 做完的活：看交回的报告，没有停下。
  openLogs()
  const article = (kind: string) => screen.getAllByRole('article').find(item => item.dataset.kind === kind)!
  fireEvent.click(within(article('report')).getByRole('button', { name: t('dispatch.detail') }))
  await settle()
  expect(api.detail).toHaveBeenLastCalledWith('agy-ask/z')
  let drawer = page.getByRole('complementary', { name: t('dispatch.drawer') })
  expect(drawer.textContent).toContain('做完')
  expect(drawer.textContent).toContain('都改好了。')
  expect(within(drawer).queryByRole('button', { name: t('dispatch.stop') })).toBeNull()
  fireEvent.click(within(article('live')).getByRole('button', { name: t('dispatch.detail') }))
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
  expect(confirm.textContent).toBe('停下「优惠金额计算」？Codex 会停下这件活，已经改的文件留着。要接着做，再说一句就行。停下先不停')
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

it('刷新时正在看的那条不动：上面多出内容就跟着挪；停在最上面时不挪', async () => {
  let shift = 0
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return (this as HTMLElement).dataset.msg ? new DOMRect(0, 300 + shift, 500, 100) : new DOMRect(0, 0, 500, 400)
  })
  try {
    const api = bridge(undefined, { 网店: { messages: [msg('me', 'say', '弄快点', 9), msg('codex', 'report', '改了一半', 8)] } })
    const page = await open(api)
    openLogs()
    const stream = page.container.querySelector<HTMLElement>('[class*=stream]')!
    const article = screen.getAllByRole('article')[0]!
    let top = 200
    Object.defineProperty(stream, 'scrollTop', { get: () => top, set: value => { top = value } })
    // 他刚点过那条里的内容：以它为准。
    fireEvent.click(within(block('弄快点')).getByRole('button', { name: /^看过程/u })); fireEvent.click(within(block('弄快点')).getByRole('button', { name: /^看过程/u }))
    expect(article).toBeTruthy()
    for (const node of page.container.querySelectorAll('[data-keep]')) node.removeAttribute('data-keep')
    fireEvent.scroll(stream)
    shift = 80
    api.store.get('网店')!.messages.push(msg('codex', 'report', '改好了。', 0))
    await tick(CHAT_REFRESH_MS)
    expect(top).toBe(280)
    top = 0
    fireEvent.scroll(stream)
    shift = 160
    api.store.get('网店')!.messages.push(msg('claude', 'say', '还差一点', 0))
    await tick(CHAT_REFRESH_MS)
    expect(top).toBe(0)
  } finally { rect.mockRestore() }
})

it('点名：点「@」按钮在光标处弹出三家；打 @ 也弹出清单，上下键选、回车是选人不是发送，Esc 收起；消息里的 @名字 上那一家的颜色', async () => {
  // jsdom 没有文字高亮，补一个最小的，只看标了哪些字。
  const marks = new Map<string, Set<Range>>()
  vi.stubGlobal('Highlight', class extends Set<Range> {})
  vi.stubGlobal('CSS', { highlights: marks })
  const api = bridge(undefined, { 网店: { messages: [msg('me', 'say', '@Codex 改一下，@Antigravity 先查', 5), msg('claude', 'plan', '好，@Codex 来改 **@Codex**', 4)] } })
  const page = await open(api)
  openLogs()
  const marked = (agent: string) => [...marks.get(`dispatch-at-${agent}`) ?? []].map(range => `${range.startContainer.parentElement!.closest('article')!.getAttribute('data-agent')}:${range.toString()}`)
  expect([marked('codex'), marked('antigravity'), marked('claude')]).toEqual([['me:@Codex', 'claude:@Codex', 'claude:@Codex'], ['me:@Antigravity'], []])
  type('先查再改')
  input().setSelectionRange(2, 2)
  fireEvent.click(page.getByRole('button', { name: t('dispatch.mention') }))
  expect(input().value).toBe('先查 @再改')
  fireEvent.mouseDown(within(page.getByRole('listbox')).getByRole('option', { name: /Codex/u }))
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
  expect(api.say).toHaveBeenCalledWith('网店', '@没这个人', undefined, undefined, false, undefined, api.store.get('网店')!.messages[0]!.id, expect.any(String))
  vi.unstubAllGlobals()
})

it('调度不再读取默认分工，设置里按三家列出角色，隐藏总负责', async () => {
  const none = bridge()
  const first = await open(none)
  expect(none.roles).not.toHaveBeenCalled()
  expect(rolesButton()).toBeNull()
  first.unmount()
  const { api, page } = await openRoles()
  const panel = screen.getByRole('region', { name: t('dispatch.roles') })
  expect(screen.queryByRole('region', { name: '网店' })).toBeNull()
  expect(within(panel).getByText(t('dispatch.rolesIntro'))).toBeTruthy()
  expect(within(panel).getAllByRole('heading', { level: 3 }).map(item => item.textContent)).toEqual(['CCClaude Code', 'CXCodex', 'AGAntigravity'])
  const names = (agent: string) => within(within(panel).getByRole('region', { name: agent })).getAllByRole('heading', { level: 4 }).map(item => item.textContent)
  expect([names('Claude Code'), names('Codex'), names('Antigravity')]).toEqual([['做界面'], ['写关键代码', '跑代码查问题', '审查代码'], ['写常规代码', '读文件查问题', '出方案', '改文案']])
  expect(rowOf('审查代码').textContent).toContain('强度自动至少「很深」')
  // 每个框的名字带角色名；强度写成中文，模型不分强度时没有强度框。
  expect([shown(modelBox('审查代码')), shown(effortBox('审查代码'))]).toEqual(['GPT-6.3 Astra', '很深'])
  expect(document.querySelector('[data-role=claude-lead]')).toBeNull()
  expect([shown(modelBox('做界面')), effortBox('做界面'), effortBox('改文案')]).toEqual(['跟 Claude 的设置走', null, null])
  // 只在打开和窗口回到前面时取，不定时取。
  await tick(DISPATCH_REFRESH_MS * 4)
  expect(api.roles).toHaveBeenCalledTimes(1)
  foreground(false)
  foreground(true)
  await settle()
  expect(api.roles).toHaveBeenCalledTimes(2)

  fireEvent.click(within(panel).getByRole('button', { name: t('dispatch.rolesBack') }))
  expect(page.back).toHaveBeenCalledOnce()
})

it('还没取到分工时先写正在读取，取到了换上；之后再取的过程中留着上次的', async () => {
  const api = bridge()
  api.roleSnap = roleDefaults()
  const first = await defaultPage(api)
  first.unmount()
  // 换页回来这一次清单要等几秒：先显示上次的。
  let arrive!: (value: RolesSnapshot | null) => void
  api.roles.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve }))
  await defaultPage(api)
  expect(shown(modelBox('出方案'))).toBe('Gemini 4 Neon')
  await act(async () => { arrive({ ...roleDefaults(), roles: roleDefaults().roles.map(item => item.id === 'agy-plan' ? role('agy-plan', 'gemini-4-carbon', '', { changed: true }) : item) }) })
  expect(shown(modelBox('出方案'))).toBe('Gemini 4 Carbon')
  // 取失败也留着上次的。
  api.roles.mockRejectedValueOnce(new Error('读不到'))
  foreground(false)
  foreground(true)
  await settle()
  expect(shown(modelBox('出方案'))).toBe('Gemini 4 Carbon')
})

it('选了模型就保存：存的时候这一行不能再点，存上了短暂写「已保存」；强度留着原来的，新模型没有就换成最接近的', async () => {
  const { api } = await openRoles()
  let saved!: () => void
  api.setRole.mockImplementationOnce(async (id, choice) => { await new Promise<void>(resolve => { saved = resolve }); return api.setRole.getMockImplementation()!(id, choice) })
  fireEvent.change(modelBox('审查代码'), { target: { value: 'gpt-6.3-mini' } })
  // 新模型最深只到「中」。
  expect(api.setRole).toHaveBeenCalledWith('codex-review', { model: 'gpt-6.3-mini', effort: 'medium' })
  expect([shown(modelBox('审查代码')), shown(effortBox('审查代码')), modelBox('审查代码').disabled, effortBox('审查代码')!.disabled]).toEqual(['GPT-6.3 Mini', '中', true, true])
  expect(modelBox('写关键代码').disabled).toBe(false)
  expect(within(rowOf('审查代码')).getByRole('status').textContent).toBe('')
  await act(async () => { saved() })
  expect(api.setRole).toHaveBeenCalledTimes(1)
  expect([shown(modelBox('审查代码')), shown(effortBox('审查代码')), modelBox('审查代码').disabled]).toEqual(['GPT-6.3 Mini', '中', false])
  expect(within(rowOf('审查代码')).getByRole('status').textContent).toBe(t('dispatch.roleSaved'))
  await tick(ROLE_SAVED_MS)
  expect(within(rowOf('审查代码')).getByRole('status').textContent).toBe('')

  // 只改强度，模型不动。
  await act(async () => { fireEvent.change(effortBox('写关键代码')!, { target: { value: 'xhigh' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-write', { model: 'gpt-6.3-astra', effort: 'xhigh' })
  expect(shown(effortBox('写关键代码'))).toBe('很深')
  // 原来的强度新模型也有，就留着。
  await act(async () => { fireEvent.change(modelBox('做界面'), { target: { value: 'claude-opus-5-5' } }) })
  expect(optionTexts(effortBox('做界面')!)).toEqual(['跟 Claude 的设置走', '浅', '中', '深', '很深', '极深'])
  await act(async () => { fireEvent.change(modelBox('做界面'), { target: { value: 'claude-fable-5-2' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('claude-ui', { model: 'claude-fable-5-2', effort: 'default' })
  // 一样近时取深的。
  await act(async () => { fireEvent.change(modelBox('读文件查问题'), { target: { value: 'gemini-4-neon' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('agy-read', { model: 'gemini-4-neon', effort: 'high' })
  // 换到不分强度的模型，强度框就没了；从不分强度的换回来，能跟 Claude 就跟。
  await act(async () => { fireEvent.change(modelBox('出方案'), { target: { value: 'gemini-4-carbon' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('agy-plan', { model: 'gemini-4-carbon', effort: '' })
  expect(effortBox('出方案')).toBeNull()
  await act(async () => { fireEvent.change(modelBox('做界面'), { target: { value: 'claude-opus-5-5' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('claude-ui', { model: 'claude-opus-5-5', effort: 'default' })
  expect(shown(effortBox('做界面'))).toBe('跟 Claude 的设置走')
})

it('没存上：选择退回原值，在这一行下面说「没存上，再试一次」；再选一次存上了提示就没了', async () => {
  const { api } = await openRoles()
  api.setRole.mockResolvedValueOnce(null)
  await act(async () => { fireEvent.change(modelBox('写常规代码'), { target: { value: 'gemini-4-argon' } }) })
  expect([shown(modelBox('写常规代码')), shown(effortBox('写常规代码'))]).toEqual(['Gemini 4 Neon', '浅'])
  expect(within(rowOf('写常规代码')).getByRole('alert').textContent).toBe(t('dispatch.roleFailed'))
  expect(modelBox('写常规代码').getAttribute('aria-describedby')).toBe(within(rowOf('写常规代码')).getByRole('alert').id)
  expect(within(rowOf('写常规代码')).queryByRole('button')).toBeNull()
  // 后台直接报错也一样。
  api.setRole.mockRejectedValueOnce(new Error('写不进去'))
  await act(async () => { fireEvent.change(effortBox('写常规代码')!, { target: { value: 'high' } }) })
  expect(shown(effortBox('写常规代码'))).toBe('浅')
  expect(within(rowOf('写常规代码')).getByRole('alert').textContent).toBe(t('dispatch.roleFailed'))
  await act(async () => { fireEvent.change(modelBox('写常规代码'), { target: { value: 'gemini-4-argon' } }) })
  expect(shown(modelBox('写常规代码'))).toBe('Gemini 4 Argon')
  expect(within(rowOf('写常规代码')).queryByRole('alert')).toBeNull()
})

it('改过的行有「恢复默认」；模型选不到了的那一行说明要换一个，现有的值还显示在框里；没读到清单的那一家只能看', async () => {
  const { api } = await openRoles(snap => ({
    roles: snap.roles.map(item => item.id === 'codex-read' ? role('codex-read', 'gpt-6.3-mini', 'low', { changed: true }) : item.id === 'codex-write' ? role('codex-write', 'gpt-6.1-old', 'high', { changed: true, missing: true }) : item),
    models: { ...snap.models, antigravity: [] },
  }))
  // 恢复默认：只有改过的行有。
  expect(screen.getAllByRole('button', { name: /恢复默认$/u }).map(button => button.getAttribute('aria-label'))).toEqual(['写关键代码恢复默认', '跑代码查问题恢复默认'])
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '跑代码查问题恢复默认' })) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-read', undefined)
  expect([shown(modelBox('跑代码查问题')), shown(effortBox('跑代码查问题'))]).toEqual(['GPT-6.3 Astra', '深'])
  expect(screen.queryByRole('button', { name: '跑代码查问题恢复默认' })).toBeNull()

  // 选不到的模型：值还在框里（不能再选它），下面说明；换一个就好了。
  const lost = modelBox('写关键代码')
  expect([shown(lost), lost.selectedOptions[0]!.disabled, lost.disabled, lost.getAttribute('aria-invalid'), shown(effortBox('写关键代码'))]).toEqual(['GPT-6.1 Old', true, false, 'true', '深'])
  expect(within(rowOf('写关键代码')).getByRole('alert').textContent).toBe(t('dispatch.roleMissing'))
  await act(async () => { fireEvent.change(lost, { target: { value: 'gpt-6.3-astra' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-write', { model: 'gpt-6.3-astra', effort: 'high' })
  expect(within(rowOf('写关键代码')).queryByRole('alert')).toBeNull()
  expect(optionTexts(modelBox('写关键代码'))).toEqual(['GPT-6.3 Astra', 'GPT-6.3 Mini'])

  // 没读到清单的一家：说明一句，框里是现在的值，不能改，也没有恢复默认。
  const ag = within(screen.getByRole('region', { name: 'Antigravity' }))
  expect(ag.getByText(t('dispatch.roleNoModels'))).toBeTruthy()
  expect(ag.getAllByRole('combobox').every(box => (box as HTMLSelectElement).disabled)).toBe(true)
  expect([shown(modelBox('出方案')), shown(effortBox('出方案')), shown(modelBox('改文案')), effortBox('改文案')]).toEqual(['Gemini 4 Neon', '深', 'Gemini 4 Carbon', null])
  expect(ag.queryByRole('button')).toBeNull()
  expect(within(screen.getByRole('region', { name: 'Codex' })).queryByText(t('dispatch.roleNoModels'))).toBeNull()
})

function shell(dispatch: WorkbenchShellProps['dispatch'], sessions: MonitorSession[] = [], more: Partial<WorkbenchShellProps> = {}) {
  const snapshot: MonitorSnapshot = { sessions, running: 0, ready: true }
  return render(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })} useMonitor={select => select(snapshot)}
    dispatch={dispatch} projectUsage={async () => null} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} {...more} />)
}
const navNames = () => within(screen.getByRole('navigation', { name: t('rail.label') })).getAllByRole('button').map(button => button.getAttribute('aria-label'))
  .filter(name => [t('monitor.overview'), t('dispatch.title'), t('dispatch.navWaiting'), t('usage.title'), t('rail.settings')].includes(name ?? ''))

it('从设置打开默认分工，改完返回设置，保存时不带隐藏的总负责', async () => {
  const api = bridge()
  api.roleSnap = roleDefaults()
  api.groups.mockResolvedValue({ at: now, groups: api.list, roles: true })
  shell(api)
  await settle()
  fireEvent.click(screen.getByRole('button', { name: t('rail.settings') }))
  const entry = () => screen.getByRole('button', { name: t('monitor.defaultRoles.openLabel') })
  fireEvent.click(entry())
  await settle()
  expect(shown(modelBox('审查代码'))).toBe('GPT-6.3 Astra')
  fireEvent.change(modelBox('写关键代码'), { target: { value: 'gpt-6.3-mini' } })
  await settle()
  expect(api.setRole).toHaveBeenCalledTimes(1)
  expect(api.setRole.mock.calls[0]![0]).toBe('codex-write')
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(entry()).toBeTruthy()
})

it('在设置里开关了某家助手：回到「成效」「每日小结」「默认分工」先写正在读取，不拿开关之前的数字和清单顶着', async () => {
  const api = bridge()
  api.roleSnap = roleDefaults()
  api.groups.mockResolvedValue({ at: now, groups: api.list, roles: true })
  const agent = (jobs: number): EffectAgentSummary => ({ jobs, unfinished: 0, reworked: 0, checkFirstPass: { passed: 0, total: 0 }, reviewFirstPass: { passed: 0, total: 0 } })
  api.effect.mockResolvedValue({ days: 7, at: now, outcomeSince: null, agents: { codex: agent(8), antigravity: agent(3) }, reviews: { total: 0, blocked: 0 }, top: [] })
  api.recap.mockResolvedValue({ at: now, day: '2026-12-17', done: [], todo: [] } satisfies DayRecap)
  let disabled: 'antigravity'[] = []
  const get = async () => ({ version: '6.0.0', disabled })
  shell(api, [], { settingsBridge: { get, set: get } })
  await settle()
  const go = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await settle() }
  const tab = async (name: string) => { fireEvent.click(screen.getByRole('tab', { name })); await settle() }
  const panel = () => screen.getByRole('tabpanel').textContent
  await go(t('dispatch.title')); await tab(t('dispatch.views.days')); await tab(t('dispatch.views.effect'))
  expect(panel()).toContain('8 件')
  await go(t('rail.settings')); await go(t('monitor.defaultRoles.openLabel'))
  expect(modelBox('审查代码')).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  disabled = ['antigravity']
  await act(async () => { window.dispatchEvent(new Event('monitor-settings-changed')) }); await settle()
  // 都还没读回来。
  for (const read of [api.effect, api.recap, api.roles]) read.mockImplementation(() => new Promise<never>(() => {}))
  await go(t('monitor.defaultRoles.openLabel'))
  expect([screen.queryAllByRole('combobox').length, screen.getByRole('region', { name: t('dispatch.roles') }).textContent]).toEqual([0, expect.stringContaining(t('dispatch.detailLoading'))])
  await go(t('dispatch.title'))
  expect([panel()!.includes('8 件'), panel()!.includes(t('dispatch.board.loading'))]).toEqual([false, true])
  await tab(t('dispatch.views.days'))
  expect(panel()).toContain(t('dispatch.board.loading'))
})

it('从调度页的提示点开另一个对话，看完能返回调度页', async () => {
  vi.useRealTimers()
  shell(bridge([group('网店', { session: 's-网店' })]), [talk('claude:/Users/me/.claude/projects/x/s-别的.jsonl', '把结算页改成两栏', '/Users/me/网店', 0, { activityAt: Date.now() - 2 * min })])
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.title') }))
  await act(async () => {})
  fireEvent.click(await screen.findByRole('button', { name: /网店/u }))
  fireEvent.click(within(await screen.findByRole('note')).getByRole('button', { name: '把结算页改成两栏' }))
  expect(screen.queryByRole('region', { name: t('dispatch.title') })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('monitor.returnToOrigin') }))
  expect(screen.getByRole('region', { name: t('dispatch.title') })).toBeTruthy()
  cleanup()
})

it('左栏顺序是总览、调度、项目用量、设置；没装派活脚本或宿主没有这项能力时不出现调度', async () => {
  vi.useRealTimers()
  const view = shell(bridge())
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '调度', '项目用量', '设置'])
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.title') }))
  expect(screen.getByRole('button', { name: t('dispatch.title') }).getAttribute('aria-current')).toBe('page')
  expect(screen.getByRole('region', { name: t('dispatch.title') })).toBeTruthy()
  view.unmount()
  const none = bridge()
  none.groups.mockResolvedValue(null)
  shell(none)
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '项目用量', '设置'])
  cleanup()
  shell(undefined)
  await act(async () => {})
  expect(navNames()).toEqual(['总览', '项目用量', '设置'])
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
  // 去掉的那个已经存下了，存档一起删。
  expect(api.discard).toHaveBeenCalledWith('网店', 'f2')
  expect(sendButton().disabled).toBe(false)
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenCalledWith('网店', '', undefined, ['f9', 'f1'], false, undefined, 'new', expect.any(String))
  expect(tray()).toBeNull()
  await settle()
  // 发出去的那条带着附件：图片显示缩略图，文件是卡片，点了用系统程序打开。
  openLogs()
  await settle()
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
  expect(api.say).toHaveBeenLastCalledWith('网店', '看看这些', undefined, expect.any(Array), false, undefined, 'new', expect.any(String))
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
  openLogs()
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
  expect(block('首页这样改').textContent).toContain('你说的首页这样改')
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

it('话筒：切走时最终文字还没回来，切回来锁住不能改、不能发、不能点名，回来的字只换录音那段', async () => {
  const api = bridge([group('网店'), group('知识库')])
  await open(api)
  const pick = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: new RegExp(name, 'u') }))
  const member = () => screen.getByRole('button', { name: t('dispatch.mention') })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  act(() => api.hearing!('同意'))
  let final!: (value: { text: string }) => void
  api.stopListening.mockImplementationOnce(() => new Promise(resolve => { final = resolve }))
  pick('知识库')
  await settle()
  pick('网店')
  await settle()
  expect(input().value).toBe('同意')
  expect(input().readOnly).toBe(true)
  expect(sendButton().disabled).toBe(true)
  expect((member() as HTMLButtonElement).disabled).toBe(true)
  // 说给谁也先不能换，免得字落到别的事上。
  expect(picker().disabled).toBe(true)
  expect((screen.getByRole('button', { name: t('dispatch.mic.start') }) as HTMLButtonElement).disabled).toBe(true)
  await act(async () => { final({ text: '同意退款' }) })
  expect(input().value).toBe('同意退款')
  expect(input().readOnly).toBe(false)
  expect(sendButton().disabled).toBe(false)
})

it('话筒：还没听到字时上一句发送失败退回，不混进接下来听到的字', async () => {
  const api = bridge()
  await open(api)
  type('首笔退款100')
  let answer!: (value: 'failed') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  await act(async () => { fireEvent.click(sendButton()) })
  aim()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  await act(async () => { answer('failed') })
  act(() => api.hearing!('50元另退'))
  api.stopListening.mockResolvedValueOnce({ text: '50元另退' })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.stop') })) })
  expect([input().value, lostText()]).toEqual(['50元另退', '首笔退款100'])
})

it('话筒：录音时上一句发送失败退回，退回的话和录音的字都留着', async () => {
  const api = bridge()
  await open(api)
  type('上句')
  let answer!: (value: 'failed') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  await act(async () => { fireEvent.click(sendButton()) })
  aim()
  expect(input().value).toBe('')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  act(() => api.hearing!('总数'))
  let final!: (value: { text: string }) => void
  api.stopListening.mockImplementationOnce(() => new Promise(resolve => { final = resolve }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.stop') })) })
  await act(async () => { answer('failed') })
  expect([input().value, lostText()]).toEqual(['总数', '上句'])
  await act(async () => { final({ text: '总数改成十' }) })
  expect([input().value, lostText()]).toEqual(['总数改成十', '上句'])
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
  expect(api.say).toHaveBeenLastCalledWith('网店', '看这张图', undefined, undefined, false, undefined, 'new', expect.any(String))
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

it('模型清单还没取到时，分工按钮已经在，点进去先写正在读取', async () => {
  const api = bridge()
  let arrive!: (value: RolesSnapshot | null) => void
  api.groups.mockImplementation(async () => ({ at: Date.now(), groups: [...api.list], roles: true }))
  api.roles.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve }))
  await defaultPage(api)
  expect(within(screen.getByRole('region', { name: t('dispatch.roles') })).getByText(t('dispatch.detailLoading'))).toBeTruthy()
  await act(async () => { arrive(roleDefaults()) })
  expect(screen.getByRole('heading', { name: t('dispatch.role.codex-review.name') })).toBeTruthy()
})

it('按 Esc 或点返回都能从默认分工回到设置；有一家清单没读到时，再点开会重读；存完光标留在刚才的框里', async () => {
  const { api, page } = await openRoles(snap => ({ ...snap, models: { ...snap.models, antigravity: [] } }))
  const panel = () => screen.queryByRole('region', { name: t('dispatch.roles') })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(page.back).toHaveBeenCalledOnce()
  page.unmount()
  expect(panel()).toBeNull()
  api.roleSnap = roleDefaults()
  const before = api.roles.mock.calls.length
  await defaultPage(api)
  await settle()
  expect(api.roles).toHaveBeenCalledTimes(before + 1)
  expect(screen.queryByText(t('dispatch.roleNoModels'))).toBeNull()
  effortBox('写关键代码')!.focus()
  fireEvent.change(effortBox('写关键代码')!, { target: { value: 'low' } })
  await settle()
  expect(document.activeElement).toBe(effortBox('写关键代码'))
})

it('模型还在、只是强度没有了，红框画在强度上', async () => {
  await openRoles(snap => ({ ...snap, roles: snap.roles.map(item => item.id === 'codex-write' ? role('codex-write', 'gpt-6.3-astra', 'ultra', { changed: true, missing: true }) : item) }))
  expect([modelBox('写关键代码').getAttribute('aria-invalid'), effortBox('写关键代码')!.getAttribute('aria-invalid')]).toEqual([null, 'true'])
  expect(shown(effortBox('写关键代码'))).toBe('最深')
})

it('连着改两个角色、中途换页再回来，都按最后选的显示，不会被先回来的旧结果盖掉', async () => {
  const { api, page } = await openRoles(), real = api.setRole.getMockImplementation()!
  let first!: () => void
  api.setRole.mockImplementationOnce((id, choice) => new Promise(resolve => { first = () => { void real(id, choice).then(resolve) } }))
  fireEvent.change(modelBox('写关键代码'), { target: { value: 'gpt-6.3-mini' } })
  fireEvent.change(modelBox('读文件查问题'), { target: { value: 'gemini-4-neon' } })
  await settle()
  expect(api.setRole).toHaveBeenCalledTimes(1)
  page.unmount()
  await defaultPage(api)
  expect([shown(modelBox('写关键代码')), shown(modelBox('读文件查问题'))]).toEqual(['GPT-6.3 Mini', 'Gemini 4 Neon'])
  first()
  await settle(); await settle()
  expect([shown(modelBox('写关键代码')), shown(modelBox('读文件查问题'))]).toEqual(['GPT-6.3 Mini', 'Gemini 4 Neon'])
  expect(api.roleSnap!.roles.filter(item => item.changed).map(item => item.model).sort()).toEqual(['gemini-4-neon', 'gpt-6.3-mini'])
})

it('点了恢复默认马上改别的角色，恢复的那一行立刻是默认值，接着改强度也不会把旧模型写回去', async () => {
  const { api } = await openRoles(snap => ({ ...snap, roles: snap.roles.map(item => item.id === 'codex-write' ? role('codex-write', 'gpt-6.3-mini', 'low', { changed: true }) : item) })), real = api.setRole.getMockImplementation()!
  const gates: (() => void)[] = []
  api.setRole.mockImplementation((id, choice) => new Promise(resolve => { gates.push(() => { void real(id, choice).then(resolve) }) }))
  fireEvent.click(within(rowOf('写关键代码')).getByRole('button'))
  fireEvent.change(modelBox('读文件查问题'), { target: { value: 'gemini-4-neon' } })
  gates[0]!()
  await settle()
  expect([shown(modelBox('写关键代码')), shown(effortBox('写关键代码')), shown(modelBox('读文件查问题'))]).toEqual(['GPT-6.3 Astra', '深', 'Gemini 4 Neon'])
  fireEvent.change(effortBox('写关键代码')!, { target: { value: 'medium' } })
  gates[1]!()
  await settle()
  gates[2]!()
  await settle()
  expect(api.setRole).toHaveBeenLastCalledWith('codex-write', { model: 'gpt-6.3-astra', effort: 'medium' })
  expect([shown(modelBox('写关键代码')), shown(effortBox('写关键代码')), shown(modelBox('读文件查问题'))]).toEqual(['GPT-6.3 Astra', '中', 'Gemini 4 Neon'])
})

it('换页回来时打开页面带的群清单还没有刚选的群，先不换群，等新清单确认后话照常发到原来那个群', async () => {
  const api = bridge([group('dir:/Users/me/旧群/shop', { name: 'shop' }), group('dir:/Users/me/新群/shop', { name: 'shop' })])
  const first = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button', { name: /shop/u })[1]!)
  await settle()
  first.unmount()
  // 回来时带进来的还是只有旧群的清单。
  render(<DispatchPage bridge={api} initial={{ at: now, groups: [api.list[0]!] }} t={t} />)
  await settle()
  type('继续改结算页')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('dir:/Users/me/新群/shop', '继续改结算页', undefined, undefined, false, undefined, 'new', expect.any(String))
})

it('换页回来时侧栏先刷新、调度页自己的清单还没到，也不切到同名的另一个群', async () => {
  const api = bridge([group('dir:/Users/me/旧群/shop', { name: 'shop' }), group('dir:/Users/me/新群/shop', { name: 'shop' })])
  const first = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getAllByRole('button', { name: /shop/u })[1]!)
  await settle()
  first.unmount()
  let arrive!: (value: Awaited<ReturnType<DispatchBridge['groups']>>) => void
  api.groups.mockImplementationOnce(() => new Promise(resolve => { arrive = resolve }))
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: [api.list[0]!] }} t={t} />)
  // 侧栏先刷新，换了一份同样旧的清单进来。
  page.rerender(<DispatchPage bridge={api} initial={{ at: now + 1, groups: [api.list[0]!] }} t={t} />)
  await act(async () => { arrive({ at: now + 2, groups: [...api.list] }) })
  await settle()
  type('继续改结算页')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('dir:/Users/me/新群/shop', '继续改结算页', undefined, undefined, false, undefined, 'new', expect.any(String))
})

const ctx = (used: number, limit = 150_000, more: Partial<GroupContext> = {}): GroupContext => ({ used, limit, ...more })
const useBox = () => { menu(); return screen.queryAllByRole('group').find(item => item.getAttribute('aria-label')?.startsWith('上下文')) ?? null }
const compactButton = () => { menu(); return screen.queryByRole('button', { name: /^(压缩|正在压缩)$/u }) as HTMLButtonElement | null }
const tipOf = (box: HTMLElement) => document.getElementById(box.getAttribute('aria-describedby')!)!
/** 换掉后台那个群的上下文，等下一次取聊天。 */
async function setContext(api: ReturnType<typeof bridge>, key: string, context: GroupContext | undefined, more: Partial<GroupChat> = {}) {
  const { context: _, claude: __, ...rest } = api.store.get(key)!
  api.store.set(key, { ...rest, ...context && { context }, ...more })
  await tick(CHAT_REFRESH_MS)
}

it('群头写 Claude Code 那段对话的上下文用量：快到上限和超过上限换提醒色并写进读屏的名字，不限时只写已用，没有数据整块不出现', async () => {
  const api = bridge([group('网店')], { 网店: { context: ctx(21_000) } })
  await open(api)
  let box = useBox()!
  expect([box.getAttribute('aria-label'), box.textContent!.startsWith('上下文2.1万/ 15万'), box.dataset.level, box.tabIndex]).toEqual(['上下文 2.1万 / 15万', true, undefined, 0])
  expect((box.querySelector('[aria-hidden] > i') as HTMLElement).style.width).toBe('14%')
  // 停在上面（鼠标或键盘）的说明：这个数是什么、到多少自动压缩、最近一次压缩。
  expect(tipOf(box).getAttribute('role')).toBe('tooltip')
  expect(tipOf(box).textContent).toBe(t('dispatch.context.tip', { used: '2.1万', limit: '15万' }) + t('dispatch.context.never'))
  expect(compactButton()!.textContent).toBe('压缩')

  await setContext(api, '网店', ctx(120_000, 150_000, { compactions: 1, last: { at: now - 40 * min, before: 310_000, after: 18_500, auto: true } }))
  box = useBox()!
  expect([box.getAttribute('aria-label'), box.dataset.level]).toEqual(['上下文 12万 / 15万，快到上限了', 'near'])
  expect(tipOf(box).textContent).toContain('最近一次压缩：14:20 自动压的，31万 → 1.9万。')
  await setContext(api, '网店', ctx(119_999, 150_000, { last: { at: now - 26 * 60 * min, before: 200_000, after: 9_800, auto: false } }))
  expect(useBox()!.dataset.level).toBeUndefined()
  expect(tipOf(useBox()!).textContent).toContain('最近一次压缩：昨天 13:00，20万 → 9800。')

  await setContext(api, '网店', ctx(363_400))
  box = useBox()!
  expect([box.getAttribute('aria-label'), box.dataset.level, (box.querySelector('[aria-hidden] > i') as HTMLElement).style.width]).toEqual(['上下文 36.3万 / 15万，已经超过上限', 'over', '100%'])
  // 正好到上限还不算超。
  await setContext(api, '网店', ctx(150_000))
  expect(useBox()!.dataset.level).toBe('near')

  // 不限：只写已用多少，没有量条，也不提醒。
  await setContext(api, '网店', ctx(363_400, 0))
  box = useBox()!
  expect([box.getAttribute('aria-label'), box.dataset.level, box.querySelector('[aria-hidden]')]).toEqual(['上下文 36.3万', undefined, null])
  expect(tipOf(box).textContent).toContain(t('dispatch.context.tipFree', { used: '36.3万' }))
  expect(compactButton()).toBeTruthy()

  await setContext(api, '网店', undefined)
  expect([useBox(), compactButton()]).toEqual([null, null])
})

it('点「压缩」：压的时候按钮写正在压缩、不能再点，输入框照常能用；压完短暂写从多少到多少，再回到用量', async () => {
  const api = bridge([group('网店')], { 网店: { context: ctx(363_400, 150_000, { last: { at: now - 90 * min, before: 150_000, after: 30_000, auto: true } }) } })
  await open(api)
  const real = api.compact.getMockImplementation()!
  let finish!: () => void
  api.compact.mockImplementationOnce(key => new Promise(resolve => { finish = () => { void real(key).then(resolve) } }))
  fireEvent.click(compactButton()!)
  expect(api.compact).toHaveBeenCalledWith('网店')
  expect([compactButton()!.textContent, compactButton()!.getAttribute('aria-disabled')]).toEqual(['正在压缩', 'true'])
  fireEvent.click(compactButton()!)
  expect(api.compact).toHaveBeenCalledTimes(1)
  // 这时说的话照常发得出去。
  expect(input().readOnly).toBe(false)
  type('顺便看下首页')
  await act(async () => { fireEvent.keyDown(input(), { key: 'Enter' }) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '顺便看下首页', undefined, undefined, false, undefined, 'new', expect.any(String))

  await act(async () => { finish() })
  await settle()
  expect(compactButton()!.textContent).toBe('压缩')
  expect(compactButton()!.hasAttribute('aria-disabled')).toBe(false)
  expect(useBox()!.textContent!.startsWith('已压缩 36.3万 → 2.1万')).toBe(true)
  expect(screen.getAllByRole('status').map(item => item.textContent)).toContain('已压缩 36.3万 → 2.1万')
  expect(useBox()!.getAttribute('aria-label')).toBe('上下文 2.1万 / 15万')
  await tick(6_000)
  expect(useBox()!.textContent!.startsWith('上下文2.1万/ 15万')).toBe(true)
  expect(screen.queryAllByRole('status').map(item => item.textContent)).not.toContain('已压缩 36.3万 → 2.1万')

  // 后台自己在压（自动压缩）时也一样。
  await setContext(api, '网店', ctx(200_000, 150_000, { compacting: true }))
  expect([compactButton()!.textContent, compactButton()!.getAttribute('aria-disabled')]).toEqual(['正在压缩', 'true'])
  fireEvent.click(compactButton()!)
  expect(api.compact).toHaveBeenCalledTimes(1)
})

it('没压成：每种原因一句看得懂的话，过几秒收起；本来就不大只是提一句，不算出错', async () => {
  const api = bridge([group('网店')], { 网店: { context: ctx(363_400) } })
  await open(api)
  for (const kind of ['busy', 'interrupted', 'not-installed', 'signed-out', 'folder-missing', 'failed'] as const) {
    api.compact.mockResolvedValueOnce(kind)
    await press(compactButton)
    expect(screen.getByRole('alert').textContent).toBe(t(`dispatch.compact.${kind}`))
    expect([compactButton()!.textContent, useBox()!.getAttribute('aria-label')]).toEqual(['压缩', '上下文 36.3万 / 15万，已经超过上限'])
  }
  await tick(6_000)
  expect(screen.queryByRole('alert')).toBeNull()
  api.compact.mockRejectedValueOnce(new Error('断了'))
  await press(compactButton)
  expect(screen.getByRole('alert').textContent).toBe('没压缩成，再试一次。')
  // 再点一次，上一句先收起。
  api.compact.mockResolvedValueOnce('small')
  await press(compactButton)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getAllByRole('status').map(item => item.textContent)).toContain('现在还不大，不用压缩。')
  expect(api.compact).toHaveBeenCalledTimes(8)
})

it('Claude Code 正在说话或动手时不能压缩，提示等这一轮做完', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { context: ctx(363_400), claude: { text: '正在改结算页', startedAt: now - 3 * min, lastAt: now - 5_000 } } })
  await open(api)
  expect([compactButton()!.textContent, compactButton()!.getAttribute('aria-disabled'), compactButton()!.title]).toEqual(['压缩', 'true', '等这一轮做完再压缩'])
  fireEvent.click(compactButton()!)
  expect(api.compact).not.toHaveBeenCalled()
  // 只有 Codex、Antigravity 在干活时可以压。
  await setContext(api, '网店', ctx(363_400), { runs: [run('codex-worker/a')] })
  expect([compactButton()!.hasAttribute('aria-disabled'), compactButton()!.title]).toEqual([false, t('dispatch.compact.tip')])
  await press(compactButton)
  expect(api.compact).toHaveBeenCalledTimes(1)
})

it('压缩的状态和提示按群记：切到别的群看不到，切回来还在；换页再回来也在', async () => {
  const api = bridge([group('网店'), group('知识库')], { 网店: { context: ctx(363_400) }, 知识库: { context: ctx(80_000, 100_000) } })
  const page = await open(api)
  const pick = async (name: string) => { fireEvent.click(within(screen.getByRole('navigation', { name: t('dispatch.groups') })).getByRole('button', { name: new RegExp(name, 'u') })); await settle() }
  let finish!: (kind: 'small') => void
  api.compact.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(compactButton()!)
  await pick('知识库')
  expect([useBox()!.getAttribute('aria-label'), compactButton()!.textContent, compactButton()!.hasAttribute('aria-disabled')]).toEqual(['上下文 8万 / 10万，快到上限了', '压缩', false])
  await pick('网店')
  expect(compactButton()!.textContent).toBe('正在压缩')
  // 换页再回来还记得在压。
  page.unmount()
  await open(api)
  expect(compactButton()!.textContent).toBe('正在压缩')
  await pick('知识库')
  await act(async () => { finish('small') })
  expect(screen.queryAllByRole('status').map(item => item.textContent)).not.toContain('现在还不大，不用压缩。')
  await pick('网店')
  expect(compactButton()!.textContent).toBe('压缩')
  expect(screen.getAllByRole('status').map(item => item.textContent)).toContain('现在还不大，不用压缩。')
  // 另一个群压成了，这个群的头上不写。
  await pick('知识库')
  await press(compactButton)
  await settle()
  expect(useBox()!.textContent!.startsWith('已压缩 8万 → 2.1万')).toBe(true)
  await pick('网店')
  expect(useBox()!.textContent!.startsWith('上下文36.3万/ 15万')).toBe(true)
})

it('正在跑的活和细节里写它的上下文用量和压缩过几次，不放压缩按钮；没有用量就不写', async () => {
  const api = bridge([group('网店', { busy: true })], { 网店: { runs: [
    run('codex-worker/a', 'running', { context: { used: 124_000, limit: 200_000, compactions: 2 } }),
    run('agy-worker/b', 'running', { agent: 'antigravity', title: '后台列表页', context: { used: 8_200 } }),
    run('codex-worker/c', 'running', { title: '导出' }),
  ] } })
  const page = await open(api)
  const [a, b, c] = screen.getAllByRole('article')
  expect(a!.textContent).toContain('干了 41 分钟上下文 12.4万 / 20万压缩过 2 次')
  expect(b!.textContent).toContain('上下文 8200')
  expect(b!.textContent).not.toContain('压缩过')
  expect(c!.textContent).not.toContain('上下文')
  expect(compactButton()).toBeNull()
  // 快到和超过上限同样换提醒色。
  api.store.get('网店')!.runs[0] = run('codex-worker/a', 'running', { context: { used: 210_000, limit: 200_000 } })
  await tick(CHAT_REFRESH_MS)
  expect(within(screen.getAllByRole('article')[0]!).getByText(/上下文 21万 \/ 20万/u).dataset.level).toBe('over')

  fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: t('dispatch.detail') }))
  await settle()
  let drawer = page.getByRole('complementary', { name: t('dispatch.drawer') })
  expect(drawer.textContent).toContain('上下文 21万 / 20万')
  expect(within(drawer).queryByRole('button', { name: /压缩/u })).toBeNull()
  // 做完的活：写在「负责」「时间」下面。
  api.detail.mockResolvedValue({ run: run('codex-worker/a', 'done', { endedAt: now - 5 * min, context: { used: 96_000, limit: 200_000, compactions: 3 } }), task: '导出', report: '好了。' })
  await tick(DISPATCH_REFRESH_MS)
  drawer = page.getByRole('complementary', { name: t('dispatch.drawer') })
  expect([...drawer.querySelectorAll('dt')].map(item => item.textContent)).toEqual(['负责', '时间', '上下文'])
  expect(drawer.querySelector('dd:last-of-type')!.textContent).toBe('9.6万 / 20万压缩过 3 次')
})

const withLimits = (snap: RolesSnapshot): RolesSnapshot => ({ ...snap, roles: snap.roles.map(item => item.id === 'claude-ui' ? item : { ...item, context: item.id === 'codex-review' ? 300_000 : defaultContextLimit }) })
const contextBox = (name: string) => screen.queryByRole('combobox', { name: t('dispatch.roleContextLabel', { role: name }) }) as HTMLSelectElement | null

it('分工页每个角色能选上下文上限，选了就存；改模型和强度不带上限；「做界面」不单独设上限；没有上限的角色不出现下拉', async () => {
  const { api } = await openRoles(withLimits)
  expect(screen.getByText(t('dispatch.roleContextHelp'))).toBeTruthy()
  expect(optionTexts(contextBox('跑代码查问题')!)).toEqual(['10万', '15万', '20万', '30万', '不限'])
  expect([...contextBox('跑代码查问题')!.options].map(option => Number(option.value))).toEqual([...contextLimits])
  expect([shown(contextBox('跑代码查问题')), shown(contextBox('审查代码')), shown(contextBox('改文案'))]).toEqual(['15万', '30万', '15万'])
  expect(contextBox('做界面')).toBeNull()
  expect(within(rowOf('做界面')).getByText('不单独设上限')).toBeTruthy()

  let saved!: () => void
  api.setRole.mockImplementationOnce(async (id, choice) => { await new Promise<void>(resolve => { saved = resolve }); return api.setRole.getMockImplementation()!(id, choice) })
  fireEvent.change(contextBox('跑代码查问题')!, { target: { value: '200000' } })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-read', { model: 'gpt-6.3-astra', effort: 'high', context: 200_000 })
  expect([shown(contextBox('跑代码查问题')), contextBox('跑代码查问题')!.disabled, modelBox('跑代码查问题').disabled]).toEqual(['20万', true, true])
  await act(async () => { saved() })
  expect([shown(contextBox('跑代码查问题')), contextBox('跑代码查问题')!.disabled]).toEqual(['20万', false])
  expect(within(rowOf('跑代码查问题')).getByRole('status').textContent).toBe(t('dispatch.roleSaved'))
  await act(async () => { fireEvent.change(contextBox('写关键代码')!, { target: { value: '0' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-write', { model: 'gpt-6.3-astra', effort: 'high', context: 0 })
  expect(shown(contextBox('写关键代码'))).toBe('不限')

  // 改模型、改强度：不带上限，上限留着原来的。
  await act(async () => { fireEvent.change(effortBox('跑代码查问题')!, { target: { value: 'low' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-read', { model: 'gpt-6.3-astra', effort: 'low' })
  await act(async () => { fireEvent.change(modelBox('审查代码'), { target: { value: 'gpt-6.3-mini' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-review', { model: 'gpt-6.3-mini', effort: 'medium' })
  expect([shown(contextBox('跑代码查问题')), shown(contextBox('审查代码'))]).toEqual(['20万', '30万'])
})

it('上限没存上退回原值并说明；恢复默认时上限马上回到 15 万；模型清单没读到的那一家上限也只能看；可选档位之外的现有值照样显示', async () => {
  const { api } = await openRoles(snap => ({
    roles: withLimits(snap).roles.map(item => item.id === 'codex-read' ? { ...item, context: 300_000, changed: true } : item.id === 'codex-write' ? { ...item, context: 120_000 } : item),
    models: { ...snap.models, antigravity: [] },
  }))
  api.setRole.mockResolvedValueOnce(null)
  await act(async () => { fireEvent.change(contextBox('审查代码')!, { target: { value: '100000' } }) })
  expect(shown(contextBox('审查代码'))).toBe('30万')
  expect(within(rowOf('审查代码')).getByRole('alert').textContent).toBe(t('dispatch.roleFailed'))

  // 恢复默认：还没存完，上限已经回到默认。
  const real = api.setRole.getMockImplementation()!
  let saved!: () => void
  api.setRole.mockImplementationOnce((id, choice) => new Promise(resolve => { saved = () => { void real(id, choice).then(resolve) } }))
  fireEvent.click(screen.getByRole('button', { name: '跑代码查问题恢复默认' }))
  expect(api.setRole).toHaveBeenLastCalledWith('codex-read', undefined)
  expect([shown(contextBox('跑代码查问题')), contextBox('跑代码查问题')!.disabled]).toEqual(['15万', true])
  await act(async () => { saved() })
  expect([shown(contextBox('跑代码查问题')), contextBox('跑代码查问题')!.disabled]).toEqual(['15万', false])
  expect(screen.queryByRole('button', { name: '跑代码查问题恢复默认' })).toBeNull()

  expect(optionTexts(contextBox('写关键代码')!)).toEqual(['12万', '10万', '15万', '20万', '30万', '不限'])
  expect([shown(contextBox('出方案')), contextBox('出方案')!.disabled, contextBox('出方案')!.closest('label')!.hasAttribute('data-readonly')]).toEqual(['15万', true, true])
})

it('派活脚本还不会读上限时，分工页和以前一样：没有上限下拉，也不写共用', async () => {
  await openRoles()
  expect(screen.queryAllByRole('combobox').filter(box => box.getAttribute('aria-label')?.includes('上限'))).toEqual([])
  expect(screen.queryByText('不单独设上限')).toBeNull()
})

it('恢复默认还没存完时离开分工页再进来，那一行仍然不能点，存完才放开', async () => {
  const { api, page } = await openRoles(snap => ({ ...withLimits(snap), roles: withLimits(snap).roles.map(item => item.id === 'codex-read' ? { ...item, model: 'gpt-6.3-mini', effort: 'low', changed: true } : item) }))
  const real = api.setRole.getMockImplementation()!
  let saved!: () => void
  api.setRole.mockImplementationOnce((id, choice) => new Promise(resolve => { saved = () => { void real(id, choice).then(resolve) } }))
  fireEvent.click(screen.getByRole('button', { name: '跑代码查问题恢复默认' }))
  page.unmount()
  await defaultPage(api)
  // 这时框里还是旧的模型和强度：要是能点，只改上限就会把它们写回去。
  expect([shown(modelBox('跑代码查问题')), modelBox('跑代码查问题').disabled, effortBox('跑代码查问题')!.disabled, contextBox('跑代码查问题')!.disabled]).toEqual(['GPT-6.3 Mini', true, true, true])
  expect(rowOf('跑代码查问题').getAttribute('aria-busy')).toBe('true')
  expect(modelBox('写关键代码').disabled).toBe(false)
  fireEvent.change(contextBox('跑代码查问题')!, { target: { value: '300000' } })
  expect(api.setRole).toHaveBeenCalledTimes(1)
  await act(async () => { saved() })
  await settle()
  expect([shown(modelBox('跑代码查问题')), shown(contextBox('跑代码查问题')), modelBox('跑代码查问题').disabled, contextBox('跑代码查问题')!.disabled]).toEqual(['GPT-6.3 Astra', '15万', false, false])
})

it('审查代码留在 Codex 组原位置，模型下拉按 Codex 和 Antigravity 分组，选 Antigravity 不误报且说明只对 Codex 升强度', async () => {
  const { api } = await openRoles(snap => ({
    ...snap,
    roles: snap.roles.map(item => item.id === 'codex-review' ? { ...item, agent: 'antigravity', model: 'gemini-4-argon', effort: 'high', changed: true } : item),
  }))

  // 仍在 Codex 组原来的第三个位置，不会挪到 Antigravity 组。
  const codexSection = screen.getByRole('region', { name: 'Codex' })
  const agySection = screen.getByRole('region', { name: 'Antigravity' })
  expect([...codexSection.querySelectorAll('li[data-role]')].map(el => el.getAttribute('data-role'))).toEqual(['codex-write', 'codex-read', 'codex-review'])
  expect([...agySection.querySelectorAll('li[data-role]')].map(el => el.getAttribute('data-role'))).toEqual(['agy-write', 'agy-read', 'agy-plan', 'agy-copy'])

  // 说明文字明确「碰到钱……强度自动至少很深」只对 Codex 成立。
  const desc = within(rowOf('审查代码')).getByText(/改完先把关/u).textContent
  expect(desc).toContain('用 Codex')
  expect(desc).toContain('很深')

  // 下拉按家分组（optgroup 写「Codex」「Antigravity」），选了 Antigravity 模型不误报「选不到了」。
  const select = modelBox('审查代码')
  const groups = [...select.querySelectorAll('optgroup')]
  expect(groups.map(group => group.label)).toEqual(['Codex', 'Antigravity'])
  expect([...groups[0]!.querySelectorAll('option')].map(option => option.textContent)).toEqual(['GPT-6.3 Astra', 'GPT-6.3 Mini'])
  expect([...groups[1]!.querySelectorAll('option')].map(option => option.textContent)).toEqual(['Gemini 4 Neon', 'Gemini 4 Argon', 'Gemini 4 Carbon'])
  expect([shown(select), shown(effortBox('审查代码'))]).toEqual(['Gemini 4 Argon', '深'])
  expect(within(rowOf('审查代码')).queryByRole('alert')).toBeNull()

  // 切到不分强度的 Antigravity 模型，再切回 Codex 模型。
  await act(async () => { fireEvent.change(select, { target: { value: 'gemini-4-carbon' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-review', { model: 'gemini-4-carbon', effort: '' })
  expect(effortBox('审查代码')).toBeNull()
  await act(async () => { fireEvent.change(select, { target: { value: 'gpt-6.3-astra' } }) })
  expect(api.setRole).toHaveBeenLastCalledWith('codex-review', { model: 'gpt-6.3-astra', effort: 'medium' })
  expect([shown(select), shown(effortBox('审查代码'))]).toEqual(['GPT-6.3 Astra', '中'])
})

it('Antigravity 清单读不到时审查代码仍可选 Codex；两家都读不到才只读', async () => {
  await openRoles(snap => ({
    roles: snap.roles.map(item => item.id === 'codex-review' ? { ...item, agent: 'antigravity', model: 'gemini-4-carbon', effort: 'high', changed: true } : item),
    models: { ...snap.models, antigravity: [] },
  }))
  const select = modelBox('审查代码')
  expect(select.disabled).toBe(false)
  expect([...select.querySelectorAll('optgroup')].map(group => group.label)).toEqual(['Codex'])
  expect(shown(select)).toBe('Gemini 4 Carbon')
  expect(within(rowOf('审查代码')).queryByRole('alert')).toBeNull()
  cleanup()
  resetDispatchMemory()
  entered = false

  await openRoles(snap => ({ ...snap, models: { ...snap.models, codex: [], antigravity: [] } }))
  expect(modelBox('审查代码').disabled).toBe(true)
  expect(within(rowOf('审查代码')).queryByRole('button')).toBeNull()
})

it('审查代码现在选的那一家清单没读到：这一行写明先留着、可以换成哪家；Codex 没读到时组头不说审查也不能改', async () => {
  const agy = (snap: RolesSnapshot) => snap.roles.map(item => item.id === 'codex-review' ? { ...item, agent: 'antigravity' as const, model: 'gemini-4-carbon', effort: 'high', changed: true } : item)
  const { api } = await openRoles(snap => ({ roles: agy(snap), models: { ...snap.models, antigravity: [] } }))
  expect(rowOf('审查代码').textContent).toContain(t('dispatch.roleOtherOnly', { agent: 'Antigravity', other: 'Codex' }))
  expect(rowOf('写关键代码').textContent).not.toContain('没读到')
  await act(async () => { fireEvent.change(modelBox('审查代码'), { target: { value: 'gpt-6.3-astra' } }) }); await settle()
  expect(api.setRole).toHaveBeenLastCalledWith('codex-review', expect.objectContaining({ model: 'gpt-6.3-astra' }))
  cleanup(); resetDispatchMemory()
  // 反过来：Codex 的没读到，审查还能换成 Antigravity 的。
  await openRoles(snap => ({ ...snap, models: { ...snap.models, codex: [] } }))
  const codex = screen.getByRole('region', { name: 'Codex' })
  expect([codex.textContent!.includes(t('dispatch.roleNoModels')), codex.textContent!.includes(t('dispatch.roleNoModelsButReview'))]).toEqual([false, true])
  expect(modelBox('审查代码').disabled).toBe(false)
  expect(rowOf('审查代码').textContent).toContain(t('dispatch.roleOtherOnly', { agent: 'Codex', other: 'Antigravity' }))
  cleanup(); resetDispatchMemory()
  // 清单都读到了、两家都没读到，这一行都不写。
  for (const models of [{}, { codex: [], antigravity: [] }]) {
    await openRoles(snap => ({ ...snap, models: { ...snap.models, ...models } }))
    expect(rowOf('审查代码').textContent).not.toContain('没读到')
    cleanup(); resetDispatchMemory()
  }
})

it('在设置里关掉的助手：写明是关掉了、打开后才能选，不叫他去查登录；Codex 和 Antigravity 一个说法，没读到清单的照旧', async () => {
  const says = (key: 'dispatch.roleOff' | 'dispatch.roleOffButReview' | 'dispatch.roleNoModels', agent: string) => t(key, { agent })
  const part = (name: string) => screen.getByRole('region', { name })
  const boxes = (name: string) => within(part(name)).getAllByRole('combobox').filter(box => !(box as HTMLSelectElement).disabled).map(box => box.getAttribute('aria-label'))
  // 关掉 Antigravity：后台给的是空清单；审查正选着它的模型。
  await openRoles(snap => ({ off: ['antigravity'], models: { ...snap.models, antigravity: [] }, roles: snap.roles.map(item => item.id === 'codex-review' ? { ...item, agent: 'antigravity' as const, model: 'gemini-4-carbon', effort: 'high', changed: true } : item) }))
  expect(part('Antigravity').textContent).toContain(says('dispatch.roleOff', 'Antigravity'))
  expect(boxes('Antigravity')).toEqual([])
  expect(screen.getByText(says('dispatch.roleOff', 'Antigravity')).dataset.off).toBe('')
  expect(rowOf('审查代码').textContent).toContain(t('dispatch.roleOtherOff', { agent: 'Antigravity', other: 'Codex' }))
  expect(screen.getByRole('region', { name: t('dispatch.roles') }).textContent).not.toMatch(/没读到|没有读到|已登录/u)
  cleanup(); resetDispatchMemory()
  // 关掉 Codex：本机还留着它的清单，一样不能选，也不说「原来选的用不了了」；审查还能换成 Antigravity 的。
  await openRoles(snap => ({ ...snap, off: ['codex'], roles: snap.roles.map(item => item.agent === 'codex' ? { ...item, missing: true as const } : item) }))
  expect(part('Codex').textContent).toContain(says('dispatch.roleOffButReview', 'Codex'))
  expect([shown(modelBox('写关键代码')), modelBox('写关键代码').disabled, modelBox('审查代码').disabled]).toEqual(['GPT-6.3 Astra', true, false])
  expect(optionTexts(modelBox('审查代码')).slice(1)).toEqual(['Gemini 4 Neon', 'Gemini 4 Argon', 'Gemini 4 Carbon'])
  expect(rowOf('审查代码').textContent).toContain(t('dispatch.roleOtherOff', { agent: 'Codex', other: 'Antigravity' }))
  expect(within(part('Codex')).queryByRole('alert')).toBeNull()
  cleanup(); resetDispatchMemory()
  // 一家关掉、一家没读到：各说各的。
  await openRoles(snap => ({ ...snap, off: ['codex'], models: { ...snap.models, antigravity: [] } }))
  expect(part('Codex').textContent).toContain(says('dispatch.roleOff', 'Codex'))
  expect(screen.getByText(t('dispatch.roleNoModels')).dataset.off).toBeUndefined()
  expect(part('Antigravity').textContent).not.toContain(says('dispatch.roleOff', 'Antigravity'))
})

it('离开页面期间过期的压缩提示，回来时一下也不显示；没过期的还在', async () => {
  const api = bridge([group('网店')], { 网店: { context: ctx(363_400) } })
  const view = () => render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  let page = await open(api)
  api.compact.mockResolvedValueOnce('failed')
  await press(compactButton)
  expect(screen.getByRole('alert').textContent).toBe('没压缩成，再试一次。')
  page.unmount()
  await tick(3_000)
  // 不等任何定时器，看第一眼画出来的。
  page = view()
  expect(screen.getByRole('alert').textContent).toBe('没压缩成，再试一次。')
  page.unmount()
  await tick(3_000)
  view()
  expect(compactButton()).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

const item = (kind: BoardItem['kind'], id: string, text: string, ago: number, more: Partial<BoardItem> = {}): BoardItem =>
  ({ id: `${kind}:${id}`, project: '网店', projectName: '网店', kind, text, from: 'claude', at: now - ago * min, source: { type: 'message', id }, ...more })
const section = (kind: BoardItem['kind']) => screen.queryByRole('region', { name: t(`dispatch.board.${kind}`) })
const boardRow = () => nav().getAllByRole('listitem')[0]!

it('打开调度先看「全部项目」：四段按顺序列，空的不显示，群名旁写几个问题；什么都没有时说一声', async () => {
  const api = bridge([group('网店', { waiting: true }), group('知识库')])
  api.boardItems = [item('ask', 'a', '要上线吗？', 5, { options: ['上线', '等等'] }), item('ask', 'b', '留哪一版？', 9), item('blocked', 'c', '额度用完了。', 30, { project: '知识库', projectName: '知识库' }),
    item('running', 'd', '整理文案', 0, { from: 'codex', outside: true, source: { type: 'run', id: 'codex-worker/d' } })]
  await open(api, null)
  expect(within(screen.getByRole('region', { name: '全部项目' })).getAllByRole('heading', { level: 3 }).map(head => head.textContent)).toEqual(['等你拍板2', '遇到阻碍1', '正在推进1'])
  expect(section('done')).toBeNull()
  expect(section('running')!.textContent).toContain('网店Codex群外派的刚刚整理文案')
  expect(boardRow().textContent).toContain('2 件等你 · 1 件卡住 · 1 件在推进')
  expect(within(groupButton('网店')).getByRole('img', { name: '2 件等你' }).textContent).toBe('2')
  expect(within(groupButton('知识库')).queryByRole('img')).toBeNull()
  api.boardItems = [item('blocked', 'c', '额度用完了。', 30)]
  await tick(DISPATCH_REFRESH_MS)
  expect(boardRow().textContent).toContain('1 件卡住')
  expect(boardRow().textContent).not.toContain(t('dispatch.board.idle'))
  api.boardItems = []
  await tick(DISPATCH_REFRESH_MS)
  expect(screen.getByText(t('dispatch.board.empty'))).toBeTruthy()
  expect(boardRow().textContent).toContain(t('dispatch.board.idle'))
})

it('总看板还没读到时写「正在读取」，不先说没有要处理的事', async () => {
  const api = bridge()
  api.board.mockReturnValue(new Promise(() => {}))
  await open(api, null)
  expect(boardRow().textContent).toContain(t('dispatch.board.loading'))
  expect(boardRow().textContent).not.toContain(t('dispatch.board.idle'))
})

it('在总看板点选项只回那一题，留在原位停用到读回来；没送到能重新点并说原因', async () => {
  const api = bridge()
  api.boardItems = [item('ask', 'a', '要上线吗？', 5, { options: ['上线', '等等'] }), item('ask', 'b', '留哪一版？', 9, { options: ['新版'] })]
  await open(api, null)
  api.say.mockResolvedValueOnce('signed-out')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '回答「网店」：上线' })) })
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.say.signed-out'))
  expect(section('ask')!.textContent).toContain('要上线吗？')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '回答「网店」：上线' })) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '上线', 'a')
  // 还没读回来：卡片在原位，连同别的题都点不动。
  expect(section('ask')!.textContent).toContain(t('dispatch.answering', { option: '上线' }))
  expect(screen.getAllByRole('button', { name: /^回答/u }).every(button => (button as HTMLButtonElement).disabled)).toBe(true)
  api.boardItems = api.boardItems.slice(1)
  await tick(DISPATCH_REFRESH_MS)
  expect(section('ask')!.textContent).not.toContain('要上线吗？')
  expect(section('ask')!.textContent).toContain('留哪一版？')
})

it('点一件事：派活开细节；群消息跳到那个群，缩起的旧事先展开并停在那条上', async () => {
  const old = msg('claude', 'summary', '旧事做完了。', 200, { id: 'old' })
  const api = bridge([group('网店')], { 网店: { messages: [msg('me', 'say', '第一件', 210), old, msg('me', 'say', '第二件', 100), msg('claude', 'summary', '好了。', 90), msg('me', 'say', '第三件', 50), msg('claude', 'summary', '也好了。', 40)] } })
  api.boardItems = [item('running', 'd', '整理文案', 3, { from: 'codex', source: { type: 'run', id: 'codex-worker/d' } }), item('done', 'old', '旧事做完了。', 200)]
  await open(api, null)
  fireEvent.click(screen.getByRole('button', { name: '看这件活的细节：整理文案' }))
  await settle()
  expect(screen.getByRole('complementary', { name: t('dispatch.drawer') })).toBeTruthy()
  expect(api.detail).toHaveBeenCalledWith('codex-worker/d')
  fireEvent.click(screen.getByRole('button', { name: '到「网店」群里看这条：旧事做完了。' }))
  await settle()
  expect(screen.queryByRole('complementary')).toBeNull()
  expect(screen.getByRole('region', { name: '网店' })).toBeTruthy()
  expect((document.activeElement as HTMLElement).dataset.msg).toBe('old')
  // 换页回来还在这个群，不跳回总看板。
  expect(groupButton('网店').getAttribute('aria-current')).toBe('true')
})

it('三家对话里原生的「等你决定」也算拍板，归到最里面那个项目，点了打开那段对话；子任务不算', async () => {
  const ask = { id: 'q', kind: 'approval' as const, at: now - 2 * min, label: '等你选择', native: { kind: 'question' as const, questions: [{ question: '选一种配色', header: '', multiSelect: false, options: [] }] } }
  const sessions = [talk('a', '改首页', '/Users/me/网店/前台/src', 2, { attentions: [ask] }), talk('b', '子任务', '/Users/me/网店', 2, { parentId: 'a', attentions: [ask] }), talk('c', '别处', '/tmp/x', 2, { attentions: [{ ...ask, at: now - 4 * min }] })]
  const opened = vi.fn<(session: MonitorSession) => void>()
  const api = bridge([group('网店'), group('前台', { dir: '/Users/me/网店/前台' })])
  render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} sessions={sessions} titleOf={session => session.title} onOpenSession={opened} />)
  await settle()
  expect(within(section('ask')!).getAllByRole('article').map(node => node.textContent)).toEqual(['CC前台Claude Code2 分钟前改首页：选一种配色'])
  fireEvent.click(screen.getByRole('button', { name: '打开这段对话：改首页：选一种配色' }))
  expect(opened).toHaveBeenCalledWith(sessions[0])
  // 在总览点过「不用处理」的，这里也跟着收走。
  act(() => dismiss(nativePoints([sessions[0]!], {}, now)[0]!))
  expect(section('ask')).toBeFalsy()
})

it('在总看板直接回答的问题写全原文，标识符一个字都不少', async () => {
  const api = bridge()
  api.boardItems = [item('ask', 'a', '删除表 user_test 吗？\n另一张 usertest 不动。', 5, { options: ['删除'] })]
  await open(api, null)
  expect(section('ask')!.textContent).toContain('删除表 user_test 吗？')
  fireEvent.click(within(section('ask')!).getByRole('button', { name: /^看背景/u }))
  expect(section('ask')!.textContent).toContain('另一张 usertest 不动。')
  // 读屏听到的也是原题：打开的按钮念全文，回答的按钮指着原题。
  expect(within(section('ask')!).getAllByRole('button')[0]!.getAttribute('aria-label')).toContain('删除表 user_test 吗？')
  const answer = screen.getByRole('button', { name: '回答「网店」：删除' })
  expect(document.getElementById(answer.getAttribute('aria-describedby')!)!.textContent).toContain('删除表 user_test 吗？')
})

it('总看板上问的时候是只看不改，选项下面说明点了也只看；动手做的不写', async () => {
  const api = bridge([group('网店')])
  api.boardItems = [item('ask', 'a', '接着查首页吗？', 5, { options: ['接着查'], look: true }), item('ask', 'b', '要上线吗？', 9, { options: ['上线'] })]
  await open(api, null)
  const looking = screen.getByRole('button', { name: '回答「网店」：接着查' })
  expect(looking.getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)!.textContent).join()).toContain(zh['dispatch.look.askOn'])
  expect(screen.getAllByText(zh['dispatch.look.askOn'])).toHaveLength(1)
})

it('群外的活：有在跑的就展开，只剩今天结束的先收起；点一件看细节', async () => {
  const api = bridge([group('网店')], { 网店: { outside: [run('codex-worker/x'), run('agy-worker/y', 'failed', { agent: 'antigravity', title: '查日志', reason: 'quota', endedAt: now - 20 * min })] } })
  await open(api)
  const box = () => screen.getByRole('region', { name: '群外的活（2）' })
  expect(within(box()).getAllByRole('listitem').map(node => node.textContent)).toEqual(['CXCodex优惠金额计算在干活干了 41 分钟', 'AGAntigravity查日志出错额度用完了14:40 结束'])
  fireEvent.click(within(box()).getByRole('button', { name: '看细节：查日志' }))
  await settle()
  expect(api.detail).toHaveBeenCalledWith('agy-worker/y')
  api.store.get('网店')!.outside = api.store.get('网店')!.outside.map(one => ({ ...one, state: 'done' as const }))
  await tick(CHAT_REFRESH_MS)
  expect(within(box()).queryAllByRole('listitem')).toEqual([])
  fireEvent.click(within(box()).getByRole('button', { name: '群外的活（2）' }))
  expect(within(box()).getAllByRole('listitem')).toHaveLength(2)
})

it('从总看板跳到群里那条时只滚消息列表，不推动外面的框', async () => {
  const into = vi.fn(), prior = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: into })
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return (this as HTMLElement).dataset.msg ? new DOMRect(0, 900, 500, 100) : new DOMRect(0, 100, 500, 400)
  })
  try {
    const api = bridge([group('网店')], { 网店: { messages: [msg('claude', 'failed', '额度用完了。', 20, { id: 'z' })] } })
    api.boardItems = [item('blocked', 'z', '额度用完了。', 20)]
    await open(api, null)
    fireEvent.click(screen.getByRole('button', { name: '到「网店」群里看这条：额度用完了。' }))
    await settle()
    const row = document.activeElement as HTMLElement
    expect(row.dataset.msg).toBe('z')
    let box = row.parentElement
    while (box && box.scrollTop === 0) box = box.parentElement
    // 那条在列表顶往下 800，列表高 400、它高 100：滚 650 正好居中。
    expect(box?.scrollTop).toBe(650)
    expect(box?.parentElement?.closest('section')?.scrollTop).toBe(0)
    expect(into).not.toHaveBeenCalled()
  } finally {
    rect.mockRestore()
    if (prior) Object.defineProperty(Element.prototype, 'scrollIntoView', prior); else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  }
})

/** 一个群的聊天，任务照正式的算法从消息里算出来。 */
const told = (messages: GroupMessage[], change: (tasks: GroupTask[]) => void = () => {}): Partial<GroupChat> => { const tasks = groupTasks(messages, [], false); change(tasks); return { messages, tasks } }
const spent = (word: string) => screen.queryAllByRole('group').find(item => item.getAttribute('aria-label')?.startsWith(word)) ?? null
/** 一件做到一半卡住的事：分了工、一家交了成果、一家出错、总指挥又补了一句要求。 */
const stuck = () => [
  msg('me', 'say', '把结算页改成一步', 60, { id: 'start' }),
  msg('claude', 'plan', '分三块做。', 59, { goal: '结算页改成一步完成', tasks: [{ from: 'codex', text: '改金额计算' }, { from: 'antigravity', text: '查支付文档' }, { from: 'claude', text: '改界面' }] }),
  msg('antigravity', 'report', '文档查完了。', 50, { id: 'doc', results: [{ name: '支付文档要点.md', kind: 'file', target: '/Users/me/网店/支付文档要点.md' }, { name: '支付平台说明', kind: 'link', target: 'https://example.com/pay' }] }),
  msg('codex', 'failed', '跑测试时沙箱拦了写入。先停下了。', 40, { id: 'fail' }),
  msg('me', 'say', '金额保留两位小数', 30),
]

it('两件事各有自己的标准，互不串；核对结果归到它说的那件，点它打开那件的清单', async () => {
  const before = [msg('me', 'say', '首页太慢', 300, { id: 'old' }),
    msg('claude', 'plan', '先看图片', 299, { goal: '加快首页' }), msg('claude', 'summary', '好了', 290)]
  // 核对结果晚到，那时已经在做下一件了。
  const api = bridge([group('网店')], { 网店: told([...before, ...stuck(), msg('claude', 'status', '逐条核对完了', 1, { accept: 'old' })], tasks => {
    for (const task of tasks) task.acceptance = { doer: ['claude'], items: [{ id: '标准', text: task.id + '的标准', state: 'unsure', why: '缺少依据' }] }
  }) })
  await open(api)
  const old = () => blockAt('old')
  expect(old()).toBeUndefined()
  expect(blockAt('start')!.textContent).toContain('start的标准')
  expect(blockAt('start')!.textContent).not.toContain('old的标准')
  expect(blockAt('start')!.textContent).not.toContain('逐条核对完了')
  fireEvent.click(screen.getByRole('button', { expanded: false, name: /加快首页/u }))
  await settle()
  expect(old()!.querySelectorAll('[data-accept]')).toHaveLength(1)
  expect(old()!.querySelector('[data-accept]')!.textContent).toContain('old的标准')
  expect(old()!.textContent).not.toContain('start的标准')
  fireEvent.click(within(old()!).getByRole('button', { name: t('dispatch.accept.result') }))
  await settle()
  expect((document.activeElement as HTMLElement).dataset.accept).toBe('old')
})

it('一件事一块写全：你说的、卡在哪、每家做到哪、成果和状态；没有的那几样不占地方，没说过事的群写还没开工', async () => {
  const api = bridge([group('网店'), group('知识库'), group('空群')], { 网店: told(stuck()), 知识库: told([msg('me', 'say', '查一下去年的报价', 5)]) })
  await open(api, '网店')
  const box = block('结算页改成一步完成')
  expect(box.querySelector('header')!.textContent).toBe('出错停下结算页改成一步完成14:30')
  expect(box.textContent).toContain('你说的金额保留两位小数')
  expect(box.textContent).toContain('跑测试时沙箱拦了写入。先停下了。')
  expect(within(box).getAllByRole('heading', { level: 4 }).map(node => node.textContent)).toEqual(['做到哪', '成果'])
  expect([...box.querySelectorAll<HTMLElement>('li[data-state]')].map(item => [item.dataset.state, item.textContent])).toEqual([['failed', 'CXCodex：改金额计算没做成'], ['done', 'AGAntigravity：查支付文档做完'], ['waiting', 'CCClaude Code：改界面等着']])
  expect(within(within(box).getByRole('list', { name: t('dispatch.results') })).getAllByRole('button').map(button => button.textContent)).toEqual(['支付文档要点.md', '支付平台说明'])

  // 只说过一句、还没分工：没有「做到哪」「成果」，按状态写一句。
  fireEvent.click(groupButton('知识库'))
  await settle()
  expect(blocks()).toEqual([['idle', '查一下去年的报价']])
  expect(block('查一下去年的报价').textContent).toContain(t('dispatch.task.bare.idle'))
  expect(within(block('查一下去年的报价')).queryAllByRole('heading', { level: 4 })).toEqual([])

  fireEvent.click(groupButton('空群'))
  await settle()
  expect(blocks()).toEqual([])
  expect(screen.getByRole('heading', { level: 3, name: t('dispatch.empty.title') })).toBeTruthy()
  expect(document.activeElement).toBe(input())
})

it('他自己点停的不用出错的红框，写明文件留着、再说一句就接着干', async () => {
  const api = bridge([group('网店')], { 网店: told([msg('me', 'say', '改结算页', 9), msg('claude', 'stopped', '都停下了，已经改的文件留着。再说一句就接着干。', 5)]) })
  await open(api)
  const box = block('改结算页')
  expect(box.dataset.look).toBe('stopped')
  expect(box.querySelector('[data-calm]')!.textContent).toContain('已经改的文件留着。再说一句就接着干')
  expect(document.body.textContent).not.toMatch(/件出错|出错停下/u)
})

it('每种状态各有一块牌子，群头写有几件要他处理', async () => {
  const api = bridge([group('网店')], { 网店: told([msg('me', 'say', '改结算页', 9)]) })
  await open(api)
  const seen: string[] = []
  for (const state of ['running', 'waiting', 'blocked', 'stopped', 'done', 'idle'] as const) {
    api.store.get('网店')!.tasks = [{ ...api.store.get('网店')!.tasks[0]!, state }]
    await tick(CHAT_REFRESH_MS)
    seen.push(block('改结算页').querySelector('header span')!.textContent! + '｜' + screen.getByRole('heading', { level: 2, name: '网店' }).nextElementSibling!.textContent)
  }
  expect(seen).toEqual(['在做｜1 件在做', '等你拍板｜1 件等你', '出错停下｜1 件出错', '已停下｜1 件已停下', '做完了｜没有要你处理的事', '停着｜没有要你处理的事'])
})

it('长回报展开后，剩下的一开头就是缩进的代码：照代码显示，第一行的缩进不丢', async () => {
  const code = '    const a = 1\n      const b = 2'
  await open(bridge(undefined, { 网店: { messages: [msg('me', 'say', '看看', 5), msg('claude', 'summary', `改好了，代码是这样。\n\n${code}\n\n完了。`, 1)] } }))
  fireEvent.click(screen.getByRole('button', { name: /^看全部/u })); await settle()
  expect(document.querySelector('[data-block] pre')?.textContent).toMatch(/const a = 1 *\n  const b = 2/u)
})
it('正在读取、读不到各写一句，不当成空的群；读到了就换成内容', async () => {
  const api = bridge([group('网店', { last: msg('claude', 'say', '在做', 1) })], { 网店: { messages: [msg('me', 'say', '改结算页', 9)] } })
  let answer!: (value: GroupChat | null) => void
  api.chat.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  await open(api)
  expect(screen.getByRole('status').textContent).toBe(t('dispatch.group.loading'))
  await act(async () => { answer(null) })
  expect(screen.getByRole('status').textContent).toBe(t('dispatch.group.unread'))
  expect(screen.queryByText(t('dispatch.empty.title'))).toBeNull()
  await tick(CHAT_REFRESH_MS)
  expect(blocks()).toEqual([['idle', '改结算页']])
  expect(screen.queryByRole('status')).toBeNull()
})

it('展开了的都记着：刷新、切群、换页回来不收回去；打到一半的字和焦点也在', async () => {
  const api = bridge([group('网店'), group('知识库')], { 网店: told([msg('me', 'say', '首页太慢', 1500), msg('claude', 'summary', '快了一半。', 1490), ...stuck()]) })
  const page = await open(api, '网店')
  const state = () => [olds()[0]!.getAttribute('aria-expanded'), within(block('结算页改成一步完成')).getByRole('button', { name: /^看过程/u }).getAttribute('aria-expanded')]
  expect(state()).toEqual(['false', 'false'])
  fireEvent.click(olds()[0]!)
  fireEvent.click(within(block('结算页改成一步完成')).getByRole('button', { name: /^看过程/u }))
  type('打到一半')
  input().focus()
  api.store.get('网店')!.messages.push(msg('codex', 'report', '又改了一处', 0))
  await tick(CHAT_REFRESH_MS)
  expect([...state(), input().value, document.activeElement === input()]).toEqual(['true', 'true', '打到一半', true])
  fireEvent.click(groupButton('知识库'))
  await settle()
  fireEvent.click(groupButton('网店'))
  await settle()
  expect([...state(), input().value]).toEqual(['true', 'true', '打到一半'])
  page.unmount()
  await open(api)
  expect([...state(), input().value]).toEqual(['true', 'true', '打到一半'])
})

it('等他定的排最前；他正在打字时先不换位置，字没了再换', async () => {
  const api = bridge([group('网店'), thing('网店#1', '补测试', {}, { busy: true }), thing('网店#2', '改结算页', { openedAt: now - 90 * min }, { busy: true })],
    { '网店#1': { messages: [msg('me', 'say', '补测试', 30)], runs: [run('a')] }, '网店#2': { messages: [msg('me', 'say', '改结算页', 90)], runs: [run('b')] } })
  await open(api, '网店')
  expect(blocks()).toEqual([['running', '补测试'], ['running', '改结算页']])
  aim('补测试')
  type('再补两条')
  input().focus()
  api.store.get('网店#2')!.messages.push(msg('claude', 'ask', '留哪一版？', 0, { options: ['新版', '旧版'] }))
  await tick(CHAT_REFRESH_MS)
  expect(blocks()).toEqual([['running', '补测试'], ['ask', '改结算页']])
  type('')
  await tick(CHAT_REFRESH_MS)
  expect(blocks()).toEqual([['ask', '改结算页'], ['running', '补测试']])
  expect(document.activeElement).toBe(input())
})

it('从总看板跳到某条消息：收着的那件和「看过程」自动展开，只滚这一列，焦点落上去', async () => {
  const into = vi.fn(), prior = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: into })
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return (this as HTMLElement).dataset.msg ? new DOMRect(0, 900, 500, 100) : new DOMRect(0, 100, 500, 400)
  })
  try {
    const api = bridge([group('网店')], { 网店: told([msg('me', 'say', '首页太慢', 1500), msg('codex', 'report', '图片太大。', 1495, { id: 'old' }), msg('claude', 'summary', '快了一半。', 1490), ...stuck()]) })
    api.boardItems = [item('done', 'old', '图片太大。', 1495)]
    const page = await open(api, null)
    fireEvent.click(screen.getByRole('button', { name: /图片太大/u }))
    await settle()
    expect((document.activeElement as HTMLElement).dataset.msg).toBe('old')
    expect(document.activeElement!.hasAttribute('data-reveal')).toBe(true)
    expect(block('首页太慢').contains(document.activeElement)).toBe(true)
    // 那条在列表顶往下 800，列表高 400、它高 100：滚 650 正好居中。
    const stream = page.container.querySelector<HTMLElement>('[class*=stream]')!
    expect(stream.scrollTop % 650).toBe(0)
    expect(stream.scrollTop).toBeGreaterThan(0)
    expect(stream.closest('section')!.scrollTop).toBe(0)
    expect(into).not.toHaveBeenCalled()
    // 几秒后不再描边，也不再抢焦点。
    await tick(6_000)
    expect(document.querySelector('[data-reveal]')).toBeNull()
  } finally {
    rect.mockRestore()
    if (prior) Object.defineProperty(Element.prototype, 'scrollIntoView', prior); else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  }
})

it('成果点一下就打开：那件事右边的和过程里消息下面的都行；文件不在了说一声', async () => {
  const api = bridge([group('网店')], { 网店: told(stuck()) })
  await open(api)
  openLogs()
  const side = () => within(screen.getAllByRole('list', { name: t('dispatch.results') })[0]!)
  fireEvent.click(side().getByRole('button', { name: '打开成果：支付平台说明' }))
  await settle()
  expect(api.openResult).toHaveBeenLastCalledWith('网店', 'doc', 1)
  expect(screen.queryByRole('alert')).toBeNull()
  // 带成果的那条汇报下面也列着。
  const report = screen.getAllByRole('article').find(item => item.textContent!.includes('文档查完了。'))!
  expect(within(within(report).getByRole('list', { name: t('dispatch.results') })).getAllByRole('button').map(button => button.textContent)).toEqual(['支付文档要点.md', '支付平台说明'])
  api.openResult.mockResolvedValueOnce(false)
  fireEvent.click(within(report).getByRole('button', { name: '打开成果：支付文档要点.md' }))
  await settle()
  expect(api.openResult).toHaveBeenLastCalledWith('网店', 'doc', 0)
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.result.openFailed'))
  // 取不到结果（接口出错）也按没打开说。
  api.openResult.mockRejectedValueOnce(new Error('x'))
  fireEvent.click(side().getByRole('button', { name: '打开成果：支付文档要点.md' }))
  await settle()
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.result.openFailed'))
})

it('用量：每件事的过程里写三家合计用了多少，「更多」里写今天多少，超过提醒线换警示样式并写进读屏的名字；和上下文是分开的两块；没有数据不显示', async () => {
  const api = bridge([group('网店')], { 网店: { ...told(stuck()), context: ctx(21_000) } })
  await open(api)
  openLogs(); menu()
  expect([spent('用了'), spent('今天')]).toEqual([null, null])
  const chat = api.store.get('网店')!
  chat.tasks = [{ ...chat.tasks[0]!, tokens: { claude: 8_200_000, codex: 3_000_000, antigravity: 1_200_000 } }]
  chat.today = { claude: 20_000_000, codex: 11_200_000 }
  await tick(CHAT_REFRESH_MS)
  let used = spent('用了')!, day = spent('今天')!
  expect([used.getAttribute('aria-label'), used.dataset.over, block('结算页改成一步完成').contains(used)]).toEqual(['用了 1,240 万', undefined, true])
  expect(tipOf(used).textContent).toBe(t('dispatch.tokens.taskTip') + 'Claude Code 820 万 · Codex 300 万 · Antigravity 120 万')
  expect([day.getAttribute('aria-label'), day.dataset.over, menu()!.contains(day) && menu()!.contains(useBox())]).toEqual(['今天 3,120 万', undefined, true])
  expect(tipOf(day).textContent).toBe(t('dispatch.tokens.dayTip') + 'Claude Code 2,000 万 · Codex 1,120 万')
  // 上下文还是自己那一块，带着「上下文」三个字。
  expect(useBox()!.getAttribute('aria-label')).toBe('上下文 2.1万 / 15万')
  expect(day.contains(useBox())).toBe(false)

  chat.tasks = [{ ...chat.tasks[0]!, tokens: { claude: 20_000_001 } }]
  chat.today = { claude: 30_000_000, antigravity: 22_000_000 }
  await tick(CHAT_REFRESH_MS)
  used = spent('用了')!; day = spent('今天')!
  expect([used.getAttribute('aria-label'), used.dataset.over]).toEqual(['用了 2,000 万，已经超过 2,000 万的提醒线', ''])
  expect([day.getAttribute('aria-label'), day.dataset.over]).toEqual(['今天 5,200 万，已经超过 5,000 万的提醒线', ''])
  expect(tipOf(day).textContent).toContain('已经超过 5,000 万的提醒线。')
  // 正好在线上不算超。
  chat.tasks = [{ ...chat.tasks[0]!, tokens: { claude: 20_000_000 } }]
  chat.today = { codex: 0 }
  await tick(CHAT_REFRESH_MS)
  expect([spent('用了')!.dataset.over, spent('今天')]).toEqual([undefined, null])
})

it('记下的要求画成居中的一行「记下了」；监控台自己说的话写「监控台」，用量超线的带警示样式；分工气泡顶上写目标；群清单的最后一句也不写成 Claude Code 说的', async () => {
  const messages = [...stuck().slice(0, 2), msg('claude', 'note', '以后都不用弹窗', 58, { id: 'n' }), msg('me', 'say', '到哪了', 20, { query: true }),
    msg('claude', 'status', '正在做：Codex 在改金额计算。', 20, { id: 's' }), msg('claude', 'status', '这件事已经用了 2,100 万，超过提醒线了。', 10, { id: 'o', over: 'task:start' })]
  const api = bridge([group('网店', { last: messages.at(-1)! }), group('知识库', { last: messages[2]! })], { 网店: told(messages) })
  await open(api, '网店')
  openLogs()
  const feed = block('结算页改成一步完成')
  const noteRow = within(feed).getByRole('note')
  expect([noteRow.textContent, noteRow.dataset.msg, within(feed).queryAllByRole('article').some(item => item.contains(noteRow))]).toEqual(['记下了：以后都不用弹窗', 'n', false])
  // 一条不丢、照时间排。
  expect([...feed.querySelectorAll<HTMLElement>('[data-msg]')].map(item => item.dataset.msg)).toEqual(messages.map(message => message.id))
  const rows = Object.fromEntries(screen.getAllByRole('article').map(item => [item.dataset.msg, item]))
  expect(rows.s!.textContent).toBe('监监控台14:40正在做：Codex 在改金额计算。')
  expect([rows.s!.dataset.agent, rows.s!.dataset.over, rows.o!.dataset.agent, rows.o!.dataset.over]).toEqual(['monitor', undefined, 'monitor', ''])
  expect(rows.o!.textContent).not.toContain('Claude Code')
  expect(screen.getAllByRole('article')[1]!.textContent).toBe('CCClaude Code分工14:01目标结算页改成一步完成分三块做。Codex改金额计算Antigravity查支付文档我自己改界面')
  // 问进度的那句不算新的一件事，还是原来那一块；答的那句不用翻过程就看得到。
  expect(blocks()).toHaveLength(1)
  expect(groupButton('网店').textContent).toContain('监控台这件事已经用了 2,100 万，超过提醒线了。')
  expect(groupButton('网店').textContent).not.toContain('Claude Code')
  expect(groupButton('知识库').textContent).toBe('知知识库14:02记下了：以后都不用弹窗')
})

it('交回得晚的汇报归旧的那件事，不算到新的一件里', async () => {
  const messages = [msg('me', 'say', '首页太慢', 300), msg('claude', 'plan', '让 Codex 查。', 299, { goal: '首页提速', tasks: [{ from: 'codex', text: '查慢在哪' }] }), msg('claude', 'summary', '先这样，快了一半。', 280),
    msg('me', 'say', '改个错别字', 100), msg('claude', 'summary', '改好了。', 95),
    msg('codex', 'failed', '查慢在哪：额度用完，没查完。', 60, { began: now - 299 * min, id: 'late' }),
    msg('me', 'say', '再做个导出', 5)]
  const api = bridge([group('网店')], { 网店: told(messages) })
  await open(api)
  expect(blocks()).toEqual([['idle', '再做个导出']])
  expect(olds().map(button => button.querySelector('b')!.textContent)).toEqual(['首页提速', '改个错别字'])
  fireEvent.click(olds()[0]!)
  openLogs()
  expect(block('首页提速').querySelector('[data-msg=late]')).toBeTruthy()
  expect(block('再做个导出').querySelector('[data-msg=late]')).toBeNull()
})

const lookGroup = () => screen.getByRole('radiogroup', { name: t('dispatch.look.label') })
const lookRadio = (look: boolean) => within(lookGroup()).getByRole('radio', { name: t(look ? 'dispatch.look.on' : 'dispatch.look.off') })
const lookNow = () => within(lookGroup()).getAllByRole('radio').map(radio => radio.getAttribute('aria-checked'))

it('只看不改：默认动手做；切了就保持，发话带上当时选的，草稿不动，输入框和发出去的那句都看得出来', async () => {
  const api = bridge()
  await open(api)
  expect(lookNow()).toEqual(['true', 'false'])
  expect(input().placeholder).toBe(t('dispatch.say.placeholder'))
  expect(input().closest('form')!.hasAttribute('data-look')).toBe(false)
  type('结算页为什么慢')
  input().focus()
  // 鼠标点切换不抢输入框的焦点。
  expect(fireEvent.mouseDown(lookRadio(true))).toBe(false)
  fireEvent.click(lookRadio(true))
  expect(lookNow()).toEqual(['false', 'true'])
  expect(document.activeElement).toBe(input())
  expect(input().value).toBe('结算页为什么慢')
  expect(input().placeholder).toBe(t('dispatch.look.placeholder'))
  expect(input().closest('form')!.hasAttribute('data-look')).toBe(true)
  let sent!: (value: 'ok') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { sent = resolve }))
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).toHaveBeenLastCalledWith('网店', '结算页为什么慢', undefined, undefined, true, undefined, 'new', expect.any(String))
  // 还没读回来的那句也带标记。
  expect(feedText()).toEqual(['总总指挥只看不改15:00结算页为什么慢'])
  api.store.get('网店')!.messages.push(msg('me', 'say', '结算页为什么慢', 0, { look: true }))
  await act(async () => { sent('ok') })
  await settle()
  expect(feedText()).toEqual(['总总指挥只看不改15:00结算页为什么慢'])
  // 发完还是只看；下一句点按钮发也一样。
  expect(lookNow()).toEqual(['false', 'true'])
  const first = api.store.get('网店')!.messages[0]!.id
  type('再看看首页')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发送/u })) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '再看看首页', undefined, undefined, true, undefined, first, expect.any(String))
  // 键盘：左右键换，焦点跟到选中的那一段；只有选中的那段在 Tab 顺序里。
  lookRadio(true).focus()
  fireEvent.keyDown(lookRadio(true), { key: 'ArrowLeft' })
  expect(lookNow()).toEqual(['true', 'false'])
  expect(document.activeElement).toBe(lookRadio(false))
  expect([lookRadio(false).tabIndex, lookRadio(true).tabIndex]).toEqual([0, -1])
  type('改成只算一次')
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).toHaveBeenLastCalledWith('网店', '改成只算一次', undefined, undefined, false, undefined, first, expect.any(String))
  await settle()
  // 动手做的不标；只问进度的就算记了 look 也不标。
  api.store.get('网店')!.messages.push(msg('me', 'say', '到哪了', 0, { query: true, look: true }))
  await tick(CHAT_REFRESH_MS)
  expect(feedText().slice(-2)).toEqual(['总总指挥15:00改成只算一次', '总总指挥15:00到哪了'])
})

it('只看不改：按群各记各的，没切过的照群里上一次的，页面里切过的优先，换页回来还在', async () => {
  const api = bridge([group('网店'), group('官网', { look: true })])
  const page = await open(api)
  const pick = async (name: string) => { fireEvent.click(groupButton(name)); await settle() }
  expect(lookNow()).toEqual(['true', 'false'])
  fireEvent.click(lookRadio(true))
  await pick('官网')
  // 官网上一次打字选的是只看。
  expect(lookNow()).toEqual(['false', 'true'])
  fireEvent.click(lookRadio(false))
  type('改首页')
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(api.say).toHaveBeenLastCalledWith('官网', '改首页', undefined, undefined, false, undefined, 'new', expect.any(String))
  await settle()
  await pick('网店')
  expect(lookNow()).toEqual(['false', 'true'])
  page.unmount()
  await open(api)
  expect(lookNow()).toEqual(['false', 'true'])
  await pick('官网')
  expect(lookNow()).toEqual(['true', 'false'])
  // 清掉记忆后回到群里记的。
  cleanup(); resetDispatchMemory(); entered = false
  await open(api, '官网')
  expect(lookNow()).toEqual(['false', 'true'])
})

it('只看不改：带附件发也带上选择；发送失败草稿和附件还回来，选择不变；录音中也能切', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(lookRadio(true))
  await pickFiles(new File(['x'], '报错.txt', { type: 'text/plain' }))
  await settle()
  type('看看这个报错')
  api.say.mockResolvedValueOnce('failed')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发送/u })) })
  await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店', '看看这个报错', undefined, ['f1'], true, undefined, 'new', expect.any(String))
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.say.failed'))
  expect(input().value).toBe('看看这个报错')
  expect(within(screen.getByRole('list', { name: t('dispatch.attach.list') })).getAllByRole('listitem')).toHaveLength(1)
  expect(lookNow()).toEqual(['false', 'true'])
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发送/u })) })
  await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店', '看看这个报错', undefined, ['f1'], true, undefined, 'new', expect.any(String))
  expect(feedText().at(-1)).toContain('只看不改')
  // 录音中输入框锁着，切换照常能点，听到的字不受影响。
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.mic.start') })) })
  await settle()
  await act(async () => { api.hearing!('再查一下首页') })
  expect((lookRadio(false) as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(lookRadio(false))
  expect(lookNow()).toEqual(['true', 'false'])
  expect(input().value).toBe('再查一下首页')
  expect(screen.getByRole('button', { name: t('dispatch.mic.stop') })).toBeTruthy()
})

it('只看不改：点拍板选项照问那一题时的来，不改输入框旁的切换；和现在选的不一样才在选项旁说明', async () => {
  const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [
    msg('me', 'say', '查查为什么慢', 10, { look: true }), msg('claude', 'ask', '接着查首页吗？', 8, { options: ['接着查'] }),
    msg('me', 'say', '到哪了', 7, { query: true }), msg('claude', 'ask', '要不要顺手清缓存？', 6, { options: ['清'] })] } })
  await open(api)
  // 现在选的是动手做，两道题都是只看时问的（中间那句只是问进度）。
  expect(asks().map(ask => ask.textContent!.includes(t('dispatch.look.askOn')))).toEqual([true, true])
  const option = within(asks()[0]!).getByRole('button', { name: '选「接着查」' })
  expect(document.getElementById(option.getAttribute('aria-describedby')!)!.textContent).toBe(t('dispatch.look.askOn'))
  // 切到只看，就一样了，不用说明。
  fireEvent.click(lookRadio(true))
  expect(screen.queryByText(t('dispatch.look.askOn'))).toBeNull()
  expect(within(asks()[0]!).getByRole('button', { name: '选「接着查」' }).hasAttribute('aria-describedby')).toBe(false)
  fireEvent.click(lookRadio(false))
  await act(async () => { fireEvent.click(within(asks()[0]!).getByRole('button', { name: '选「接着查」' })) })
  await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店', '接着查', api.store.get('网店')!.messages[1]!.id)
  expect(lookNow()).toEqual(['true', 'false'])
  expect(feedText().at(-1)).toBe('总总指挥只看不改15:00接着查')
  // 问的时候是动手做、现在选了只看：说明点了会动手（自己打字那句把先前剩的那道关了）。
  api.store.get('网店')!.messages.push(msg('me', 'say', '那就改吧', 0), msg('claude', 'ask', '改完直接上线吗？', 0, { options: ['上线'] }))
  await tick(CHAT_REFRESH_MS)
  expect(screen.queryByText(t('dispatch.look.askOff'))).toBeNull()
  fireEvent.click(lookRadio(true))
  expect(asks().map(ask => [ask.textContent!.includes(t('dispatch.look.askOff')), ask.textContent!.includes(t('dispatch.look.askOn'))])).toEqual([[true, false]])
})

const withSessions = (api: ReturnType<typeof bridge>, sessions: MonitorSession[]) => <DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} sessions={sessions} titleOf={session => session.title} />
const closeRival = () => within(note()!).getByRole('button', { name: t('dispatch.rival.close') })

it('撞车提醒能关掉：关掉的那几个对话不再提醒，新出现的对话只为它再提醒；按群各记各的，切群、换页回来仍关着；焦点交给输入框', async () => {
  const 甲 = talk('claude:a', '甲', '/Users/me/网店', 2), 乙 = talk('codex:b', '乙', '/Users/me/网店', 1, { agent: 'codex', surface: 'desktop' }), 丙 = talk('claude:c', '丙', '/Users/me/网店', 0), 书 = talk('claude:d', '书店那边', '/Users/me/书店', 1)
  const api = bridge([group('网店'), group('书店')])
  const page = render(withSessions(api, [甲, 乙, 书]))
  await settle()
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(note()!.textContent).toContain('另有 2 个对话')
  closeRival().focus()
  fireEvent.click(closeRival())
  expect(note()).toBeNull()
  expect(document.activeElement).toBe(input())
  // 那两个对话又有动静也不再提醒。
  page.rerender(withSessions(api, [{ ...甲, activityAt: now }, 乙, 书]))
  expect(note()).toBeNull()

  // 另一个群的提醒没被关掉；切回来这边仍关着。
  fireEvent.click(groupButton('书店'))
  await settle()
  expect(note()!.textContent).toContain('「书店那边」')
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(note()).toBeNull()

  // 来了新的对话：只为新的提醒，关掉过的不列。
  page.rerender(withSessions(api, [甲, 乙, 丙, 书]))
  expect(note()!.textContent).toBe('Claude Code 里另有一个对话也在改这个项目：「丙」，刚刚有动静。两边同时改容易撞车，最好等它做完再在这里开工。')

  // 换页再回来，关掉的仍关着。
  fireEvent.click(closeRival())
  page.unmount()
  render(withSessions(api, [甲, 乙, 丙, 书]))
  await settle()
  expect(groupButton('网店').getAttribute('aria-current')).toBe('true')
  expect(note()).toBeNull()

  // 清掉记住的看法后提醒回来。
  cleanup()
  resetDispatchMemory()
  render(withSessions(api, [甲, 乙, 丙, 书]))
  await settle()
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(note()!.textContent).toContain('另有 3 个对话')
})

it('说给谁：只有一件没做完就默认接着它，点「接着说」或在框上换；换了写到一半的字跟过去；接着说时带上那件事', async () => {
  const messages = [msg('me', 'say', '首页太慢', 300, { id: 'one' }), msg('claude', 'summary', '快了一半。', 290), msg('me', 'say', '做优惠券', 20, { id: 'two', task: 'new' })]
  const api = bridge([group('网店')], { 网店: told(messages) })
  await open(api)
  expect(aimed()).toBe('接着「做优惠券」')
  type('先做满减')
  fireEvent.click(olds()[0]!)
  fireEvent.click(within(block('首页太慢')).getByRole('button', { name: t('dispatch.block.talk') }))
  expect([aimed(), input().value, document.activeElement === input()]).toEqual(['接着「首页太慢」', '先做满减', true])
  type('图片再小一点')
  await act(async () => { fireEvent.click(sendButton()) })
  await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店', '图片再小一点', undefined, undefined, false, undefined, 'one', expect.any(String))
  // 发完放开，照现在的情况重新默认。
  api.store.get('网店')!.messages.push(msg('claude', 'summary', '更小了。', 0))
  await tick(CHAT_REFRESH_MS)
  // 停着的那件被接过去了，收在今天里，照样能接着说。
  const parked = olds().find(button => button.textContent!.includes('做优惠券'))!
  if (parked.getAttribute('aria-expanded') === 'false') fireEvent.click(parked)
  fireEvent.click(within(block('做优惠券')).getByRole('button', { name: t('dispatch.block.talk') }))
  type('满 100 减 10')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '满 100 减 10', undefined, undefined, false, undefined, 'two', expect.any(String))
  expect(api.openThing).not.toHaveBeenCalled()
})

it('打字时替他定住说给谁：中途那件事做完了，这句话还是接着它', async () => {
  const api = bridge([group('网店')], { 网店: told([msg('me', 'say', '做优惠券', 20, { id: 'two' })]) })
  await open(api)
  type('先做满减')
  Object.assign(api.store.get('网店')!, told([...api.store.get('网店')!.messages, msg('claude', 'summary', '做好了。', 0)]))
  await tick(CHAT_REFRESH_MS)
  expect([blocks(), aimed(), input().value]).toEqual([[['done', '做优惠券']], '接着「做优惠券」', '先做满减'])
  // 字删光了就回到默认：没有没做完的，是新的一件。
  type('')
  expect(aimed()).toBe(t('dispatch.sayTo.new'))
})

it('有拍板问题没答时直接说话，算回答那件事最近的问题', async () => {
  const messages = [msg('me', 'say', '做个优惠券', 9, { id: 'start' }), msg('claude', 'ask', '满减之前还是之后？', 8, { id: 'q', options: ['之前', '之后'] })]
  const api = bridge([group('网店')], { 网店: told(messages) })
  await open(api)
  expect([aimed(), input().placeholder]).toEqual(['接着「做个优惠券」', t('dispatch.sayTo.ask')])
  type('都不要，按满减算')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '都不要，按满减算', 'q', undefined, false, undefined, 'start')
})

it('权限询问在等时直接发话算不允许，说话框先写明；不把权限询问当问题回答；另开的事不受影响就不写', async () => {
  const api = bridge([group('网店', { waiting: true }), thing('网店#1', '补测试')], { 网店: told([msg('me', 'say', '清图片', 9, { id: 'start' }), permitAsk(2, { id: 'p' })]) })
  await open(api)
  const told_ = () => document.getElementById(input().getAttribute('aria-describedby') ?? '')?.textContent
  aim('清图片')
  expect(told_()).toBe(t('dispatch.sayTo.permit'))
  type('先别删')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '先别删', undefined, undefined, false, undefined, 'start', expect.any(String))
  aim('补测试')
  expect(told_()).toBeUndefined()
})

it('群外的活能关掉：关掉的是当时列着的，有新派的活才再出现，只列新的；切群回来仍关着', async () => {
  const api = bridge([group('网店'), group('知识库')], { 网店: { outside: [run('codex-worker/x'), run('agy-worker/y', 'done', { agent: 'antigravity', title: '查日志', endedAt: now - 20 * min })] } })
  await open(api, '网店')
  const box = () => screen.queryByRole('region', { name: /^群外的活/u })
  const close = within(box()!).getByRole('button', { name: t('dispatch.outside.close') })
  close.focus()
  fireEvent.click(close)
  expect(box()).toBeNull()
  expect(document.activeElement).toBe(input())
  await tick(CHAT_REFRESH_MS)
  expect(box()).toBeNull()
  fireEvent.click(groupButton('知识库'))
  await settle()
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(box()).toBeNull()
  // 又派了一件新的。
  api.store.get('网店')!.outside = [run('codex-worker/z', 'running', { title: '补测试' }), ...api.store.get('网店')!.outside]
  await tick(CHAT_REFRESH_MS)
  expect(box()!.getAttribute('aria-label')).toBe('群外的活（1）')
  expect(within(box()!).getAllByRole('listitem').map(node => node.textContent)).toEqual(['CXCodex补测试在干活干了 41 分钟'])
})

const risky = 'rm -rf build && echo "**done**"\n  <img src=x onerror=alert(1)>\n[点我](https://example.com)\n\tcat  a   b'
const permitAsk = (ago: number, more: Partial<GroupMessage> = {}) => msg('claude', 'ask', 'Claude Code 想运行一条命令，要你允许。', ago, { options: [...permitOptions], permit: { tool: 'Bash', detail: risky }, ...more })
const stepBox = (node: HTMLElement) => node.querySelector('pre')


it('允许这一次：原文放在代码框里一个字不改，Markdown 和 HTML 都只当文字；两个按钮一样醒目、不自动聚焦；说明换成只放行这一步', async () => {
  const ask = permitAsk(2)
  const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [msg('me', 'say', '清一下旧的打包结果', 3, { look: true }), ask] } })
  await open(api)
  const card = asks()[0]!
  expect([card.getAttribute('data-kind'), card.hasAttribute('data-permit')]).toEqual(['ask', true])
  expect(blocks()[0]![0]).toBe('permit')
  expect(card.textContent).toBe(`Claude Code 想运行一条命令，要你允许。要做的这一步Bash${risky}允许这一次不允许只放行这一步，不改权限设置。直接发新消息也算不允许`)
  const box = stepBox(card)!
  expect(box.textContent).toBe(risky)
  // 原文是一整段文字：没有被画成粗体、图片或链接。
  expect(box.children).toHaveLength(0)
  expect(card.querySelector('img, a, strong')).toBeNull()
  expect(box.tabIndex).toBe(0)
  expect(box.getAttribute('aria-label')).toBe('要做的这一步（Bash）的原文')
  const buttons = within(card).getAllByRole('button')
  expect(buttons.map(button => [button.textContent, button.hasAttribute('data-solid'), button.className])).toEqual([['允许这一次', false, buttons[1]!.className], ['不允许', false, buttons[0]!.className]])
  // 按钮说明里带上那句话和原文框。
  expect(buttons[0]!.getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)?.textContent)).toEqual(['Claude Code 想运行一条命令，要你允许。', risky])
  expect(buttons).not.toContain(document.activeElement)
  // 问的时候是只看不改，权限询问也不写「按只看不改来」。
  expect(card.textContent).not.toContain('只看不改')
  expect(screen.queryByText(t('dispatch.permit.long'))).toBeNull()
})

it('允许这一次：原文比框高时写「内容较长，先往下看完」，没滚到底有「下面还有」，滚到底就收起', async () => {
  let top = 0
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'PRE' ? 600 : 0 })
  const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'PRE' ? 172 : 0 })
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'PRE' ? top : 0 })
  try {
    const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [permitAsk(2)] } })
    await open(api)
    const card = asks()[0]!
    expect(within(card).getByText(t('dispatch.permit.long'))).toBeTruthy()
    expect(within(card).getByText(t('dispatch.permit.more'))).toBeTruthy()
    // 提醒写在按钮那一行里。
    expect(within(card).getByText(t('dispatch.permit.long')).parentElement).toBe(within(card).getByRole('button', { name: '允许这一次' }).parentElement)
    top = 428
    fireEvent.scroll(stepBox(card)!)
    expect(within(card).queryByText(t('dispatch.permit.more'))).toBeNull()
    expect(within(card).getByText(t('dispatch.permit.long'))).toBeTruthy()
  } finally { height.mockRestore(); client.mockRestore(); scroll.mockRestore() }
})

it('允许这一次：点完两个按钮立刻都不能再点，连点只发一次；没发出去说原因并能重新点', async () => {
  const ask = permitAsk(2)
  const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [msg('me', 'say', '清一下旧的打包结果', 5), ask] } })
  await open(api)
  const card = () => asks()[0]!
  const allow = () => within(card()).getByRole('button', { name: '允许这一次' }) as HTMLButtonElement, deny = () => within(card()).getByRole('button', { name: '不允许' }) as HTMLButtonElement
  let sent!: (value: 'failed' | 'ok') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { sent = resolve }))
  // 同一下里连点两次，再点一下另一个。
  act(() => { allow().click(); allow().click(); deny().click() })
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(api.say).toHaveBeenCalledWith('网店', '允许这一次', ask.id)
  // 还没送到：卡片留在原位，两个按钮都停用，写着点了哪个。
  expect([allow().disabled, deny().disabled]).toEqual([true, true])
  expect(card().textContent).toContain(t('dispatch.answering', { option: '允许这一次' }))
  await act(async () => { sent('failed') })
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.say.failed'))
  expect([allow().disabled, deny().disabled]).toEqual([false, false])
  // 再点：送到之前两个都点不了。
  api.say.mockImplementationOnce(() => new Promise(resolve => { sent = resolve }))
  api.say.mockClear()
  act(() => { deny().click() })
  expect(api.say).toHaveBeenCalledWith('网店', '不允许', ask.id)
  api.store.get('网店')!.messages.push(msg('me', 'say', '不允许', 0, { answer: ask.id }))
  await act(async () => { sent('ok') })
  await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(feedText()[1]).toContain('没有允许')
  expect(screen.queryByRole('button', { name: '不允许' })).toBeNull()
})

it('允许这一次：答过的写「允许了这一次」或「没有允许」，失效的写「已过期，这一步没做」；原文折成一行，点了展开还是原样', async () => {
  const allowed = permitAsk(30, { id: 'p-yes' }), denied = permitAsk(20, { id: 'p-no' }), typed = permitAsk(15, { id: 'p-typed' }), gone = permitAsk(10, { id: 'p-gone' }), open1 = permitAsk(1, { id: 'p-open' })
  const api = bridge([group('网店', { waiting: true })], { 网店: { messages: [
    msg('me', 'say', '清一下旧的打包结果', 40), allowed, msg('me', 'say', '允许这一次', 29, { answer: 'p-yes' }),
    denied, msg('me', 'say', '不允许', 19, { answer: 'p-no' }),
    typed, msg('me', 'say', '先别动，换个办法', 14),
    // 点了允许，可 Claude 已经停了：没有执行。
    gone, msg('me', 'say', '允许这一次', 9, { answer: 'p-gone' }), msg('claude', 'status', '这一步没有执行：Claude Code 已经停下了。', 8, { expired: 'p-gone' }),
    open1] } })
  await open(api)
  openLogs()
  const cardOf = (id: string) => document.querySelector<HTMLElement>(`[data-msg="${id}"]`)!
  const tagOf = (id: string) => cardOf(id).querySelector('p > span[data-s]')!.textContent
  expect(['p-yes', 'p-no', 'p-typed', 'p-gone'].map(tagOf)).toEqual(['允许了这一次', '没有允许', '没有允许', '已过期，这一步没做'])
  expect(['p-yes', 'p-no', 'p-typed', 'p-gone', 'p-open'].map(id => cardOf(id).getAttribute('data-kind'))).toEqual(['asked', 'asked', 'asked', 'asked', 'ask'])
  // 答过的：没有按钮，原文折成一行，只露出第一行。
  const done = cardOf('p-yes')
  expect(stepBox(done)).toBeNull()
  const fold = within(done).getByRole('button', { name: '展开原文（Bash）' })
  expect(within(done).getAllByRole('button')).toEqual([fold])
  expect(fold.textContent).toBe('要做的这一步Bashrm -rf build && echo "**done**"')
  fireEvent.click(fold)
  expect(stepBox(done)!.textContent).toBe(risky)
  expect(stepBox(done)!.children).toHaveLength(0)
  fireEvent.click(within(done).getByRole('button', { name: '收起原文（Bash）' }))
  expect(stepBox(done)).toBeNull()
  // 还等着的那条原文一直摊开。
  expect(stepBox(cardOf('p-open'))!.textContent).toBe(risky)
  expect(within(cardOf('p-open')).getAllByRole('button').map(button => button.textContent)).toEqual(['允许这一次', '不允许'])
})

it('允许这一次：从总看板点过去能定位到这条询问', async () => {
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 100, 500, 400))
  try {
    const ask = permitAsk(2, { id: 'p-step' })
    const api = bridge([group('网店', { waiting: true })], { 网店: told([msg('me', 'say', '清一下旧的打包结果', 3), ask]) })
    api.boardItems = [item('ask', 'p-step', ask.text, 2, { options: [...permitOptions], permit: ask.permit! })]
    await open(api, null)
    fireEvent.click(screen.getByRole('button', { name: /^到「网店」群里看这条/u }))
    await settle()
    expect((document.activeElement as HTMLElement).dataset.msg).toBe('p-step')
    expect(document.activeElement!.hasAttribute('data-reveal')).toBe(true)
  } finally { rect.mockRestore() }
})

it('总看板上的权限询问：原文代码框写全，两个按钮一样醒目；点了只回那一题，连点只发一次', async () => {
  const api = bridge()
  api.boardItems = [item('ask', 'p', 'Claude Code 想运行一条命令，要你允许。', 5, { options: [...permitOptions], permit: { tool: 'Bash', detail: risky }, look: true }), item('ask', 'b', '留哪一版？', 9, { options: ['新版'] })]
  await open(api, null)
  const row = screen.getByRole('button', { name: '回答「网店」：允许这一次' }).closest('article')!
  expect(row.getAttribute('data-agent')).toBe('claude')
  expect(row.textContent).toBe(`CC网店Claude Code5 分钟前Claude Code 想运行一条命令，要你允许。要做的这一步Bash${risky}允许这一次不允许只放行这一步，不改权限设置`)
  expect(stepBox(row)!.textContent).toBe(risky)
  expect(stepBox(row)!.children).toHaveLength(0)
  expect(row.querySelector('img, a, strong')).toBeNull()
  const allow = screen.getByRole('button', { name: '回答「网店」：允许这一次' }) as HTMLButtonElement, deny = screen.getByRole('button', { name: '回答「网店」：不允许' }) as HTMLButtonElement
  expect([allow.hasAttribute('data-solid'), deny.hasAttribute('data-solid'), allow.className === deny.className]).toEqual([false, false, true])
  expect(allow.getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)?.textContent)).toEqual(['Claude Code 想运行一条命令，要你允许。', risky])
  expect(document.activeElement).not.toBe(allow)
  // 普通问题照旧：第一个是推荐的。
  expect(screen.getByRole('button', { name: '回答「网店」：新版' }).hasAttribute('data-solid')).toBe(true)
  let sent!: (value: 'ok') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { sent = resolve }))
  act(() => { allow.click(); allow.click(); deny.click() })
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(api.say).toHaveBeenCalledWith('网店', '允许这一次', 'p')
  expect([allow.disabled, deny.disabled]).toEqual([true, true])
  await act(async () => { sent('ok') })
  expect([allow.disabled, deny.disabled]).toEqual([true, true])
  api.boardItems = api.boardItems.slice(1)
  await tick(DISPATCH_REFRESH_MS)
  expect(section('ask')!.textContent).not.toContain('要你允许')
  expect(section('ask')!.textContent).toContain('留哪一版？')
})

/** 群里另开的一件事。 */
const thing = (key: string, title: string, more: Partial<GroupThing> = {}, info: Partial<GroupInfo> = {}): GroupInfo =>
  group(key, { name: '网店', dir: `/Users/me/.things/${key}`, thing: { parent: '网店', title, state: 'open', openedAt: now - 30 * min, ...more }, ...info })

it('另开的那件事有几行记录读不出来，写在它自己那一块里；没坏的不写', async () => {
  await open(bridge([group('网店'), thing('网店#1', '改结算页'), thing('网店#2', '补测试')], { 网店: { messages: [] }, '网店#1': { messages: [msg('me', 'say', '改结算页', 9)], lost: 2 }, '网店#2': { messages: [msg('me', 'say', '补测试', 8)] } }), '网店')
  const note = screen.getByText(t('dispatch.group.lost', { n: 2 }))
  expect(block('改结算页').contains(note)).toBe(true)
  expect(screen.queryAllByText(/行读不出来/u)).toHaveLength(1)
})

it('左栏只列群，另开的事不当成群；群的标记算上它各件事的', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页', {}, { waiting: true }), thing('网店#2', '补测试', {}, { busy: true }), group('知识库'), thing('没主的', '找不到群', { parent: '不在了' })])
  await open(api, '知识库')
  expect(nav().getAllByRole('listitem').slice(1).map(item => item.querySelector('strong')!.textContent)).toEqual(['网店', '知识库'])
  expect(groupButton('网店').textContent).toContain(t('dispatch.groupWaiting'))
  expect(groupButton('知识库').textContent).not.toContain(t('dispatch.groupWaiting'))
  expect(blocks()).toEqual([])
  expect(aimed()).toBe(t('dispatch.sayTo.new'))
  // 群里的事只有在干的，群也算正在干。
  api.list = [group('网店'), thing('网店#2', '补测试', {}, { busy: true }), group('知识库')]
  await tick(DISPATCH_REFRESH_MS)
  expect(groupButton('网店').textContent).toContain(t('dispatch.groupBusy'))
})

it('另开的事和群里的事在同一页，各是一块，操作都用它自己的 key', async () => {
  const api = bridge([group('网店', { busy: true }), thing('网店#1', '改结算页', {}, { waiting: true }), thing('网店#2', '补测试', {}, { busy: true }),
    thing('网店#3', '换图标', {}, { last: msg('claude', 'summary', '都做完了。', 2) }), thing('网店#4', '查日志', { openedAt: now - 5 * min }), thing('网店#5', '搬目录', { state: 'preparing', openedAt: now - min }), thing('网店#6', '试新版', { state: 'failed', openedAt: now })],
  { 网店: { messages: [msg('me', 'say', '改首页', 60, { id: 'home' })], runs: [run('r')], repo: true }, '网店#1': { messages: [msg('me', 'say', '改结算页', 9), msg('claude', 'ask', '结算页留哪一版？', 3, { id: 'q', options: ['新版', '旧版'] })] }, '网店#3': { messages: [msg('me', 'say', '换图标', 9), msg('claude', 'summary', '都做完了。', 2)] } })
  await open(api, '网店')
  expect(blocks()).toEqual([['ask', '改结算页'], ['failed', '试新版'], ['preparing', '搬目录'], ['running', '补测试'], ['running', '改首页'], ['idle', '查日志'], ['done', '换图标']])
  expect(new Set(api.chat.mock.calls.map(call => call[0]))).toEqual(new Set(['网店', '网店#1', '网店#2', '网店#3', '网店#4', '网店#5', '网店#6']))
  expect(groupButton('网店').getAttribute('aria-current')).toBe('true')
  // 群里的事没有「不要了」。
  expect(within(block('改首页')).queryByRole('button', { name: /^不要「/u })).toBeNull()
  // 点选项、单独停下、接着说都发给它自己。
  await act(async () => { fireEvent.click(within(block('改结算页')).getByRole('button', { name: '选「旧版」' })) })
  expect(api.say).toHaveBeenLastCalledWith('网店#1', '旧版', 'q')
  fireEvent.click(within(block('补测试')).getByRole('button', { name: t('dispatch.block.halt') }))
  const ask = within(block('补测试')).getByRole('alertdialog')
  expect(document.activeElement!.textContent).toBe(t('dispatch.stopNo'))
  await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: t('dispatch.block.halt') })) })
  expect(api.halt.mock.calls).toEqual([['网店#2']])
  aim('换图标')
  type('再大一点')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店#3', '再大一点', undefined, undefined, false, undefined, undefined, expect.any(String))
  // 正在准备的、没建成的看得到，但不能说给它。
  expect([...picker().options].map(option => option.textContent)).not.toContain('接着「搬目录」')
  expect([...picker().options].map(option => option.textContent)).not.toContain('接着「试新版」')
  expect(block('试新版').textContent).toContain(t('dispatch.thing.failed'))
  expect(block('搬目录').textContent).toContain(t('dispatch.block.preparingNote'))
})

it('「都停下」把群里和另开的事里正在干的都停下', async () => {
  const api = bridge([group('网店', { busy: true }), thing('网店#1', '改结算页'), thing('网店#2', '补测试', {}, { busy: true })], { 网店: { messages: [msg('me', 'say', '改首页', 40)], runs: [run('r')] } })
  await open(api, '网店')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.halt') }))
  await act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.halt') })) })
  expect(api.halt.mock.calls).toEqual([['网店'], ['网店#2']])
})

it('一个群一份草稿：换说给谁，字和只看不改都留着；晚到的失败不动新写的，单独留着放回来', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页'), thing('网店#2', '补测试')])
  await open(api, '网店')
  aim('改结算页')
  type('结算页的话')
  fireEvent.click(lookRadio(true))
  aim('补测试')
  expect([input().value, lookNow()]).toEqual(['结算页的话', ['false', 'true']])
  type('测试的话')
  fireEvent.click(lookRadio(false))
  let sent!: (value: 'failed') => void
  api.say.mockImplementationOnce(() => new Promise(resolve => { sent = resolve }))
  fireEvent.click(sendButton())
  expect(api.say).toHaveBeenLastCalledWith('网店#2', '测试的话', undefined, undefined, false, undefined, undefined, expect.any(String))
  aim('改结算页')
  expect(input().value).toBe('')
  type('结算页的话')
  fireEvent.click(lookRadio(true))
  await act(async () => { sent('failed') })
  // 没发出去的单独留着，这边写着的字、对象和只看不改都不动。
  expect([input().value, aimed(), lookNow()]).toEqual(['结算页的话', t('dispatch.sayTo.old', { title: '改结算页' }), ['false', 'true']])
  expect(screen.queryByRole('alert')).toBeNull()
  expect([lostText(), putBack().disabled]).toEqual(['测试的话', true])
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店#1', '结算页的话', undefined, undefined, true, undefined, undefined, expect.any(String))
  await act(async () => { fireEvent.click(putBack()) })
  expect([input().value, aimed(), lookNow()]).toEqual(['测试的话', t('dispatch.sayTo.old', { title: '补测试' }), ['true', 'false']])
  expect(api.store.get('网店')!.messages).toEqual([])
})

it('换到另一件事说时附件跟过去：存在各自的对话名下，原来那份删掉', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页')])
  await open(api, '网店')
  aim()
  await pickFiles(file('图.png', 'image/png'))
  await settle()
  aim('改结算页')
  await settle()
  expect(api.attach.mock.calls.map(call => call[0])).toEqual(['网店', '网店#1'])
  expect(api.discard).toHaveBeenCalledWith('网店', 'f1')
  expect(within(tray()!).getAllByRole('listitem')).toHaveLength(1)
  type('照这张改')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店#1', '照这张改', undefined, ['f2'], false, undefined, undefined, expect.any(String))
})

it('新的一件事：群里还有没做完的就另开副本，同一页多出一块；附件存在群名下；第一句只出现一次', async () => {
  const api = bridge([group('网店')], { 网店: { repo: true, messages: [msg('me', 'say', '改首页', 9)] } })
  await open(api)
  aim()
  // 只有附件没有字，不能发。
  await pickFiles(file('图.png', 'image/png'))
  await settle()
  expect(api.attach).toHaveBeenLastCalledWith('网店', expect.anything())
  expect(sendButton().disabled).toBe(true)
  type('把结算页改成一步')
  fireEvent.click(lookRadio(true))
  let made!: () => void
  const real = api.openThing.getMockImplementation()!
  api.openThing.mockImplementationOnce((...args) => new Promise(resolve => { made = () => { void real(...args).then(resolve) } }))
  fireEvent.click(sendButton())
  expect(api.openThing).toHaveBeenCalledWith('网店', '把结算页改成一步', ['f1'], true, undefined, expect.any(String))
  // 还没建好就先有一块，写着正在准备。
  expect(blocks()).toEqual([['preparing', '把结算页改成一步'], ['idle', '改首页']])
  await act(async () => { made() })
  await settle()
  await tick(DISPATCH_REFRESH_MS)
  expect(blocks()).toEqual([['preparing', '把结算页改成一步'], ['idle', '改首页']])
  expect(feedText().filter(text => text!.includes('把结算页改成一步'))).toHaveLength(1)
  expect(api.say).not.toHaveBeenCalled()
  expect(input().value).toBe('')
})

it('新的一件事：群里没有没做完的，就在原来那段对话里说，标明是新的一件', async () => {
  const api = bridge([group('网店'), thing('网店#1', '补测试', {}, { busy: true })], { 网店: told([msg('me', 'say', '改首页', 9), msg('claude', 'summary', '改好了。', 5)]) })
  await open(api)
  aim()
  type('把结算页改成一步')
  await act(async () => { fireEvent.click(sendButton()) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '把结算页改成一步', undefined, undefined, false, undefined, 'new', expect.any(String))
  expect(api.openThing).not.toHaveBeenCalled()
})

it('另开不了时说清原因：已经三件在干、项目还没有版本记录；没开成的话和附件留着，没有版本记录的能改在原来那段里做', async () => {
  const busy = { 网店: { messages: [msg('me', 'say', '改首页', 9)] } }
  const full = bridge([group('网店'), thing('网店#1', '甲', {}, { busy: true }), thing('网店#2', '乙', { state: 'preparing' }), thing('网店#3', '丙', {}, { busy: true })], busy)
  await open(full, '网店')
  aim()
  const why = () => document.getElementById(sendButton().getAttribute('aria-describedby') ?? '')
  expect(why()!.textContent).toBe(t('dispatch.thing.new.full', { n: 3 }))
  expect(why()!.getAttribute('role')).toBe('status')
  type('再来一件')
  expect(sendButton().disabled).toBe(true)
  cleanup(); resetDispatchMemory(); entered = false
  // 后台说不行：每种都有话，写的东西放回输入框。
  const api = bridge([group('网店')], busy)
  await open(api)
  aim()
  await pickFiles(file('图.png', 'image/png'))
  const here = () => screen.queryByRole('button', { name: t('dispatch.sayTo.here') })
  for (const state of ['full', 'no-repo', 'folder-missing', 'limit', 'failed'] as const) {
    api.openThing.mockResolvedValueOnce({ state })
    type('改结算页')
    fireEvent.click(sendButton())
    await settle()
    expect(screen.getByRole('alert').textContent).toContain(t(`dispatch.thing.open.${state}`))
    expect(screen.getByRole('alert').textContent).not.toMatch(/工作树|分支|仓库/u)
    expect([input().value, within(tray()!).getAllByRole('listitem').length, here() !== null, aimed()]).toEqual(['改结算页', 1, state === 'no-repo', t('dispatch.sayTo.new')])
    expect(blocks()).toHaveLength(1)
  }
  api.openThing.mockRejectedValueOnce(new Error('断了'))
  fireEvent.click(sendButton())
  await settle()
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.thing.open.failed'))
  api.openThing.mockResolvedValueOnce({ state: 'no-repo' })
  fireEvent.click(sendButton())
  await settle()
  await act(async () => { fireEvent.click(here()!) })
  expect(api.say).toHaveBeenLastCalledWith('网店', '改结算页', undefined, ['f1'], false, undefined, 'new', expect.any(String))
})

it('已合回和不要了的按天收起，点开才取，只看记录、不能接着说；「不要了」要再确认一次', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页'), thing('网店#2', '旧首页', { state: 'merged', closedAt: now - 60 * min }), thing('网店#3', '试配色', { state: 'dropped', closedAt: now - 10 * min })],
    { '网店#2': { messages: [msg('me', 'say', '改首页', 80), msg('claude', 'summary', '首页改好了。', 70)], repo: true } })
  await open(api, '网店')
  expect(blocks()).toEqual([['idle', '改结算页']])
  expect(olds().map(button => button.querySelector('span')!.textContent + button.querySelector('b')!.textContent)).toEqual(['不要了试配色', '已合回旧首页'])
  expect(api.chat.mock.calls.some(call => call[0] === '网店#2')).toBe(false)
  fireEvent.click(olds()[1]!)
  await settle()
  const old = block('旧首页')
  expect(old.textContent).toContain('首页改好了。')
  expect(old.textContent).toContain(t('dispatch.thing.merged'))
  expect(within(old).getAllByRole('button').map(button => button.textContent)).toEqual(['看过程（2 条）'])
  expect([...picker().options].map(option => option.textContent)).toEqual([t('dispatch.sayTo.new'), '接着「改结算页」'])
  // 取到一次就够，不跟着定时取。
  await tick(CHAT_REFRESH_MS * 3)
  expect(api.chat.mock.calls.filter(call => call[0] === '网店#2')).toHaveLength(1)
  // 不要了：先问，写清后果；先留着就什么都不做。
  const drop = () => fireEvent.click(screen.getByRole('button', { name: '不要「改结算页」这件事了' }))
  drop()
  const ask = screen.getByRole('alertdialog', { name: '不要「改结算页」这件事了' })
  expect(ask.textContent).toContain(t('dispatch.thing.dropBody'))
  expect(document.activeElement!.textContent).toBe(t('dispatch.thing.dropNo'))
  fireEvent.click(within(ask).getByRole('button', { name: t('dispatch.thing.dropNo') }))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(api.dropThing).not.toHaveBeenCalled()
  // 没删成：留在原处并说一声。
  api.dropThing.mockResolvedValueOnce(false)
  drop()
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.thing.dropYes') }))
  await settle()
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.thing.dropFailed'))
  expect(blocks()).toEqual([['idle', '改结算页']])
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.thing.dropYes') }))
  await settle()
  expect(api.dropThing).toHaveBeenLastCalledWith('网店#1')
  // 清单还没读回来，页面已经当它收尾了：收进按天的记录里。
  expect(screen.getByRole('status').textContent).toBe('「改结算页」已经不要了，记录还能在下面翻到')
  expect(blocks()).toEqual([])
  expect(olds()).toHaveLength(3)
  expect(input()).toBeTruthy()
})

it('不要一件事时副本里还有没进项目的：先列名单，看过再点一次才删；先留着再打开就重新问', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页')])
  await open(api, '网店')
  const drop = () => fireEvent.click(screen.getByRole('button', { name: '不要「改结算页」这件事了' }))
  const press = async (name: string) => { fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name })); await settle() }
  const left = { state: 'left' as const, paths: ['小程序/', '成果/报告.pdf'], total: 30, mark: '甲' }
  api.dropThing.mockResolvedValue(left)
  drop()
  await press(t('dispatch.thing.dropYes'))
  expect(screen.getByRole('alertdialog').textContent).toContain('小程序/、成果/报告.pdf 等 30 个')
  expect(screen.getByRole('alertdialog').textContent).toContain('找不回来')
  expect(blocks()).toHaveLength(1)
  await press(t('dispatch.thing.dropNo'))
  drop()
  expect(screen.getByRole('alertdialog').textContent).toContain(t('dispatch.thing.dropBody'))
  await press(t('dispatch.thing.dropYes'))
  expect(api.dropThing).toHaveBeenLastCalledWith('网店#1')
  // 项目文件夹找不到：说清原因，不让他反复点。
  api.dropThing.mockResolvedValueOnce('folder-missing')
  await press(t('dispatch.thing.dropLeftYes'))
  expect(api.dropThing).toHaveBeenLastCalledWith('网店#1', '甲')
  expect(screen.getByRole('alert').textContent).toBe(t('dispatch.thing.dropFolderMissing'))
  api.dropThing.mockResolvedValueOnce({ state: 'unchecked', mark: 'unchecked' })
  await press(t('dispatch.thing.dropYes'))
  expect(screen.getByRole('alertdialog').textContent).toContain(t('dispatch.thing.dropUnchecked'))
  api.dropThing.mockResolvedValue(true)
  await press(t('dispatch.thing.dropLeftYes'))
  expect(api.dropThing).toHaveBeenLastCalledWith('网店#1', 'unchecked')
  expect(blocks()).toEqual([])
})

it('写到一半时那件事收尾了：字留在原处，不自动改投，等他重新选', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页')])
  await open(api, '网店')
  aim('改结算页')
  type('再加一行小字')
  api.list = [group('网店'), thing('网店#1', '改结算页', { state: 'merged', closedAt: now })]
  await tick(DISPATCH_REFRESH_MS)
  expect([aimed(), input().value, sendButton().disabled]).toEqual([t('dispatch.sayTo.closed', { title: '改结算页' }), '再加一行小字', true])
  aim()
  expect([aimed(), input().value, sendButton().disabled]).toEqual([t('dispatch.sayTo.new'), '再加一行小字', false])
})

it('从「看改动」回来还停在原来那一块', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页')], { 网店: { messages: [msg('me', 'say', '改首页', 9)], repo: true } })
  await open(api, '网店')
  fireEvent.click(within(block('改结算页')).getByRole('button', { name: /^看改动/u }))
  await settle()
  expect(api.changes).toHaveBeenLastCalledWith('网店#1')
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(document.activeElement).toBe(block('改结算页'))
})

it('总看板上带着事的条目写「群名 · 事名」，回答发给那件事，点开去那件事的对话；通知点进来也选中那件事', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页', {}, { waiting: true })], { '网店#1': { messages: [msg('claude', 'ask', '留哪一版？', 5, { id: 'q1', options: ['新版', '旧版'] })] } })
  api.boardItems = [item('ask', 'q1', '留哪一版？', 5, { options: ['新版', '旧版'], thing: { key: '网店#1', title: '改结算页' } }), item('done', 'd1', '首页改好了。', 9)]
  await open(api, null)
  const row = screen.getByRole('button', { name: '回答「网店 · 改结算页」：新版' }).closest('article')!
  expect(row.textContent).toContain('网店 · 改结算页')
  // 群名旁的数字算上这件事的问题。
  expect(within(groupButton('网店')).getByRole('img', { name: '1 件等你' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '回答「网店 · 改结算页」：新版' }))
  await settle()
  expect(api.say).toHaveBeenCalledWith('网店#1', '新版', 'q1')
  api.boardItems = [item('blocked', 'q1', '留哪一版？', 5, { thing: { key: '网店#1', title: '改结算页' } })]
  await tick(DISPATCH_REFRESH_MS)
  fireEvent.click(screen.getByRole('button', { name: /^到「网店 · 改结算页」群里看这条/u }))
  await settle()
  expect(api.chat).toHaveBeenLastCalledWith('网店#1', 'q1')
  expect(block('改结算页').contains(document.activeElement)).toBe(true)
  expect(groupButton('网店').getAttribute('aria-current')).toBe('true')
  cleanup(); resetDispatchMemory(); entered = false
  const noted = bridge([group('网店'), group('知识库'), thing('网店#1', '改结算页')])
  const focus = { key: '网店#1', at: now }
  await open(noted, '知识库')
  noted.groups.mockImplementation(async () => ({ at: Date.now(), groups: [...noted.list], focus }))
  await tick(DISPATCH_REFRESH_MS)
  expect(document.activeElement).toBe(block('改结算页'))
})

it('另开的事的 Claude 对话不当成「另有对话在改这个项目」', async () => {
  const api = bridge([group('网店', { dir: '/Users/me/shop-web', sessions: ['s-main'] }), thing('网店#1', '改结算页', {}, { dir: '/Users/me/shop-web/.things/1', sessions: ['s-thing'] })])
  const page = render(withSessions(api, [talk('claude:/Users/me/.claude/projects/x/s-thing.jsonl', '改结算页', '/Users/me/shop-web/.things/1', 1)]))
  await settle()
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(note()).toBeNull()
  // 真是别处开的对话，照旧提醒。
  page.rerender(withSessions(api, [talk('claude:/Users/me/.claude/projects/x/other.jsonl', '别处开的', '/Users/me/shop-web', 1)]))
  expect(note()!.textContent).toContain('别处开的')
})

it('新的一件事写到一半的话不会串到名字带换行的另一个群里', async () => {
  // 文件夹名能带换行：以前草稿记在「群 key + 换行 + new」名下，正好和这样一个群的 key 相同。
  const api = bridge([group('网店'), group('网店\nnew', { name: '怪名字' })])
  await open(api, '网店')
  type('只给新的一件事写的')
  fireEvent.click(groupButton('怪名字'))
  await settle()
  expect(input().value).toBe('')
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(input().value).toBe('只给新的一件事写的')
})

it('另开的事建好了、群清单还没回来时自己切到了别处：迟到的清单不把页面拉走', async () => {
  const api = bridge([group('网店'), group('知识库')], { 网店: { repo: true, messages: [msg('me', 'say', '改首页', 9)] } })
  await open(api, '网店')
  aim()
  type('把结算页改成一步')
  let late!: () => void
  api.groups.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve({ at: Date.now(), groups: [...api.list] }) }))
  fireEvent.click(sendButton())
  await settle()
  expect(api.openThing).toHaveBeenCalledTimes(1)
  fireEvent.click(groupButton('知识库'))
  await settle()
  await act(async () => { late() })
  await tick(DISPATCH_REFRESH_MS * 2)
  expect(screen.getByRole('heading', { level: 2, name: '知识库' })).toBeTruthy()
  expect(groupButton('知识库').getAttribute('aria-current')).toBe('true')
  expect(api.chat).toHaveBeenLastCalledWith('知识库')
  // 回到网店，那件事有自己的一块，第一句不在群里原来那件里。
  fireEvent.click(groupButton('网店'))
  await settle()
  expect(blocks()).toEqual([['preparing', '把结算页改成一步'], ['idle', '改首页']])
  openLogs()
  expect(block('改首页').textContent).not.toContain('把结算页改成一步')
})

it('已收尾和没建成的事：历史里没答的选项和授权按钮不能点，说话框也选不到它们', async () => {
  const both = () => [msg('claude', 'ask', '留哪一版？', 9, { options: ['新版', '旧版'] }), msg('claude', 'ask', 'Claude Code 想运行一条命令，要你允许。', 5, { options: [...permitOptions], permit: { tool: 'Bash', detail: risky } })]
  const api = bridge([group('网店'), thing('网店#1', '旧首页', { state: 'merged', closedAt: now - 60 * min }), thing('网店#2', '试配色', { state: 'dropped', closedAt: now - 50 * min }), thing('网店#3', '试新版', { state: 'failed' }), thing('网店#4', '还在做')],
    { '网店#1': { messages: both() }, '网店#2': { messages: both() }, '网店#3': { messages: both() }, '网店#4': { messages: both() } })
  await open(api, '网店')
  for (const button of olds()) fireEvent.click(button)
  await settle()
  openLogs()
  for (const title of ['旧首页', '试配色', '试新版']) {
    const box = block(title)
    expect(box.textContent).toContain('留哪一版？')
    expect(within(box).queryByRole('button', { name: /^选「/u })).toBeNull()
    expect(within(box).queryByRole('button', { name: /允许/u })).toBeNull()
    expect(box.textContent).toContain(t('dispatch.permit.void'))
  }
  expect([...picker().options].map(option => option.textContent)).toEqual([t('dispatch.sayTo.new'), '接着「还在做」'])
  // 还在做的事照常能答。
  expect(within(block('还在做')).getByRole('button', { name: '选「新版」' })).toBeTruthy()
  expect(within(block('还在做')).getAllByRole('button', { name: /允许/u }).length).toBeGreaterThan(0)
})

it('一行最多约 42 个汉字：正文宽度按字号限死，不跟着窗口变宽', () => {
  const css = readFileSync(`${process.cwd()}/src/renderer/workbench/DispatchThings.module.css`, 'utf8')
  const sizes = [...css.matchAll(/--read: (\d+)px/gu)].map(match => Number(match[1])), fonts = [...css.matchAll(/--fs: (\d+)px/gu)].map(match => Number(match[1]))
  expect(sizes.length).toBe(fonts.length)
  for (const [index, read] of sizes.entries()) expect((read + 60) / fonts[index]!).toBeLessThan(47)
  expect(css).toMatch(/\.left \{ max-width: calc\(var\(--read\) \+ 60px\)/u)
})
