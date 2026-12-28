/** Initial resize delivery from jsdom's modeled offsets; geometry/timing suites supply their own observers. */
import { webcrypto } from 'node:crypto'
import { afterAll, beforeEach } from 'vitest'

const original = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
let installed = false

class TestResizeObserver implements ResizeObserver {
  private readonly targets = new Set<Element>()

  constructor(private readonly callback: ResizeObserverCallback) {}

  observe(target: Element): void {
    if (this.targets.has(target)) return
    this.targets.add(target)
    const width = target instanceof HTMLElement ? target.offsetWidth : 0
    const height = target instanceof HTMLElement ? target.offsetHeight : 0
    const size = [{ inlineSize: width, blockSize: height }]
    this.callback([{
      target, contentRect: new DOMRectReadOnly(0, 0, width, height),
      borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
    }], this)
  }

  unobserve(target: Element): void { this.targets.delete(target) }

  disconnect(): void { this.targets.clear() }
}

beforeEach(() => {
  if (!globalThis.crypto.subtle) Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: webcrypto.subtle })
  // jsdom 没有画布实现，调用会往控制台报“未实现”。默认给 null，需要画布的测试自己换替身。
  if (typeof HTMLCanvasElement !== 'undefined' && !Object.hasOwn(HTMLCanvasElement.prototype.getContext, 'mock')) {
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, writable: true, value: () => null })
  }
  if (typeof document !== 'undefined' && typeof ResizeObserver === 'undefined') {
    // Establish the per-environment default, so vi.unstubAllGlobals restores it.
    Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, writable: true, value: TestResizeObserver })
    installed = true
  }
})

afterAll(() => {
  if (!installed) return
  if (original === undefined) Reflect.deleteProperty(globalThis, 'ResizeObserver')
  else Object.defineProperty(globalThis, 'ResizeObserver', original)
})

// 右下那张卡默认看进度。多数界面测试查的是事件，先替它们选好「事件」；要测进度的自己改回来。
if (typeof window !== 'undefined') beforeEach(() => { localStorage.setItem('dsh-monitor-side-view', 'events') })
