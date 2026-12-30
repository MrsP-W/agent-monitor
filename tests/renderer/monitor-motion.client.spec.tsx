// @vitest-environment jsdom
/** Conversation motion, newest first: arrivals unroll at the top under a reader who is there, a reader further down keeps their row, and a running tool shows its step above everything. */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import * as stream from '../../src/renderer/workbench/monitor/stream.ts'
import { followStep, REVEAL_MAX_MS, REVEAL_MIN_MS, revealDuration, revealHeights } from '../../src/renderer/workbench/monitor/reveal.ts'
import type { AutoloopBridge, MonitorConversation, MonitorMessage, MonitorSession, MonitorSnapshot, MonitorStep } from '../../src/renderer/workbench/monitor/model.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
const activity = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const ROW = 40
const VIEW = 100

function session(id: string, extra: Partial<MonitorSession> = {}): MonitorSession {
  return { id, agent: 'claude', surface: 'cli', status: 'done', title: `会话 ${id}`, cwd: '', startedAt: 1, prompt: '', files: [], steps: [], ...extra }
}

function message(id: string, index: number, extra: Partial<MonitorMessage> = {}): MonitorMessage {
  return { id: `${id}-${index}`, at: index + 1, text: `消息 ${id} ${index}`, role: index % 2 ? 'assistant' : 'user', ...extra }
}

function conversation(id: string, count: number): MonitorConversation {
  return { sessionId: id, limited: false, messages: Array.from({ length: count }, (_, index) => message(id, index)) }
}

/** The same window with `count` newer messages. Earlier messages keep their identity, as the reader does. */
function grown(body: MonitorConversation, count: number): MonitorConversation {
  const from = body.messages.length
  return { ...body, messages: [...body.messages, ...Array.from({ length: count }, (_, index) => message(body.sessionId, from + index))] }
}

/** Height of one stream row as the motion left it: hidden while it waits, the height set while it unrolls, whole otherwise. */
function rowHeight(row: Element): number {
  if (!row.hasAttribute('data-stream-enter') || !(row instanceof HTMLElement)) return ROW
  if (row.dataset.streamEnter === 'wait') return 0
  return row.style.height ? parseFloat(row.style.height) : ROW
}

/** Height of the whole stream. Only rows the motion holds differ from ROW, and those are among the newest, which come first. */
function streamHeight(log: Element): number {
  let height = log.children.length * ROW
  let row = log.firstElementChild
  for (let seen = 0; row && seen < 24; seen++, row = row.nextElementSibling) height -= ROW - rowHeight(row)
  return height
}

/** Where a row starts inside the stream, above any scrolling. */
function rowOffset(row: Element): number {
  let offset = 0
  for (let above = row.previousElementSibling; above; above = above.previousElementSibling) offset += rowHeight(above)
  return offset
}

/** Animation frames, run by hand. */
function frames() {
  let now = 1000
  let next = 0
  const pending = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { pending.set(++next, callback); return next })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { pending.delete(id) })
  const frame = () => act(() => {
    const due = [...pending.values()]
    pending.clear()
    for (const callback of due) callback(now)
  })
  return {
    frame,
    /** Run frames 16 ms apart until `ms` have passed. */
    advance: (ms: number) => { for (const end = now + ms; now < end;) { now = Math.min(end, now + 16); frame() } },
    /** One frame that comes `ms` after the last. */
    late: (ms: number) => { now += ms; frame() },
    waiting: () => pending.size,
  }
}

function mount(snapshot: MonitorSnapshot, text = t, autoloopBridge?: AutoloopBridge) {
  const shell = (value: MonitorSnapshot) => <WorkbenchShell t={text} autoloopBridge={autoloopBridge} useMonitor={select => select(value)}
    useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
  // jsdom has no layout. Every row is ROW tall in a log VIEW tall, stacked from the top, so a row has a real place on screen.
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.getAttribute('role') === 'log' ? streamHeight(this) : 0
  })
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.getAttribute('role') === 'log' ? VIEW : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.streamId === undefined ? 0 : rowHeight(this)
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.getAttribute('role') === 'log') return new DOMRect(0, 0, 200, VIEW)
    const log = this.parentElement
    return log?.getAttribute('role') === 'log' ? new DOMRect(0, rowOffset(this) - log.scrollTop, 200, rowHeight(this)) : new DOMRect()
  })
  const clock = frames()
  const view = render(shell(snapshot))
  const log = view.getByRole('log', { name: zh['monitor.chat'] })
  const end = () => Math.max(0, log.scrollHeight - VIEW)
  // A browser never leaves the view past the end of its content.
  let top = log.scrollTop
  Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => Math.min(top, end()), set: (value: number) => { top = Math.max(0, value) } })
  return {
    ...view, log, end, ...clock,
    publish: (value: MonitorSnapshot) => view.rerender(shell(value)),
    /** Rows still unrolling: `wait` before their turn, then the height shown so far. */
    entering: () => Array.from(log.querySelectorAll<HTMLElement>('[data-stream-enter]'), node => [node.dataset.streamId?.split('#').at(-1), node.dataset.streamEnter || node.style.height]),
    /** The return button, a direct child of the panel. A role query over thousands of rows is slow in jsdom. */
    latest: () => view.container.querySelector('[data-monitor-region="conversation"] > button:not([aria-hidden])')?.textContent,
    /** Stream ids from the top of the log down. */
    order: () => Array.from(log.children, row => row.getAttribute('data-stream-id')?.split('#').at(-1)),
    /** The first row the reader can see, and where it sits in the view. */
    reading: () => {
      const row = Array.from(log.children).find(item => item.getBoundingClientRect().bottom > 0)!
      return { row, top: () => row.getBoundingClientRect().top }
    },
  }
}

