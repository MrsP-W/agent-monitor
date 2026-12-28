/** 对话区的两种收起：工具自己塞进来的内容折成一行，长消息只显示开头。会话标题也用这里的判断跳过注入内容。 */

import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { classifyUserText } from '../vendor/agent-timeline/claude.mjs'
import type { MonitorAgent } from './model.ts'
import { antigravitySystemTags, codexContextPrefix, codexContextTags, codexDirective, codexNotifications, codexReplyTags, heartbeatMessageTag,
  hiddenCodexPrompt, internalTagNames, isInternal, openPagePayload, pastedContent, questionReply, questionReplyTag, userRequest } from './prompt-tags.ts'

export type FoldedNote = {
  kind: 'continued' | 'system' | 'notification' | 'memory' | 'receipt' | 'handoff' | 'attached'
  injected: string
}

export type Injected = FoldedNote & {
  /** 去掉注入内容后的可见正文，可能为空。 */
  body: string
  additional?: FoldedNote[]
  /** 明确包在提问、回答或粘贴块内的正文也可能是系统标签的示例。 */
  wrapped?: true
  /** 含粘贴块时优先用块外提问命名，回答拍板题的用那道题命名。 */
  prompt?: string
}

/**
 * 监控台替总指挥加在话前面的几样，写法和次序照 src/main/groups.ts 的 send 和 say：额度提醒、分工有变、立项要求、换新对话的交接，
 * 再是这句是否来自手机、选了什么、说的是哪件事、点到哪几个岗位、现有标准。剩下的才是他说的话。那边改了写法，tests/main 里拿真送出去的话核对的几条会不通过。
 */
const ROWS = String.raw`(?:无|- [^\n]*(?:\n- [^\n]*)*)`
const REMARK = String.raw`（(?:这句是总指挥从手机上发来的，[^\n]*|这句选的是「[^\n]*|这是新的一件事，前面的事没说停就照旧。|这句接着说「[^\n]*」这件事。|这句点了名，那部分活只交给点到的岗位：\n${ROWS}\n|这件事的现有标准，要改要删时照抄编号和原文：(?:\n\d+\. [^\n]*)+\n)）`
const LEAD = new RegExp(String.raw`^(?:（额度：[^\n]*）\n)?(?:岗位分工已更新。以这份分工为准，替代立项时的安排：\n${ROWS}\n\n)?`
  + String.raw`(?:(?:本项目以「产品说明\.md」为依据。\n岗位分工\n${ROWS}\n本期不做\n${ROWS}\n\n)?`
  + String.raw`(?:这是同一个群，换了一段新对话。以前同意过的事不等于这次也同意[^]*?\n完整群记录在 [^\n]*，只有要查细节时才读。\n\n)?总指挥现在说：\n)?`
  + String.raw`(?:${REMARK}(?:\n${REMARK})*\n\n)?`, 'u')
const ASKED = '你问的这一条：\n'
const CONTINUED = /^\s*This session is being continued from a previous conversation\b/u
const CLAUDE_NOTIFICATION = /^(?:[ \t]*\r?\n)* {0,3}<(?:ci-monitor-event|side-sessions-event|cross-session-message|scheduled-task|task-notification)(?:\s[^<>]*)?>/iu
const notificationOrigins = new Set(['task_notification', 'auto_continuation', 'host_synthetic', 'peer'])
const claudeTags = new Set(['tools-used-before-summary', 'local-command-caveat', 'local-command-stdout', 'command-name',
  'command-message', 'command-args', 'task-notification', 'ide_selection', 'ide_opened_file'])
// 多词标签沿用日志分类器的名称，其余按标签名读取，再交给同一分类器识别 Codex 前缀。
const tagName = `(?:${internalTagNames}|[a-z][\\w:-]*)`
const openTag = String.raw`(${tagName})(?:\s[^<>]*)?>`
const LEADING = new RegExp(String.raw`^\s*<${openTag}`, 'iu')
const TAG = new RegExp(String.raw`(?:^([^\S\r\n]*)<|<)(?:${openTag}|/(${tagName})>)`, 'gimu')

