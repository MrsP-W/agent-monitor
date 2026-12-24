import { createWaveMemo, drawWave, paintLive, paintOver, paintScrollClipped, paintUnder, waveScene, type WaveCanvas, type WaveFrame } from './draw.ts'

/** 一帧之外，带缓存的画法还要知道的两件事。 */
export interface LayeredFrame extends WaveFrame {
  /** 画布一个样式像素对应几个设备像素。 */
  readonly ratio: number
  /** 画面内容的版本号：数据、主题或尺寸变了就换一个数。没变时底层和顶层直接用上次画好的。 */
  readonly revision: number
}

type LayerContext = WaveCanvas & Pick<CanvasRenderingContext2D, 'clearRect' | 'setTransform'>
interface Layer { readonly canvas: HTMLCanvasElement; readonly context: LayerContext }

function makeLayer(): Layer | undefined {
  try {
    const canvas = document.createElement('canvas'), context = canvas.getContext('2d')
    return context ? { canvas, context } : undefined
  } catch { return undefined }
}

/** 把离屏画布调到要的大小。尺寸没变就不动它，免得白白清空。 */
function fit(layer: Layer, width: number, height: number): boolean {
  if (layer.canvas.width === width && layer.canvas.height === height) return false
  layer.canvas.width = width; layer.canvas.height = height
  return true
}

/**
 * 带缓存的画法，画出来和 drawWave 一样，但每帧做的事少得多：
 * 底层（刻度、读数、名字）和顶层（标注、“现在”线）各画在一块离屏画布上，内容没变就整块贴上去，
 * 一秒里只重画一两次，文字和虚线不用每帧重排；
 * 滚动的波形每帧照画，但算过的波形值记着接着用；
 * 每帧都变的几样小东西（波形右端的方块、幅度条、行进虚线）直接画。
 */
export function createWaveLayers(): (c: WaveCanvas & Pick<CanvasRenderingContext2D, 'drawImage'>, frame: LayeredFrame) => void {
  const under = makeLayer(), over = makeLayer(), memo = createWaveMemo()
  let staticKey = ''
  return (c, frame) => {
    if (!under || !over || typeof c.drawImage !== 'function') { drawWave(c, frame); return }
    const { width: W, height: H, ratio, palette: P } = frame, S = waveScene(c, frame, memo)
    c.globalAlpha = 1; c.setLineDash([]); c.fillStyle = P.bg; c.fillRect(0, 0, W, H)
    if (S.empty) { staticKey = ''; return }
    const pw = Math.round(W * ratio), ph = Math.round(H * ratio)
    const resized = [fit(under, pw, ph), fit(over, pw, ph)].some(Boolean)

    // 底层和顶层：数据没变时，只在时钟过了一秒、写出来的时长变了、闪烁翻面、名字反白或哪一道收窄放宽时重画。
    // 时长按各自的起点进位，和时钟的整秒不在同一刻，所以把实际写出来的字放进键里，字一变就重画。
    const waiting = S.rows.some(row => row.waitText)
    const texts = JSON.stringify([S.unlinkedText, ...S.rows.flatMap(row => [row.waitText, row.errorText])])
    const key = `${frame.revision}/${ratio}/${Math.floor(frame.now / 1000)}/${frame.still}/${waiting && S.blink}/${S.rows.map(row => +row.hot + 2 * +row.quiet).join('')}/${texts}`
    if (resized || key !== staticKey) {
      staticKey = key
      for (const [layer, paint] of [[under, paintUnder], [over, paintOver]] as const) {
        layer.context.setTransform(1, 0, 0, 1, 0, 0); layer.context.clearRect(0, 0, pw, ph)
        layer.context.setTransform(ratio, 0, 0, ratio, 0, 0)
        paint(layer.context, S)
      }
    }
    c.drawImage(under.canvas, 0, 0, W, H)
    paintScrollClipped(c, S)
    paintLive(c, S)
    c.drawImage(over.canvas, 0, 0, W, H)
  }
}
