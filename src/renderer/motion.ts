import { Component, createElement, useCallback, useEffect, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { foregroundSnapshot } from './workbench/foreground.ts'

/** 和 theme/motion.css 同一套数；tests/styles/motion.client.spec.ts 核对两边一致。 */
export const motion = { react: 140, appear: 220, move: 320, ease: 'cubic-bezier(.25, .1, .25, 1)', out: 'cubic-bezier(.2, .8, .2, 1)' } as const

/** 现在能不能动：窗口在前面，系统也没要求减少动态效果。读不到系统设置时当作不能动。 */
export const canMove = () => foregroundSnapshot() && window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true

/** 除样式过渡以外，界面上的动画都从这里播。 */
const play = (node: Element, frames: Keyframe[], duration: number, more?: KeyframeAnimationOptions) => node.animate(frames, { duration, easing: motion.out, ...more })

/**
 * 这一轮更新里各处先把位置量完，再一起动手，都在画出来之前。边量边动的话，每动一下，下一处再量都要把整页重排一遍。
 */
let queued: (() => void)[] | undefined
function later(act: () => void) {
  if (queued) { queued.push(act); return }
  const all = queued = [act]
  queueMicrotask(() => { queued = undefined; for (const one of all) one() })
}

type Look = 'menu' | 'sheet' | 'veil' | 'fold'
/** 还没出来时的样子。fold 另算高度。 */
const hidden: Record<Exclude<Look, 'fold'>, Keyframe> = {
  menu: { opacity: 0, transform: 'translateY(-6px)' },
  sheet: { opacity: 0, transform: 'scale(.97)' },
  veil: { opacity: 0 },
}
/** 折起来时的样子：连同留白和上下间距一起收掉，播完拿走时别的东西不再跳一下。 */
function folded(node: HTMLElement): Keyframe {
  const box = getComputedStyle(node.parentElement!), gap = box.display.includes('flex') && box.flexDirection.startsWith('column') ? parseFloat(box.rowGap) || 0 : 0
  return { height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: `${-gap}px`, borderTopWidth: '0px', borderBottomWidth: '0px', opacity: 0, boxSizing: 'border-box', overflow: 'clip' }
}
const unfolded = (node: HTMLElement): Keyframe => {
  const { marginTop, marginBottom, paddingTop, paddingBottom, borderTopWidth, borderBottomWidth, opacity } = getComputedStyle(node)
  return { height: node.getBoundingClientRect().height + 'px', minHeight: '0px', marginTop, marginBottom, paddingTop, paddingBottom, borderTopWidth, borderBottomWidth, opacity, boxSizing: 'border-box', overflow: 'clip' }
}

const leaving = new WeakSet<Node>()
/** 照原样留一个影子：不能点、读屏不读、不占编号，画布上的图也带着。 */
function shadow(node: HTMLElement) {
  const ghost = node.cloneNode(true) as HTMLElement, drawn = node.querySelectorAll('canvas')
  ghost.querySelectorAll('canvas').forEach((canvas, index) => { if (canvas.width && canvas.height) canvas.getContext('2d')?.drawImage(drawn[index]!, 0, 0) })
  ghost.inert = true
  for (const one of [ghost, ...ghost.querySelectorAll('[id], [name], [role], [data-glide]')]) for (const name of ['id', 'name', 'role', 'data-glide']) one.removeAttribute(name)
  ghost.setAttribute('aria-hidden', 'true')
  return ghost
}
const vanish = (ghost: HTMLElement, frames: Keyframe[], duration: number) => { play(ghost, frames, duration, { fill: 'forwards' }).finished.catch(() => {}).finally(() => ghost.remove()) }

/** 界面就要把它拿走：在原处留个影子播完退场再消失。真东西立刻没了，所以不会点到两次。 */
export function leave(node: HTMLElement, look: Look) {
  for (let up = node.parentElement; up; up = up.parentElement) if (leaving.has(up)) return
  if (!node.isConnected || !canMove()) return
  leaving.add(node)
  const { opacity, transform } = getComputedStyle(node)
  const frames = look === 'fold' ? [unfolded(node), folded(node)] : [{ opacity, transform }, hidden[look]]
  const ghost = shadow(node)
  node.after(ghost)
  ghost.scrollTop = node.scrollTop
  vanish(ghost, frames, look === 'fold' ? motion.appear : motion.react)
}
/** 刚出来：从还没出来的样子播到现在的样子。 */
export function enter(node: HTMLElement, look: Look) {
  if (canMove()) play(node, look === 'fold' ? [folded(node), unfolded(node)] : [hidden[look], {}], motion.appear)
}

/**
 * 给会出现和消失的东西：出来时播进场，拿走时播退场。用法是把返回值写在它的 ref 上。
 * 页面刚打开时就在的不播；整个组件就是那个弹层时传 mount，一挂上就播。
 */
export function useAppear<T extends HTMLElement>(look: Look, { ref, mount = false }: { ref?: RefObject<T>; mount?: boolean } = {}) {
  const shown = useRef<T | null>(null), ready = useRef(mount)
  useEffect(() => { ready.current = true }, [])
  return useCallback((node: T | null) => {
    if (ref) (ref as { current: T | null }).current = node
    if (node && ready.current) enter(node, look)
    if (!node && shown.current) leave(shown.current, look)
    shown.current = node
  }, [look, ref])
}
/** 会出现和消失的一块：on 为真才在。这个组件自己要一直挂着，才分得清是刚点开的还是页面打开时就在的。 */
export function Appear({ on, look, tag = 'div', box, ...rest }: HTMLAttributes<HTMLElement> & { on: boolean; look: Look; tag?: 'div' | 'ol' | 'ul' | 'pre' | 'section'; box?: RefObject<HTMLElement>; [data: `data-${string}`]: string | undefined }) {
  const ref = useAppear<HTMLElement>(look, box && { ref: box })
  return on ? createElement(tag, { ...rest, ref }) : null
}

/** 一段文字从收着变成全文，或者反过来：高度从旧的走到新的，不一下子撑开。 */
export function stretch(node: Element | null, change: () => void) {
  if (!node || !canMove()) { change(); return }
  const from = node.getBoundingClientRect().height
  flushSync(change)
  const to = node.getBoundingClientRect().height
  if (Math.abs(to - from) > 1) play(node, [{ height: from + 'px', overflow: 'clip' }, { height: to + 'px', overflow: 'clip' }], motion.appear)
}

type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
/**
 * 一组里只选一个的（导航、筛选、页签）：选中的底色从上一个滑到这一个。底色画在被选中那一个的 ::before 上，
 * 平时跟着它自己的大小走，所以拖宽窗口时不会慢半拍。滑到一半又选了别的，从当时的位置接着滑。
 */
export function useSlide<T extends HTMLElement>(selected: string) {
  const group = useRef<T>(null)
  const last = useRef<{ node: Element; from?: Box; animation?: Animation }>()
  useLayoutEffect(() => {
    const node = group.current?.querySelector(selected) ?? undefined, before = last.current
    if (node === before?.node) return
    last.current = node && { node }
    if (!node || !before?.node.isConnected || !canMove()) return
    const to = node.getBoundingClientRect(), from: Box = before.node.getBoundingClientRect()
    if (!to.width || !to.height || !from.width) return
    const done = before.animation?.effect?.getComputedTiming().progress
    const mix = (key: keyof Box) => before.from && typeof done === 'number' ? before.from[key] + (from[key] - before.from[key]) * done : from[key]
    const start = { left: mix('left'), top: mix('top'), width: mix('width'), height: mix('height') }
    const slide: NonNullable<typeof last.current> = last.current = { node, from: start }
    later(() => { slide.animation = play(node, [
      { transform: `translate(${start.left - to.left}px, ${start.top - to.top}px) scale(${start.width / to.width}, ${start.height / to.height})` }, { transform: 'none' },
    ], motion.appear, { pseudoElement: '::before' }) })
  })
  return group
}

/**
 * 清单换了顺序、多了或少了一条：每条从原来的地方挪到新的地方，新来的淡入，走了的在原处淡出。
 * 要挪的写上 data-glide，值在清单里不重复；within 是装它们的那一层，要写 position: relative。
 * 只在 order 变了时量位置；still 为真的这一次直接换（刚读进来，不是谁在动）。view 是在看哪一份，筛选、搜索、放大换了它就整份换，
 * 随后按新高度重排的那几次也不滑。
 */
export class Glide extends Component<{ order: string; view?: string; still?: boolean; within: RefObject<HTMLElement>; children: ReactNode }> {
  private gliding: Animation[] = []
  private turned = -Infinity
  private spots() {
    const spots = new Map<string, { node: HTMLElement; top: number; left: number; width: number; seen: boolean }>(), box = this.props.within.current
    if (!box) return spots
    const frame = box.getBoundingClientRect()
    for (const node of box.querySelectorAll<HTMLElement>('[data-glide]')) {
      const { top, left, bottom, width } = node.getBoundingClientRect(), key = node.dataset.glide!
      if (!spots.has(key)) spots.set(key, { node, top: top - frame.top, left: left - frame.left, width, seen: bottom > frame.top && top < frame.bottom })
    }
    return spots
  }
  override getSnapshotBeforeUpdate(before: Glide['props']) {
    if (before.view !== this.props.view) this.turned = performance.now()
    return before.order !== this.props.order && !this.props.still && performance.now() - this.turned > motion.react && canMove() ? this.spots() : null
  }
  override componentDidUpdate(_: Glide['props'], __: unknown, before: ReturnType<Glide['spots']> | null) {
    const box = this.props.within.current
    if (!before?.size || !box) return
    // 上一次还没滑完的先停，量到的才是真正的新位置；从哪里接着滑已经记在 before 里。
    // 自己记着哪些在滑，不问 getAnimations：每问一次，浏览器都要先把整页样式算完。
    for (const animation of this.gliding) animation.cancel()
    this.gliding = []
    const now = this.spots()
    const { scrollTop, clientTop, clientLeft } = box
    later(() => {
      for (const [key, { node, top, left, seen, width }] of before) if (seen && !now.has(key)) {
        const ghost = shadow(node)
        Object.assign(ghost.style, { position: 'absolute', margin: '0', boxSizing: 'border-box', top: `${top + scrollTop - clientTop}px`, left: `${left - clientLeft}px`, width: `${width}px` })
        box.append(ghost)
        vanish(ghost, [{ opacity: 1 }, { opacity: 0 }], motion.react)
      }
      for (const [key, { node, top, left, seen }] of now) {
        const old = before.get(key)
        // 前后都不在眼前的不动，长清单里只有看得见的几条在播。
        if (!seen && !old?.seen) continue
        if (!old) play(node, [{ opacity: 0 }, {}], motion.appear, { easing: motion.ease })
        else if (Math.abs(old.top - top) > .5 || Math.abs(old.left - left) > .5) {
          this.gliding.push(play(node, [{ transform: `translate(${old.left - left}px, ${old.top - top}px)` }, { transform: 'none' }], motion.move))
        }
      }
    })
  }
  override render() { return this.props.children }
}

/** 整页换样子（日间、夜间）：新旧两幅交叠着换。换到一半又换，直接从新的接着来。 */
export function crossfade(change: () => void) {
  if (!canMove() || typeof document.startViewTransition !== 'function') { change(); return }
  const root = document.documentElement
  root.dataset.crossfade = ''
  const turn = document.startViewTransition(() => flushSync(change))
  crossing = turn
  void turn.ready.catch(() => {})
  void turn.finished.catch(() => {}).finally(() => { if (crossing === turn) delete root.dataset.crossfade })
}
let crossing: ViewTransition | undefined
