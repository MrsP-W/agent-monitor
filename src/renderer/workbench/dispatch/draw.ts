import type { DispatchModel } from './model.ts'

/** 画布要用到的颜色。gain 是纸面底色上线条要加重的倍数。 */
export interface WavePalette {
  readonly bg: string
  readonly ink: string
  readonly amber: string
  readonly amberFill: string
  readonly amberInk: string
  readonly red: string
  /** 各家的颜色，按编号排。线条、方块和幅度条用它；文字一律用墨色，不靠颜色认人。 */
  readonly agents: readonly string[]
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
/** 画面里除了大号运行数，字都用这一个字号，和页面上最小的字一样大。 */
const TEXT = 12

const hash = (n: number) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x) }
const p2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, '0')
function clock(at: number): string {
  const date = new Date(at)
  return `${p2(date.getHours())}:${p2(date.getMinutes())}:${p2(date.getSeconds())}`
}
/** 持续时长，带单位写：写成“17:00”会被看成几点几分。 */
function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(s / 60)
  return s < 60 ? `${s} 秒` : s < 3600 ? `${minutes} 分 ${p2(s % 60)} 秒` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}
/** 多久以前，只写最大的一级。 */
function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : minutes < 1440 ? `${Math.floor(minutes / 60)} 小时前` : `${Math.floor(minutes / 1440)} 天前`
}

/** 横向怎么分：两侧各留一栏读数，中间是波形。 */
export function waveSpan(width: number) {
  const left = width >= 340, right = width >= 480
  const xl = left ? LABEL_X + 106 : 10, xr = width - (right ? 124 : 10)
  return { left, right, xl, xr, seconds: Math.max(0, xr - xl) / WAVE_SPEED }
}

/** 没在干活的一道收成这么高。 */
const QUIET_ROW = 46

/** 纵向怎么分：没在干活的收成一窄条，地方让给在干活的；都在忙或都闲着就平分。 */
export function waveRows(height: number, quiet: readonly boolean[]) {
  const top = 26, bottom = Math.max(top + 30, height - 28), room = bottom - top
  const idle = quiet.filter(Boolean).length, busy = quiet.length - idle, even = room / Math.max(1, quiet.length)
  const narrow = busy > 0 ? Math.min(even, QUIET_ROW) : even, wide = busy > 0 ? (room - narrow * idle) / busy : even
  let y = top
  const rows = quiet.map((resting) => {
    const tall = resting ? narrow : wide, cy = y + tall / 2
    y += tall
    return { cy, tall, half: Math.max(6, Math.min(104, tall * 0.36)) }
  })
  return { top, bottom, rows }
}

/** 时刻 at（毫秒时间戳）这一家有几个在跑：取这之前最近的变化点；比最早的变化点还早就按最早的算。 */
export function activeAt(runs: readonly WaveRun[] | undefined, at: number, fallback: number): number {
  if (!runs?.length) return fallback
  for (let n = runs.length - 1; n > 0; n--) if (runs[n]!.at <= at) return runs[n]!.active
  return runs[0]!.active
}

type WaveHistory = Pick<WaveFrame, 'model' | 'spikes' | 'runs' | 'now'>

/** 第 i 家在画面里是否还有东西在动：有会话在跑、有人在等，或者刚才跑过的那一段、刚冒的尖峰还没完全滚出画面。 */
function sourceMoving({ model, spikes, runs, now }: WaveHistory, i: number, window: number): boolean {
  const source = model.sources[i]!, list = runs?.[i]
  return source.active > 0 || !!source.waiting || spikes.some(spike => spike.source === i && now - spike.at < window)
    || !!list?.some((run, n) => run.active > 0 && now - (list[n + 1]?.at ?? Infinity) < window)
}