/** The system motion setting. Without it the shell assumes reduced motion. */
function motion(reduced: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('no-preference') !== reduced, addEventListener() {}, removeEventListener() {} }))
  // jsdom 没有 animate；播的内容由 scripts/motion-probe 在真浏览器里量。
  Element.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  localStorage.setItem('dsh-monitor-side-view', 'events')
})

it('sizes the unrolling to the content: quick for a line, capped for a long reply, one entry after another', () => {
  expect(revealDuration(20)).toBe(REVEAL_MIN_MS)
  expect(revealDuration(200)).toBeGreaterThan(REVEAL_MIN_MS)
  expect(revealDuration(200)).toBeLessThan(REVEAL_MAX_MS)
  expect(revealDuration(5000)).toBe(REVEAL_MAX_MS)
  expect(revealHeights([40, 40, 40], 0)).toEqual([0, 0, 0])
  expect(revealHeights([40, 40, 40], 1)).toEqual([40, 40, 40])
  const [first, second, third] = revealHeights([40, 40, 40], 0.5)
  expect(first).toBe(40)
  expect(second).toBeGreaterThan(0)
  expect(second).toBeLessThan(40)
  expect(third).toBe(0)
  // The view closes most of a long gap at once, the rest gently, and always arrives.
  expect(followStep(400, 16)).toBeGreaterThan(40)
  expect(followStep(400, 16)).toBeLessThan(400)
  expect(followStep(3, 0)).toBe(1)
  expect(followStep(0.4, 16)).toBe(0.4)
})

it('shows the newest entry first and unrolls only what arrives under a reader at the top; a first open and a switched session show whole', () => {
  motion(false)
  const sessions = [session('a'), session('b', { agent: 'codex' })]
  const first = conversation('a', 6)
  const view = mount({ running: 0, sessions, conversations: { [first.sessionId]: first } })
  expect(view.order()).toEqual(['a-5', 'a-4', 'a-3', 'a-2', 'a-1', 'a-0'])
  expect(view.log.scrollTop).toBe(0)
  expect(view.entering()).toEqual([])
  expect(view.waiting()).toBe(0)
  const shown = Array.from(view.log.children)

  // Three entries arrive together at the top. They start hidden, so nothing moves, then unroll oldest first.
  const more = grown(first, 3)
  view.publish({ running: 0, sessions, conversations: { [more.sessionId]: more } })
  expect(view.order().slice(0, 4)).toEqual(['a-8', 'a-7', 'a-6', 'a-5'])
  expect(view.entering()).toEqual([['a-8', 'wait'], ['a-7', 'wait'], ['a-6', 'wait']])
  expect(view.log.scrollTop).toBe(0)
  // The rows already on screen are the same nodes, untouched.
  expect(Array.from(view.log.children).slice(3)).toEqual(shown)
  expect(shown.every(row => !row.hasAttribute('data-stream-enter') && !(row as HTMLElement).style.height)).toBe(true)
  view.frame()
  const duration = revealDuration(3 * ROW)
  // Every frame shows a little more, and the view stays at the top, where the newest entry is.
  let height = view.log.scrollHeight
  for (let passed = 0; passed < duration / 3; passed += 16) {
    view.advance(16)
    expect(view.log.scrollHeight).toBeGreaterThan(height)
    height = view.log.scrollHeight
    expect(view.log.scrollTop).toBe(0)
  }
  expect(view.entering()).toEqual([['a-8', 'wait'], ['a-7', expect.stringMatching(/px$/u)]])
  view.advance(duration)
  expect(view.entering()).toEqual([])
  expect(view.log.scrollTop).toBe(0)
  expect(view.log.firstElementChild!.getBoundingClientRect().top).toBe(0)
  expect(view.latest()).toBeUndefined()
  expect(view.waiting()).toBe(0)

  // An unrelated publish does not bring the motion back; the next arrival unrolls on its own.
  view.publish({ running: 0, sessions, conversations: { [more.sessionId]: more } })
  expect(view.entering()).toEqual([])
  view.publish({ running: 0, sessions, conversations: { [more.sessionId]: grown(more, 1) } })
  expect(view.entering()).toEqual([['a-9', 'wait']])

  // Switching sessions ends it and shows the other stream whole, also after it loads late and on the way back.
  fireEvent.click(within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: 'Codex' }))
  expect(view.entering()).toEqual([])
  const second = conversation('b', 4)
  view.publish({ running: 0, sessions, conversations: { [second.sessionId]: second } })
  expect(view.order()).toEqual(['b-3', 'b-2', 'b-1', 'b-0'])
  expect(view.entering()).toEqual([])
  fireEvent.click(within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: 'Claude Code' }))
  view.publish({ running: 0, sessions, conversations: { [more.sessionId]: grown(more, 2) } })
  expect(view.log.firstElementChild?.textContent).toContain('消息 a 10')
  expect(view.entering()).toEqual([])

  // A whole replacement of the stream is not an arrival.
  view.publish({ running: 0, sessions, conversations: { [first.sessionId]: { ...first, messages: first.messages.map(item => ({ ...item, id: `again-${item.id}` })) } } })
  expect(view.entering()).toEqual([])
})

