export type GenerationProcess = {
  pid: number
  kind: 'desktop' | 'cli' | 'agent'
  terminal?: true
  busy?: true
  sessionId?: string
  cwd?: string
  title?: string
}

export type GenerationProcesses = Record<'codex' | 'claude' | 'antigravity', GenerationProcess[]>
export const ACTIVITY_MS = 180_000
