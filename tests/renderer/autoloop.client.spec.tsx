// @vitest-environment jsdom
/** agent-autoloop request cards against a stand-in bridge: nothing here reaches a hub. */
import { act, cleanup, fireEvent, render, renderHook, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { matchAutoloopCard, parseAutoloopAsks, waitingDeclaration } from '../../src/renderer/workbench/monitor/autoloop-messages.ts'
import { useAutoloop } from '../../src/renderer/workbench/Autoloop.tsx'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { MarkdownText } from '../../src/renderer/primitives/markdown/MarkdownText.tsx'
import { shortPath } from '../../src/renderer/primitives/markdown/short-path.ts'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { WorkbenchView } from '../../src/renderer/workbench/activity.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { AutoloopAnswerResult, AutoloopBridge, AutoloopCard, AutoloopSnapshot, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

const idle: WorkbenchView = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const SessionProvider: WorkbenchShellProps['SessionProvider'] = ({ children }) => <>{children}</>
const renderSlot: WorkbenchShellProps['renderSlot'] = () => null
const now = 1_800_000_000_000
const ask: AutoloopCard = { digest: 'a'.repeat(64), createdAt: now, version: 1, id: 98, kind: 'ask', title: '要不要给小熊寄读书周报', text: '绘本书单已经写好，还没发。', options: ['现在发', '先给我看', '这周不发'], recommend: 1 }
const notice: AutoloopCard = { digest: 'b'.repeat(64), createdAt: now, version: 1, id: 53, kind: 'notice', title: '浏览器登录过期了', text: '请重新登录后点已处理。', options: [], recommend: null }

function fakeBridge(initial: AutoloopSnapshot, answer: AutoloopBridge['answer'] = async () => ({ ok: true })) {
  let latest = initial
  let push: (snapshot: AutoloopSnapshot) => void = () => {}
  let focus: (id: number) => void = () => {}
  const bridge: AutoloopBridge = {
    get: async () => latest,
    answer: vi.fn(answer),
    subscribe(listener) { push = listener; return () => {} },
    onFocus(listener) { focus = listener; return () => {} },
  }
  return { bridge, push: (snapshot: AutoloopSnapshot) => act(() => { latest = snapshot; push(snapshot) }), focus: (id: number) => act(() => focus(id)) }
}

async function mount(bridge: AutoloopBridge | undefined, monitor: MonitorSnapshot = { running: 0, sessions: [] }, settingsBridge?: WorkbenchShellProps['settingsBridge']) {
  const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(monitor)} autoloopBridge={bridge}
    settingsBridge={settingsBridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
  await act(async () => {})
  const toggle = view.container.querySelector<HTMLElement>('[data-monitor-region="stuck"] > button[aria-expanded="false"]')
  if (toggle) fireEvent.click(toggle)
  return view
}

afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.removeItem('dsh-monitor-autoloop-bindings'); vi.restoreAllMocks() })

it('counts unanswered cards in the rail and the overview, and stays quiet when the hub is not running', async () => {
  const hub = fakeBridge({ serviceId: null, running: false, cards: [] })
  const view = await mount(hub.bridge)
  expect(view.getByText(zh['autoloop.offline'])).toBeTruthy()
  expect(view.queryByRole('alert')).toBeNull()
  expect(document.querySelector('[aria-label="等你处理"]')).toBeNull()
  hub.push({ serviceId: 'local', running: true, cards: [] })
  expect(view.queryByText(zh['autoloop.offline'])).toBeNull()
  expect(document.querySelector('[data-autoloop-count]')).toBeNull()
  hub.push({ serviceId: 'local', running: true, cards: [ask, notice] })
  const rail = view.getByRole('navigation')
  expect(within(rail).getByRole('button', { name: '等你处理 · 2' })).toBeTruthy()
  const banner = document.querySelector<HTMLElement>('[aria-label="等你处理"]')!
  expect(within(banner).getByRole('button', { name: /还有 1 件等你处理/ })).toBeTruthy()
  expect(banner.querySelector('[data-autoloop-card]')).toBeNull()
  fireEvent.click(within(rail).getByRole('button', { name: '等你处理 · 2' }))
  // 两张卡同一时刻创建，按固定标识排序 id=53 排在 id=98 前，点左栏按钮默认展开卡组并聚焦排第一的 53。
  expect(banner.querySelector('[data-autoloop-card="53"][data-focused]')).toBeTruthy()
  fireEvent.click(within(banner).getByRole('button', { name: '去回答' }))
  expect(banner.querySelector('[data-autoloop-card="98"]')).toBeTruthy()
  expect(within(banner).getByRole('button', { name: /先给我看/u }).textContent).toContain(zh['autoloop.recommended'])
  expect(within(banner).getByRole('button', { name: /现在发/u }).textContent).not.toContain(zh['autoloop.recommended'])
})

it('opens the overview on the card a notification points at', async () => {
  const hub = fakeBridge({ serviceId: 'local', running: true, cards: [ask, notice] })
  const view = await mount(hub.bridge)
  fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
  expect(document.querySelector('[aria-label="等你处理"]')).toBeNull()
  hub.focus(53)
  expect(document.querySelector('[data-autoloop-card="53"]')?.hasAttribute('data-focused')).toBe(true)
  expect(document.querySelector('[data-autoloop-card="98"][data-focused]')).toBeNull()
})

it('在线中台的旧请求仍计入全部，离线快照移走卡片', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 24 * 60 * 60_000)
  const hub = fakeBridge({ serviceId: 'local', running: true, cards: [ask] })
  const shell = await mount(hub.bridge)
  expect(shell.getByRole('region', { name: '等你处理' }).textContent).toContain(ask.title)
  expect(shell.getByRole('button', { name: /^全部 1/u })).toBeTruthy()
  hub.push({ serviceId: null, running: false, cards: [] })
  expect(shell.queryByRole('region', { name: '等你处理' })).toBeNull()
})

it('sends nothing until the confirmation, which names the option and the words', async () => {
  const hub = fakeBridge({ serviceId: 'local', running: true, cards: [ask] })
  const view = await mount(hub.bridge)
  hub.focus(98)
  const card = document.querySelector<HTMLElement>('[data-autoloop-card="98"]')!
  fireEvent.change(within(card).getByRole('textbox'), { target: { value: '  发之前把书名再核一遍  ' } })
  fireEvent.click(within(card).getByRole('button', { name: /这周不发/u }))
  const dialog = view.getByRole('dialog', { name: zh['autoloop.confirmTitle'] })
  expect(dialog.textContent).toContain('你选的是第 3 项')
  expect(dialog.textContent).toContain('这周不发')
  expect(dialog.textContent).toContain('发之前把书名再核一遍')
  expect(hub.bridge.answer).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: zh['autoloop.cancel'] }))
  expect(view.queryByRole('dialog')).toBeNull()
  expect(hub.bridge.answer).not.toHaveBeenCalled()
  fireEvent.click(within(card).getByRole('button', { name: /这周不发/u }))
  fireEvent.keyDown(view.getByRole('dialog'), { key: 'Escape' })
  expect(view.queryByRole('dialog')).toBeNull()
  expect(hub.bridge.answer).not.toHaveBeenCalled()
  fireEvent.click(within(card).getByRole('button', { name: /这周不发/u }))
  await act(async () => { fireEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: zh['autoloop.confirmSend'] })) })
  expect(hub.bridge.answer).toHaveBeenCalledTimes(1)
  expect(hub.bridge.answer).toHaveBeenCalledWith(98, 2, '发之前把书名再核一遍', 'local', 1, ask.digest)
})

