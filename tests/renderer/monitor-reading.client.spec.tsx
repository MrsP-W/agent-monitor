// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import * as events from '../../src/renderer/workbench/monitor/events.ts'
import * as stream from '../../src/renderer/workbench/monitor/stream.ts'
import type { MonitorConversation, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
const activity = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }

function session(index: number): MonitorSession {
  return {
    id: `s${index}`, agent: 'codex', surface: 'cli', status: 'done', title: `会话 ${index}`,
    cwd: index === 0 ? '' : `/project/${index % 8}`, lastRecordedAt: 1000 - index, startedAt: 1, prompt: '', files: [],
    steps: [{ id: 'step', action: 'read', label: 'README.md', status: 'done', at: 10 + index }],
    ...(index % 3 === 2 ? { parentId: `s${index - 1}` } : {}),
  }
}

function conversation(id: string, count: number, start = 0): MonitorConversation {
  return { sessionId: id, limited: true, messages: Array.from({ length: count }, (_, i) => ({
    id: `${id}-${start + i}`, at: start + i + 1, text: `消息 ${id} ${start + i}`, role: i % 2 ? 'assistant' : 'user',
  })) }
}

function mount(snapshot: MonitorSnapshot, text = t) {
  const shell = (value: MonitorSnapshot) => <WorkbenchShell t={text} useMonitor={select => select(value)}
    useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
  const view = render(shell(snapshot))
  return { ...view, publish: (value: MonitorSnapshot) => view.rerender(shell(value)) }
}

let standaloneSheet: HTMLStyleElement | undefined
afterEach(() => {
  cleanup()
  standaloneSheet?.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('only groups data needed by the current page for 500 sessions and 400 visible messages', { timeout: 0 }, () => {
  // This synchronous fixture measures call counts. CPU contention must not set its verdict.
  vi.useFakeTimers({ now: new Date('2026-12-02T08:00:00Z') })
  const recent = vi.spyOn(events, 'groupRecentEvents')
  const newest = vi.spyOn(stream, 'timelineStream')
  const sessions = Array.from({ length: 500 }, (_, i) => session(i))
  // A top-level row outside the selected conversation witnesses a pass over parent links.
  const parent = vi.fn(() => undefined)
  Object.defineProperty(sessions.at(-1)!, 'parentId', { get: parent })
  // Exactly one repository has no path and needs the empty group label.
  const repo = vi.fn()
  const text: WorkbenchText = (key, params) => {
    if (key === 'monitor.elapsed.none') repo()
    return t(key, params)
  }
  const counts = () => ({
    events: recent.mock.calls.length, parents: parent.mock.calls.length,
    repos: repo.mock.calls.length, stream: newest.mock.calls.length,
  })
  const reset = () => { for (const spy of [recent, parent, repo, newest]) spy.mockClear() }
  const first = conversation('s0', 400)
  const second = conversation('s1', 400)
  const snapshot = { running: 0, sessions, conversations: { [first.sessionId]: first } }
  const view = mount(snapshot, text)
  const log = view.getByRole('log')
  expect(log.querySelectorAll('[data-stream-id]')).toHaveLength(400)
  const nav = within(view.getByRole('navigation'))
  reset()
  snapshot.sessions = [ { ...sessions[1]!, lastRecordedAt: 10000 }, ...sessions.filter(s => s.id !== 's1') ]
  view.publish({ ...snapshot, conversations: { [second.sessionId]: second } })
  expect(log.firstElementChild?.textContent).toContain('消息 s1 399')
  const switched = counts()
  reset()
  const appended = { ...second, messages: [...second.messages.slice(1), { id: 'next', role: 'assistant' as const, at: 401, text: '新消息' }] }
  view.publish({ ...snapshot, conversations: { [appended.sessionId]: appended } })
  expect(log.firstElementChild?.textContent).toContain('新消息')
  const added = counts()
  reset()
  view.publish({ ...snapshot, conversations: { [appended.sessionId]: { ...appended } }, unread: { s0: 1 } })
  const unchanged = counts()
  const noWork = { events: 0, parents: 0, repos: 0, stream: 0 }
  expect({ switched, added, unchanged }).toEqual({ switched: { ...noWork, events: 1, parents: 2, stream: 1 }, added: { ...noWork, stream: 1 }, unchanged: noWork })

  reset()
  fireEvent.click(nav.getByRole('button', { name: zh['monitor.sources'] }))
  view.publish({ ...snapshot, sessions: [...sessions], conversations: { [appended.sessionId]: appended } })
  fireEvent.click(nav.getByRole('button', { name: zh['rail.settings'] }))
  view.publish({ ...snapshot, sessions: [...sessions], conversations: { [first.sessionId]: first } })
  // 顶部的会话数和对话栏的排序各随清单数一遍，换两次共四遍；清单没变时一遍也不数。
  expect(counts()).toEqual({ ...noWork, parents: 4 })
})

it('rebuilds recent events when a future step becomes visible or the catalog changes', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10)
  const groups = vi.spyOn(events, 'groupRecentEvents')
  const sessions = [session(0), session(1)]
  const snapshot = { running: 0, sessions }
  const view = mount(snapshot)
  const rows = () => Array.from(view.container.querySelectorAll('[data-workbench-trace]'), row => row.getAttribute('data-workbench-trace'))
  expect(rows()).toEqual(['s0:step'])
  groups.mockClear()
  clock.mockReturnValue(11)
  view.publish(snapshot)
  expect(rows()).toHaveLength(2)
  expect(groups).toHaveBeenCalledTimes(1)
  clock.mockReturnValue(12)
  view.publish(snapshot)
  expect(groups).toHaveBeenCalledTimes(1)
  view.publish({ ...snapshot, sessions: [session(2)] })
  expect(rows()).toEqual(['s2:step'])
  expect(groups).toHaveBeenCalledTimes(2)
})

