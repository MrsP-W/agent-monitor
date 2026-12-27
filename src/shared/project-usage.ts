/** 一个会话今天和近 7 天的用量。Antigravity 的编号是「产品:会话号」，其他是「产品:日志路径」。 */
export interface SessionUsage {
  id: string
  agent: 'codex' | 'antigravity' | 'claude'
  cwd: string
  today: number
  week: number
}

/** 一天里各家的用量，和逐会话用量出自同一批记录。at 是那天的零点；没有用量的那家不带。 */
export type DayUsage = { at: number } & Partial<Record<SessionUsage['agent'], number>>

export interface ProjectUsage {
  at: number
  sessions: SessionUsage[]
  /** 近 7 天每天一条，最后一条是今天。 */
  days: DayUsage[]
  /** 有日志没读到，或有记录缺日期，合计会偏少。 */
  partial: boolean
}
