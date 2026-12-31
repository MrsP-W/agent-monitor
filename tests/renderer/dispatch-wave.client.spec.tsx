// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ActivitySlot } from '../../src/renderer/workbench/dispatch/ActivityChart.tsx'
import { DispatchWave } from '../../src/renderer/workbench/dispatch/DispatchWave.tsx'
import { activeAt, createWaveMemo, drawWave, paintScroll, waveLevel, waveMoving, waveRows, waveScene, waveSpan, waveWindow } from '../../src/renderer/workbench/dispatch/draw.ts'
import { createWaveLayers } from '../../src/renderer/workbench/dispatch/layers.ts'
import { createWaveLoop, FRAME_MS, waveTimers } from '../../src/renderer/workbench/dispatch/loop.ts'
import { dispatchActivity, dispatchModel, dispatchSignature, erroredSessions, type DispatchEvent, type DispatchInput, type DispatchModel } from '../../src/renderer/workbench/dispatch/model.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'

const T0 = 1_800_000_000_000
const order = ['codex', 'antigravity', 'claude'] as const
const names = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude Code' }
const palette = { bg: '#000', ink: '#fff', amber: '#fa0', amberFill: '#fb0', amberInk: '#210', red: '#f00', agents: ['#00c', '#c0c', '#c60'], gain: 1 }
const session = (id: string, agent: MonitorSession['agent'], more: Partial<MonitorSession> = {}): MonitorSession =>
  ({ id, agent, surface: 'cli', status: 'done', title: id + ' 的会话', cwd: '', startedAt: 1, prompt: '', files: [], steps: [], ...more })
const event = (key: string, source: number, at: number, text = '编辑 a.ts'): DispatchEvent => ({ key, source, at, text, status: 'done' })

function model(more: Partial<DispatchInput> = {}): DispatchModel {
  const sessions = more.sessions ?? [session('c', 'codex'), session('a', 'antigravity'), session('k', 'claude')]
  return dispatchModel({ order, names, catalog: sessions, sessions, running: { codex: 0, antigravity: 0, claude: 0 }, active: 0,
    errored: [], waiting: [], events: [], eventCount: 0, ...more })
}
const running = (codex: number, more: Partial<DispatchInput> = {}) => model({ running: { codex, antigravity: 0, claude: 0 }, active: codex, ...more })
const busy = () => running(2, {
  running: { codex: 2, antigravity: 1, claude: 2 }, active: 5,
  waiting: [{ session: session('k', 'claude'), at: T0 - 192_000, label: '等你批准' }],
  errored: [{ session: session('a', 'antigravity'), since: T0 - 480_000 }],
  events: [event('e', 0, T0 - 60_000)], eventCount: 1,
})

/** 画布替身：记下填色、写字和每一帧开头的清底色。 */
function fakeCanvas() {
  const noop = () => {}
  const context = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineDashOffset: 0, globalAlpha: 1, font: '', textAlign: 'left', textBaseline: 'middle',
    fills: [] as string[], texts: [] as { text: string; color: string }[], clears: [] as string[],
    fillRect(x: number, y: number) { this.fills.push(this.fillStyle); if (x === 0 && y === 0) this.clears.push(this.fillStyle) },
    fillText(text: string) { this.texts.push({ text, color: this.fillStyle }) },
    measures: 0,
    measureText(text: string) { this.measures++; return { width: text.length * 6 } },
    globalCompositeOperation: 'source-over', lines: 0, images: 0,
    lineTo() { this.lines++ }, drawImage() { this.images++ },
    strokeRect: noop, beginPath: noop, moveTo: noop, closePath: noop, stroke: noop, fill: noop, setLineDash: noop, setTransform: noop,
    save: noop, restore: noop, rect: noop, clip: noop, clearRect: noop,
  }
  return context
}

/** 装上面板：画布、显示帧、时钟、尺寸和“减少动态效果”都换成可控的替身。 */
function mountWave(first: DispatchModel, { reduced = false, night = false, detailed = false, activity = [] as readonly ActivitySlot[] } = {}) {
  const context = fakeCanvas()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  let now = T0, id = 0, at = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const frames = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(++id, cb); return id })
  vi.stubGlobal('cancelAnimationFrame', (key: number) => { frames.delete(key) })
  // 两帧之间面板用定时器睡过去：定时器和时钟也换成替身，和显示帧用同一个时间。
  const timers = new Map<number, { due: number; run: () => void }>()
  vi.spyOn(waveTimers, 'now').mockImplementation(() => at)
  vi.spyOn(waveTimers, 'set').mockImplementation((run, ms) => { timers.set(++id, { due: at + ms, run }); return id })
  vi.spyOn(waveTimers, 'clear').mockImplementation(key => { timers.delete(key as number) })
  /** 页面被叫醒的次数，分开数：显示帧回调被调用了几回、定时器响了几回。 */
  let wakes = 0, rings = 0
  const listeners = new Set<() => void>()
  // 像素密度的查询每个密度一条，各有各的监听；其余的查询都当作“减少动态效果”。
  const densities = new Map<string, Set<() => void>>()
  vi.stubGlobal('matchMedia', (query: string) => {
    if (!query.includes('resolution')) return { get matches() { return reduced }, addEventListener: (_: string, l: () => void) => listeners.add(l), removeEventListener: (_: string, l: () => void) => listeners.delete(l) }
    const own = densities.get(query) ?? new Set<() => void>()
    densities.set(query, own)
    return { get matches() { return query === `(resolution: ${window.devicePixelRatio}dppx)` }, addEventListener: (_: string, l: () => void) => own.add(l), removeEventListener: (_: string, l: () => void) => own.delete(l) }
  })
  vi.stubGlobal('devicePixelRatio', 1)
  const sizes = new Set<(width: number, height: number) => void>()
  vi.stubGlobal('ResizeObserver', class { constructor(private readonly cb: ResizeObserverCallback) {}
    observe() { const size = (width: number, height: number) => this.cb([{ contentRect: { width, height } } as ResizeObserverEntry], this as unknown as ResizeObserver); sizes.add(size); size(600, 266) }
    disconnect() {} unobserve() {} })
  const crossings = new Set<(on: boolean) => void>()
  vi.stubGlobal('IntersectionObserver', class { constructor(private readonly cb: IntersectionObserverCallback) {}
    observe() { crossings.add(on => this.cb([{ isIntersecting: on } as IntersectionObserverEntry], this as unknown as IntersectionObserver)) } disconnect() {} unobserve() {} })
  let pageState = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => pageState as DocumentVisibilityState)
  let props = { model: first, night, visible: true, foreground: true, ready: true, detailed, activity }
  const view = render(<DispatchWave {...props} />)
  const host = view.container.querySelector<HTMLElement>('[data-dispatch-wave]')!
  return {
    context, host,
    /** 排着队的帧：已经申请的显示帧，加上还在睡的定时器。 */
    frames: { get size() { return frames.size + timers.size } },
    wakes: () => wakes,
    rings: () => rings,
    /** 窗口挪到像素密度是 ratio 的屏幕上：面板大小不变，只有原先那条密度查询报变化。 */
    density(ratio: number) {
      const before = [...densities.get(`(resolution: ${window.devicePixelRatio}dppx)`) ?? []]
      vi.stubGlobal('devicePixelRatio', ratio)
      act(() => { for (const l of before) l() })
    },
    /** 现在还挂着监听的密度查询。 */
    densityWatches: () => [...densities].filter(([, own]) => own.size > 0).map(([query]) => query),
    canvas: () => view.container.querySelector('canvas')!,
    set(next: Partial<typeof props>) { props = { ...props, ...next }; view.rerender(<DispatchWave {...props} />) },
    /** 屏幕走过 ms 毫秒，按 hz 刷新；返回这段时间实际画了几帧。 */
    run(ms: number, hz = 60) {
      const before = context.clears.length
      const start = at, clock = (to: number) => { now += to - at; at = to }
      for (let step = 1; step <= Math.round(ms * hz / 1000); step++) {
        const refresh = start + step * 1000 / hz
        // 定时器在它自己到期的那一刻响，不等屏幕刷新；显示帧回调只在屏幕刷新时来。
        for (;;) {
          const next = [...timers].filter(([, timer]) => timer.due <= refresh).sort((a, b) => a[1].due - b[1].due)[0]
          if (!next) break
          timers.delete(next[0]); clock(Math.max(at, next[1].due)); rings++; act(() => next[1].run())
        }
        clock(refresh)
        for (const [key, cb] of [...frames]) { frames.delete(key); wakes++; act(() => cb(at)) }
      }
      return context.clears.length - before
    },
    drawn() { const n = context.clears.length; return { since: () => context.clears.length - n } },
    /** 面板改成这么大。 */
    resize(width: number, height: number) { act(() => { for (const size of sizes) size(width, height) }) },
    /** 面板滚进或滚出视口。 */
    screen(on: boolean) { act(() => { for (const cross of crossings) cross(on) }) },
    reduce(value: boolean) { reduced = value; act(() => { for (const l of listeners) l() }) },
    page(state: 'visible' | 'hidden') { pageState = state; act(() => { document.dispatchEvent(new Event('visibilitychange')) }) },
    unmount: view.unmount,
  }
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it.each([30, 60, 120, 240])('有会话在跑时连续出帧，%iHz 屏幕上也限在每秒 20 帧', hz => {
  const wave = mountWave(running(2))
  expect(wave.host.dataset.moving).toBe('true')
  const frames = wave.run(2000, hz)
  expect(frames).toBeGreaterThanOrEqual(37)
  expect(frames).toBeLessThanOrEqual(41)
  expect(wave.frames.size).toBe(1)
})