it('keeps the result on the card: accepted, answered elsewhere, and why it failed', async () => {
  const replies: Record<number, AutoloopAnswerResult> = { 1: { ok: true }, 2: { ok: false, reason: 'answered' }, 3: { ok: false, reason: 'network' }, 4: { ok: false, reason: 'rejected', message: '没有这个选项' } }
  const cards = [1, 2, 3, 4].map(id => ({ ...ask, id }))
  const pending = Promise.withResolvers<AutoloopAnswerResult>()
  const hub = fakeBridge({ serviceId: 'local', running: true, cards }, async id => id === 1 ? pending.promise : replies[id]!)
  const view = await mount(hub.bridge)
  hub.focus(1)
  const card = (id: number) => document.querySelector<HTMLElement>(`[data-autoloop-card="${id}"]`)!
  const choose = async (id: number) => {
    hub.focus(id)
    fireEvent.click(within(card(id)).getByRole('button', { name: /现在发/u }))
    await act(async () => { fireEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: zh['autoloop.confirmSend'] })) })
  }
  await choose(1)
  expect(within(card(1)).getByRole('status').textContent).toContain(zh['autoloop.sending'])
  // While it is on its way every option is locked: a second click cannot send a second answer.
  expect(within(card(1)).getAllByRole('button').filter(button => !(button as HTMLButtonElement).disabled)).toHaveLength(0)
  expect(within(card(1)).queryByRole('textbox')).toBeNull()
  await act(async () => { pending.resolve({ ok: true }) })
  expect(within(card(1)).getByRole('status').textContent).toContain('已回复：现在发')
  // The hub drops an answered card; the result stays until the owner puts it away.
  hub.push({ serviceId: 'local', running: true, cards: cards.slice(1) })
  expect(within(card(1)).getByRole('status').getAttribute('data-state')).toBe('done')
  expect(within(view.getByRole('navigation')).getByRole('button', { name: '等你处理 · 3' })).toBeTruthy()
  await choose(2)
  expect(within(card(2)).getByRole('status').textContent).toContain(zh['autoloop.answeredElsewhere'])
  await choose(3)
  expect(within(card(3)).getByRole('status').textContent).toContain(zh['autoloop.failNetwork'])
  expect(within(card(3)).getByRole('status').getAttribute('data-state')).toBe('failed')
  expect((within(card(3)).getByRole('button', { name: /现在发/u }) as HTMLButtonElement).disabled).toBe(false)
  await choose(4)
  expect(within(card(4)).getByRole('status').textContent).toContain('没有这个选项')
  expect(within(view.getByRole('navigation')).getByRole('button', { name: '等你处理 · 2' })).toBeTruthy()
  fireEvent.click(within(card(1)).getByRole('button', { name: zh['autoloop.dismiss'] }))
  expect(card(1)).toBeNull()
})

it('acknowledges a notice with an optional note, and sends words alone for a question', async () => {
  const hub = fakeBridge({ serviceId: 'local', running: true, cards: [ask, notice] })
  const view = await mount(hub.bridge)
  hub.focus(53)
  const confirm = async () => { await act(async () => { fireEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: zh['autoloop.confirmSend'] })) }) }
  const noticeCard = document.querySelector<HTMLElement>('[data-autoloop-card="53"]')!
  fireEvent.click(within(noticeCard).getByRole('button', { name: zh['autoloop.acknowledge'] }))
  await confirm()
  expect(hub.bridge.answer).toHaveBeenLastCalledWith(53, undefined, undefined, 'local', 1, notice.digest)
  hub.focus(98)
  const askCard = document.querySelector<HTMLElement>('[data-autoloop-card="98"]')!
  const send = within(askCard).getByRole('button', { name: zh['autoloop.sendText'] }) as HTMLButtonElement
  expect(send.disabled).toBe(true)
  fireEvent.change(within(askCard).getByRole('textbox'), { target: { value: '都不合适，下周一再说' } })
  fireEvent.click(send)
  expect(view.getByRole('dialog').textContent).toContain(zh['autoloop.confirmTextOnly'])
  await confirm()
  expect(hub.bridge.answer).toHaveBeenLastCalledWith(98, undefined, '都不合适，下周一再说', 'local', 1, ask.digest)
})

it('reads questions out of a receipt, and matches a hub card by title, body and ordered options', () => {
  const said = '待你处理：读书周报要不要发\n\n```agent-autoloop\n' + JSON.stringify({ ask: [{ title: ask.title, text: ask.text, options: ask.options, recommend: 1, about: '内部备注', key: 'weekly' }], later: [] }) + '\n```'
  const parsed = parseAutoloopAsks(said)!
  expect(parsed.asks).toEqual([{ title: ask.title, text: ask.text, options: ask.options, recommend: 1 }])
  expect(parsed.rest).toBe('待你处理：读书周报要不要发')
  expect(parsed.raw.startsWith('```agent-autoloop')).toBe(true)
  expect(matchAutoloopCard(parsed.asks[0]!, [notice, ask], now)).toBe(ask)
  expect(matchAutoloopCard({ ...parsed.asks[0]!, options: ['现在发', '先给我看'] }, [ask], now)).toBeUndefined()
  expect(matchAutoloopCard({ ...parsed.asks[0]!, title: '别的事' }, [ask], now)).toBeUndefined()
  expect(parseAutoloopAsks('```agent-autoloop\n{"notice":[{"title":"a","text":"b"}]}\n```')).toBeUndefined()
  expect(parseAutoloopAsks('```agent-autoloop\n{不是 JSON}\n```')).toBeUndefined()
  expect(parseAutoloopAsks('```json\n{"ask":[]}\n```')).toBeUndefined()
  expect(waitingDeclaration('**待你处理：**要重新登录')).toBe(true)
  expect(waitingDeclaration('做完了。\n待你处理：无')).toBeUndefined()
})

const session = (id: string, more: Partial<MonitorSession> = {}): MonitorSession => ({ id, agent: 'claude', surface: 'cli', status: 'running', title: '整理好读书周报再问我要不要发', cwd: '/Users/demo/Projects/demo-reading-weekly', startedAt: now, prompt: '', files: [], steps: [], ...more })
const receipt = (title: string) => '待你处理：要你定一下\n\n```agent-autoloop\n' + JSON.stringify({ ask: [{ title, text: ask.text, options: ask.options, recommend: 1 }] }) + '\n```'

it('同一会话的多张中台提问全部列出，无归属的卡片各自保留', async () => {
  const newer = { ...ask, createdAt: now + 1, id: 12, title: '新问题' }
  const other = { ...ask, id: 13, title: '独立问题' }
  const message = { id: 'a', role: 'assistant' as const, at: now, text: '```agent-autoloop\n' + JSON.stringify({ ask: [ask, newer] }) + '\n```' }
  const source = session('claude:/a', { decisionMessage: message })
  const hub = fakeBridge({ running: true, serviceId: 'hub', cards: [ask, newer, other, { ...other, id: 14 }] })
  const view = await mount(hub.bridge, { running: 1, sessions: [source],
    conversations: { [source.id]: { sessionId: source.id, limited: false, messages: [message] } } })
  const menu = view.container.querySelector('[data-attention-menu]')!
  expect(menu.querySelector('summary')!.textContent).toBe('等你处理 · 4')
  fireEvent.click(menu.querySelector('summary')!)
  expect(within(menu).getByRole('button', { name: new RegExp(ask.title, 'u') })).toBeTruthy()
  expect(within(menu).getByRole('button', { name: /新问题/u })).toBeTruthy()
  expect(within(menu).getAllByRole('button', { name: /独立问题/u })).toHaveLength(2)
  fireEvent.click(within(menu).getByRole('button', { name: /新问题/u }))
  expect(view.getByRole('region', { name: '等你处理' }).querySelector('[data-autoloop-card="12"][data-focused]')).toBeTruthy()
})