it('keeps the row being read in place and counts arrivals while the reader is further down, then returns to the top frame by frame', () => {
  motion(false)
  const sessions = [session('a')]
  let body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  const arrive = (count: number) => { body = grown(body, count); view.publish({ running: 0, sessions, conversations: { [body.sessionId]: body } }) }
  expect(view.log.scrollTop).toBe(0)

  // Scrolled down into older entries: nothing unrolls, the row being read does not move, and the button counts the arrivals.
  view.log.scrollTop = 90
  fireEvent.scroll(view.log)
  expect(view.latest()).toBe('回到最新 ↑')
  const read = view.reading()
  expect(read.row.getAttribute('data-stream-id')).toBe('a#a-7')
  expect(read.top()).toBe(-10)
  arrive(2)
  expect(view.entering()).toEqual([])
  expect(view.order().slice(0, 3)).toEqual(['a-11', 'a-10', 'a-9'])
  expect(read.top()).toBe(-10)
  expect(view.log.scrollTop).toBe(90 + 2 * ROW)
  expect(view.latest()).toBe('新内容 · 2 条 ↑')
  arrive(1)
  expect(view.latest()).toBe('新内容 · 3 条 ↑')
  view.advance(200)
  expect(view.waiting()).toBe(0)
  expect(read.top()).toBe(-10)

  // The return moves a part of the way each frame. Interrupted before the newest message, later arrivals still count.
  const from = view.log.scrollTop
  fireEvent.click(view.getByRole('button', { name: '新内容 · 3 条 ↑' }))
  view.advance(48)
  const part = view.log.scrollTop
  expect(part).toBeLessThan(from)
  expect(part).toBeGreaterThan(0)
  expect(view.latest()).toBe('新内容 · 3 条 ↑')
  fireEvent.wheel(view.log, { deltaY: 40 })
  view.advance(200)
  expect(view.log.scrollTop).toBe(part)
  const held = view.reading()
  const heldTop = held.top()
  arrive(1)
  expect(view.latest()).toBe('新内容 · 4 条 ↑')
  expect(view.entering()).toEqual([])
  expect(held.top()).toBe(heldTop)

  // Only arriving at the top clears the count.
  fireEvent.click(view.getByRole('button', { name: '新内容 · 4 条 ↑' }))
  expect(view.latest()).toBe('新内容 · 4 条 ↑')
  let last = view.log.scrollTop
  for (let passed = 0; passed < 2000 && view.waiting(); passed += 16) {
    view.advance(16)
    expect(view.log.scrollTop).toBeLessThan(last)
    last = view.log.scrollTop
  }
  expect(view.log.scrollTop).toBe(0)
  expect(view.order()[0]).toBe('a-13')
  expect(view.latest()).toBeUndefined()

  // Scrolling back up by hand clears the count as well.
  view.log.scrollTop = 80
  fireEvent.scroll(view.log)
  arrive(1)
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
  view.log.scrollTop = 0
  fireEvent.scroll(view.log)
  expect(view.latest()).toBeUndefined()
  view.log.scrollTop = 80
  fireEvent.scroll(view.log)
  expect(view.latest()).toBe('回到最新 ↑')
})

it('shows a burst over eight rows at the top without unrolling it and counts the entire next burst while away', () => {
  motion(false)
  const sessions = [session('a')]
  let body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  const arrive = (n: number) => { body = grown(body, n); view.publish({ running: 0, sessions, conversations: { [body.sessionId]: body } }) }
  arrive(12)
  expect(view.entering()).toEqual([])
  // The reader at the top sees the newest of the burst at once. No frame is needed.
  expect(view.log.scrollTop).toBe(0)
  expect(view.order()[0]).toBe('a-21')
  expect(view.waiting()).toBe(0)
  expect(view.latest()).toBeUndefined()
  view.log.scrollTop = 200
  fireEvent.scroll(view.log)
  const read = view.reading()
  arrive(9)
  expect(view.latest()).toBe('新内容 · 9 条 ↑')
  expect(read.top()).toBe(0)
  expect(view.log.scrollTop).toBe(200 + 9 * ROW)
  expect(view.entering()).toEqual([])
  expect(view.waiting()).toBe(0)
})