it('keeps translated control names out of standalone and workbench CSS selectors', () => {
  for (const path of ['src/renderer/standalone.css', 'src/renderer/workbench/WorkbenchShell.module.css']) {
    const css = readFileSync(path, 'utf8')
    expect(css, `Use a class or data attribute for styling in ${path}`).not.toMatch(/\[\s*(?:aria-label|aria-description|title|placeholder|alt)\s*[*^$~|]?=/iu)
  }
})

function trayFocus(id: string, at: number) {
  act(() => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: { sessionId: id, at } })))
}

it.each([
  { width: 390, night: false }, { width: 390, night: true },
  { width: 1280, night: false }, { width: 1280, night: true },
])('keeps the reader on the same message through updates and tray navigation at $width px (night=$night)', ({ width, night }) => {
  vi.stubGlobal('innerWidth', width)
  localStorage.setItem('dsh-monitor-theme', night ? 'night' : 'day')
  standaloneSheet = document.createElement('style')
  standaloneSheet.textContent = readFileSync('src/renderer/standalone.css', 'utf8')
  document.head.append(standaloneSheet)
  const sessions = [session(0), session(1)]
  const initial = conversation('s0', 20)
  const view = mount({ running: 0, sessions, conversations: { [initial.sessionId]: initial } })
  const shell = view.container.querySelector('[data-monitor]')!
  expect(shell.getAttribute('data-theme')).toBe(night ? 'night' : null)
  const settings = view.getByRole('button', { name: zh['rail.settings'] }) as HTMLButtonElement
  expect(settings.type).toBe('button')
  expect(settings.disabled).toBe(false)
  expect(settings.tabIndex).toBe(0)
  settings.focus()
  expect(document.activeElement).toBe(settings)
  expect(fireEvent.keyDown(settings, { key: 'Enter' })).toBe(true)
  // jsdom omits Enter's native activation click; keyboard clicks carry detail zero.
  fireEvent.click(settings, { detail: 0 })
  expect(view.getByRole('heading', { name: zh['rail.settings'] })).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: zh['monitor.overview'] }))

  const log = view.getByRole('log')
  // jsdom has no layout. Model taller wrapped rows in the narrow window, including a partially visible row.
  const rowHeight = width === 390 ? 96 : 48
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const row = this.parentElement === log
    const top = row ? [...log.children].indexOf(this) * rowHeight - log.scrollTop : 0
    return new DOMRect(0, top, width, row ? rowHeight : 320)
  })
  const viewHeight = 320
  vi.spyOn(log, 'scrollHeight', 'get').mockImplementation(() => log.children.length * rowHeight)
  vi.spyOn(log, 'clientHeight', 'get').mockImplementation(() => viewHeight)
  const newest = () => log.firstElementChild?.getAttribute('data-stream-id')?.split('#').at(-1)
  const rowTop = (id: string) => log.querySelector(`[data-stream-id="${id}"]`)!.getBoundingClientRect().top
  const topRow = () => [...log.children].find(row => row.getBoundingClientRect().bottom > 0)!.getAttribute('data-stream-id')!
  const update = (body: MonitorConversation) => view.publish({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  expect(newest()).toBe('s0-19')
  // The note that older history is not shown closes the list, under the oldest row.
  expect(log.lastElementChild?.textContent).toBe(zh['monitor.chatLimited'])
  update(conversation('s0', 20, 1))
  expect(newest()).toBe('s0-20')
  expect(log.scrollTop).toBe(0)
  expect(view.queryByRole('button', { name: '回到最新 ↑' })).toBeNull()

  // Even a small scroll down from the newest row pauses following. The row being read stays where it was.
  log.scrollTop = 12
  fireEvent.scroll(log)
  const reading = topRow()
  const readingTop = rowTop(reading)
  update(conversation('s0', 20, 2))
  expect(newest()).toBe('s0-21')
  expect(rowTop(reading)).toBe(readingTop)
  expect(log.scrollTop).toBe(12 + rowHeight)
  expect(view.getByRole('button', { name: '新内容 · 1 条 ↑' })).toBeTruthy()

  log.scrollTop = rowHeight * 6 + 12
  fireEvent.scroll(log)
  expect(rowTop('s0#s0-15')).toBe(-12)
  trayFocus('s1', 11)
  expect(log.textContent).toContain(zh['monitor.chatLoading'])
  const focusedScroll = vi.fn(function (this: Element) {
    log.scrollTop += this.getBoundingClientRect().top
  })
  const second = conversation('s1', 20)
  // jsdom does not implement native scrollIntoView.
  const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: focusedScroll })
  try {
    update(second)
    const target = log.querySelector('[data-focus-message="true"]')!
    expect(target.getBoundingClientRect().top).toBe(0)
    const highlighted = Array.from(log.querySelectorAll('[data-focus-message="true"]'), node => node.textContent)
    expect(highlighted.join(' ')).toContain('消息 s1 10')
    update(conversation('s1', 20, 1))
    expect(target.getBoundingClientRect().top).toBe(0)
    expect(focusedScroll).toHaveBeenCalledTimes(1)
    fireEvent.click(view.getByRole('button', { name: zh['monitor.returnToOrigin'] }))
    update(conversation('s0', 20, 3))
    expect(rowTop('s0#s0-15')).toBe(-12)
    update(conversation('s0', 20, 4))
    expect(rowTop('s0#s0-15')).toBe(-12)
    // The paused session keeps the earlier arrival, the one while away, and the one after return.
    fireEvent.click(view.getByRole('button', { name: '新内容 · 3 条 ↑' }))
    expect(log.scrollTop).toBe(0)
    update(conversation('s0', 20, 5))
    expect(log.scrollTop).toBe(0)
    expect(newest()).toBe('s0-24')
  } finally {
    if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
})

