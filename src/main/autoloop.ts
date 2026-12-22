import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { AutoloopAnswerResult, AutoloopCard, AutoloopDecision, AutoloopSnapshot } from './ipc.ts'

const LOOPBACK_URL = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/iu
const ANSWER_TEXT = 4000
const MAX_RESPONSE = 8 * 1024 * 1024
const TIMEOUT = 4000
const RECENT_CARD_LIMIT = 256

type AutoloopConfig = { base: string; owner: string }

async function readAutoloopConfig(path: string): Promise<AutoloopConfig | undefined> {
  try {
    const { url, owner } = JSON.parse(await readFile(path, 'utf8'))
    if (typeof url !== 'string' || !LOOPBACK_URL.test(url) || typeof owner !== 'string'
      || !owner.trim() || /[^\x21-\x7e]/u.test(owner)) return undefined
    const parsed = new URL(url)
    if (parsed.search || parsed.hash) return undefined
    return { base: parsed.origin + parsed.pathname.replace(/\/+$/u, ''), owner }
  } catch { return undefined }
}

class DeliveryUnknown extends Error {}

type Reply = { status: number; body: unknown }

// 只有 localhost 需要解析。两种地址都固定为回环，不查询域名服务，也不使用环境代理。
const loopbackLookup: NonNullable<import('node:http').RequestOptions['lookup']> = (_host, options, callback) => {
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
  else callback(null, '127.0.0.1', 4)
}

function call(config: AutoloopConfig, signal: AbortSignal, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    let flushed = false
    function failed() {
      reject(method === 'POST' && (flushed || (outgoing.socket?.bytesWritten ?? 0) > 0) ? new DeliveryUnknown() : new Error('连接失败'))
    }
    const outgoing = request(config.base + path, {
      method, signal, agent: false,
      lookup: loopbackLookup,
      headers: {
        authorization: `Bearer ${config.owner}`, accept: 'application/json',
        ...(payload && { 'content-type': 'application/json', 'content-length': String(payload.length) }),
      },
    }, incoming => {
      const chunks: Buffer[] = []
      let size = 0
      incoming.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE) outgoing.destroy(new Error('响应过大'))
        else chunks.push(chunk)
      })
      incoming.on('error', failed)
      incoming.on('end', () => {
        let parsed: unknown
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { parsed = undefined }
        resolve({ status: incoming.statusCode ?? 0, body: parsed })
      })
    })
    const deadline = setTimeout(() => outgoing.destroy(new Error('请求超时')), TIMEOUT)
    outgoing.once('close', () => clearTimeout(deadline))
    outgoing.once('finish', () => { flushed = true })
    outgoing.on('error', failed)
    outgoing.end(payload)
  })
}

function safeText(value: unknown, owner: string, limit: number): string {
  if (typeof value !== 'string') return ''
  return [...value.replaceAll(owner, '***')].slice(0, limit).join('')
}

type HubState = { cards: AutoloopCard[]; recentCards: AutoloopDecision[] }

export function readCards(body: unknown, owner: string): HubState | undefined {
  if (!body || typeof body !== 'object' || !('cards' in body) || !Array.isArray(body.cards)) return undefined
  const recent = 'recentCards' in body && Array.isArray(body.recentCards)
    ? body.recentCards.filter(row => row && row.state !== 'open') : []
  const parsed: HubState = { cards: [], recentCards: [] }
  for (const item of [...body.cards, ...recent]) {
    if (!item || typeof item !== 'object') continue
    const { id, version, kind, state, title, text, options, recommend, createdAt } = item
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(version) || version < 1 ||
      (kind !== 'ask' && kind !== 'notice') || typeof title !== 'string' || typeof text !== 'string') continue
    if (kind === 'ask' && (!Array.isArray(options) || !options.every((value: unknown) => typeof value === 'string'))) continue
    // 通知卡关闭后协议将展示用选项变为空列表。它本身没有可选答案。
    const choices: string[] = kind === 'ask' ? options : []
    const recommended = Number.isInteger(recommend) && recommend >= 0 && recommend < choices.length ? recommend as number : null
    const digest = createHash('sha256').update(JSON.stringify([kind, title, text, choices, recommended, createdAt ?? null])).digest('hex')
    if (state === 'open') {
      const created = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN
      const question = safeText(text, owner, 4000)
      const labels = choices.map(value => safeText(value, owner, 500))
      const incomplete = kind === 'ask' && (text !== question || choices.some((label, index) => label !== labels[index]))
      parsed.cards.push({ id, version, digest, createdAt: Number.isFinite(created) ? created : null, kind,
        title: safeText(title, owner, 500), text: question, options: labels, recommend: recommended,
        ...(incomplete && {incompleteQuestion: true}) })
    } else if (['decided', 'done', 'closed'].includes(state)) {
      const { choice, answer, by, result } = item
      if (!(choice === null || Number.isSafeInteger(choice)) || !(answer === null || typeof answer === 'string') ||
        typeof by !== 'string' || !by || (kind === 'notice' && typeof result !== 'string') ||
        (typeof answer === 'string' && (answer.includes(owner) || [...answer].length > ANSWER_TEXT))) continue
      parsed.recentCards.push({ id, version, digest, choice, answer, byOwner: by === '本人', acknowledged: kind === 'notice' && result === '已处理' })
    }
  }
  parsed.cards.sort((a, b) => b.id - a.id)
  return parsed
}

