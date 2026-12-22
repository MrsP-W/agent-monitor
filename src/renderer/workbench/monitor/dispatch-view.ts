import { openAsks, type BoardItem, type ContextUse, type DispatchRun, type DispatchStep, type GroupInfo, type GroupMessage, type GroupTask, type GroupThing, type GroupTokens, type ThingRef } from '../../../shared/dispatch.ts'
import { taskClosed, taskParts } from '../../../shared/group-tasks.ts'
import type { WorkbenchKey } from '../locales/workbench.ts'
import type { MonitorSession } from './model.ts'
import type { StuckPoint } from './stuck.ts'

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
 * 不算群自己用过的每一段 Claude 会话（监控台里它的编号是「claude:日志路径」，日志文件名就是群记的会话编号；一件事做完会换一段新的，旧的那几段也是群自己），
 * 也不算一次性的后台运行和子任务：群派出去的 Codex、Antigravity 活都是这种。
 */
export function rivalSessions(sessions: readonly MonitorSession[], group: Pick<GroupInfo, 'dir' | 'sessions'>, now: number): MonitorSession[] {
  const dir = trimDir(group.dir)
  if (!dir) return []
  const own = (group.sessions ?? []).filter(Boolean).map(id => `/${id.toLowerCase()}.jsonl`)
  const mine = (session: MonitorSession) => { const id = session.id.replace(/\\/gu, '/').toLowerCase(); return session.agent === 'claude' && own.some(end => id.endsWith(end)) }
  const inside = (cwd: string) => { const path = trimDir(cwd); return path === dir || path.startsWith(dir + '/') }
  return sessions.filter(session => inside(session.verifiedCwd || session.cwd)
    && now - lastMoveAt(session) <= (session.status === 'running' ? RIVAL_RUNNING_MS : RIVAL_MS)
    && !session.nonInteractive && session.surface !== 'exec' && session.surface !== 'subagent'
    && !mine(session))
    .sort((a, b) => lastMoveAt(b) - lastMoveAt(a))
}

/** 总看板四段的先后：等你拍板、遇到阻碍、正在推进、今天交付。 */
export const boardKinds = ['ask', 'blocked', 'running', 'done'] as const satisfies readonly BoardItem['kind'][]

/** 三家对话里原生的「等你决定」（选择题、计划确认）。project 是归到的群，归不到时为空。 */
export interface NativeAsk { readonly id: string; readonly project?: string | undefined; readonly at: number; readonly session: MonitorSession; readonly text: string }
/** 会话目录是群目录或在它底下就归到那个群；有几层嵌套的项目时归到最里面那个。 */
export function groupOfDir(groups: readonly Pick<GroupInfo, 'key' | 'dir'>[], cwd: string): string | undefined {
  const path = trimDir(cwd)
  if (!path) return undefined
  let best: { key: string; length: number } | undefined
  for (const group of groups) {
    const dir = trimDir(group.dir)
    if (dir && (path === dir || path.startsWith(dir + '/')) && dir.length > (best?.length ?? -1)) best = { key: group.key, length: dir.length }
  }
  return best?.key
}
/** 总览里数出来的原生待决定（点过「不用处理」的、归属没核实的已经去掉），归到各个群，新的在前。 */
export function nativeAsks(points: readonly StuckPoint[], groups: readonly Pick<GroupInfo, 'key' | 'dir'>[]): NativeAsk[] {
  return points.flatMap(point => point.session ? [{ id: `native:${point.key}`, project: groupOfDir(groups, point.session.verifiedCwd || point.session.cwd), at: point.at ?? point.session.activityAt ?? 0, session: point.session, text: point.text }] : [])
    .filter(ask => ask.project !== undefined)
    .sort((a, b) => b.at - a.at)
}

