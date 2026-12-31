import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { handoffFiles, progressSections, stageStates, type ProjectProgress, type ProjectStage } from '../shared/committee.ts'
import { openFrom } from './codex-session-tree.ts'
import { hideSecrets } from './doing.ts'

const maxDoc = 256 * 1024
const dayText = String.raw`\d{4}-\d{1,2}-\d{1,2}`, digits = '〇一二三四五六七八九'
const stageNumber = String.raw`第\s*(\d+|[一二三四五六七八九十]+)\s*阶段`
const listMark = String.raw`(?:[-*+]\s+|\d+[.)、]\s*)`
const checkWord = /^(?:(已验证)|([没未]验证)|不做了)(?!\p{L})/u
const field = /^ ?(?:[-*+]\s+)?(?:\*\*)?(状态|开始|做完|成果|检查结果)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(.*)$/u
/** 去掉只管样式的记号，留下给人看的字。 */
const plain = (text: string) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1').replace(/\*\*|__|`/gu, '').replace(/\s+/gu, ' ').trim()
/** 开头的表情和符号不影响认字。 */
const bare = (text: string) => plain(text).replace(/^[^\p{L}\p{N}]+/u, '')
const indentOf = (line: string) => /^\s*/u.exec(line)![0].replaceAll('\t', '    ').length

/** 写成 2026-01-31 的日期。不存在的日子不算。 */
function realDay(text: string | undefined) {
  const [y, m, d] = new RegExp(dayText, 'u').exec(text ?? '')?.[0].split('-').map(Number) ?? []
  if (!y || !m || !d) return
  const date = new Date(y, m - 1, d)
  return date.getMonth() === m - 1 && date.getDate() === d ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : undefined
}
/** 「第 2 阶段」「第二阶段」「第十二阶段」都认。 */
function ordinal(text: string) {
  if (/^\d+$/u.test(text)) return Number(text)
  const [, tens, ones] = /^(?:([一二三四五六七八九]?)十)?([一二三四五六七八九]?)$/u.exec(text) ?? []
  return (tens === undefined ? 0 : tens ? digits.indexOf(tens) * 10 : 10) + (ones ? digits.indexOf(ones) : 0)
}
const stageAt = (text: string) => { const found = new RegExp('^' + stageNumber, 'u').exec(text); return found ? ordinal(found[1]!) : undefined }

/** 写「无」的，后面带一句括号说明也算。「没有收到回信」这种是一件事。 */
function nothing(text: string) {
  const core = text.replace(/[（(][^（）()]*[）)]\s*[。.]?$/u, '').trim() || text.replace(/^[（(]|[）)][。.]?$/gu, '')
  return /^(?:(?:目前|暂时|现在|当前)?(?:无|没有|没有了|暂无|空)|-|—)?[。.]?$/u.test(core)
}
const finished = (text: string) => /^(?:\[[xX]\]|[✅✔☑])/u.test(text) || /^~~.*~~\s*(?:[（(].*[）)])?[。.]?$/u.test(text)

/**
 * 一栏里的每一件：一行一件，下面缩进的接在后面。冒号结尾、下面才逐条列的，只算下面那些。
 * 写「无」的、划掉的、打了勾的、分隔线、引用的说明都不算。写成表格的认不准，不猜。
 */
