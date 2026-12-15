import { samePrintDispatches } from '../shared/chat-decision.ts'

/** 窗口清单的增量传输：主进程只回与页面已应用版本相比的变化，页面按版本号拼回完整清单。 */

export interface ListedLog {
  readonly path: string
  readonly product: 'codex' | 'antigravity' | 'antigravity-cli' | 'claude'
  readonly identity: string
  readonly size: number
  readonly stamp: string
  readonly cursorRevision?: number
  readonly printDispatchTimes?: readonly number[]
}

/**
 * 清单回复。没有 revision 的是一次性结果（扫描被新请求顶替、页面不可用），不改变双方记录的版本。
 * order 的每一项是上一版清单的下标（该项不变）或新的条目；没有 order 表示与上一版完全相同。
 * 不在 order 里的旧条目就是被删除的。
 */
export type ListingReply<Health> =
  | { readonly files: readonly ListedLog[]; readonly health: Health | null; readonly revision?: undefined }
  | { readonly revision: number; readonly files: readonly ListedLog[]; readonly health: Health | null }
  | { readonly revision: number; readonly base: number; readonly order?: readonly (number | ListedLog)[]; readonly health: Health | null }

function sameLog(a: ListedLog, b: ListedLog) {
  return a.path === b.path && a.product === b.product && a.identity === b.identity && a.size === b.size &&
    a.stamp === b.stamp && a.cursorRevision === b.cursorRevision && samePrintDispatches(a.printDispatchTimes, b.printDispatchTimes)
}

/** 主进程一侧：记住发给页面的最后一版，页面确认已应用的正是这一版时才只发变化。 */
export function createListingEncoder() {
  let sent: { revision: number; files: readonly ListedLog[] } | undefined
  let counter = 0
  return {
    encode<Health>(files: readonly ListedLog[], health: Health | null, known: unknown): ListingReply<Health> {
      const revision = ++counter
      const base = sent
      sent = { revision, files }
      if (!base || known !== base.revision) return { revision, files, health }
      const index = new Map(base.files.map((file, at) => [file.path, at]))
      let same = files.length === base.files.length
      const order = files.map((file, at) => {
        const previous = index.get(file.path)
        if (previous === undefined || !sameLog(base.files[previous]!, file)) { same = false; return file }
        if (previous !== at) same = false
        return previous
      })
      return same ? { revision, base: base.revision, health } : { revision, base: base.revision, order, health }
    },
  }
}

/** 页面一侧：按版本号应用回复；断档或拼不回时返回 'resync'，由调用方要整份。 */
export function createListingDecoder<Health>() {
  let applied: { revision: number; files: readonly ListedLog[]; health: Health | null } | undefined
  return {
    get revision() { return applied?.revision },
    apply(reply: ListingReply<Health>): { files: readonly ListedLog[]; health: Health | null } | 'resync' {
      if (reply.revision === undefined) return { files: reply.files, health: reply.health }
      // 比已应用版本旧的回复迟到了：更新的一版已经到过，沿用当前清单。
      if (applied && reply.revision <= applied.revision) return applied
      if ('files' in reply) {
        applied = { revision: reply.revision, files: reply.files, health: reply.health }
        return applied
      }
      if (!applied || reply.base !== applied.revision) return 'resync'
      let files = applied.files
      if (reply.order) {
        const rebuilt: ListedLog[] = []
        for (const entry of reply.order) {
          if (typeof entry !== 'number') { rebuilt.push(entry); continue }
          const kept = Number.isInteger(entry) ? applied.files[entry] : undefined
          if (!kept) return 'resync'
          rebuilt.push(kept)
        }
        files = rebuilt
      }
      applied = { revision: reply.revision, files, health: reply.health }
      return applied
    },
  }
}