it('迟到回执更新无所属消息的工具组时，未读数只计新回复', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 2)
  const call = message('call', 0, { at: 0, role: 'tool', kind: 'call', callId: 'c' })
  const messages = [call, ...body.messages]
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages } } })
  expect(view.order()).toEqual(['a-1', 'a-0', 'call-0'])
  view.log.scrollTop = 20
  fireEvent.scroll(view.log)
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages: [...messages,
    message('a', 2, { role: 'assistant', at: 4 }), message('a', 3, { role: 'assistant', at: 3 }),
    message('result', 0, { at: 5, role: 'tool', kind: 'result', callId: 'c' })] } } })
  // 调用之前没有可见消息，整组按回执时间独立排列。
  expect(view.order()).toEqual(['call-0', 'a-2', 'a-3', 'a-1', 'a-0'])
  expect(view.latest()).toBe('新内容 · 2 条 ↑')
})

it('独立工具组收到迟到回执后复用原节点，新回复从旧到新展开', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 2)
  const call = message('call', 0, { at: 0, role: 'tool', kind: 'call', callId: 'c' })
  const messages = [call, ...body.messages]
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages } } })
  const group = view.log.querySelector('[data-stream-id="a#' + call.id + '"]')
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages: [...messages,
    message('a', 2, { role: 'assistant', at: 4 }), message('a', 3, { role: 'assistant', at: 3 }),
    message('result', 0, { at: 5, role: 'tool', kind: 'result', callId: 'c' })] } } })
  expect(view.entering()).toEqual([['a-2', 'wait'], ['a-3', 'wait']])
  expect(view.log.firstElementChild).toBe(group)
  view.frame()
  view.advance(48)
  expect(view.entering()).toEqual([['a-2', 'wait'], ['a-3', expect.stringMatching(/px$/u)]])
})

it('counts three unseen calls when one poll adds a single new tool group', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.log.scrollTop = 120
  fireEvent.scroll(view.log)
  const calls = ['first', 'second', 'third'].map((callId, i) => message('tool', i, { role: 'tool', kind: 'call', callId }))
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages: [...body.messages, ...calls] } } })
  expect(view.log.children).toHaveLength(body.messages.length + 1)
  expect(view.entering()).toEqual([])
  expect(view.latest()).toBe('新内容 · 3 条 ↑')
})

it('updates a tool group in place when a call joins it, and unrolls a new group as one line', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const call = (index: number) => message('tool', index, { at: 100 + index, role: 'tool', kind: 'call', callId: `c${index}` })
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  const show = (...calls: MonitorMessage[]) => view.publish({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages: [...body.messages, ...calls] } } })
  show(call(0))
  expect(view.entering()).toEqual([['tool-0', 'wait']])
  view.frame()
  view.advance(revealDuration(ROW))
  expect(view.entering()).toEqual([])
  const group = view.log.children[1]!
  expect(view.order().slice(0, 2)).toEqual(['a-9', 'tool-0'])
  expect(group.querySelector('summary')?.textContent).toContain('执行了 1 步')
  // A second call changes the count where it stands: the same node, no new motion.
  show(call(0), call(1))
  expect(view.log.children[1]).toBe(group)
  expect(group.querySelector('summary')?.textContent).toContain('执行了 2 步')
  expect(view.entering()).toEqual([])
  expect(view.waiting()).toBe(0)
})

it('adds one unseen item for a new call inside the rendered tool group', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const first = message('tool', 0, { role: 'tool', kind: 'call', callId: 'first' })
  const messages = [...body.messages, first]
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages } } })
  view.log.scrollTop = 120
  fireEvent.scroll(view.log)
  const second = { ...first, id: 'tool-1', callId: 'second' }
  const show = (...calls: MonitorMessage[]) => view.publish({ running: 0, sessions, conversations: { [body.sessionId]: { ...body, messages: [...messages, ...calls] } } })
  show(second)
  expect(view.log.children).toHaveLength(messages.length)
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
  expect(view.entering()).toEqual([])
  show(second, { ...second, id: 'tool-2' })
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
})

