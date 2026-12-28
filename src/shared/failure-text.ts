/** 报错里能说明原因的几种说法，只写在这一处。总览、群聊、快捷回复和派活都从这里取。 */
export type FailureCause = 'timeout' | 'quota' | 'signed-out' | 'offline'

/** 写明是状态码的：跟在 http、status、返回这类词后面，或自己占着一行的开头。 */
const status = (code: number, reason: string) =>
  `(?:http(?:\\/[\\d.]+)?|(?:http[_-])?status(?:[ _-]?code)?(?: (?:is|was|of))?|code|api error|(?:rejected|failed|responded)(?: with)?|状态码|错误码|返回码?)["'\\s:：=(（_]*${code}|(?:(?<![^\\n])|(?:error|got|received|returned)[\\s:(]*)${code}(?=["')\\s]*(?:$|[\\n:：,，.;—-]|${reason}|error))`
/** 没写明是状态码的数字。行号、编号、金额和「429 个」这类数量不算。 */
const bareStatus = (code: number) =>
  `(?<!(?:\\b(?:lines?|ln|rows?|col(?:umn)?s?|port|pid|id|no|issue|page)|第|行号?|列|编号|端口)[\\s.:：=(]{0,3}|[#$¥￥]|\\d[,:]|\\.(?!code|status)\\w{1,6}[:(])${code}(?!\\s*(?:[%％:]\\d*|[个条行列次项处字词分秒毫页张份元天篇]|(?:ms|s|sec(?:ond)?s?|min(?:ute)?s?|h|hours?|days?|[kmg]i?b|bytes?|chars?|characters|files?|lines?|rows?|tests?|tokens?|items?|words?|times|passed|requests|commits?|errors)\\b))`

/** 半句话以内。英文冒号留着，「15:00」不能从中间断开。 */
const near = '[^，。；！？：,;!?\\n]{0,20}'
/** 快到、将要到、还没到上限，都不是已经用完。 */
const notYet = '(?=out|hit|reached|exceed|exhaust|used)(?<!\\b(?:almost|nearly|about to|close to|will|may|might|could|not|never|cannot|running|[a-z]+n[\'’]t|(?:if|before|when|until|once|unless|after) (?:you|we)(?:[\'’]ve| have)?)\\s{1,3}(?:be |have |yet )?)'
/** 「if your quota is exceeded」是假设。 */
const notIf = '(?<!\\b(?:if|when|once|until|before|unless) (?:(?:your|the|an?) )?(?:[\\w-]+ )?)'
/** 「如果……」是假设，写了「已」也一样。 */
const notIfZh = `(?<!(?:如果|一旦|假如|要是)${near})`
/** 预计、即将用完的不算。写了「已」的是已经用完；「即将停止运行：额度用完」里的即将说的是别的事。 */
const notYetZh = `(?=[额配])${notIfZh}(?:(?=..已)|(?<!(?:预计|避免|防止)${near}|(?:即将|将要|快要)[^，。；！？、：:,;!?\\s]{0,6}))`
/** 写着用了百分之几、还剩百分之几的是进度，百分之百是用完了。 */
const progress = '(?!\\s*(?!100(?:\\.0+)?\\s*[%％])\\d+(?:\\.\\d+)?\\s*[%％])'
const partly = '(?<!\\d(?<!(?<![\\d.])100(?:\\.0+)?) ?[%％] (?:of )?(?:your |the )?)'
/** 上下文、输出长度、磁盘这类上限不是额度。 */
const kind = '(?:(?!(?:context|tokens?|output|length|size|disk|storage) )[\\w\'’-]+ ){0,4}'
const span = '(?:(?:usage|rate|weekly|daily|monthly|session)|\\d+-hour)'
const spanZh = '(?:[你您]的|账号的?)?(?:本周|本月|今[日天]|当[日前]|每[周日月]|[周月日]|\\d+ ?小时)?的?'
const limitZh = '(?:使用|用量|额度|配额)(?:的)?上限'

/** 哪一步超时了。 */
const step = '(?:request|connection|connect|response|read|write|gateway|operation|turn|stream|idle|network|socket|handshake|session|api|i\\/o|https?|fetch|g?rpc|websocket|tls|proxy|server|headers|body)'

