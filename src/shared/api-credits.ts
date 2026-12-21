/** API 额度支持的服务商。 */
export type ApiCreditProvider = 'openai' | 'anthropic' | 'google'

/** API 额度的当前状态。 */
export type ApiCreditState = 'ok' | 'low' | 'stopped' | 'unset' | 'expired' | 'exhausted'

/** 一家服务商的 API 额度汇总，由主进程从本地 summary.json 读取后随用量快照送给渲染进程。 */
export interface ApiCredit {
  provider: ApiCreditProvider
  state: ApiCreditState
  grantUSD?: number
  leftUSD?: number
  spentUSD: number
  oursUSD: number
  hermesUSD: number
  expires?: string
  cycleStart?: string
  calls: number
  updatedAt: number
}
