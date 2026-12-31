// @vitest-environment jsdom
/** 点了就回、留几秒能撤回；「不用处理」能撤销。这里用真的等待，别的测试都换成马上发。 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HOLD_MS, takeBack } from '../../src/renderer/workbench/monitor/held.ts'
import { RESTORE_MS } from '../../src/renderer/workbench/monitor/dismissed.ts'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { WorkbenchView } from '../../src/renderer/workbench/activity.ts'
import type { ChatBridge } from '../../src/shared/chat.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { AutoloopBridge, AutoloopCard, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

const now = 1_800_000_000_000
const idle: WorkbenchView = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const SessionProvider: WorkbenchShellProps['SessionProvider'] = ({ children }) => <>{children}</>
const ask: AutoloopCard = { digest: 'a'.repeat(64), createdAt: now, version: 1, id: 98, kind: 'ask', title: '要不要寄读书周报', text: '还没发。', options: ['现在发', '先给我看'], recommend: 1 }
const key = JSON.stringify(['local', ask.id, ask.version, ask.digest])
const question = (id: string, text: string): MonitorSession => ({ id, agent: 'claude', surface: 'cli', status: 'done', title: id, cwd: '', startedAt: now - 9000, prompt: '', files: [], steps: [],
  decisionMessage: { id: id + ':ask', role: 'assistant', text, at: now - 1000 } })

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now) })
afterEach(() => { cleanup(); takeBack(key); vi.useRealTimers(); vi.restoreAllMocks(); sessionStorage.clear(); localStorage.clear() })

async function mount(cards: AutoloopCard[], sessions: MonitorSession[] = [], chatBridge?: ChatBridge) {
  const answer = vi.fn<AutoloopBridge['answer']>(async () => ({ ok: true }))
  const autoloopBridge: AutoloopBridge = { get: async () => ({ serviceId: 'local', running: true, cards }), answer, subscribe: () => () => {}, onFocus: () => () => {} }
  const monitor: MonitorSnapshot = { running: 0, sessions, conversations: Object.fromEntries(sessions.map(s => [s.id, { sessionId: s.id, limited: false, messages: [s.decisionMessage!] }])) }
  const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(monitor)} autoloopBridge={autoloopBridge} {...(chatBridge && { chatBridge })}
    sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={() => null} />)
  await act(async () => {})
  const fold = view.container.querySelector<HTMLElement>('[data-monitor-region="stuck"] > button[aria-expanded="false"]')
  if (fold) fireEvent.click(fold)
  return { view, answer, deck: () => within(view.getByRole('region', { name: '等你处理' })) }
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

it('中台请求点了选项先等几秒，写明要发什么；撤回就不发，再点到时间才发一次', async () => {
  const { answer, deck } = await mount([ask])
  fireEvent.click(deck().getByRole('button', { name: /现在发/u }))
  expect(deck().getByText(/即将发出/u).textContent).toContain('现在发')
  expect(deck().getByRole<HTMLButtonElement>('button', { name: /先给我看/u }).disabled).toBe(true)
  expect(document.activeElement).toBe(deck().getByRole('button', { name: '撤回' }))
  await pass(HOLD_MS - 100)
  fireEvent.click(deck().getByRole('button', { name: '撤回' }))
  await pass(HOLD_MS * 2)
  expect(answer).not.toHaveBeenCalled()
  fireEvent.click(deck().getByRole('button', { name: /先给我看/u }))
  await pass(HOLD_MS)
  expect(answer).toHaveBeenCalledTimes(1)
  expect(answer).toHaveBeenCalledWith(98, 1, undefined, 'local', 1, ask.digest)
})

it('等着的几秒里收起卡组，照样写明即将发出，到时间照发', async () => {
  const { view, answer, deck } = await mount([ask])
  fireEvent.click(deck().getByRole('button', { name: /现在发/u }))
  fireEvent.click(deck().getByRole('button', { name: '收起', expanded: true }))
  expect(deck().getByRole('button', { expanded: false }).textContent).toContain('即将发出')
  await pass(HOLD_MS)
  expect(answer).toHaveBeenCalledTimes(1)
  view.unmount()
})

it('标错「不用处理」能撤销，连着点的几件一起回来；过了时间收起', async () => {
  const { view, deck } = await mount([], [question('甲', '要发布吗？'), question('乙', '要合并吗？')])
  const dismiss = () => fireEvent.click(deck().getAllByRole('button', { name: '不用处理' })[0]!)
  dismiss()
  dismiss()
  expect(view.queryByRole('region', { name: '等你处理' })).toBeNull()
  const bar = () => view.container.querySelector<HTMLElement>('[data-undo-dismiss]')
  expect(bar()!.textContent).toContain('2 件')
  fireEvent.click(within(bar()!).getByRole('button', { name: '撤销' }))
  expect(view.container.querySelector('[data-autoloop-count="2"]')).toBeTruthy()
  const fold = view.container.querySelector<HTMLElement>('[data-monitor-region="stuck"] > button[aria-expanded="false"]')
  if (fold) fireEvent.click(fold)
  dismiss()
  await pass(RESTORE_MS + 1000)
  expect(view.queryByRole('button', { name: '撤销' })).toBeNull()
  expect(view.container.querySelector('[data-autoloop-count="1"]')).toBeTruthy()
})

it('中台请求点错了撤回，写好的说明还在', async () => {
  const { answer, deck } = await mount([ask])
  const box = () => deck().getByRole<HTMLInputElement>('textbox')
  fireEvent.change(box(), { target: { value: '先等等' } })
  fireEvent.click(deck().getByRole('button', { name: /现在发/u }))
  expect(deck().getByText(/即将发出/u).textContent).toContain('先等等')
  fireEvent.click(deck().getByRole('button', { name: '撤回' }))
  expect(box().value).toBe('先等等')
  await pass(HOLD_MS * 2)
  expect(answer).not.toHaveBeenCalled()
})

it('普通提问也等几秒：撤回就不发，窗口收进菜单栏照发一次', async () => {
  const send = vi.fn<ChatBridge['send']>(async () => ({ ok: true }) as never)
  const chat: ChatBridge = { send, subscribe: () => () => {}, state: async id => ({ agents: [], tasks: [], targets: (Array.isArray(id) ? id : []).map(key => ({ sessionId: key, agent: 'claude' as const, canResume: true })) }) }
  const { deck } = await mount([], [question('甲', '选「保留草稿」还是「直接发布」？')], chat)
  await pass(1000)
  const choose = () => fireEvent.click(deck().getByRole('button', { name: '直接发布' }))
  choose()
  expect(deck().getByText(/即将发出/u).textContent).toContain('直接发布')
  await pass(HOLD_MS - 100)
  fireEvent.click(deck().getByRole('button', { name: '撤回' }))
  await pass(HOLD_MS * 2)
  expect(send).not.toHaveBeenCalled()
  choose()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  await pass(HOLD_MS)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.lastCall![0]).toMatchObject({ sessionId: '甲' })
})