it.each([60, 120, 240])('两帧之间睡过去：%iHz 屏幕上页面也只在该画的时候被叫醒，不是每次屏幕刷新都醒', hz => {
  const wave = mountWave(running(2))
  const frames = wave.run(5000, hz)
  expect(frames).toBeGreaterThanOrEqual(95)
  // 偶尔早醒一次屏幕刷新是允许的，但不能每次刷新都醒（那样 120Hz 下 5 秒要醒 600 次）。
  expect(wave.wakes(), '显示帧回调被叫醒的次数应该和实际画的帧数差不多；每次屏幕刷新都申请显示帧再跳过会让整个页面跟着空转').toBeLessThanOrEqual(Math.ceil(frames * 1.15) + 2)
  // 定时器是另一种叫醒，单独算：画一帧最多响一次，不能响了没到时间又接着定短定时器。
  expect(wave.rings(), '定时器响的次数应该不超过画的帧数：一帧只睡一觉，醒了就等显示帧').toBeLessThanOrEqual(frames + 2)
  expect(wave.rings() + wave.wakes(), '画一帧总共叫醒页面两次（定时器一次、显示帧一次）').toBeLessThanOrEqual(Math.ceil(frames * 2.15) + 4)
})

it('没有会话在跑、没人在等、也没有新记录时停在静止帧：一帧不排，10 秒里一笔不画', () => {
  const wave = mountWave(model())
  expect(wave.context.clears.length).toBeGreaterThan(0)
  expect(wave.host.dataset.moving).toBe('false')
  expect(wave.frames.size).toBe(0)
  // 同样的数据再发多少次都不重画。
  const mark = wave.drawn()
  for (let i = 0; i < 5; i++) wave.set({ model: model() })
  expect(wave.run(10_000)).toBe(0)
  expect(mark.since()).toBe(0)
})

it('新记录冒一下尖峰并带上做了什么；滚出画面后自己停帧', () => {
  const wave = mountWave(model())
  wave.set({ model: model({ events: [event('e1', 0, T0, '编辑 delta.ts')], eventCount: 1 }) })
  expect(wave.host.dataset.pulses).toBe('1')
  expect(wave.host.dataset.pulseSources).toBe('0')
  expect(wave.host.dataset.moving).toBe('true')
  wave.context.texts.length = 0
  expect(wave.run(3000)).toBeGreaterThan(55)
  expect(wave.context.texts.some(({ text }) => text === '编辑 delta.ts')).toBe(true)
  // 尖峰往左滚出画面要十来秒，之后不再排帧。
  wave.run(20_000)
  expect(wave.frames.size).toBe(0)
  expect(wave.host.dataset.moving).toBe('false')
  expect(wave.run(5000)).toBe(0)
})

it('装上时已有的记录、很久以前的记录和重复出现的记录都不冒尖峰', () => {
  const wave = mountWave(model({ events: [event('old', 0, T0)], eventCount: 1 }))
  expect(wave.host.dataset.pulses).toBeUndefined()
  // 切换筛选会带出别家早先的记录，它们不是刚发生的。
  wave.set({ model: model({ events: [event('old', 0, T0), event('stale', 1, T0 - 60_000)], eventCount: 2 }) })
  expect(wave.host.dataset.pulses).toBeUndefined()
  wave.set({ model: model({ events: [event('new', 2, T0)], eventCount: 1 }) })
  expect(wave.host.dataset.pulseSources).toBe('2')
  wave.set({ model: model({ events: [event('old', 0, T0)], eventCount: 1 }) })
  wave.set({ model: model({ events: [event('new', 2, T0), event('old', 0, T0)], eventCount: 2 }) })
  expect(wave.host.dataset.pulses).toBe('1')
})

it('失焦即停帧并留着最后一帧；失焦期间数据变了只补画一帧，不恢复播放，也不补放尖峰', () => {
  const wave = mountWave(running(1))
  wave.run(500)
  wave.set({ foreground: false })
  expect(wave.frames.size).toBe(0)
  expect(wave.host.dataset.moving).toBe('false')
  expect(wave.run(10_000)).toBe(0)
  const mark = wave.drawn()
  wave.set({ model: running(2, { events: [event('e', 0, T0 + 10_500)], eventCount: 1 }) })
  expect(mark.since()).toBe(1)
  expect(wave.frames.size).toBe(0)
  expect(wave.host.dataset.moving).toBe('false')
  expect(wave.host.dataset.pulses).toBeUndefined()
  expect(JSON.parse(wave.host.dataset.dispatch!)).toMatchObject({ active: 2 })
  expect(wave.run(5000)).toBe(0)
  // 回到前台接着播，回来时看到的数据只当作现状。
  wave.set({ foreground: true })
  expect(wave.frames.size).toBe(1)
  expect(wave.run(1000)).toBeGreaterThan(17)
  expect(wave.host.dataset.pulses).toBeUndefined()
})

it.each([[false, 'rgb(10, 10, 10)'], [true, 'rgb(247, 246, 242)']] as const)('失焦后切换主题（原来夜间=%s）立刻用新底色重画一帧，仍然不排帧', (night, background) => {
  const wave = mountWave(running(1), { night })
  wave.run(300)
  wave.set({ foreground: false })
  const mark = wave.drawn()
  wave.set({ night: !night })
  expect(mark.since()).toBe(1)
  expect(wave.context.clears.at(-1)).toBe(background)
  expect(wave.host.dataset.theme).toBe(night ? 'day' : 'night')
  expect(wave.frames.size).toBe(0)
})

it('窗口隐藏时一笔不画，恢复可见后补一帧并接着播；页面自己报告隐藏时同样停帧', () => {
  const wave = mountWave(running(1))
  wave.set({ visible: false })
  expect(wave.frames.size).toBe(0)
  const mark = wave.drawn()
  wave.set({ model: running(3) })
  expect(wave.run(5000)).toBe(0)
  expect(mark.since()).toBe(0)
  wave.set({ visible: true })
  expect(mark.since()).toBe(1)
  expect(wave.frames.size).toBe(1)
  wave.page('hidden')
  expect(wave.frames.size).toBe(0)
  expect(wave.run(5000)).toBe(0)
  wave.page('visible')
  expect(wave.frames.size).toBe(1)
})

it('系统要求减少动态效果时只画静止画面：数据变了重画一帧，等待标记常亮不闪', () => {
  const waiting = [{ session: session('k', 'claude'), at: T0 - 60_000, label: '等你批准' }]
  const wave = mountWave(running(1, { waiting }), { reduced: true })
  expect(wave.frames.size).toBe(0)
  expect(wave.host.dataset.moving).toBe('false')
  expect(wave.run(3000)).toBe(0)
  const mark = wave.drawn()
  wave.set({ model: running(2, { waiting }) })
  expect(mark.since()).toBe(1)
  expect(wave.frames.size).toBe(0)
  // 播放中打开“减少动态效果”即停，关掉后接着播。
  wave.reduce(false)
  expect(wave.frames.size).toBe(1)
  wave.reduce(true)
  expect(wave.frames.size).toBe(0)
})

it('卸下后撤销排队的帧', () => {
  const wave = mountWave(running(1))
  expect(wave.frames.size).toBe(1)
  wave.unmount()
  expect(wave.frames.size).toBe(0)
})

