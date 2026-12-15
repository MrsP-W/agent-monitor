import { useSyncExternalStore } from 'react'

export const foregroundSnapshot = () => typeof document === 'undefined' || document.documentElement.dataset.foreground !== 'false'
export function subscribeForeground(change: () => void) {
  window.addEventListener('monitor-foreground', change)
  return () => window.removeEventListener('monitor-foreground', change)
}
export function useForeground() {
  return useSyncExternalStore(subscribeForeground, foregroundSnapshot)
}
