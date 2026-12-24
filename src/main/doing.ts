import { basename } from 'node:path'
import { hasExplainCredential } from './explain-sensitive.ts'

export const received = '收到了，正在想', thinking = '正在想'

const LIMIT = 120
/** 命令太长就不细查，直接按工具说。 */
const LONG_COMMAND = 20_000
const long = String.raw`[a-z\d+/_-]`
/** 字母数字混在一起的一长串，或者中间没有断开的一长串，多半是密钥或编号。 */
const scrambled = new RegExp(`(?=${long}*\\d)(?=${long}*[a-z])${long}{32,}|[a-z\\d]{32,}`, 'iu')

const quotes = '"\'`“”‘’「」『』《》'
const segment = String.raw`[^\s\\/${quotes}，。；：、？！（）()<>]`
/** 主目录、环境变量和盘符，后面跟着的就是完整路径。 */
const home = String.raw`(?:~(?:[a-z][\w.-]*)?|\$\w+|\$\{\w+\}|[a-z]:)`
/** 引号里的路径可以带空格，到引号为止。 */
const quotedPath = new RegExp(String.raw`[${quotes}]((?:${home}[\\/]|[\\/][^${quotes}]*[\\/])[^${quotes}]*)[${quotes}]`, 'giu')
/** 第一段是中文时，前面不能是字，免得把「前端/后端/测试」这类写法当成路径。 */
const fullPath = new RegExp([
  String.raw`(?<![\w$\\/.~-])${home}(?:[\\/]${segment}*)+`,
  String.raw`(?<![\w\\])\\\\${segment}+(?:\\${segment}*)+`,
  String.raw`(?<![\w/.~-])\/[\w.-]+(?:\/${segment}*)+`,
  String.raw`(?<![\p{L}\p{N}_/.~\-」』》”’）)])\/${segment}+(?:\/${segment}*)+`,
].join('|'), 'giu')
/** 路径后面空一格又接着几个字和斜杠，可能是文件夹名里有空格。 */
const goesOn = new RegExp(String.raw`^(?: +${segment}+){1,4}[\\/]`, 'u')

const flat = (text: string) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim()
const last = (path: string) => path.split(/[\\/]+/u).filter(Boolean).at(-1) ?? ''

/** 完整路径只留最后一级。没加引号又分不清到哪为止的，整句不用。 */
function shorten(text: string): string | undefined {
  let unsure = false
  const line = text.replace(/file:\/\//giu, '').replace(quotedPath, (_, path: string) => last(path)).replace(fullPath, (path: string, at: number, whole: string) => {
    const name = last(path)
    if (!/\.[a-z\d]{1,8}$/iu.test(name) && goesOn.test(whole.slice(at + path.length))) unsure = true
    return name
  })
  return unsure ? undefined : line
}