it('shows a question in the conversation as an answerable card when pending and a read-only card otherwise', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const monitor: MonitorSnapshot = { running: 1, sessions: [session('claude:/a')], conversations: { ['claude:/a']: { sessionId: 'claude:/a', limited: false, messages: [
    { id: 'u', role: 'user', text: '整理读书周报', at: now - 3000 },
    { id: 'old', role: 'assistant', text: receipt('上周的问题'), at: now - 2000 },
    { id: 'new', role: 'assistant', text: receipt(ask.title), at: now - 1000 },
  ] } } }
  const hub = fakeBridge({ serviceId: 'local', running: true, cards: [ask] })
  const view = await mount(hub.bridge, monitor)
  const log = view.getByRole('log', { name: zh['monitor.chat'] })
  expect(log.querySelector('[data-stream-id$="#new"]')?.textContent).toContain('▲ 等你处理')
  expect(log.querySelector('[data-stream-id$="#old"]')?.textContent).not.toContain('▲ 等你处理')
  expect(log.querySelector('input')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: '去回答' }))
  fireEvent.click(view.getByRole('button', { name: /先给我看/u }))
  await act(async () => fireEvent.click(view.getByRole('button', { name: zh['autoloop.confirmSend'] })))
  expect(hub.bridge.answer).toHaveBeenCalledWith(98, 1, undefined, 'local', 1, ask.digest)
})

it('marks the pending tool group and reveals its full path', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const approval = { id: 'approval:toolu_1', kind: 'approval', native: { kind: 'question', questions: [] }, at: now } as const
  const monitor: MonitorSnapshot = { running: 3, sessions: [
    session('claude:/a', { attentions: [approval] }),
    session('codex:/b', { agent: 'codex', cwd: '/Users/demo/Projects/demo-books', title: '修书单页的页码' }),
    session('claude:/c', { startedAt: now - 3_600_000, title: '另一件事' }),
  ], conversations: { ['claude:/a']: { sessionId: 'claude:/a', limited: false, messages: [
    { id: 'call', role: 'tool', kind: 'call', toolName: 'AskUserQuestion', callId: 'toolu_1', text: '{"question":"发吗"}', at: now },
    { id: 'read', role: 'tool', kind: 'call', toolName: 'Read', callId: 'toolu_0', text: '{"file_path":"/Users/demo/Projects/demo-reading-weekly/src/report/build.ts"}', at: now - 1 },
  ] } } }
  const view = await mount(undefined, monitor)
  expect(view.getByText('▲ 等你选择')).toBeTruthy()
  const tools = view.getByRole('log').querySelector<HTMLElement>('[data-stream-id]')!
  expect(tools.querySelector('summary')?.textContent).toContain('▲ 等你处理')
  // 「全部」里几个会话交错，工具行排在一段最前面时也写明是哪家、哪个会话。
  expect(tools.querySelector('summary [data-agent]')?.getAttribute('data-agent')).toBe('claude')
  // 每段开头都写几点，工具行排在最前面时也一样，取这一组里最晚的。
  expect(tools.querySelectorAll('time').length).toBe(1)
  expect(tools.querySelector('summary [data-agent] time')?.textContent).toBe(new Date(now).toLocaleTimeString('zh-CN', { hour12: false }))
  // A tool row shows the file name; the whole path is the hover title.
  const target = tools.querySelector<HTMLElement>('[data-full-path]')!
  expect(target.textContent).toBe('build.ts')
  expect(target.title).toBe('/Users/demo/Projects/demo-reading-weekly/src/report/build.ts')
})

it('lists a written question in the deck and marks its message', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const monitor: MonitorSnapshot = { running: 1, sessions: [session('claude:/a', { status: 'done' })], conversations: { ['claude:/a']: { sessionId: 'claude:/a', limited: false, messages: [
    { id: 'u', role: 'user', text: '整理读书周报', at: now - 3000 }, { id: 'a', role: 'assistant', text: '待你处理：请重新登录月亮图书馆', at: now - 1000 },
  ] } } }
  const view = await mount(undefined, monitor)
  expect(view.getByText('▲ 等你回答')).toBeTruthy()
  expect(view.getByRole('log').textContent).toContain('▲ 等你处理')
})

it('shows a long path by its file name with the full path on hover, and leaves short ones and addresses alone', () => {
  expect(shortPath('/Users/demo/Projects/demo-app/src/main/booklist.ts:42')).toBe('booklist.ts:42')
  expect(shortPath('~/Documents/notes/todo.md')).toBe('todo.md')
  expect(shortPath('src/renderer/library/Booklist.tsx')).toBe('Booklist.tsx')
  expect(shortPath('/Users/demo/Projects/demo-app/')).toBe('demo-app/')
  for (const kept of ['/tmp/x', 'docs/说明.md', 'http://127.0.0.1:8080/v1/books', 'v1/books/11/cover', 'pnpm build', '2020/01/01']) expect(shortPath(kept), kept).toBeUndefined()
  const labels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }
  const text = '改了 `/Users/demo/Projects/demo-app/src/main/booklist.ts` 和 /Users/demo/Projects/demo-app/tests/booklist-test.cjs。接口在 http://127.0.0.1:8080/v1/books，日期 2020/01/01。\n\n```sh\ncat /Users/demo/Projects/demo-app/version\n```'
  const view = render(<MarkdownText text={text} labels={labels} readOnly />)
  const shortened = [...view.container.querySelectorAll<HTMLElement>('[data-full-path]')]
  expect(shortened.map(node => [node.textContent, node.title])).toEqual([
    ['booklist.ts', '/Users/demo/Projects/demo-app/src/main/booklist.ts'], ['booklist-test.cjs', '/Users/demo/Projects/demo-app/tests/booklist-test.cjs'],
  ])
  expect(view.container.textContent).toContain('booklist-test.cjs。接口在 http://127.0.0.1:8080/v1/books，日期 2020/01/01。')
  expect(view.container.textContent).toContain('cat /Users/demo/Projects/demo-app/version')
  // Read-only still makes nothing clickable.
  expect(view.container.querySelector('a, [data-full-path] button, button[title]')).toBeNull()
  cleanup()
  // Where files can be opened the path is left as written for the owner's file resolver.
  const interactive = render(<MarkdownText text={'`/Users/demo/Projects/demo-app/src/main/booklist.ts`'} labels={labels} />)
  expect(interactive.container.querySelector('[data-full-path]')).toBeNull()
  expect(interactive.container.textContent).toContain('/Users/demo/Projects/demo-app/src/main/booklist.ts')
})

