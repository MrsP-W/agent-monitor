import type { DispatchModel } from './model.ts'

/** 画布要用到的颜色。gain 是纸面底色上线条要加重的倍数。 */
export interface WavePalette {
  readonly bg: string
  readonly ink: string
  readonly amber: string
  readonly amberFill: string
  readonly amberInk: string
  readonly red: string
  readonly gain: number
}

/** 波形上的一下尖峰：某一家在某一刻有了新记录。 */
export interface WaveSpike {
  /** 毫秒时间戳。 */
  readonly at: number
  readonly source: number
  readonly text?: string
  /** 面板得知这条记录的时刻；名字反白那一下按它算。不写时按 at。 */
  readonly born?: number
}

/** 运行数的一个变化点：从 at 起这一家有 active 个在跑，直到下一个变化点。 */
export interface WaveRun {
  readonly at: number
  readonly active: number
}

export interface WaveFrame {
  readonly width: number
  readonly height: number
  /** 这一帧对应的时刻，毫秒时间戳。 */
  readonly now: number
  /** 波形相位的起点，面板装上时的时刻。 */
  readonly epoch: number
  readonly palette: WavePalette
  readonly model: DispatchModel
  readonly spikes: readonly WaveSpike[]
  /** 每家运行数在可见时间段里的变化点，按时间从早到晚。不传时整段按当前运行数画。 */
  readonly runs?: readonly (readonly WaveRun[])[]
  /** 静止模式：不闪烁，等待标记常亮。 */
  readonly still: boolean
}

export type WaveCanvas = Pick<CanvasRenderingContext2D, 'fillRect' | 'strokeRect' | 'beginPath' | 'moveTo' | 'lineTo' | 'closePath' | 'stroke' | 'fill' | 'fillText'
  | 'measureText' | 'setLineDash' | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'lineDashOffset' | 'globalAlpha' | 'font' | 'textAlign' | 'textBaseline'
  | 'save' | 'restore' | 'rect' | 'clip'>
type Canvas = WaveCanvas

/** 波形每秒向左走的像素数。 */
export const WAVE_SPEED = 34
/** 一下尖峰从冒出到平息的秒数。 */
const SPIKE_S = 0.6
/** 余影比主波形晚的秒数，共 3 道。 */
const GHOST_S = 0.16
/** 尖峰的起点滚到左边缘以后，尖峰本身和余影还要这么多秒才完全滚出去。 */
export const WAVE_TAIL_S = SPIKE_S + 3 * GHOST_S + 0.02
/** 一个时刻的东西在画面里能待多久（毫秒）：滚过整个宽度，再加上尾巴。 */
export const waveWindow = (seconds: number) => (seconds + WAVE_TAIL_S) * 1000
const FONT = '"SF Mono", ui-monospace, Menlo, Consolas, "PingFang SC", monospace'

const hash = (n: number) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x) }
const p2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, '0')
const p3 = (n: number) => String(n).padStart(3, '0')
function clock(at: number): string {
  const date = new Date(at)
  return `${p2(date.getHours())}:${p2(date.getMinutes())}:${p2(date.getSeconds())}`
}
/** 持续时长：一小时内写成 分:秒，更久写成 时:分。 */
function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 3600 ? `${p2(s / 60)}:${p2(s % 60)}` : `${Math.floor(s / 3600)} 小时 ${p2(s / 60 % 60)} 分`
}

/** 画面各部分的位置，随画布大小变。 */
export function waveLayout(width: number, height: number, channels: number) {
  const left = width >= 320, right = width >= 480
  const xl = left ? 100 : 10, xr = width - (right ? 122 : 10)
  const top = 22, bottom = Math.max(top + 30, height - 26)
  const row = (bottom - top) / Math.max(1, channels)
  return { left, right, xl, xr, top, bottom, row, half: Math.max(6, Math.min(84, row * 0.36)), seconds: Math.max(0, xr - xl) / WAVE_SPEED }
}