export type BoardRow = { readonly type: 'item'; readonly id: string; readonly at: number; readonly item: BoardItem } | { readonly type: 'native'; readonly id: string; readonly at: number; readonly ask: NativeAsk }
export interface BoardSection { readonly kind: BoardItem['kind']; readonly rows: readonly BoardRow[] }
/** 总看板按四段排好，空的段不要；原生待决定并进「等你拍板」，和群里的问题一起按时间倒序。其余段照接口给的顺序。 */
export function boardSections(items: readonly BoardItem[], natives: readonly NativeAsk[] = []): BoardSection[] {
  return boardKinds.map(kind => {
    const rows: BoardRow[] = items.filter(item => item.kind === kind).map(item => ({ type: 'item', id: item.id, at: item.at, item }))
    if (kind === 'ask') { rows.push(...natives.map(ask => ({ type: 'native' as const, id: ask.id, at: ask.at, ask }))); rows.sort((a, b) => b.at - a.at) }
    return { kind, rows }
  }).filter(section => section.rows.length > 0)
}
/** 每个群有几个等你拍板的问题。 */
export function askCounts(items: readonly BoardItem[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) if (item.kind === 'ask') counts.set(item.project, (counts.get(item.project) ?? 0) + 1)
  return counts
}
/** 群外的活：有在跑的默认展开，只剩今天结束的默认收起。 */
export const outsideOpen = (runs: readonly Pick<DispatchRun, 'state'>[]) => runs.some(run => run.state === 'running')
/** 「刚刚」「41 分钟前」。 */
export const agoText = (at: number, now: number, t: Text) => now - at < 60_000 ? t('dispatch.just') : t('dispatch.ago', { span: spanText(now - at, t) })

/**
 * 消息流里的一段：一件事（和任务卡说的「一件事」一样，按 taskParts 归）在时间上占的那一段，messages 照时间排。
 * 记下的要求、监控台的话、问进度的话不属于哪件事，留在它出现的位置；最前面没有总指挥开头的那段单独算一段。
 */
export interface GroupTurn {
  readonly key: string
  readonly messages: readonly GroupMessage[]
  /** 已经有总结、后面又说了新事的，缩成一行：总指挥的话和总结。 */
  readonly fold?: { readonly say: GroupMessage; readonly summary: GroupMessage } | undefined
}
/**
 * 所有段的消息接起来就是原来那一串，一条不多、一条不少、顺序不变。
 * 交回得晚的汇报归在旧的那件事里，显示仍在它交回的时间；落在一件事的总结之后时，从它起单独成段，不跟着缩起来。
 */
export function groupTurns(messages: readonly GroupMessage[]): GroupTurn[] {
  const parts = taskParts(messages), open = openAsks(messages)
  const starts = new Map(parts.map(part => [part.id, part])), owner = new Map(parts.flatMap(part => part.messages.map(message => [message.id, part] as const)))
  const spans: { part: (typeof parts)[number] | undefined; messages: GroupMessage[] }[] = []
  for (const message of messages) {
    const begun = starts.get(message.id)
    if (begun || !spans.length) spans.push({ part: begun, messages: [message] })
    else spans.at(-1)!.messages.push(message)
  }
  return spans.flatMap(({ part, messages: span }): GroupTurn[] => {
    const say = span[0]!, summary = span.findLast(message => message.kind === 'summary' && owner.get(message.id) === part)
    // 总结之后又接着做、还没做完的也不缩，出错和没答的问题要看得见。
    if (!part || !summary || part === parts.at(-1) || !taskClosed(part, open)) return [{ key: say.id, messages: span }]
    const late = span.findIndex((message, index) => index > span.indexOf(summary) && owner.has(message.id) && owner.get(message.id) !== part)
    const inside = late < 0 ? span : span.slice(0, late)
    return [{ key: say.id, messages: inside, fold: { say, summary } }, ...(late < 0 ? [] : [{ key: span[late]!.id, messages: span.slice(late) }])]
  })
}