it('正文和有序选项必须唯一匹配，历史提问和后续用户消息均阻止回复', async () => {
  const other = { ...ask, id: 7, text: '仅发给小熊馆长' }
  const messages = [
    { id: 'old', role: 'assistant' as const, text: receipt(ask.title), at: now - 100 },
    { id: 'new', role: 'assistant' as const, text: receipt(ask.title), at: now },
  ]
  const monitor = { running: 1, sessions: [session('claude:/a')], conversations: { ['claude:/a']: { sessionId: 'claude:/a', limited: false, messages } } }
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [other, ask] })
  const view = await mount(hub.bridge, monitor)
  expect(view.getByRole('log').querySelector('[data-stream-id$="#old"]')?.textContent).not.toContain('等你处理')
  expect(view.getByRole('log').querySelector('[data-stream-id$="#new"]')?.textContent).toContain('等你处理')
  hub.push({ running: true, serviceId: 'one', cards: [ask, { ...ask, id: 7 }] })
  expect(view.getByRole('log').textContent).not.toContain('等你处理')
  cleanup()
  const later = await mount(hub.bridge, { ...monitor, conversations: { [monitor.conversations['claude:/a'].sessionId]: { ...monitor.conversations['claude:/a'], messages: [
    ...messages, { id: 'u', role: 'user', text: '我已处置', at: now + 1 },
  ] } } })
  hub.push({ running: true, serviceId: 'one', cards: [ask] })
  expect(within(later.getByRole('log')).queryByRole('textbox')).toBeNull()
  expect(later.getByRole('log').textContent).not.toContain('等你处理')
})

// 防什么：发送失败后点「收起回答」，按钮变回「去回答」，回答区却还开着；已经回完的，还留着一个点了没用的「去回答」。
it('没送成的写着原因、能收起再打开；回完的只留回执，没有「去回答」', async () => {
  let reply: AutoloopAnswerResult = { ok: false, reason: 'network' }
  const hub = fakeBridge({ serviceId: 'local', running: true, cards: [ask] }, async () => reply), view = await mount(hub.bridge)
  const deck = within(view.getByRole('region', { name: '等你处理' }))
  const send = async () => {
    fireEvent.click(deck.getByRole('button', { name: /现在发/u }))
    await act(async () => { fireEvent.click(view.getByRole('button', { name: zh['autoloop.confirmSend'] })) })
  }
  fireEvent.click(deck.getByRole('button', { name: '去回答', expanded: false }))
  await send()
  expect(deck.getByRole('status').getAttribute('data-state')).toBe('failed')
  fireEvent.click(deck.getByRole('button', { name: '收起回答', expanded: true }))
  expect(deck.queryByRole('textbox')).toBeNull()
  fireEvent.click(deck.getByRole('button', { name: '去回答', expanded: false }))
  expect(deck.getByRole('textbox')).toBeTruthy()
  reply = { ok: true }
  await send()
  expect(deck.getByRole('status').getAttribute('data-state')).toBe('done')
  expect(deck.queryByRole('button', { name: /^(?:去|收起)回答$/u })).toBeNull()
})

it('已提交的回执保留原卡结果，同内容的新卡只在总览待答', async () => {
  const message = { id: 'a', role: 'assistant' as const, text: receipt(ask.title), at: now }
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] })
  const view = await mount(hub.bridge, { running: 1, sessions: [session('claude:/a', { decisionMessage: message })],
    conversations: { ['claude:/a']: { sessionId: 'claude:/a', limited: false, messages: [message] } } })
  fireEvent.click(view.getByRole('button', { name: '去回答' }))
  fireEvent.click(view.getByRole('button', { name: /先给我看/u }))
  await act(async () => fireEvent.click(within(view.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  hub.push({ running: true, serviceId: 'one', cards: [{ ...ask, id: 7 }] })
  expect(view.getByRole('log').textContent).not.toContain('等你处理')
  expect(view.getByRole('navigation').querySelector('[data-autoloop-count="1"]')).toBeTruthy()
  fireEvent.click(within(view.getByRole('status')).getByRole('button', { name: zh['autoloop.dismiss'] }))
  expect(view.queryByText(/已回复：先给我看/)).toBeNull()
})

it('两个会话的末条回执都指向同一张卡时，只能从总览回答', async () => {
  const message = { id: 'a', role: 'assistant' as const, text: receipt(ask.title), at: now }
  const sessions = ['claude:/a', 'claude:/b'].map(id => session(id, { decisionMessage: message }))
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] })
  const view = await mount(hub.bridge, { running: 2, sessions,
    conversations: { [sessions[0]!.id]: { sessionId: sessions[0]!.id, limited: false, messages: [message] } } })
  expect(view.getByRole('region', { name: '等你处理' }).textContent).toContain('自动化中台')
  expect(within(view.getByRole('log')).queryByRole('textbox')).toBeNull()
  expect(view.getByRole('log').textContent).not.toContain('等你处理')
  const filters = within(view.getByRole('group', { name: zh['monitor.filter'] }))
  expect(filters.getByRole('button', { name: /^全部 1/u })).toBeTruthy()
  fireEvent.click(filters.getByRole('button', { name: 'Claude Code' }))
  expect(view.queryByRole('region', { name: '等你处理' })).toBeNull()
  hub.focus(ask.id)
  const banner = document.querySelector<HTMLElement>('[aria-label="等你处理"]')!
  expect(within(banner).getByRole('textbox')).toBeTruthy()
})

it('提问仅匹配创建时间在前两分钟到后十分钟内的卡，缺时间时只读', () => {
  const question = parseAutoloopAsks(receipt(ask.title))!.asks[0]!
  for (const delta of [-120_000, 0, 600_000]) {
    const card = { ...ask, createdAt: now + delta }
    expect(matchAutoloopCard(question, [card], now)).toBe(card)
  }
  for (const createdAt of [null, now - 120_001, now + 600_001]) {
    expect(matchAutoloopCard(question, [{ ...ask, createdAt }], now)).toBeUndefined()
  }
  expect(matchAutoloopCard(question, [ask], null)).toBeUndefined()
})

it.each([false, true])('旧回执不会在 11 号关闭后改绑同内容的 12 号，首次有歧义=%s', async ambiguous => {
  const message = { id: 'codex:A', role: 'assistant' as const, text: receipt(ask.title), at: now }
  const first = { ...ask, id: 11 }
  const second = { ...ask, id: 12, createdAt: now + 1000 }
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: ambiguous ? [first, second] : [first] })
  const source = session('codex:/a', { agent: 'codex', decisionMessage: message })
  const view = await mount(hub.bridge, { running: 1, sessions: [source],
    conversations: { [source.id]: { sessionId: source.id, limited: false, messages: [message] } } })
  expect(view.getByRole('log').textContent?.includes('等你处理')).toBe(!ambiguous)
  hub.push({ running: true, serviceId: 'one', cards: [first, second] })
  hub.push({ running: true, serviceId: 'one', cards: [second] })
  expect(within(view.getByRole('log')).queryByRole('textbox')).toBeNull()
  expect(view.getByRole('log').textContent).not.toContain('等你处理')
  hub.focus(12)
  expect(document.querySelector('[aria-label="等你处理"] [data-autoloop-card="12"] input')).toBeTruthy()
  view.unmount()
  const reopened = await mount(hub.bridge, { running: 1, sessions: [source],
    conversations: { [source.id]: { sessionId: source.id, limited: false, messages: [message] } } })
  expect(within(reopened.getByRole('log')).queryByRole('textbox')).toBeNull()
})

