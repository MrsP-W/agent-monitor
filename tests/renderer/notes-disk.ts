import { vi } from 'vitest'
import type { ProjectBridge } from '../../src/shared/project.ts'

/** 假的草稿存放处：存着什么、存不存得上都能换。reopened 是照现在存着的另开一份，当作重新打开监控台。 */
export function notesDisk(saved: Record<string, unknown> = {}) {
  const disk = {
    saved: new Map<string, unknown>(Object.entries(saved)), broken: false, unread: false,
    project: {
      onChange: () => () => {}, read: async () => null, drafts: async () => [], saveDraft: async () => true,
      notes: vi.fn(async () => { if (disk.unread) throw new Error('读不出来'); return structuredClone([...disk.saved].map(([place, value]) => ({ place, value }))) }),
      saveNote: vi.fn(async (place: string, value: object | null) => { if (disk.broken) return false; if (value) disk.saved.set(place, structuredClone(value)); else disk.saved.delete(place); return true }),
    } as unknown as ProjectBridge,
    reopened: () => notesDisk(Object.fromEntries(disk.saved)),
  }
  return disk
}

/** 正常退出：窗口关掉的那一刻存。强制退出：停笔半秒后直接没了，什么收尾都来不及做。 */
export const quits = [['正常退出', async () => { window.dispatchEvent(new Event('pagehide')) }], ['强制退出', () => vi.advanceTimersByTimeAsync(500)]] as const
