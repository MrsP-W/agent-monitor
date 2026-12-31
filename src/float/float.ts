import type { FloatApp, FloatBridge, FloatLetter, FloatView } from '../shared/float.ts'

const bridge = (window as unknown as { floatBar: FloatBridge }).floatBar
const bar = document.querySelector<HTMLElement>('.bar')!
const icon = (name: string) => bar.querySelector<HTMLElement>(`[data-item="${name}"]`)!
const helpers = ['codex', 'antigravity'] as const
const names = { codex: 'ChatGPT（Codex）', antigravity: 'Antigravity' }
const calm = matchMedia('(prefers-reduced-motion: reduce)')
/** 前后两封信隔开这么久，看得出是两封。 */
const GAP_MS = 260
const FLY_MS = 1250
/** 其余的时长和曲线与 src/renderer/motion.ts 同一套。 */
const motion = { appear: 220, move: 320, out: 'cubic-bezier(.2, .8, .2, 1)' }
const play = (node: Element, frames: Keyframe[], duration: number, more?: KeyframeAnimationOptions) => node.animate(frames, { duration, easing: motion.out, ...more })

let view: FloatView | undefined
/** 正在飞出去的：图标先不呼吸，等信到了再开始；同一件的回信也等它到了再飞。 */
const outgoing = new Map<number, Promise<void>>()
let round = 0

function badge(element: HTMLElement, count: number) {
  const mark = element.querySelector<HTMLElement>('b')!
  const text = count > 99 ? '99+' : String(count)
  // 数变了轻轻顶一下；从没有到有是自己长出来的，不再顶。
  if (count && mark.classList.contains('on') && mark.textContent !== text && !calm.matches && !view?.stop) play(mark, [{ transform: 'scale(1.15)' }, {}], motion.appear)
  if (count) mark.textContent = text
  mark.classList.toggle('on', count > 0)
}
/** 有活就呼吸；活交回时从呼吸到的样子慢慢落回去，不一下子弹回原样。落在呼吸外面那两层：还没落完又来活，当场接着呼吸。 */
function breathe(element: HTMLElement, busy: boolean) {
  const pop = element.firstElementChild!, tile = pop.firstElementChild!, ink = tile.firstElementChild!
  const rest = element.classList.contains('busy') && !busy && !calm.matches && !view!.stop
  const { transform } = getComputedStyle(tile), { opacity } = getComputedStyle(ink, '::before')
  element.classList.toggle('busy', busy)
  if (!rest) return
  // 叠上去：正在弹的时候交回，也从当时的大小接着落。
  play(pop, [{ transform }, { transform: 'scale(1)' }], motion.move, { composite: 'add' })
  play(ink, [{ opacity }, {}], motion.move)
}
function paint() {
  if (!view) return
  for (const name of helpers) {
    // 数字和点开的清单对得上，派出去就算；图标等信到了再呼吸。
    const jobs = view.work[name], count = jobs.length, element = icon(name)
    breathe(element, jobs.some(id => !outgoing.has(id)))
    badge(element, count)
    element.title = `打开 ${names[name]}`
    element.querySelector('b')!.title = `正在做 ${count} 件，点开看是哪些`
  }
  breathe(icon('claude'), view.claude)
  badge(icon('claude'), view.waiting)
  icon('claude').title = '打开 Claude'
  icon('claude').querySelector('b')!.title = `${view.waiting} 件事等你处理`
}
/** 弹在呼吸外面那一层，叠在当时的大小上：正在呼吸、或呼吸还没落完时，弹完也接得上。前一下还没弹完时不再叠一下。 */
const bounces = new Map<HTMLElement, Animation>()
function bounce(element: HTMLElement) {
  if (bounces.get(element)?.playState === 'running') return
  bounces.set(element, play(element.firstElementChild!, [{ transform: 'scale(1)' }, { transform: 'scale(1.1)' }, { transform: 'scale(1)' }], motion.move, { composite: 'add' }))
}