it('已隐藏的来源仍参与跨会话判重，可见会话和关注菜单不误标', async () => {
  const message = { id: 'a', role: 'assistant' as const, text: receipt(ask.title), at: now }
  const source = session('claude:/a', { decisionMessage: message })
  const hidden = session('codex:/b', { agent: 'codex', decisionMessage: message })
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] })
  const get = async () => ({ version: '5.11.0', disabled: ['codex' as const] })
  const view = await mount(hub.bridge, { running: 2, sessions: [source, hidden],
    conversations: { [source.id]: { sessionId: source.id, limited: false, messages: [message] } } }, { get, set: get })
  expect(within(view.getByRole('group', { name: zh['monitor.filter'] })).queryByRole('button', { name: /Codex/ })).toBeNull()
  expect(view.getByRole('region', { name: '等你处理' }).textContent).toContain('自动化中台')
  expect(view.getByRole('log').textContent).not.toContain('等你处理')
  const menu = view.container.querySelector('[data-attention-menu]')!
  expect(menu.querySelector('summary')!.textContent).toBe(zh['monitor.attention'] + ' · 1')
  fireEvent.click(menu.querySelector('summary')!)
  const item = within(menu).getByRole('button')
  expect(item.textContent).toContain('自动化中台 · ' + ask.title)
  fireEvent.click(item)
  expect(view.getByRole('region', { name: '等你处理' }).querySelector(`[data-autoloop-card="${ask.id}"] input`)).toBeTruthy()
})

it('确认框保留原服务和版本，展示正文并在过期时提示重新确认', async () => {
  const hub = fakeBridge({ running: true, serviceId: 'old', cards: [ask] }, async () => ({ ok: false, reason: 'stale' }))
  const view = await mount(hub.bridge)
  hub.focus(ask.id)
  fireEvent.click(view.getByRole('button', { name: /先给我看/u }))
  const dialog = view.getByRole('dialog')
  hub.push({ running: true, serviceId: 'new', cards: [{ ...ask, version: 2, text: '另一个环境' }] })
  expect(within(dialog).getByText(ask.text)).toBeTruthy()
  await act(async () => fireEvent.click(within(dialog).getByText(zh['autoloop.confirmSend'])))
  expect(hub.bridge.answer).toHaveBeenCalledWith(ask.id, 1, undefined, 'old', 1, ask.digest)
  expect(view.getByText(zh['autoloop.stale'])).toBeTruthy()
  const replacement = view.getByText('另一个环境').closest('article')!
  expect(within(replacement).getByRole('textbox')).toBeTruthy()
})

it('同一轮连续确认只发送一次并保留成功结果', async () => {
  const pending = Promise.withResolvers<AutoloopAnswerResult>()
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] }, () => pending.promise)
  const reveal = vi.fn()
  const hook = renderHook(() => useAutoloop(hub.bridge, t, reveal))
  await act(async () => {})
  act(() => hook.result.current.propose(hook.result.current.cards[0]!, 0, ''))
  let first!: Promise<void>
  act(() => {
    const confirm = hook.result.current.confirm
    first = confirm()
    void confirm()
  })
  expect(hub.bridge.answer).toHaveBeenCalledTimes(1)
  await act(async () => { pending.resolve({ ok: true }); await first })
  expect(Object.values(hook.result.current.records)[0]?.outcome.state).toBe('done')
})

it.each([true, false])('失败后移出待办立即锁定并隐藏标记，服务在线=%s', async running => {
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] }, async () => ({ ok: false, reason: 'rejected' }))
  const view = await mount(hub.bridge)
  hub.focus(ask.id)
  fireEvent.click(view.getByRole('button', { name: /先给我看/u }))
  await act(async () => fireEvent.click(within(view.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  hub.push({ running, serviceId: running ? 'one' : null, cards: [] })
  const article = view.getByText(ask.text).closest('article')!
  expect(within(article).getByText(zh['autoloop.gone'])).toBeTruthy()
  expect(article.querySelector('[data-decision-mark]')).toBeNull()
  expect(within(article).queryByRole('textbox')).toBeNull()
  expect((within(article).getByRole('button', { name: /先给我看/u }) as HTMLButtonElement).disabled).toBe(true)
})

it.each(['本人回答一致', '仍待答', '先离线再关闭', '选择不同', '补充文字不同', '回答人不同', '缺少最终记录'])('响应丢失先锁定，按新轮询结果核对：%s', async scenario => {
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] }, async () => ({ ok: false, reason: 'unknown' }))
  const view = await mount(hub.bridge)
  const polling = Promise.withResolvers<AutoloopSnapshot>()
  const get = vi.spyOn(hub.bridge, 'get').mockReturnValue(polling.promise)
  hub.focus(ask.id)
  fireEvent.click(view.getByRole('button', { name: /先给我看/u }))
  await act(async () => fireEvent.click(within(view.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  expect(get).toHaveBeenCalledWith(true)
  expect(view.getByRole('status').textContent).toContain(zh['autoloop.checking'])
  expect(view.queryByRole('textbox')).toBeNull()
  const stillOpen = scenario === '仍待答'
  const online = scenario !== '先离线再关闭'
  const recentCards = scenario === '缺少最终记录' ? [] : [{ id: ask.id, version: 2, digest: ask.digest,
    choice: scenario === '选择不同' ? 0 : 1, answer: scenario === '补充文字不同' ? '另一个回答' : null,
    byOwner: scenario !== '回答人不同', acknowledged: false }]
  await act(async () => polling.resolve({ serviceId: online ? 'one' : null, running: online, cards: stillOpen ? [ask] : [], recentCards }))
  if (!online) {
    expect(view.getByRole('status').textContent).toContain(zh['autoloop.checking'])
    hub.push({ running: true, serviceId: 'one', cards: [], recentCards })
  }
  const expected = stillOpen ? zh['autoloop.retry'] : scenario === '缺少最终记录' ? zh['autoloop.unconfirmed']
    : ['本人回答一致', '先离线再关闭'].includes(scenario) ? '已回复：先给我看' : zh['autoloop.otherDecision']
  expect(view.getByText(expected)).toBeTruthy()
  expect(!!view.queryByRole('textbox')).toBe(stillOpen)
  expect(hub.bridge.answer).toHaveBeenCalledTimes(1)
})

it('确认框循环 Tab 和 Shift+Tab，Esc 取消后焦点回到触发按钮', async () => {
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] })
  const view = await mount(hub.bridge)
  hub.focus(ask.id)
  const trigger = view.getByRole('button', { name: /先给我看/u })
  fireEvent.click(trigger)
  const dialog = within(view.getByRole('dialog'))
  const cancel = dialog.getByText(zh['autoloop.cancel'])
  const send = dialog.getByText(zh['autoloop.confirmSend'])
  expect(document.activeElement).toBe(cancel)
  fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(send)
  fireEvent.keyDown(send, { key: 'Tab' })
  expect(document.activeElement).toBe(cancel)
  fireEvent.keyDown(cancel, { key: 'Escape' })
  expect(document.activeElement).toBe(trigger)
  expect(hub.bridge.answer).not.toHaveBeenCalled()
})