type Source = MonitorAgent | 'antigravity-model'

function displaySystemTag(name: string, source?: Source): boolean {
  if (source === 'antigravity' || source === 'antigravity-model') return antigravitySystemTags.has(name) || (source === 'antigravity-model' && name === 'plan')
  return source === 'claude' && name === 'artifact-view-context'
}

function injectedTag(name: string, source?: Source | 'codex-assistant'): boolean {
  if (source === 'codex-assistant') return codexReplyTags.has(name)
  if (source === 'codex' && (codexContextTags.has(name) || name === questionReplyTag || name === 'heartbeat')) return true
  return displaySystemTag(name, source) || (source !== 'antigravity-model' &&
    (claudeTags.has(name) || hiddenCodexPrompt(`<${name}>`)))
}

function startsInjected(text: string): boolean {
  const tag = LEADING.exec(text)?.[1]
  return tag !== undefined && injectedTag(tag.toLowerCase())
}

/** 标出围栏和配对的反引号区间。提前配对同一段落中的反引号，孤立的反引号始终属于正文。 */
function codeRanges(text: string) {
  const ranges: Span[] = []
  if (!text.includes('`') && !text.includes('~~~')) return ranges
  let fence: { start: number; marker: string } | undefined
  const ticks: { start: number; end: number; next?: number }[] = []
  const last = new Map<number, number>()
  const finishParagraph = () => {
    for (let i = 0; i < ticks.length; i++) {
      const tick = ticks[i]!
      if (tick.next === undefined) continue
      ranges.push({ start: tick.start, end: ticks[tick.next]!.end })
      i = tick.next
    }
    ticks.length = 0
    last.clear()
  }
  for (const line of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    const content = line[0].trim()
    const marker = /^(?:`{3,}|~{3,})/u.exec(content)?.[0]
    if (fence) {
      if (marker?.startsWith(fence.marker) && marker === content) {
        ranges.push({ start: fence.start, end: line.index + line[0].length })
        fence = undefined
      }
    } else if (marker && (marker[0] === '~' || !content.slice(marker.length).includes('`'))) {
      finishParagraph()
      fence = { start: line.index, marker }
    } else if (!content) {
      finishParagraph()
    } else {
      for (const run of line[0].matchAll(/`+/gu)) {
        const length = run[0].length
        const previous = last.get(length)
        if (previous !== undefined) ticks[previous]!.next = ticks.length
        last.set(length, ticks.length)
        const start = line.index + run.index
        ticks.push({ start, end: start + length })
      }
    }
  }
  finishParagraph()
  if (fence) ranges.push({ start: fence.start, end: text.length })
  return ranges
}

/** 匹配和区间均按位置递增。代码示例和已配对的系统块各自遮住内部标签。 */
function* outside(matches: Iterable<RegExpExecArray>, ranges: Iterable<{ start: number; end: number }>) {
  const rangeAt = containingRange(ranges)
  for (const match of matches) {
    if (!rangeAt(match.index)) yield match
  }
}

/** 先配对，再按开头顺序取最外层。没有闭合的前缀不会遮住后面真正的提示。 */
function* injectedBlocks(text: string, source?: Source | 'codex-assistant', code?: Span[]) {
  if (!text.includes('</')) return
  type Block = { tag: string; start: number; end: number; lineStart: boolean }
  const pending = new Map<string, Block>()
  const blocks: Block[] = []
  for (const match of outside(text.matchAll(TAG), code ?? codeRanges(text))) {
    const [, indent, open, close] = match
    if (open) {
      const tag = open.toLowerCase()
      if (!injectedTag(tag, source)) continue
      const block = { tag, start: match.index, end: 0, lineStart: indent !== undefined }
      blocks.push(block)
      pending.set(tag, block)
    } else {
      const tag = close!.toLowerCase()
      const block = pending.get(tag)
      if (block) block.end = match.index + match[0].length
      pending.delete(tag)
    }
  }
  let end = -1
  let adjacent = -1
  for (const block of blocks) {
    if (!block.end || block.start < end || (source !== 'codex-assistant' && !block.lineStart && block.start !== adjacent)) continue
    yield block
    end = adjacent = block.end
    while (text[adjacent] === ' ' || text[adjacent] === '\t') adjacent++
  }
}

function directiveText(name: string, attributes: string) {
  if (name !== 'inbox-item' && name !== 'browser-complete') return
  const fields = new Map<string, string>()
  // 一次读完整个引号串，其他字段值里出现的 title 或 summary 也只是文字。
  for (const match of attributes.matchAll(/(?:([\w:.-]+)[ \t]*=[ \t]*)?(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')|[\w:.-]+/gu)) {
    if (match[1] === 'title' || match[1] === 'summary') fields.set(match[1], (match[2] ?? match[3]!).replace(/\\(["'\\])/gu, '$1').trim())
  }
  const title = fields.get('title'), summary = fields.get('summary')
  return name === 'browser-complete' ? title || summary : [title, summary].filter(Boolean).join(' — ')
}

/** 用正文的 Markdown 解析器定位代码。桌面标签按普通文字读取，避免整段 XML 遮住紧接其后的围栏。 */
function replyCodeRanges(text: string, xmlFields = false): Span[] {
  const ranges: Span[] = []
  if (!/[`\t]|~~~| {4}/u.test(text)) return ranges
  function visit(node: Nodes) {
    if (node.type === 'code' || node.type === 'inlineCode') {
      const start = node.position?.start.offset, end = node.position?.end.offset
      if (start !== undefined && end !== undefined) ranges.push({ start, end })
    } else if ('children' in node) node.children.forEach(visit)
  }
  // 回执字段允许 XML 缩进，定位字段时仍按 Markdown 识别围栏和行内代码。
  visit(fromMarkdown(text, { extensions: [{ disable: { null: xmlFields ? ['htmlFlow', 'htmlText', 'codeIndented'] : ['htmlFlow', 'htmlText'] } }] }))
  return ranges
}

function heartbeatBody(raw: string) {
  const tags = [...raw.matchAll(heartbeatMessageTag)]
  function content(ranges: Span[]) {
    let start: number | undefined, end: number | undefined
    for (const tag of outside(tags, ranges)) {
      if (!tag[1]) start ??= tag.index + tag[0].length
      else if (start !== undefined) end = tag.index
    }
    if (start !== undefined && end !== undefined) return trimBlankLines(raw.slice(start, end).replace(/^[ \t]+/u, ''))
  }
  const body = content(replyCodeRanges(raw))
  if (body !== undefined || !/^(?: {4}|\t)[ \t]*<\/?message>/mu.test(raw)) return body
  // 字段本身按 XML 缩进时，再按字段边界读取。已配对的正文之后仍可能附有缩进代码示例。
  return content(replyCodeRanges(raw, true))
}

/** 在原文中定位桌面标记，回执内的正文也沿用相同的代码边界和指令规则。 */
function codexReplyBody(text: string, citations: string[], receipts: FoldedNote[]): string | undefined {
  if (!text.includes('<oai-mem-citation') && !text.includes('<heartbeat') && !text.includes('::')) return
  const code = replyCodeRanges(text)
  const edits: (Span & { paragraph?: string })[] = []
  const directives = [...outside(text.matchAll(codexDirective), code)]
  // 指令属性中的标签一律属于原文，未知指令连同全部属性留在对话中。
  const protectedRanges = code.concat(directives.map(d => ({ start: d.index, end: d.index + d[0].length }))).sort((a, b) => a.start - b.start)
  for (const { start, end, tag } of injectedBlocks(text, 'codex-assistant', protectedRanges)) {
    const raw = text.slice(start, end)
    if (tag === 'oai-mem-citation') {
      edits.push({ start, end })
      citations.push(raw.trimStart())
    } else {
      const message = heartbeatBody(raw)
      if (message === undefined) continue
      if (message) edits.push({ start, end, paragraph: codexReplyBody(message, citations, receipts) ?? message })
      else {
        receipts.push({ kind: 'receipt', injected: raw })
        edits.push({ start, end })
      }
    }
  }
  for (const directive of directives) {
    const paragraph = directiveText(directive[1]!, directive[2]!)
    if (paragraph) edits.push({ start: directive.index, end: directive.index + directive[0].length, paragraph })
  }
  if (!edits.length) return
  const paragraphs: string[] = []
  let prose = '', from = 0
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < from) continue
    prose += text.slice(from, edit.start)
    if (edit.paragraph !== undefined) {
      if (prose.trim()) paragraphs.push(trimBlankLines(prose))
      if (edit.paragraph) paragraphs.push(edit.paragraph)
      prose = ''
    }
    from = edit.end
  }
  prose += text.slice(from)
  if (prose.trim()) paragraphs.push(trimBlankLines(prose))
  return paragraphs.join('\n\n')
}