/** 时刻 at（毫秒时间戳）这一家有几个在跑：取这之前最近的变化点；比最早的变化点还早就按最早的算。 */
export function activeAt(runs: readonly WaveRun[] | undefined, at: number, fallback: number): number {
  if (!runs?.length) return fallback
  for (let n = runs.length - 1; n > 0; n--) if (runs[n]!.at <= at) return runs[n]!.active
  return runs[0]!.active
}

/** 画面是否还在动：有会话在跑、有人在等，或者刚才跑过的那一段、刚冒的尖峰还没完全滚出画面。没有时停在静止帧。 */
export function waveMoving(model: DispatchModel, spikes: readonly WaveSpike[], now: number, seconds: number, runs?: readonly (readonly WaveRun[])[]): boolean {
  const window = waveWindow(seconds)
  return model.sources.some(source => source.active > 0 || source.waiting) || spikes.some(spike => now - spike.at < window)
    || !!runs?.some(list => list.some((run, n) => run.active > 0 && now - (list[n + 1]?.at ?? Infinity) < window))
}

/** 有 active 个在跑的一家在时刻 q（距 epoch 的秒数）的波形值，-1 到 1：每个运行中的会话叠一道波，新记录加一下尖峰。 */
export function waveLevel(active: number, index: number, q: number, spikes: readonly number[]): number {
  let v = (hash(Math.floor(q * 60) + index * 999) - 0.5) * 0.05
  for (let k = 0, n = Math.min(active, 6); k < n; k++) {
    v += 0.25 * Math.sin(6.283 * (0.9 + 0.57 * k) * q + k * 1.7 + index) * (0.6 + 0.4 * Math.sin(0.7 * q + k * 2 + index))
  }
  for (const at of spikes) { const d = q - at; if (d > 0 && d < SPIKE_S) v -= Math.sin(d * 42) * Math.exp(-d * 8) * 0.95 }
  return Math.max(-1, Math.min(1, v))
}

/** 量字宽很慢，同样的字只量一次。字体是固定的几种，和画在哪块画布上无关。 */
const widths = new Map<string, number>()
function measure(c: Canvas, font: string, str: string): number {
  const key = font + '\n' + str
  let width = widths.get(key)
  if (width === undefined) {
    if (widths.size > 600) widths.clear()
    c.font = font
    widths.set(key, width = c.measureText(str).width)
  }
  return width
}
const TAG_FONT = `600 10px ${FONT}`, FLAG_FONT = `7.5px ${FONT}`

/** 一家助手这一帧要画的东西。 */
interface WaveRow {
  readonly source: DispatchModel['sources'][number]
  readonly i: number
  readonly cy: number
  readonly spikes: readonly WaveSpike[]
  /** 这一家在时刻 q（距 epoch 的秒数）的波形值。 */
  readonly level: (q: number) => number
  readonly waitText: string | undefined
  readonly errorText: string | undefined
  /** 等待标注占的宽度，小旗的字要让开。 */
  readonly waitWidth: number
  /** 名字要不要反白。 */
  readonly hot: boolean
}

/**
 * 一帧的布局和各家要画的内容。画面分四层，按先后叠起来：
 * 底层（刻度、读数这些不滚动的）、滚动层（网格、阴影、余影、波形、小旗）、
 * 即时层（每帧都变的几个小东西）、顶层（盖在波形上的标注和“现在”线）。
 * 滚动的内容钉在时间轴上，用“世界坐标”定位：横坐标 = 距 epoch 的秒数 × 每秒像素数，时刻 now 在 worldNow。
 */
export interface WaveScene {
  readonly frame: WaveFrame
  readonly layout: ReturnType<typeof waveLayout>
  /** now 距 epoch 的秒数。 */
  readonly t: number
  readonly worldNow: number
  readonly blink: boolean
  readonly rows: readonly WaveRow[]
  /** 底部“来源未确定”那条标注的字；没有就不画。 */
  readonly unlinkedText: string | undefined
  /** 画面太小，只留底色。 */
  readonly empty: boolean
}