it('切走先前会话后，扫描到的回执仍标记待答，卡关闭后两处标记消失', async () => {
  const draft = createDraft({ identity: '/a', path: '/a', product: 'claude' })
  const text = receipt(ask.title)
  ingestLines(draft, JSON.stringify({ type: 'assistant', uuid: 'a', timestamp: now, message: { content: [{ type: 'text', text }] } }), now)
  const scanned = publishDrafts([draft], now).sessions[0]!
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] })
  const view = await mount(hub.bridge, { running: 2, sessions: [scanned, session('claude:/b')],
    conversations: { [scanned.id]: { sessionId: scanned.id, limited: false, messages: [scanned.decisionMessage!] } } })
  expect(view.getByRole('region', { name: '等你处理' }).textContent).toContain('Claude Code')
  hub.push({ running: true, serviceId: 'one', cards: [] })
  expect(view.queryByRole('region', { name: '等你处理' })).toBeNull()
  ingestLines(draft, JSON.stringify({ type: 'user', message: { content: '继续工作' } }), now)
  expect(publishDrafts([draft], now).sessions[0]?.decisionMessage).toBeNull()
})

it('Codex 同时刻同正文的历史消息不能冒充扫描到的末条提问', async () => {
  const visible = { id: '旧消息', text: receipt(ask.title), role: 'assistant' as const, at: now }
  const source = session('codex:/a', { agent: 'codex', decisionMessage: { ...visible, id: '另一条消息' } })
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [ask] })
  const view = await mount(hub.bridge, { running: 1, sessions: [source],
    conversations: { [source.id]: { sessionId: source.id, limited: false, messages: [visible] } } })
  expect(within(view.getByRole('log')).queryByRole('textbox')).toBeNull()
})

it('切走已回答的先前的 Codex 会话后，新会话仍能独占自己的同内容请求', async () => {
  const text = receipt(ask.title)
  const log = [
    { type: 'session_meta', payload: { id: 'rollout' } },
    { type: 'event_msg', timestamp: now + 3_600_000, payload: { type: 'agent_message', completed_at_ms: now, message: text } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n'
  const draft = createDraft({ identity: '/log-a', path: '/log-a', product: 'codex' })
  ingestLines(draft, log, now)
  const old = publishDrafts([draft], now).sessions[0]!
  const bytes = Buffer.byteLength(log)
  const conversation = await pollConversation({ files: async () => [], readText: async () => null, usage: async () => null, subscribe: () => () => {},
    read: async () => ({ data: Buffer.from(log), bytes, size: bytes, version: '1' }) }, createConversationCursor(old.id, { identity: '/log-a', path: '/log-a', product: 'codex' }))
  const next = session('claude:/b')
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [{ ...ask, id: 11 }] })
  const ui = (monitor: MonitorSnapshot) => <WorkbenchShell t={t} useActivity={select => select(idle)}
    useMonitor={select => select(monitor)} autoloopBridge={hub.bridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
  const view = render(ui({ running: 2, sessions: [old, next], conversations: { [conversation.sessionId]: conversation } }))
  await act(async () => {})
  fireEvent.click(view.getByRole('button', { name: /等你处理.*展开/u }))
  fireEvent.click(view.getByRole('button', { name: '去回答' }))
  fireEvent.click(view.getByRole('button', { name: /先给我看/u }))
  await act(async () => fireEvent.click(within(view.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  fireEvent.click(within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: /Claude Code/ }))
  const message = { id: 'fresh', role: 'assistant' as const, at: now + 1000, text }
  view.rerender(ui({ running: 2, sessions: [old, { ...next, decisionMessage: message }],
    conversations: { [next.id]: { sessionId: next.id, limited: false, messages: [message] } } }))
  hub.push({ running: true, serviceId: 'one', cards: [{ ...ask, id: 12, createdAt: now + 1000, digest: 'c'.repeat(64) }] })
  expect(view.getByRole('region', { name: '等你处理' }).textContent).toContain(ask.title)
  expect(view.getByRole('log').textContent).toContain('等你处理')
})

it.each([true, false])('通知卡响应丢失后区分确认处理与撤销，已确认为 %s', async acknowledged => {
  const hub = fakeBridge({ running: true, serviceId: 'one', cards: [notice] }, async () => ({ ok: false, reason: 'unknown' }))
  const view = await mount(hub.bridge)
  hub.focus(notice.id)
  fireEvent.click(view.getByRole('button', { name: zh['autoloop.acknowledge'] }))
  vi.spyOn(hub.bridge, 'get').mockResolvedValue({ running: true, serviceId: 'one', cards: [],
    recentCards: [{ id: notice.id, digest: notice.digest, version: 2, choice: null, answer: null, byOwner: true, acknowledged }] })
  await act(async () => fireEvent.click(within(view.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  expect(view.getByText(zh[acknowledged ? 'deck.done' : 'autoloop.otherDecision'])).toBeTruthy()
})

it('明确无待办时不标记，结构化提问优先', () => {
  for (const value of ['无', '没有', '暂无', 'None', 'NONE。', '无待办']) expect(waitingDeclaration('**待你处理：**' + value)).toBe(false)
  expect(waitingDeclaration('待你处理：暂无可用凭证，请重新登录')).toBe(true)
  const draft = createDraft({ identity: '/a', path: '/a', product: 'codex' })
  const append = (message: string) => ingestLines(draft, JSON.stringify({ type: 'event_msg', timestamp: now, payload: { type: 'agent_message', message } }), now)
  append(receipt(ask.title).replace('要你定一下', '无'))
  expect(draft.decision?.text).toContain('agent-autoloop')
  append('待你处理：请确认\n```agent-autoloop\n{"ask":[]}\n```')
  expect(draft.decision).toBeUndefined()
  append('待你处理：需要登录')
  append('待你处理：暂无')
  expect(draft.decision).toBeUndefined()
})

it('后台扫描按原始消息顺序处理 Codex 重复回执和 Antigravity 步骤更新', () => {
  const text = receipt(ask.title)
  const codex = createDraft({ identity: '/c', path: '/c', product: 'codex' })
  const append = (draft: typeof codex, row: object) => ingestLines(draft, JSON.stringify(row), now)
  append(codex, { type: 'event_msg', payload: { type: 'agent_message', message_id: 'A', message: text } })
  expect(codex.decision?.text).toBe(text)
  append(codex, { type: 'event_msg', payload: { type: 'user_message', message: '继续' } })
  append(codex, { type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'A', content: text } })
  expect(codex.decision).toBeUndefined()
  const ag = createDraft({ identity: '/g', path: '/g', product: 'antigravity' })
  const step = { source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 2,
    content: [{ text: '回执如下' }, { type: 'output_text', text }], created_at: now }
  append(ag, step)
  expect(ag.decision).toMatchObject({ id: '/g:assistant:byte:0:0', at: now, text: '回执如下\n' + text })
  append(ag, { source: 'USER', type: 'USER_INPUT', step_index: 3, content: '继续' })
  append(ag, step)
  expect(ag.decision).toBeUndefined()
})

it('只读路径链接只显示一次文件名，file URL 可悬停查看完整目标', () => {
  const full = '/Users/test/project/src/booklist.ts'
  const url = 'file:///Users/test/project/src/a%20b.ts#L12'
  const labels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }
  const view = render(<MarkdownText readOnly labels={labels} text={`[booklist.ts](${full}) 和 [\`booklist.ts\`][file]，以及 [a b.ts#L12](${url})\n\n[file]: ${full}`} />)
  expect(view.container.textContent).toBe('booklist.ts 和 booklist.ts，以及 a b.ts#L12')
  expect([...view.container.querySelectorAll('[data-full-path]')].map(el => el.getAttribute('title'))).toEqual([full, full, url])
  expect(view.container.querySelector('a,button')).toBeNull()
})

it('展开工具组后可以从记录摘要查看完整多行命令', async () => {
  const command = '/usr/bin/git ' + '甲'.repeat(130) + '\n第二行'
  const source = session('claude:/a')
  const view = await mount(undefined, { running: 1, sessions: [source],
    conversations: { [source.id]: { sessionId: source.id, limited: false, messages: [{ id: 'cmd', role: 'tool', kind: 'call',
      callId: 'cmd', toolName: 'Bash', text: JSON.stringify({ command }), at: now }] } } })
  const group = view.getByRole('log').querySelector<HTMLDetailsElement>('[data-stream-id$="#cmd"]')!
  expect(group.open).toBe(false)
  expect(group.querySelector(':scope > summary')?.textContent).not.toContain('/usr/bin/git')
  fireEvent.click(group.querySelector(':scope > summary')!)
  expect(group.open).toBe(true)
  const target = [...group.querySelectorAll('summary [title]')].find(el => el.getAttribute('title') === command)
  expect(target?.textContent).toBe(command.slice(0, 100))
})

it('多项派活回执按每张卡汇总所有候选，重复来源只在全部，唯一匹配标记原输出', async () => {
  const y = { ...ask, id: 12, title: '另一件事', digest: 'c'.repeat(64) }
  const receiptFor = (...asks: AutoloopCard[]) => '```agent-autoloop\n' + JSON.stringify({ ask: asks }) + '\n```'
  const a = session('A', { agent: 'codex', hubDispatched: true, decisionMessage: { id: 'a', at: now, role: 'assistant', text: receiptFor(ask, y) } })
  const b = session('B', { decisionMessage: { id: 'b', at: now, role: 'assistant', text: receiptFor(ask) } })
  const monitor = { running: 0, sessions: [a, b], conversations: Object.fromEntries([a, b].map(s =>
    [s.id, { sessionId: s.id, limited: false, messages: [s.decisionMessage!] }])) }
  const hub = fakeBridge({ running: true, serviceId: 'hub', cards: [ask] })
  const view = await mount(hub.bridge, monitor)
  const filter = (name: RegExp) => within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name })
  expect(view.getByRole('region', { name: '等你处理' }).textContent).toContain('自动化中台')
  expect(view.getByRole('log').textContent).not.toContain('等你处理')
  // 还没关联到会话的中台请求，调度中心在“全部”里也要算进“等你”，和上面两处对得上。
  const waitCell = () => view.container.querySelector('[data-dispatch-wave] [data-kind="wait"]')!
  expect(waitCell().querySelector('b')!.textContent).toBe('1')
  expect(waitCell().textContent).toContain('自动化中台')
  expect(waitCell().textContent).toContain('等你处理')
  fireEvent.click(filter(/^Claude Code/u))
  expect(view.queryByText('▲ 等你处理')).toBeNull()
  expect(waitCell().querySelector('b')!.textContent).toBe('0')
  hub.push({ running: true, serviceId: 'hub', cards: [ask, y] })
  fireEvent.click(filter(/^Codex/u))
  expect(view.getByRole('region', { name: '等你处理' }).textContent).toContain(y.title)
  expect(view.getByRole('log').querySelector('[data-stream-id="A#a"] header')?.textContent).toContain('▲ 等你处理')
  expect(filter(/^全部 2/u)).toBeTruthy()
  expect(filter(/^Codex 1/u)).toBeTruthy()
})

it.each(['版本', '摘要', '服务', '编号'])('中台草稿跨新卡、折叠和筛选保留，%s 改变后独立', async field => {
  const hub = fakeBridge({ running: true, serviceId: 'hub', cards: [ask] })
  const view = await mount(hub.bridge)
  const filter = (name: RegExp) => within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name })
  const original = () => within(view.getByText(ask.title, { exact: false, selector: 'p' }).closest('article')!)
  const open = () => fireEvent.click(original().getByRole('button', { name: '去回答' }))
  open()
  fireEvent.change(original().getByRole('textbox'), { target: { value: '再核对一遍' } })
  fireEvent.click(view.getByRole('button', { name: '收起', expanded: true }))
  hub.push({ running: true, serviceId: 'hub', cards: [ask, { ...notice, createdAt: now + 1 }] })
  expect(view.queryByRole('textbox')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: /还有 1 件等你处理/u }))
  open()
  expect((original().getByRole('textbox') as HTMLInputElement).value).toBe('再核对一遍')
  fireEvent.click(filter(/^Codex/u))
  fireEvent.click(filter(/^全部/u))
  open()
  expect((original().getByRole('textbox') as HTMLInputElement).value).toBe('再核对一遍')
  const replacement = { ...ask, ...(field === '版本' && { version: 2 }), ...(field === '编号' && { id: ask.id + 1 }),
    ...(field === '摘要' && { digest: 'f'.repeat(64) }) }
  hub.push({ running: true, serviceId: field === '服务' ? 'other' : 'hub', cards: [replacement] })
  open()
  expect((original().getByRole('textbox') as HTMLInputElement).value).toBe('')
  expect(hub.bridge.answer).not.toHaveBeenCalled()
})