it('等批准画成琥珀色标注并一直在动，出错画成红色标注；下面的汇总行写明是哪一家哪个会话', () => {
  const wave = mountWave(model({
    waiting: [{ session: session('k', 'claude', { title: '绘制月球地图' }), at: T0 - 192_000, label: '等你批准' }],
    errored: [{ session: session('a', 'antigravity', { title: '整理星星图册 #01' }), since: T0 - 480_000 }],
  }), { detailed: true })
  // 没有会话在跑，但有人在等：标记要闪，所以继续出帧。
  expect(wave.host.dataset.moving).toBe('true')
  const texts = wave.context.texts
  expect(texts.find(({ text }) => text === '等你批准 · 绘制月球地图 · 3 分 12 秒')).toBeTruthy()
  expect(texts.find(({ text }) => text === '出错 · 整理星星图册 #01 · 8 分钟前')?.color).toBe('rgb(247, 246, 242)')
  expect(wave.context.fills).toContain('rgb(189, 45, 25)')
  expect(wave.context.fills).toContain('rgb(255, 177, 53)')
  const foot = (kind: string) => wave.host.querySelector(`[data-kind="${kind}"][data-on]`)!.textContent
  expect(foot('wait')).toMatch(/^等你处理 1Claude Code · 绘制月球地图 · \d\d:\d\d 起 · 等你批准$/u)
  // 活动图里的「出错」数的是步骤，这里数的是出错后停下的会话，两处的字要分得开。
  expect(foot('error')).toMatch(/^出错停下 1Antigravity · 整理星星图册 #01 · \d\d:\d\d 起$/u)
  expect(JSON.parse(wave.host.dataset.dispatch!).sources).toEqual([
    { count: 1, active: 0, waiting: 0, errors: 0 }, { count: 1, active: 0, waiting: 0, errors: 1 }, { count: 1, active: 0, waiting: 1, errors: 0 }])
})

it('整理数据：每家的会话数和运行数、等待和出错归到各自那一家，挑等得最久的一条，筛选掉的会话不算', () => {
  const c1 = session('c1', 'codex', { title: '  修复\n清单  增量同步，这个标题特别特别长需要截断  ', liveActivityCount: 4 }), c2 = session('c2', 'codex')
  const k1 = session('k1', 'claude'), k2 = session('k2', 'claude'), a1 = session('a1', 'antigravity')
  const built = dispatchModel({ order, names, catalog: [c1, c2, k1, k2, a1], sessions: [c1, c2, k1, k2], running: { codex: 2, antigravity: 1, claude: 0 }, active: 3,
    errored: [{ session: c1, since: 500 }, { session: a1, since: 100 }],
    waiting: [{ session: k1, at: 900, label: '等你回答' }, { session: k2, at: 300, label: '等你批准' }, { session: a1, at: 1, label: '等你批准' }, { at: 5, label: '等你处理' }],
    events: [event('e', 2, 10)], eventCount: 7, focused: 'claude' })
  expect(built.sources.map(s => [s.name, s.count, s.active])).toEqual([['Codex', 2, 2], ['Antigravity', 1, 1], ['Claude Code', 2, 0]])
  expect(built.sources[2]!.waiting).toEqual({ count: 2, sessionId: 'k2', title: 'k2 的会话', since: 300, label: '等你批准' })
  expect(built.sources[0]!.error).toMatchObject({ count: 1, sessionId: 'c1', since: 500 })
  expect(built.sources[0]!.error!.title).toBe('修复 清单 增量同步，这个标题特别…')
  expect(built.sources[0]!.error!.title).toHaveLength(18)
  // Antigravity 的会话被筛选掉了：它的等待和出错不显示。
  expect(built.sources[1]!.waiting).toBeUndefined()
  expect(built.sources[1]!.error).toBeUndefined()
  expect(built).toMatchObject({ sessions: 5, active: 3, focused: 2, eventCount: 7 })
  // 输出计数给全部会话留基线：没输出的记 0，被筛选挡住的标成不显示。
  expect([...built.live]).toEqual([['c1', [0, 4, true]], ['c2', [0, 0, true]], ['k1', [2, 0, true]], ['k2', [2, 0, true]], ['a1', [1, 0, false]]])
  expect(dispatchSignature(built)).toBe(dispatchSignature({ ...built }))
  expect(dispatchSignature(built)).not.toBe(dispatchSignature({ ...built, active: 4 }))
})

it('波形跟着数据走：没人在跑接近一条直线，在跑的越多起伏越大，新记录处有一下尖峰', () => {
  const swing = (active: number, spikes: number[] = []) => {
    let peak = 0
    for (let q = 0; q < 12; q += 0.01) peak = Math.max(peak, Math.abs(waveLevel(active, 0, q, spikes)))
    return peak
  }
  expect(swing(0)).toBeLessThan(0.05)
  expect(swing(1)).toBeGreaterThan(0.15)
  expect(swing(4)).toBeGreaterThan(swing(1))
  expect(swing(0, [5])).toBeGreaterThan(0.5)
  expect(Math.abs(waveLevel(0, 0, 4.9, [5]))).toBeLessThan(0.05)
  const { seconds } = waveSpan(600)
  const moving = (m: DispatchModel, spikes: { at: number; source: number }[] = []) => waveMoving({ model: m, spikes, now: T0 }, seconds)
  expect(moving(model())).toBe(false)
  expect(moving(running(1))).toBe(true)
  expect(moving(model(), [{ at: T0 - 1000, source: 0 }])).toBe(true)
  // 尖峰的起点到了左边缘，尖峰本身和余影还有一截没滚出去：这时不能停。
  expect(moving(model(), [{ at: T0 - seconds * 1000 - 1000, source: 0 }])).toBe(true)
  expect(waveWindow(seconds)).toBeGreaterThanOrEqual((seconds + 0.6 + 3 * 0.16) * 1000)
  expect(moving(model(), [{ at: T0 - waveWindow(seconds) - 1, source: 0 }])).toBe(false)
})

it.each([[600, 266], [300, 180], [1400, 800], [40, 30]])('%i×%i 的画布上都画得出来，字不写到画布外面的左侧', (width, height) => {
  const context = fakeCanvas(), xs: number[] = []
  context.fillText = function (this: typeof context, text: string, x?: number) { this.texts.push({ text, color: this.fillStyle }); xs.push(x ?? 0) } as typeof context.fillText
  drawWave(context as unknown as CanvasRenderingContext2D, { width, height, now: T0, epoch: T0 - 5000, still: false,
    palette,
    model: running(3, { waiting: [{ session: session('c', 'codex'), at: null, label: '等你回答' }], events: [event('e', 0, T0)], eventCount: 1 }),
    spikes: [{ at: T0 - 2000, source: 0, text: '编辑 a.ts' }] })
  expect(context.clears[0]).toBe('#000')
  for (const x of xs) expect(x).toBeGreaterThanOrEqual(0)
  if (width >= 320 && height >= 100) expect(context.texts.some(({ text }) => text.includes('等你回答'))).toBe(true)
})

it('出帧节拍：不允许播放时一帧不排，画面不动时也不排；两帧之间用定时器睡过去', () => {
  const frames = new Map<number, FrameRequestCallback>(); let id = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(++id, cb); return id })
  vi.stubGlobal('cancelAnimationFrame', (key: number) => { frames.delete(key) })
  let clock = 0
  const sleeps: { run: () => void; ms: number }[] = []
  vi.spyOn(waveTimers, 'now').mockImplementation(() => clock)
  vi.spyOn(waveTimers, 'set').mockImplementation((run, ms) => { sleeps.push({ run, ms }); return sleeps.length })
  const cleared = vi.spyOn(waveTimers, 'clear').mockImplementation(() => {})
  let moving = true
  const draw = vi.fn(() => moving)
  const loop = createWaveLoop(draw)
  loop.invalidate()
  expect(draw).toHaveBeenCalledTimes(1)
  expect(loop.pending()).toBe(false)
  loop.setLive(true)
  expect(draw).toHaveBeenCalledTimes(2)
  expect(loop.pending()).toBe(true)
  // 已经排了帧时，补画请求并进下一帧。
  loop.invalidate()
  expect(draw).toHaveBeenCalledTimes(2)
  // 改尺寸、换主题不能等：已经排了帧也立刻同步画一帧，而且不多排一帧。
  loop.redraw()
  expect(draw).toHaveBeenCalledTimes(3)
  expect(frames.size).toBe(1)
  const step = (at: number) => { clock = at; for (const [key, cb] of [...frames]) { frames.delete(key); cb(at) } }
  const wake = () => sleeps.pop()!.run()
  // 画完一帧，离下一帧还有一整帧的时间：不申请显示帧，定一个快到时间才响的定时器。
  step(100)
  expect(draw).toHaveBeenCalledTimes(4)
  expect(frames.size).toBe(0)
  expect(sleeps.map(sleep => Math.round(sleep.ms))).toEqual([Math.round(FRAME_MS) - 4])
  expect(loop.pending()).toBe(true)
  // 睡着时又来了补画请求，照样并进下一帧。
  loop.invalidate()
  expect(draw).toHaveBeenCalledTimes(4)
  wake()
  expect(frames.size).toBe(1)
  // 醒早了：没到时间的这一帧不画，接着睡。
  step(100 + FRAME_MS / 2)
  expect(draw).toHaveBeenCalledTimes(4)
  expect(frames.size).toBe(0)
  wake()
  moving = false
  step(200)
  expect(draw).toHaveBeenCalledTimes(5)
  expect(loop.pending()).toBe(false)
  expect(sleeps).toHaveLength(0)
  moving = true
  loop.invalidate()
  expect(loop.pending()).toBe(true)
  // 停下时连定时器一起撤掉。
  step(200)
  expect(frames.size).toBe(0)
  expect(sleeps).toHaveLength(1)
  loop.setLive(false)
  expect(cleared).toHaveBeenCalledTimes(1)
  expect(loop.pending()).toBe(false)
  loop.dispose()
})

it('等待的类型、标题和起始时间取自同一条卡点：最早的是提问就写提问，不把它的时长配给较晚的授权', () => {
  const k1 = session('k1', 'claude', { title: '先问的' }), k2 = session('k2', 'claude', { title: '后批的' })
  const built = model({ sessions: [k1, k2], waiting: [{ session: k2, at: 900, label: '等你批准' }, { session: k1, at: 300, label: '等你选择' }] })
  expect(built.sources[2]!.waiting).toEqual({ count: 2, sessionId: 'k1', title: '先问的', since: 300, label: '等你选择' })
  const one = mountWave(model({ sessions: [k1], waiting: [{ session: k1, at: T0 - 65_000, label: '等你确认计划' }] }), { detailed: true })
  expect(one.context.texts.some(({ text }) => text === '等你确认计划 · 先问的 · 1 分 05 秒')).toBe(true)
  expect(one.host.querySelector('[data-kind="wait"]')!.textContent).toMatch(/\d\d:\d\d 起 · 等你确认计划$/u)
  one.unmount(); cleanup()
  // 多条时类型可能不同，画布只写「等你处理」和条数。
  const many = mountWave(model({ sessions: [k1, k2], waiting: [{ session: k2, at: T0 - 5000, label: '等你批准' }, { session: k1, at: T0 - 65_000, label: '等你选择' }] }))
  expect(many.context.texts.some(({ text }) => text === '等你处理 · 2 件 · 1 分 05 秒')).toBe(true)
  expect(many.context.texts.some(({ text }) => text.includes('等你批准'))).toBe(false)
})