/**
 * 记住算过的波形值。波形上每一点钉在自己的时刻上，值不随“现在”变，
 * 所以相邻两帧绝大多数点可以直接用上一帧的；只有尖峰、运行数变化点或起点变了才作废。
 */
export interface WaveMemo {
  /** 决定波形值的全部输入：起点、每个尖峰的时刻和来源、每家运行数的变化点。逐项写出来，不做摘要，不会撞。 */
  key: string
  /** 上次清理滚出画面的旧值是在什么时刻（距 epoch 的秒数）。 */
  swept: number
  /** 每家一份：时刻（秒，取到万分之一）→ 波形值。 */
  rows: Map<number, number>[]
}
export const createWaveMemo = (): WaveMemo => ({ key: '', swept: 0, rows: [] })

export function waveScene(c: Canvas, frame: WaveFrame, memo?: WaveMemo): WaveScene {
  const { width: W, height: H, now, model, still } = frame
  const L = waveLayout(W, H, model.sources.length), t = (now - frame.epoch) / 1000
  const roomy = L.xr - L.xl > 260
  if (memo) {
    const spikes = frame.spikes.map(spike => `${spike.at}:${spike.source}`).join()
    const runs = frame.runs?.map(list => list.map(run => `${run.at}:${run.active}`).join()).join(';') ?? '-'
    const key = `${frame.epoch}/${spikes}/${runs}/${model.sources.map(source => source.active).join()}`
    if (key !== memo.key) { memo.key = key; memo.rows = []; memo.swept = t }
    // 滚出画面的不留。按时刻清：每滚过一整屏清一次，所以不管画面多宽，记着的最多两屏，也不会每帧都翻一遍。
    const screen = L.seconds + WAVE_TAIL_S + 1
    if (Math.abs(t - memo.swept) >= screen) {
      memo.swept = t
      for (const row of memo.rows) for (const q of row.keys()) if (q < t - screen) row.delete(q)
    }
  }
  const rows = model.sources.map((source, i): WaveRow => {
    const spikes = frame.spikes.filter(spike => spike.source === i)
    const marks = spikes.map(spike => (spike.at - frame.epoch) / 1000), runs = frame.runs?.[i]
    const wait = source.waiting, error = source.error
    // 只有一条时写它自己的类型和标题；多条时类型可能不一样，只写“等你”和条数，时长是等得最久那条的。
    const waitText = wait && (roomy ? [wait.count > 1 ? '等你' : wait.label, wait.count > 1 ? `${wait.count} 个` : wait.title, wait.since === null ? '' : span(now - wait.since)].filter(Boolean).join(' · ')
      : wait.count > 1 ? `等你 ${wait.count}` : wait.label)
    const errorText = error && (roomy ? ['出错', error.count > 1 ? `${error.count} 个` : error.title, error.since === null ? '' : span(now - error.since) + ' 前'].filter(Boolean).join(' · ') : `出错 ${error.count}`)
    return {
      source, i, cy: L.top + L.row * (i + 0.5), spikes, waitText, errorText,
      // 横轴上每一点按它那个时刻的运行数画：刚结束的那一段还留着起伏，启动之前的那一段是平的。
      level: memo ? (cache => (q: number) => {
        const at = Math.round(q * 1e4) / 1e4
        let v = cache.get(at)
        if (v === undefined) cache.set(at, v = waveLevel(activeAt(runs, frame.epoch + q * 1000, source.active), i, q, marks))
        return v
      })(memo.rows[i] ??= new Map()) : q => waveLevel(activeAt(runs, frame.epoch + q * 1000, source.active), i, q, marks),
      waitWidth: waitText ? Math.ceil(measure(c, TAG_FONT, waitText)) + 24 : 0,
      // 静止画面不会再重画，反白会一直留着，所以静止时不因新记录反白。
      hot: model.focused === i || (!still && spikes.some(spike => { const age = now - (spike.born ?? spike.at); return age >= 0 && age < 220 })),
    }
  })
  const orphan = model.unlinked
  const unlinkedText = orphan ? `来源未确定 · ${orphan.count > 1 ? `等你 ${orphan.count} 个` : orphan.label}${orphan.since === null ? '' : ' · ' + span(now - orphan.since)}` : undefined
  return { frame, layout: L, t, worldNow: t * WAVE_SPEED, blink: still || Math.floor(now / 400) % 2 === 0, rows, unlinkedText, empty: W < 60 || H < 60 || L.xr - L.xl < 20 }
}

