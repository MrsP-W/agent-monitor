/** 用户点过「不用处理」的卡点。按卡号记在本机，总览、菜单栏和提醒共用，重启后仍有效。 */
const storageKey = 'dsh-monitor-dismissed'
const changed = 'dsh:monitor-dismissed'
/** 卡点一天后到期，多留几天给没有记录时间的卡。 */
const KEEP_MS = 7 * 86_400_000

function read(): Map<string, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    const now = Date.now()
    return new Map(Array.isArray(saved) ? saved.filter((entry): entry is [string, number] =>
      Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number' && now - entry[1] < KEEP_MS) : [])
  } catch { return new Map() }
}

let keys: ReadonlyMap<string, number> | undefined
const current = () => keys ??= read()

export const isDismissed = (key: string) => current().has(key)
/** 内容变化时换成新对象，供画面判断要不要重算。 */
export const dismissedSnapshot = () => current()

export function dismiss(key: string): void {
  keys = new Map([...read(), ...current(), [key, Date.now()]])
  try { localStorage.setItem(storageKey, JSON.stringify([...keys])) } catch { /* 存不下时本次运行内仍有效。 */ }
  window.dispatchEvent(new Event(changed))
}

export function subscribeDismissed(listener: () => void): () => void {
  window.addEventListener(changed, listener)
  return () => window.removeEventListener(changed, listener)
}
