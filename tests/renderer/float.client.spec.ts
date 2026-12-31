// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { beforeEach, expect, it, vi } from 'vitest'
import type { FloatBridge, FloatView } from '../../src/shared/float.ts'

const over = vi.fn(), drag = vi.fn(), press = vi.fn(), menu = vi.fn()
let show: (view: FloatView) => void, calm: { matches: boolean; change: () => void }, flown: number, bounced: { item: string; playState: string }[], inside: string[], layered: string[]
const idle: FloatView = { work: { codex: [], antigravity: [] }, claude: false, waiting: 0, letters: [], room: { left: true, right: true } }
const icon = (name: string) => document.querySelector<HTMLElement>(`[data-item="${name}"]`)!

beforeEach(async () => {
  vi.clearAllMocks(); vi.resetModules()
  flown = 0; bounced = []; inside = []; layered = []
  const page = readFileSync('src/float/float.html', 'utf8')
  document.body.innerHTML = page.slice(page.indexOf('<body>') + 6, page.indexOf('</body>'))
  const bar = document.querySelector<HTMLElement>('.bar')!
  bar.getBoundingClientRect = () => ({ left: 0, top: 0, right: 76, bottom: 236 }) as DOMRect
  bar.setPointerCapture = () => {}
  calm = { matches: false, change: () => {} }
  vi.stubGlobal('matchMedia', () => ({ get matches() { return calm.matches }, addEventListener: (_name: string, change: () => void) => { calm.change = change } }))
  vi.stubGlobal('CSSAnimation', class {})
  Element.prototype.getAnimations = () => []
  Element.prototype.animate = function (this: Element, frames: Keyframe[], options?: number | KeyframeAnimationOptions) {
    const effect = typeof options === 'object' ? options.composite : undefined
    if (typeof options === 'object' && options.pseudoElement) inside.push(options.pseudoElement)
    if (this.classList.contains('letter')) flown++
    // 呼吸占着的那一层，除了样式里的呼吸什么都不许放。
    if (this.classList.contains('tile')) inside.push('tile')
    const motion = { item: this.parentElement?.dataset.item ?? '', playState: 'running', cancel() {}, finished: this.classList.contains('letter') ? new Promise(done => setTimeout(done, 1250)) : new Promise(() => {}) }
    if (this.classList.contains('pop')) { layered.push(effect ?? 'replace'); if (frames.length === 3) bounced.push(motion) }
    return motion as unknown as Animation
  }
  const bridge: FloatBridge = { onView: listener => { show = listener }, over, drag, press, menu }
  Object.assign(window, { floatBar: bridge })
  await import('../../src/float/float.ts')
  show(idle)
})
const point = (target: Element, type: string, at = 10, button = 0) => target.dispatchEvent(Object.assign(
  new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX: 10, clientY: at, screenX: 10, screenY: at }), { pointerId: 1 }))
const click = (target: Element) => { point(target, 'pointerdown'); point(target, 'pointerup') }

it('点图标打开那一家，点红点去处理；红点正在收起时点到它不打开 Claude', () => {
  const claude = icon('claude'), red = claude.querySelector('b')!
  click(icon('codex').firstElementChild!)
  click(claude.firstElementChild!)
  expect(press.mock.calls).toEqual([['codex'], ['claude']])
  show({ ...idle, waiting: 2 })
  click(red)
  expect(press).toHaveBeenLastCalledWith('waiting')
  show(idle)
  click(red)
  expect(press).toHaveBeenCalledTimes(3)
})

it('做一件也写数；点数字列出手上的活，点图标还是打开应用；数字正在收起时点到它没反应', () => {
  for (const name of ['codex', 'antigravity'] as const) {
    vi.clearAllMocks()
    const mark = icon(name).querySelector('b')!
    show({ ...idle, work: { ...idle.work, [name]: [1] } })
    expect([mark.textContent, mark.classList.contains('on')]).toEqual(['1', true])
    click(mark)
    expect(menu.mock.calls).toEqual([[name]])
    expect(press).not.toHaveBeenCalled()
    click(icon(name).firstElementChild!)
    expect(press.mock.calls).toEqual([[name]])
    show(idle)
    click(mark)
    expect([menu.mock.calls.length, press.mock.calls.length]).toEqual([1, 1])
  }
})