/** 每 5 秒一个的时间标要离“现在”线这么远才写，免得压线。 */
const TIME_LABEL_GAP = 40
/** 小旗的字挨得太近就只留最新的一条。 */
const FLAG_LABEL_GAP = 84

/** 这一家哪些小旗现在写得下字：从新到旧，挨得太近的只留新的；会压到“现在”线或等待标注的先不写。 */
function flagLabels(c: Canvas, S: WaveScene, row: WaveRow): Map<WaveSpike, string> {
  const shown = new Map<WaveSpike, string>(), wide = S.layout.xr - S.layout.xl
  let last = Infinity
  for (let n = row.spikes.length - 1; n >= 0; n--) {
    const spike = row.spikes[n]!, x = (spike.at - S.frame.epoch) / 1000 * WAVE_SPEED, age = S.worldNow - x
    if (age > wide - 4 || age < 0) continue
    const label = spike.text?.slice(0, 13)
    if (label && last - x > FLAG_LABEL_GAP && 4 + measure(c, FLAG_FONT, label) < age - 6 - row.waitWidth) { shown.set(spike, label); last = x }
  }
  return shown
}

const makeTools = (c: Canvas, P: WavePalette) => {
  const alpha = (v: number) => { c.globalAlpha = Math.min(1, v * P.gain) }
  const solid = () => { c.globalAlpha = 1 }
  const line = (x1: number, y1: number, x2: number, y2: number) => { c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke() }
  const text = (str: string, x: number, y: number, size = 9, align: CanvasTextAlign = 'left', bold = false) => {
    c.font = `${bold ? '600 ' : ''}${size}px ${FONT}`; c.textAlign = align; c.textBaseline = 'middle'; c.fillText(str, x, y)
  }
  /** 带框的标注，右对齐时 x 是右边缘。 */
  const tag = (str: string, x: number, y: number, fg: string, bg: string | null, border: string | null, size: number, align: 'left' | 'right' = 'left') => {
    const font = `600 ${size}px ${FONT}`
    const w = Math.ceil(measure(c, font, str)) + 8, h = size + 6, x0 = align === 'right' ? x - w : x
    solid(); c.setLineDash([])
    if (bg) { c.fillStyle = bg; c.fillRect(x0, y - h / 2, w, h) }
    if (border) { c.strokeStyle = border; c.lineWidth = 1; c.strokeRect(x0 + 0.5, y - h / 2 + 0.5, w - 1, h - 1) }
    c.font = font; c.fillStyle = fg; c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillText(str, x0 + 4, y + 0.5)
  }
  return { alpha, solid, line, text, tag }
}

