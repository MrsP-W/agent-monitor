import type { Node, Paragraph, Parent, Root } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { cjkFriendlyStrong } from './cjk-friendly-strong.ts'
import type { GroupMessage } from './dispatch.ts'
import { partOf, taskParts, type TaskPart } from './group-tasks.ts'
import { sentenceEnd } from './sentence.ts'

/** 群界面「按事看」所需的纯视图计算：按事分桶、拍板结构化拆分、长回报导语截取。 */

export interface TaskMessageGroup {
  id: string
  messages: GroupMessage[]
}

export interface TaskMessagesView {
  /** 最近几件事，新的在前，和 groupTasks 的顺序、id 一致。 */
  tasks: TaskMessageGroup[]
  /** 属于整个群的消息（按天超线、额度提醒，以及未开工前出现的消息），按时间排。 */
  group: GroupMessage[]
}

export interface AskChoice {
  option: string
  effect?: string
}

export interface AskView {
  question: string
  choices: AskChoice[]
  background?: string
}

export interface LeadView {
  lead: string
  rest?: string
  /** 给人看的 rest：去掉开头空行和结尾空白，一开头是缩进代码时留着缩进。 */
  tail?: string
}

/** 按时间升序整理消息，同时间戳保持原顺序。 */
const byTime = (a: GroupMessage, b: GroupMessage) => a.at - b.at

/** 统一按 GFM 语法解析 Markdown，单个波浪号不当删除线，认得的加粗和界面显示的一样。 */
const parseMarkdown = (text: string): Root => fromMarkdown(text, {
  extensions: [gfm({ singleTilde: false }), cjkFriendlyStrong()],
  mdastExtensions: [gfmFromMarkdown()],
})

/**
 * 按事归拢群消息。
 * 只有 over 以 'day:' 开头的和带 quota 的单列进 group；
 * 其余被 taskParts 略过的消息（含 over 以 'task:' 开头和带 expired 的）一律归当时正在做的那件；每条消息恰好出现一次。
 */
export function taskMessages(messages: readonly GroupMessage[], limit = 20, owners?: Readonly<Record<string, string>>): TaskMessagesView {
  if (owners) {
    const buckets = new Map<string, GroupMessage[]>(), group: GroupMessage[] = []
    const order = new Set<string>()
    for (const message of messages) {
      const id = owners[message.id]
      if (!id) { group.push(message); continue }
      if (!buckets.has(id)) buckets.set(id, [])
      buckets.get(id)!.push(message)
      if (message.from === 'me' && !message.query) {
        order.delete(id)
        order.add(id)
      }
    }
    // 截掉开头的事仍可能有交回，晚到的交回不能把它挪到当前事前面。
    const ids = [...order].reverse().concat([...buckets.keys()].filter(id => !order.has(id)))
    return { tasks: ids.slice(0, Math.max(0, limit)).map(id => ({ id, messages: buckets.get(id)!.sort(byTime) })), group: group.sort(byTime) }
  }
  const parts = taskParts(messages)
  const owner = new Map<GroupMessage, TaskPart>()
  const buckets = new Map<TaskPart, GroupMessage[]>()
  for (const part of parts) {
    buckets.set(part, [])
    for (const message of part.messages) owner.set(message, part)
  }
  const group: GroupMessage[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.over?.startsWith('day:') || message.quota !== undefined) {
      group.push(message)
      continue
    }
    const target = owner.get(message) ?? partOf(parts, message.at, index)
    if (target) buckets.get(target)!.push(message)
    else group.push(message)
  }
  const picked = limit <= 0 ? [] : parts.slice(-limit).reverse()
  const tasks = picked.map((part): TaskMessageGroup => ({
    id: part.id,
    messages: buckets.get(part)!.sort(byTime),
  }))
  group.sort(byTime)
  return { tasks, group }
}

/**
 * 在段落顶层的普通文字节点里找句末的原文偏移。
 * 只看普通文字节点，不切进链接、图片、网址、行内代码或加粗斜体里；askView 和 leadView 共用。
 */