export class AutoloopMonitor {
  private snapshot: AutoloopSnapshot = { serviceId: null, running: false, cards: [] }
  private known: Map<number, number | null> | undefined
  private config: AutoloopConfig | undefined
  private serviceId: string | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private polling: Promise<void> | undefined
  private started = false
  private controller = new AbortController()
  private readonly answering = new Set<number>()
  constructor(private readonly options: {
    configPath: string
    onChange(snapshot: AutoloopSnapshot): void
    onNew(cards: readonly AutoloopCard[]): void
    interval?: number
  }) {
    if (!existsSync(options.configPath)) this.snapshot = { ...this.snapshot, unconfigured: true }
  }

  current(): AutoloopSnapshot { return this.snapshot }

  start(): void {
    if (this.started) return
    this.started = true
    this.controller = new AbortController()
    const { signal } = this.controller
    const loop = (): void => {
      void this.poll().finally(() => {
        if (signal.aborted) return
        // No unref(): in Electron's main process an unref'd timer may never wake the loop, and polling would stop.
        this.timer = setTimeout(loop, this.snapshot.unconfigured ? 30_000 : this.options.interval ?? 5000)
      })
    }
    loop()
  }

  stop(): void {
    this.started = false
    clearTimeout(this.timer)
    this.controller.abort()
  }

  poll(): Promise<void> {
    this.polling ??= this.read(this.controller.signal).finally(() => { this.polling = undefined })
    return this.polling
  }

  async refresh(): Promise<AutoloopSnapshot> {
    if (this.polling) await this.polling
    await this.poll()
    return this.snapshot
  }

  private async read(signal: AbortSignal): Promise<void> {
    const exists = existsSync(this.options.configPath)
    const config = exists ? await readAutoloopConfig(this.options.configPath) : undefined
    if (signal.aborted) return
    let received: HubState | undefined
    if (config) {
      try {
        const reply = await call(config, signal, 'GET', '/v1/state')
        if (reply.status === 200) received = readCards(reply.body, config.owner)
      } catch { /* 服务未运行或请求超时。 */ }
    }
    if (signal.aborted) return
    const changed = config?.base !== this.config?.base || config?.owner !== this.config?.owner
    const history = changed ? undefined : this.known
    // 同址换库可能几轮后才遇到重号。用重置前的历史区分本轮新卡与已经提醒的卡。
    const recreated = ({ id, createdAt }: AutoloopCard) => {
      const previous = history?.get(id)
      return previous != null && createdAt !== null && previous !== createdAt
    }
    if (changed || received?.cards.some(recreated)) {
      this.serviceId = config ? randomUUID() : null
      this.known = undefined
    }
    this.config = config
    const cards = received?.cards
    const next = { serviceId: cards ? this.serviceId : null, running: cards !== undefined, cards: cards ?? [],
      ...(!exists && { unconfigured: true as const }), ...(received?.recentCards.length && { recentCards: received.recentCards }) }
    if (JSON.stringify(next) === JSON.stringify(this.snapshot)) return
    this.snapshot = next
    this.options.onChange(next)
    if (cards && received) {
      const fresh = history ? cards.filter(card => !history.has(card.id) || recreated(card)) : []
      this.known ??= new Map()
      // 在线卡移到末尾。同轮出现的卡按从旧到新的顺序插入。
      for (const card of cards.toReversed()) {
        this.known.delete(card.id)
        this.known.set(card.id, card.createdAt)
      }
      if (this.known.size > cards.length + RECENT_CARD_LIMIT) {
        const open = new Set(cards.map(card => card.id))
        for (const id of this.known.keys()) {
          if (!open.has(id)) this.known.delete(id)
          if (this.known.size <= open.size + RECENT_CARD_LIMIT) break
        }
      }
      if (fresh.length) this.options.onNew(fresh)
    }
  }

