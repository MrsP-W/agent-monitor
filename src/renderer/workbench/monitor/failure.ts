import { failureText, parseQuotaResetAt, type FailureCause, type StoppedInfo, type StoppedReason } from '../../../shared/failure-text.ts'
import { safeToolText } from './tool-text.ts'

export type FailureLabel = '会话超时' | '额度不足' | '需要登录' | '会话错误'
/** 一轮以报错结束时，日志里能说明原因的几处。回复不是报错，只有整段就是一句报错时才用来判断。 */
export type FailureEvidence = { codes?: readonly unknown[]; errors?: readonly unknown[]; reply?: string }

/**
 * 只认把原因说明白的写法，光提到登录、额度、超时几个字不算：认错了，使用者会白白去重新登录或干等。
 * 句子里的说法和群聊、派活共用 shared/failure-text.ts；whole 是整段只有一个状态或错误代码，只有这里会单独读到。
 */
const CAUSES: readonly { label: FailureLabel; cause: FailureCause; whole: RegExp }[] = [
  { label: '会话超时', cause: 'timeout', whole: /^(?:[\w-]*(?:time[_-]?out|timed[_-]?out)(?:[_-]?error)?|超时[。.！!]?)$/iu },
  { label: '额度不足', cause: 'quota', whole: /^(?:429|(?:usage|rate)[_ -]limit(?!.*(?:warn|approach|remain|near|almost|close))(?:[_ -]\w+)*)$/iu },
  { label: '需要登录', cause: 'signed-out', whole: /^401$/u },
]
const inError = CAUSES.map(({ cause }) => failureText(cause))
const REPLY_LEAD = '^(?:(?:api )?error[:\\s]+)?(?:(?:you(?:[\'’]ve| have| are)?|your|(?:the )?request|individual|oauth|claude ai|please|(?:the )?operation was aborted)\\s+)?'
const inReply = CAUSES.map(({ cause }) => failureText(cause, REPLY_LEAD))
const offlineError = failureText('offline')
const offlineReply = failureText('offline', REPLY_LEAD)

/** 报错里的全部文字。整段是 JSON 的拆开取里面的内容。 */
function texts(value: unknown, depth = 0): string[] {
  if (typeof value === 'number') return [String(value)]
  if (depth > 6 || value === null || value === undefined) return []
  if (typeof value === 'object') return Object.values(value).flatMap(item => texts(item, depth + 1))
  if (typeof value !== 'string' || !value.trim()) return []
  if (/^\s*[[{]/u.test(value)) try { return texts(JSON.parse(value), depth + 1) } catch { /* 不是完整的 JSON，照原文看。 */ }
  return [value.trim()]
}

const RAW_LENGTH = 120

/** 归类和给人看的原文。认得出原因时不带原文，认不出时带上报错的第一句，密钥去掉。 */
export function describeFailure(
  { codes = [], errors = [], reply = '' }: FailureEvidence,
  at?: number,
): { label: FailureLabel; raw?: string; stopped: StoppedInfo } {
  const found = texts(errors), all = [...texts(codes), ...found], said = reply.trim()
  const known = CAUSES.find((cause, index) => all.some(text => cause.whole.test(text) || inError[index]!.test(text))
    || (!said.includes('\n') && inReply[index]!.test(said)))
  if (known) {
    const reason: StoppedReason = known.cause === 'timeout' ? 'offline' : known.cause === 'quota' ? 'quota' : 'signed-out'
    let resetsAt: number | undefined
    if (reason === 'quota' && at !== undefined && at > 0) {
      for (const text of [...all, said]) {
        resetsAt = parseQuotaResetAt(text, at)
        if (resetsAt !== undefined) break
      }
    }
    return { label: known.label, stopped: { reason, ...(resetsAt !== undefined && { resetsAt }) } }
  }
  const isOffline = all.some(text => offlineError.test(text)) || (!said.includes('\n') && offlineReply.test(said))
  const stopped: StoppedInfo = { reason: isOffline ? 'offline' : 'error' }
  if (all.some(text => /flagged for possible cybersecurity risk/iu.test(text))) {
    return { label: '会话错误', raw: '内容被判为可能有网络安全风险，没做完就停了。换个说法重新发一次', stopped }
  }
  // 一句话才算原文，光一个代码或数字说明不了什么。
  const isSentence = (text: string) => /\p{L}/u.test(text) && /\s|\p{Script=Han}/u.test(text)
  // 没有报错文字时，只有一行的回复多半就是报错，带上给人看，不拿来猜原因。
  const sentence = found.find(isSentence) ?? (!/[\r\n]/u.test(said) && isSentence(said) ? said : undefined)
  const line = sentence && safeToolText(sentence).split(/[\r\n]/u).map(part => part.replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim()).find(Boolean)
  const characters = Array.from(line ?? '')
  return { label: '会话错误', stopped, ...(line && { raw: characters.slice(0, RAW_LENGTH).join('') + (characters.length > RAW_LENGTH ? '…' : '') }) }
}