/** 任务卡上的状态牌用哪种样式。 */
export const taskTag = { running: 'run', waiting: 'ask', blocked: 'error', done: 'done', idle: 'stopped' } as const satisfies Record<GroupTask['state'], string>
/** 用户动过的展开或收起：只对同一件事、同一种完成状态有效。 */
export interface CardChoice { readonly id: string; readonly done: boolean; readonly open: boolean }
/** 任务卡展开没有：做完的默认收成一行（有标准没做到或没法核对的除外），没做完的默认展开；换了一件事或这件事有了新动静（做完了、又做起来了）就回到默认。 */
export function cardOpen(task: Pick<GroupTask, 'id' | 'state' | 'acceptance'>, choice?: CardChoice): boolean {
  const done = task.state === 'done'
  // 做完了但有标准没做到或没法核对：照样展开，一眼看得到是哪条。
  const failing = task.acceptance?.items.some(item => item.state === 'unmet' || item.state === 'unsure') === true
  return choice && choice.id === task.id && choice.done === done ? choice.open : !done || failing
}
/** 三家合计花了多少；还没统计出来或是零时为空，不显示。 */
export function tokenSum(tokens: GroupTokens | undefined): number | undefined {
  if (!tokens) return undefined
  const sum = dispatchAgents.reduce((total, agent) => total + (tokens[agent] ?? 0), 0)
  return sum > 0 ? sum : undefined
}
/** 花掉的用量：「1,240 万」「1.2 亿」，不到一万写「不到 1 万」。和上下文大小（countText，「36.3万」）是两种数，写法也分开。 */
export function tokensText(count: number): string {
  if (count < 10_000) return '不到 1 万'
  const wan = Math.round(count / 10_000)
  return wan >= 10_000 ? `${Math.round(wan / 100) / 100} 亿` : `${wan.toLocaleString('en-US')} 万`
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

/** 另开的事还没收尾：没合回，也没说不要。 */
export const thingLive = (thing: Pick<GroupThing, 'state'>) => thing.state !== 'merged' && thing.state !== 'dropped'
export interface GroupFamily {
  /** 只有群，不含另开的事；busy、waiting 把它各件没收尾的事也算上。顺序照接口给的。 */
  readonly roots: readonly GroupInfo[]
  /** 每个群没收尾的事，先开的在前。 */
  readonly live: ReadonlyMap<string, readonly GroupInfo[]>
  /** 每个群已合回和不要了的事，后收尾的在前。 */
  readonly closed: ReadonlyMap<string, readonly GroupInfo[]>
}
/** 接口把群和另开的事放在同一个列表里：这里分开，另开的事归到它的群下面。找不到群的事不列。 */
export function groupFamily(groups: readonly GroupInfo[]): GroupFamily {
  const live = new Map<string, GroupInfo[]>(), closed = new Map<string, GroupInfo[]>()
  const keys = new Set(groups.filter(group => !group.thing).map(group => group.key))
  for (const group of groups) {
    const thing = group.thing
    if (!thing || !keys.has(thing.parent)) continue
    const into = thingLive(thing) ? live : closed
    into.set(thing.parent, [...into.get(thing.parent) ?? [], group])
  }
  for (const list of live.values()) list.sort((a, b) => a.thing!.openedAt - b.thing!.openedAt)
  for (const list of closed.values()) list.sort((a, b) => (b.thing!.closedAt ?? b.thing!.openedAt) - (a.thing!.closedAt ?? a.thing!.openedAt))
  const roots = groups.filter(group => !group.thing).map(group => {
    const mine = live.get(group.key) ?? []
    const busy = group.busy || mine.some(item => item.busy), waiting = group.waiting || mine.some(item => item.waiting)
    return busy === group.busy && waiting === group.waiting ? group : { ...group, busy, waiting }
  })
  return { roots, live, closed }
}
/**
 * 另开的一件事现在的样子：preparing 正在准备；failed 没建成；ask 等你拍板；busy 在干活；done 做完了，可以看改动；idle 没在干；
 * merged、dropped 已经收尾。做完是按最后一条是不是收尾的总结认的。
 */
export type ThingLook = 'preparing' | 'failed' | 'ask' | 'busy' | 'done' | 'idle' | 'merged' | 'dropped'
export function thingLook(info: Pick<GroupInfo, 'busy' | 'waiting' | 'last'> & { readonly thing: Pick<GroupThing, 'state'> }): ThingLook {
  if (info.thing.state !== 'open') return info.thing.state
  return info.waiting ? 'ask' : info.busy ? 'busy' : info.last?.kind === 'summary' ? 'done' : 'idle'
}
/** 一个群现在同时在干几件：群自己那段对话在干算一件，正在准备的也算。 */
export const busyThings = (root: Pick<GroupInfo, 'busy'>, live: readonly GroupInfo[]) => (root.busy ? 1 : 0) + live.filter(item => item.thing?.state === 'preparing' || (item.thing?.state === 'open' && item.busy)).length
/** 总看板、决定记录、每日小结里一条是哪来的：另开的事写成「群名 · 事名」。 */
export const projectLabel = (item: { readonly projectName: string; readonly thing?: ThingRef | undefined }) => item.thing ? `${item.projectName} · ${item.thing.title}` : item.projectName
/** 一个问题是哪段对话里的哪条消息：不同的事消息编号可能相同，要连对话一起认。 */
export const askKey = (item: { readonly project: string; readonly thing?: ThingRef | undefined; readonly source: { readonly id: string } }) => JSON.stringify([item.thing?.key ?? item.project, item.source.id])
/** 点开一条要去的那段对话：另开的事去它自己的，其余去群里。 */
export const targetKey = (item: { readonly project: string; readonly thing?: ThingRef | undefined }) => item.thing?.key ?? item.project