export function splitCodexReply(text: string): Injected | undefined {
  const citations: string[] = [], notes: FoldedNote[] = []
  const body = codexReplyBody(text, citations, notes)
  if (body === undefined) return
  if (citations.length) notes.unshift({ kind: 'memory', injected: citations.join('\n\n') })
  const [first, ...additional] = notes
  return { body, ...(first ?? { kind: 'system', injected: '' }), ...(additional.length && { additional }) }
}

function choiceAnswer(content: string): string {
  const lines: string[] = []
  for (const item of questionReply(content) ?? []) {
    if (!item || typeof item !== 'object' || !('answer' in item)) continue
    const values: unknown[] = Array.isArray(item.answer) ? item.answer : [item.answer]
    const answer = values.flatMap(value => typeof value === 'string' && value.trim() ? [value.trim()] : []).join('、')
    if (!answer) continue
    const question = 'question' in item && typeof item.question === 'string' ? item.question.trim() : ''
    lines.push((question ? `${question} → ${answer}` : answer).replace(/[\r\n]+/gu, ' '))
  }
  return lines.length ? lines.join('\n') : content
}

/** 只拆已配对的系统块，显式会话标题也使用这个边界。 */
function splitSystemBlocks(text: string, source?: Source): Injected | undefined {
  const blocks: string[] = []
  const body: string[] = []
  let tail = 0
  let notifications = 0
  let reminders = 0
  let context = false
  let answered = false
  for (const { start, end, tag } of injectedBlocks(text, source)) {
    body.push(text.slice(tail, start))
    tail = end
    if (source === 'codex' && codexContextTags.has(tag)) {
      context = true
      continue
    }
    if (source === 'codex' && tag === questionReplyTag) {
      body.push(choiceAnswer(text.slice(start, end)))
      answered = true
      continue
    }
    blocks.push(text.slice(start, end).trimStart())
    if (codexNotifications.has(tag)) notifications++
    if (tag === 'system-reminder') reminders++
  }
  if (!tail) return
  body.push(text.slice(tail))
  const rest = body.join('')
  const injected = blocks.join('\n\n')
  if (source === 'codex' && notifications > 0 && reminders + notifications === blocks.length && !rest.trim()) {
    return { kind: 'notification', body: '', injected: context ? injected : text.trim() }
  }
  if (context && !answered) {
    const request = splitUserRequest(rest)
    if (request) return { ...request, injected: [request.injected, injected].filter(Boolean).join('\n\n') }
  }
  return { kind: 'system', body: rest, injected, ...(answered && { wrapped: true }) }
}

