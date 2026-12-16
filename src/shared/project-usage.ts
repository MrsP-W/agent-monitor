/** 一个会话今天和近 7 天的用量。Antigravity 的编号是「产品:会话号」，其他是「产品:日志路径」。 */
export interface SessionUsage {
  id: string
  agent: 'codex' | 'antigravity' | 'claude'
  cwd: string
  today: number
  week: number
}

export interface ProjectUsage {
  at: number
  sessions: SessionUsage[]
  /** 有日志没读到，或有记录缺日期，合计会偏少。 */
  partial: boolean
}