  async answer(id: unknown, choice: unknown, text: unknown, serviceId: unknown, version: unknown, digest: unknown): Promise<AutoloopAnswerResult> {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest) || typeof serviceId !== 'string' || !serviceId || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
      || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || this.answering.has(id)
      || (choice !== undefined && (typeof choice !== 'number' || !Number.isSafeInteger(choice) || choice < 0))
      || (text !== undefined && typeof text !== 'string')) return { ok: false, reason: 'invalid' }
    const words = text?.trim() ?? ''
    if ([...words].length > ANSWER_TEXT) return { ok: false, reason: 'invalid' }

    this.answering.add(id)
    try {
      await this.refresh()
      const config = this.config
      if (config && this.serviceId !== serviceId) return { ok: false, reason: 'stale' }
      if (!config || !this.snapshot.running || this.controller.signal.aborted) return { ok: false, reason: 'offline' }
      const configured = await readAutoloopConfig(this.options.configPath)
      const card = this.snapshot.cards.find(item => item.id === id)
      if (card?.version !== version || card.digest !== digest || config.base !== configured?.base
        || config.owner !== configured.owner) return { ok: false, reason: 'stale' }
      if ((choice !== undefined && choice >= card.options.length)
        || (card.kind === 'ask' && choice === undefined && !words)) return { ok: false, reason: 'invalid' }

      let reply: Reply
      try {
        reply = await call(config, this.controller.signal, 'POST', `/v1/cards/${id}/answer`, { choice, text: words || undefined })
      } catch (error) { return { ok: false, reason: error instanceof DeliveryUnknown ? 'unknown' : 'network' } }
      finally {
        // 已在途的轮询可能读到提交前的状态，再读一次以同步菜单栏数量。
        await this.polling
        if (!this.controller.signal.aborted) void this.poll()
      }
      const result = reply.body && typeof reply.body === 'object' ? reply.body as Record<string, unknown> : {}
      if (reply.status === 200 && result.changed === true) return { ok: true }
      if (reply.status === 200 && result.changed === false) return { ok: false, reason: 'answered' }
      if (reply.status === 200) return { ok: false, reason: 'unknown' }
      const message = safeText(result.error, config.owner, 200)
      return { ok: false, reason: 'rejected', ...(message && { message }) }
    } finally {
      this.answering.delete(id)
    }
  }
}

/** 本机 HTTP 出入口集中在这里。预览只绑定回环，探测不带卡片凭证、不跟随跳转。 */
export function serveLoopback(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler)
  return new Promise<{ url: string; close(): Promise<void> }>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') { server.close(); reject(new Error('没有监听地址')); return }
      resolve({ url: 'http://127.0.0.1:' + address.port + '/', close: () => new Promise<void>(done => {
        server.close(() => done())
        server.closeAllConnections()
      }) })
    })
  })
}

export function loopbackHtml(url: string, signal: AbortSignal): Promise<boolean> {
  const target = new URL(url)
  if (target.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || target.username || target.password) return Promise.resolve(false)
  return new Promise(resolve => {
    const outgoing = request(target, { signal, agent: false, lookup: loopbackLookup, headers: { accept: 'text/html' } }, response => {
      const status = response.statusCode ?? 0
      const type = response.headers['content-type'] ?? ''
      if (status < 200 || status >= 300) { resolve(false); response.destroy(); return }
      if (type) {
        resolve(/^(?:text\/html|application\/xhtml\+xml)(?:[;\s]|$)/iu.test(type))
        response.destroy()
        return
      }
      // 简单的 Node 服务可能没写类型，只看开头一小段。
      response.once('data', (chunk: Buffer) => {
        resolve(/^\s*<(?:!doctype\s+html|html|head|body|title|div|main|h1|button)\b/iu.test(chunk.subarray(0, 1024).toString()))
        response.destroy()
      })
      response.once('end', () => resolve(false))
      response.once('error', () => resolve(false))
    })
    const timeout = setTimeout(() => outgoing.destroy(), 1500)
    outgoing.on('error', () => resolve(false))
    outgoing.once('close', () => { clearTimeout(timeout); resolve(false) })
    outgoing.end()
  })
}
