// @vitest-environment jsdom
/** 总览四块之间的分隔：尺寸按窗口收紧、存在本地、键盘和双击可用。全部用假数据，不读真实目录。 */
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { BOARD_GAP, DEFAULT_LAYOUT, LAYOUT_KEY, PANE_MIN, SHELL_CHROME, fitLayout, fitPane, readLayout, resizePane, writeLayout } from '../../src/renderer/workbench/monitor/layout.ts'
import type { MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
const activity = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const snapshot: MonitorSnapshot = { running: 0, sessions: [], conversations: {} }
const size = { shell: 1280, boardWidth: 1000, boardHeight: 700 }
let observers: (() => void)[] = []

function mount() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const board = this.getAttribute('data-monitor-region') === 'overview'
    const width = board ? size.boardWidth : size.shell
    const height = board ? size.boardHeight : 820
    return { width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }
  })
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) { observers.push(callback) }
    observe() { this.callback() }
    unobserve() {}
    disconnect() {}
  })
  return render(<WorkbenchShell t={t} useMonitor={select => select(snapshot)} useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
}
const resizeWindow = (next: Partial<typeof size>) => act(() => { Object.assign(size, next); for (const notify of observers) notify() })
const split = (name: 'rail' | 'chat' | 'ops') => screen.getByRole('separator', { name: zh[`resize.${name}`] })
const now = (name: 'rail' | 'chat' | 'ops') => Number(split(name).getAttribute('aria-valuenow'))
const stored = () => JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null')

