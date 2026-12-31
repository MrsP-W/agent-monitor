import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { maxResearch, type CommitteeCase, type ResearchWhy } from '../shared/committee.ts'
import { record, validText } from './committee-proposal.ts'

export const researchPath = (home: string) => join(home, 'Library/Application Support/gemini-ask/helper.sock')
const minute = 60_000, maxReport = 60_000, retry = 2 * minute
const chatId = (value: unknown): value is string => typeof value === 'string' && /^c_[0-9a-f]+$/u.test(value)
type Research = NonNullable<CommitteeCase['research']>
type Result = { state: 'failed'; why: ResearchWhy } | { state: 'done'; text: string }
const failed = (why: ResearchWhy): Result => ({ state: 'failed', why })

/** 只留在立项记录里。每次切到 Gemini 读报告之前先记好，下次启动也得等够间隔。 */
export interface Lookup { chat?: string; reads: number; next: number }

export function firstLookup(at: number, deep: boolean): Lookup {
  return { reads: 0, next: at + (deep ? 30 * minute : retry) }
}

export function validLookup(value: unknown): value is Lookup {
  return record(value) && (value.chat === undefined || chatId(value.chat)) && Number.isSafeInteger(value.reads) &&
    Number(value.reads) >= 0 && Number.isSafeInteger(value.next)
}

export function validResearch(value: unknown): value is Research {
  if (!record(value) || !validText(value.question, maxResearch) || typeof value.deep !== 'boolean' ||
    Object.keys(value).some(key => !['question', 'deep', 'state', 'text', 'why', 'at'].includes(key)) ||
    (value.at !== undefined && !Number.isSafeInteger(value.at))) return false
  if (value.state === 'done') return validText(value.text, maxReport) && value.why === undefined
  if (value.text !== undefined) return false
  if (value.state === 'failed') return ['permission', 'helper', 'busy', 'timeout', 'stopped', 'other'].includes(value.why as string)
  return value.why === undefined && (value.state === 'draft' || value.state === 'skipped' || (value.state === 'running' && value.at !== undefined))
}

/** 深度报告末尾先列用到的，再列查过没用的，最后是全部网址。只留用到的，并把网址配到名字上；认不出这几段就原样留着。 */
function usedSources(text: string) {
  const parts = /^([\s\S]*\n报告中使用的信息来源\n)([\s\S]*?)\n已查阅但未使用的信息来源\n[\s\S]*\n来源网址：\n([\s\S]*)$/u.exec(text)
  if (!parts) return text
  const plain = (name: string) => name.replace(/\s/gu, ''), left = new Map(parts[2]!.split('\n').flatMap(name => plain(name) ? [[plain(name), name.trim()]] : [])), found = new Set<string>()
  const links = parts[3]!.split('\n').filter(line => { const name = plain(/^- (.*)：\s*https?:\/\/\S+\s*$/u.exec(line)?.[1] ?? ''); if (left.has(name)) found.add(name); return left.has(name) })
  // 用到了、却没配上网址的，名字照样留着，不能悄悄少一条。
  return links.length ? parts[1] + '\n' + [...links, ...[...left].flatMap(([key, name]) => found.has(key) ? [] : ['- ' + name])].join('\n') : text
}

function report(raw: string): Result {
  const text = usedSources(raw)
  if (!text.trim() || text.includes('\0')) return failed('other')
  if (text.length <= maxReport) return { state: 'done', text }
  // 报告的来源通常集中在末尾，截短正文时保留完整网址。
  let tail = '\n\n（内容超过 60000 字，已截断。）'
  for (const url of new Set(text.match(/https?:\/\/[^\s)）]+/gu))) {
    if (tail.length + url.length + 1 > maxReport / 2) break
    tail += '\n' + url
  }
  return { state: 'done', text: text.slice(0, maxReport - tail.length).replace(/[\uD800-\uDBFF]$/u, '') + tail }
}

type Request = { action: 'ask'; question: string; deep: true } |
  { action: 'ask'; question: string; deep: false; level: '高'; minutes: 5 } |
  { action: 'read'; chat: string; minutes: 1 }
interface Reply { code: number; text: string }
const failures: Record<number, ResearchWhy> = { 2: 'other', 3: 'busy', 4: 'helper', 6: 'permission' }
class TimedOut extends Error { override message = '等助手回复超时' }

export class ResearchJob {
  private stopped = false
  private cancel?: () => void
  private readonly path: string

  /** log 记下每一步助手回了什么、当时的报错、拿到的对话编号。 */
  constructor(home: string, private now: () => number, private open?: () => Duplex, private log: (line: string) => void = () => {}) {
    this.path = researchPath(home)
  }