it.each(['settings', 'sources', 'detail'] as const)('returns to %s after following a tray item', (page) => {
  const file = { path: 'result.txt', name: 'result.txt', content: 'result', fresh: false, action: 'write' as const, at: 10 }
  const sessions = [{ ...session(0), files: [file] }, session(1)]
  const view = mount({ running: 0, sessions, conversations: { ['s0']: conversation('s0', 20) } })
  if (page === 'settings' || page === 'sources') {
    fireEvent.click(view.getByRole('button', { name: zh[page === 'settings' ? 'rail.settings' : 'monitor.sources'] }))
  } else {
    if (page === 'detail') {
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'result.txt' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
      expect(view.getByRole('tab', { name: zh['monitor.outputPane'], selected: true })).toBeTruthy()
      fireEvent.click(view.getByRole('tab', { name: zh['monitor.input'] }))
    }
  }
  trayFocus('s1', 11)
  view.publish({ running: 0, sessions, conversations: { ['s1']: conversation('s1', 20) } })
  expect(view.getByRole('log').querySelector('[data-focus-message="true"]')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: zh['monitor.returnToOrigin'] }))
  expect(view.container.querySelector(`[data-monitor-region="${page}"]`)).toBeTruthy()
  if (page === 'detail') expect(view.getByRole('tab', { name: zh['monitor.input'], selected: true })).toBeTruthy()
})