it('等待和出错的标注不盖住左边的名字：放不下先截标题，再放不下就不写标题，时长一直留着', () => {
  const k1 = session('k1', 'claude', { title: '订单列表离线时也要能打开' })
  const context = { ...fakeCanvas(), measureText: (text: string) => ({ width: [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 12 : 7), 0) }) } as unknown as CanvasRenderingContext2D
  const frame = { height: 260, now: T0, epoch: T0 - 60_000, spikes: [], still: false, palette, model: model({ sessions: [k1], waiting: [{ session: k1, at: T0 - 727_000, label: '等你选择' }], errors: [] }) }
  const written = [1426, 666, 566, 526].map(width => {
    const scene = waveScene(context, { ...frame, width } as unknown as WaveFrame), text = scene.rows[2]!.waitText!
    expect(context.measureText(text).width + 8 + 14).toBeLessThanOrEqual(Math.max(scene.layout.xr - scene.layout.xl, 0))
    return text
  })
  expect(written).toEqual(['等你选择 · 订单列表离线时也要能打开 · 12 分 07 秒', '等你选择 · 订单列表离线时也要能打开 · 12 分 07 秒', '等你选择 · 订单列表离线时… · 12 分 07 秒', '等你选择'])
})

it('同名会话的标注先截名字，开始时间写全；实在放不下就整段不写时间，不留半截', () => {
  const title = '把首页的按钮放大再把字体换掉顺便改一下颜色', error = session('e', 'codex', { title }), wait = session('w', 'claude', { title })
  const context = { ...fakeCanvas(), measureText: (text: string) => ({ width: [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 12 : 6.8), 0) }) } as unknown as CanvasRenderingContext2D
  const built = model({ sessions: [error, wait], started: item => item === error ? '09:05:07 开始' : '昨天 09:05 开始',
    errored: [{ session: error, since: T0 - 180_000 }], waiting: [{ session: wait, at: T0 - 65_000, label: '等你批准' }] })
  const tags = (width: number) => {
    const scene = waveScene(context, { width, height: 260, now: T0, epoch: T0 - 60_000, spikes: [], still: false, palette, model: built } as unknown as WaveFrame)
    for (const text of [scene.rows[0]!.errorText!, scene.rows[2]!.waitText!]) expect(context.measureText(text).width).toBeLessThanOrEqual(scene.layout.xr - scene.layout.xl - 26)
    return [scene.rows[0]!.errorText!, scene.rows[2]!.waitText!]
  }
  const full = '把首页的按钮放大再把字体换掉顺便改…'
  expect([450, 586, 666, 1426].map(tags)).toEqual([
    ['出错 · 把首页… · 09:05:07 开始 · 3 分钟前', '等你批准 · 把首页的按钮放大再… · 1 分 05 秒'],
    ['出错 · 把首页的… · 09:05:07 开始 · 3 分钟前', '等你批准 · 把首页的按钮放大再… · 1 分 05 秒'],
    ['出错 · 把首页的按钮放大再把… · 09:05:07 开始 · 3 分钟前', '等你批准 · 把首页的按钮… · 昨天 09:05 开始 · 1 分 05 秒'],
    [`出错 · ${full} · 09:05:07 开始 · 3 分钟前`, `等你批准 · ${full} · 昨天 09:05 开始 · 1 分 05 秒`],
  ])
  // 从宽到窄每一档都不留半截时间。
  for (let width = 700; width >= 300; width -= 5) for (const text of tags(width)) {
    if (/\d\d:|昨|开/u.test(text)) expect.soft(text, String(width)).toMatch(/ · (?:09:05:07|昨天 09:05) 开始 · /u)
  }
})

it('没关联到会话的中台请求在“全部”视图里计入“等你”，标成自动化中台；筛选到某一家时不算', () => {
  const waiting = [{ at: T0 - 30_000, label: '等你处理', title: '要不要发读书周报' }]
  expect(model({ waiting }).unlinked).toBeUndefined()
  const built = model({ waiting, unlinked: true })
  expect(built.unlinked).toEqual({ count: 1, title: '要不要发读书周报', since: T0 - 30_000, label: '等你处理' })
  expect(dispatchSignature(built)).not.toBe(dispatchSignature(model()))
  const wave = mountWave(built)
  // 平时页面上别处已经写了，这里不重复；放大了才写。
  expect(wave.host.querySelector('[data-kind="wait"]')).toBeNull()
  wave.set({ detailed: true })
  const cell = wave.host.querySelector('[data-kind="wait"]')!
  expect(cell.hasAttribute('data-on')).toBe(true)
  expect(cell.querySelector('b')!.textContent).toBe('1')
  expect(cell.textContent).toContain('自动化中台')
  expect(cell.textContent).toContain('要不要发读书周报')
  expect(wave.context.texts.some(({ text }) => text === '自动化中台 · 等你处理 · 30 秒')).toBe(true)
  expect(wave.host.querySelector('canvas')!.getAttribute('aria-label')).toContain('等你处理 1')
})

it('出错和“需要关注”用同一份清单：只认错误项，运行中的不算，每个会话取最近一条；没有可靠时间就不写几点和多久', () => {
  const s1 = session('s1', 'codex'), s2 = session('s2', 'codex'), s3 = session('s3', 'claude'), s4 = session('s4', 'claude')
  const errored = erroredSessions([
    { session: s1, issue: { kind: 'error', at: 900 } }, { session: s1, issue: { kind: 'error', at: 500 } },
    { session: s2, issue: { kind: 'approval', at: 800 } }, { session: s3, issue: { kind: 'error', at: 700 } },
    { session: s4, issue: { kind: 'error', at: 600, timeRecorded: false } }, { session: session('s5', 'claude'), issue: { kind: 'error', at: 0 } },
  ], new Set(['s3']))
  expect(errored.map(item => [item.session.id, item.since])).toEqual([['s1', 900], ['s4', null], ['s5', null]])
  const wave = mountWave(model({ sessions: [s4], errored: [{ session: s4, since: null }] }))
  const cell = wave.host.querySelector('[data-kind="error"]')!
  expect(cell.querySelector('b')!.textContent).toBe('1')
  expect(cell.textContent).not.toMatch(/\d\d:\d\d/u)
  expect(cell.textContent).not.toMatch(/\d\d:\d\d/u)
  expect(wave.context.texts.some(({ text }) => text === '出错 · s4 的会话')).toBe(true)
  expect(wave.context.texts.some(({ text }) => text.includes('前'))).toBe(false)
})

it('汇总行等待按最久优先、出错按最新优先，没记时间的排最后', () => {
  const c = session('c', 'codex', { title: '刚开始等' }), k = session('k', 'claude', { title: '等了一小时' }), a = session('a', 'antigravity', { title: '没记时间' })
  const wave = mountWave(model({
    waiting: [{ session: c, at: T0 - 2000, label: '等你批准' }, { session: k, at: T0 - 3_600_000, label: '等你批准' }, { session: a, at: null, label: '等你回答' }],
    errored: [{ session: c, since: null }, { session: a, since: T0 - 1000 }, { session: k, since: T0 - 500 }],
  }), { detailed: true })
  const wait = wave.host.querySelector('[data-kind="wait"]')!, error = wave.host.querySelector('[data-kind="error"]')!
  expect(wait.querySelector('b')!.textContent).toBe('3')
  expect(wait.textContent).toContain('Claude Code · 等了一小时')
  expect(wait.textContent).not.toContain('刚开始等')
  expect(error.textContent).toContain('Claude Code · 等了一小时')
  expect(error.textContent).not.toContain('Antigravity · 没记时间')
})

it('没匹配到对话的运行进程计入总运行数，没对上对话的数量放悬停提示，不出现 0 +1 或 +1 未关联', () => {
  const wave = mountWave(dispatchModel({ order, names, catalog: [], sessions: [], running: { codex: 1, antigravity: 0, claude: 0 }, loose: { codex: 1 }, active: 1,
    errored: [], waiting: [], events: [], eventCount: 0 }))
  const sources = wave.host.querySelector<HTMLElement>('[data-dispatch-sources]')!
  expect(sources.textContent).toBe('运行中 1')
  expect(sources.getAttribute('title')).toContain('其中 1 个没对上对话记录')
  const texts = wave.context.texts.map(({ text }) => text)
  expect(texts).toContain('1')
  expect(texts.some(text => text.includes('未关联') || /\+1/u.test(text))).toBe(false)
  expect(texts.some(text => /1 ?\/ ?0/u.test(text)) || /1 ?\/ ?0/u.test(wave.host.textContent!)).toBe(false)
  // 进程在跑，波形照样起伏。
  expect(wave.host.dataset.moving).toBe('true')
  expect(wave.host.querySelector('canvas')!.getAttribute('aria-label')).toContain('其中 1 个没对上对话记录')
})