export function explicitTitleText(text: string, source: MonitorAgent): string {
  return splitSystemBlocks(text, source)?.body ?? text
}

/** 去掉包裹占用的空行，留下首行代码缩进。 */
function trimBlankLines(text: string): string {
  return text.replace(/^(?:[^\S\r\n]*\r?\n)+/u, '').trimEnd()
}

/** 从末尾跳过连续的系统块。正文里的代码围栏即使没闭合，也不会越过协议边界。 */
function outerClose(text: string, closes: RegExpExecArray[], source: Source) {
  let end = text.trimEnd().length
  const byEnd = new Map(closes.map(close => [close.index + close[0].length, close]))
  const last = byEnd.get(end)
  if (last) return { close: last, injected: '' }
  const blocks: string[] = []
  const tokens = [...text.matchAll(TAG)]
  let tag: string | undefined
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!
    if (!tag) {
      tag = token[3]?.toLowerCase()
      if (token.index + token[0].length !== end || !tag || !injectedTag(tag, source)) return
    } else if (token[2]?.toLowerCase() === tag) {
      let start = token.index
      while (start > 0 && /\s/u.test(text[start - 1]!)) start--
      const close = byEnd.get(start)
      const raw = text.slice(token.index, end).trimStart()
      if (close) return { close, injected: [...blocks, raw].reverse().join('\n\n') }
      const previous = tokens[i - 1]
      if (previous?.[3] && previous.index + previous[0].length === start) {
        blocks.push(raw)
        end = start
        tag = undefined
      }
    }
  }
}

