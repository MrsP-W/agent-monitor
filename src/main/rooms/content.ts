import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { charterPrefix } from '../../shared/committee.ts'
import { everyone, itemStates, mentions, splitTurn, turnLive, type RoomItem, type RoomMember, type RoomPost, type RoomStep, type RoomTurn } from '../../shared/rooms.ts'
import { hideSecrets } from '../doing.ts'
import { prefix } from './prefix.ts'
import { inputs, stricter, type Book, type Job, type Row, type Seat } from './store.ts'

export async function projectFile(dir: string, path: string, read = false) {
  if (typeof path !== 'string' || !path || path.split(sep).includes('..')) return false
  let file = resolve(dir, path)
  const editable = (file: string) => read ? file === dir || file.startsWith(dir + sep) : file.startsWith(dir + sep) &&
    !file.slice(dir.length + 1).split(sep).some(name => /^\.(?:(?:git|claude|codex|gemini|agents)$|env)/i.test(name))
  if (!editable(file)) return false
  while (file !== dir) {
    try {
      await lstat(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false
      file = dirname(file)
      continue
    }
    // 已存在但无法解析的链接不能按待建文件放行。
    return editable(await realpath(file).catch(() => ''))
  }
  return await realpath(dir).catch(() => null) === dir
}

const states = {
  queued: '排队中', starting: '正在启动', running: '正在做', waiting: '在等用户回答', limited: '在等额度恢复',
  done: '已完成', stopped: '已停下', failed: '没做成',
}

function questionText(text: string, options: string[]) {
  return (text ? '\n提问：' + text : '') + (options.length ? '\n选项：' + options.join('、') : '')
}

function questions(turn: RoomTurn) {
  let text = ''
  for (const ask of turn.asked ?? []) {
    const title = ask.kind === 'research' ? ask.detail ?? ask.text : ask.text
    text += questionText(turn.text === title ? '' : title, ask.options)
    // 普通问题的答复另有一条用户消息，按那条消息的序号摆放。调研改过问题时也保留原题。
    if (ask.kind !== 'question' && ask.answer !== undefined && ask.answer !== title) text += '\n用户：' + ask.answer
  }
  return text
}

const intro = '\n话题里的新消息：'
const limit = 24000
const notice = (job: Job) => job.uncertain || job.delivery === 'pending' ? '\n刚才这句可能已收到，做过的不要重做。' : ''
const knownCount = (job: Job, seat: Seat) => !job.reread && job.received && job.received.session === seat.session ? job.received.count : 0

export async function preparePrompt(book: Book, job: Job, seat: Seat) {
  const parts = prefix(book, seat)
  let text = await prompt(book, job, seat, parts)
  if (!text) text = await prompt(book, job, seat, parts, true)
  // 清单必须整份更新，不能挤掉用户原话，也不能把残缺的清单记成已经送达。
  if (!text && parts.tasks && await prompt(book, job, seat, { ...parts, tasks: '' }, true)) {
    const file = await book.attach('未完成事项.txt', Buffer.from(parts.tasks), 'file')
    parts.tasks = '\n请读取本群未完成事项清单：' + book.filePath(file)
    text = await prompt(book, job, seat, parts, true)
  }
  return { text, delivered: parts.delivered }
}

async function fullText(book: Book, row: Row, entry: RoomPost | RoomTurn) {
  const existing = row.transfer && book.data.files.find(f => f.id === row.transfer)
  if (existing && await book.hasFile(existing)) return book.filePath(existing)
  const name = entry.type === 'post' ? '引用全文.txt' : entry.agent === 'gemini' ? '调研全文.txt' : '接力全文.txt'
  const file = await book.attach(name, Buffer.from(entry.text), 'file')
  // 正在回答的内容还会变，下次引用不能沿用这份快照。
  if (entry.type === 'post' || !turnLive(entry.state)) {
    row.transfer = file.id
    book.mark(entry.id)
  }
  return book.filePath(file)
}

function transfer(book: Book, e: RoomTurn, seat: Seat, answer: string, path: string) {
  const start = (text: string) => text.slice(0, 500).replace(/[\uD800-\uDBFF]$/u, '')
  const named = mentions(answer, book.room.members).findLast(m => m.name === seat.member)
  const request = e.agent === 'gemini' ? e.asked?.findLast(a => a.kind === 'research')?.answer
    : named && answer.slice(named.end).split(/[\r\n]/u, 1)[0]!.trim()
  const opening = start(answer)
  const task = request && !opening.includes(start(request)) ? '\n任务：' + start(request) : ''
  return '请先读附件全文，再接着做。' + task + '\n开头：' + opening + '\n附件：' + path
}

export async function prompt(book: Book, job: Job, seat: Seat, parts = prefix(book, seat), compact = false) {
  const { header, tasks } = parts
  const fixed = header + tasks + (seat.rolledBack ? '\n项目文件已经退回过，请重新读相关文件。' : '') +
    (job.reread || seat.reread ? '\n其他话题可能改过文件。先重新读相关文件，核对后再接着做，不要直接使用之前准备的改动，已经做过的部分不要重做。' : '')
  const charter = book.data.charter
  const charterId = charter && charterPrefix + book.room.caseId
  const topic = book.topic(job.thread)
  const old = book.data.old?.[job.thread] ?? 0
  const previous = seat.past, switching = previous !== undefined
  const past = switching ? Math.max(previous, job.through) : seat.seen <= old ? old : 0
  const required = inputs(job)
  const known = knownCount(job, seat)
  const again = '继续刚才没做完的'
  const bounded = (text: string) => text.length <= limit ? text : undefined
  if (known && known === required.length) return bounded(fixed ? fixed + '\n' + again : again)
  if (!required.length) {
    for (const { sequence, entry } of topic.recent(job.through)) {
      if (sequence <= old) break
      if (entry.type === 'post' || entry.type === 'turn' && entry.member !== seat.member) {
        required.push(sequence)
        break
      }
    }
    if (!required.length) return
  }
  const selected = new Set(required)
  const sources: Row[] = []
  for (const sequence of [...selected].sort((a, b) => a - b)) {
    const row = book.bySequence(job.thread, sequence)
    if (!row || row.entry.type === 'handoff') return
    sources.push(row)
  }
  const silent = (row: Row) => row.entry.type === 'post' && row.entry.phone && row.entry.silent
  const include = (row: Row) => {
    job.phone = stricter(job.phone, row.phone ?? (row.entry.type === 'post' && !!row.entry.phone))
  }
  const files = (post: RoomPost | RoomTurn) => post.files?.map(f => '\n附件：' + book.filePath(f)).join('') ?? ''
  // 本次任务优先。原话已有位置时只写引用关系，其余首次引用带上原话，历史和背景跳过它。
  const sent = new Set(sources.map(row => row.entry.id))
  if (charterId && header) sent.add(charterId)
  const quoted = new Set<string>()
  const needed = new Set<Row>()
  for (const { entry, sequence } of switching ? topic.replies : sources) {
    if (entry.type !== 'post' || !entry.reply || sequence > past && !selected.has(sequence)) continue
    quoted.add(entry.reply.id)
    if (switching && selected.has(sequence) && !sent.has(entry.reply.id)) {
      const original = book.rows.get(entry.reply.id)
      if (!original) return
      needed.add(original)
    }
  }
  const number = (id: string) => quoted.has(id) ? '〔' + id + '〕' : ''
  const citation = (ref: NonNullable<RoomPost['reply']>) => '\n引用' + (ref.who === 'me' ? '用户' : ref.who) + '（' + ref.id + '）'
  const content = async (row: Row, entry: RoomPost | RoomTurn, shorten: boolean) => {
    if (entry.id === charterId && header) return '见上面的立项书' + files(entry)
    if (entry.type === 'post') {
      const text = charter && row === topic.firstPost && entry.text.includes(charter)
        ? entry.text.replace(charter, '').trim() : entry.text
      return (shorten && text.length > 500 ? '请读引用全文：' + await fullText(book, row, entry) : text) + files(entry)
    }
    const answer = entry.member === seat.member ? entry.text : splitTurn(entry).answer
    let text = answer
    if (shorten && answer.length > 500) {
      const path = await fullText(book, row, entry)
      text = selected.has(row.sequence) ? transfer(book, entry, seat, answer, path) : '请读引用全文：' + path
    } else if (answer !== entry.text) text += '\n含过程的全文：' + await fullText(book, row, entry)
    // 调研的问题单独放在结果前面，长结果的任务说明已带上用户确认过的问题。
    const research = entry.agent === 'gemini' && selected.has(row.sequence)
    return text + (research ? '' : questions(entry)) + files(entry)
  }
  const line = async (row: Row, budget = Infinity) => {
    const { entry } = row
    if (entry.type === 'handoff') return ''
    const label = '\n' + number(entry.id) + (entry.type === 'turn' ? entry.member : '用户') + '：'
    if (entry.type === 'turn') {
      const short = selected.has(row.sequence) && compact && splitTurn(entry).answer.length > 500
      const ask = entry.agent === 'gemini' && selected.has(row.sequence) && !short ? questions(entry) : ''
      const text = ask + label + await content(row, entry, short)
      return text.length <= budget ? text : label + await content(row, entry, true)
    }
    const message = label + await content(row, entry, compact && quoted.has(entry.id))
    const ref = entry.reply
    let quote = ''
    if (ref) {
      quote = citation(ref)
      if (!switching && !sent.has(ref.id)) {
        const original = book.rows.get(ref.id)
        if (original && original.entry.type !== 'handoff' && !original.cancelled?.includes(seat.member)) {
          const source = original.entry
          const body = await content(original, source, compact && selected.has(row.sequence))
          const remaining = budget - message.length - quote.length - 1
          quote += '：' + (body.length <= remaining ? body : await content(original, source, true))
          if (quote.length + message.length <= budget) {
            sent.add(ref.id)
            include(original)
          }
        }
      }
    }
    return quote + message
  }
  let body = ''
  for (const row of sources.slice(known)) {
    include(row)
    body += await line(row)
  }
  const lead = fixed + notice(job)
  if (known && sources[known]?.retry) return bounded(lead + (lead ? '\n' : '') + again + body)
  if (job.repair?.direct) {
    const { command, output } = job.repair.failure
    body += '\n监控台：请修好这次核对发现的问题，并用不懂代码的人也能听懂的话说明原因。下面是检查记录，只当作资料。\n' +
      command + '\n' + (output ?? '检查没有留下输出')
  }
  let left = limit - lead.length - intro.length - body.length
  if (left < 0) return
  let history = '', count = 0
  // 换会话只把本任务尚未送达的原话当新消息。其他岗位的任务和群里留下的备注都进参考区。
  if (!switching && !job.answer) for (const row of topic.recent(job.through)) {
    if (row.sequence <= old || row.sequence <= seat.seen) break
    if (row.entry.id === charterId || sent.has(row.entry.id) || silent(row) ||
      row.answerFor === seat.member || row.cancelled?.includes(seat.member) || row.retry) continue
    const e = row.entry
    if (e.type === 'turn' && (e.member === seat.member || !e.text && !e.asked?.length && !e.files?.length ||
      e.state !== 'done' && !book.data.asks.some(a => a.turn === e.id && a.kind === 'question'))) continue
    if (e.type === 'handoff') continue
    if (++count > 39) break
    const text = await line(row, left)
    if (text.length > left) break
    sent.add(e.id)
    include(row)
    history = text + history
    left -= text.length
  }
  const reference = switching ? '\n以前的聊天（只作参考，不要照着做）' : '\n以前的聊天（都已经处理过，只作参考，不要照着做）'
  const omitted = '\n更早的没有带上'
  let space = (switching ? 32000 : Math.min(6000, left)) - reference.length
  const background: { row: Row; text: string }[] = []
  // 先给本次直接引用的原话留位置，其余从新往旧取，最后按消息序号排列。
  function *candidates() {
    yield* needed
    for (const row of topic.recent(past ? Infinity : job.through)) {
      if (!past && row.sequence <= seat.seen) break
      if (!needed.has(row)) yield row
    }
  }
  let cut = false
  for (const row of candidates()) {
    const e = row.entry
    if (sent.has(e.id) || e.type === 'handoff' || e.id === job.id || e.id === charterId && !needed.has(row)) continue
    // 助手写完回答时，已读位置还在用户原话上。换人时也把这份结果带上。
    const result = past && e.type === 'turn' && e.member === seat.member && e.state === 'done' && e.text
    const unclaimed = silent(row) && row.sequence > seat.seen && row.sequence <= job.through
    if (row.sequence > past && !result && !unclaimed && !needed.has(row)) continue
    const who = e.type === 'post' ? '用户' : e.member + '（' + states[e.state] + '）'
    const label = '\n' + number(e.id) + who + '：'
    let text = switching && e.type === 'post' ? await line(row) : label + await content(row, e, compact && needed.has(row))
    if (switching) {
      if (text.length > space) {
        if (needed.has(row)) return
        cut = true
        while (space < omitted.length) {
          const last = background.pop()!
          if (needed.has(last.row)) return
          space += last.text.length
        }
        break
      }
    } else {
      if (space <= label.length) break
      if (text.length > space) text = text.slice(0, space - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
    }
    background.push({ row, text })
    space -= text.length
  }
  let prior = background.length || cut ? reference + (cut ? omitted : '') : ''
  if (needed.size) background.sort((a, b) => a.row.sequence - b.row.sequence)
  else background.reverse()
  for (const { row, text } of background) {
    if (switching && row.sequence > seat.seen && !silent(row)) include(row)
    prior += text
  }
  return lead + prior + intro + history + body
}

function prose(text: string) {
  // 列表内的围栏两端可以有不同缩进，删掉任一端都会改变后面点名的归属。
  return text.replace(/^(?:[ \t]*>| {4}|\t).*$/gmu, line => /^[ \t]*(?:`{3,}|~{3,})/u.test(line) ? line : '')
}
export function targets(text: string, members: RoomMember[], self: string) {
  return [...new Set(mentions(prose(text), members).map(m => m.name).filter(name => name !== everyone && name !== self))]
}

export function question(text: string, members: RoomMember[], name: string, peer: boolean) {
  const plain = peer ? prose(text) : text
  const named = mentions(plain, members)
  const target = named.find(m => m.name === name) ?? named.find(m => m.name === everyone)
  if (!target) return withoutMentions(plain, members)
  const start = Math.max(plain.lastIndexOf('\n', target.start), plain.lastIndexOf('\r', target.start)) + 1
  const next = named.find(m => m.start >= target.end)
  const before = named.some(m => m.start >= start && m.end <= target.start) ? '' : plain.slice(start, target.start)
  const body = plain.slice(target.end, next?.start).split(/[\r\n]/u)[0]!
  return withoutMentions(before + body, members)
}

export function autoTitle(text: string, members: RoomMember[]) {
  return Array.from(withoutMentions(text, members).replace(/\s+/gu, ' ')).slice(0, 14).join('')
}

export function withoutMentions(text: string, members: RoomMember[]) {
  for (const { start, end } of mentions(text, members).reverse()) text = text.slice(0, start) + text.slice(end)
  return text.trim().replace(/^[，、：,:]+\s*/, '')
}

const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0
export function validChange(c: Partial<RoomItem>, members: RoomMember[]) {
  return !!c && (c.owner !== undefined || c.state !== undefined) &&
    (c.owner === undefined || c.owner === 'me' || members.some(m => m.name === c.owner)) &&
    (c.state === undefined || itemStates.includes(c.state))
}
function changes(value: { add?: RoomItem[]; set?: RoomItem[] }, book: Book, job: Job, at: number) {
  const { add = [], set = [] } = value
  const { items, room } = book.data
  if (!Array.isArray(add) || !Array.isArray(set) || !add.length && !set.length ||
    !add.every(i => i && nonempty(i.title) && typeof i.detail === 'string' && i.state && i.owner && validChange(i, room.members)) ||
    !set.every(i => validChange(i, room.members) && items.some(item => item.id === i.id))) return false
  for (const { title, detail, state, owner } of add) {
    items.push({ id: randomUUID(), title, detail, state, owner, thread: job.thread, source: job.id, at, comments: [] })
  }
  for (const { id, state, owner } of set) {
    const item = items.find(i => i.id === id)!
    if (state) item.state = state
    if (owner) item.owner = owner
  }
  return true
}

export function progressParagraph(text: string, members: RoomMember[]) {
  const plain = text.trim()
  if (!/^.{1,120}$/su.test(plain) || mentions(plain, members).length) return false
  // 一块中夹着列表、标题等内容时整块保留，避免拆坏排版或把其中一句当成过程。
  if (/[?？|]|\n[ \t\r]*\n|```|~~~|^(?: {4}|\t)/mu.test(text)) return false
  return !/^[ \t]*(?:[#>•●]|[-+*](?:\s|$)|\d+[.)）、]|[-=_*]{2,}\s*$|\*\*.*\*\*\s*$|__.*__\s*$)/mu.test(text)
}

export class TurnOutput {
  private block?: number | string
  private start = 0
  private paragraph: number
  private pending: number[] = []

  constructor(private turn: RoomTurn, private members: RoomMember[], private job: Job) {
    this.paragraph = turn.text ? turn.text.trimEnd().split('\n\n').length : 0
  }

  append(text: string, block: number | string = '') {
    if (this.block !== block) {
      this.separate()
      if (this.turn.text) this.turn.text = this.turn.text.trimEnd() + '\n\n'
      this.start = this.turn.text.length
      this.block = block
    }
    this.turn.text += text
  }

  separate() {
    if (this.block === undefined) return
    delete this.block
    const text = this.turn.text.slice(this.start).trimEnd()
    if (!text) {
      // 开头全是空白时，下一块前仍会留下一个双换行。
      if (!this.start) this.paragraph = 1
      return
    }
    if (progressParagraph(text, this.members)) this.pending.push(this.paragraph)
    this.paragraph += text.split('\n\n').length
  }

  step(fresh: boolean) {
    this.separate()
    // 迟到的工具回执只更新原步骤，不把已经写出的结论收起来。
    if (!fresh) return
    this.job.handoffFrom = this.turn.text.trimEnd().length
    for (const paragraph of this.pending) (this.turn.progress ??= []).push({ paragraph, beforeStep: this.turn.stepCount - 1 })
    this.pending.length = 0
  }
}

const block = /^ {0,3}```(事项|提问)[ \t]*\r?\n([\s\S]*?)^ {0,3}```[ \t]*\r?$/gm
export function visible(text: string) {
  return text.replace(/^ {0,3}```(?:事项|提问)[ \t]*(?:\r?\n[\s\S]*)?$/m, '').trimEnd()
}

const masked = new WeakMap<RoomTurn, { raw: string; text: string }>()
/** 给人看的正文遮住密码和密钥。存的和交给下一个岗位的是原文；提问和选项分开存，不在这里改。 */
export function shownText(turn: RoomTurn) {
  const raw = turn.state === 'running' ? visible(turn.text) : turn.text, known = masked.get(turn)
  if (known?.raw === raw) return known.text
  const text = hideSecrets(raw)
  masked.set(turn, { raw, text })
  return text
}
export const shownSteps = (steps: RoomStep[]) => steps.map(step => ({ ...step, text: hideSecrets(step.text) }))

export function finishText(book: Book, job: Job, at: number) {
  const turn = book.turn(job)
  const matches = [...turn.text.matchAll(block)]
  const tail = []
  let end = turn.text.length
  for (const match of matches.reverse()) {
    if (turn.text.slice(match.index + match[0].length, end).trim()) break
    tail.unshift(match)
    end = match.index
  }
  let ask: { text: string; options: string[] } | undefined
  let text = turn.text.slice(0, end)
  for (const match of tail) {
    try {
      const value = JSON.parse(match[2]!)
      if (match[1] === '事项' && changes(value, book, job, at)) continue
      if (match[1] === '提问' && !ask && nonempty(value.text) && Array.isArray(value.options) && value.options.every(nonempty)) {
        ask = { text: value.text, options: value.options }
        continue
      }
    } catch { /* 格式有误，保留原文。 */ }
    text += match[0] + '\n'
  }
  turn.text = text.trimEnd()
  return ask
}
