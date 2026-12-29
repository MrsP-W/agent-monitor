/** 今日分工涉及的四家额度槽位。 */
export const dailyAgents = ['claude', 'codex', 'gemini', 'opus'] as const
export type DailyAgent = typeof dailyAgents[number]

export interface DailyShort {
  left: number
  reset: number | null
}

export interface DailyAgentPlan {
  start: number
  line: number
  advice: number
  renewed: boolean
  keep?: number
}

export interface DailyAgentState {
  left: number | null
  reset: number | null
  short: DailyShort | null
  hit: boolean
  plan: DailyAgentPlan | null
}

export interface DailyKind {
  kind: string
  home: DailyAgent
  now: DailyAgent
  after: DailyAgent
}

export interface DailyPlan {
  version: number
  at: number
  id: string | null
  agreed: boolean
  end: number
  agents: Record<DailyAgent, DailyAgentState>
  kinds: DailyKind[]
}

/** 今天的警戒线：剩到百分之几就停。 */
export type DailyLines = Partial<Record<DailyAgent, number>>

export interface DailyBridge {
  need(): Promise<boolean | null>
  read(): Promise<DailyPlan | null>
  agree(id: string, lines: DailyLines): Promise<{ ok: boolean } | null>
}
