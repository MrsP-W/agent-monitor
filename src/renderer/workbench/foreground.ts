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