// 防什么：平时列最近记录，会和正下方的事件栏把同一批步骤写两遍。
it('只有放大查看时列出最近记录，时间写成 时:分:秒；平时不列，不管有没有人在干活', () => {
  const at = new Date(2026, 11, 9, 14, 3, 5).getTime(), events = { events: [event('e', 0, at)], eventCount: 1 }
  const big = mountWave(model(events), { detailed: true })
  expect(big.host.querySelector('[aria-label="最近记录"] li')!.textContent).toBe('14:03:05 Codex 编辑 a.ts')
  big.unmount()
  const idle = mountWave(model(events))
  expect(idle.host.querySelector('[aria-label="最近记录"]')).toBeNull()
  idle.unmount()
  expect(mountWave(running(1, events)).host.querySelector('[aria-label="最近记录"]')).toBeNull()
})

it('没在干活的一道收成一窄条，地方让给在干活的；都闲着就平分', () => {
  const [codex, antigravity, claude] = waveRows(400, [true, false, false]).rows
  expect(codex!.tall).toBe(46)
  expect(antigravity!.tall).toBe(claude!.tall)
  expect(antigravity!.tall).toBeGreaterThan(3 * codex!.tall)
  expect(new Set(waveRows(400, [true, true, true]).rows.map(row => row.tall)).size).toBe(1)
  // 收窄的那一道写“待命”和上次有动静的时刻；忙着的写运行数。
  const last = new Date(T0); last.setHours(9, 6, 0, 0)
  const wave = mountWave(running(2, { last: { claude: last.getTime() } }))
  const texts = wave.context.texts.map(({ text }) => text)
  expect(texts).toEqual(expect.arrayContaining(['2', '运行中', '待命', '上次 09:06']))
  // 刚才还在跑的，等那一段滚出画面才收窄。
  const scene = (at: number, still = false) => waveScene(fakeCanvas() as unknown as CanvasRenderingContext2D, { width: 600, height: 266, now: at, epoch: T0, still, palette, model: model(), spikes: [], runs: [[{ at: 0, active: 1 }, { at: T0, active: 0 }], [], []] })
  expect(scene(T0 + 1000).rows.map(row => row.quiet)).toEqual([false, true, true])
  expect(scene(T0 + 60_000).rows.map(row => row.quiet)).toEqual([true, true, true])
  // 停着的画面不会再变，等不到它滚出去，直接按现在分。
  expect(scene(T0 + 1000, true).rows.map(row => row.quiet)).toEqual([true, true, true])
})

it('最窄的画面里名字也写在波形上：待命那行让开名字，写得下多少写多少', () => {
  const last = new Date(T0); last.setHours(9, 6, 0, 0)
  const draw = (width: number) => {
    const context = fakeCanvas(), placed: { text: string; from: number; to: number }[] = []
    context.fillText = function (this: typeof context, text: string, x = 0) {
      const wide = text.length * 6, from = this.textAlign === 'right' ? x - wide : x
      placed.push({ text, from, to: from + wide })
    } as typeof context.fillText
    drawWave(context as unknown as CanvasRenderingContext2D, { width, height: 200, now: T0, epoch: T0 - 5000, still: false, palette, model: running(1, { last: { antigravity: last.getTime() } }), spikes: [] })
    const name = placed.find(({ text }) => text === 'Antigravity · 0')!, idle = placed.filter(({ text }) => /^(?:待命|上次)/u.test(text) && !text.includes('Codex'))
    return { name, idle }
  }
  const wide = draw(300), narrow = draw(210), least = draw(150)
  expect(wide.idle.map(({ text }) => text)).toContain('待命 · 上次 09:06')
  expect(narrow.idle.map(({ text }) => text)).toContain('上次 09:06')
  for (const { name, idle } of [wide, narrow, least]) for (const { from } of idle) expect(from).toBeGreaterThan(name.to)
  // 小旗滚到名字底下就不写字，不会从名字后面露出半截；没滚到的照常写。
  const flags = (age: number) => {
    const context = fakeCanvas()
    drawWave(context as unknown as CanvasRenderingContext2D, { width: 235, height: 200, now: T0, epoch: T0 - 9000, still: false, palette, model: running(1), spikes: [{ at: T0 - age, source: 0, text: '跑测试' }] })
    return context.texts.some(({ text }) => text === '跑测试')
  }
  expect([flags(2000), flags(5500)]).toEqual([true, false])
})

it('波形矮的时候不写小旗的字，免得和上面的时刻叠在一起', () => {
  const written = (height: number) => {
    const context = fakeCanvas()
    drawWave(context as unknown as CanvasRenderingContext2D, { width: 440, height, now: T0, epoch: T0 - 9000, still: false, palette, model: running(1), spikes: [{ at: T0 - 5000, source: 0, text: '跑测试' }] })
    return context.texts.some(({ text }) => text === '跑测试')
  }
  expect([written(130), written(266)]).toEqual([false, true])
})

/** 画布上的一块：文字按字号、方框按边框算上下左右。 */
type Box = { what: string; left: number; right: number; top: number; bottom: number }
/** 画一帧，记下每段字和每个带框标注占的地方。字宽按等宽字体算：汉字和字号一样宽，其余 0.6 倍。 */
/** 量过的字宽是记着的，别的测试用另一种算法量过；重新装一份，不拿它们的数。 */
async function freshDraw() { vi.resetModules(); return await import('../../src/renderer/workbench/dispatch/draw.ts') }
function drawnBoxes(draw: Awaited<ReturnType<typeof freshDraw>>, width: number, height: number, built: DispatchModel, spikes: { at: number; source: number; text: string }[] = []) {
  const context = fakeCanvas(), texts: Box[] = [], frames: Box[] = []
  const size = (c: typeof context) => Number(/(\d+)px/u.exec(c.font)![1])
  const wide = (c: typeof context, text: string) => [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 1 : 0.6), 0) * size(c)
  context.measureText = function (this: typeof context, text: string) { return { width: wide(this, text) } } as typeof context.measureText
  context.fillText = function (this: typeof context, what: string, x = 0, y = 0) {
    const w = wide(this, what), left = this.textAlign === 'right' ? x - w : x
    texts.push({ what, left, right: left + w, top: y - size(this) / 2, bottom: y + size(this) / 2 })
  } as typeof context.fillText
  context.strokeRect = function (x: number, y: number, w: number, h: number) { if (h === 17) frames.push({ what: '框', left: x, right: x + w, top: y, bottom: y + h }) } as unknown as typeof context.strokeRect
  const frame = { width, height, now: T0, epoch: T0 - 60_000, still: false, palette, model: built, spikes }
  draw.drawWave(context as unknown as CanvasRenderingContext2D, frame)
  return { texts, frames, scene: draw.waveScene(context as unknown as CanvasRenderingContext2D, frame) }
}
const overlap = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

// 防什么：面板拖矮以后三道波形挤到一起，右边的大号数字、“运行中”和“+N 未关联”互相压住，看不清。
it('画布从 60 到 700 高，三家都有没关联的进程时，读数、名字和标注都不重叠，也不伸到别家那一道和画布外面', async () => {
  const draw = await freshDraw()
  const loose = { codex: 1, antigravity: 2, claude: 1 }, counts = { codex: 13, antigravity: 3, claude: 2 }
  const wait = session('w', 'claude', { title: '首页欢迎语改短' }), error = session('e', 'claude', { title: '借书页打不开' })
  const last = { codex: T0 - 600_000, antigravity: T0 - 700_000, claude: T0 - 800_000 }
  const cases: [string, DispatchModel][] = [
    ['都在忙', model({ running: counts, loose, active: 18 })],
    ['又等又出错', model({ sessions: [wait, error], running: counts, loose, active: 18, waiting: [{ session: wait, at: T0 - 65_000, label: '等你批准' }], errored: [{ session: error, since: T0 - 180_000 }] })],
    ['只有一家忙', model({ running: { codex: 1, antigravity: 0, claude: 0 }, active: 1, last })],
    ['都闲着', model({ last })],
  ]
  for (const [name, built] of cases) for (const width of [270, 320, 345, 479, 528, 597, 850]) for (let height = 60; height <= 700; height++) {
    const { texts, frames, scene } = drawnBoxes(draw, width, height, built, [{ at: T0 - 5000, source: 0, text: '跑测试' }])
    const where = `${name}，${width}×${height}`, { layout: L, rows } = scene
    // 逐帧滚动的字（小旗、整 5 秒的时刻）会从波形上滚过去，另有测试守着，这里只看钉住的字。
    const fixed = texts.filter(({ what }) => what !== '跑测试' && !/^\d\d:\d\d:\d\d$/u.test(what))
    for (const box of [...fixed, ...frames]) {
      if (box.left < 0 || box.right > width || box.top < 0 || box.bottom > height) throw new Error(`${where}：“${box.what}”伸到画布外面`)
      const row = rows.find(item => Math.abs(item.cy - (box.top + box.bottom) / 2) <= item.tall / 2)
      const lane = row && box.top < L.bottom && (box.top + box.bottom) / 2 > L.top
      if (lane && (box.top < row.cy - row.tall / 2 - 0.5 || box.bottom > row.cy + row.tall / 2 + 0.5)) throw new Error(`${where}：“${box.what}”伸到别家那一道`)
    }
    for (const [n, a] of fixed.entries()) for (const b of fixed.slice(n + 1)) if (overlap(a, b)) throw new Error(`${where}：“${a.what}”和“${b.what}”叠在一起`)
    for (const [n, a] of frames.entries()) for (const b of frames.slice(n + 1)) if (overlap(a, b)) throw new Error(`${where}：两个标注框叠在一起`)
  }
  // 说明离刻度尺留出空，不贴着。
  const { texts, scene } = drawnBoxes(draw, 600, 260, cases[0]![1])
  const gap = texts.find(({ what }) => what.startsWith('起伏'))!.top - (scene.layout.bottom + 12)
  expect(gap).toBeGreaterThanOrEqual(6)
  expect(gap).toBeLessThanOrEqual(8)
})