async function fly({ to, back }: FloatLetter) {
  const start = icon(back ? to : 'claude'), end = icon(back ? 'claude' : to)
  const middle = (element: HTMLElement) => element.offsetTop + element.offsetHeight / 2
  const x = bar.clientWidth / 2, from = middle(start), till = middle(end)
  const { left, right } = view!.room
  const bend = (back ? right : !left) ? bar.clientWidth + 42 : -42
  const letter = document.querySelector<HTMLTemplateElement>('template')!.content.firstElementChild!.cloneNode(true) as HTMLElement
  letter.classList.toggle('back', back)
  letter.style.offsetPath = `path("M${x} ${from} C${bend} ${from},${bend} ${till},${x} ${till}")`
  bar.append(letter)
  bounce(start)
  const lean = till > from ? 9 : -9
  await play(letter, [
    { offsetDistance: '0%', opacity: 0, transform: 'scale(.35)' },
    { offsetDistance: '14%', opacity: 1, transform: `scale(1) rotate(${-lean}deg)`, offset: .2 },
    { offsetDistance: '86%', opacity: 1, transform: `scale(1) rotate(${lean}deg)`, offset: .8 },
    { offsetDistance: '100%', opacity: 0, transform: 'scale(.35)' },
  ], FLY_MS, { easing: 'cubic-bezier(.45,.05,.3,1)' }).finished
  if (!letter.isConnected) return
  letter.remove()
  bounce(end)
}

let next = 0
const nap = (ms: number) => new Promise(done => setTimeout(done, ms))
async function post(letter: FloatLetter) {
  const mine = round, wait = Math.max(0, next - performance.now())
  next = performance.now() + wait + GAP_MS
  await nap(wait)
  if (letter.back) await outgoing.get(letter.id)
  // 收掉动画会让它中断，不算出错。
  if (mine === round) await fly(letter).catch(() => {})
}
/** 没飞完的、还在排队的和正在弹的都收掉。 */
function settle() {
  round++
  next = 0
  outgoing.clear()
  for (const letter of bar.querySelectorAll('.letter')) letter.remove()
  for (const name of [...helpers, 'claude']) for (const motion of icon(name).getAnimations({ subtree: true })) if (!(motion instanceof CSSAnimation)) motion.cancel()
}
// 开着浮标时改了系统的「减少动态效果」，当场跟上。
calm.addEventListener('change', () => { if (calm.matches) settle(); paint() })
bridge.onView(value => {
  view = value
  bar.classList.toggle('still', value.stop === true)
  if (value.stop) settle()
  if (!calm.matches) for (const letter of value.letters) {
    const flight = post(letter)
    if (letter.back) continue
    outgoing.set(letter.id, flight)
    void flight.then(() => { if (outgoing.get(letter.id) === flight) outgoing.delete(letter.id); paint() })
  }
  paint()
})

// 整个窗口平时让点击穿过去，鼠标到了玻璃条上才接住。
let inside = false, held: { x: number; y: number; moved: boolean; item: FloatApp | undefined; mark: boolean } | undefined
const setInside = (value: boolean) => { if (value !== inside) bridge.over(inside = value) }
const itemOf = (event: MouseEvent) => (event.target as Element).closest<HTMLElement>('[data-item]')?.dataset.item as FloatApp | undefined
const onBar = (event: MouseEvent) => {
  const box = bar.getBoundingClientRect()
  return event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom
}
addEventListener('mousemove', event => { if (!held) setInside(onBar(event)) })
document.addEventListener('mouseleave', () => { if (!held) setInside(false) })
bar.addEventListener('pointerdown', event => {
  if (event.button !== 0 || event.ctrlKey) return
  // 数字正在收起时点到它，不当成点图标。
  const mark = (event.target as Element).closest('b')
  held = { x: event.screenX, y: event.screenY, moved: false, item: mark && !mark.classList.contains('on') ? undefined : itemOf(event), mark: mark !== null }
  bar.setPointerCapture(event.pointerId)
  bridge.drag('start')
})
bar.addEventListener('pointermove', event => {
  if (!held) return
  if (!held.moved && Math.hypot(event.screenX - held.x, event.screenY - held.y) < 4) return
  held.moved = true
  bar.classList.add('dragging')
  bridge.drag('move')
})
bar.addEventListener('pointerup', event => {
  const was = held
  held = undefined
  bar.classList.remove('dragging')
  if (was) bridge.drag(was.moved ? 'end' : 'drop')
  if (was?.moved) { /* 拖过了，不算点。 */ }
  else if (was?.item && !was.mark) bridge.press(was.item)
  else if (was?.item === 'claude') bridge.press('waiting')
  else if (was?.item) bridge.menu(was.item)
  setInside(onBar(event))
})
bar.addEventListener('pointercancel', () => { if (held) bridge.drag(held.moved ? 'end' : 'drop'); held = undefined; bar.classList.remove('dragging') })
addEventListener('contextmenu', event => { event.preventDefault(); if (onBar(event)) bridge.menu(itemOf(event)) })