const phrases: Record<FailureCause, readonly string[]> = {
  timeout: [
    'timed[\\s_-]out', 'E(?:SOCKET)?TIMEDOUT', 'timeout_error', 'und_err_(?:connect|headers|body)_timeout', 'deadline[\\s_]exceeded', 'time-?out (?:of \\d+ ?m?s )?(?:exceeded|expired|error)',
    'due to (?:an? )?time-?out(?! (?:setting|config|value|option|param|limit))', 'time-?out (?:while |when )?waiting for', '(?:error|err|fail(?:ed)?)[:\\s]+time-?out(?=\\s*(?:$|[.,;:!)"\\n]))',
    `${step}(?: (?:call|to [^\\s]{1,80}(?: server)?))?[\\s_-]time[ -]?out(?=\\s*(?:$|[.,;:!)"'，。；：！）]|\\(|[-–—·|]\\s|(?:error|exceeded|after|at|while|when|during)\\b|\\d+ ?(?:m?s|sec(?:ond)?s?|min(?:ute)?s?)\\b))`,
    // 程序里连写的错误名，前面可能带着模块名。后面跟着数字的是设置。
    '(?:\\w+\\.){0,4}(?:connect(?:ion)?|read|write|pool|request|response|headers|body|socket|gateway)time-?out(?:error|exception)?(?=\\s*(?:$|[.,;!)"\'，。；：！）]|:(?!\\s*\\d)))',
    'client\\.timeout (?:exceeded|or context cancellation)',
    '(?:请求|连接|响应|读取|等待|会话|执行|运行|调用|网络|已经?)超时(?!时间|设|改|的|值|阈|参数|配置|上限)',
  ],
  quota: [
    'resource_exhausted', `${notYet}out of (?:credits|extra usage)`, 'insufficient[\\s_-]*(?:credits?|quota)', `${notIf}credit balance (?:is )?too low`,
    `${notYet}(?:hit|reached) your ${kind}(?:limits?|quota)`, `${notYet}reached the (?:[\\w-]+ )?(?:usage|rate|weekly|daily|monthly|session|\\d+-hour) limits?`,
    `${notYet}(?:exceed(?:s|ed)?|exhausted) (?:your|the|its) ${kind}quota`, `${notYet}exhausted your ${kind}(?:capacity|credits?|usage|limits?)`,
    `${notYet}used (?:up (?:all (?:of )?)?|all (?:of )?|(?:up )?100(?:\\.0+)? ?[%％] of )(?:your|the) ${kind}(?:limits?|quota|credits?|allowance)`,
    `${notIf}(?<!\\b(?:disk|storage) )quota(?:[\\s_-]*| (?:has|have) been | (?:is|was) )(?:reached|exceeded|exhausted|used up)${progress}`,
    `${partly}${notIf}${span}[\\s_-]limits?(?:(?:[\\s_-]*| (?:has|have) been | (?:is|was|were) )(?:reached|exceeded|exhausted|error)${progress}| (?:is |was )?100(?:\\.0+)? ?[%％] (?:used|reached))`,
    `${notYet}exceed(?:s|ed)?\\b[^.\\n]{0,60}\\b(?:usage|rate) limits?`, 'too many requests', status(429, 'too many'),
    `${notYetZh}(?:额度|配额)(?:已经?|都)*(?:用完|用尽|用光|耗尽)(?!之?前|以前)`, `${notYetZh}(?:额度|配额)(?:已经?|都)?不足(?!\\s*(?:百分之|\\d+(?:\\.\\d+)?\\s*(?:[%％成元次]|小时(?!后))))`,
    `(?=已)${notIfZh}已经?(?:达到?|到达?|触及|超出|超过)了?${spanZh}${limitZh}`, `(?=额度|配额|用量)${notIfZh}(?:额度|配额|用量)已经?(?:达到?|到达?|触及|超出|超过)了?(?:使用)?上限`,
    `(?=已)${notIfZh}已经?(?:用完|用尽|用光|耗尽|超出)了?(?:全部|所有)?${spanZh}(?:使用)?(?:额度|配额)(?!之?前|以前)`,
  ],
  'signed-out': [
    'unauthenticated', 'unauthori[sz]ed', '(?:not|no longer) (?:logged|signed) in(?:to)?', '(?:signed|logged) out', 'login (?:is )?required', '(?:please|must|need to) (?:log|sign) in',
    // 只认三家自己的登录命令，别的工具要登录跟这一家的账号无关。
    'run [`\'"“‘]?(?:\\/|(?:codex|claude|agy|antigravity) (?:auth )?\\/?)login',
    'authentication[\\s_-]*(?:failed|required|invalid|expired|error(?! (?!occurred|from|please)\\w))', 'failed to authenticate', 'invalid (?:x-)?api[ _-]key', '(?:token|session|credentials?|login) (?:has |have )?expired',
    status(401, 'unauth'), '(?:未|没有?)登录(?!页|框|按钮|接口|功能|的|时|提示|拦截|跳转|弹窗)', '(?:请先?|需要(?:重新)?|请?重新)登录(?!页|框|按钮|接口|功能)', '登录已?(?:过期|失效)',
  ],
  offline: [
    'econnreset', 'econnrefused', 'enotfound', 'eai_again', 'ehostunreach', 'enetunreach', 'fetch failed', 'network error', 'socket hang up', 'connection (?:reset|refused|closed|failed|lost|dropped)(?: mid-response)?', '网络错误',
    // 电脑休眠或中途掉线，和断网归为一类。
    '(?:your )?computer went to sleep mid-response',
    // Claude Code 自己连不上服务时的几种写法，后一种是服务不认这台电脑现在的网络。
    'unable to connect to api', 'connection error(?=\\s*(?:$|[.\\n]))', 'network this request came from isn[\'’]t allowed',
  ],
}

/** 单独一个数字只在整段都是报错时才认；回复里提到 429 多半是在说改了什么。 */
const bare: Partial<Record<FailureCause, string>> = { quota: bareStatus(429), 'signed-out': bareStatus(401) }