function paragraphSentenceEnds(source: string, paragraph: Paragraph): number[] {
  const ends: number[] = []
  for (const child of paragraph.children) {
    if (child.type !== 'text') continue
    const start = child.position?.start.offset
    const endOffset = child.position?.end.offset
    if (start === undefined || endOffset === undefined) continue
    // 用原文切片算偏移，避免转义字符或 HTML 实体导致位置错位。
    const slice = source.slice(start, endOffset)
    let i = 0
    while (i < slice.length) {
      const ch = slice[i]!
      if (ch === '\\' && i + 1 < slice.length) { i += 2; continue }
      let end = -1
      if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '…') {
        end = i + 1
      } else if (ch === '.') {
        if (slice[i + 1] === '.') {
          let j = i
          while (j < slice.length && slice[j] === '.') j++
          // 路径里的 ../ 不算省略号句末。
          const next = source[start + j] ?? ''
          if (next === '' || !/[/\p{L}\p{N}]/u.test(next)) end = j
          else { i = j; continue }
        } else {
          const abs = start + i
          const next = source[abs + 1] ?? ''
          const lineStart = source.lastIndexOf('\n', abs - 1) + 1
          const before = source.slice(lineStart, abs)
          // 小数、版本号、文件名后不跟空白；行首有序列表序号（如 1.）也不算句末。
          if ((next === '' || /\s/u.test(next)) && !/^[ \t]*\d+$/u.test(before)) end = i + 1
        }
      }
      if (end > 0) {
        const done = sentenceEnd(source, start + end, endOffset)
        if (done.ends) ends.push(done.end)
        i = done.end - start
      } else {
        i++
      }
    }
  }
  return ends
}

function collectCodeLineRanges(node: Node, ranges: [number, number][]): void {
  if (node.type === 'code' && node.position) {
    ranges.push([node.position.start.line, node.position.end.line])
    return
  }
  if ('children' in node && Array.isArray((node as Parent).children)) {
    for (const child of (node as Parent).children) collectCodeLineRanges(child, ranges)
  }
}

function matchExactOption(candidate: string, options: readonly string[]): string | undefined {
  if (options.includes(candidate)) return candidate
  const trimmed = candidate.trim()
  return options.includes(trimmed) ? trimmed : undefined
}

function matchPlainOption(body: string, options: readonly string[]): { option: string; effect: string } | undefined {
  // 长选项优先尝试，防止一个选项名是另一个的前缀时错配。
  const ordered = [...options].sort((a, b) => b.length - a.length)
  for (const option of ordered) {
    if (!option || !body.startsWith(option)) continue
    const after = /^[ \t]*[:：]\s*([\s\S]*)$/u.exec(body.slice(option.length))
    const effect = after?.[1]?.trim()
    if (effect) return { option, effect }
  }
  return undefined
}

/** 识别「选项名：后果」行，支持前导 -、选项或整行 ** 加粗和中英文冒号；选项名必须和 options 精确对上。 */
function matchOptionLine(line: string, options: readonly string[]): { option: string; effect: string } | undefined {
  const trimmed = line.trim()
  if (!trimmed || !options.length) return undefined
  const body = trimmed.replace(/^-\s+/u, '')
  if (body.startsWith('**')) {
    const close = body.indexOf('**', 2)
    if (close > 2) {
      const inner = body.slice(2, close)
      const after = body.slice(close + 2)
      const outside = /^[ \t]*[:：]\s*([\s\S]*)$/u.exec(after)
      if (outside) {
        const option = matchExactOption(inner, options)
        const effect = outside[1]!.trim()
        if (option !== undefined && effect) return { option, effect }
      } else {
        const inside = /^([\s\S]+?)[ \t]*[:：][ \t]*$/u.exec(inner)
        const effect = after.trim()
        if (inside && effect) {
          const option = matchExactOption(inside[1]!, options)
          if (option !== undefined) return { option, effect }
        } else if (!effect) {
          // 整行加粗（如 `- **保留：旧接口可用**`）剥掉外层 ** 后按普通格式匹配。
          const whole = matchPlainOption(inner.trim(), options)
          if (whole) return whole
        }
      }
    }
  }
  return matchPlainOption(body, options)
}

/** 给人看的后半段：去掉开头的空行和结尾空白；prose 是从一段话中间切开的下半句。开头是缩进代码时保留缩进，不然会被当成普通文字。 */
const tidy = (text: string, prose: boolean) => (prose ? text.trimStart() : text.replace(/^(?:[ \t]*\r?\n)+/u, '')).trimEnd()

/**
 * 把请人拍板的话拆成问题、带后果的选项清单和背景。
 * 约定写法：第一行是问题，选项行写「选项名：后果」（不含代码块里的行），其余进背景；
 * 旧记录没按约定写时，取第一非空段的第一句作问题，剩下全进背景，一字不丢。
 */