function splitUserRequest(text: string): Injected | undefined {
  if (!text.trimStart().startsWith('<USER_REQUEST>')) return
  const open = text.matchAll(userRequest.open).next().value!
  const closes = [...text.matchAll(userRequest.close)]
  const outer = outerClose(text, closes, 'antigravity')
  if (!outer) return
  // 尾部元数据已按协议边界配对，里面的 Markdown 不再参与正文扫描。
  const contents = text.slice(open.index + open[0].length, outer.close.index)
  const parts: string[] = []
  let from = 0
  if (closes.length > 1) {
    const between = new RegExp(userRequest.close.source + '\\s*' + userRequest.open.source, 'gu')
    for (const match of outside(contents.matchAll(between), codeRanges(contents))) {
      parts.push(contents.slice(from, match.index))
      from = match.index + match[0].length
    }
  }
  parts.push(contents.slice(from))
  return { kind: 'system', body: parts.map(trimBlankLines).join('\n'), wrapped: true, injected: outer.injected }
}

type Span = { start: number; end: number }

/** 光标向前移动时，只检查可能包住当前位置的区间。 */
function containingRange(ranges: Iterable<Span>) {
  const iterator = ranges[Symbol.iterator]()
  let range = iterator.next()
  return (at: number) => {
    while (!range.done && range.value.end <= at) range = iterator.next()
    return !range.done && range.value.start <= at ? range.value : undefined
  }
}

/** 每个粘贴块保留到下一个独立块之前的最后一个闭合标签，忽略代码和外部系统块里的示例。 */
function* pasteBlocks(text: string) {
  const markers = [...text.matchAll(pastedContent)]
  const closes = markers.filter(match => match[1])
  const outer = closes.length ? outerClose(text, closes, 'claude')?.close : undefined
  const codeAt = containingRange(codeRanges(text))
  const systemAt = containingRange(injectedBlocks(text, 'claude'))
  let open: RegExpExecArray | undefined
  let close: RegExpExecArray | undefined
  let consumed = 0
  // 只有从块外开始的系统提示和代码示例可以遮住粘贴标签。
  function startsOutsidePaste(range: Span | undefined): boolean {
    if (!range || range.start < consumed) return false
    return !open || range.start < open.index || (close !== undefined && range.start > close.index)
  }
  for (const marker of markers) {
    if (outer && marker.index > outer.index) break
    const code = codeAt(marker.index)
    if (startsOutsidePaste(systemAt(marker.index)) || (startsOutsidePaste(code) && marker !== outer)) continue
    // 围栏里的相邻闭合、开始标签可以是原文中的示例。
    if (!marker[1] && code && close && code.start <= close.index && !text.slice(close.index + close[0].length, marker.index).trim()) continue
    if (marker[1]) {
      if (open) close = marker
    } else {
      if (open) {
        if (!close) continue
        yield { open, close }
        consumed = close.index + close[0].length
      }
      open = marker
      close = undefined
    }
  }
  if (open && (close || !text.slice(0, open.index).trim())) yield { open, close }
}