/** 底层：不随波形滚动、也不盖在波形上的东西。一秒里最多变一次（时钟）。不画底色。 */
export function paintUnder(c: Canvas, S: WaveScene): void {
  const { frame: { now, palette: P, model, height: H }, layout: L } = S, { xl: XL, xr: XR, half: HALF } = L
  const { alpha, solid, line, text, tag } = makeTools(c, P)
  // 底部的刻度尺
  c.lineWidth = 1; c.strokeStyle = P.ink; c.fillStyle = P.ink; c.setLineDash([]); alpha(0.5); c.beginPath()
  for (let x = XL, k = 0; x <= XR; x += 4.2, k++) { c.moveTo(x, L.bottom + 4); c.lineTo(x, L.bottom + (k % 5 ? 8 : 12)) }
  c.stroke()
  for (const { source, i, cy, hot } of S.rows) {
    // 刻度框
    c.strokeStyle = P.ink; c.fillStyle = P.ink; c.lineWidth = 1
    alpha(0.3); c.setLineDash([4, 4]); line(XL, cy, XR, cy); c.setLineDash([])
    alpha(0.5); c.beginPath()
    for (let m = -4; m <= 4; m++) {
      const y = cy + m * HALF / 4
      c.moveTo(XL - (m % 2 ? 4 : 8), y); c.lineTo(XL, y); c.moveTo(XR, y); c.lineTo(XR + (m % 2 ? 4 : 8), y)
    }
    c.stroke()
    // 左：名字和读数。刚有新记录或选中了这一家的会话时，名字反白
    // 没关联到会话的进程不在会话总数里：读数写成“关联的 / 会话数 +未关联的”。
    const linked = source.active - source.loose, extra = source.loose ? ` +${source.loose}` : ''
    if (L.left) {
      const tall = L.row >= 58
      tag(`${source.no} ${source.name}`, 6, cy - (tall ? 26 : 8), hot ? P.bg : P.ink, hot ? P.ink : null, P.ink, 8)
      c.fillStyle = P.ink
      if (tall) {
        alpha(0.62); text(`会话 ${p3(source.count)}`, 6, cy - 9)
        solid(); text(`运行 ${p2(linked)}${extra}`, 6, cy + 5, 9, 'left', true)
        for (let m = 0; m < 6; m++) { alpha(m < source.active ? 1 : 0.2); c.fillRect(6 + m * 8, cy + 15, 6, 6) }
      } else { solid(); text(`运行 ${p2(linked)}/${source.count}${extra}`, 6, cy + 9, 9, 'left', true) }
    }
    // 右：大号运行数、幅度条的框、最近一条记录
    if (L.right) {
      const x = XR + 16, latest = model.events.find(event => event.source === i)
      c.fillStyle = P.ink; c.strokeStyle = P.ink
      solid(); text(p2(linked), x, cy - 14, 26, 'left', true)
      alpha(0.6); text('运行中', x + 38, cy - 20, 8); text(`/${source.count}${source.loose ? ` +${source.loose}未关联` : ''}`, x + 38, cy - 8, 8)
      if (L.row >= 58) { alpha(0.5); c.lineWidth = 1; c.strokeRect(x + 0.5, cy + 4.5, 96, 6) }
      if (latest && L.row >= 76) {
        alpha(0.5); text(clock(latest.at), x, cy + 21, 8)
        alpha(0.9); text(latest.text.slice(0, 16), x, cy + 32, 8.5)
      }
    }
  }
  solid(); c.fillStyle = P.ink
  if (L.right) text(`现在 ${clock(now)}`, XR + 8, 15, 8, 'left', true)
  else text(clock(now), XR, 9, 8, 'right', true)
  // 没关联到会话的中台请求不属于哪一道波形，在底部单独标一条。
  if (S.unlinkedText) tag(S.unlinkedText, XL, L.bottom + 17, P.amberInk, P.amberFill, P.amber, 8)
  else if (H >= 200 && XR - XL > 220) { alpha(0.45); text('起伏 运行中 ／ 尖峰 新记录 ／ 阴影 会话数', XL, L.bottom + 20, 8) }
  solid()
}

/** 主波形在世界坐标 x 处的值：在 2 像素一格、钉在时间轴上的格点上取值，格点之间连直线。 */
function mainLevel(row: WaveRow, x: number): number {
  const at = x / 2, n = Math.floor(at), part = at - n
  const a = row.level(n * 2 / WAVE_SPEED)
  return part > 1e-9 ? a + (row.level((n + 1) * 2 / WAVE_SPEED) - a) * part : a
}

/**
 * 滚动层：网格、阴影、余影、波形、小旗，每帧都要画。调用前要先把画的范围裁到波形区。
 * 波形和余影的取样点钉在时间轴上、跟着波形一起走，所以算过的值下一帧接着用（见 WaveMemo），
 * 为了让左右两端的线条完整，会往两边多画一格，多出来的靠裁剪去掉。
 */