it('shows the batch still unrolling whole as soon as newer content arrives, then unrolls the newer one', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  const show = (conversation: MonitorConversation) => view.publish({ running: 0, sessions, conversations: { [conversation.sessionId]: conversation } })
  show(grown(body, 2))
  view.frame()
  view.advance(96)
  expect(view.entering()).toEqual([['a-11', 'wait'], ['a-10', expect.stringMatching(/px$/u)]])

  show(grown(body, 3))
  expect(view.entering()).toEqual([['a-12', 'wait']])
  for (const id of ['a-10', 'a-11']) expect(view.log.querySelector<HTMLElement>(`[data-stream-id="a#${id}"]`)!.style.height).toBe('')
  // The rest of the earlier batch is on screen at once, and the view stays at the top while the newer one unrolls.
  expect(view.log.scrollTop).toBe(0)
  for (let passed = 0; passed < 2000 && view.waiting(); passed += 16) {
    view.advance(16)
    expect(view.log.scrollTop).toBe(0)
  }
  expect(view.entering()).toEqual([])
  expect(view.order()[0]).toBe('a-12')
  expect(view.latest()).toBeUndefined()

  // A row that leaves the stream while it unrolls is dropped, and coming back as history it shows whole.
  show(grown(body, 4))
  expect(view.entering()).toEqual([['a-13', 'wait']])
  show({ ...body, messages: grown(body, 3).messages })
  view.advance(REVEAL_MAX_MS)
  show(grown(body, 4))
  expect(view.entering()).toEqual([['a-13', 'wait']])
})

it('keeps a return under way heading for the top across a new batch and a click in the text', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 30)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.log.scrollTop = 800
  fireEvent.scroll(view.log)
  fireEvent.click(view.getByRole('button', { name: '回到最新 ↑' }))
  view.advance(32)
  const paragraph = view.log.querySelector('p')!
  fireEvent.pointerDown(paragraph)
  fireEvent.click(paragraph)
  fireEvent.keyDown(paragraph, { key: 'Shift' })
  fireEvent.touchStart(paragraph)
  fireEvent.scroll(view.log)
  // More arrives at the top: the return carries on to it from where it is.
  const at = view.log.scrollTop
  expect(at).toBeLessThan(800)
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 3) } })
  expect(view.log.scrollTop).toBe(at)
  let last = at
  for (let passed = 0; passed < 2000 && view.waiting(); passed += 16) {
    view.advance(16)
    expect(view.log.scrollTop).toBeLessThan(last)
    last = view.log.scrollTop
  }
  expect(view.log.scrollTop).toBe(0)
  expect(view.order()[0]).toBe('a-32')
  expect(view.latest()).toBeUndefined()
  view.log.scrollTop = 400
  fireEvent.scroll(view.log)
  expect(view.latest()).toBe('回到最新 ↑')
})

it('keeps following when a record is opened at the top, and stops once the reader scrolls down into it', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 2) } })
  view.frame()
  view.advance(REVEAL_MAX_MS)
  expect(view.log.scrollTop).toBe(0)
  expect(view.latest()).toBeUndefined()
  // An opened record grows downward. The reader is still at the top, so the next arrival is shown there.
  fireEvent(view.log.firstElementChild!, new Event('toggle'))
  expect(view.latest()).toBeUndefined()
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 3) } })
  expect(view.entering()).toEqual([['a-12', 'wait']])
  view.frame()
  view.advance(REVEAL_MAX_MS)
  // Reading further down, arrivals are counted, not followed.
  view.log.scrollTop = 60
  fireEvent.scroll(view.log)
  expect(view.latest()).toBe('回到最新 ↑')
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 4) } })
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
  expect(view.entering()).toEqual([])
})

it.each(['wheel', 'touch', 'scrollbar', 'keyboard'])('stops the return and saves the reading position on %s input', input => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 30)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.log.scrollTop = 800
  fireEvent.scroll(view.log)
  fireEvent.click(view.getByRole('button', { name: '回到最新 ↑' }))
  view.advance(32)
  const at = view.log.scrollTop
  expect(at).toBeLessThan(800)
  expect(at).toBeGreaterThan(0)
  if (input === 'wheel') fireEvent.wheel(view.log, { deltaY: 40 })
  if (input === 'touch') fireEvent.touchMove(view.log)
  if (input === 'keyboard') fireEvent.keyDown(view.log, { key: 'PageDown' })
  if (input === 'scrollbar') {
    Object.defineProperty(view.log, 'clientWidth', { value: 180 })
    fireEvent.pointerDown(view.log, { button: 0, clientX: 190 })
  }
  view.advance(200)
  expect(view.waiting()).toBe(0)
  expect(view.log.scrollTop).toBe(at)
  expect(view.latest()).toBe('回到最新 ↑')
  const read = view.reading()
  const top = read.top()
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 1) } })
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
  expect(read.top()).toBe(top)
  expect(view.log.scrollTop).toBe(at + ROW)
})

