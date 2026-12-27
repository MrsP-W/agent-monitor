import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { openLogContent, readRange, READ_BLOCK_BYTES, type InitialLines } from './generation-verification.ts'
import { scanCancelled, type GrantedGenerationLog } from './generation-access.ts'
import { createDraft, ingestRecord, type LogDraft } from '../renderer/workbench/monitor/parse.ts'
import { attentionRecord } from '../shared/native-decision.ts'
import { MAX_RECORD_BYTES } from '../renderer/workbench/monitor/tail.ts'

export const INITIAL_RETRY_MS = 60_000
const CARD_BYTES_PER_SECOND = 8 * 1024 * 1024
const CARD_BATCH_FILES = 24

// 每次复核产生自己的改写行集合，同一份首扫证据与卡片结果跨版本共享。
interface InitialCards {
  readonly size: number
  readonly digest: Buffer
  keys?: Set<string>
  reading?: Promise<Set<string> | undefined>
  urgent?: true
  reportWaiting?: true
  retry?: { stamp: string; at: number }
}

export interface InitialRecords {
  original: InitialLines
  changed: Set<number>
  cards: InitialCards
}

function initialCardKeys(draft: LogDraft) {
  const keys = new Set<string>()
  const add = (id: string, at: number | null, content: unknown) => {
    const record = attentionRecord(id)
    if (!record) return
    const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex')
    keys.add(JSON.stringify([record.position, at, digest]))
  }
  const approvals = [...draft.pendingApprovals.values(), ...draft.asyncQuestions.values(), draft.claudeNextStep?.issue, draft.failure]
  for (const issue of approvals) if (issue) add(issue.id, issue.timeRecorded === false ? null : issue.at, issue.native?.questions ?? issue.label ?? '')
  if (draft.decision) add(draft.decision.id, draft.decision.at, draft.decision.text)
  return keys
}

// 解析结果只在整段摘要与首扫一致时生效，避免把中途改写的新题当成旧题。
async function readInitialCards(file: GrantedGenerationLog, cards: InitialCards, check: () => void, pace?: (bytes: number) => Promise<void>) {
  check()
  const handle = await openLogContent(file, check)
  try {
    check()
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino) throw scanCancelled
    if (info.size < BigInt(cards.size)) return new Set<string>()
    const buffer = Buffer.allocUnsafe(Math.min(READ_BLOCK_BYTES, cards.size))
    const draft = createDraft({ ...file, identity: '' })
    const parsed = createHash('sha256')
    let start = 0
    const fragments: Buffer[] = []
    const complete = await readRange(handle, buffer, 0, cards.size, check, (bytes, offset) => {
      parsed.update(bytes)
      let from = 0
      while (from < bytes.length) {
        const newline = bytes.indexOf(10, from)
        const end = newline < 0 ? bytes.length : newline
        const fragment = bytes.subarray(from, end)
        const done = newline >= 0 || offset + end === cards.size
        const length = offset + end - start
        const whole = newline >= 0 && offset + from === start
        if (!whole && length <= MAX_RECORD_BYTES) fragments.push(Buffer.from(fragment))
        if (done) {
          if ((whole || fragments.length) && length <= MAX_RECORD_BYTES) {
            ingestRecord(draft, (whole ? fragment : Buffer.concat(fragments)).toString(), 0, start, false)
          }
          fragments.length = 0
          start = offset + end + 1
        }
        from = end + 1
      }
    }, pace)
    if (complete) return parsed.digest().equals(cards.digest) ? initialCardKeys(draft) : new Set<string>()
  } finally { await handle.close() }
}

function retryAt(file: GrantedGenerationLog, cards: InitialCards) {
  return cards.retry?.stamp === file.stamp ? cards.retry.at : 0
}

export class InitialCardReader {
  private timer: ReturnType<typeof setTimeout> | undefined
  private scheduledAt = Infinity
  private running = false
  private readonly stop = new AbortController()

  constructor(private readonly logs: () => ReadonlyMap<string, GrantedGenerationLog>, private readonly notify: () => void) {}

  close() {
    clearTimeout(this.timer)
    this.stop.abort()
  }

  changed(file: GrantedGenerationLog, cards: InitialCards, card: string) {
    if (cards.keys) return !cards.keys.has(card)
    return this.load(file, cards).then(keys => {
      if (keys) return !keys.has(card)
      cards.reportWaiting = true
      return undefined
    })
  }

  private load(file: GrantedGenerationLog, cards: InitialCards, pace?: (bytes: number) => Promise<void>) {
    if (retryAt(file, cards) > Date.now()) return Promise.resolve(undefined)
    if (!pace) cards.urgent = true
    if (!cards.reading) {
      const check = () => {
        file.checkAccess?.()
        if (this.stop.signal.aborted || this.logs().get(file.path)?.initialRecords?.cards !== cards) throw scanCancelled
      }
      cards.reading = readInitialCards(file, cards, check, pace && (bytes => cards.urgent ? Promise.resolve() : pace(bytes)))
        .then(keys => {
          check()
          if (keys) {
            cards.keys = keys
            if (cards.reportWaiting && !cards.urgent) this.notify()
            delete cards.reportWaiting
            delete cards.retry
          }
          return keys
        }).catch(() => undefined).finally(() => {
          if (!cards.keys) cards.retry = { stamp: file.stamp, at: Date.now() + INITIAL_RETRY_MS }
          delete cards.reading
          delete cards.urgent
        })
    }
    return cards.reading
  }

  schedule() {
    if (this.stop.signal.aborted || this.running) return
    let next = Infinity
    for (const file of this.logs().values()) {
      const cards = file.initialRecords?.cards
      if (cards && !cards.keys) next = Math.min(next, retryAt(file, cards))
      if (next === 0) break
    }
    const now = Date.now()
    const at = Math.max(now + 250, next)
    if (at >= this.scheduledAt) return
    clearTimeout(this.timer)
    this.scheduledAt = at
    this.timer = setTimeout(() => {
      this.scheduledAt = Infinity
      this.running = true
      void this.batch().finally(() => {
        this.running = false
        this.schedule()
      })
    }, at - now)
  }

  private async batch() {
    let bytes = 0, count = 0
    let nextRead = performance.now()
    const pace = async (size: number) => {
      bytes += size
      const now = performance.now()
      nextRead = Math.max(now, nextRead) + size / CARD_BYTES_PER_SECOND * 1000
      if (nextRead - now >= 125) await delay(nextRead - now, undefined, { signal: this.stop.signal })
    }
    for (const path of this.logs().keys()) {
      if (this.stop.signal.aborted) return
      const file = this.logs().get(path)
      const cards = file?.initialRecords?.cards
      if (!file || !cards || cards.keys || retryAt(file, cards) > Date.now()) continue
      await this.load(file, cards, pace)
      if (++count >= CARD_BATCH_FILES || bytes >= CARD_BYTES_PER_SECOND) break
    }
  }
}
