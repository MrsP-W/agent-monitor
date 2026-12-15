export const sessionDecisionLifetime = 24 * 60 * 60_000

/** 命令行发送时间在清单中按时间排列，跨进程传输后仍按值比较。 */
export function samePrintDispatches(a?: readonly number[], b?: readonly number[]) {
  return a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((at, i) => at === b[i]))
}

/** 日志卡和对话块共用原始文件身份、记录起点及块类别。 */
export function recordId(identity: string, offset: number, kind: string, index = 0) {
  return `${identity}:${kind}:byte:${offset}:${index}`
}

/** Missing event times cannot establish that a question or approval has expired. */
export function sessionDecisionExpired(at: number | null, now: number): boolean {
  return at !== null && at > 0 && now - at > sessionDecisionLifetime
}

/** Accept one explicit numeric choice with matching units, or two quoted labels. */
export function questionOptions(text: string): string[] {
  if (text.includes('```') || (text.match(/[？?]/gu) ?? []).length !== 1) return []
  const questions = text.match(/[^。！？?！\n]*还是[^。！？?！\n]*[？?]/gu)
  if (questions?.length !== 1 || (questions[0]!.match(/还是/gu) ?? []).length !== 1) return []
  const question = questions[0]!
  if (/[或、～~]|(?:至|到|[–])\s*\d/u.test(question)) return []
  const quoted = /「([^「」\n]{1,64})」\s*还是\s*「([^「」\n]{1,64})」[？?]$/u.exec(question)
  if (quoted) return !/[「」]/u.test(question.slice(0, quoted.index)) && quoted[1] !== quoted[2] ? [quoted[1]!, quoted[2]!] : []
  const numbers = /([+−-]?\d+(?:\.\d+)?)\s*(次|个|天|秒|分钟|小时)\s*还是\s*([+−-]?\d+(?:\.\d+)?)\s*\2[？?]$/u.exec(question)
  if (!numbers || numbers[1] === numbers[3]) return []
  // Only start at a lexical boundary. Never splice digits out of a range, magnitude, or unfamiliar sign.
  const prefix = question.slice(0, numbers.index).trimEnd()
  if (/[\p{Number}]/u.test(prefix)) return []
  if (prefix && !/(?:重试|尝试|设为|设置|设成|改为|调整为|用|选择|选|偏移|延迟|等待|保留|保存|执行|间隔|运行|取|[：:（(，,])$/u.test(prefix)) return []
  return numbers[0].slice(0, -1).split('还是').map(label => label.trim())
}

export function decisionContent(question: string, options: readonly string[] = []) {
  return JSON.stringify([question, options])
}

export async function hashContent(content: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

type Activity = { id: string; startedAt: number; lastRecordedAt?: number | undefined }

export function newerSession(a: Activity, b: Activity): boolean {
  if (a.startedAt !== b.startedAt) return a.startedAt > b.startedAt
  const recorded = (a.lastRecordedAt ?? 0) - (b.lastRecordedAt ?? 0)
  return recorded ? recorded > 0 : a.id > b.id
}