it('resumes after a stalled frame from where it stopped, without leaping ahead', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 8) } })
  view.frame()
  view.advance(48)
  const at = view.log.scrollHeight
  // One frame arrives 300 ms late. It shows no more than a slow frame would, and the rest still unrolls.
  view.advance(16)
  const pace = view.log.scrollHeight - at
  view.late(300)
  expect(view.log.scrollHeight - at - pace).toBeGreaterThan(0)
  expect(view.log.scrollHeight - at - pace).toBeLessThan(pace * 4)
  expect(view.entering().length).toBeGreaterThan(1)
  expect(view.log.scrollTop).toBe(0)
  // Where frames come seconds apart, the unrolling still ends on time.
  view.late(REVEAL_MAX_MS)
  expect(view.entering()).toEqual([])
  expect(view.log.scrollTop).toBe(0)
})

it('ends the unrolling on time at four frames a second: each frame moves no more than a slow one, the last shows the rest whole', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 8) } })
  const duration = revealDuration(8 * ROW)
  const whole = 18 * ROW
  view.frame()
  let height = view.log.scrollHeight
  let passed = 0
  for (; passed + 250 < duration; passed += 250) {
    view.late(250)
    // 50 ms of motion at most, however late the frame.
    expect(view.log.scrollHeight - height).toBeGreaterThan(0)
    expect(view.log.scrollHeight - height).toBeLessThan(8 * ROW * 0.15)
    height = view.log.scrollHeight
    expect(view.entering().length).toBeGreaterThan(0)
    expect(view.log.scrollTop).toBe(0)
  }
  expect(height).toBeLessThan(whole - 4 * ROW)
  // The time it was given has passed: everything is shown, not six seconds from now.
  view.late(250)
  expect(passed + 250).toBeGreaterThanOrEqual(duration)
  expect(view.entering()).toEqual([])
  expect(view.log.scrollHeight).toBe(whole)
  expect(view.log.scrollTop).toBe(0)
  expect(view.waiting()).toBe(0)
})

it('gives the view to a reader who drags an overlay scrollbar during the return, with or without a scroll event', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 40)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  for (const event of [true, false]) {
    view.log.scrollTop = 1200
    fireEvent.scroll(view.log)
    fireEvent.click(view.getByRole('button', { name: '回到最新 ↑' }))
    view.advance(48)
    expect(view.log.scrollTop).toBeLessThan(1200)
    expect(view.waiting()).toBe(1)
    // An overlay scrollbar lies inside the content box: no pointer, wheel or key tells of it. Only the position does.
    view.log.scrollTop = 1400
    if (event) fireEvent.scroll(view.log)
    view.advance(300)
    expect(view.log.scrollTop).toBe(1400)
    expect(view.waiting()).toBe(0)
    expect(view.latest()).toBe('回到最新 ↑')
  }
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 1) } })
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
  // Dragged all the way up, the reader is following again.
  view.log.scrollTop = 0
  fireEvent.scroll(view.log)
  expect(view.latest()).toBeUndefined()
})

it('shows a source whose long history loads late in place, with the reader still at the top', () => {
  motion(false)
  // 三家的消息都在半小时内，「全部」才会一起列出。
  vi.spyOn(Date, 'now').mockReturnValue(1000)
  const sessions = [session('a'), session('b', { agent: 'codex' })]
  const first = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [first.sessionId]: first } })
  expect(view.log.scrollTop).toBe(0)
  // The other source's history arrives whole. Nothing is new: the view is at the newest end at once, and no frame is asked for.
  const history = conversation('b', 60)
  view.publish({ running: 0, sessions, conversations: { [first.sessionId]: first, [history.sessionId]: history } })
  expect(view.log.children).toHaveLength(70)
  expect(view.order()[0]).toBe('b-59')
  expect(view.entering()).toEqual([])
  expect(view.log.scrollTop).toBe(0)
  expect(view.waiting()).toBe(0)
  expect(view.latest()).toBeUndefined()
  // The same when a reply lands in the stream on screen with that history.
  const third = conversation('c', 40)
  const more = grown(first, 1)
  view.publish({ running: 0, sessions: [...sessions, session('c', { agent: 'antigravity' })], conversations: { [more.sessionId]: more, [history.sessionId]: history, [third.sessionId]: third } })
  expect(view.log.children).toHaveLength(111)
  expect(view.log.scrollTop).toBe(0)
  view.advance(REVEAL_MAX_MS)
  expect(view.log.scrollTop).toBe(0)
  expect(view.waiting()).toBe(0)
})

it('lets a reader who scrolls down during the unrolling go: the rest shows whole at once and the row being read stays put', () => {
  motion(false)
  const sessions = [session('a')]
  const body = conversation('a', 10)
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } })
  view.publish({ running: 0, sessions, conversations: { [body.sessionId]: grown(body, 3) } })
  view.frame()
  view.advance(64)
  expect(view.entering().length).toBeGreaterThan(0)
  view.log.scrollTop = 90
  const read = view.reading()
  const top = read.top()
  fireEvent.scroll(view.log)
  expect(view.entering()).toEqual([])
  expect(read.top()).toBe(top)
  view.advance(REVEAL_MAX_MS)
  expect(read.top()).toBe(top)
  expect(view.log.scrollTop).toBeGreaterThan(90)
  expect(view.latest()).toBe('回到最新 ↑')
})

