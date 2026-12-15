import { useSyncExternalStore } from 'react'
import { foregroundSnapshot, subscribeForeground } from '../foreground.ts'

const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined
let unsubscribe: (() => void) | undefined
let sampledAt = 0

function sample() {
  sampledAt = Date.now()
  for (const listener of listeners) listener()
}

function schedule() {
  clearInterval(timer)
  if (foregroundSnapshot()) {
    sample()
    timer = setInterval(sample, 60_000)
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1) {
    unsubscribe = subscribeForeground(schedule)
    if (foregroundSnapshot()) timer = setInterval(sample, 60_000)
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      clearInterval(timer)
      unsubscribe?.()
      sampledAt = 0
    }
  }
}

/** 前台共用分钟时钟，仅在该展示值改变时刷新订阅者。 */
export function useMinuteValue<T extends string | number | undefined>(now: number, format: (at: number) => T) {
  return useSyncExternalStore(subscribe, () => format(Math.max(now, sampledAt)), () => format(now))
}

export function MinuteText({ now, format }: { now: number; format: (at: number) => string }) {
  return useMinuteValue(now, format)
}
