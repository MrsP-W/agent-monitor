import { Component, createElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { foregroundSnapshot, subscribeForeground } from './workbench/foreground.ts'

/** 和 theme/motion.css 同一套数；tests/styles/motion.client.spec.ts 核对两边一致。 */
export const motion = { react: 140, appear: 220, move: 320, ease: 'cubic-bezier(.25, .1, .25, 1)', out: 'cubic-bezier(.2, .8, .2, 1)' } as const

/** 现在能不能动：窗口在前面，系统也没要求减少动态效果。读不到系统设置时当作不能动。 */
export const canMove = () => foregroundSnapshot() && window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true

const playing = new Map<Animation, Element>()
let crossing: ViewTransition | undefined
/** 除样式过渡以外，界面上的动画都从这里播。播完、中途停下都会走到 done。 */
function play(node: Element, frames: Keyframe[], duration: number, more?: KeyframeAnimationOptions, done?: () => void) {
  const animation = node.animate(frames, { duration, easing: motion.out, ...more })
  playing.set(animation, node)
  void animation.finished.catch(() => {}).then(() => { playing.delete(animation); done?.() })
  return animation
}
/** 播到一半窗口去了后面，或者系统改成减少动态效果：当场停在最后的样子，回来也不接着播。 */
function settle() {
  if (canMove()) return
  for (const animation of playing.keys()) animation.cancel()
  crossing?.skipTransition()
}
if (typeof window !== 'undefined') {
  subscribeForeground(settle)
  window.matchMedia?.('(prefers-reduced-motion: no-preference)').addEventListener?.('change', settle)
}

/**
 * 滚到看得见的地方。外面正在展开的先当场到位：展开到一半高度不对，也不让滚，这时滚等于没滚。
 * 要在展开它的那次更新之后调用（useEffect），早了外面还没开始播。
 */
export function bringIntoView(node: Element | null | undefined, block: ScrollLogicalPosition = 'nearest') {
  if (!node) return
  for (const [animation, target] of playing) if (target !== node && target.contains(node)) animation.cancel()
  node.scrollIntoView?.({ block })
}

/**
 * 这一轮更新里各处先把位置量完，再一起动手，都在画出来之前。边量边动的话，每动一下，下一处再量都要把整页重排一遍。
 */
let queued: (() => void)[] | undefined
function later(act: () => void) {
  if (queued) { queued.push(act); return }
  const all = queued = [act]
  queueMicrotask(() => { queued = undefined; if (canMove()) for (const one of all) one() })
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

const leaving = new WeakSet<Node>(), entering = new WeakMap<Node, Animation>()
/** 照原样留一个影子：不能点、读屏不读、不占编号，画布上的图也带着。 */
function shadow(node: HTMLElement) {
  const ghost = node.cloneNode(true) as HTMLElement, drawn = node.querySelectorAll('canvas')
  ghost.querySelectorAll('canvas').forEach((canvas, index) => { if (canvas.width && canvas.height) canvas.getContext('2d')?.drawImage(drawn[index]!, 0, 0) })
  ghost.inert = true
  for (const one of [ghost, ...ghost.querySelectorAll('[id], [name], [role], [data-glide]')]) for (const name of ['id', 'name', 'role', 'data-glide']) one.removeAttribute(name)
  ghost.setAttribute('aria-hidden', 'true')
  return ghost
}
const vanish = (ghost: HTMLElement, frames: Keyframe[], duration: number) => play(ghost, frames, duration, { fill: 'forwards' }, () => ghost.remove())
/** 这一刻看到的样子，动到一半也算。 */
const seen = (node: HTMLElement, look: Look): Keyframe => {
  if (look === 'fold') return unfolded(node)
  const { opacity, transform } = getComputedStyle(node)
  return { opacity, transform }
}

/** 界面就要把它拿走：在原处留个影子播完退场再消失。真东西立刻没了，所以不会点到两次。交回影子，马上又要出来时从它那里接着播。 */
export function leave(node: HTMLElement, look: Look) {
  for (let up = node.parentElement; up; up = up.parentElement) if (leaving.has(up)) return
  if (!node.isConnected || !canMove()) return
  leaving.add(node)
  const from = seen(node, look)
  // 有的是同一个节点换个样子接着用，它自己的进场不能接着播。
  entering.get(node)?.cancel()
  const ghost = shadow(node)
  // 里面滚到哪儿，影子也停在哪儿。
  const scrolled = [node, ...node.querySelectorAll('*')].flatMap((one, index) => one.scrollTop || one.scrollLeft ? [{ index, top: one.scrollTop, left: one.scrollLeft }] : [])
  node.after(ghost)
  if (scrolled.length) {
    const all = [ghost, ...ghost.querySelectorAll('*')]
    for (const { index, top, left } of scrolled) { all[index]!.scrollTop = top; all[index]!.scrollLeft = left }
  }
  vanish(ghost, look === 'fold' ? [from, folded(node)] : [from, hidden[look]], look === 'fold' ? motion.appear : motion.react)
  return ghost
}
/** 刚出来：从还没出来的样子播到现在的样子；上一次的影子还没走完，就从影子当时的样子接着来。 */
export function enter(node: HTMLElement, look: Look, ghost?: HTMLElement) {
  const from = ghost?.isConnected && canMove() ? seen(ghost, look) : undefined
  ghost?.remove()
  if (canMove()) entering.set(node, play(node, look === 'fold' ? [from ?? folded(node), unfolded(node)] : [from ?? hidden[look], {}], motion.appear))
  leaving.delete(node)
}

/**
 * 给会出现和消失的东西：出来时播进场，拿走时播退场。用法是把返回值写在它的 ref 上。
 * 页面刚打开时就在的不播；整个组件就是那个弹层时传 mount，一挂上就播。
 */
export function useAppear<T extends HTMLElement>(look: Look, { ref, mount = false }: { ref?: RefObject<T>; mount?: boolean } = {}) {
  const shown = useRef<T | null>(null), ready = useRef(mount), ghost = useRef<HTMLElement>()
  useEffect(() => { ready.current = true }, [])
  return useCallback((node: T | null) => {
    if (ref) (ref as { current: T | null }).current = node
    if (node && ready.current) enter(node, look, ghost.current)
    if (node) ghost.current = undefined
    else if (shown.current) ghost.current = leave(shown.current, look)
    shown.current = node
  }, [look, ref])
}
/** 会出现和消失的一块：on 为真才在。这个组件自己要一直挂着，才分得清是刚点开的还是页面打开时就在的。 */
export function Appear({ on, look, tag = 'div', box, ...rest }: HTMLAttributes<HTMLElement> & { on: boolean; look: Look; tag?: 'div' | 'ol' | 'ul' | 'pre' | 'section'; box?: RefObject<HTMLElement>; [data: `data-${string}`]: string | undefined }) {
  const ref = useAppear<HTMLElement>(look, box && { ref: box })
  return on ? createElement(tag, { ...rest, ref }) : null
}

/** 展开的内容：收起时等高度收完再撤掉，不然字先没了，空壳还在收。 */
export function useLinger(open: boolean) {
  const [linger, setLinger] = useState(open)
  if (open && !linger) setLinger(true)
  useLayoutEffect(() => {
    if (open || !linger) return
    if (!canMove()) { setLinger(false); return }
    const timer = setTimeout(() => setLinger(false), motion.appear)
    return () => clearTimeout(timer)
  }, [open, linger])
  return open || linger
}

const stretching = new WeakMap<Element, { shown: HTMLElement; stop: () => void }>()
/**
 * 一段文字从收着变成全文，或者反过来：高度从旧的走到新的，不一下子撑开。收起时先留着全文的影子，走完才换成截短的，
 * 字不会先没了；走到一半又点，从当时的高度往回走。
 */
export function stretch(node: Element | null, change: () => void) {
  if (!(node instanceof HTMLElement) || !canMove()) { change(); return }
  const last = stretching.get(node), from = (last?.shown ?? node).getBoundingClientRect().height
  last?.stop()
  const full = shadow(node)
  flushSync(change)
  const { height: to, width } = node.getBoundingClientRect()
  if (Math.abs(to - from) <= 1) return
  const closing = to < from, shown = closing ? full : node
  if (closing) {
    node.before(full)
    Object.assign(node.style, { position: 'absolute', visibility: 'hidden', width: width + 'px' })
  }
  let live = true
  const stop = () => {
    if (!live) return
    live = false
    stretching.delete(node)
    if (closing) { full.remove(); Object.assign(node.style, { position: '', visibility: '', width: '' }) }
    animation.cancel()
  }
  const size = (height: number): Keyframe => ({ height: height + 'px', maxHeight: 'none', boxSizing: 'border-box', overflow: 'clip' })
  const animation = play(shown, [size(from), size(to)], motion.appear, closing ? { fill: 'forwards' } : {}, stop)
  stretching.set(node, { shown, stop })
}

type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
/**
 * 一组里只选一个的（导航、筛选、页签）：选中的底色从上一个滑到这一个。底色画在被选中那一个的 ::before 上，
 * 平时跟着它自己的大小走，所以拖宽窗口时不会慢半拍。滑到一半又选了别的，从当时的位置接着滑。
 * 换选中时这一组按钮跟着整块内容一起重建的，给它一个名字 keep，新的一组从旧的那里接着滑。
 */
export function useSlide<T extends HTMLElement>(selected: string, keep?: string) {
  const group = useRef<T>(null)
  const last = useRef<Selected>()
  useLayoutEffect(() => {
    const node = group.current?.querySelector(selected) ?? undefined, before = last.current
    if (node === before?.node) return
    const start = before ? placeOf(before) : keep === undefined ? undefined : kept.get(keep)
    last.current = node && { node }
    if (!node || !start?.width || !canMove()) return
    const to = node.getBoundingClientRect()
    if (!to.width || !to.height) return
    const slide: Selected = last.current = { node, from: start }
    later(() => { slide.animation = play(node, [
      { transform: `translate(${start.left - to.left}px, ${start.top - to.top}px) scale(${start.width / to.width}, ${start.height / to.height})` }, { transform: 'none' },
    ], motion.appear, { pseudoElement: '::before' }) })
  })
  // 拆掉时旧按钮还在页面上，量得到；只留给同一轮里建起来的那一组。
  useLayoutEffect(() => () => {
    const start = keep !== undefined && last.current && placeOf(last.current)
    if (!start) return
    kept.set(keep, start)
    queueMicrotask(() => kept.delete(keep))
  }, [keep])
  return group
}
type Selected = { node: Element; from?: Box; animation?: Animation }
const kept = new Map<string, Box>()
/** 底色此刻画在哪儿，滑到一半也算；按钮已经不在页面上就没有。 */
function placeOf({ node, from, animation }: Selected): Box | undefined {
  if (!node.isConnected) return
  const at = node.getBoundingClientRect(), done = animation?.effect?.getComputedTiming().progress
  const mix = (key: keyof Box) => from && typeof done === 'number' ? from[key] + (at[key] - from[key]) * done : at[key]
  return { left: mix('left'), top: mix('top'), width: mix('width'), height: mix('height') }
}

type Spot = { node: HTMLElement; top: number; left: number; width: number; seen: boolean; opacity: number; host: HTMLElement; inHost: { top: number; left: number } }
/**
 * 清单换了顺序、多了或少了一条：每条从原来的地方挪到新的地方，新来的淡入，走了的在原处淡出；淡到一半又回来，从当时的样子接着来。
 * 要挪的写上 data-glide，值在清单里不重复；within 是装它们的那一层，它和里面能滚动的那层都要写 position: relative。
 * 只在 order 变了时量位置。直接换、不逐条动的有三种：still 为真的这一次；上一次还没读进来（ready 为假）；view 变了，也就是换了一份看
 * （筛选、搜索、放大），随后按新高度重排的那几次也算。
 * 往下翻着看的时候也不挪：浏览器会稳住眼前那一行，再滑就是从正在读的字上划过去。
 */
export class Glide extends Component<{ order: string; view?: string; still?: boolean; ready?: boolean; within: RefObject<HTMLElement>; children: ReactNode }> {
  /** 自己记着哪些在动，不问 getAnimations：每问一次，浏览器都要先把整页样式算完。 */
  private moving = new Map<string, Animation>()
  private ghosts = new Map<string, { node: HTMLElement; animation: Animation }>()
  private turned = -Infinity
  /** 排着队还没开播的那一批属于哪一次更新；停下、又更新了、拆掉了，旧的就作废。 */
  private round = 0
  private halt() {
    this.round++
    for (const animation of this.moving.values()) animation.cancel()
    this.moving.clear()
    for (const key of [...this.ghosts.keys()]) this.drop(key)
  }
  private drop(key: string) {
    const ghost = this.ghosts.get(key)
    this.ghosts.delete(key)
    ghost?.node.remove()
    ghost?.animation.cancel()
  }
  private spots() {
    const spots = new Map<string, Spot>(), box = this.props.within.current
    if (!box) return spots
    const frame = box.getBoundingClientRect(), hosts = new Map<HTMLElement, { host: HTMLElement; area: DOMRect }>()
    // 行真正在哪一层里滚动，就按那一层看它露没露出来，影子也留在那一层，才会跟着被裁掉。
    const hostOf = (parent: HTMLElement) => {
      let found = hosts.get(parent)
      if (!found) {
        let host = parent
        while (host !== box && !/auto|scroll|hidden|clip/u.test(getComputedStyle(host).overflowY)) host = host.parentElement!
        hosts.set(parent, found = { host, area: host.getBoundingClientRect() })
      }
      return found
    }
    const add = (key: string, node: HTMLElement, moving: boolean) => {
      if (spots.has(key)) return
      const { top, left, bottom, width } = node.getBoundingClientRect(), { host, area } = hostOf(node.parentElement!)
      spots.set(key, { node, top: top - frame.top, left: left - frame.left, width, seen: bottom > Math.max(frame.top, area.top) && top < Math.min(frame.bottom, area.bottom),
        opacity: moving ? Number(getComputedStyle(node).opacity) : 1, host, inHost: { top: top - area.top, left: left - area.left } })
    }
    for (const node of box.querySelectorAll<HTMLElement>('[data-glide]')) add(node.dataset.glide!, node, this.moving.has(node.dataset.glide!))
    for (const [key, { node }] of this.ghosts) if (node.isConnected) add(key, node, true)
    return spots
  }
  override getSnapshotBeforeUpdate(before: Glide['props']) {
    if (before.view !== this.props.view) this.turned = performance.now()
    if (before.view === this.props.view && before.order === this.props.order && !this.props.still) return null
    if (this.props.still || before.ready === false || performance.now() - this.turned <= motion.react || !canMove()) { this.halt(); return null }
    return this.spots()
  }
  override componentDidUpdate(_: Glide['props'], __: unknown, before: ReturnType<Glide['spots']> | null) {
    if (!before || !this.props.within.current) return
    // 上一次还没滑完的先停，量到的才是真正的新位置；从哪里接着滑已经记在 before 里。
    for (const animation of this.moving.values()) animation.cancel()
    this.moving.clear()
    const now = new Map([...this.spots()].filter(([, { node }]) => node.dataset.glide !== undefined))
    const scrolls = new Map([...before.values()].map(({ host }) => [host, { top: host.scrollTop - host.clientTop, left: host.scrollLeft - host.clientLeft }]))
    const round = ++this.round
    later(() => {
      if (round !== this.round) return
      for (const [key, { node, seen, width, opacity, host, inHost }] of before) {
        if (now.has(key)) { this.drop(key); continue }
        if (this.ghosts.has(key) || !seen || !host.isConnected) continue
        const ghost = shadow(node), scroll = scrolls.get(host)!
        Object.assign(ghost.style, { position: 'absolute', margin: '0', boxSizing: 'border-box', top: `${inHost.top + scroll.top}px`, left: `${inHost.left + scroll.left}px`, width: `${width}px` })
        host.append(ghost)
        const animation = play(ghost, [{ opacity }, { opacity: 0 }], motion.react, { fill: 'forwards' }, () => { ghost.remove(); if (this.ghosts.get(key)?.node === ghost) this.ghosts.delete(key) })
        this.ghosts.set(key, { node: ghost, animation })
      }
      const move = (key: string, node: HTMLElement, frames: Keyframe[], duration: number, more?: KeyframeAnimationOptions) => {
        const animation: Animation = play(node, frames, duration, more, () => { if (this.moving.get(key) === animation) this.moving.delete(key) })
        this.moving.set(key, animation)
      }
      for (const [key, { node, top, left, seen, host }] of now) {
        const old = before.get(key)
        // 前后都不在眼前的不动，长清单里只有看得见的几条在播。
        if (!seen && !old?.seen) continue
        if (!old) move(key, node, [{ opacity: 0 }, {}], motion.appear, { easing: motion.ease })
        else if (host.scrollTop > 0) { if (old.opacity < 1) move(key, node, [{ opacity: old.opacity }, {}], motion.appear, { easing: motion.ease }) }
        else if (old.opacity < 1 || Math.abs(old.top - top) > .5 || Math.abs(old.left - left) > .5) {
          move(key, node, [{ transform: `translate(${old.left - left}px, ${old.top - top}px)`, ...(old.opacity < 1 && { opacity: old.opacity }) }, { transform: 'none' }], motion.move)
        }
      }
    })
  }
  override componentWillUnmount() { this.halt() }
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