it('leaves tray event focus on the overview when the All source filter is clicked', () => {
  const sessions = [session(0), session(1)]
  const view = mount({ running: 0, sessions, conversations: { ['s0']: conversation('s0', 20) } })
  fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
  trayFocus('s1', 11)
  view.publish({ running: 0, sessions, conversations: { ['s1']: conversation('s1', 20) } })
  expect(view.getByRole('button', { name: zh['monitor.returnToOrigin'] })).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
  expect(view.getByRole('button', { name: zh['monitor.all'], pressed: true })).toBeTruthy()
  expect(view.getByRole('log').querySelector('[data-focus-message="true"]')).toBeNull()
})

it('shows the cached body and a quiet stale notice only for the selected failed read', () => {
  const sessions = [session(0), session(1)]
  const body = conversation('s0', 10)
  const snapshot = { running: 0, sessions, conversations: { [body.sessionId]: body } }
  const stale: MonitorConversation = { ...body, error: true }
  const view = mount(snapshot)
  const log = view.getByRole('log')
  const row = log.firstElementChild
  view.publish({ ...snapshot, conversations: { [stale.sessionId]: stale } })
  const note = view.getByRole('status')
  expect(note.textContent).toBe('暂时读不到最新内容，显示的是上次结果')
  expect(note.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(log.querySelectorAll('[data-stream-id]')).toHaveLength(10)
  expect(log.firstElementChild).toBe(row)
  expect(within(log).getByText('消息 s0 9')).toBeTruthy()
  expect(view.queryByText(zh['monitor.chatError'])).toBeNull()
  view.publish(snapshot)
  expect(view.queryByRole('status')).toBeNull()
  expect(log.firstElementChild).toBe(row)
})

it.each([
  ['https://example.test/' + 'x'.repeat(120), 'https://example.test/' + 'x'.repeat(120), 'example.test', 600],
  ['www.example.test.invalid/a', 'http://www.example.test.invalid/a', 'www.example.test.invalid', 630],
  ['[查看文档][doc]' + ' '.repeat(100) + '\n\n[doc]: https://example.test/docs', 'https://example.test/docs', '查看文档', 635],
])('keeps the destination from the full Markdown at the preview boundary: %s', (source, url, label, padding) => {
  const open = vi.fn()
  const snapshot: MonitorSnapshot = { running: 0, sessions: [session(0)], conversations: { s0: {
    sessionId: 's0', limited: false, messages: [{ id: 'a', role: 'assistant', at: 1,
      text: '前'.repeat(Number(padding)) + ' ' + source + '\n' + '后文'.repeat(200) }, { id: 'new', role: 'assistant', at: 2, text: '下一条' }],
  } } }
  const view = render(<MarkdownDelegateProvider openExternalLink={open}><WorkbenchShell t={t} useMonitor={select => select(snapshot)}
    useActivity={select => select(activity)} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} /></MarkdownDelegateProvider>)
  expect(within(view.getByRole('log')).getByRole('button', { name: zh['monitor.expandQuestion'] })).toBeTruthy()
  const link = within(view.getByRole('log')).getByRole('link', { name: String(label) })
  expect(link.title).toBe(url)
  fireEvent.click(link)
  expect(open).toHaveBeenCalledWith(url)
})

it('完整显示最新回复，只在展开工具记录时挂载其预览', () => {
  const text = 'x'.repeat(228_339)
  const calls = Array.from({ length: 120 }, (_, i) => ({
    id: String(i), callId: String(i), role: 'tool' as const, kind: 'call' as const, toolName: 'exec', text, at: i,
  }))
  const view = mount({ running: 0, sessions: [session(0)], conversations: { ['s0']: { sessionId: 's0', limited: false,
    messages: [...calls, { id: 'answer', role: 'assistant', text, at: 121 }] } } })
  const log = view.getByRole('log')
  expect(log.querySelector('article p')?.textContent).toBe(text)
  expect(within(log).queryByText(zh['monitor.chatTruncated'])).toBeNull()
  expect(log.querySelectorAll('pre')).toHaveLength(0)
  const group = log.querySelector('details')!
  fireEvent.click(group.querySelector('summary')!)
  const toggle = group.querySelector('details')!.querySelector('summary')!
  fireEvent.click(toggle)
  expect(log.querySelectorAll('pre')).toHaveLength(1)
  expect(log.querySelector('pre code')?.textContent).toHaveLength(4000)
  expect(log.querySelector('pre code')?.childElementCount).toBe(0)
  expect(within(log).getAllByText(zh['monitor.chatTruncated'])).toHaveLength(1)
  fireEvent.click(toggle)
  expect(log.querySelectorAll('pre')).toHaveLength(0)
  const item = toggle.closest('details')!
  item.open = true
  fireEvent(item, new Event('toggle'))
  expect(log.querySelectorAll('pre')).toHaveLength(1)
  item.open = false
  fireEvent(item, new Event('toggle'))
  expect(log.querySelectorAll('pre')).toHaveLength(0)
})

