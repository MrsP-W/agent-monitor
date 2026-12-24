import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ActivityChart, type ActivitySlot } from './ActivityChart.tsx'
import { waveMoving, waveSpan, waveWindow, type WavePalette, type WaveRun, type WaveSpike } from './draw.ts'
import { createWaveLayers } from './layers.ts'
import { createWaveLoop, type WaveLoop } from './loop.ts'
import { bySince, dispatchActivity, dispatchSignature, shortTitle, type DispatchModel, type DispatchNotice } from './model.ts'
import css from './DispatchWave.module.css'

/** 读不到样式变量时用的颜色，和主题里的同名变量一致。 */
const FALLBACK: Record<'day' | 'night', WavePalette> = {
  day: { bg: 'rgb(247, 246, 242)', ink: 'rgb(19, 19, 19)', amber: 'rgb(138, 78, 0)', amberFill: 'rgb(255, 177, 53)', amberInk: 'rgb(50, 30, 6)', red: 'rgb(189, 45, 25)',
    agents: ['rgb(28, 96, 190)', 'rgb(154, 42, 142)', 'rgb(180, 74, 44)'], gain: 1.5 },
  night: { bg: 'rgb(10, 10, 10)', ink: 'rgb(236, 235, 230)', amber: 'rgb(255, 178, 36)', amberFill: 'rgb(255, 182, 70)', amberInk: 'rgb(48, 29, 7)', red: 'rgb(255, 106, 85)',
    agents: ['rgb(79, 141, 240)', 'rgb(199, 99, 180)', 'rgb(224, 122, 85)'], gain: 1 },
}
const VARIABLES = { bg: '--wave-bg', ink: '--wave-ink', amber: '--wave-amber', amberFill: '--wave-amber-fill', amberInk: '--wave-amber-ink', red: '--wave-red' } as const
/** 各家的颜色变量，按编号排：Codex、Antigravity、Claude。 */
const AGENT_VARIABLES = ['--wave-codex', '--wave-ag', '--wave-claude'] as const

function readPalette(element: Element, night: boolean): WavePalette {
  const fallback = FALLBACK[night ? 'night' : 'day'], style = getComputedStyle(element)
  const colors = Object.fromEntries(Object.entries(VARIABLES).map(([key, name]) => [key, style.getPropertyValue(name).trim() || fallback[key as keyof typeof VARIABLES]]))
  return { ...fallback, ...colors, agents: AGENT_VARIABLES.map((name, index) => style.getPropertyValue(name).trim() || fallback.agents[index]!) }
}

/** 新记录多久以内到达才算“刚发生”。更早的是切换筛选或补读带出来的旧记录，不冒尖峰。 */
const FRESH_MS = 15_000
const SPIKE_MAX = 60

function subscribeMedia(media: MediaQueryList | undefined, change: () => void) {
  media?.addEventListener('change', change)
  return () => media?.removeEventListener('change', change)
}
function subscribePage(change: () => void) {
  document.addEventListener('visibilitychange', change)
  return () => document.removeEventListener('visibilitychange', change)
}
const pageHidden = () => document.visibilityState === 'hidden'
const p2 = (n: number) => String(n).padStart(2, '0')
const hm = (at: number) => { const date = new Date(at); return `${p2(date.getHours())}:${p2(date.getMinutes())}` }
const hms = (at: number) => `${hm(at)}:${p2(new Date(at).getSeconds())}`

/** 汇总行里最先该看的那条等待或出错：哪一家、哪个会话、从几点起。没有可靠时间就不写几点。 */
function Notice({ name, notice, label }: { name: string; notice: Pick<DispatchNotice, 'title' | 'started' | 'since'>; label?: string }) {
  const when = notice.since === null ? '' : `${hm(notice.since)} 起`
  return <span>{[name, notice.title, notice.started, when, label].filter(Boolean).join(' · ')}</span>
}