it('服务轮询离线后恢复同一张卡的草稿，在线确认关闭后清理', async () => {
  const live = { running: true, serviceId: 'hub', cards: [ask] }
  const hub = fakeBridge(live)
  const view = await mount(hub.bridge)
  const open = () => fireEvent.click(view.getByRole('button', { name: '去回答' }))
  open()
  fireEvent.change(view.getByRole('textbox'), { target: { value: '未提交的答复' } })
  hub.push({ running: false, serviceId: null, cards: [] })
  hub.push(live)
  open()
  expect((view.getByRole('textbox') as HTMLInputElement).value).toBe('未提交的答复')
  hub.push({ ...live, cards: [] })
  hub.push(live)
  open()
  expect((view.getByRole('textbox') as HTMLInputElement).value).toBe('')
})

it('已观察到跨会话歧义的卡在一方答复、掉线及重开窗口后仍只在全部，关闭后释放', async () => {
  const live = { running: true, serviceId: 'hub', cards: [ask] }
  const hub = fakeBridge(live)
  const askMessage = { id: 'x', role: 'assistant' as const, text: receipt(ask.title), at: now }
  const a = session('A', { agent: 'codex', decisionMessage: askMessage })
  const b = session('B', { decisionMessage: askMessage })
  const first = await mount(hub.bridge, { running: 0, sessions: [a, b] })
  hub.push({ running: false, serviceId: null, cards: [] })
  first.unmount()
  hub.push(live)
  const second = await mount(hub.bridge, { running: 0, sessions: [{ ...a, decisionMessage: null }, b] })
  const filter = (pattern: RegExp) => within(second.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: pattern })
  fireEvent.click(filter(/^Claude Code/u))
  expect(second.queryByText('▲ 等你处理')).toBeNull()
  fireEvent.click(filter(/^全部 1/u))
  expect(second.getByText('▲ 等你处理')).toBeTruthy()
  hub.push({ ...live, cards: [] })
  hub.push(live)
  fireEvent.click(filter(/^Claude Code 1/u))
  expect(second.getByText('▲ 等你处理')).toBeTruthy()
})