it('一道很矮时右边的读数并成一行，直接写总的运行数', async () => {
  const draw = await freshDraw()
  const built = model({ running: { codex: 2, antigravity: 1, claude: 1 }, loose: { codex: 1 }, active: 4 })
  const words = (height: number) => drawnBoxes(draw, 600, height, built).texts.map(({ what }) => what)
  expect(words(110)).toEqual(expect.arrayContaining(['2 运行中', '1 运行中']))
  expect(words(174)).toEqual(expect.arrayContaining(['2', '运行中']))
  expect(words(110).join(' ')).not.toContain('未关联')
  expect(words(174).join(' ')).not.toContain('未关联')
})

it('三家的波形各用各的颜色，写字一律用墨色', () => {
  const context = fakeCanvas(), strokes: string[] = []
  context.stroke = function (this: typeof context) { strokes.push(this.strokeStyle) }
  drawWave(context as unknown as CanvasRenderingContext2D, { width: 600, height: 266, now: T0, epoch: T0 - 5000, still: false, palette, model: busy(), spikes: [{ at: T0 - 2000, source: 0, text: '编辑 a.ts' }] })
  for (const color of palette.agents) expect(strokes).toContain(color)
  expect(context.texts.filter(({ color }) => palette.agents.includes(color))).toEqual([])
})

it('近 30 分钟一步都没有时只写一句话，不留一整块空图', () => {
  const wave = mountWave(model(), { activity: [{ at: T0, counts: [0, 0, 0], errors: 0 }] }), chart = wave.host.querySelector('section[aria-label^="近 30 分钟的活动"]')!
  expect(chart.textContent).toBe('近 30 分钟没有新的步骤')
})