it('shows everything at once and stays at the top without a single frame under reduced motion', () => {
  vi.spyOn(Date, 'now').mockReturnValue(400)
  motion(true)
  const sessions = [session('a', { status: 'running', openTurnStart: 0, steps: [{ id: 'run', at: 50, action: 'command', label: 'pnpm test', status: 'running' }] })]
  let body = conversation('a', 10)
  const view = mount({ running: 1, sessions, conversations: { [body.sessionId]: body } })
  const arrive = (count: number) => { body = grown(body, count); view.publish({ running: 1, sessions, conversations: { [body.sessionId]: body } }) }
  arrive(3)
  expect(view.entering()).toEqual([])
  expect(view.log.scrollTop).toBe(0)
  expect(view.order().slice(0, 2)).toEqual(['a-12', 'a-11'])
  view.log.scrollTop = 100
  fireEvent.scroll(view.log)
  const read = view.reading()
  const top = read.top()
  arrive(2)
  expect(view.entering()).toEqual([])
  expect(read.top()).toBe(top)
  expect(view.log.scrollTop).toBe(100 + 2 * ROW)
  fireEvent.click(view.getByRole('button', { name: '新内容 · 2 条 ↑' }))
  expect(view.log.scrollTop).toBe(0)
  expect(view.latest()).toBeUndefined()
  expect(view.waiting()).toBe(0)
  // The running line stays as information, with no entrance; the stylesheet stops its dot.
  expect(view.log.querySelector('[data-stream-running]')).toBeTruthy()
  expect(view.log.querySelector('[data-stream-running][data-enter]')).toBeNull()
})

it('shows the running tool step above the newest entry, then execution without a step until the turn ends', () => {
  vi.spyOn(Date, 'now').mockReturnValue(400)
  motion(false)
  const step = (id: string, at: number, status: MonitorStep['status']): MonitorStep => ({ id, at, action: 'command', label: id, status })
  const body: MonitorConversation = { sessionId: 'a', limited: false, messages: [
    message('a', 0, { at: 100, role: 'user' }), message('a', 1, { at: 110, role: 'assistant' }),
    message('a', 2, { at: 200, role: 'user' }), message('a', 3, { at: 210, role: 'assistant' }),
  ] }
  const earlier = [step('old', 105, 'done'), step('one', 205, 'done')]
  const show = (value: Partial<MonitorSession>) => view.publish({ running: 1, sessions: [session('a', value), session('b')], conversations: { [body.sessionId]: body } })
  const view = mount({ running: 0, sessions: [session('a', { steps: earlier }), session('b')], conversations: { [body.sessionId]: body } })
  const line = () => view.log.querySelector('[data-stream-running]')
  expect(line()).toBeNull()

  // The second tool of the turn that began at 200 is running. The event list reads the same step.
  show({ status: 'running', openTurnStart: 1, steps: [...earlier, step('two', 215, 'running')] })
  expect(line()?.textContent).toBe('正在执行 · 已操作 2 次')
  // It drops in because the stream was already on screen; the next step changes the number in the same line.
  expect(line()?.hasAttribute('data-enter')).toBe(true)
  const shown = line()
  expect(line()?.querySelector('[data-agent]')).toBeNull()
  expect(line()?.querySelector('time')).toBeNull()
  // 写在最新一条的标题行里，不另占一行。
  expect(view.log.firstElementChild?.getAttribute('data-stream-id')).toBe('a#a-3')
  expect(line()?.closest('[data-stream-id]')).toBe(view.log.firstElementChild)
  expect(view.container.querySelector('[data-monitor-region="events"] [data-event-state="running"]')?.textContent).toBe(zh['monitor.lane.running'])
  show({ status: 'running', openTurnStart: 1, steps: [...earlier, step('two', 215, 'done'), step('three', 220, 'running')] })
  expect(line()?.textContent).toBe('正在执行 · 已操作 3 次')
  expect(line()).toBe(shown)

  show({ status: 'error', openTurnStart: 1, steps: [...earlier, step('two', 216, 'error'), step('three', 220, 'running')] })
  expect(line()?.textContent).toBe('正在执行 · 已操作 3 次')
  expect(view.container.querySelector('[data-event-state="running"]')).toBeTruthy()

  // The tool returns while the session is still executing.
  show({ status: 'running', openTurnStart: 1, steps: [...earlier, step('two', 215, 'done'), step('three', 220, 'done')] })
  expect(line()?.textContent).toBe('正在执行')
  show({ status: 'running', openTurnStart: 1, steps: [...earlier, step('four', 230, 'running')] })
  expect(line()).toBeTruthy()
  show({ status: 'done', steps: [...earlier, step('four', 230, 'running')] })
  expect(line()).toBeNull()

  // The all-sources view also shows the second session, even before its stream loads.
  view.publish({ running: 1, sessions: [session('a', { steps: earlier }), session('b', { status: 'running', openTurnStart: 0, steps: [step('else', 300, 'running')] })], conversations: { [body.sessionId]: body } })
  expect(line()?.textContent).toContain('已操作 1 次')
})