function entries(lines: readonly string[], group?: number) {
  const items: { text: string; from?: number | undefined }[] = [], body = lines.filter(line => line.trim() && !/^\s*(?:>|([-*_])(?:\s*\1){2,}\s*$)/u.test(line))
  if (body.some(line => /^\s*\||^[\s|:]*-{3,}[\s:]*\|/u.test(line))) return
  let last: { indent: number; done: boolean } | undefined, parent: { indent: number; from: number | undefined } | undefined
  for (const [index, line] of body.entries()) {
    const indent = indentOf(line), [, mark, rest] = new RegExp(`^\\s*(${listMark})?(.*)$`, 'u').exec(line)!, text = rest!.replace(/^\[ \]\s*/u, '').trim()
    if (parent && (mark ? indent <= parent.indent : indent <= 1)) parent = undefined
    if (last && indent > last.indent + 1) { if (!last.done) items.at(-1)!.text += ' ' + plain(text); continue }
    const next = body[index + 1], level = mark ? indent : -1
    if (/[:：]$/u.test(plain(text)) && next && new RegExp(`^\\s*${listMark}`, 'u').test(next) && indentOf(next) > level) {
      parent = { indent: level, from: stageAt(plain(text)) }
      last = undefined
      continue
    }
    last = { indent, done: finished(text) || nothing(plain(text)) }
    if (!last.done) items.push({ text: plain(text), from: parent?.from ?? group })
  }
  return items
}

const waitOf = ({ text }: { text: string }) => {
  // 写了「起」或紧跟着冒号的才是从哪天等起；「2026-01-20 前续费」是期限，原句留着。
  const [, at, rest] = new RegExp(`^从?\\s*(${dayText})\\s*(?:起\\s*[:：，,]?|[:：，,])\\s*(.+)$`, 'su').exec(text) ?? [], since = realDay(at)
  return since && rest ? { text: rest, since } : { text }
}
const leftOf = ({ text, from }: { text: string; from?: number | undefined }) => {
  const [, stage, body = text] = new RegExp(`^${stageNumber}\\s*[:：]\\s*(.+)$`, 'su').exec(text) ?? [], n = stage ? ordinal(stage) : from
  const [, what = body, plan] = /^(.*?\S)\s*[。；;，,]?\s*打算\s*[:：]\s*(.+?)[。.]?$/su.exec(body) ?? []
  return { text: what.replace(/[。；;，,]$/u, ''), ...(n && { from: n }), ...(plan && { plan }) }
}

/** 去掉条目前面的符号和方框，看这一条是哪种结果。 */
const checkOf = (line: string) => checkWord.exec(bare(line.replace(new RegExp(`^\\s*(?:${listMark})?(?:\\[[ xX]\\]\\s*)?`, 'u'), '')))
/** 逐条结果各有几条。只数第一层，更深的是依据；有一条认不出来，就不给数，免得总数对不上。 */
function checksOf(under: readonly string[]) {
  const listed = under.filter(line => new RegExp(`^\\s*${listMark}`, 'u').test(line)), depth = Math.min(...listed.map(indentOf)) + 1
  const checks = { passed: 0, open: 0, dropped: 0 }
  for (const line of under.filter(line => indentOf(line) <= depth)) {
    const word = listed.includes(line) && checkOf(line)
    if (!word) return
    checks[word[1] ? 'passed' : word[2] ? 'open' : 'dropped']++
  }
  return listed.length ? checks : undefined
}

/** 一个阶段。状态不是那四种、写了两次，都算认不出来。 */
function stageOf(title: string, lines: readonly string[]): ProjectStage | undefined {
  const [, number, name] = new RegExp(`^${stageNumber}\\s*[:：、.—-]*\\s*(.*)$`, 'u').exec(title)!, fields = new Map<string, { value: string; under: string[] }>()
  let current: { value: string; under: string[] } | undefined, stray = false
  for (const line of lines) {
    const [, key, value] = field.exec(line) ?? []
    if (key) {
      if (key === '状态' && fields.has(key)) return
      current = { value: plain(value!), under: [] }
      fields.set(key, current)
    } else if (/^ ?\S/u.test(line)) { current = undefined; stray ||= !!checkOf(line) }
    else if (line.trim()) current?.under.push(line)
  }
  const written = bare(fields.get('状态')?.value ?? ''), state = stageStates.find(word => written.startsWith(word)), results = fields.get('检查结果')
  // 「已验收一部分」不是已验收。后面只带日期或括号说明的才算。
  if (!state || state === '已验收' && !/^已验收(?:[（(][^（）()]*[）)]|\P{L})*$/u.test(written)) return
  const done = realDay(fields.get('做完')?.value), checks = results && !stray && !checkOf(results.value) ? checksOf(results.under) : undefined
  return { n: ordinal(number!), title: name!, state, ...(done && { done }), ...(checks && { checks }) }
}