function splitPastes(text: string): Injected | undefined {
  if (!text.includes('<pasted_content')) return
  const body: string[] = []
  const questions: string[] = []
  const hints: string[] = []
  let from = 0
  function appendOutside(raw: string) {
    const system = splitSystemBlocks(raw, 'claude')
    const prose = system?.body ?? raw
    if (system) hints.push(system.injected)
    if (prose.trim()) questions.push(prose.trim())
    body.push(prose)
    return prose
  }
  for (const { open, close } of pasteBlocks(text)) {
    const lead = appendOutside(text.slice(from, open.index))
    const contents = text.slice(open.index + open[0].length, close?.index)
    if (!lead.trim() && from > 0 && !lead.includes('\n')) body.push('\n')
    body.push(lead.trim() && !/\n[^\S\r\n]*$/u.test(lead) ? contents.trimEnd() : trimBlankLines(contents))
    from = close ? close.index + close[0].length : text.length
  }
  if (!from) return
  appendOutside(text.slice(from))
  return { kind: 'system', body: trimBlankLines(body.join('')), wrapped: true, injected: hints.join('\n\n'),
    ...(questions.length && { prompt: questions.join('\n') }) }
}

/** 拆出可见正文和可展开的提示。只有正文包裹时，提示原文为空。 */
export function splitInjected(text: string, source?: Source): Injected | undefined {
  if (source !== 'antigravity-model' && CONTINUED.test(text)) return { kind: 'continued', body: '', injected: text.trim() }
  const lead = source === 'claude' ? LEAD.exec(text)![0] : ''
  if (lead) {
    const rest = text.slice(lead.length), inner = splitInjected(rest, source)
    const note: FoldedNote = { kind: lead.includes('这是同一个群，换了一段新对话。') ? 'handoff' : 'attached', injected: lead.replace('总指挥现在说：\n', '').trim() }
    if (inner) return { ...inner, ...(inner.injected ? { additional: [note, ...inner.additional ?? []] } : note) }
    return { ...note, body: rest.trim(), ...(rest.startsWith(ASKED) && { prompt: rest.slice(ASKED.length).trim() }) }
  }
  const envelope = source === 'claude' ? splitPastes(text)
    : source === 'antigravity' || source === 'codex' ? splitUserRequest(text) : undefined
  if (envelope) return envelope
  const split = splitSystemBlocks(text, source)
  if (source === 'codex' && openPagePayload.test(split?.body ?? text)) return { kind: 'notification', body: '', injected: (split?.body ?? text).trim() }
  return split && { ...split, body: split.body.trim() }
}

/** 一条用户消息里人写的部分；整条都是注入内容时为空。标题和首条提问也从这里取。 */
export function humanText(text: string, source?: MonitorAgent): string {
  const split = splitInjected(text, source)
  if (source === 'codex') {
    if (split?.kind === 'continued' || split?.kind === 'notification') return ''
    return visibleBody(text, split, hiddenCodexPrompt, source)?.trim() ?? ''
  }
  return split ? split.prompt ?? split.body : startsInjected(text) ? '' : text.trim()
}

/** 旧日志分类器会单凭标签名排除整条消息。复核被排除的消息时，只分类提示之外的内容。 */
export function visibleUserText(text: string, hidden: (value: string) => boolean, source?: MonitorAgent): string | undefined {
  return visibleBody(text, splitInjected(text, source), hidden, source)
}