  stop() {
    this.stopped = true
    this.cancel?.()
  }

  private async wait(until: number) {
    const delay = until - this.now()
    if (delay <= 0 || this.stopped) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, delay)
      this.cancel = () => { clearTimeout(timer); resolve() }
    })
    delete this.cancel
  }

  /** 每次只发一个动作。按字节算整次响应，包括进度行。 */
  private async request(data: Request, timeout: number, onChat?: (chat: string) => Promise<void>): Promise<Reply> {
    const socket: Duplex = this.open ? this.open() : createConnection({ path: this.path })
    const timer = setTimeout(() => socket.destroy(new TimedOut()), timeout)
    this.cancel = () => { clearTimeout(timer); socket.destroy() }
    try {
      socket.write(JSON.stringify(data) + '\n')
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let pending = '', size = 0
      for await (const chunk of socket) {
        size += chunk.length
        if (size > 4 * 1024 * 1024) throw new Error('调研回复太大')
        const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
        pending = lines.pop()!
        for (const [index, line] of lines.entries()) {
          const row: unknown = JSON.parse(line)
          if (!record(row)) throw new Error('调研回复格式不对')
          const fields = Object.keys(row).length
          if (fields === 2 && row.type === 'note' && typeof row.text === 'string') { this.log('进度：' + row.text); continue }
          if (fields === 2 && row.type === 'chat' && chatId(row.chat) && onChat) {
            this.log('对话编号：' + row.chat)
            await onChat(row.chat)
            continue
          }
          if (fields === 3 && row.type === 'done' && typeof row.code === 'number' && (row.code === 0 || row.code === 5 || Object.hasOwn(failures, row.code)) &&
            typeof row.text === 'string' && index === lines.length - 1 && !pending) {
            this.log(`${data.action === 'ask' ? '提问' : '取报告'}，返回 ${row.code}：${row.text}`)
            return { code: row.code, text: row.text }
          }
          throw new Error('调研回复格式不对')
        }
      }
      throw new Error('助手提前断开')
    } finally {
      clearTimeout(timer)
      delete this.cancel
      socket.destroy()
    }
  }

  async run(research: Research, saved: Lookup | undefined, send: boolean, save: (value: Lookup) => Promise<boolean>): Promise<Result> {
    const { question, deep, at } = research
    if (at === undefined || !saved) return failed('other')
    const lookup = { ...saved }
    this.log(send ? '开始提问' : lookup.chat ? '重新打开后接着取，对话编号：' + lookup.chat : '重新打开时还没拿到对话编号，不再重问')
    const end = deep ? at + 90 * minute : Infinity
    const remember = async () => {
      if (this.stopped || !await save({ ...lookup })) throw new Error('调研已停下')
    }
    // 普通请求给助手留出等客户端空闲的十分钟、回答时间和切换界面的时间。
    const remaining = (minutes: number) => deep ? end - this.now() : minutes * minute
    try {
      if (send) {
        const ask: Request = deep ? { action: 'ask', question, deep } : { action: 'ask', question, deep, level: '高', minutes: 5 }
        const { code, text } = await this.request(ask, remaining(16), async chat => {
          if (lookup.chat) throw new Error('对话编号重复')
          lookup.chat = chat
          await remember()
        })
        if (failures[code]) return failed(failures[code])
        // 深度调研返回的是开始回执，不能当报告交给委员。
        if (!deep && code === 0) return report(text)
        if (!deep) {
          lookup.next = this.now() + retry
          await remember()
        }
      }

      // 恢复到这里时只取已经发出的那一条，绝不再提问。
      if (!lookup.chat) return failed('other')
      while (deep || lookup.reads < 2) {
        await this.wait(Math.min(lookup.next, end))
        if (this.stopped) return failed('stopped')
        if (this.now() >= end) return failed('timeout')
        lookup.reads++
        lookup.next = this.now() + (deep ? 5 * minute : retry)
        await remember()
        if (this.stopped) return failed('stopped')
        if (this.now() >= end) return failed('timeout')
        const { code, text } = await this.request({ action: 'read', chat: lookup.chat, minutes: 1 }, remaining(12))
        if (this.now() >= end) return failed('timeout')
        if (code === 0) return report(text)
        if (failures[code]) return failed(failures[code])
        if (!deep && lookup.reads < 2) {
          lookup.next = this.now() + retry
          await remember()
        }
      }
      return failed('timeout')
    } catch (error) {
      this.log(`${lookup.reads ? `第 ${lookup.reads} 次取报告` : '提问'}时停下：${String(error)}`)
      return failed(error instanceof TimedOut ? 'timeout' : 'helper')
    }
  }
}