export function askView(text: string, options: readonly string[] = []): AskView {
  const normalized = text.replace(/\r\n?/gu, '\n')
  const trimmed = normalized.trim()
  if (!trimmed) return { question: '', choices: options.map(option => ({ option })) }
  const lines = normalized.split('\n')
  const first = lines.findIndex(line => line.trim() !== '')
  const codeRanges: [number, number][] = []
  collectCodeLineRanges(parseMarkdown(normalized), codeRanges)
  const inCode = (lineNo: number) => codeRanges.some(([start, end]) => lineNo >= start && lineNo <= end)

  const effects = new Map<string, string>()
  const bgLines: { text: string; code: boolean }[] = []
  for (let i = first + 1; i < lines.length; i++) {
    const line = lines[i]!
    const code = inCode(i + 1)
    if (!code) {
      const matched = matchOptionLine(line, options)
      if (matched && !effects.has(matched.option)) {
        effects.set(matched.option, matched.effect)
        continue
      }
    }
    bgLines.push({ text: line, code })
  }
  if (effects.size > 0) {
    const question = lines[first]!.trim()
    const choices: AskChoice[] = options.map(option => {
      const effect = effects.get(option)
      return effect !== undefined ? { option, effect } : { option }
    })
    // 抽走选项行后压缩背景里多余的连续空行，但不改代码块内部的空行。
    const compacted: string[] = []
    for (const item of bgLines) {
      if (!item.code && !item.text.trim() && compacted.length > 0 && !compacted.at(-1)!.trim()) continue
      compacted.push(item.text)
    }
    const code = bgLines.find(item => item.text.trim())?.code
    const background = tidy(compacted.join('\n'), !code)
    return { question, choices, ...(background && { background }) }
  }
  const tree = parseMarkdown(trimmed)
  const firstBlock = tree.children[0]
  let splitAt = firstBlock?.position?.end.offset ?? trimmed.length
  if (firstBlock?.type === 'paragraph') {
    const firstEnd = paragraphSentenceEnds(trimmed, firstBlock)[0]
    if (firstEnd !== undefined && firstEnd > 0) splitAt = firstEnd
  }
  const question = trimmed.slice(0, splitAt).trim()
  // 从一段中间断开的，剩下半段接着写的缩进不是代码。
  const background = tidy(trimmed.slice(splitAt), firstBlock?.type === 'paragraph' && splitAt < firstBlock.position!.end.offset!)
  const choices: AskChoice[] = options.map(option => ({ option }))
  return { question, choices, ...(background && { background }) }
}

const LEAD_LIMIT = 120

function lastSentenceEndWithin(source: string, paragraph: Paragraph, maxChars: number): number {
  const ends = paragraphSentenceEnds(source, paragraph)
  let best = -1
  let prevOffset = 0
  let chars = 0
  for (const end of ends) {
    chars += Array.from(source.slice(prevOffset, end)).length
    prevOffset = end
    if (chars <= maxChars) best = end
    else break
  }
  return best
}

/**
 * 拆分长回报：用 GFM Markdown 语法树取开头第一块作导语，保留首行缩进；
 * 第一块是普通段落且超过 120 字时按不超过 120 字的最后一个合法句末切；
 * lead 与 rest 相接严格还原全文（只差首尾空行和文末空白）。
 */
export function leadView(text: string): LeadView {
  if (!text.trim()) return { lead: '' }
  // 只去掉开头纯空行和文末空白，保留首行缩进以免破坏缩进代码块和缩进列表。
  const source = text.replace(/^(?:[ \t]*\r?\n)+/u, '').replace(/[ \t\r\n]+$/u, '')
  const first = parseMarkdown(source).children[0]
  if (!first?.position?.end.offset) return { lead: source }

  let cut = first.position.end.offset
  if (first.type === 'paragraph') {
    if (Array.from(source.slice(0, cut)).length > LEAD_LIMIT) {
      const picked = lastSentenceEndWithin(source, first, LEAD_LIMIT)
      if (picked > 0) cut = picked
    }
    while (cut > 0 && /[ \t]/u.test(source[cut - 1]!)) cut--
  }

  if (cut <= 0 || cut >= source.length || !source.slice(cut).trim()) return { lead: source }
  const rest = source.slice(cut)
  return { lead: source.slice(0, cut), rest, tail: tidy(rest, first.type === 'paragraph' && source.slice(cut, first.position.end.offset).trim() !== '') }
}