export function paintScroll(c: Canvas, S: WaveScene): void {
  const { frame, layout: L, worldNow } = S, P = frame.palette, { xl: XL, xr: XR, half: HALF } = L
  const { alpha, solid, line, text } = makeTools(c, P)
  const shift = XR - worldNow, from = worldNow - (XR - XL)
  // 每秒一条竖格线，跟着波形往左走；每 5 秒标一次时间
  c.lineWidth = 1; c.strokeStyle = P.ink; c.fillStyle = P.ink; c.setLineDash([1, 3])
  for (let k = Math.floor(frame.now / 1000), n = 0; n < 200; k--, n++) {
    const x = XR - (frame.now / 1000 - k) * WAVE_SPEED
    if (x < XL) break
    alpha(k % 5 ? 0.14 : 0.32); line(x, L.top, x, L.bottom + 2)
    if (k % 5 === 0 && x < XR - TIME_LABEL_GAP) { alpha(0.5); text(clock(k * 1000).slice(3), x + 3, 15, 7) }
  }
  c.setLineDash([])
  for (const row of S.rows) {
    const { source, cy } = row
    c.strokeStyle = P.ink; c.fillStyle = P.ink
    // 竖线阴影：会话越多越密。竖线站着不动，高度跟着波形变
    const gap = source.count > 300 ? 1 : source.count > 60 ? 2 : source.count > 0 ? 4 : 0
    if (gap) {
      alpha(0.42); c.lineWidth = 0.6; c.beginPath()
      for (let x = XL; x <= XR; x += gap * 2) { c.moveTo(x, cy + HALF); c.lineTo(x, cy + mainLevel(row, x - shift) * HALF + 3) }
      c.stroke()
    }
    // 余影：稍早一点的同一道波
    for (let g = 1; g <= 3; g++) {
      alpha(0.34 - g * 0.08); c.lineWidth = 0.8; c.beginPath()
      for (let n = Math.floor(from / 4), end = Math.ceil(worldNow / 4), first = true; n <= end; n++, first = false) {
        const y = cy + row.level(n * 4 / WAVE_SPEED - g * GHOST_S) * HALF * (1 + g * 0.1)
        if (first) c.moveTo(n * 4 + shift, y); else c.lineTo(n * 4 + shift, y)
      }
      c.stroke()
    }
    // 主波形
    solid(); c.lineWidth = 1.4; c.beginPath()
    for (let n = Math.floor(from / 2) - 1, end = Math.ceil(worldNow / 2) + 1, first = true; n <= end; n++, first = false) {
      const y = cy + row.level(n * 2 / WAVE_SPEED) * HALF
      if (first) c.moveTo(n * 2 + shift, y); else c.lineTo(n * 2 + shift, y)
    }
    c.stroke()
    // 新记录的小旗
    const labels = flagLabels(c, S, row)
    for (const spike of row.spikes) {
      const x = XR - (frame.now - spike.at) / 1000 * WAVE_SPEED
      if (x < XL + 4 || x > XR) continue
      alpha(0.55); c.lineWidth = 1; line(x, cy - HALF - 4, x, cy - HALF + 6)
      alpha(0.8); c.fillRect(x - 1.5, cy - HALF - 6, 3, 3)
      const label = labels.get(spike)
      if (label) { alpha(0.75); text(label, x + 4, cy - HALF - 5, 7.5) }
    }
  }
  solid()
}

/** 即时层：每一帧都在变的几样小东西：波形右端的方块、幅度条、等待的行进虚线。 */
export function paintLive(c: Canvas, S: WaveScene): void {
  const { frame: { palette: P, still }, layout: L, t } = S, { xl: XL, xr: XR, half: HALF } = L
  const { solid, line } = makeTools(c, P)
  for (const row of S.rows) {
    const { cy } = row, level = mainLevel(row, S.worldNow)
    solid(); c.setLineDash([]); c.fillStyle = P.ink
    c.fillRect(XR - 2.5, cy + level * HALF - 2.5, 5, 5)
    if (L.right && L.row >= 58) c.fillRect(XR + 18, cy + 6, 93 * Math.min(1, Math.abs(level)), 3)
    // 等你：上方一条往右走的琥珀色虚线
    if (row.waitText) {
      c.strokeStyle = P.amber; c.lineWidth = 1.6; c.setLineDash([7, 4]); c.lineDashOffset = still ? 0 : t * 12
      line(XL, cy - HALF + 3, XR - 8, cy - HALF + 3); c.setLineDash([]); c.lineDashOffset = 0
    }
  }
}