it('近 30 分钟的活动按家分色、写总数；鼠标移到哪一格就换成那一格的数，移开换回来', () => {
  const start = new Date(2026, 11, 9, 14, 0, 0).getTime()
  const activity = Array.from({ length: 60 }, (_, i): ActivitySlot => ({ at: start + i * 30_000, counts: i === 10 ? [2, 0, 5] : i === 59 ? [1, 0, 0] : [0, 0, 0], errors: i === 10 ? 1 : 0 }))
  const wave = mountWave(running(1), { activity }), chart = wave.host.querySelector('section[aria-label^="近 30 分钟的活动"]')!
  expect(chart.getAttribute('aria-label')).toBe('近 30 分钟的活动：Codex 3 步，Antigravity 0 步，Claude Code 5 步，过程中报错 1 次')
  const head = () => [...chart.querySelector('header')!.children].map(item => item.textContent)
  expect(head()).toEqual(['近 30 分钟的步数', 'Codex 3', 'Antigravity 0', 'Claude Code 5', '过程报错 1'])
  const bars = chart.querySelector<HTMLElement>('header + div')!
  expect([...bars.children[10]!.children].map(bar => [bar.getAttribute('data-agent'), (bar as HTMLElement).style.height])).toEqual([['codex', `${2 / 7 * 100}%`], ['claude', `${5 / 7 * 100}%`]])
  expect(bars.children[10]!.hasAttribute('data-error')).toBe(true)
  bars.getBoundingClientRect = () => ({ left: 0, width: 600 }) as DOMRect
  // jsdom 没有 PointerEvent，用鼠标事件带上坐标。
  fireEvent(bars, new MouseEvent('pointermove', { bubbles: true, clientX: 105 }))
  expect(head()).toEqual(['14:05:00 起半分钟', 'Codex 2', 'Antigravity 0', 'Claude Code 5', '过程报错 1'])
  fireEvent(bars, new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
  expect(head()[0]).toBe('近 30 分钟的步数')
  expect(chart.querySelector('footer')!.textContent).toBe('14:0014:1014:20现在')
  // 只有一两步时不拉到顶。
  expect((bars.children[59]!.firstElementChild as HTMLElement).style.height).toBe(`${1 / 7 * 100}%`)
})

it('会话标题用宿主给的脱敏显示名；文字后补全了画面跟着变', () => {
  const built = model({ sessions: [session('c', 'codex', { title: 'rollout-1.jsonl' })], title: () => '  修复 清单  ', errored: [{ session: session('c', 'codex'), since: 5 }] })
  expect(built.sources[0]!.error!.title).toBe('修复 清单')
  const before = model({ events: [event('e', 0, T0, '读取文件')], eventCount: 1 }), after = model({ events: [event('e', 0, T0, '读取 a.ts')], eventCount: 1 })
  expect(dispatchSignature(before)).not.toBe(dispatchSignature(after))
  const wave = mountWave(before, { detailed: true })
  wave.set({ model: after })
  expect(wave.host.textContent).toContain('读取 a.ts')
  wave.context.texts.length = 0
  wave.set({ foreground: false })
  expect(wave.context.texts.some(({ text }) => text === '读取 a.ts')).toBe(false)
})

it('波形按时刻画历史：会话结束后刚才那一段还留着起伏并继续滚出去，启动之前的那一段是平的', () => {
  const runs = [{ at: 0, active: 0 }, { at: 1000, active: 2 }, { at: 5000, active: 0 }]
  expect([500, 1000, 4999, 5000, 9000].map(at => activeAt(runs, at, 7))).toEqual([0, 2, 2, 0, 0])
  expect(activeAt(undefined, 500, 7)).toBe(7)
  const { seconds } = waveSpan(600)
  expect(waveMoving({ model: model(), spikes: [], now: 6000, runs: [runs] }, seconds)).toBe(true)
  expect(waveMoving({ model: model(), spikes: [], now: 5000 + waveWindow(seconds) + 1, runs: [runs] }, seconds)).toBe(false)
  // 画出来：同一帧里，结束前的那一段有起伏，结束后的是平的。
  const ys: number[][] = []
  const context = fakeCanvas()
  Object.assign(context, { beginPath() { ys.push([]) }, lineTo(_x: number, y: number) { ys.at(-1)!.push(y) } })
  const frame = { width: 600, height: 266, epoch: 0, still: false, palette, model: model(), spikes: [] }
  const swing = (lists: number[][]) => Math.max(...lists.filter(list => list.length > 100).map(list => Math.max(...list) - Math.min(...list)))
  drawWave(context as unknown as CanvasRenderingContext2D, { ...frame, now: 8000, runs: [[{ at: 0, active: 2 }, { at: 5000, active: 0 }], [], []] })
  expect(swing(ys)).toBeGreaterThan(8)
  ys.length = 0
  drawWave(context as unknown as CanvasRenderingContext2D, { ...frame, now: 8000 })
  expect(swing(ys)).toBeLessThan(4)
  // 装进面板：运行数归零后不马上停，等那一段滚出画面才停。
  const wave = mountWave(running(2))
  wave.run(1000)
  wave.set({ model: model() })
  expect(wave.host.dataset.moving).toBe('true')
  expect(wave.run(3000)).toBeGreaterThan(55)
  wave.run(waveWindow(seconds))
  expect(wave.frames.size).toBe(0)
  expect(wave.host.dataset.moving).toBe('false')
})

it('输出计数从 0 涨到 1 也冒尖峰；同一批的多条新记录各冒一个；刚看到的会话只当现状', () => {
  const c = session('c', 'codex'), fresh = session('n', 'codex', { liveActivityCount: 5 })
  const wave = mountWave(model({ sessions: [c] }))
  wave.set({ model: model({ sessions: [{ ...c, liveActivityCount: 1 }] }) })
  expect(wave.host.dataset.pulses).toBe('1')
  wave.set({ model: model({ sessions: [{ ...c, liveActivityCount: 1 }, fresh] }) })
  expect(wave.host.dataset.pulses).toBe('1')
  wave.set({ model: model({ sessions: [{ ...c, liveActivityCount: 1 }, fresh], events: [event('e1', 0, T0 - 2000, '编辑 a.ts'), event('e2', 0, T0 - 500, '编辑 b.ts')], eventCount: 2 }) })
  expect(wave.host.dataset.pulses).toBe('3')
  expect(wave.host.dataset.pulseSources).toBe('0')
})

it('“已见”基线用全部来源维护：被筛选挡住时到的记录，切回来不算新的；范围变了的那一轮也不冒尖峰', () => {
  const hidden = { ...event('claude-1', 2, T0), shown: false }
  const wave = mountWave(model({ scope: 'codex' }))
  wave.set({ model: model({ scope: 'codex', fresh: [hidden] }) })
  expect(wave.host.dataset.pulses).toBeUndefined()
  // 切回“全部”：这条记录第一次显示出来，但它早就到了。
  wave.set({ model: model({ scope: 'all', events: [event('claude-1', 2, T0)], eventCount: 1, fresh: [{ ...hidden, shown: true }] }) })
  expect(wave.host.dataset.pulses).toBeUndefined()
  // 范围变化的同一轮里带进来的记录一律只进基线。
  wave.set({ model: model({ scope: 'codex', fresh: [{ ...hidden, shown: true }, { ...event('codex-1', 0, T0), shown: true }] }) })
  expect(wave.host.dataset.pulses).toBeUndefined()
  wave.set({ model: model({ scope: 'codex', fresh: [{ ...event('codex-2', 0, T0), shown: true }] }) })
  expect(wave.host.dataset.pulses).toBe('1')
  expect(dispatchActivity(model({ scope: 'a' }))).not.toBe(dispatchActivity(model({ scope: 'b' })))
})

it.each([95, 120, 144])('%iHz 屏幕上 10 秒不超过 200 帧左右：按累计时间预算，不靠放宽几毫秒', hz => {
  const wave = mountWave(running(1))
  const frames = wave.run(10_000, hz)
  expect(frames).toBeLessThanOrEqual(201)
  expect(frames).toBeGreaterThanOrEqual(193)
})

it('滚出视口后不画也不认新记录，只更新基线；回到视口补画一帧并接着播', () => {
  const wave = mountWave(running(1))
  wave.screen(false)
  expect(wave.frames.size).toBe(0)
  const mark = wave.drawn()
  wave.set({ model: running(2, { events: [event('e', 0, T0)], eventCount: 1 }) })
  wave.resize(500, 240)
  expect(wave.run(5000)).toBe(0)
  expect(mark.since()).toBe(0)
  expect(wave.host.dataset.pulses).toBeUndefined()
  wave.screen(true)
  expect(mark.since()).toBe(1)
  expect(wave.frames.size).toBe(1)
  expect(wave.host.dataset.pulses).toBeUndefined()
  // 回来以后到的才算新记录。
  wave.set({ model: running(2, { events: [event('e2', 0, T0 + 5000), event('e', 0, T0)], eventCount: 2 }) })
  expect(wave.host.dataset.pulses).toBe('1')
})

it('播放中改尺寸或切主题，不等下一帧，立刻同步重画', () => {
  const wave = mountWave(running(1), { night: true })
  wave.run(200)
  expect(wave.frames.size).toBe(1)
  const mark = wave.drawn()
  wave.resize(640, 300)
  expect(mark.since()).toBe(1)
  wave.set({ night: false })
  expect(mark.since()).toBe(2)
  expect(wave.context.clears.at(-1)).toBe('rgb(247, 246, 242)')
  expect(wave.frames.size).toBe(1)
})

it('减少动态效果时不认新记录：输出一直在涨也不重画；静止画面里名字不因新记录反白', () => {
  const c = session('c', 'codex', { liveActivityCount: 1 })
  const wave = mountWave(running(1, { sessions: [c] }), { reduced: true })
  const mark = wave.drawn()
  for (let count = 2; count < 12; count++) wave.set({ model: running(1, { sessions: [{ ...c, liveActivityCount: count }] }) })
  expect(mark.since()).toBe(0)
  expect(wave.host.dataset.pulses).toBeUndefined()
  wave.set({ model: running(1, { sessions: [{ ...c, liveActivityCount: 12 }], events: [event('e', 0, T0)], eventCount: 1 }) })
  expect(mark.since()).toBe(1)
  expect(wave.host.dataset.pulses).toBeUndefined()
  const name = (still: boolean) => {
    const context = fakeCanvas()
    drawWave(context as unknown as CanvasRenderingContext2D, { width: 600, height: 266, now: T0, epoch: T0 - 5000, still, model: model(), spikes: [{ at: T0 - 50, source: 0 }],
      palette })
    return context.texts.find(({ text }) => text === 'Codex')!.color
  }
  expect(name(false)).toBe('#000')
  expect(name(true)).toBe('#fff')
})

it('换了筛选或搜索范围，上一范围留下的尖峰和文件名一并清掉', () => {
  const wave = mountWave(running(1, { scope: 'all' }))
  wave.set({ model: running(1, { scope: 'all', events: [event('codex-x', 0, T0, '编辑 codex.ts')], eventCount: 1 }) })
  expect(wave.host.dataset.pulses).toBe('1')
  wave.context.texts.length = 0
  wave.run(3000)
  expect(wave.context.texts.some(item => item.text === '编辑 codex.ts')).toBe(true)
  wave.set({ model: running(1, { scope: 'claude' }) })
  wave.context.texts.length = 0
  wave.run(500)
  expect(wave.context.texts.some(item => item.text.includes('codex.ts'))).toBe(false)
})

it('一分钟内超过 512 条记录也不会把还新鲜的记录挤出“已见”，不重复冒尖峰', () => {
  const many = Array.from({ length: 600 }, (_, i) => ({ ...event('k' + i, 0, T0 - i * 10), shown: true }))
  const wave = mountWave(running(1, { fresh: many }))
  wave.set({ model: running(1, { fresh: many }) })
  wave.set({ model: running(1, { fresh: many, focused: 'codex' }) })
  expect(wave.host.dataset.pulses).toBeUndefined()
})

// —— 以下守着耗电：每帧做的事不能悄悄变多 ——

it('连续播放时每帧的画布调用有上限：文字和量字宽不每帧重来，不动的部分整块贴', () => {
  const wave = mountWave(busy())
  wave.run(1000)
  const c = wave.context
  c.texts.length = 0; c.lines = 0; c.images = 0; c.measures = 0
  const frames = wave.run(5000)
  expect(frames).toBeGreaterThanOrEqual(95)
  // 不缓存时每帧要写 30 来处字；缓存后只有每秒变一次的时钟、时长和闪烁翻面时才重写，摊到每帧几处，外加滚动的时间标。
  expect(c.texts.length / frames, '每帧写字的次数变多了：不随波形滚动的文字应该画在 layers.ts 的离屏层里，内容变了才重画').toBeLessThanOrEqual(9)
  expect(c.measures / frames, '每帧都在量字宽：同样的字只量一次（draw.ts 的 measure）').toBeLessThanOrEqual(0.2)
  // 底层和顶层各贴一次。
  expect(c.images / frames).toBe(2)
  // 波形折线的点数只跟波形区的宽度有关：主波形 2 像素一点，3 道余影 4 像素一点，阴影最密 2 像素一条。
  const { xl, xr } = waveSpan(600), width = xr - xl
  expect(c.lines / frames, '每帧的折线点数超了：取样间隔按像素定，不要随数据量增长').toBeLessThanOrEqual(3 * (width / 2 + width / 4 * 3 + width / 2) + 220)
  // 作为对照：不缓存的画法每帧写的字是它的好几倍。
  const direct = fakeCanvas()
  drawWave(direct as unknown as CanvasRenderingContext2D, { width: 600, height: 266, now: T0, epoch: T0 - 5000, still: false, model: busy(), spikes: [],
    palette })
  expect(direct.texts.length).toBeGreaterThan(3 * c.texts.length / frames)
})

it('算过的波形值接着用：相邻两帧只新算刚滚进来的那几个点，尖峰或运行数变了才整段重算', () => {
  const c = fakeCanvas() as unknown as CanvasRenderingContext2D
  const base = { width: 600, height: 266, epoch: T0 - 60_000, still: false, model: busy(), spikes: [] as { at: number; source: number }[], palette }
  const memo = createWaveMemo()
  const size = () => memo.rows.reduce((n, row) => n + row.size, 0)
  paintScroll(c, waveScene(c, { ...base, now: T0 }, memo))
  const first = size()
  expect(first).toBeGreaterThan(600)
  // 过了一帧（50 毫秒，波形走了不到 2 像素）：每家每道线新算一两个点。
  paintScroll(c, waveScene(c, { ...base, now: T0 + 50 }, memo))
  expect(size() - first, '每帧新算的波形值太多：取样点要钉在时间轴上跟着波形走，才能接着用上一帧算好的').toBeLessThanOrEqual(3 * 4 * 3)
  // 同一时刻再画一遍，一个都不用新算。
  const again = size()
  paintScroll(c, waveScene(c, { ...base, now: T0 + 50 }, memo))
  expect(size()).toBe(again)
  // 来了尖峰，已经算过的那一段会变，整段作废重算。
  const key = memo.key
  paintScroll(c, waveScene(c, { ...base, now: T0 + 100, spikes: [{ at: T0, source: 0 }] }, memo))
  expect(memo.key).not.toBe(key)
  expect(size()).toBeLessThanOrEqual(first + 40)
  // 记着的和现算的画出来一样。
  const plain = waveScene(c, { ...base, now: T0 + 100, spikes: [{ at: T0, source: 0 }] }), cached = waveScene(c, { ...base, now: T0 + 100, spikes: [{ at: T0, source: 0 }] }, memo)
  for (const q of [59.3, 60, 60.05, 60.31]) expect(cached.rows[0]!.level(q)).toBe(plain.rows[0]!.level(q))
  // 长时间没有任何变化也不会越记越多。
  for (let ms = 150; ms < 120_000; ms += 50) paintScroll(c, waveScene(c, { ...base, now: T0 + ms, spikes: [{ at: T0, source: 0 }] }, memo))
  expect(Math.max(...memo.rows.map(row => row.size))).toBeLessThan(6000)
})

it('没有离屏画布时退回直接画，画面照出', () => {
  const real = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const element = real(tag)
    if (tag === 'canvas') (element as HTMLCanvasElement).getContext = (() => null) as HTMLCanvasElement['getContext']
    return element
  }) as typeof document.createElement)
  const context = fakeCanvas(), layers = createWaveLayers()
  layers(context as unknown as CanvasRenderingContext2D, { width: 600, height: 266, now: T0, epoch: T0 - 5000, still: false, model: busy(), spikes: [], ratio: 2, revision: 1,
    palette })
  expect(context.clears).toEqual(['#000'])
  expect(context.images).toBe(0)
  expect(context.texts.some(({ text }) => text.startsWith('等你批准'))).toBe(true)
})

