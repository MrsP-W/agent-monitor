import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { handoffFiles, progressSections, stageStates, type ProjectProgress, type ProjectStage } from '../shared/committee.ts'
import { ownsFolder } from './committee-build.ts'
import { hideSecrets } from './doing.ts'

const maxDoc = 256 * 1024, maxRaw = 4000, maxItem = 300, maxItems = 50
const dayText = String.raw`(\d{4})-(\d{1,2})-(\d{1,2})`
/** 去掉只管样式的记号，留下给人看的字。 */
const plain = (text: string) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1').replace(/\*\*|__|`/gu, '').replace(/\s+/gu, ' ').trim()
const nothing = (text: string) => /^(?:无|暂无|没有|空|-|—)?[。.]?$/u.test(text)

/** 写成 2026-01-31 的日期。不存在的日子不算。 */
function realDay(text: string | undefined) {
  const [, y, m, d] = new RegExp(dayText, 'u').exec(text ?? '') ?? []
  if (!y) return
  const date = new Date(Number(y), Number(m) - 1, Number(d))
  if (date.getMonth() !== Number(m) - 1 || date.getDate() !== Number(d)) return
  return `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`
}

const digits = '〇一二三四五六七八九'
/** 「第 2 阶段」「第二阶段」「第十二阶段」都认。 */
function ordinal(text: string) {
  if (/^\d+$/u.test(text)) return Number(text)
  const [, tens, ones] = /^(?:([一二三四五六七八九]?)十)?([一二三四五六七八九]?)$/u.exec(text) ?? []
  return (tens === undefined ? 0 : tens ? digits.indexOf(tens) * 10 : 10) + (ones ? digits.indexOf(ones) : 0)
}

/** 一节里的每一件：一行一件，下面缩进的接在后面。写「无」的、划掉的、打了勾的都不算。 */
function entries(lines: readonly string[]) {
  const items: string[] = []
  let skipped = false
  for (const line of lines) {
    if (!line.trim()) continue
    const [, indent, mark, body] = /^(\s*)([-*+]\s+|\d+[.)、]\s*)?(.*)$/u.exec(line)!
    if (indent!.length > 1 && (items.length || skipped)) { if (!skipped) items.push(`${items.pop()} ${plain(body!)}`); continue }
    const task = mark && /^\[([ xX])\]\s*(.*)$/u.exec(body!), text = (task ? task[2]! : body!).trim()
    skipped = task ? task[1] !== ' ' : /^~~.*~~[。.]?$/u.test(text)
    if (skipped || nothing(plain(text))) continue
    items.push(plain(text))
  }
  return items.slice(0, maxItems).map(text => text.slice(0, maxItem))
}

const waitOf = (text: string) => {
  const [, at, rest] = new RegExp(`^(${dayText})\\s*起?\\s*[:：，,]?\\s*(.*)$`, 'su').exec(text)?.filter((_, i) => i < 2 || i === 5) ?? []
  const since = realDay(at)
  return since && rest ? { text: rest, since } : { text }
}
const leftOf = (text: string) => {
  const [, stage, body = text] = /^第\s*(\d+|[一二三四五六七八九十]+)\s*阶段\s*[:：]\s*(.+)$/su.exec(text) ?? []
  const [, what, plan] = /^(.*?\S)\s*[。；;，,]?\s*打算\s*[:：]\s*(.+?)[。.]?$/su.exec(body) ?? []
  return { text: (what ?? body).replace(/[。；;，,]$/u, ''), ...(stage && { from: ordinal(stage) }), ...(plan && { plan }) }
}

/** 一个阶段。状态不是那四种就认不出来。 */
function stageOf(n: number, title: string, lines: readonly string[]): ProjectStage | undefined {
  const fields = new Map<string, { value: string; under: string[] }>()
  let current: { value: string; under: string[] } | undefined
  for (const line of lines) {
    const [, name, value] = /^ ?[-*+]\s+(?:\*\*)?(状态|开始|做完|成果|检查结果)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(.*)$/u.exec(line) ?? []
    if (name) { current = { value: plain(value!), under: [] }; if (!fields.has(name)) fields.set(name, current) }
    else if (/^ ?\S/u.test(line)) current = undefined
    else current?.under.push(line)
  }
  const state = stageStates.find(word => fields.get('状态')?.value.startsWith(word))
  if (!state) return
  const done = realDay(fields.get('做完')?.value)
  const count = (words: RegExp) => fields.get('检查结果')?.under.filter(line => words.test(plain(line.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/u, '')))).length ?? 0
  const passed = count(/^已验证/u), open = count(/^(?:没|未)验证/u), dropped = count(/^不做了/u)
  return { n, title: plain(title).slice(0, maxItem), state, ...(done && { done }), ...(passed + open + dropped > 0 && { checks: { passed, open, dropped } }) }
}

/** 读「项目进度.md」。认不出阶段时不猜，把原文交给页面。 */
export function parseProgress(source: string): ProjectProgress {
  const text = hideSecrets(source.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n')), stages: ProjectStage[] = []
  const found: { waits?: string[]; left?: string[] } = {}
  let known = true, fence = '', head: { title: string; lines: string[] } | undefined
  const close = () => {
    if (!head) return
    const { title, lines } = head, [, number, rest] = /^第\s*(\d+|[一二三四五六七八九十]+)\s*阶段\s*[:：、.—-]*\s*(.*)$/u.exec(title) ?? []
    if (number) {
      const stage = stageOf(ordinal(number), rest!, lines)
      if (stage) stages.push(stage)
      else known = false
    } else if (title.startsWith(progressSections.waits)) (found.waits ??= []).push(...entries(lines))
    else if (title.startsWith(progressSections.left)) (found.left ??= []).push(...entries(lines))
  }
  for (const line of text.replace(/<!--[\s\S]*?-->/gu, '').split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    if (mark && (!fence || mark.startsWith(fence))) { fence = fence ? '' : mark; continue }
    if (fence) continue
    const heading = /^#{1,3}\s+(.+?)\s*#*$/u.exec(line)
    if (heading) { close(); head = { title: plain(heading[1]!), lines: [] } } else head?.lines.push(line)
  }
  close()
  // 代码框没收尾时，后面的都没读到，不能当成读全了。
  if (fence || !known) stages.length = 0
  return {
    stages,
    ...(found.waits && { waits: found.waits.map(waitOf) }),
    ...(found.left && { left: found.left.map(leftOf) }),
    ...(!stages.length && { raw: text.trim().slice(0, maxRaw).replace(/[\uD800-\uDBFF]$/u, '') }),
  }
}

/** 只读这个项目自己文件夹里的那一份，快捷方式和太大的都不读。 */
export async function readProgress(dir: string, id: string) {
  if (!await ownsFolder(dir, id)) return
  const file = await open(join(dir, handoffFiles.progress), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
  if (!file) return
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxDoc) return
    return { at: info.mtimeMs, progress: parseProgress(await file.readFile('utf8')) }
  } finally { await file.close() }
}