it('renders only the arriving row of a 3000-message desktop session with an autoloop bridge', { timeout: 0 }, async () => {
  // This fixture measures call counts. CPU contention must not set its verdict.
  motion(false)
  const newest = vi.spyOn(stream, 'timelineStream')
  // Each message or collapsed tool group renders its provenance once.
  const rows = vi.fn()
  const groups = vi.fn()
  const text: WorkbenchText = (key, params) => {
    if (key === 'monitor.timeMissing') rows()
    if (key === 'monitor.streamSteps') groups()
    return t(key, params)
  }
  const bridge: AutoloopBridge = {
    get: vi.fn(async () => ({ serviceId: 'desktop', running: true, cards: [] })),
    subscribe: () => () => {}, onFocus: () => () => {}, answer: async () => ({ ok: true }),
  }
  const sessions = [session('a')]
  const body: MonitorConversation = { sessionId: 'a', limited: false, messages: Array.from({ length: 3000 }, (_, index) => {
    // Tool records break the messages into groups, as a working session does.
    if (index === 1) return message('a', index, { at: null, text: '```agent-autoloop\n{"ask":[{"title":"继续？","text":"请确认","options":["好"]}]}\n```' })
    const tool = index % 5 === 3
    return message('a', index, { at: null, ...(tool ? { role: 'tool' as const, kind: 'call' as const, toolName: 'Bash', callId: `c${index}`, text: '{"command":"ls"}' } : {}) })
  }) }
  const view = mount({ running: 0, sessions, conversations: { [body.sessionId]: body } }, text, bridge)
  await act(async () => {})
  expect(bridge.get).toHaveBeenCalledOnce()
  expect(view.log.querySelector('[data-autoloop-card]')).toBeNull()
  expect(groups).toHaveBeenCalledTimes(600)
  expect(view.log.children).toHaveLength(3000)
  expect(rows).toHaveBeenCalledTimes(2400)

  rows.mockClear(); groups.mockClear(); newest.mockClear()
  const next = { ...body, messages: [...body.messages, message('a', 3001, { at: null })] }
  view.publish({ running: 1, sessions: [session('a', { status: 'running', replyCount: 1 })], conversations: { [next.sessionId]: next } })
  expect(view.log.children).toHaveLength(3001)
  // 新到的一行，加上把出处让给它的原第一行。
  expect(rows).toHaveBeenCalledTimes(2)
  expect(groups).not.toHaveBeenCalled()
  expect(newest).toHaveBeenCalledTimes(1)
  expect(view.entering()).toEqual([['a-3001', 'wait']])

  // Leaving the top, counting an arrival and returning re-render no other history row either.
  rows.mockClear()
  view.log.scrollTop = 0
  fireEvent.scroll(view.log)
  view.log.scrollTop = 300
  fireEvent.scroll(view.log)
  view.publish({ running: 0, sessions, conversations: { [next.sessionId]: { ...next, messages: [...next.messages, message('a', 3002, { at: null })] } } })
  expect(view.latest()).toBe('新内容 · 1 条 ↑')
  fireEvent.click(view.container.querySelector('[data-monitor-region="conversation"] > button')!)
  view.log.scrollTop = 0
  fireEvent.scroll(view.log)
  // 同样是新到的一行和让出出处的那一行。
  expect(rows).toHaveBeenCalledTimes(2)
  expect(groups).not.toHaveBeenCalled()
  expect(view.latest()).toBeUndefined()
  expect(view.entering()).toEqual([])
})

it('cancels a pending reveal on blur and schedules no animation frame for background arrivals', () => {
  motion(false)
  const body = conversation('s', 10)
  const snap = (count: number) => ({ running: 0, sessions: [session('s')], conversations: { s: grown(body, count) } })
  const view = mount(snap(0))
  document.documentElement.dataset.visible = 'true'
  const foreground = (value: boolean) => act(() => {
    document.documentElement.dataset.foreground = String(value)
    window.dispatchEvent(new Event('monitor-foreground'))
  })
  try {
    view.publish(snap(1))
    expect(view.waiting()).toBeGreaterThan(0)
    foreground(false)
    expect(view.waiting()).toBe(0)
    const frames = vi.spyOn(window, 'requestAnimationFrame')
    view.publish(snap(2))
    expect(frames).not.toHaveBeenCalled()
    expect(view.log.textContent).not.toContain('消息 s 11')
    foreground(true)
    expect(frames).not.toHaveBeenCalled()
    expect(view.log.textContent).toContain('消息 s 11')
    view.publish(snap(3))
    expect(frames).toHaveBeenCalled()
  } finally { delete document.documentElement.dataset.foreground; delete document.documentElement.dataset.visible }
})