/** 画面是否还在动。没有东西在动时停在静止帧。 */
export function waveMoving(history: WaveHistory, seconds: number): boolean {
  const window = waveWindow(seconds)
  return history.model.sources.some((_, i) => sourceMoving(history, i, window))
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
const TAG_FONT = `600 ${TEXT}px ${FONT}`, FLAG_FONT = `${TEXT}px ${FONT}`

/**
 * 标注的一行字：“什么事 · 标题 · 什么时候开始 · 多久”。放不下就从标题末尾截，开始时间要么写全、要么整段不写；
 * 标题一个字也放不下就不写标题，不让标注盖住左边的名字。
 */
function tagText(c: Canvas, head: string, { title, started }: { title: string; started?: string }, tail: string, room: number): string {
  const chars = [...title]
  for (const extra of started ? [started, ''] : ['']) {
    const join = (part: string) => [head, part, extra, tail].filter(Boolean).join(' · ')
    if (measure(c, TAG_FONT, join(title)) <= room) return join(title)
    for (let kept = chars.length - 1; kept > 0; kept--) {
      const short = join(chars.slice(0, kept).join('').trimEnd() + '…')
      if (measure(c, TAG_FONT, short) <= room) return short
    }
  }
  return [head, tail].filter(Boolean).join(' · ')
}

/** 一家助手这一帧要画的东西。 */
interface WaveRow {
  readonly source: DispatchModel['sources'][number]
  readonly i: number
  readonly cy: number
  /** 这一道占的高度和波形的半高。 */
  readonly tall: number
  readonly half: number
  /** 没在干活，收成了一窄条。 */
  readonly quiet: boolean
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
  readonly layout: ReturnType<typeof waveSpan> & Pick<ReturnType<typeof waveRows>, 'top' | 'bottom'>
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
  const across = waveSpan(W), t = (now - frame.epoch) / 1000, window = waveWindow(across.seconds)
  // 停着的画面不会再变，刚跑完的那一段等不到滚出去，直接按现在在不在跑来分。
  const quiet = model.sources.map((source, i) => still ? source.active === 0 && !source.waiting : !sourceMoving(frame, i, window))
  const { rows: places, ...edges } = waveRows(H, quiet), L = { ...across, ...edges }
  // 标注右边让开方块，左边最多写到波形起点。
  const roomy = L.xr - L.xl > 260, tagRoom = L.xr - L.xl - 26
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
    const waitText = wait && (roomy ? tagText(c, wait.count > 1 ? '等你' : wait.label, wait.count > 1 ? { title: `${wait.count} 个` } : wait, wait.since === null ? '' : span(now - wait.since), tagRoom)
      : wait.count > 1 ? `等你 ${wait.count}` : wait.label)
    const errorText = error && (roomy ? tagText(c, '出错', error.count > 1 ? { title: `${error.count} 个` } : error, error.since === null ? '' : ago(now - error.since), tagRoom) : `出错 ${error.count}`)
    return {
      source, i, ...places[i]!, quiet: quiet[i]!, spikes, waitText, errorText,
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

/** 每 5 秒一个的时间标要离“现在”线这么远才写，免得压线。右边没有读数栏时，“现在”的时刻写在线的左边，要多让开一段。 */
const TIME_LABEL_GAP = 72, TIME_LABEL_GAP_NARROW = 136
/** 没在干活的一道至少这么高才分两行写，再矮只写“待命”。 */
const TWO_LINES = 30
/** 左边名字的起点，和卡片标题、下面几块的左边对齐。 */
const LABEL_X = 20
/** 最上面一行时刻的高度。 */
const CLOCK_Y = 11
/** 一道矮过这么多就不写小旗的字：会和上面的时刻、别家的波形叠在一起，下面的清单里也写着手上这一步。 */
const FLAG_ROW = 40
/** 相邻两面小旗的字之间至少空这么多，放不下就只留新的那条。 */
const FLAG_LABEL_GAP = 12

/** 这一家哪些小旗现在写得下字：从新到旧，挨得太近的只留新的；会压到“现在”线、等待标注或写在波形上的名字的先不写。 */
function flagLabels(c: Canvas, S: WaveScene, row: WaveRow): Map<WaveSpike, string> {
  const shown = new Map<WaveSpike, string>()
  if (row.tall < FLAG_ROW) return shown
  const room = S.layout.xr - S.layout.xl - (S.layout.left ? 4 : NAME_INSET + measure(c, TAG_FONT, nameText(row.source)) + 12)
  let last = Infinity
  for (let n = row.spikes.length - 1; n >= 0; n--) {
    const spike = row.spikes[n]!, x = (spike.at - S.frame.epoch) / 1000 * WAVE_SPEED, age = S.worldNow - x
    if (age > room || age < 0) continue
    const label = spike.text, wide = label ? 4 + measure(c, FLAG_FONT, label) : 0
    if (label && x + wide + FLAG_LABEL_GAP < last && wide < age - 6 - row.waitWidth) { shown.set(spike, label); last = x }
  }
  return shown
}

/** 窄画面没有左栏，名字和运行数写在波形上，离波形起点这么远。 */
const NAME_INSET = 4
const nameText = (source: DispatchModel['sources'][number]) => `${source.name} · ${source.active - source.loose}${source.loose ? ` +${source.loose}` : ''}`

const makeTools = (c: Canvas, P: WavePalette) => {
  const alpha = (v: number) => { c.globalAlpha = Math.min(1, v * P.gain) }
  const solid = () => { c.globalAlpha = 1 }
  const line = (x1: number, y1: number, x2: number, y2: number) => { c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke() }
  const text = (str: string, x: number, y: number, size = TEXT, align: CanvasTextAlign = 'left', bold = false) => {
    c.font = `${bold ? '600 ' : ''}${size}px ${FONT}`; c.textAlign = align; c.textBaseline = 'middle'; c.fillText(str, x, y)
  }
  /** 带框的标注，右对齐时 x 是右边缘。 */
  const tag = (str: string, x: number, y: number, fg: string, bg: string | null, border: string | null, align: 'left' | 'right' = 'left') => {
    const w = Math.ceil(measure(c, TAG_FONT, str)) + 8, h = TEXT + 6, x0 = align === 'right' ? x - w : x
    solid(); c.setLineDash([])
    if (bg) { c.fillStyle = bg; c.fillRect(x0, y - h / 2, w, h) }
    if (border) { c.strokeStyle = border; c.lineWidth = 1; c.strokeRect(x0 + 0.5, y - h / 2 + 0.5, w - 1, h - 1) }
    c.font = TAG_FONT; c.fillStyle = fg; c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillText(str, x0 + 4, y + 0.5)
  }
  return { alpha, solid, line, text, tag }
}

/** 上次有动静是什么时候：今天的写几点，更早的写几月几日。 */
function lastText(last: number | null, now: number): string {
  if (last === null) return ''
  const date = new Date(last)
  return '上次 ' + (date.toDateString() === new Date(now).toDateString() ? clock(last).slice(0, 5) : `${date.getMonth() + 1}月${date.getDate()}日`)
}

/** 底层：不随波形滚动、也不盖在波形上的东西。一秒里最多变一次（时钟）。不画底色。 */
export function paintUnder(c: Canvas, S: WaveScene): void {
  const { frame: { now, palette: P, height: H }, layout: L } = S, { xl: XL, xr: XR } = L
  const { alpha, solid, line, text, tag } = makeTools(c, P)
  // 底部的刻度尺
  c.lineWidth = 1; c.strokeStyle = P.ink; c.fillStyle = P.ink; c.setLineDash([]); alpha(0.5); c.beginPath()
  for (let x = XL, k = 0; x <= XR; x += 4.2, k++) { c.moveTo(x, L.bottom + 4); c.lineTo(x, L.bottom + (k % 5 ? 8 : 12)) }
  c.stroke()
  for (const { source, i, cy, tall, half, quiet, hot } of S.rows) {
    const color = P.agents[i] ?? P.ink
    c.strokeStyle = P.ink; c.fillStyle = P.ink; c.lineWidth = 1
    alpha(0.3); c.setLineDash([4, 4]); line(XL, cy, XR, cy); c.setLineDash([])
    // 左：名字，刚有新记录或选中了这一家的会话时反白
    if (L.left) tag(source.name, LABEL_X, tall < 60 ? cy : cy - 14, hot ? P.bg : P.ink, hot ? P.ink : null, P.ink)
    c.fillStyle = P.ink
    if (quiet) {
      const last = lastText(source.last, now)
      if (L.right) {
        const two = last && tall >= TWO_LINES
        solid(); text('待命', XR + 14, two ? cy - 8 : cy, TEXT, 'left', true)
        if (two) { alpha(0.66); text(last, XR + 14, cy + 8) }
      } else {
        // 最窄时名字也写在这一行，写得下多少写多少，不压到名字上。
        const room = XR - 8 - XL - (L.left ? 0 : NAME_INSET + measure(c, TAG_FONT, nameText(source)) + 16)
        const words = [last && `待命 · ${last}`, last, '待命'].find(part => part && measure(c, FLAG_FONT, part) <= room)
        if (words) { alpha(0.66); text(words, XR - 8, cy - 10, TEXT, 'right') }
      }
      continue
    }
    // 刻度框
    alpha(0.5); c.beginPath()
    for (let m = -4; m <= 4; m++) {
      const y = cy + m * half / 4
      c.moveTo(XL - (m % 2 ? 4 : 8), y); c.lineTo(XL, y); c.moveTo(XR, y); c.lineTo(XR + (m % 2 ? 4 : 8), y)
    }
    c.stroke()
    // 没关联到会话的进程不在会话总数里，单独写“+N 未关联”。
    const linked = source.active - source.loose
    if (L.left && tall >= 60) {
      alpha(0.66); text(`会话 ${source.count}`, LABEL_X, cy + 4)
      c.fillStyle = color
      for (let m = 0; m < 6; m++) { alpha(m < source.active ? 1 : 0.2); c.fillRect(LABEL_X + m * 9, cy + 16, 6, 6) }
      c.fillStyle = P.ink
    }
    // 右：大号运行数和幅度条的框
    if (L.right) {
      const x = XR + 14
      solid(); text(String(linked), x, tall < 60 ? cy : cy - 8, 26, 'left', true)
      const at = x + 8 + Math.ceil(measure(c, `600 26px ${FONT}`, String(linked)))
      alpha(0.66); text('运行中', at, source.loose ? tall < 60 ? cy - 7 : cy - 16 : tall < 60 ? cy + 5 : cy - 3)
      if (source.loose) text(`+${source.loose} 未关联`, at, tall < 60 ? cy + 8 : cy - 1)
      if (tall >= 60) { alpha(0.5); c.lineWidth = 1; c.strokeRect(x + 0.5, cy + 14.5, 90, 6) }
    }
  }
  solid(); c.fillStyle = P.ink
  if (L.right) text(`现在 ${clock(now)}`, XR + 8, CLOCK_Y, TEXT, 'left', true)
  else text(clock(now), XR, CLOCK_Y, TEXT, 'right', true)
  // 没关联到会话的中台请求不属于哪一道波形，在底部单独标一条。
  if (S.unlinkedText) tag(S.unlinkedText, XL, L.bottom + 17, P.amberInk, P.amberFill, P.amber)
  else if (H >= 200 && XR - XL > 260) { alpha(0.55); text('起伏：正在运行　　尖峰：新的一步', XL, L.bottom + 21) }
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
  const { frame, layout: L, worldNow } = S, P = frame.palette, { xl: XL, xr: XR } = L
  const { alpha, solid, line, text } = makeTools(c, P)
  const shift = XR - worldNow, from = worldNow - (XR - XL)
  // 每秒一条竖格线，跟着波形往左走；每 5 秒标一次时间
  c.lineWidth = 1; c.strokeStyle = P.ink; c.fillStyle = P.ink; c.setLineDash([1, 3])
  for (let k = Math.floor(frame.now / 1000), n = 0; n < 200; k--, n++) {
    const x = XR - (frame.now / 1000 - k) * WAVE_SPEED
    if (x < XL) break
    alpha(k % 5 ? 0.14 : 0.32); line(x, L.top, x, L.bottom + 2)
    if (k % 5 === 0 && x < XR - (L.right ? TIME_LABEL_GAP : TIME_LABEL_GAP_NARROW)) { alpha(0.6); text(clock(k * 1000), x + 4, CLOCK_Y) }
  }
  c.setLineDash([])
  for (const row of S.rows) {
    const { source, cy, half } = row, color = P.agents[row.i] ?? P.ink
    c.strokeStyle = color; c.fillStyle = color
    // 竖线阴影：会话越多越密。竖线站着不动，高度跟着波形变
    const gap = source.count > 300 ? 1 : source.count > 60 ? 2 : source.count > 0 ? 4 : 0
    if (gap) {
      alpha(0.42); c.lineWidth = 0.6; c.beginPath()
      for (let x = XL; x <= XR; x += gap * 2) { c.moveTo(x, cy + half); c.lineTo(x, cy + mainLevel(row, x - shift) * half + 3) }
      c.stroke()
    }
    // 余影：稍早一点的同一道波
    for (let g = 1; g <= 3; g++) {
      alpha(0.34 - g * 0.08); c.lineWidth = 0.8; c.beginPath()
      for (let n = Math.floor(from / 4), end = Math.ceil(worldNow / 4), first = true; n <= end; n++, first = false) {
        const y = cy + row.level(n * 4 / WAVE_SPEED - g * GHOST_S) * half * (1 + g * 0.1)
        if (first) c.moveTo(n * 4 + shift, y); else c.lineTo(n * 4 + shift, y)
      }
      c.stroke()
    }
    // 主波形
    solid(); c.lineWidth = 1.6; c.beginPath()
    for (let n = Math.floor(from / 2) - 1, end = Math.ceil(worldNow / 2) + 1, first = true; n <= end; n++, first = false) {
      const y = cy + row.level(n * 2 / WAVE_SPEED) * half
      if (first) c.moveTo(n * 2 + shift, y); else c.lineTo(n * 2 + shift, y)
    }
    c.stroke()
    // 新记录的小旗
    const labels = flagLabels(c, S, row)
    for (const spike of row.spikes) {
      const x = XR - (frame.now - spike.at) / 1000 * WAVE_SPEED
      if (x < XL + 4 || x > XR) continue
      alpha(0.7); c.lineWidth = 1; line(x, cy - half - 4, x, cy - half + 6)
      solid(); c.fillRect(x - 2, cy - half - 8, 4, 4)
      const label = labels.get(spike)
      if (label) { c.fillStyle = P.ink; alpha(0.85); text(label, x + 5, cy - half - 6); c.fillStyle = color }
    }
  }
  solid()
}

/** 即时层：每一帧都在变的几样小东西：波形右端的方块、幅度条、等待的行进虚线。 */
export function paintLive(c: Canvas, S: WaveScene): void {
  const { frame: { palette: P, still }, layout: L, t } = S, { xl: XL, xr: XR } = L
  const { solid, line } = makeTools(c, P)
  for (const row of S.rows) {
    const { cy, half, tall, quiet } = row, level = mainLevel(row, S.worldNow)
    solid(); c.setLineDash([]); c.fillStyle = P.agents[row.i] ?? P.ink
    c.fillRect(XR - 3, cy + level * half - 3, 6, 6)
    if (L.right && !quiet && tall >= 60) c.fillRect(XR + 16, cy + 16, 87 * Math.min(1, Math.abs(level)), 3)
    // 等你：上方一条往右走的琥珀色虚线
    if (row.waitText) {
      c.strokeStyle = P.amber; c.lineWidth = 1.6; c.setLineDash([7, 4]); c.lineDashOffset = still ? 0 : t * 12
      line(XL, cy - half + 3, XR - 8, cy - half + 3); c.setLineDash([]); c.lineDashOffset = 0
    }
  }
}

/** 顶层：盖在波形上面的标注和“现在”线。只在数据变了、过了一秒或闪烁翻面时才变。 */
export function paintOver(c: Canvas, S: WaveScene): void {
  const { frame: { palette: P }, layout: L, blink } = S, { xl: XL, xr: XR } = L
  const { solid, line, tag } = makeTools(c, P)
  for (const { source, cy, half, waitText, errorText, hot } of S.rows) {
    // 等你：右端方块和标注一起闪
    if (waitText) {
      const y = cy - half + 3
      solid(); c.setLineDash([]); c.strokeStyle = P.amber; c.fillStyle = P.amberFill
      if (blink) c.fillRect(XR - 6, y - 6, 12, 12); else { c.lineWidth = 1; c.strokeRect(XR - 5.5, y - 5.5, 11, 11) }
      tag(waitText, XR - 14, y, blink ? P.amberInk : P.amber, blink ? P.amberFill : P.bg, P.amber, 'right')
    }
    // 出错：下方一条红色断线，右端一个叉，不闪
    if (errorText) {
      const y = cy + half - 3
      solid(); c.strokeStyle = P.red
      c.lineWidth = 1.6; c.setLineDash([14, 5, 2, 5]); line(XL, y, XR - 12, y); c.setLineDash([])
      c.lineWidth = 2; line(XR - 6, y - 6, XR + 6, y + 6); line(XR + 6, y - 6, XR - 6, y + 6)
      tag(errorText, XR - 14, y, P.bg, P.red, null, 'right')
    }
    // 窄画面没有左栏，名字写在波形上
    if (!L.left) tag(nameText(source), XL + NAME_INSET, cy - half - 2, hot ? P.bg : P.ink, hot ? P.ink : P.bg, P.ink)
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