/** 前后连着路径、文件名或别的单词的不算，例如 src/login.tsx、rate-limit.ts。lead 是前面必须先有的写法。 */
export const failureText = (cause: FailureCause, lead = '') =>
  new RegExp(`${lead}(?<![\\w/.-])(?:${[...phrases[cause], ...!lead && bare[cause] ? [bare[cause]] : []].join('|')})(?![\\w/-]|\\.\\w)`, 'iu')

/** 一轮没做完就停下的原因。超时和断网面向用户统一归为网络断了。 */
export type StoppedReason = 'quota' | 'signed-out' | 'offline' | 'error'

export interface StoppedInfo {
  readonly reason: StoppedReason
  readonly resetsAt?: number
}

export const STOPPED_RESET_NOTICE_BODY = '额度恢复了，可以接着做'

const QUOTA_RESET_RE = /\bresets\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\s*\(([^()\r\n]{1,64})\)/iu
const IANA_TIMEZONE_RE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/u

function zonedParts(ms: number, formatter: Intl.DateTimeFormat) {
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type === 'year') year = Number(part.value)
    else if (part.type === 'month') month = Number(part.value)
    else if (part.type === 'day') day = Number(part.value)
    else if (part.type === 'hour') hour = Number(part.value) % 24
    else if (part.type === 'minute') minute = Number(part.value)
    else if (part.type === 'second') second = Number(part.value)
  }
  return { year, month, day, hour, minute, second }
}

function matchesWallClock(
  ms: number, year: number, month: number, day: number, hour: number, minute: number, formatter: Intl.DateTimeFormat,
): boolean {
  const check = zonedParts(ms, formatter)
  return check.year === year && check.month === month && check.day === day
    && check.hour === hour && check.minute === minute && check.second === 0
}

function wallTimeToUtc(
  year: number, month: number, day: number, hour: number, minute: number, formatter: Intl.DateTimeFormat, after: number,
): number | undefined {
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = targetWallMs
  for (let i = 0; i < 4; i++) {
    const p = zonedParts(guess, formatter)
    const actualWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0)
    const diff = targetWallMs - actualWallMs
    if (diff === 0) break
    guess += diff
  }
  if (!matchesWallClock(guess, year, month, day, hour, minute, formatter)) return undefined
  // 处理夏令时回拨导致同一钟面时刻出现两次的情况，优先取晚于报错的最早一次。
  const candidates = [guess - 3_600_000, guess, guess + 3_600_000]
    .filter(ms => ms > after && matchesWallClock(ms, year, month, day, hour, minute, formatter))
  return candidates[0]
}

/** 从额度报错原文解析恢复时间，按写明的时区算出报错之后最近的那个时刻；读不准就返回 undefined。 */
export function parseQuotaResetAt(text: string, errorAt: number): number | undefined {
  if (!Number.isFinite(errorAt) || errorAt <= 0) return undefined
  const match = QUOTA_RESET_RE.exec(text)
  if (!match) return undefined
  const rawHour = Number(match[1])
  const minute = match[2] !== undefined ? Number(match[2]) : 0
  const meridiem = match[3]!.toLowerCase()
  const tz = match[4]!.trim()
  if (tz !== 'UTC' && !IANA_TIMEZONE_RE.test(tz)) return undefined
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
  } catch {
    return undefined
  }
  const hour = meridiem === 'am' ? (rawHour === 12 ? 0 : rawHour) : (rawHour === 12 ? 12 : rawHour + 12)
  const base = zonedParts(errorAt, formatter)
  for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
    const dayDate = new Date(Date.UTC(base.year, base.month - 1, base.day + dayOffset))
    const candidate = wallTimeToUtc(
      dayDate.getUTCFullYear(), dayDate.getUTCMonth() + 1, dayDate.getUTCDate(),
      hour, minute, formatter, errorAt,
    )
    if (candidate !== undefined) return candidate
  }
  return undefined
}

/** 格式化为本机 24 小时制时钟（如 21:50）。 */
export function formatLocalClock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 停下原因的中文说明，供通知和待处理卡片共用。 */
export function stoppedReasonText(stopped: StoppedInfo): string {
  if (stopped.reason === 'quota') {
    return stopped.resetsAt !== undefined ? `额度用完，${formatLocalClock(stopped.resetsAt)} 恢复` : '额度用完'
  }
  if (stopped.reason === 'signed-out') return '需要重新登录'
  if (stopped.reason === 'offline') return '网络断了'
  return '服务出错'
}

/** 停下通知正文。 */
export function stoppedNoticeBody(stopped: StoppedInfo): string {
  return `没做完，停下了：${stoppedReasonText(stopped)}`
}

/** 停下续跑核对用的稳定摘要内容，主进程和界面必须一致。 */
export function stoppedDecisionText(stopped: StoppedInfo): string {
  return stopped.resetsAt !== undefined ? `stopped:${stopped.reason}:${stopped.resetsAt}` : `stopped:${stopped.reason}`
}
