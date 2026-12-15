import { attentionSources, type AttentionSource } from '../shared/native-decision.ts'
import { quotaLevel, usageStale, type UsageAlert } from '../shared/usage-alerts.ts'
import { shownRunOut } from '../shared/usage-forecast.ts'

const quotaFields = new Set(['kind', 'agent', 'group', 'label', 'window', 'left', 'observedAt', 'resetsAt'])

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000
}

/** 五组额度（含 Antigravity 未分组读数），每组两个窗口，每个窗口最多两种提醒。断更独占一批。 */
export function validUsageAlerts(value: unknown, now: number): value is UsageAlert[] {
  if (!Array.isArray(value) || value.length > 20) return false
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
    const item: Record<string, unknown> = candidate
    const keys = Object.keys(item)
    if (item.kind === 'stale') {
      return value.length === 1 && keys.every(key => key === 'kind' || key === 'staleSince')
        && timestamp(item.staleSince) && usageStale(item.staleSince, now)
    }
    if (item.kind !== 'short' && item.kind !== 'low') return false
    if (!attentionSources.some(agent => agent === item.agent) || (item.window !== '5h' && item.window !== 'week')) return false
    if ('group' in item && (item.agent !== 'antigravity' || (item.group !== 'Gemini' && item.group !== 'Claude/GPT'))) return false
    if ('label' in item && (item.agent !== 'antigravity' || 'group' in item || typeof item.label !== 'string'
      || !item.label.trim() || item.label.length > 48 || /\p{Cc}/u.test(item.label))) return false
    if (typeof item.left !== 'number' || !Number.isInteger(item.left) || item.left < 0 || item.left > 100) return false
    if (typeof item.observedAt !== 'number' || !(item.observedAt >= now - 8 * 86_400_000 && item.observedAt <= now + 60_000)) return false
    if ('resetsAt' in item && !timestamp(item.resetsAt)) return false
    if (item.kind === 'short') {
      if (!timestamp(item.resetsAt) || !timestamp(item.runsOutAt) || item.runsOutAt >= item.resetsAt) return false
    } else if (quotaLevel(item.left) !== 'danger' || typeof item.exhausted !== 'boolean' || (item.exhausted && item.left !== 0)) return false
    const extra = item.kind === 'short' ? 'runsOutAt' : 'exhausted'
    if (!keys.every(key => quotaFields.has(key) || key === extra)) return false
  }
  return true
}

function moment(at: number, now: number, todayPrefix = '') {
  const day = new Date(at)
  const today = new Date(now)
  const time = day.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (day.toDateString() === today.toDateString()) return todayPrefix + time
  today.setDate(today.getDate() + 1)
  if (day.toDateString() === today.toDateString()) return '明天 ' + time
  return day.toLocaleDateString('zh-CN', { weekday: 'short' }) + ' ' + time
}

export function usageNotification(item: UsageAlert, now: number, names: Record<AttentionSource, string>) {
  if (item.kind === 'stale') {
    const minutes = Math.floor((now - item.staleSince) / 60_000)
    return { title: '额度数据 ' + minutes + ' 分钟没更新', body: '请确认 CodexBar 在运行' }
  }
  const name = names[item.agent]
  const label = item.label ?? item.group
  const prefix = label ? label + ' ' : ''
  const window = item.window === '5h' ? '5 小时' : '本周'
  if (item.kind === 'low') {
    const reset = item.resetsAt === undefined ? '' : '，' + moment(item.resetsAt, now) + ' 重置'
    const result = item.exhausted ? '额度已用完' : item.left === 0 ? '额度只剩不到 1%' : '额度只剩 ' + item.left + '%'
    return { title: name + ' ' + result, body: prefix + window + '额度' + reset }
  }
  const runOut = moment(shownRunOut(item.runsOutAt, now, item.resetsAt), now, ' ')
  const windowLabel = item.window === '5h' ? '5 小时额度' : '本周'
  return { title: name + ' 额度可能提前用完', body: prefix + windowLabel + '预计' + runOut + ' 用完，' + moment(item.resetsAt, now) + ' 重置' }
}