export interface DispatchWaveProps {
  readonly model: DispatchModel
  readonly night: boolean
  /** 窗口是否可见。不可见时一笔不画，恢复时补一帧。 */
  readonly visible: boolean
  /** 窗口是否在前台。失焦时停帧，数据或主题变了只补画一帧静止画面。 */
  readonly foreground: boolean
  /** 首轮数据是否读完。读完之前出现的记录不算新记录。 */
  readonly ready: boolean
  /** 近 30 分钟每半分钟做了几步。 */
  readonly activity: readonly ActivitySlot[]
  /** 放大查看：下面多列一份最近的记录。 */
  readonly detailed?: boolean
  /** 波形下面的正在运行清单。 */
  readonly children?: ReactNode
}

/**
 * 调度中心：上面三家助手各一道波形，从右端“现在”往左滚；下面是谁在做什么、近 30 分钟的活动和一行汇总。
 * 只在窗口可见、在前台、页面没隐藏、面板在视口内、系统没要求减少动态效果，并且确实有东西在动时才连续出帧。
 */
export function DispatchWave({ model, night, visible, foreground, ready, activity: slots, detailed = false, children }: DispatchWaveProps) {
  const box = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null)
  const loop = useRef<WaveLoop | null>(null)
  const wasLive = useRef(false)
  const state = useRef({
    model, visible, still: true, playing: false, palette: FALLBACK[night ? 'night' : 'day'], paletteNight: undefined as boolean | undefined, width: 0, height: 0,
    epoch: Date.now(), spikes: [] as WaveSpike[], pulses: 0, drawn: '', ratio: 1, revision: 0,
    seen: new Map<string, number>(), live: undefined as DispatchModel['live'] | undefined, scope: model.scope,
    // 每家运行数的变化点。装上之前的事不知道，按装上时的运行数算。
    runs: model.sources.map((source): WaveRun[] => [{ at: 0, active: source.active }]),
  })
  const media = useMemo(() => typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : undefined, [])
  // 宿主说不清是否要减少动态效果时，按要减少处理。
  const reduced = useSyncExternalStore(change => subscribeMedia(media, change), () => media?.matches ?? true)
  const hidden = useSyncExternalStore(subscribePage, pageHidden)
  const [onScreen, setOnScreen] = useState(true)
  const shown = visible && !hidden
  const live = shown && foreground && !reduced && onScreen
  const signature = dispatchSignature(model)
  // 减少动态效果时不认新记录，输出计数怎么涨都不触发重画。
  const activity = reduced ? '' : dispatchActivity(model)

  useEffect(() => {
    const host = box.current!, element = canvas.current!
    let context: CanvasRenderingContext2D | null = null
    try { context = element.getContext('2d') } catch { /* 没有画布实现的环境只显示下方数据格 */ }
    const layers = createWaveLayers()
    // 每帧都写同一个值也会惊动样式计算，变了才写。
    const mark = (moving: boolean) => { const value = String(moving); if (host.dataset.moving !== value) host.dataset.moving = value }
    const paint = () => {
      const s = state.current, now = Date.now()
      if (!context || !s.visible || s.width < 1 || s.height < 1) { mark(false); return false }
      const { seconds } = waveSpan(s.width), window = waveWindow(seconds)
      s.spikes = s.spikes.filter(spike => now - spike.at < window)
      // 变化点只留画面里还看得到的，外加窗口之前最近的一个（它决定最左边那一段）。
      for (const list of s.runs) while (list.length > 1 && now - list[1]!.at >= window) list.shift()
      layers(context, { width: s.width, height: s.height, now, epoch: s.epoch, palette: s.palette, model: s.model, spikes: s.spikes, runs: s.runs, still: s.still, ratio: s.ratio, revision: s.revision })
      const moving = !s.still && waveMoving({ model: s.model, spikes: s.spikes, runs: s.runs, now }, seconds)
      // 标记的是“正在连续出帧”：失焦时画面里有东西该动，但实际停着。
      mark(moving && s.playing)
      return moving
    }
    const wave = loop.current = createWaveLoop(paint)
    // 画布的像素数跟着面板大小和屏幕的像素密度走：窗口拖到另一块密度不同的屏幕上，大小没变也要换。
    const sync = (width: number, height: number) => {
      const s = state.current, ratio = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
      if (width === s.width && height === s.height && ratio === s.ratio) return
      s.width = width; s.height = height; s.ratio = ratio; s.revision++
      element.width = Math.round(width * ratio); element.height = Math.round(height * ratio)
      context?.setTransform(ratio, 0, 0, ratio, 0, 0)
      // 改尺寸会把画布清空，不等下一帧，马上画回去。
      wave.redraw()
    }
    const resize = new ResizeObserver(entries => {
      // 有的宿主回调不带条目，这时直接量画布。
      const rect = (Array.isArray(entries) ? entries.at(-1)?.contentRect : undefined) ?? element.getBoundingClientRect()
      sync(Math.floor(rect.width), Math.floor(rect.height))
    })
    resize.observe(element)
    // 像素密度变了浏览器不报尺寸变化，要单独盯着。这个查询只认当前的密度，所以每变一次换一个新的来盯。
    let density: MediaQueryList | undefined
    const rescale = () => { watchDensity(); sync(state.current.width, state.current.height) }
    const watchDensity = () => {
      density?.removeEventListener('change', rescale)
      density = typeof window.matchMedia === 'function' ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : undefined
      density?.addEventListener('change', rescale)
    }
    watchDensity()
    // 面板滚出视口时停帧、不画、不认新记录。
    const cross = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => setOnScreen((Array.isArray(entries) ? entries.at(-1)?.isIntersecting : undefined) ?? true)) : undefined
    cross?.observe(host)
    return () => { wave.dispose(); loop.current = null; resize.disconnect(); cross?.disconnect(); density?.removeEventListener('change', rescale) }
  }, [])

  // 数据、主题或可见性变了：记下新数据，找出新记录，需要时补画一帧。连续播放时由下一帧接手。
  useEffect(() => {
    const s = state.current, host = box.current!, now = Date.now()
    // 看不到面板（不在前台、滚出视口）或不该动（减少动态效果）时不认新记录，只更新基线。
    const tracking = shown && foreground && ready && onScreen && !reduced
    let added = 0
    // 筛选或搜索范围变了的这一轮，带进来的记录是早就有的，不算新记录。
    if (tracking && s.live && s.scope === model.scope) {
      const hit = new Set<number>()
      for (const event of model.fresh) {
        if (!event.shown || s.seen.has(event.key) || now - event.at > FRESH_MS) continue
        // 同一批的每条记录各冒一个尖峰，落在它自己发生的时刻。
        hit.add(event.source); added++
        s.spikes.push({ at: Math.min(now, event.at), born: now, source: event.source, text: shortTitle(event.text) })
      }
      // 没有新记录、只有输出在增长的会话，冒一下不带字的尖峰。
      for (const [id, [source, count, visible]] of model.live) {
        const before = s.live.get(id)?.[1]
        if (visible && before !== undefined && count > before && !hit.has(source)) { hit.add(source); added++; s.spikes.push({ at: now, born: now, source }) }
      }
      if (added) {
        s.pulses += added
        host.dataset.pulses = String(s.pulses); host.dataset.pulseSources = [...hit].sort().join(',')
        s.spikes.sort((a, b) => a.at - b.at)
        if (s.spikes.length > SPIKE_MAX) s.spikes.splice(0, s.spikes.length - SPIKE_MAX)
      }
    }
    // “已见”基线用全部已启用来源维护：被筛选挡住的记录也记下，切回来时不会被当成新的。
    for (const event of model.fresh) s.seen.set(event.key, event.at)
    // 超过新鲜期的记录本来就不会再冒尖峰，按发生时间淘汰，不按条数，避免把还新鲜的记录挤出去后重复冒尖峰。
    for (const [key, at] of s.seen) if (now - at > FRESH_MS) s.seen.delete(key)
    // 不认新记录时不留输出计数的基线：回来后的第一份数据只当作现状，不补放尖峰。
    s.live = tracking ? model.live : undefined
    // 范围变了，旧尖峰和它的文件名属于上一个范围，一并清掉。
    if (s.scope !== model.scope) s.spikes = []
    s.scope = model.scope
    model.sources.forEach((source, index) => {
      const list = s.runs[index] ??= []
      if (list.at(-1)?.active !== source.active) list.push({ at: now, active: source.active })
    })
    // 停着的画面一律按静止模式画：等待标记常亮，不会正好停在闪烁变暗的那一下。
    s.model = model; s.visible = shown && onScreen; s.still = !live; s.playing = live
    const themed = s.paletteNight !== undefined && s.paletteNight !== night
    if (s.paletteNight !== night) { s.palette = readPalette(host, night); s.paletteNight = night }
    const drawn = JSON.stringify([signature, night, shown, onScreen, live])
    const changed = drawn !== s.drawn
    s.drawn = drawn
    // 画面内容变了：让缓存着的底层和顶层重画。
    if (changed || themed) s.revision++
    // 换主题时底色已经不对，立刻画；其余只在画面内容变了或冒了尖峰时补画。
    // 这一轮正好从停帧变成可播放时，下面的 setLive 会画这一帧，这里不重复画。
    if (themed) loop.current?.redraw()
    else if ((changed || added) && (!live || wasLive.current)) loop.current?.invalidate()
    // signature、activity 相同就是同一份数据；model 每次渲染都是新对象，不放进依赖。
  }, [signature, activity, night, shown, foreground, ready, reduced, live, onScreen])

  useEffect(() => {
    wasLive.current = live
    loop.current?.setLive(live)
    // 刚停下时补一帧静止画面，把闪烁的标记定在常亮。
    if (!live) loop.current?.invalidate()
  }, [live])

  const waits = [...model.sources.flatMap(source => source.waiting ? [{ name: source.name, notice: source.waiting }] : []),
    ...(model.unlinked ? [{ name: '来源未确定', notice: model.unlinked }] : [])].sort((a, b) => bySince(a.notice, b.notice))
  const fails = model.sources.flatMap(source => source.error ? [{ name: source.name, notice: source.error }] : []).sort((a, b) => bySince(a.notice, b.notice))
  const total = (items: readonly { notice: { count: number } }[]) => items.reduce((n, item) => n + item.notice.count, 0)
  const loose = model.sources.reduce((n, source) => n + source.loose, 0), linked = model.active - loose
  const summary = `运行中 ${linked}${loose ? `，另有 ${loose} 个进程没关联到会话` : ''}，等你 ${total(waits)}，出错停下 ${total(fails)}`
  return <div ref={box} className={css.wave} data-dispatch-wave="" data-theme={night ? 'night' : 'day'} data-moving="false" data-idle={model.active || waits.length ? undefined : ''} data-detailed={detailed ? '' : undefined}
    data-dispatch={JSON.stringify({ sessions: model.sessions, active: model.active, sources: model.sources.map(s => ({ count: s.count, active: s.active, waiting: s.waiting?.count ?? 0, errors: s.error?.count ?? 0 })) })}>
    <canvas ref={canvas} className={css.canvas} role="img" aria-label={`调度中心波形：${summary}`} />
    {(children || detailed) && <div className={css.lists}>{children}
      {detailed && <section className={css.records} aria-label="最近记录"><h4>最近记录</h4>
        {model.events.length ? <ol>{model.events.map(event => <li key={event.key}><time>{hms(event.at)}</time> <span>{model.sources[event.source]?.name}</span> <b>{event.text}</b></li>)}</ol> : <p>近 30 分钟没有</p>}</section>}</div>}
    <ActivityChart slots={slots} sources={model.sources} />
    <div className={css.foot}>
      <p data-dispatch-sources="">运行中 <b>{linked}</b>{loose > 0 && <span>另有 {loose} 个进程没关联到会话</span>}</p>
      <p data-kind="wait" data-on={waits.length ? '' : undefined}>等你 <b>{total(waits)}</b>{waits[0] && <Notice name={waits[0].name} notice={waits[0].notice} label={waits[0].notice.label} />}</p>
      <p data-kind="error" data-on={fails.length ? '' : undefined}>出错停下 <b>{total(fails)}</b>{fails[0] && <Notice name={fails[0].name} notice={fails[0].notice} />}</p>
      <p>会话 <b>{model.sessions}</b>{model.subtasks > 0 && <span>另有 {model.subtasks} 个子任务</span>}</p>
    </div>
  </div>
}