it('底层和顶层只在内容变了、过了一秒、闪烁翻面或名字反白变化时重画', () => {
  const context = fakeCanvas(), c = context as unknown as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(c)
  const layers = createWaveLayers()
  const frame = { width: 600, height: 266, epoch: T0 - 5000, still: false, model: busy(), spikes: [], ratio: 2, revision: 1, palette }
  const names = () => context.texts.filter(({ text }) => text === 'Codex').length
  // T0 是整 400 毫秒的倍数：这三帧在同一秒、同一个闪烁相位里。
  layers(c, { ...frame, now: T0 }); layers(c, { ...frame, now: T0 + 50 }); layers(c, { ...frame, now: T0 + 350 })
  expect(names()).toBe(1)
  layers(c, { ...frame, now: T0 + 400 })
  expect(names(), '闪烁翻面').toBe(2)
  layers(c, { ...frame, now: T0 + 1000 })
  expect(names(), '过了一秒').toBe(3)
  layers(c, { ...frame, now: T0 + 1010, revision: 2 })
  expect(names(), '数据变了').toBe(4)
  layers(c, { ...frame, now: T0 + 1020, revision: 2, spikes: [{ at: T0 + 1000, source: 0 }] })
  expect(names(), '名字反白').toBe(5)
  layers(c, { ...frame, now: T0 + 1030, revision: 2, width: 640 })
  expect(names(), '改了尺寸').toBe(6)
  // 每一帧都只清一次底色。
  expect(context.clears).toHaveLength(8)
})

it('波形记忆的键把每个尖峰的时刻和来源、每个运行数变化点逐项写出来：同一毫秒换了来源、时刻和运行数此消彼长都算变了', () => {
  const c = fakeCanvas() as unknown as CanvasRenderingContext2D
  const base = { width: 600, height: 266, epoch: T0 - 60_000, now: T0, still: false, model: busy(), palette }
  const memo = createWaveMemo()
  const keyOf = (more: { spikes?: { at: number; source: number }[]; runs?: { at: number; active: number }[][] }) => { waveScene(c, { ...base, spikes: [], ...more }, memo); return memo.key }
  const flat = [{ at: 0, active: 2 }]
  // 同一毫秒的尖峰从第一家换到第二家：两家的波形都变了。
  const first = keyOf({ spikes: [{ at: T0 - 1000, source: 0 }] })
  const level = waveScene(c, { ...base, spikes: [{ at: T0 - 1000, source: 0 }] }, memo).rows[1]!.level(59.02)
  expect(keyOf({ spikes: [{ at: T0 - 1000, source: 1 }] }), '尖峰换了来源，记着的波形值要作废').not.toBe(first)
  const moved = waveScene(c, { ...base, spikes: [{ at: T0 - 1000, source: 1 }] }, memo)
  expect(moved.rows[1]!.level(59.02)).not.toBe(level)
  expect(moved.rows[1]!.level(59.02)).toBe(waveScene(c, { ...base, spikes: [{ at: T0 - 1000, source: 1 }] }).rows[1]!.level(59.02))
  // 变化点的时刻加 1、运行数减 1，两者之和不变；换到另一家也一样。
  const runs = keyOf({ runs: [[...flat, { at: T0 - 5000, active: 3 }], flat, flat] })
  expect(keyOf({ runs: [[...flat, { at: T0 - 4999, active: 2 }], flat, flat] }), '时刻和运行数要分开写进键里，不能加在一起').not.toBe(runs)
  expect(keyOf({ runs: [flat, [...flat, { at: T0 - 5000, active: 3 }], flat] })).not.toBe(runs)
  // 什么都没变，键不变。
  expect(keyOf({ runs: [[...flat, { at: T0 - 5000, active: 3 }], flat, flat] })).toBe(runs)
})

it('宽屏上波形记忆也只是每滚过一屏清一次：记着的不超过两屏多一点，不是每帧把整张表翻一遍', () => {
  const c = fakeCanvas() as unknown as CanvasRenderingContext2D
  const base = { width: 2800, height: 266, epoch: T0 - 600_000, still: false, model: busy(), spikes: [], palette }
  const memo = createWaveMemo()
  paintScroll(c, waveScene(c, { ...base, now: T0 }, memo))
  const screen = Math.max(...memo.rows.map(row => row.size)), { seconds } = waveSpan(2800)
  expect(screen, '前提：这么宽的画面一屏的取样点超过原先写死的 3000 门槛').toBeGreaterThan(3000)
  let sweeps = 0, swept = memo.swept, most = 0, frames = 0
  // 清理按时刻触发，帧间隔放大到 200 毫秒覆盖的仍是同样 5 分钟，计算量只有四分之一，慢机器上也不超时。
  for (let ms = 200; ms <= 300_000; ms += 200, frames++) {
    paintScroll(c, waveScene(c, { ...base, now: T0 + ms }, memo))
    if (memo.swept !== swept) { swept = memo.swept; sweeps++ }
    most = Math.max(most, ...memo.rows.map(row => row.size))
  }
  expect(sweeps, '清理要按时刻来，每滚过一屏一次').toBeGreaterThan(0)
  expect(sweeps, `${frames} 帧里清了 ${sweeps} 次：不能每帧都扫`).toBeLessThanOrEqual(Math.ceil(300 / seconds) + 1)
  expect(most, '记着的波形值越攒越多').toBeLessThanOrEqual(screen * 2.2)
})

it('等待、出错和“自动化中台”的时长一进位就重画：它们按各自的起点进位，和时钟的整秒不在同一刻', () => {
  const context = fakeCanvas(), c = context as unknown as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(c)
  // 三个起点都不在整秒上：等待在 T0+300 进位，出错在 T0+500，自动化中台在 T0+700。
  const model = running(2, {
    waiting: [{ session: session('k', 'claude'), at: T0 - 191_700, label: '等你批准' }, { at: T0 - 59_300, label: '等你批准' }],
    errored: [{ session: session('a', 'antigravity'), since: T0 - 479_500 }],
    unlinked: true,
  })
  const layers = createWaveLayers()
  const frame = { width: 600, height: 266, epoch: T0 - 5000, still: true, model, spikes: [], ratio: 1, revision: 1, palette }
  const shown = (start: string) => context.texts.filter(({ text }) => text.startsWith(start)).at(-1)?.text
  const all = () => [shown('等你批准'), shown('出错'), shown('自动化中台')]
  layers(c, { ...frame, now: T0 + 250 })
  const before = all()
  expect(before.every(Boolean), '前提：三处时长都画出来了 ' + JSON.stringify(before)).toBe(true)
  // 名字画在底层：它写了几遍，底层就重画了几遍（滚动层的时间标每帧都写，不算）。
  const drawn = () => context.texts.filter(({ text }) => text === 'Codex').length
  let count = drawn()
  layers(c, { ...frame, now: T0 + 290 })
  expect(drawn(), '字没变不重画').toBe(count)
  for (const [at, index] of [[310, 0], [510, 1], [710, 2]] as const) {
    count = drawn()
    layers(c, { ...frame, now: T0 + at })
    expect(drawn(), `T0+${at} 时第 ${index + 1} 处时长进位了，图层要重画`).toBe(count + 1)
    expect(all()[index]).not.toBe(before[index])
  }
})

it('窗口挪到像素密度不同的屏幕上，面板大小没变也换画布的像素数并马上重画；之后改盯新的密度，卸下时不留监听', () => {
  const wave = mountWave(running(2))
  expect([wave.canvas().width, wave.canvas().height]).toEqual([600, 266])
  expect(wave.densityWatches()).toEqual(['(resolution: 1dppx)'])
  const drawn = wave.drawn()
  wave.density(2)
  expect([wave.canvas().width, wave.canvas().height], '密度变了画布要跟着换，否则高分屏上发糊、低分屏上白画四倍像素').toEqual([1200, 532])
  expect(drawn.since()).toBe(1)
  expect(wave.densityWatches(), '原先那条查询只认旧密度，要换一条新的来盯').toEqual(['(resolution: 2dppx)'])
  // 再挪回去照样认；大小和密度都没变时不重画。
  wave.density(1)
  expect([wave.canvas().width, wave.canvas().height]).toEqual([600, 266])
  expect(drawn.since()).toBe(2)
  wave.resize(600, 266)
  expect(drawn.since()).toBe(2)
  wave.unmount()
  expect(wave.densityWatches()).toEqual([])
})