afterEach(() => {
  cleanup()
  Object.assign(size, { shell: 1280, boardWidth: 1000, boardHeight: 700 })
  observers = []
  localStorage.clear()
  delete document.documentElement.dataset.paneDrag
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('拖到头就停在最小尺寸，两边都留得下', () => {
  expect(fitPane(50, 1000, 320, 280)).toEqual({ value: 320, min: 320, max: 720 })
  expect(fitPane(5000, 1000, 320, 280)).toEqual({ value: 720, min: 320, max: 720 })
  // 侧栏另有上限，再宽也不超过。
  expect(fitLayout({ ...DEFAULT_LAYOUT, rail: 900 }, { shell: 2000, boardWidth: 0, boardHeight: 0 }).rail.value).toBe(380)
})

it('窗口缩小时把存下的尺寸收紧，哪一块都不会被挤没', () => {
  const saved = { rail: 380, chat: 0.72, ops: 0.75 }
  const wide = fitLayout(saved, { shell: 1600, boardWidth: 1200, boardHeight: 800 })
  expect(wide.chat.value).toBe(Math.round(0.72 * (1200 - BOARD_GAP)))
  const narrow = fitLayout(saved, { shell: 800, boardWidth: 640, boardHeight: 360 })
  // 侧栏让出主区的最小宽度；右列和事件各自保住最小尺寸。
  expect(narrow.rail.value).toBe(800 - SHELL_CHROME - PANE_MIN.main)
  expect(640 - BOARD_GAP - narrow.chat.value).toBe(PANE_MIN.side)
  expect(360 - BOARD_GAP - narrow.ops.value).toBe(PANE_MIN.events)
  // 连两个最小尺寸都放不下时按比例分，两块都还在，加起来不超出。
  const tiny = fitLayout(saved, { shell: 800, boardWidth: 414, boardHeight: 214 })
  expect(tiny.chat).toMatchObject({ min: tiny.chat.value, max: tiny.chat.value })
  expect(tiny.chat.value).toBeGreaterThan(0)
  expect(tiny.chat.value).toBeLessThan(400)
  expect(tiny.ops.value).toBeGreaterThan(0)
  expect(tiny.ops.value).toBeLessThan(200)
})

it('尺寸存在本地，存坏了的项回到默认', () => {
  expect(readLayout()).toEqual(DEFAULT_LAYOUT)
  const next = resizePane(DEFAULT_LAYOUT, 'chat', 600, { shell: 0, boardWidth: 1000, boardHeight: 700 })
  expect(next.chat).toBeCloseTo(600 / (1000 - BOARD_GAP))
  writeLayout({ ...next, rail: 260 })
  expect(readLayout()).toEqual({ ...next, rail: 260 })
  localStorage.setItem(LAYOUT_KEY, JSON.stringify({ rail: 'wide', chat: 7, ops: 0.4 }))
  expect(readLayout()).toEqual({ ...DEFAULT_LAYOUT, ops: 0.4 })
  localStorage.setItem(LAYOUT_KEY, '{')
  expect(readLayout()).toEqual(DEFAULT_LAYOUT)
})

it('三条分隔都能聚焦，带方向和当前值，方向键调整并记住', () => {
  const view = mount()
  expect(split('rail').getAttribute('aria-orientation')).toBe('vertical')
  expect(split('chat').getAttribute('aria-orientation')).toBe('vertical')
  expect(split('ops').getAttribute('aria-orientation')).toBe('horizontal')
  for (const name of ['rail', 'chat', 'ops'] as const) expect(split(name).tabIndex).toBe(0)
  expect(now('rail')).toBe(220)
  expect(view.container.querySelector<HTMLElement>('[data-workbench-shell]')!.style.getPropertyValue('--mon-rail')).toBe('220px')

  fireEvent.keyDown(split('rail'), { key: 'ArrowRight' })
  expect(now('rail')).toBe(236)
  expect(stored().rail).toBe(236)
  const chat = now('chat')
  fireEvent.keyDown(split('chat'), { key: 'ArrowLeft' })
  expect(now('chat')).toBe(chat - 16)
  const ops = now('ops')
  fireEvent.keyDown(split('ops'), { key: 'ArrowDown' })
  expect(now('ops')).toBe(ops + 16)
  const board = view.container.querySelector<HTMLElement>('[data-monitor-region="overview"]')!
  expect(board.style.getPropertyValue('--mon-chat')).toBe(`${chat - 16}px`)
  expect(board.style.getPropertyValue('--mon-ops')).toBe(`${ops + 16}px`)
  // 到头就停。
  fireEvent.keyDown(split('ops'), { key: 'End' })
  expect(now('ops')).toBe(700 - BOARD_GAP - PANE_MIN.events)
  fireEvent.keyDown(split('ops'), { key: 'ArrowDown' })
  expect(now('ops')).toBe(Number(split('ops').getAttribute('aria-valuemax')))

  // 重开后还是这个尺寸。
  view.unmount()
  observers = []
  mount()
  expect(now('rail')).toBe(236)
  expect(now('chat')).toBe(chat - 16)
})

it('拖动跟手，拖动期间做记号固定光标，双击恢复默认', () => {
  mount()
  const start = now('chat')
  fireEvent.pointerDown(split('chat'), { pointerId: 1, button: 0, clientX: 500 })
  expect(document.documentElement.dataset.paneDrag).toBe('x')
  fireEvent.pointerMove(split('chat'), { pointerId: 1, clientX: 560 })
  expect(now('chat')).toBe(start + 60)
  // 拖过头停在最小宽度。
  fireEvent.pointerMove(split('chat'), { pointerId: 1, clientX: -4000 })
  expect(now('chat')).toBe(PANE_MIN.chat)
  fireEvent.pointerUp(split('chat'), { pointerId: 1, clientX: -4000 })
  expect(document.documentElement.dataset.paneDrag).toBeUndefined()
  expect(stored().chat).toBeCloseTo(PANE_MIN.chat / (1000 - BOARD_GAP))

  fireEvent.doubleClick(split('chat'))
  expect(now('chat')).toBe(start)
  expect(stored().chat).toBe(DEFAULT_LAYOUT.chat)
})

it('窗口缩小后分隔跟着收紧，放大后回到存下的比例', () => {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify({ rail: 380, chat: 0.6, ops: 0.75 }))
  mount()
  expect(now('rail')).toBe(380)
  expect(now('chat')).toBe(Math.round(0.6 * (1000 - BOARD_GAP)))
  resizeWindow({ shell: 800, boardWidth: 640, boardHeight: 360 })
  expect(now('rail')).toBe(800 - SHELL_CHROME - PANE_MIN.main)
  expect(now('chat')).toBe(640 - BOARD_GAP - PANE_MIN.side)
  expect(now('ops')).toBe(360 - BOARD_GAP - PANE_MIN.events)
  const write = vi.spyOn(Storage.prototype, 'setItem')
  for (const pane of ['rail', 'chat', 'ops'] as const) {
    fireEvent.keyDown(split(pane), { key: pane === 'ops' ? 'ArrowDown' : 'ArrowRight' })
  }
  expect(write).not.toHaveBeenCalled()
  expect(stored()).toEqual({ rail: 380, chat: 0.6, ops: 0.75 })
  resizeWindow({ shell: 1280, boardWidth: 1000, boardHeight: 700 })
  expect(now('rail')).toBe(380)
  expect(now('chat')).toBe(Math.round(0.6 * (1000 - BOARD_GAP)))
})

it('窄窗口不显示分隔，回到原来的堆叠布局', () => {
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  // 分隔默认隐藏，只在宽窗口的规则里显示；尺寸变量也只在那里生效。
  expect(sheet).toContain('.paneSplit { display: none; }')
  const wide = sheet.slice(sheet.indexOf('.paneSplit { display: none; }'))
  expect(wide).toMatch(/@media \(min-width: 761px\) \{\s*\.shell\[data-monitor\] \.board \{[^}]*grid-template-columns: var\(--mon-chat/u)
  expect(sheet.slice(0, sheet.indexOf('/* 模块之间的分隔条'))).not.toContain('--mon-chat')
  // 窄窗口的侧栏宽度规则排在后面，不受存下的宽度影响。
  const rail = sheet.indexOf('grid-template-columns: var(--mon-rail, 220px) minmax(0, 1fr)')
  expect(rail).toBeGreaterThan(-1)
  expect(sheet.indexOf('grid-template-columns: 58px minmax(0, 1fr)')).toBeGreaterThan(rail)
})

it('侧栏分隔用窗口实际留白，三条分隔和像素计算共用宽窗口的间距', () => {
  const css = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  const gutter = Number(/\.shell\[data-monitor\] \{\s*--dsh-monitor-gutter: (\d+)px/u.exec(css)?.[1])
  expect(gutter).toBe(14)
  expect(SHELL_CHROME).toBe(3 * gutter)
  expect(BOARD_GAP).toBe(gutter)
  for (const key of ['rail', 'chat', 'ops']) {
    const rule = css.split(`.paneSplit[data-pane-split='${key}'] {`)[1]!.split('}')[0]
    expect(rule).toContain('var(--dsh-monitor-gutter)')
    expect(rule).not.toMatch(/(?:12|14)px/u)
    if (key === 'rail') expect(rule).toContain('top: var(--dsh-monitor-band)')
  }
})

it.each(['失焦', '丢失指针捕获', '窄窗口隐藏', '卸载'])('拖动中%s时释放指针和页面拖动标记', reason => {
  const width = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal('matchMedia', (query: string) => query === '(min-width: 761px)' ? width : Object.assign(new EventTarget(), { matches: false }))
  const view = mount()
  const bar = split('rail')
  let captured: number | undefined
  bar.setPointerCapture = id => { captured = id }
  bar.hasPointerCapture = id => captured === id
  bar.releasePointerCapture = () => { captured = undefined }
  fireEvent.pointerDown(bar, { pointerId: 7, button: 0, clientX: 250 })
  expect(captured).toBe(7)
  expect(document.documentElement.dataset.paneDrag).toBe('x')
  if (reason === '失焦') fireEvent(window, new Event('blur'))
  if (reason === '丢失指针捕获') fireEvent.lostPointerCapture(bar, { pointerId: 7 })
  if (reason === '窄窗口隐藏') {
    width.matches = false
    width.dispatchEvent(new Event('change'))
  }
  if (reason === '卸载') view.unmount()
  expect(document.documentElement.dataset.paneDrag).toBeUndefined()
  expect(captured).toBeUndefined()
  fireEvent.pointerMove(bar, { pointerId: 7, clientX: 350 })
  expect(stored()).toBeNull()
})