function visibleBody(text: string, note: Injected | undefined, hidden: (value: string) => boolean, source?: MonitorAgent): string | undefined {
  if (note?.kind === 'continued' || note?.kind === 'notification') return text
  if (note?.body && (note.wrapped || (source !== 'codex' && !note.injected))) return note.body
  if (note?.body === '' && displaySystemTag(LEADING.exec(text)?.[1]?.toLowerCase() ?? '', source)) return text
  const body = note?.body ?? text
  // 完整块已拆出，余下的上下文标签可能只是用户举例，不能再按旧前缀丢掉整条。
  if (source === 'codex' && codexContextPrefix.test(body)) return body
  if (!body.trim() || startsInjected(body)) return
  if (!hidden(body)) return body
  if (!body.includes('<command-name>')) return
  // Claude 的分类器也会命中正文和代码里引用的命令标签。保留真正位于行首的命令。
  const code = codeRanges(body)
  let range = 0
  const sample = body.replace(/(^[^\S\r\n]*)?<command-name>/gmu, (tag, indent: string | undefined, at: number) => {
    while (range < code.length && code[range]!.end <= at) range++
    return indent === undefined || (code[range] && code[range]!.start <= at) ? ' ' : tag
  })
  if (!hidden(sample)) return body
}

export function withoutAttachmentHeader(text: string): string {
  if (!text.startsWith('# Files mentioned by the user:')) return text
  return /^## My request:[ \t]*\n([\s\S]*)/mu.exec(text)?.[1] ?? ''
}

function isClaudeNotification(text: string, turnOrigin: unknown, originKind: unknown): boolean {
  if (CONTINUED.test(text)) return false
  if (turnOrigin === 'human' || originKind === 'human') return false
  if (turnOrigin !== undefined && turnOrigin !== '') return typeof turnOrigin === 'string' && notificationOrigins.has(turnOrigin)
  if (originKind === 'task-notification' || originKind === 'peer' || CLAUDE_NOTIFICATION.test(text)) return true
  if (LEADING.exec(text)?.[1]?.toLowerCase() !== 'system-reminder') return false
  // 仅跳过已配对的前导系统提示，保留任务通知标签及其后的代码缩进。
  let tail = 0
  for (const block of injectedBlocks(text)) {
    if (block.tag !== 'system-reminder' || text.slice(tail, block.start).trim()) break
    tail = block.end
  }
  return tail > 0 && CLAUDE_NOTIFICATION.test(text.slice(tail))
}

/** 对话和首条提问共用同一份可见文本，每次只处理一个 Claude 用户文本块。 */
export function claudeUserBlock(raw: string, turnOrigin: unknown, originKind: unknown) {
  const text = withoutAttachmentHeader(raw)
  const note = splitInjected(text, 'claude')
  if (visibleBody(text, note, body => isInternal(body) || classifyUserText(body).kind !== 'prompt', 'claude') === undefined) return
  return { text, note, notification: isClaudeNotification(text, turnOrigin, originKind) }
}

export const FOLD_LINES = 8
export const FOLD_CHARS = 640

/**
 * 长消息收起时显示到原文的第几个字符；只多出三四行的不折，返回 undefined。
 * 返回的是原文里的位置，交给 Markdown 的预览截断，链接和代码块的结构由它保住。
 */
export function foldAt(text: string): number | undefined {
  const content = text.trimStart()
  const start = text.length - content.length
  const whole = content.trimEnd()
  const lines = whole.split(/(?<=\n)|(?<=\r)(?!\n)/u, FOLD_LINES + 5)
  if (lines.length <= FOLD_LINES + 4 && whole.length <= FOLD_CHARS * 1.5) return undefined
  const end = start + Math.min(FOLD_CHARS, lines.slice(0, FOLD_LINES).join('').trimEnd().length)
  return /[\uD800-\uDBFF]/u.test(text.charAt(end - 1)) ? end - 1 : end
}