it('keeps the event heading outside the scrolling, expandable list', () => {
  const first = session(0)
  const steps = Array.from({ length: 20 }, (_, i) => ({ ...first.steps[0]!, id: String(i), at: i + 1 }))
  const view = mount({ running: 0, sessions: [{ ...first, steps }] })
  const card = view.container.querySelector('[data-monitor-region="events"]')!
  const header = within(card as HTMLElement).getByText(zh['monitor.events']).parentElement!
  const timeline = card.querySelector('ol')!
  expect(header.parentElement).toBe(card)
  expect(timeline.parentElement).toBe(card)
  expect(timeline.children).toHaveLength(1)
  expect(timeline.querySelectorAll('details button')).toHaveLength(0)
  const details = timeline.querySelector('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
  expect(timeline.querySelectorAll('details button')).toHaveLength(20)
  details.open = false
  fireEvent(details, new Event('toggle'))
  expect(timeline.querySelectorAll('details button')).toHaveLength(0)
  fireEvent.click(timeline.querySelector('details summary')!)
  expect(timeline.querySelectorAll('details button')).toHaveLength(20)
  view.publish({ running: 0, sessions: [{ ...first, steps: [...steps.slice(1), { ...steps[0]!, id: 'new', at: 21 }] }] })
  expect(timeline.querySelector('details')?.open).toBe(true)
  expect(timeline.querySelector('details button')?.getAttribute('data-workbench-trace')).toBe('s0:new')
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  expect(sheet).toMatch(/\.eventCard\s*\{[^}]*flex-direction: column;[^}]*overflow: hidden;/u)
  expect(sheet).toMatch(/\.eventCard > \.cardHead\s*\{[^}]*flex: none;/u)
  expect(sheet).toMatch(/\.eventList\s*\{[^}]*overflow-y: auto;/u)
})

it('reopens a collapsed tool on each search navigation to the same result', () => {
  const messages = [{ id: 'tool', callId: 'job', role: 'tool' as const, kind: 'result' as const, text: 'search-result', at: 1 }]
  const view = mount({ running: 0, sessions: [session(0)],
    conversations: { ['s0']: { sessionId: 's0', messages, limited: false } } })
  const focus = () => {
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'search-result' } })
    fireEvent.click(view.getByRole('button', { name: /工具记录 · search-result/u }))
  }
  focus()
  const item = view.container.querySelector<HTMLDetailsElement>('details[data-focus-message="true"]')!
  const group = item.parentElement!.closest('details')!
  expect(item.querySelector('code')?.textContent).toBe('search-result')
  fireEvent.click(item.querySelector('summary')!)
  fireEvent.click(group.querySelector('summary')!)
  expect(group.open).toBe(false)
  expect(item.querySelector('code')).toBeNull()
  focus()
  expect(group.open).toBe(true)
  expect(item.open).toBe(true)
  expect(item.querySelector('code')?.textContent).toBe('search-result')
})

it('places the limited-history note under the oldest tool group, in separate rows of the same scroll container', () => {
  const view = mount({ running: 0, sessions: [session(0)], conversations: { s0: {
    sessionId: 's0', limited: true, messages: [{ id: 'tool', role: 'tool', kind: 'call', callId: 'x', at: 10, text: 'pwd' }],
  } } })
  const note = within(view.getByRole('log')).getByText(zh['monitor.chatLimited'])
  expect(note.previousElementSibling?.tagName).toBe('DETAILS')
  expect(note.nextElementSibling).toBeNull()
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  expect(sheet).toMatch(/\.chatViewport > \.chatEnd\s*\{[^}]*position: static;[^}]*margin: 8px 0;/u)
})