it.each([
  [{ ok: true }, '自动化中台等你处理还有 1 条 展开 ▾'],
  [{ ok: false, reason: 'answered' }, '自动化中台等你处理还有 1 条 展开 ▾'],
  [{ ok: false, reason: 'rejected', message: '选项过期' }, '自动化中台没发出去：选项过期还有 1 件等你处理 展开 ▾'],
] as const)('折叠后待处理在前、已处理回执排到后面，发送失败则留在首位 %j', async (result, expectedRow) => {
  // notice 创建更早，按等得最久排第一；处理成功后回执退到仍待处理的 ask 之后，发送失败则继续留在首位。
  const hub = fakeBridge({ running: true, serviceId: 'hub', cards: [{ ...notice, createdAt: now - 1 }, { ...ask, createdAt: now }] }, async () => result)
  const shell = await mount(hub.bridge)
  hub.focus(notice.id)
  const card = within(document.querySelector<HTMLElement>('[data-autoloop-card="' + notice.id + '"]')!)
  fireEvent.change(card.getByRole('textbox'), { target: { value: '重新执行' } })
  fireEvent.click(card.getByRole('button', { name: zh['autoloop.acknowledge'] }))
  await act(async () => fireEvent.click(within(shell.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  const deck = within(shell.getByRole('region', { name: '等你处理' }))
  fireEvent.click(deck.getByRole('button', { name: '收起', expanded: true }))
  const row = deck.getByRole('button', { name: /展开/u })
  expect(row.textContent).toBe(expectedRow)
  expect(deck.getAllByRole('button')).toHaveLength(1)
})

it('折叠内含已回复的旧卡时用中性条数', async () => {
  // notice 创建更早排第一（等你确认），ask 较晚且已回复排第二，折叠条后半段显示中性「还有 1 条」。
  const hub = fakeBridge({ serviceId: 'hub', running: true, cards: [{ ...notice, createdAt: now - 1 }, { ...ask, createdAt: now }] })
  const shell = await mount(hub.bridge)
  hub.focus(ask.id)
  fireEvent.click(shell.getByRole('button', { name: /先给我看/u }))
  await act(async () => fireEvent.click(within(shell.getByRole('dialog')).getByText(zh['autoloop.confirmSend'])))
  const deck = within(shell.getByRole('region', { name: '等你处理' }))
  fireEvent.click(deck.getByRole('button', { name: '收起', expanded: true }))
  expect(deck.getByRole('button', { name: /展开/u }).textContent).toBe('自动化中台等你确认还有 1 条 展开 ▾')
})

it.each(['同卡', '换版', '换服务', '已结束'])('窗口重载后核对在线卡再恢复未提交文字：%s', async scenario => {
  const live = { running: true, serviceId: 'hub', cards: [ask] }
  const hub = fakeBridge(live)
  const first = await mount(hub.bridge)
  fireEvent.click(first.getByRole('button', { name: '去回答' }))
  fireEvent.change(first.getByRole('textbox'), { target: { value: '保留这段未提交文字' } })
  first.unmount()
  hub.push({ running: false, serviceId: null, cards: [] })
  const next = await mount(hub.bridge)
  const serviceId = scenario === '换服务' ? 'hub2' : 'hub'
  const card = scenario === '换版' ? { ...ask, version: 2 } : ask
  hub.push({ running: true, serviceId, cards: scenario === '已结束' ? [] : [card] })
  if (scenario === '已结束') hub.push(live)
  const fold = next.container.querySelector<HTMLElement>('[data-monitor-region="stuck"] > button[aria-expanded="false"]')
  if (fold) fireEvent.click(fold)
  fireEvent.click(next.getByRole('button', { name: '去回答' }))
  expect((next.getByRole('textbox') as HTMLInputElement).value).toBe(scenario === '同卡' ? '保留这段未提交文字' : '')
  if (scenario !== '同卡') expect(sessionStorage.getItem('dsh-monitor-autoloop-drafts')).toBeNull()
  expect(hub.bridge.answer).not.toHaveBeenCalled()
})

it.each([false, true])('两类卡共用最后一次点击，日志核对后按最后目标定位，原生最后=%s', async nativeLast => {
  const hub = fakeBridge({ running: true, serviceId: 'local', cards: [ask] })
  let monitor: MonitorSnapshot = { running: 0, sessions: [], ready: false }
  const shell = () => <WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(monitor)}
    autoloopBridge={hub.bridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
  const view = render(shell())
  await act(async () => {})
  const native = () => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: { sessionId: 's', issueId: 'approval:a', at: now } }))
  act(() => {
    native()
    hub.focus(ask.id)
    if (nativeLast) native()
  })
  monitor = { ...monitor, ready: true, sessions: [{ id: 's', agent: 'claude', surface: 'cli', title: '原生会话', cwd: '', startedAt: now,
    status: 'error', prompt: '', files: [], steps: [] }], pendingQuestionSessionIds: ['s'] }
  view.rerender(shell())
  monitor = { ...monitor, pendingQuestionSessionIds: [], conversations: { s: { sessionId: 's', limited: false,
    messages: [{ id: 'u', role: 'user', text: '原生定位目标', at: now - 1 }] } } }
  view.rerender(shell())
  const card = view.container.querySelector('[data-autoloop-card="98"][data-focused]')
  const message = view.container.querySelector('[data-focus-message="true"]')
  if (nativeLast) {
    expect(card).toBeNull()
    expect(message?.textContent).toContain('原生定位目标')
  } else {
    expect(card).toBeTruthy()
    expect(message).toBeNull()
  }
})

it.each([true, false])('中台已配置为 %s 时，离线标记、隐私说明和来源说明同步显示或隐藏', async configured => {
  const hub = fakeBridge({ serviceId: null, running: false, cards: [], ...(!configured && { unconfigured: true }) })
  const view = await mount(hub.bridge)
  expect(!!view.queryByText(zh['autoloop.offline'])).toBe(configured)
  fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
  expect(view.container.textContent?.includes(zh['monitor.privacyHub'])).toBe(configured)
  expect(view.container.textContent?.includes(zh['monitor.sourcesHubNote'])).toBe(configured)
})

it('请求卡未展开时按钮叫「去回答」，点开和收起焦点留在原按钮且卡片顺序不变', async () => {
  const second = { ...notice, id: 99, createdAt: now + 1 }
  const hub = fakeBridge({ serviceId: 'hub', running: true, cards: [ask, second] })
  const view = await mount(hub.bridge)
  const deck = view.getByRole('region', { name: '等你处理' })
  const cards = () => [...deck.querySelectorAll(':scope > div > article')].map(card => card.querySelector('p')?.textContent)
  const before = cards()
  expect(before).toHaveLength(2)
  expect(within(deck).queryByRole('button', { name: '继续' })).toBeNull()
  const buttons = within(deck).getAllByRole('button', { name: '去回答', expanded: false })
  expect(buttons).toHaveLength(2)
  const target = buttons[0]!
  target.focus()
  fireEvent.click(target)
  expect(target.textContent).toBe('收起回答')
  expect(target.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(target)
  expect(cards()).toEqual(before)
  fireEvent.click(target)
  expect(target.textContent).toBe('去回答')
  expect(target.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(target)
  expect(cards()).toEqual(before)
})
