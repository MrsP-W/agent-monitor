// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Appear, bringIntoView, Glide, motion, stretch, useLinger, useSlide } from '../../src/renderer/motion.ts'

/** 每一段动画：在谁身上、从什么样子到什么样子；end 是播完，cancel 是中途停下。 */
interface Played { node: Element; frames: Keyframe[]; pseudo: string | undefined; live: boolean; end: () => void }
let played: Played[] = [], heights = new Map<string, number>()
const live = () => played.filter(one => one.live)
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

beforeEach(() => {
  played = []; heights = new Map()
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('no-preference'), addEventListener() {}, removeEventListener() {} }))
  Element.prototype.animate = function (this: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
    let finish!: () => void, stop!: (error: Error) => void
    const finished = new Promise<void>((ok, fail) => { finish = ok; stop = fail })
    const one: Played = { node: this, frames, pseudo: options.pseudoElement ?? undefined, live: true, end: () => { one.live = false; finish() } }
    played.push(one)
    return { finished, cancel() { if (one.live) { one.live = false; stop(new Error('停下')) } }, effect: { getComputedTiming: () => ({ progress: one.live ? .5 : null }) } } as unknown as Animation
  } as typeof Element.prototype.animate
  // 清单按排在第几个算位置，其余按写好的高度算。
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const row = this.matches('[data-glide]') ? [...this.parentElement!.children].indexOf(this) : 0, left = Number((this as HTMLElement).dataset.x ?? 0)
    const height = this.matches('[data-glide]') ? 20 : heights.get((this.hasAttribute('aria-hidden') ? '影子：' : '') + this.textContent) ?? 400
    return { top: row * 20, bottom: row * 20 + height, left, right: left + 50, width: 50, height, x: left, y: row * 20, toJSON() {} }
  })
})
afterEach(() => { cleanup(); document.documentElement.dataset.foreground = 'true'; vi.restoreAllMocks(); vi.unstubAllGlobals(); Reflect.deleteProperty(Element.prototype, 'animate') })
const back = () => { document.documentElement.dataset.foreground = 'false'; window.dispatchEvent(new Event('monitor-foreground')) }

it('弹层收到一半又打开：影子拿走，从它当时的样子接着出来，不会叠两份', async () => {
  const { container, rerender } = render(<Appear on={false} look="menu">内容</Appear>)
  rerender(<Appear on look="menu">内容</Appear>)
  rerender(<Appear on={false} look="menu">内容</Appear>)
  const ghost = container.querySelector<HTMLElement>('[aria-hidden="true"]')!
  expect(ghost.textContent).toBe('内容')
  ghost.style.opacity = '0.4'
  rerender(<Appear on look="menu">内容</Appear>)
  expect(container.children).toHaveLength(1)
  expect(played.at(-1)!.frames[0]!.opacity).toBe('0.4')
  rerender(<Appear on={false} look="menu">内容</Appear>)
  played.at(-1)!.end()
  await settle()
  expect(container.children).toHaveLength(0)
})

it('窗口去了后面：正在播的全部停下，影子收走，回来不接着播', async () => {
  const { container, rerender } = render(<Appear on={false} look="fold">内容</Appear>)
  rerender(<Appear on look="fold">内容</Appear>)
  rerender(<Appear on={false} look="fold">内容</Appear>)
  expect(live().length).toBeGreaterThan(0)
  back()
  await settle()
  expect(live()).toHaveLength(0)
  expect(container.children).toHaveLength(0)
})

function Rows({ rows, view = '', ready = true }: { rows: string[]; view?: string; ready?: boolean }) {
  const box = useRef<HTMLUListElement>(null)
  return <Glide within={box} view={view} ready={ready} order={rows.join()}>{rows.length ? <ul ref={box}>{rows.map(row => <li key={row} data-glide={row}>{row}</li>)}</ul> : <p>空的</p>}</Glide>
}
const ghosts = () => [...document.querySelectorAll('[aria-hidden="true"]')].map(one => one.textContent)

it('清单里走了的淡出，淡到一半又回来只剩一份；换一份看时旧的动画全部停下', async () => {
  const { rerender } = render(<Rows rows={['甲', '乙', '丙']} />)
  rerender(<Rows rows={['乙', '丙']} />); await settle()
  expect(ghosts()).toEqual(['甲'])
  expect(live().map(one => one.node.textContent)).toEqual(['甲', '乙', '丙'])
  rerender(<Rows rows={['甲', '乙', '丙']} />); await settle()
  expect(ghosts()).toEqual([])
  rerender(<Rows rows={['丙', '乙']} />); await settle()
  expect(live().length).toBeGreaterThan(0)
  rerender(<Rows rows={['丙']} view="别的" />); await settle()
  expect([live().length, ghosts()]).toEqual([0, []])
})

