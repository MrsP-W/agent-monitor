import { join } from 'node:path'
import { dailyAgents, dailyFamilies, dailyModes, type DailyAgent, type DailyAgentPlan, type DailyAgentState, type DailyChoice, type DailyFamily, type DailyKind, type DailyMode, type DailyPlan, type DailyShort } from '../shared/daily-plan.ts'
import type { ChatCli } from './chat-cli.ts'
import { runCommand } from './polled-command.ts'

const idPattern = /^[0-9a-f]{4,16}$/u
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isPercent = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
const isDailyAgent = (value: unknown): value is DailyAgent => typeof value === 'string' && dailyAgents.some(agent => agent === value)

function parseShort(raw: unknown): DailyShort | null | undefined {
  if (raw === null) return null
  if (!isRecord(raw) || !isPercent(raw.left)) return undefined
  if (raw.reset !== null && !isFiniteNumber(raw.reset)) return undefined
  return { left: raw.left, reset: raw.reset }
}

function parseAgentPlan(raw: unknown): DailyAgentPlan | null | undefined {
  if (raw === null) return null
  if (!isRecord(raw) || !isPercent(raw.start) || !isPercent(raw.line) || !isPercent(raw.advice) || typeof raw.renewed !== 'boolean') return undefined
  if (raw.keep !== undefined && !isPercent(raw.keep)) return undefined
  return {
    start: raw.start,
    line: raw.line,
    advice: raw.advice,
    renewed: raw.renewed,
    ...(raw.keep !== undefined && { keep: raw.keep }),
  }
}

function parseAgentState(raw: unknown): DailyAgentState | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.left !== null && !isPercent(raw.left)) return undefined
  if (raw.reset !== null && !isFiniteNumber(raw.reset)) return undefined
  if (typeof raw.hit !== 'boolean') return undefined
  const short = parseShort(raw.short)
  const plan = parseAgentPlan(raw.plan)
  if (short === undefined || plan === undefined) return undefined
  return { left: raw.left, reset: raw.reset, short, hit: raw.hit, plan }
}

function parseKind(raw: unknown): DailyKind | undefined {
  if (!isRecord(raw) || typeof raw.kind !== 'string' || !raw.kind) return undefined
  if (!isDailyAgent(raw.home) || !isDailyAgent(raw.now) || !isDailyAgent(raw.after)) return undefined
  if (raw.wait !== undefined && typeof raw.wait !== 'boolean') return undefined
  return { kind: raw.kind, home: raw.home, now: raw.now, after: raw.after, ...(raw.wait === true && { wait: true }) }
}

const isFamily = (value: unknown): value is DailyFamily => dailyFamilies.some(family => family === value)
const isMode = (value: unknown): value is DailyMode => dailyModes.some(mode => mode === value)

function parseChoice(raw: unknown): DailyChoice | undefined {
  if (!isRecord(raw) || !isMode(raw.mode) || typeof raw.reset !== 'boolean') return undefined
  if (raw.until !== null && !isFiniteNumber(raw.until)) return undefined
  return { mode: raw.mode, until: raw.until, reset: raw.reset }
}

function parseModes(raw: unknown): DailyPlan['modes'] | null {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return null
  const modes = {} as Record<DailyFamily, DailyChoice>
  for (const family of dailyFamilies) {
    const choice = parseChoice(raw[family])
    if (!choice) return null
    modes[family] = choice
  }
  return modes
}

const LONGEST_MS = 8 * 86_400_000
const pad = (value: number) => String(value).padStart(2, '0')

function arrangeArgs(family: unknown, raw: unknown): string[] | null {
  const choice = isPlainObject(raw) ? parseChoice(raw) : undefined
  if (!isFamily(family) || !choice || (family === 'claude' && choice.mode === 'off')) return null
  const { mode, until, reset } = choice
  if (mode === 'normal' || until === null) return reset || (mode === 'normal' && until !== null) ? null : ['--mode', `${family}=${mode}`]
  // 和页面上能选的一样：以后的、最多八天。
  const ahead = until * 1000 - Date.now()
  if (ahead <= 0 || ahead > LONGEST_MS) return null
  if (reset) return ['--mode', `${family}=${mode}@reset:${Math.round(until)}`]
  const at = new Date(until * 1000)
  if (!Number.isFinite(at.getTime()) || at.getFullYear() > 9999 || until < 0) return null
  return ['--mode', `${family}=${mode}@${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`]
}