/** 顶层：盖在波形上面的标注和“现在”线。只在数据变了、过了一秒或闪烁翻面时才变。 */
export function paintOver(c: Canvas, S: WaveScene): void {
  const { frame: { palette: P }, layout: L, blink } = S, { xl: XL, xr: XR, half: HALF } = L
  const { solid, line, tag } = makeTools(c, P)
  for (const { source, cy, waitText, errorText, hot } of S.rows) {
    // 等你：右端方块和标注一起闪
    if (waitText) {
      const y = cy - HALF + 3
      solid(); c.setLineDash([]); c.strokeStyle = P.amber; c.fillStyle = P.amberFill
      if (blink) c.fillRect(XR - 6, y - 6, 12, 12); else { c.lineWidth = 1; c.strokeRect(XR - 5.5, y - 5.5, 11, 11) }
      tag(waitText, XR - 14, y, blink ? P.amberInk : P.amber, blink ? P.amberFill : P.bg, P.amber, 10, 'right')
    }
    // 出错：下方一条红色断线，右端一个叉，不闪
    if (errorText) {
      const y = cy + HALF - 3
      solid(); c.strokeStyle = P.red
      c.lineWidth = 1.6; c.setLineDash([14, 5, 2, 5]); line(XL, y, XR - 12, y); c.setLineDash([])
      c.lineWidth = 2; line(XR - 6, y - 6, XR + 6, y + 6); line(XR + 6, y - 6, XR - 6, y + 6)
      tag(errorText, XR - 14, y, P.bg, P.red, null, 10, 'right')
    }
    // 窄画面没有左栏，名字写在波形上
    if (!L.left) {
      const linked = source.active - source.loose, extra = source.loose ? ` +${source.loose}` : ''
      tag(`${source.no} ${source.name} · ${linked}${extra}`, XL + 4, cy - HALF - 2, hot ? P.bg : P.ink, hot ? P.ink : P.bg, P.ink, 8)
    }
  }
  // “现在”这条线
  solid(); c.strokeStyle = P.ink; c.fillStyle = P.ink; c.lineWidth = 1; c.setLineDash([])
  line(XR + 0.5, L.top, XR + 0.5, L.bottom + 12)
  c.beginPath(); c.moveTo(XR - 4, L.top); c.lineTo(XR + 5, L.top); c.lineTo(XR + 0.5, L.top + 6); c.closePath(); c.fill()
  solid()
}

/** 把滚动层画到波形区里，超出的裁掉。 */
export function paintScrollClipped(c: Canvas, S: WaveScene): void {
  const { xl, xr } = S.layout
  c.save(); c.beginPath(); c.rect(xl, 0, xr - xl + 0.5, S.frame.height); c.clip()
  paintScroll(c, S)
  c.restore()
}

/**
 * 画一帧调度中心，四层直接画在同一块画布上。只依赖传入的数据和时刻，同样的输入画出同样的画面。
 * 面板平时用 layers.ts 里带缓存的画法，画出来和这里一样；这里是没有离屏画布时的退路，也是测试对照的基准。
 */
export function drawWave(c: Canvas, frame: WaveFrame): void {
  const S = waveScene(c, frame)
  c.globalAlpha = 1; c.setLineDash([]); c.fillStyle = frame.palette.bg; c.fillRect(0, 0, frame.width, frame.height)
  if (S.empty) return
  paintUnder(c, S)
  paintScrollClipped(c, S)
  paintLive(c, S)
  paintOver(c, S)
}
