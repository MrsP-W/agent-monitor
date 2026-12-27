function hasExplainBusinessTerm(value: string, sensitiveWords: readonly string[]): boolean {
  const lower = value.toLowerCase()
  return sensitiveWords.some(word => lower.includes(word.toLowerCase()))
}

const credential = /(?<![a-z\d])(?:(?:sk-|gh[pousr]_|github_pat_|xox[abpr]-|AKIA)[\w.-]*|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[\w.-]{16,}|LTAI[a-z\d]{12,}|AKID[a-z\d]{16,}|[rs]k_(?:live|test)_[a-z\d]{12,}|ya29\.[\w.-]{10,})|\bBearer\b(?:[ \t]+[a-z\d._~+/=-]+)?|-----BEGIN (?:[A-Z\d]+ )*KEY(?: BLOCK)?-----|(?<![a-z\d+/=])(?:[a-z\d+/=]+(?:\\[rn]|\s){1,4})?-----END (?:[A-Z\d]+ )*KEY(?: BLOCK)?-----/iu
/** 请求里带的登录凭据：Cookie: 名=值，后面几项一起遮。 */
const cookie = /(?<![\w-])(?:set-)?cookie(?:\\?["'])?\s*:\s*(?:\\?["'])?[^\s=;"'\\]+=[^\r\n"'\\]*/iu
// 日志可能是 JSON，或嵌在另一层 JSON 字符串里。
const quote = String.raw`(?:\\?["'])?`
// 只从首个前缀段扫描整串；下划线后也能直接匹配键，长环境变量名只扫描一次。
const englishKey = String.raw`(?<![a-z\d])(?:(?<![a-z\d]_)(?:[a-z\d]+_)*)?`
// 接受日志中被截断的引号值；裸值不能从引号或转义引号开始，以免把空引号当作内容。
const quotedValue = [
  String.raw`"(?:[^"\\]|\\(?:[\s\S]|$))+"?`,
  String.raw`'(?:[^'\\]|\\(?:[\s\S]|$))+'?`,
  String.raw`\\"(?:[^\\]|\\\\(?:\\\\|\\")?|\\(?![\\"]))+(?:\\")?`,
  String.raw`\\'(?:[^\\]|\\\\(?:\\\\|\\')?|\\(?![\\']))+(?:\\')?`,
].join('|')
const bareStart = String.raw`(?!\\?["'])[^\s"',;，；}\]]`
// 先识别有赋值符的字段、有值的长参数，或指定客户端直接带密码的短参数，再统一核对键名。
const identifier = String.raw`[\p{L}\p{N}_][\p{L}\p{N}_.-]*`
const keyBoundary = String.raw`(?<![\w.-])`
// 赋值后可换行接引号；空的环境变量或 HTTP 头在行末结束。
const fieldSpace = String.raw`[ \t]*(?:\r?\n\s*(?=\\?["']))?`
// 同一个短参数在别的命令里不是密码，所以连命令一起认；命令和它之间最多隔 12 个词。
const between = String.raw`(?:[ \t]+[^\s|;&]+){0,12}?[ \t]+`
const mysql = '(?:mysql|mysqldump|mysqladmin|mariadb)'
const passwordFlags = [
  // mysql 的 -p 隔一格写的多半是库名，只有紧跟在命令后面才按密码算。
  String.raw`${mysql}[ \t]+-p[ \t]+`, String.raw`${mysql}${between}-p(?=\S)`,
  String.raw`sshpass[ \t]+-p[ \t]*`,
  String.raw`(?:docker|podman|nerdctl|buildah|skopeo|helm[ \t]+registry)[ \t]+login${between}-p[ \t]*`,
  String.raw`ncftp(?:put|get|ls|batch)?${between}-p[ \t]*`,
  String.raw`redis-cli${between}-a[ \t]+`,
  String.raw`(?:zip|unzip)${between}-P[ \t]*`,
  String.raw`(?:7z[az]?|rar|unrar)${between}-h?p(?=\S)`,
  String.raw`openssl${between}-pass(?:in|out)?[ \t]+pass:`,
  String.raw`lftp${between}-u[ \t]*(?=\\?["']?[^\s"',]+,)`,
  // curl 的 -u 名:密码，和带着登录信息的 -b 名=值。
  String.raw`curl[ \t](?:[^\r\n]{0,400}?[ \t])?(?:(?:-[a-zA-Z]*u|--user)(?:[ \t]+|=)?(?=\\?["']?[^\s"':=]+:)|(?:-b|--cookie)(?:[ \t]+|=)?(?=\\?["']?[^\s"'=]+=))`,
]
const fieldPrefix = new RegExp([
  String.raw`(?<short>${keyBoundary}(?:${passwordFlags.join('|')})(?=\S))`,
  String.raw`${keyBoundary}--(?<option>${identifier})(?:[ \t]*=(?:[ \t]+(?!\s|--))?|\s+)`,
  String.raw`(?:\\?["'](?<label>[\p{L}\p{N}_. \t-]+)\\?["']|(?<![\p{L}\p{N}_.-])(?<field>${identifier}))\s*[:=：]${fieldSpace}`,
].join('|'), 'gu')

function isCredentialKey(name: string) {
  // 「凭证号」「凭证类型」这类是记账凭证，不是登录凭证。
  if (/password|passwd|pwd|secret|token|credential|口令|密码|密钥|私钥|令牌|授权码|访问码|凭据|凭证(?![号编类日摘])/iu.test(name)) return true
  // 「SMTP_PASS」「dbPass」是密码，测试结果里的 pass: 12 不是；大写的 SESSION 是登录信息，别处的 session 只是对话编号。
  if (/^[A-Z][A-Z\d_]*_PASS(?:_|$)|^(?:PHPSESSID|J?SESSION(?:_?ID)?)$/u.test(name)) return true
  // 按驼峰和缩写边界识别独立词段，保留已有的连写键名及 hotkey。
  const words = name.replace(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, '_')
  return /(?:^|[^a-z])(?:(?:api|private|access|hot)?key|auth(?:orization)?|(?:db|database|smtp|imap|mail|email|mysql|pg|postgres|redis|mongo|s?ftp|ssh|proxy|ldap|admin|root|user|login)[^a-z]pass)(?:$|[^a-z])/iu.test(words)
}

function valuePattern(bare: string) {
  return new RegExp(String.raw`(?:${quotedValue}|(?:basic|bearer)[ \t]+[a-z\d._~+/=-]+|${bare})`, 'iyu')
}
// 查询串中下一项的值也可能带引号或认证方案，交给同一套字段解析。
const fieldValue = valuePattern(String.raw`${bareStart}(?:[^\s"',;，；}\]&]|&(?![\w.-]+[:=]))*`)
const argumentValue = valuePattern(String.raw`(?!\\?["'])(?:\\[^\r\n]|[^\s"'\\;&|<>])+`)

/** 判敏和遮挡共用同一组非空凭据范围。 */
export function* credentialRanges(text: string) {
  let covered = 0
  for (const match of text.matchAll(fieldPrefix)) {
    const start = match.index + match[0].length
    if (start < covered) continue
    const {short, option, label, field} = match.groups!
    if (!short && !isCredentialKey(option ?? label ?? field!)) continue
    const pattern = short || option ? argumentValue : fieldValue
    pattern.lastIndex = start
    if (pattern.test(text)) {
      covered = pattern.lastIndex
      yield {start: match.index, value: start, end: covered}
    }
  }
}

const personal = new RegExp(String.raw`(?:${englishKey}(?:full[ _-]?name|customer[ _-]?name|real[ _-]?name|receiver|recipient|contact[ _-]?name|phone|mobile|tel|address|shipping[ _-]?address|billing[ _-]?address|id[ _-]?card)|姓名|收件人|联系人|收件地址|住址|联系电话|地址|手机号|身份证号)${quote}\s*[:=：]\s*(?:${quotedValue}|${bareStart}[^\r\n,，;；}\]]*)`, 'iu')
const userinfo = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s\/:?#@]*:[^\s\/?#@]*@/iu
const email = /(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_.%+-]+@(?:(?:[\p{L}\p{N}_-]+\.)+(?=[\p{L}\p{N}-]*\p{L})[\p{L}\p{N}-]+(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}_-])|\[(?:IPv6:)?[a-f\d:.]+\])/iu
const mainlandMobile = /(?<!\d)(?:(?:\+?86|0086)[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/u
const hostLabel = String.raw`(?:[a-z\d_-]+|(?<![\p{L}\p{N}_.-])[\p{L}\p{N}_-]+)`
const privateHostname = new RegExp(String.raw`(?<![a-z\d_.-])(?:[\w-]+\.)*(?:localhost|home\.arpa|${hostLabel}\.(?:local|internal|corp|lan|intranet|localdomain))(?![a-z\d_-]|\.[a-z\d_-])`, 'iu')
/** 不用看前后文就认得出的登录凭据。 */
export const credentialValues = [credential, cookie, userinfo]
const valuePatterns = [credential, cookie, userinfo, privateHostname, email]
const patterns = [personal, ...valuePatterns]

function privateV4(a: number, b: number) {
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
}

const ipTokens = /[\w.:-]+(?:%[\w.-]+)?/gu
function ipv6(token: string) {
  if (!token.includes(':')) return
  const suffix = token.endsWith(':') && !token.endsWith('::') ? ':' : ''
  if (suffix) token = token.slice(0, -1)
  const literal = token.split('%', 1)[0]!.replace(/\.$/u, '')
  // IPv6 最长 45 字符。只从分段边界尝试，保留 bind、ipv6 等字段名。
  let start = literal.length > 45 ? literal.indexOf(':', literal.length - 46) + 1 : 0
  if (literal.length - start > 45) return
  while (start < literal.length) {
    const candidate = literal.slice(start)
    if (!candidate.includes(':')) return
    const parsed = URL.parse('http://[' + candidate + ']/')
    if (parsed) return { address: parsed.hostname.slice(1, -1), start, suffix }
    start = literal.indexOf(':', start) + 1
  }
}

const urlAuthority = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s/?#<>"']+/giu
const shortLoopback = /(?<![a-z\d_.-])127\.\d{1,8}(?![a-z\d_.-])/giu
function localV4Url(authority: string) {
  const host = URL.parse('http://' + authority.slice(authority.indexOf('://') + 3))?.hostname
  if (!host || !/^\d+(?:\.\d+){3}$/u.test(host)) return false
  const [a, b] = host.split('.').map(Number)
  return host === '0.0.0.0' || privateV4(a!, b!)
}

function internalIp(value: string) {
  for (const [authority] of value.matchAll(urlAuthority)) if (localV4Url(authority)) return true
  for (const [host] of value.matchAll(shortLoopback)) if (localV4Url('http://' + host)) return true
  for (const [ip] of value.matchAll(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/gu)) {
    const octets = ip.split('.').map(Number)
    if (octets.every(n => n <= 255) && (privateV4(octets[0]!, octets[1]!) || octets.every(n => n === 0))) return true
  }
  for (const [token] of value.matchAll(ipTokens)) {
    const ip = ipv6(token)?.address
    if (!ip) continue
    if (ip === '::' || ip === '::1' || /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/u.test(ip)) return true
    const mapped = /^::ffff:([\da-f]{1,4}):[\da-f]{1,4}$/u.exec(ip)
    if (mapped) {
      const high = parseInt(mapped[1]!, 16)
      if (ip === '::ffff:0:0' || privateV4(high >> 8, high & 255)) return true
    }
  }
  return false
}

// 接受 URL.hostname 规范化后的主机名，包含 IPv4 映射的 IPv6 地址。
export function localHostname(host: string) {
  if (/^(?:.*\.)?localhost\.*$/iu.test(host)) return true
  return /^(?:\d+(?:\.\d+){3}|\[[\da-f:]+\])$/iu.test(host) && internalIp(host)
}

export function redactExplainText(text: string): string {
  const hidden = '[已隐藏]'
  const mask = (value: string, rules: readonly RegExp[]) => rules.reduce((result, rule) =>
    result.replace(new RegExp(rule.source, rule.flags + 'g'), hidden), value)
  // 先遮掉引号值，再遮 URL 查询串，避免查询串中的键名先消失而留下跨行的值。
  let fields = '', after = 0
  for (const {start, end} of credentialRanges(text)) {
    fields += text.slice(after, start) + hidden
    after = end
  }
  text = mask(fields + text.slice(after), [personal]).replace(/((?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s?#<>"']*\?)[^\s#<>"']*/giu, '$1' + hidden)
  text = text.replace(urlAuthority, authority => localV4Url(authority) ? hidden : authority)
    .replace(shortLoopback, host => localV4Url('http://' + host) ? hidden : host)
  let masked = '', end = 0
  for (const match of jwtTokens(text)) {
    masked += text.slice(end, match.index) + hidden
    end = match.index + match[0].length
  }
  return mask(masked + text.slice(end), valuePatterns)
    .replace(/\/Users\/[^/\s"'<>]+/gu, '~')
    .replace(ipTokens, token => {
      const found = ipv6(token)
      return found ? token.slice(0, found.start) + hidden + found.suffix : token
    })
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/gu, hidden)
    .replace(/[a-z\d+/_-]{30,}={0,2}/giu, token => token.length >= 32 ? hidden : token)
    .replace(/(?<!\d)(?:\+?\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]?\d{3,4}[ .-]?\d{3,4}(?!\d)/gu, hidden)
}

export function* jwtTokens(value: string) {
  const jwt = /(?<![\w-])([\w-]+)\.[\w-]+\.[\w-]+(?![\w-])/gu
  for (let match = jwt.exec(value); match; match = jwt.exec(value)) {
    try {
      const header = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8'))
      if (header !== null && typeof header === 'object' && Object.hasOwn(header, 'alg')) {
        yield match
        continue
      }
    } catch { /* 普通版本号和文件名也可能有多个点分字段。 */ }
    // 下一段仍可能是真正的 JWT 起点，例如日志标签后直接接令牌。
    jwt.lastIndex = match.index + match[1]!.length
  }
}

const idWeights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
function hasIdentityNumber(value: string) {
  for (const [id] of value.matchAll(/(?<!\d)\d{17}[\dX](?!\d)/giu)) {
    const sum = idWeights.reduce((total, weight, index) => total + Number(id[index]) * weight, 0)
    if ('10X98765432'[sum % 11] === id[17]!.toUpperCase()) return true
  }
  return false
}

function passesLuhn(digits: string) {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    const n = Number(digits[i]) * (double ? 2 : 1)
    sum += n > 9 ? n - 9 : n
    double = !double
  }
  return sum % 10 === 0
}

function hasBankCard(value: string) {
  // 空格或连字符可以是卡号分组，也可以隔开下一个数字。只在完整数字组的末尾验算。
  for (const match of value.matchAll(/(?<!\d)(?=(\d(?:[ -]?\d){12,18})(?!\d))/gu)) {
    let digits = ''
    for (const group of match[1]!.split(/[ -]/u)) {
      digits += group
      if (digits.length >= 13 && passesLuhn(digits)) return true
    }
  }
  return false
}

// 检查记录里可遮挡一般隐私，但含凭据时整条证据都不能用。
export function hasExplainCredential(value: string): boolean {
  return credential.test(value) || cookie.test(value) || userinfo.test(value) || !credentialRanges(value).next().done || !jwtTokens(value).next().done
}

export function isExplainSensitive(value: string, sensitiveWords: readonly string[]): boolean {
  return hasExplainBusinessTerm(value, sensitiveWords) || !credentialRanges(value).next().done || patterns.some(pattern => pattern.test(value)) ||
    mainlandMobile.test(value) || internalIp(value) || !jwtTokens(value).next().done || hasIdentityNumber(value) || hasBankCard(value)
}