/** 按标题切成一节一节。代码框里的、注释掉的不读；代码框没收尾，后面的就都没读到。 */
function sectionsOf(text: string) {
  const sections: { level: number; title: string; lines: string[] }[] = []
  let fence = ''
  for (const line of text.replace(/<!--[\s\S]*?-->/gu, '').split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    if (mark && (!fence || mark.startsWith(fence))) { fence = fence ? '' : mark; continue }
    if (fence) continue
    const [, level, title] = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(line) ?? []
    if (level) sections.push({ level: level.length, title: bare(title!), lines: [] })
    else sections.at(-1)?.lines.push(line)
  }
  return fence ? undefined : sections
}

/** 读「项目进度.md」。有一处认不出来就不猜，也不少报，把原文交给页面。 */
export function parseProgress(source: string): ProjectProgress {
  const text = hideSecrets(source.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n')), stages: ProjectStage[] = []
  const found: { waits?: NonNullable<ReturnType<typeof entries>>; left?: NonNullable<ReturnType<typeof entries>> } = {}, sections = sectionsOf(text)
  let known = sections !== undefined, column: { key: 'waits' | 'left'; level: number } | undefined
  const broken = new Set<'waits' | 'left'>()
  for (const { level, title, lines } of sections ?? []) {
    const written = lines.some(line => field.exec(line)?.[1] === '状态'), number = stageAt(title)
    const key = written ? undefined : (['waits', 'left'] as const).find(key => title.startsWith(progressSections[key]))
    // 栏目里自己又分了小标题的，还算这一栏。
    if (key) column = { key, level }
    else if (column && (level <= column.level || written)) column = undefined
    if (column) {
      const items = entries(lines, key ? undefined : number)
      if (items) (found[column.key] ??= []).push(...items)
      else { known = false; broken.add(column.key) }
    } else if (number !== undefined) {
      const stage = stageOf(title, lines)
      if (stage) stages.push(stage)
      else known = false
    } else if (written) known = false
  }
  // 编号要正好是 1、2、3 往下排，「第几阶段，共几个」才说得准。
  stages.sort((a, b) => a.n - b.n)
  const read = known && stages.length > 0 && stages.every(({ n }, index) => n === index + 1)
  return {
    stages: read ? stages : [],
    ...(found.waits && !broken.has('waits') && { waits: found.waits.map(waitOf) }),
    ...(found.left && !broken.has('left') && { left: found.left.map(leftOf) }),
    ...(!read && { raw: text.trim() }),
  }
}

/** 最多读 max 个字节；和别处共用内容的、更大的都不读。 */
async function readFrom(root: number, name: string, max: number) {
  const file = await openFrom(root, name)
  try {
    const info = await file.stat()
    if (info.nlink > 1n) return
    const { buffer, bytesRead } = await file.read(Buffer.alloc(max + 1), 0, max + 1, 0)
    return bytesRead > max ? undefined : { at: Number(info.mtimeMs), text: buffer.toString('utf8', 0, bytesRead) }
  } finally { await file.close() }
}
/** 只读这个项目自己文件夹里的那一份。先打开文件夹，归属和内容都从它里面读，中途换了文件夹也读不到别处。没读到的交回空的，由页面说明。 */
export async function readProgress(dir: string, id: string): Promise<{ at?: number; progress: ProjectProgress } | undefined> {
  const root = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => undefined)
  if (!root) return
  try {
    if ((await readFrom(root.fd, '.git/monitor-case', 256).catch(() => undefined))?.text !== id) return
    const doc = await readFrom(root.fd, handoffFiles.progress, maxDoc).catch(() => undefined)
    return doc ? { at: doc.at, progress: parseProgress(doc.text) } : { progress: { stages: [] } }
  } finally { await root.close() }
}
