import type { AgentQuota } from '../shared/dispatch.ts'
import { usageStale } from '../shared/usage-alerts.ts'
import { forecastQuota } from '../shared/usage-forecast.ts'
import type { LocalQuota, LocalUsageSnapshot } from './ipc.ts'

/** 按现在的速度两小时内会用完，也算快用完了。 */
const SOON_MS = 2 * 60 * 60_000
const rank = { ok: 0, low: 1, out: 2 }

function reading(agent: AgentQuota['agent'], quota: LocalQuota, now: number): AgentQuota | undefined {
  // 过了重置时间或太久没更新的读数说明不了现在。
  if (usageStale(quota.observedAt, now) || (quota.resetsAt !== undefined && quota.resetsAt <= now)) return
  if (quota.windowMinutes !== 300 && quota.windowMinutes !== 10080) return
  const left = Math.max(0, 100 - quota.usedPercent), forecast = forecastQuota(quota, now)
  const runsOutAt = forecast.state === 'short' ? forecast.runsOutAt : undefined
  const state = left <= 0 ? 'out' : left < 10 || forecast.state === 'overdue' || (runsOutAt !== undefined && runsOutAt - now <= SOON_MS) ? 'low' : 'ok'
  return { agent, state, window: quota.windowMinutes === 300 ? '5h' : 'week', left,
    ...(quota.resetsAt !== undefined && { resetsAt: quota.resetsAt }), ...(runsOutAt !== undefined && { runsOutAt }) }
}

/** 先看紧的；一样紧时看晚恢复的。 */
const tighter = (a: AgentQuota, b: AgentQuota) => rank[b.state] - rank[a.state] || (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity)

/**
 * 三家还能不能接活。读不到、太旧的那一家不在结果里，当作不知道。
 * Antigravity 两组模型的派活脚本会互相顶上，有一组能用就算能用；Codex 套餐用完后接着扣点数余额，有余额就还能接。
 */
export function agentQuotas(snapshot: LocalUsageSnapshot, now: number, agyGroup?: LocalQuota['group']): AgentQuota[] {
  return (['claude', 'codex', 'antigravity'] as const).flatMap(agent => {
    const usage = snapshot[agent]
    if (!usage || usage.state === 'error') return []
    const groups = new Map<string, AgentQuota[]>()
    for (const quota of usage.quotas ?? []) {
      if (agent === 'antigravity' && agyGroup && quota.group !== agyGroup) continue
      const item = reading(agent, quota, now)
      if (item) groups.set(quota.group ?? '', [...groups.get(quota.group ?? '') ?? [], item])
    }
    // 分了组的以分组为准，没标分组的读数不是第三组能顶上的模型。
    if (groups.size > 1) groups.delete('')
    const worst = [...groups.values()].map(items => items.sort(tighter)[0]!)
    // 几组里挑最宽裕的一组代表这一家。
    const picked = worst.sort((a, b) => tighter(b, a))[0]
    if (!picked) return []
    const credits = agent === 'codex' && (usage.creditsRemaining ?? 0) > 0
    return [credits ? { ...picked, state: 'ok' as const } : picked]
  })
}