/** 逐字段校验今日分工数据，任一项不合格就视为无效。 */
export function parseDailyPlan(raw: unknown): DailyPlan | null {
  if (!isRecord(raw)) return null
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return null
  if (!isFiniteNumber(raw.at) || !isFiniteNumber(raw.end) || typeof raw.agreed !== 'boolean') return null
  if (raw.id !== null && (typeof raw.id !== 'string' || !idPattern.test(raw.id))) return null
  if (!isRecord(raw.agents) || !Array.isArray(raw.kinds)) return null
  const agents = {} as Record<DailyAgent, DailyAgentState>
  for (const agent of dailyAgents) {
    const state = parseAgentState(raw.agents[agent])
    if (!state) return null
    agents[agent] = state
  }
  const kinds: DailyKind[] = []
  for (const item of raw.kinds) {
    const parsed = parseKind(item)
    if (!parsed) return null
    kinds.push(parsed)
  }
  const modes = parseModes(raw.modes)
  if (modes === null) return null
  return { version: raw.version, at: raw.at, id: raw.id, agreed: raw.agreed, end: raw.end, agents, kinds, ...(modes && { modes }) }
}

function parseAgreeArgs(id: unknown, lines: unknown): string[] | null {
  if (typeof id !== 'string' || !idPattern.test(id) || !isPlainObject(lines)) return null
  const args = ['--agree', id]
  for (const [name, value] of Object.entries(lines)) {
    if (!isDailyAgent(name) || typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) return null
    args.push(`${name}=${value}`)
  }
  return args
}

/** 调用 ~/bin/agent-quota 读取或确认今日分工。 */
export class DailyPlans {
  private readonly script: string
  private readonly active = new Set<AbortController>()
  private readonly running = new Set<Promise<unknown>>()
  private reading: Promise<DailyPlan | null> | undefined
  private cancelled = false

  constructor(private readonly home: string, private readonly cli: Pick<ChatCli, 'home' | 'refreshShellEnvironment' | 'environment' | 'discover'>,
    /** 设置里关掉了 Antigravity：不替他去查它的额度。 */
    private readonly antigravityOff: () => boolean = () => false) {
    this.script = join(home, 'bin', 'agent-quota')
  }

  private async run(args: string[]): Promise<string | undefined> {
    if (this.cancelled) return undefined
    const controller = new AbortController()
    this.active.add(controller)
    const task = (async () => {
      await this.cli.refreshShellEnvironment()
      if (controller.signal.aborted || this.cancelled) return undefined
      const agy = args[0] !== '--view' ? undefined : this.antigravityOff() ? '/usr/bin/false' : (await this.cli.discover('agy'))?.path
      if (controller.signal.aborted || this.cancelled) return undefined
      const env = { ...this.cli.environment('agy', this.cli.home), ...(agy !== undefined && { AGY_BIN: agy }) }
      return await runCommand(this.script, args, this.home, env, controller).catch(() => undefined)
    })()
    this.running.add(task)
    try {
      return await task
    } finally {
      this.active.delete(controller)
      this.running.delete(task)
    }
  }

  private asking: Promise<boolean | null> | undefined
  private round = 0
  private last: boolean | null = null
  /** 要不要他处理。窗口和菜单栏问的是同一次，同意以前问的作废重问；偶尔没问到就用上次的。 */
  async need(): Promise<boolean | null> {
    const round = this.round, asking = this.asking ??= this.ask(), need = await asking
    if (round !== this.round) return this.need()
    if (this.asking === asking) this.asking = undefined
    return this.last = need ?? this.last
  }

  private async ask(): Promise<boolean | null> {
    const text = await this.run(['--need'])
    if (text === undefined) return null
    try {
      const data: unknown = JSON.parse(text)
      return isRecord(data) && typeof data.need === 'boolean' ? data.need : null
    } catch {
      return null
    }
  }

  read(): Promise<DailyPlan | null> {
    if (this.reading) return this.reading
    const current = this.run(['--view']).then(text => {
      if (text === undefined) return null
      try {
        return parseDailyPlan(JSON.parse(text))
      } catch {
        return null
      }
    }).finally(() => {
      if (this.reading === current) this.reading = undefined
    })
    this.reading = current
    return current
  }

  agree(id: unknown, lines: unknown) { return this.change(parseAgreeArgs(id, lines)) }

  arrange(family: unknown, choice: unknown) { return this.change(arrangeArgs(family, choice)) }

  private async change(args: string[] | null): Promise<{ ok: boolean } | null> {
    if (!args) return null
    const text = await this.run(args)
    // 同意或调整结束后，之前仍在途的读取结果已经过期，后续 read() 必须新跑一次。
    this.reading = undefined
    this.round++
    this.asking = undefined
    this.last = null
    if (text === undefined) return null
    try {
      const data: unknown = JSON.parse(text)
      if (!isRecord(data) || typeof data.ok !== 'boolean') return null
      return { ok: data.ok }
    } catch {
      return null
    }
  }

  async cancel(): Promise<void> {
    this.cancelled = true
    for (const controller of this.active) controller.abort()
    await Promise.allSettled([...this.running])
  }
}
