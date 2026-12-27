import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { types } from 'node:util'
import { hidden, hideSecrets } from './doing.ts'
import { credentialRanges } from './explain-sensitive.ts'

export interface Trouble { where: '后台' | '界面'; text: string; first: number; last: number; count: number; version: string }

const maxKinds = 100
const flushInterval = 60_000
const maxText = 2000
// 给「值 是密码」这类后置标签留出识别空间，避免把标签截断后写出值。
const maxInput = maxText + 128
const nativeFn = /^function\b[^{]*\{\s*\[native code\]\s*\}$/u

// 截断的私钥没有可靠的行尾标志，后面的内容也不能写出去。
const privateKey = /-----BEGIN (?:[A-Z\d]+ )*KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z\d]+ )*KEY(?: BLOCK)?-----|$)/giu
// 签名可以包含逗号和分号，格式化参数还会带引号，保留头部后面的状态码。
const authHeader = /((?<![\p{L}\p{N}_-])(?:proxy-)?authorization(?:\\*["'])?\s*[:=,]\s*|\b(?:basic|bearer|token)[ \t]+(?=\\*["']))(?:\[已隐藏\](?=, | \}|\])|[^\r\n]*?(?=[ \t]+\(status \d+\)|[\r\n]|$))/giu

/** 同一处反复出错只算一种：只把明确会变化的编号和时间归一，保留退出码、错误码、状态码与调用位置。 */
const variablePart = new RegExp([
  String.raw`((?:\b(?:exit[ _-]?code|error[ _-]?code|errcode|code|errno|status(?:code)?)|退出码|错误码|状态码|(?:停了|退出)(?: [\w-]+){0,2}(?= -?\d))\s*(?:[:：=]\s*)?["']?[-\w.]+)`,
  String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`,
  String.raw`\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?`,
  String.raw`\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2}(?::\d{2})?)?`,
  String.raw`(?<![\w.:])(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?(?!\d)`,
  String.raw`(?<![-\d])\d{10,13}(?!\d)`,
  String.raw`\b0x[0-9a-f]{4,}\b`,
  String.raw`(?<![\w-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{16,}(?![\w-])`,
  String.raw`(第\s*)\d+(?=\s*[条个次项步轮行份页批张段笔单组号])`,
  String.raw`((?:编号|序号|单号|进程号|任务号|会话号)\s*(?:[:：=#]\s*)?)[\da-z_-]*\d[\da-z_-]*`,
  String.raw`#\d+`,
  String.raw`((?<![a-z])(?:id|pid|tid|uid|gid|seq|req|request|session|task|job|run|worker|thread|room|case|draft|letter|msg|message|item|port)[ _-]?(?:id|no|num)?\s*[:=#]\s*)[\da-z_-]*\d[\da-z_-]*`,
].join('|'), 'giu')

const kind = (one: Pick<Trouble, 'where' | 'text'>) =>
  one.where + one.text.split('\n', 2).join('\n').replace(variablePart, (_, code, ordinal, number, id) =>
    code ?? (ordinal ?? number ?? id ?? '') + '#')

function isNativeGetter(fn: unknown): boolean {
  if (typeof fn !== 'function') return false
  try { return nativeFn.test(Function.prototype.toString.call(fn)) } catch { return false }
}

function hasAccessor(target: object, key: PropertyKey): boolean {
  for (let current: object | null = target; current; current = Object.getPrototypeOf(current)) {
    const desc = Object.getOwnPropertyDescriptor(current, key)
    if (desc) return 'get' in desc || 'set' in desc
  }
  return false
}

function ownData(target: object, key: PropertyKey): unknown {
  const desc = Object.getOwnPropertyDescriptor(target, key)
  return desc && 'value' in desc ? desc.value : undefined
}

function protoData(target: object, key: PropertyKey): unknown {
  for (let current: object | null = target; current; current = Object.getPrototypeOf(current)) {
    const desc = Object.getOwnPropertyDescriptor(current, key)
    if (desc) return 'value' in desc ? desc.value : undefined
  }
  return undefined
}

// 长消息本身就会填满记录，不必再让原生取值函数拼出完整调用栈。
function describeError(error: Error): string {
  const name = protoData(error, 'name')
  const message = protoData(error, 'message')
  const extras: string[] = []
  for (const field of ['exitCode', 'code', 'errno', 'errcode', 'status', 'statusCode']) {
    const value = ownData(error, field)
    if (typeof value === 'string' || typeof value === 'number') {
      extras.push(field + '=' + (typeof value === 'string' && value.length > maxText ? hidden : value))
    }
  }
  // 错误码独立于正文，避免插进私钥首行或被长消息挤掉。
  const prefix = extras.length ? '[' + extras.join(' ') + '] ' : ''
  const stack = Object.getOwnPropertyDescriptor(error, 'stack')
  if (stack && 'value' in stack && typeof stack.value === 'string' && stack.value) return prefix + stack.value
  const short = (value: unknown) => value === undefined || (typeof value === 'string' && value.length <= maxText)
  if (stack && isNativeGetter(stack.get) && short(name) && short(message) && !hasAccessor(error, 'name') && !hasAccessor(error, 'message')) {
    try {
      const base = error.stack
      if (base) return prefix + base
    } catch { /* 仍可记录错误名和消息。 */ }
  }
  return prefix + (typeof name === 'string' && name ? name : 'Error') + (typeof message === 'string' && message ? ': ' + message : '')
}

// 用同一套凭据字段规则提前跳过整个值，数组和嵌套对象不会被逐项展开。
function secretField(key: unknown) {
  return typeof key === 'string' && key.length <= maxText && !credentialRanges(key + ': ' + hidden).next().done
}

function formatParts(parts: readonly unknown[]): string {
  let text = '', left = maxInput
  const seen = new Set<object>()
  function append(chunk: string) {
    if (!left) return
    if (chunk.length <= left) { text += chunk; left -= chunk.length; return }
    // 末尾不完整的词可能还没达到密钥的最短识别长度。
    const head = chunk.slice(0, left)
    let end = head.length
    while (end && !/\s/u.test(head[end - 1]!)) end--
    text += head.slice(0, end) + hidden
    left = 0
  }

  function describe(value: unknown, depth = 2, bare = false): void {
    if (typeof value === 'string') {
      if (bare) return append(value)
      return append(value.length > left ? hidden : JSON.stringify(value))
    }
    if (types.isProxy(value)) return append('[Proxy]')
    if (typeof value === 'function') {
      const name = ownData(value, 'name')
      return append(typeof name === 'string' && name ? '[Function: ' + name + ']' : '[Function]')
    }
    if (value === null || typeof value !== 'object') return append(String(value))
    if (seen.has(value)) return append('[Circular]')
    if (types.isNativeError(value)) return append(describeError(value))
    if (types.isDate(value)) {
      const time = Date.prototype.getTime.call(value)
      return append(Number.isFinite(time) ? Date.prototype.toISOString.call(value) : 'Invalid Date')
    }
    if (types.isRegExp(value)) return append(RegExp.prototype.toString.call(value))
    if (Buffer.isBuffer(value)) return append('[Buffer(' + value.byteLength + ')]')
    if (ArrayBuffer.isView(value)) return append('[TypedArray(' + value.byteLength + ')]')
    if (types.isArrayBuffer(value)) return append('[ArrayBuffer(' + value.byteLength + ')]')
    const array = Array.isArray(value)
    if (depth <= 0) return append(array ? '[Array]' : '[Object]')
    seen.add(value)
    append(array ? '[' : '{ ')
    const keys = array ? undefined : Object.keys(value)
    const length = array ? value.length : keys!.length
    const limit = Math.min(length, array ? 20 : 30)
    for (let i = 0; i < limit && left > 0; i++) {
      if (i) append(', ')
      const key = keys?.[i] ?? i
      if (typeof key === 'string') append(key + ': ')
      if (!left) break
      if (secretField(array && i ? ownData(value, i - 1) : key)) { append(hidden); continue }
      const desc = Object.getOwnPropertyDescriptor(value, key)
      if (!desc) append('<empty>')
      else if (!('value' in desc)) append('[Getter]')
      else describe(desc.value, depth - 1)
    }
    if (length > limit) append(', ...')
    append(array ? ']' : ' }')
    seen.delete(value)
  }

  let index = 0
  const format = parts[0]
  if (typeof format === 'string') {
    index++
    let pos = 0
    for (const match of format.slice(0, maxInput).matchAll(/%%|%[sdifjoOc]/gu)) {
      append(format.slice(pos, match.index))
      if (!left) return text
      const spec = match[0]
      pos = match.index + spec.length
      if (spec === '%%') { append('%'); continue }
      if (index === parts.length) { append(spec); continue }
      const arg = parts[index++]
      if (spec === '%c') continue
      if (spec === '%d' || spec === '%i' || spec === '%f') {
        if (typeof arg === 'bigint') append(String(arg))
        else if (typeof arg === 'number') append(String(spec === '%i' ? Math.trunc(arg) : arg))
        else if (typeof arg !== 'string') append('NaN')
        else if (arg.length > maxText) append(hidden)
        else append(String(spec === '%i' ? parseInt(arg, 10) : spec === '%f' ? parseFloat(arg) : Number(arg)))
      } else describe(arg, 2, spec === '%s')
    }
    append(format.slice(pos))
    if (format.length > maxInput) return text
  }
  while (index < parts.length && left > 0) {
    if (index) append(' ')
    describe(parts[index++], 2, true)
  }
  return text
}

/**
 * 监控台自己出的错，记在本机一个文件里，每天的日报会看。只留在本机；密码和密钥遮掉，家目录写成 ~。
 * 记的时候再出错就算了，不能因为记错误把应用弄坏。
 */
export class TroubleLog {
  private readonly rows: Trouble[]
  private saved = 0
  private dirty = false
  private closed = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly file: string, private readonly version: string, private readonly now = Date.now) {
    try {
      const rows: unknown = JSON.parse(readFileSync(file, 'utf8'))
      this.rows = Array.isArray(rows) ? rows.filter((one): one is Trouble => typeof one?.text === 'string' && typeof one.last === 'number') : []
    } catch { this.rows = [] }
  }

  add(where: Trouble['where'], ...parts: unknown[]) {
    try {
      const formatted = formatParts(parts).replace(privateKey, hidden).replace(authHeader, '$1' + hidden)
      const text = hideSecrets(formatted).replaceAll(homedir(), '~').slice(0, maxText)
      const at = this.now(), key = kind({ where, text }), known = this.rows.find(one => kind(one) === key)
      if (known) Object.assign(known, { last: at, count: known.count + 1, version: this.version })
      else this.rows.push({ where, text, first: at, last: at, count: 1, version: this.version })
      this.dirty = true
      // 新种类、退出中、或距上次写盘满一分钟时立刻写盘；否则到期补写一次。
      if (this.closed || !known || at - this.saved >= flushInterval) this.save(at)
      else this.schedule(at)
    } catch { /* 记不下来就不记。 */ }
  }

  save(at = this.now()) {
    if (!this.rows.length) {
      this.dirty = false
      this.clearTimer()
      return
    }
    try {
      this.rows.sort((a, b) => b.last - a.last).splice(maxKinds)
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file + '.tmp', JSON.stringify(this.rows, null, 1), { mode: 0o600 })
      renameSync(this.file + '.tmp', this.file)
      this.saved = at
      this.dirty = false
      this.clearTimer()
    } catch { /* 同上。 */ }
  }

  /** 应用退出时写完未写盘的变化并清掉补写计时器；此后不再新建计时器。 */
  close() {
    this.closed = true
    this.clearTimer()
    if (this.dirty) this.save()
  }

  private schedule(at: number) {
    if (this.closed || this.timer !== undefined) return
    const wait = Math.min(flushInterval, Math.max(0, flushInterval - (at - this.saved)))
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.dirty) this.save()
    }, wait)
  }

  private clearTimer() {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
