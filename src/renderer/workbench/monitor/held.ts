import { useSyncExternalStore } from 'react'

/** 点了以后隔这么久才真的发出去，这期间可以撤回。 */
export const HOLD_MS = 5_000

/** label 是要发出的内容；at 到了就发。 */
export interface Held { label: string; at: number }

const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** 换页、收起卡片都不影响，所以记在组件外面。窗口收进菜单栏也照发，退出监控台才不发，那件事还在等他。 */
let held: ReadonlyMap<string, Held> = new Map()
const listeners = new Set<() => void>()
function change(key: string, value?: Held) {
  const next = new Map(held)
  if (value) next.set(key, value)
  else next.delete(key)
  held = next
  for (const listener of listeners) listener()
}

/** 等几秒再做。同一件已经在等的不重复排。 */
export function hold(key: string, label: string, run: () => void): void {
  if (held.has(key)) return
  timers.set(key, setTimeout(() => { timers.delete(key); run(); change(key) }, HOLD_MS))
  change(key, { label, at: Date.now() + HOLD_MS })
}

export function takeBack(key: string): void {
  clearTimeout(timers.get(key))
  timers.delete(key)
  if (held.has(key)) change(key)
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useHeld = () => useSyncExternalStore(subscribe, () => held)
