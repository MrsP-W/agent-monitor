import type { AgentQuota, GroupMessage } from '../shared/dispatch.ts'
import { classify } from './chat-output.ts'

export const names = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }
export const urgent = '急的话在消息里加上 @Codex 或 @Antigravity 再发一次，就直接交给它做。'

export function resetTime(at: number) {
  const d = new Date(at)
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function reading(q: AgentQuota) {
  const state = q.state === 'out' ? '用完了' : '快用完了'
  const until = q.state === 'low' && q.runsOutAt ? '，预计 ' + resetTime(q.runsOutAt) + ' 用完' : ''
  const reset = q.resetsAt ? '，' + resetTime(q.resetsAt) + ' 恢复' : '，还不知道几点恢复'
  return names[q.agent] + (q.window === 'week' ? ' 本周额度' : ' 这 5 小时额度') + state + until + reset
}

export function quotaPrefix(quotas: AgentQuota[]) {
  const hints = quotas.filter(q => q.state !== 'ok').map(reading)
  return hints.length ? '（额度：' + hints.join('；') + '）\n' : ''
}

export function warnings(messages: GroupMessage[], quotas: AgentQuota[]) {
  const sent = messages.flatMap(m => m.quota ? [m.quota.split(':')] : [])
  return quotas.flatMap(q => {
    if (q.state === 'ok') return []
    const at = q.resetsAt ?? 0
    if (sent.some(([agent, window, state, reset]) => agent === q.agent && window === q.window &&
      (state === 'out' || state === q.state) && Math.abs(Number(reset) - at) <= 10 * 60_000)) return []
    const next = q.agent === 'claude' ? q.state === 'out' ? '急的话在消息里加上 @Codex 或 @Antigravity，就直接交给它做。' : '用完以后，在消息里加上 @Codex 或 @Antigravity，就直接交给它做。'
      : q.state === 'low' ? '接下来只给它安排能尽快做完的小活。' : '接下来能换人的活会转给还有额度的一家。'
    return [{ quota: [q.agent, q.window, q.state, at].join(':'), text: reading(q) + '。' + next }]
  })
}

/** 同一个账号供所有项目群使用。没有重置时间时，等下一次成功再清掉。 */
export class GroupQuota {
  private next = 0
  private readings: AgentQuota[] = []
  private exhausted: number | undefined
  constructor(private readonly read: (() => Promise<AgentQuota[]>) | undefined, private readonly now: () => number) {}

  async current() {
    try { return await this.read?.() ?? [] } catch { return [] }
  }

  async check() {
    if (this.now() < this.next) return this.readings
    this.next = this.now() + 60_000
    this.readings = await this.current()
    return this.readings
  }

  rejected(info: { status?: string; resetsAt?: number }) {
    if (info.status === 'rejected') this.exhausted = info.resetsAt ? info.resetsAt * 1000 : Infinity
  }

  result(error?: string) {
    if (error === undefined) this.exhausted = undefined
    else if (classify(error) === 'quota' && (!this.out || this.exhausted === Infinity)) this.exhausted = resetAt(error, this.now())?.at ?? Infinity
  }

  get out() { return this.exhausted !== undefined && this.exhausted > this.now() }
}

export function failure(detail: string): string {
  const reason = classify(detail)
  if (reason === 'quota') {
    const at = resetAt(detail, Date.now())?.text
    return (at ? `Claude Code 的额度用完了，${at}重置，到时再说一句就接着干。` : 'Claude Code 的额度用完了。等额度重置后再说一句就接着干。') + urgent
  }
  if (reason === 'signed-out') return 'Claude Code 还没登录。先登录好，回来再说一句就接着干。' + urgent
  return 'Claude Code 出错停下了，已经改的文件留着。再说一句就接着干。'
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** 「resets 12:10pm」「resets Dec 21, 1pm」换成「12:10 」「12月21日 13:00 」；写法不对或不是本机时区时不写时间。 */
function resetAt(detail: string, now: number, zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const m = /resets\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b(?:\s*\(([^)]+)\))?/iu.exec(detail)
  if (!m) return
  const hour12 = Number(m[3]), minute = Number(m[4] ?? 0)
  if (hour12 < 1 || hour12 > 12 || minute > 59 || (m[6] && m[6].trim() !== zone)) return
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1, day = Number(m[2])
  if (m[1] && (month < 0 || day < 1 || day > new Date(2024, month + 1, 0).getDate())) return
  const hour = hour12 % 12 + (m[5]!.toLowerCase() === 'p' ? 12 : 0)
  const reset = new Date(now)
  reset.setHours(hour, minute, 0, 0)
  if (month >= 0) reset.setMonth(month, day)
  if (+reset <= now) {
    if (month >= 0) reset.setFullYear(reset.getFullYear() + 1)
    else reset.setDate(reset.getDate() + 1)
  }
  return { at: +reset, text: `${month >= 0 ? `${month + 1}月${day}日 ` : ''}${String(hour).padStart(2, '0')}:${m[4] ?? '00'} ` }
}
