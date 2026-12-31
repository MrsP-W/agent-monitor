import { useSyncExternalStore } from 'react'

export const foregroundSnapshot = () => typeof document === 'undefined' || document.documentElement.dataset.foreground !== 'false'
export function subscribeForeground(change: () => void) {
  window.addEventListener('monitor-foreground', change)
  return () => window.removeEventListener('monitor-foreground', change)
}
export function useForeground() {
  return useSyncExternalStore(subscribeForeground, foregroundSnapshot)
}

/** 窗口看得见：不在前面也算，隐藏、最小化、锁屏、休眠不算。 */
export const visibleSnapshot = () => document.documentElement.dataset.visible === 'true'
export function subscribeVisible(change: () => void) {
  window.addEventListener('monitor-visible', change)
  return () => window.removeEventListener('monitor-visible', change)
}
export function useVisible() {
  return useSyncExternalStore(subscribeVisible, visibleSnapshot)
}

const startOfToday = () => new Date(Date.now()).setHours(0, 0, 0, 0)
function subscribeToday(change: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = () => {
    clearTimeout(timer)
    change()
    if (foregroundSnapshot() || visibleSnapshot()) timer = setTimeout(check, new Date().setHours(24, 0, 0, 0) - Date.now())
  }
  check()
  const stops = [subscribeForeground(check), subscribeVisible(check)]
  return () => { clearTimeout(timer); for (const stop of stops) stop() }
}
/** 今天零点。窗口看得见时过了午夜就换，不在最前面也一样；看不见时不计时，再看见时马上核对。写着「今天」的数字都按它算。 */
export function useToday() {
  return useSyncExternalStore(subscribeToday, startOfToday)
}
