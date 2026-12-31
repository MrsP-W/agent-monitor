/** 从菜单栏点「今日分工等你同意」进来时带的记号。 */
export const dailyFocus = 'daily'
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
  /** 只有停用的那家能做，先放着。 */
  wait?: boolean
}

/** 「今天听谁的」按三家定；Antigravity 的两份额度一起管。 */
export const dailyFamilies = ['claude', 'codex', 'antigravity'] as const
export type DailyFamily = typeof dailyFamilies[number]
export const dailyModes = ['main', 'normal', 'less', 'off'] as const
export type DailyMode = typeof dailyModes[number]

/** until 是恢复照常的时间（秒）；reset 表示 until 取自当时显示的重置时间；提前重置不会自动恢复。 */
export interface DailyChoice {
  mode: DailyMode
  until: number | null
  reset: boolean
}

export const familyOf = (agent: DailyAgent): DailyFamily => agent === 'gemini' || agent === 'opus' ? 'antigravity' : agent

export interface DailyPlan {
  version: number
  at: number
  id: string | null
  agreed: boolean
  end: number
  agents: Record<DailyAgent, DailyAgentState>
  kinds: DailyKind[]
  /** 旧的分工脚本没有这一项，页面就不显示「今天听谁的」。 */
  modes?: Record<DailyFamily, DailyChoice>
}

/** 今天的警戒线：剩到百分之几就停。 */
export type DailyLines = Partial<Record<DailyAgent, number>>

export interface DailyBridge {
  need(): Promise<boolean | null>
  read(): Promise<DailyPlan | null>
  agree(id: string, lines: DailyLines): Promise<{ ok: boolean } | null>
  /** 定某一家怎么用，马上生效。until 不写就到明早 9 点。 */
  arrange(family: DailyFamily, choice: DailyChoice): Promise<{ ok: boolean } | null>
}
