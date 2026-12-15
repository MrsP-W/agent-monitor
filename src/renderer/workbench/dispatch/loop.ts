/** 每秒最多画 20 帧。波形每秒只走 34 像素，一帧走不到 2 像素，再快看不出区别，只是多耗电。 */
export const FRAME_MS = 1000 / 20

export interface WaveLoop {
  /** 能不能连续播放。打开时先画一帧，画面在动才接着排；关掉时撤销排队的帧，画布留着最后一帧。 */
  setLive(live: boolean): void
  /** 数据变了：没在播放就立刻补画一帧，在播放就等下一帧。 */
  invalidate(): void
  /** 尺寸或主题变了：画布已经被清空或底色已经不对，不等下一帧，立刻同步画一帧。 */
  redraw(): void
  /** 还有没有排队的帧。 */
  pending(): boolean
  dispose(): void
}

/** 排帧用的时钟和定时器，单独放着是为了测试里能换成可控的替身。now 和显示帧回调收到的时间戳是同一个时钟。 */
export const waveTimers = {
  now: (): number => performance.now(),
  set: (run: () => void, ms: number): unknown => setTimeout(run, ms),
  clear: (handle: unknown): void => { clearTimeout(handle as ReturnType<typeof setTimeout>) },
}

/** 定时器比该画的时刻早醒这么多毫秒，好赶上那一次屏幕刷新。 */
const EARLY_MS = 4

/**
 * 调度中心的出帧节拍。draw 画一帧并回答“画面还在动吗”；
 * 只有允许播放且画面还在动时才排下一帧，其余时候一帧不排、也不留定时器。
 *
 * 两帧之间用定时器睡过去，快到时间才申请一次显示帧。
 * 每次屏幕刷新都申请显示帧再跳过的写法，在 120Hz 屏幕上每秒要把整个页面叫醒 120 次，耗电大半花在这上面。
 */
export function createWaveLoop(draw: () => boolean): WaveLoop {
  let id = 0, timer: unknown, due = -Infinity, live = false
  const request = () => { id = requestAnimationFrame(frame) }
  const next = () => {
    const wait = due - waveTimers.now() - EARLY_MS
    if (wait >= 1 && Number.isFinite(wait)) timer = waveTimers.set(() => { timer = undefined; request() }, wait)
    else request()
  }
  function frame() {
    id = 0
    if (!live) return
    // 按累计时间预算出帧：每画一帧，下一帧的时间往后推整整一帧，屏幕刷新多快都不超过上限。
    // 按实际时钟判断，不看显示帧自带的时间戳：刚睡醒申请到的那一帧，时间戳可能还是上一次屏幕刷新的，
    // 照它判断会以为没到时间、白白再醒一两次。
    const now = waveTimers.now()
    if (now < due - EARLY_MS - 0.5) { next(); return }
    due = now - due > 2 * FRAME_MS ? now + FRAME_MS : due + FRAME_MS
    if (draw()) next()
  }
  const waiting = () => id !== 0 || timer !== undefined
  const cancel = () => {
    if (id) cancelAnimationFrame(id)
    if (timer !== undefined) waveTimers.clear(timer)
    id = 0; timer = undefined
  }
  return {
    setLive(value) {
      if (live === value) return
      live = value
      if (!live) cancel()
      else if (!waiting() && draw()) next()
    },
    invalidate() {
      if (waiting()) return
      if (draw() && live) next()
    },
    redraw() {
      const moving = draw()
      if (!waiting() && moving && live) next()
    },
    pending: waiting,
    dispose() { live = false; cancel() },
  }
}
