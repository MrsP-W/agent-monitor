import { openAsks, type ContextUse, type DispatchRun, type DispatchStep, type GroupInfo, type GroupMessage } from '../../../shared/dispatch.ts'
import type { WorkbenchKey } from '../locales/workbench.ts'
import type { MonitorSession } from './model.ts'

/** 调度页：把群里的消息和派活记录整理成页面要画的样子。这里不碰界面，也不取数。 */

export type DispatchText = (key: WorkbenchKey, params?: Record<string, unknown>) => string
type Text = DispatchText

/** 多久没动静才提醒。 */
export const STALL_MS = 10 * 60_000

export interface ViewStep { readonly at: number; readonly text: string }

const tail = (path: string) => path.split(/[/\\]/u).findLast(part => part.length > 0) ?? ''
/** 文件夹名：完整路径的最后一级。 */
export const folderName = (dir: string) => tail(dir) || dir

/** 原话的第一句，去掉 Markdown 记号。 */
export function firstSentence(text: string, limit = 90): string {
  const line = text.split(/\r?\n|\r/u).map(part => part.replace(/\p{Cc}/gu, ' ').replace(/^\s*(?:[#>]+|[-*+]|\d+[.)])\s+/u, '').replace(/[*_`~]+/gu, '').trim()).find(Boolean) ?? ''
  const picked = (/^.+?(?:[。！？?!；;]|\.(?=\s|$))/u.exec(line)?.[0] ?? line).replace(/\s+/gu, ' ').trim()
  const chars = Array.from(picked)
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : picked
}

/** 命令只取前两个词，路径只留最后一级。 */
function commandWords(text: string): string {
  const words = text.trim().split(/\s+/u).slice(0, 2).map(word => Array.from(word.includes('/') ? tail(word) || word : word).slice(0, 24).join(''))
  return words.join(' ')
}

/** 连续的同类步骤合成一句：改了 3 个文件、看代码（5 处）。 */
function groups(steps: readonly DispatchStep[]) {
  const merged: { kind: DispatchStep['kind']; at: number; steps: DispatchStep[] }[] = []
  for (const step of steps) {
    const last = merged.at(-1)
    if (last && last.kind === step.kind && (step.kind === 'edit' || step.kind === 'read')) { last.steps.push(step); last.at = step.at }
    else merged.push({ kind: step.kind, at: step.at, steps: [step] })
  }
  return merged
}

function phrase(group: ReturnType<typeof groups>[number], latest: boolean, t: Text, quote = true): string {
  const step = group.steps.at(-1)!
  if (group.kind === 'say') { const said = firstSentence(step.text); return quote ? t('dispatch.step.say', { text: said }) : said }
  if (group.kind === 'edit') {
    const files = new Set(group.steps.filter(item => item.ok !== false).map(item => item.text))
    const only = [...files][0] ?? step.text
    return files.size > 1 ? t('dispatch.step.edits', { count: files.size }) : t(files.size ? 'dispatch.step.edit' : 'dispatch.step.editFail', { name: tail(only) || only })
  }
  if (group.kind === 'read') return group.steps.length > 1 ? t('dispatch.step.reads', { count: group.steps.length }) : t('dispatch.step.read')
  if (group.kind === 'test') return step.ok === undefined ? t(latest ? 'dispatch.step.testing' : 'dispatch.step.test') : t(step.ok ? 'dispatch.step.testPass' : 'dispatch.step.testFail')
  const words = commandWords(step.text)
  return words ? t('dispatch.step.command', { text: words }) : t('dispatch.step.commandBare')
}

/** 步骤清单的大白话写法，按时间升序。 */
export function plainSteps(steps: readonly DispatchStep[], t: Text, quote = true, running = true): ViewStep[] {
  const merged = groups(steps)
  return merged.map((group, index) => ({ at: group.at, text: phrase(group, running && index === merged.length - 1, t, quote) }))
}

/** 此刻：优先最近一句原话，后面若已经在跑测试或改了东西，接一小句。 */
export function nowText(steps: readonly DispatchStep[], t: Text, running = true): string {
  const merged = groups(steps)
  if (!merged.length) return ''
  const said = merged.findLastIndex(group => group.kind === 'say')
  // 群里只说在干什么，具体跑了哪条命令点开细节看。
  if (said < 0) return merged.at(-1)!.kind === 'command' ? t('dispatch.step.commandBare') : phrase(merged.at(-1)!, running, t)
  const sentence = phrase(merged[said]!, false, t, false)
  const after = merged.findLastIndex((group, index) => index > said && (group.kind === 'test' || group.kind === 'edit'))
  if (after < 0) return sentence
  const next = phrase(merged[after]!, running && after === merged.length - 1, t)
  return `${/[。！？?!；;.…]$/u.test(sentence) ? sentence : sentence + '。'}${next}`
}

/** 10 分钟没动静才提醒；最后一步是还没结果的测试或命令时，它本来就要等，不算。 */
export function stalledMinutes(run: Pick<DispatchRun, 'state' | 'lastAt' | 'steps'>, now: number): number | undefined {
  if (run.state !== 'running' || now - run.lastAt < STALL_MS) return undefined
  const last = run.steps.at(-1)
  if (last && (last.kind === 'test' || last.kind === 'command') && last.ok === undefined) return undefined
  return Math.floor((now - run.lastAt) / 60_000)
}

/** 另一个对话最近这么久内有动静，就算它也在改这个项目。 */
export const RIVAL_MS = 10 * 60_000
/** 记录停在半截的对话（跑长命令、等人点允许）这么久内都算还在跑；更久的多半是被强行关掉的，不再提示。 */
export const RIVAL_RUNNING_MS = 60 * 60_000
const trimDir = (path: string) => path.length > 1 ? path.replace(/[/\\]+$/u, '') : path
/** 最近一次动静：没有记录时退回到开始的时间。 */
export const lastMoveAt = (session: Pick<MonitorSession, 'activityAt' | 'lastRecordedAt' | 'startedAt'>) => session.activityAt || session.lastRecordedAt || session.startedAt
/**
 * 另外在改这个项目的对话：目录是群的文件夹或在它底下（工作树也算），正在跑或 10 分钟内有动静，按最近动静排在前。
 * 「正在跑」只信 1 小时内的：被强行关掉的对话记录会一直停在跑的状态。
 * 不算群自己那段 Claude 会话（监控台里它的编号是「claude:日志路径」，日志文件名就是群记的会话编号），
 * 也不算一次性的后台运行和子任务：群派出去的 Codex、Antigravity 活都是这种。
 */
export function rivalSessions(sessions: readonly MonitorSession[], group: Pick<GroupInfo, 'dir' | 'session'>, now: number): MonitorSession[] {
  const dir = trimDir(group.dir)
  if (!dir) return []
  const own = group.session && `/${group.session.toLowerCase()}.jsonl`
  const inside = (cwd: string) => { const path = trimDir(cwd); return path === dir || path.startsWith(dir + '/') }
  return sessions.filter(session => inside(session.verifiedCwd || session.cwd)
    && now - lastMoveAt(session) <= (session.status === 'running' ? RIVAL_RUNNING_MS : RIVAL_MS)
    && !session.nonInteractive && session.surface !== 'exec' && session.surface !== 'subagent'
    && !(own && session.agent === 'claude' && session.id.replace(/\\/gu, '/').toLowerCase().endsWith(own)))
    .sort((a, b) => lastMoveAt(b) - lastMoveAt(a))
}

/** 进页面先看哪个群：有等回话的看它，没有就看最近说过话的，再没有看第一个。 */
export function pickGroup(groups: readonly GroupInfo[]): string | undefined {
  const recent = groups.reduce<GroupInfo | undefined>((best, group) => group.last && group.last.at > (best?.last?.at ?? -Infinity) ? group : best, undefined)
  return (groups.find(group => group.waiting) ?? recent ?? groups[0])?.key
}

/** 一件事：总指挥的一句话，和下一句之前三家说的。最前面没有总指挥开头的那段也算一件。 */
export interface GroupTurn {
  readonly key: string
  readonly messages: readonly GroupMessage[]
  /** 已经有总结、后面又说了新事的，缩成一行：总指挥的话和总结。 */
  readonly fold?: { readonly say: GroupMessage; readonly summary: GroupMessage } | undefined
}
export function groupTurns(messages: readonly GroupMessage[]): GroupTurn[] {
  const parts: GroupMessage[][] = []
  for (const message of messages) {
    // 回答拍板问题的那句还是同一件事。
    if (!parts.length || (message.from === 'me' && !openAsks(parts.at(-1)!).size)) parts.push([message])
    else parts.at(-1)!.push(message)
  }
  return parts.map((part, index) => {
    const say = part[0]!, summary = part.findLast(message => message.kind === 'summary')
    return { key: say.id, messages: part, ...(say.from === 'me' && summary && index < parts.length - 1 && { fold: { say, summary } }) }
  })
}
/** 「gpt-6.3-astra」写成「GPT-6.3 Astra」，「claude-opus-5-5-high」写成「Claude Opus 5.5」。 */
export function modelName(id: string): string {
  const words = id.replace(/-(?:low|medium|high|xhigh|max)$/u, '').replace(/(\d)-(?=\d)/gu, '$1.').split('-').filter(Boolean)
  if (words[0] === 'gpt' && words[1]) words.splice(0, 2, `GPT-${words[1]}`)
  return words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/** 三家在页面上的顺序、名字的文案和头像里的两个字母。 */
export const dispatchAgents = ['claude', 'codex', 'antigravity'] as const
export const agentKeys = { claude: 'monitor.claude', codex: 'monitor.codex', antigravity: 'monitor.ag' } as const
export const agentInitials = { claude: 'CC', codex: 'CX', antigravity: 'AG' } as const

/** 思考强度由浅到深。 */
const effortScale = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
/** 换模型后用哪个强度：原来的还能选就留着，否则挑能选的里最接近的（一样近时取深的）；模型不分强度时为空。 */
export function keepEffort(efforts: readonly string[], prior: string): string {
  if (efforts.length === 0) return ''
  if (efforts.includes(prior)) return prior
  const at = effortScale.indexOf(prior)
  // 原来没有强度或是跟着 Claude 走的：能跟就跟，不能就从「中」找起。
  if (at < 0 && efforts.includes('default')) return 'default'
  const from = at < 0 ? 1 : at
  let best = efforts[0]!, gap = Infinity
  for (const effort of efforts) {
    const rank = effortScale.indexOf(effort)
    if (rank < 0) continue
    const far = Math.abs(rank - from)
    if (far < gap || (far === gap && rank > from)) { best = effort; gap = far }
  }
  return best
}

/** 「41 分」「1 小时 12 分」。 */
export function spanText(ms: number, t: Text): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return t('dispatch.time.under')
  const hours = Math.floor(minutes / 60)
  return hours ? t('dispatch.time.hours', { h: hours, m: minutes % 60 }) : t('dispatch.time.minutes', { m: minutes })
}
/** 群清单里的时间：今天写几点几分，昨天写「昨天」，更早写日期。 */
export function dayText(at: number, now: number, t: Text): string {
  const date = new Date(at), today = new Date(now)
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000)
  return days <= 0 ? clockText(at) : days === 1 ? t('dispatch.yesterday') : t('dispatch.date', { m: date.getMonth() + 1, d: date.getDate() })
}
export function clockText(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 上下文大小：一万以上写「36.3万」，整数万不带小数；不到一万照写数字。 */
export function countText(count: number): string {
  if (count < 10_000) return String(Math.max(0, Math.round(count)))
  return `${Math.round(count / 1000) / 10}万`
}
/** 用到上限的八成算快到了，过了上限算超了；没设上限（0 或读不到）不提醒。 */
export function contextLevel(use: Pick<ContextUse, 'used' | 'limit'>): 'near' | 'over' | undefined {
  if (!use.limit) return undefined
  return use.used > use.limit ? 'over' : use.used >= use.limit * 0.8 ? 'near' : undefined
}