it('还没开播就换了一份看：排着队的作废，走了的不会又冒出来；往下翻着看时不挪', async () => {
  const { rerender, container } = render(<Rows rows={['甲', '乙']} />)
  rerender(<Rows rows={['乙']} />)
  rerender(<Rows rows={['乙']} view="别的" />); await settle()
  expect([played.length, ghosts()]).toEqual([0, []])
  cleanup()
  const list = render(<Rows rows={['甲', '乙', '丙']} />)
  list.container.querySelector('ul')!.scrollTop = 30
  list.rerender(<Rows rows={['丙', '甲', '乙', '丁']} />); await settle()
  expect(live().map(one => one.node.textContent)).toEqual(['丁'])
  expect(container.isConnected).toBe(false)
})

it('空清单来了第一条会淡入；刚读进来的整份直接出现', async () => {
  const { rerender } = render(<Rows rows={[]} ready={false} />)
  rerender(<Rows rows={['甲']} />); await settle()
  expect(played).toEqual([])
  rerender(<Rows rows={[]} />); await settle()
  rerender(<Rows rows={['乙']} />); await settle()
  expect(live().map(one => [one.node.textContent, one.frames[0]!.opacity])).toEqual([['乙', 0]])
})

it('长文字收起时先留着全文，走到一半再点从当时的高度往回走', async () => {
  heights.set('短', 100).set('很长的全文', 300).set('影子：很长的全文', 300)
  function Text() {
    const [open, setOpen] = useState(false), box = useRef<HTMLParagraphElement>(null)
    return <><p ref={box}>{open ? '很长的全文' : '短'}</p><button onClick={() => stretch(box.current, () => setOpen(!open))}>点</button></>
  }
  const { getByText, container } = render(<Text />), click = () => fireEvent.click(getByText('点'))
  click()
  expect(played.at(-1)!.frames.map(one => one.height)).toEqual(['100px', '300px'])
  played.at(-1)!.end(); await settle()
  click()
  const ghost = container.querySelector('[aria-hidden="true"]')!
  expect(ghost.textContent).toBe('很长的全文')
  expect(played.at(-1)!.node).toBe(ghost)
  expect(played.at(-1)!.frames.map(one => one.height)).toEqual(['300px', '100px'])
  heights.set('影子：很长的全文', 220)
  click()
  expect(ghosts()).toEqual([])
  expect(played.at(-1)!.frames[0]!.height).toBe('220px')
  expect(live()).toHaveLength(1)
  expect(container.querySelector('p')!.style.position).toBe('')
})

it('一组按钮跟着内容整块重建，选中的底色照样从上一个滑过来', async () => {
  function Tabs({ on }: { on: number }) {
    const group = useSlide<HTMLDivElement>('[aria-pressed="true"]', '试')
    return <div ref={group}>{[0, 1].map(one => <button key={one} data-x={one * 100} aria-pressed={one === on}>{one}</button>)}</div>
  }
  const { rerender } = render(<Tabs key="a" on={0} />)
  rerender(<Tabs key="b" on={1} />); await settle()
  expect(played.map(one => [one.node.textContent, one.pseudo, one.frames[0]!.transform])).toEqual([['1', '::before', 'translate(-100px, 0px) scale(1, 1)']])
})

it('展开的正文等高度收完才撤掉；不能动时当场撤', () => {
  vi.useFakeTimers()
  function Body({ open }: { open: boolean }) { return useLinger(open) ? <pre>正文</pre> : null }
  const { rerender, container } = render(<Body open />)
  rerender(<Body open={false} />)
  expect(container.textContent).toBe('正文')
  act(() => { vi.advanceTimersByTime(motion.appear) })
  expect(container.textContent).toBe('')
  rerender(<Body open />)
  document.documentElement.dataset.foreground = 'false'
  rerender(<Body open={false} />)
  expect(container.textContent).toBe('')
  vi.useRealTimers()
})

it('跳到刚展开的清单里：外面的展开当场到位再滚，自己和旁边的照常播', () => {
  const at: number[] = []
  Element.prototype.scrollIntoView = () => { at.push(live().length) }
  const view = (on: boolean) => <><Appear on={on} look="fold"><p>要看的</p></Appear><Appear on={on} look="fold">旁边的</Appear></>
  const { rerender, getByText } = render(view(false))
  rerender(view(true))
  expect(live()).toHaveLength(2)
  bringIntoView(getByText('要看的'))
  expect(at).toEqual([1])
  expect(live().map(one => one.node.textContent)).toEqual(['旁边的'])
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})