const word = String.raw`[a-z\d!@#$%^&*_+~][\x21-\x7e]{2,}`
const named = String.raw`(?:密码|口令|密钥|私钥|令牌|授权码|访问码|验证码|(?<![a-z\d])(?:password|passwd|passphrase|(?:api|access|private|secret)[ _-]?key)(?![a-z\d_]))`
const between = String.raw`(?:[\s:：=（(就是为叫用的改换设填写成输入到]|\bis\b|\bto\b)*`
/** explain-sensitive 认不出的命令写法：密码跟在短参数后面。 */
const flags = [
  // curl -u 名字:密码。用户编号、网址和 date -u +%H:%M 不算。
  /(?<![\w-])(?:-[a-z]*u|--(?:proxy-)?user)(?:\s+|=)?["']?(?!\d+:\d+(?!\S)|[a-z][a-z\d+.-]*:\/\/)[^\s"':)+][^\s"':]*:[^\s"']/iu,
  /(?<![\w-])(?:(?:mysql|mariadb)[\w-]*|mongo\w*|sshpass|7za?|login)\s(?:.{0,2000}?\s)?-p\s*["']?[^\s"'-]/u,
  /(?<![\w-])(?:redis-cli\s(?:.{0,2000}?\s)?-a|(?:un)?zip\s(?:.{0,2000}?\s)?-P)\s*["']?[^\s"'-]/u,
  /(?<![\w-])-p["']?(?=\S*[a-z])(?=\S*\d)(?!\d+:\d+)\S{4,}/u,
]
/** 平常说话带出来的密码，宁可多认。命令里搜「密码」这类词很常见，不拿它查命令。 */
const spoken = [
  /(?:密码|口令|密钥|私钥|令牌|授权码|访问码|验证码)\s*(?:就?是|为|叫|[:：=])\s*(?![否不空错对什怎哪何谁])\S/u,
  new RegExp(String.raw`(?<!["'${'`'}])${named}${between}["'${'`'}“‘「『《]\s*[^\s${quotes}]|${named}${between}${word}`, 'iu'),
  new RegExp(String.raw`(?<![a-z\d])(?:token|secret|key|pwd)(?![a-z\d_])(?:\s*(?:是|为|叫)\s*["'${'`'}“‘「『]?${word}|${between}["'${'`'}“‘「『]?(?=[\x21-\x7e]*[\d!@#$%^&*+~])${word})`, 'iu'),
  new RegExp(String.raw`(?=[\x21-\x7e]*\d)${word}["'${'`'}”’」』]?\s*[当作做是](?:成|为)?[\p{Script=Han}]{0,4}(?:密码|口令|密钥)`, 'iu'),
]
const secretive = (text: string) => hasExplainCredential(text) || flags.some(pattern => pattern.test(text))

function includes(text: string, words: string) {
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1))
    if (!/[\w-]/u.test(text[at - 1] ?? '') && !/[\w-]/u.test(text[at + words.length] ?? '')) return true
  return false
}

/** 说明里照抄了命令：整行、用符号隔开的一整段，连着三个词一样，或者带出字母数字混写、像密码的词。引号和大小写不算差别。 */
function copies(text: string, command: string) {
  if ((text.match(/[\x21-\x7e]{6,}/gu) ?? []).some(item => /[a-z]/iu.test(item) && /\d/u.test(item) && !/[./]/u.test(item) && command.includes(item))) return true
  const plain = (value: string) => flat(value.replace(/["'`]/gu, '')).toLowerCase()
  const said = plain(text), lines = command.split('\n').map(plain)
  if (lines.some(line => line && includes(said, line))) return true
  return [...lines, ...command.split(/[;|&\n]+/u).map(plain)].some(part => {
    const words = part.split(' ')
    return words.length === 2 ? includes(said, part) : words.slice(2).some((_, i) => includes(said, words.slice(i, i + 3).join(' ')))
  })
}

/** 那行字给总指挥看，不能带命令原文、完整路径和像密钥的内容。命令里带着密钥，或者拿不准时，整句不用。 */
export function plainLine(raw: string, command?: unknown): string | undefined {
  const text = flat(raw.slice(0, 2_000).replace(/\\(?= )/gu, ''))
  if (!text || secretive(text) || spoken.some(pattern => pattern.test(text))) return
  if (typeof command === 'string') {
    if (command.length > LONG_COMMAND) return
    const whole = command.replace(/\\\r?\n/gu, ' ')
    if (secretive(whole) || copies(text, whole)) return
  }
  const line = shorten(text)?.replace(/`\s*[\w./~$-]+\s[^`]*`/gu, '命令').trim()
  return !line || scrambled.test(line) ? undefined : line.slice(0, LIMIT)
}

const reads = ['Read', 'NotebookRead'], edits = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']
const others: Record<string, string> = { Grep: '正在找', Glob: '正在找', LS: '正在找', Bash: '正在跑命令', WebFetch: '正在查网页', WebSearch: '正在查网页', Agent: '交给子助手在做', Task: '交给子助手在做' }

/** 这一步在做什么：写了说明就用说明，没写就按工具说一句。 */
export function toolLine(tool: unknown, input: Record<string, unknown> | undefined): string {
  const said = typeof input?.description === 'string' ? plainLine(input.description, input.command) : undefined
  if (said) return said
  const name = String(tool), verb = reads.includes(name) ? '正在看' : edits.includes(name) ? '正在改' : undefined
  if (!verb) return Object.hasOwn(others, name) ? others[name]! : '正在处理'
  const path = input?.file_path ?? input?.notebook_path
  const file = typeof path === 'string' ? plainLine(basename(path)) : undefined
  return verb + (file ? ' ' + file : '文件')
}

/** 「正在看 某文件」这类由监控台写的话，总看板可以原样显示。 */
export const ownLine = (text: string) => /^正在[看改] [^/]+$/u.test(text)