it('拖动以后松手不打开应用；右键带上是哪一家', () => {
  const tile = icon('codex').firstElementChild!
  point(tile, 'pointerdown'); point(tile, 'pointermove', 40); point(tile, 'pointerup', 40)
  expect(drag.mock.calls).toEqual([['start'], ['move'], ['end']])
  expect(press).not.toHaveBeenCalled()
  point(tile, 'contextmenu', 10, 2)
  expect(menu).toHaveBeenLastCalledWith('codex')
})

it('开着时打开「减少动态效果」：排队的信不再飞，图标不用等信', async () => {
  vi.useFakeTimers()
  try {
    const letters = [1, 2].map(id => ({ id, to: 'codex' as const, back: false }))
    show({ ...idle, work: { codex: [1], antigravity: [2] }, letters })
    await vi.advanceTimersByTimeAsync(10)
    expect(flown).toBe(1)
    // 信还在飞，数字已经和点开的清单一样；图标等信到了再呼吸。
    const mark = icon('codex').querySelector('b')!
    expect([mark.textContent, mark.classList.contains('on'), icon('codex').classList.contains('busy')]).toEqual(['1', true, false])
    calm.matches = true
    calm.change()
    expect(icon('codex').classList.contains('busy')).toBe(true)
    expect(document.querySelector('.bar .letter')).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    expect(flown).toBe(1)
  } finally { vi.useRealTimers() }
})

it('谁在忙谁呼吸：Claude 有对话在忙时也一样，忙完就停', () => {
  const breathing = () => ['codex', 'claude', 'antigravity'].filter(name => icon(name).classList.contains('busy'))
  show({ ...idle, claude: true })
  expect(breathing()).toEqual(['claude'])
  show({ ...idle, claude: true, work: { codex: [1], antigravity: [2] } })
  expect(breathing()).toEqual(['codex', 'claude', 'antigravity'])
  // 有事等你、但没有对话在忙的，只有红点。
  show({ ...idle, waiting: 1 })
  expect(breathing()).toEqual([])
})

it('两封信同时到、同时走：图标一次只弹一下，弹完了再来的照弹', async () => {
  vi.useFakeTimers()
  try {
    show({ ...idle, letters: [{ id: 1, to: 'codex', back: false }, { id: 1, to: 'codex', back: true }] })
    await vi.advanceTimersByTimeAsync(1300)
    expect(bounced.map(({ item }) => item)).toEqual(['claude', 'codex'])
    for (const motion of bounced) motion.playState = 'finished'
    await vi.advanceTimersByTimeAsync(1300)
    expect(bounced.map(({ item }) => item)).toEqual(['claude', 'codex', 'claude'])
  } finally { vi.useRealTimers() }
})

it('弹一下、落回去都不放在呼吸那一层；还没落完又来活，当场接着呼吸', async () => {
  vi.useFakeTimers()
  try {
    show({ ...idle, claude: true, work: { codex: [1], antigravity: [] }, letters: [{ id: 1, to: 'codex', back: false }] })
    await vi.advanceTimersByTimeAsync(1300)
    expect(icon('codex').classList.contains('busy')).toBe(true)
    show({ ...idle, letters: [{ id: 1, to: 'codex', back: true }] })
    expect(icon('codex').classList.contains('busy')).toBe(false)
    show({ ...idle, claude: true, work: { codex: [2], antigravity: [] } })
    expect(['codex', 'claude'].map(name => icon(name).classList.contains('busy'))).toEqual([true, true])
    await vi.advanceTimersByTimeAsync(1300)
    expect(bounced.map(({ item }) => item)).toEqual(['claude', 'codex'])
    expect(inside, '呼吸那一层叠了别的动画，浏览器会一直自己重算，占掉大半个处理器核心').toEqual([])
    // 弹到一半交回的，叠着落，不突然缩一下。
    expect(new Set(layered)).toEqual(new Set(['add']))
  } finally { vi.useRealTimers() }
})

it('锁屏时停住不呼吸，解锁后接着', () => {
  const bar = document.querySelector('.bar')!
  show({ ...idle, stop: true })
  expect(bar.classList.contains('still')).toBe(true)
  show(idle)
  expect(bar.classList.contains('still')).toBe(false)
})
