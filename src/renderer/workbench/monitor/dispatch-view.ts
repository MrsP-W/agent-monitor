import type { DispatchRun, DispatchSnapshot, DispatchStep } from '../../../shared/dispatch.ts'
import type { WorkbenchKey } from '../locales/workbench.ts'
import type { MonitorAgent, MonitorSession, MonitorStep, MonitorUsageSnapshot } from './model.ts'
import { projectPath } from './project-usage.ts'
import { quotaSlots } from './usage-alerts.ts'

/** 调度页：把派活记录、会话清单和拆活清单整理成页面要画的样子。这里不碰界面，也不取数。 */

type Text = (key: WorkbenchKey, params?: Record<string, unknown>) => string
type PlanStep = NonNullable<MonitorSession['plan']>[number]

export const DISPATCH_ORDER = ['codex', 'antigravity', 'claude'] as const
/** 出错、停下的活在「在做」那一段里留多久。 */
export const RECENT_END_MS = 30 * 60_000
/** 多久没动静才提醒。 */
export const STALL_MS = 10 * 60_000
/** 和派活记录只列最近 24 小时一致，搁下很久的清单不算项目。 */
const DAY_MS = 24 * 60 * 60_000

export type ItemState = 'wait' | 'error' | 'run' | 'stopped' | 'queue' | 'done'
export type ProjectState = 'wait' | 'error' | 'run' | 'idle' | 'done'
const STATE_ORDER: readonly ItemState[] = ['wait', 'error', 'run', 'stopped', 'queue', 'done']

/** 对话需要负责人处理的一件事：待回答、待批准，或对话自己出错停下。 */
export interface SessionNeed {
  readonly sessionId: string
  readonly kind: 'wait' | 'error'
  readonly text: string
  /** 没记下时间时为 null。 */
  readonly at: number | null
  /** 原生选择题、批准卡的编号，跳回时用来核对。 */
  readonly decisionId?: string | undefined
}

export interface ViewStep { readonly at: number; readonly text: string }

export interface DispatchItem {
  readonly key: string
  readonly agent: MonitorAgent
  readonly state: ItemState
  /** 归到做完里的活，是出错还是被停下的。 */
  readonly ended?: 'failed' | 'stopped' | undefined
  readonly title: string
  /** 此刻在干什么，一句大白话。 */
  readonly now: string
  readonly model: string
  readonly projectKey?: string | undefined
  readonly startedAt?: number | undefined
  readonly endedAt?: number | undefined
  readonly lastAt?: number | undefined
  /** 没动静的分钟数，只在该提醒时有。 */
  readonly stalled?: number | undefined
  readonly files?: number | undefined
  /** 按时间升序。 */
  readonly steps: readonly ViewStep[]
  readonly run?: DispatchRun | undefined
  /** 能跳回去的对话。 */
  readonly session?: MonitorSession | undefined
  readonly need?: SessionNeed | undefined
}

export interface DispatchProject {
  readonly key: string
  readonly letter: string
  readonly name: string
  readonly dir: string
  readonly session?: MonitorSession | undefined
  readonly state: ProjectState
  readonly need?: SessionNeed | undefined
  /** 清单每一步一格；没有清单时为空，不画进度。 */
  readonly plan: readonly ItemState[]
  readonly done: number
  readonly startedAt: number
  readonly items: readonly DispatchItem[]
}

export interface DispatchColumn {
  readonly agent: MonitorAgent
  readonly no: string
  /** 等你、出错、在做、停了、排队，按这个顺序。 */
  readonly items: readonly DispatchItem[]
  readonly done: readonly DispatchItem[]
  /** 本周剩余百分比；没有数据时不画。 */
  readonly left?: number | undefined
}

export interface DispatchView {
  readonly projects: readonly DispatchProject[]
  readonly columns: readonly DispatchColumn[]
  readonly needs: readonly DispatchProject[]
  readonly counts: { readonly need: number; readonly run: number; readonly done: number; readonly idle: number }
  readonly letters: ReadonlyMap<string, string>
}

export interface DispatchInput {
  readonly now: number
  readonly snapshot: DispatchSnapshot | null | undefined
  /** 已启用助手的会话清单。 */
  readonly sessions: readonly MonitorSession[]
  /** 正在跑的会话编号。 */
  readonly running: ReadonlySet<string>
  readonly needs: readonly SessionNeed[]
  readonly agents: readonly MonitorAgent[]
  readonly usage?: MonitorUsageSnapshot | undefined
  /** 上一次分配的字母牌，保证刷新时不跳。 */
  readonly letters?: ReadonlyMap<string, string> | undefined
  readonly nameOf: (session: MonitorSession) => string
  readonly t: Text
}

const uuid = (id: string) => id.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/giu)?.at(-1)?.toLowerCase()
const tail = (path: string) => path.split(/[/\\]/u).findLast(part => part.length > 0) ?? ''
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()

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
  if (said < 0) return phrase(merged.at(-1)!, running, t)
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

/** 新项目按开始时间接着往后领字母，已有的不动。超过 26 个接着用 AA、AB。 */
export function assignLetters(previous: ReadonlyMap<string, string> | undefined, keys: readonly string[]): Map<string, string> {
  const next = new Map<string, string>()
  for (const key of keys) { const kept = previous?.get(key); if (kept) next.set(key, kept) }
  const taken = new Set(next.values())
  const name = (index: number): string => index < 26 ? String.fromCharCode(65 + index) : name(Math.floor(index / 26) - 1) + String.fromCharCode(65 + index % 26)
  let cursor = 0
  for (const key of keys) {
    if (next.has(key)) continue
    while (taken.has(name(cursor))) cursor++
    next.set(key, name(cursor)); taken.add(name(cursor))
  }
  return next
}

/** 本周剩余；Antigravity 取 Gemini 那组。过期的数不当成现在的画。 */
export function weekLeft(usage: MonitorUsageSnapshot | undefined, agent: MonitorAgent, now: number): number | undefined {
  const slot = quotaSlots(usage?.[agent], now).find(item => item.window === 'week' && (agent !== 'antigravity' || !item.group || item.group === 'Gemini'))
  return slot?.state === 'live' && !slot.stale ? Math.round(slot.left) : undefined
}

function sessionSteps(session: MonitorSession): DispatchStep[] {
  return session.steps.filter(step => step.atRecorded !== false).map((step: MonitorStep) => step.note ? { at: step.at, kind: 'say', text: step.note } : {
    at: step.at, kind: step.action === 'read' ? 'read' : step.action === 'command' ? 'command' : 'edit',
    text: step.action === 'command' ? step.command ?? step.label : step.label,
    ...(step.status === 'done' ? { ok: true } : step.status === 'error' ? { ok: false } : {}),
  })
}
const isMain = (session: MonitorSession) => session.agent === 'claude' && session.surface !== 'subagent' && !session.parentId && !session.nonInteractive
const lastAt = (session: MonitorSession) => session.activityAt ?? session.lastRecordedAt ?? session.steps.at(-1)?.at ?? session.startedAt
function turnStart(session: MonitorSession): number | undefined {
  if (session.openTurnStart === undefined || session.openTurnStart < 0) return undefined
  const step = session.steps[session.openTurnStart]
  return step && step.atRecorded !== false ? step.at : undefined
}

export function dispatchView(input: DispatchInput): DispatchView {
  const { now, sessions, running, agents, t } = input
  const runs = (input.snapshot?.runs ?? []).filter(run => agents.includes(run.agent))
  const mains = agents.includes('claude') ? sessions.filter(isMain) : []
  const byUuid = new Map<string, MonitorSession>()
  for (const session of mains) { byUuid.set(session.id.toLowerCase(), session); const id = uuid(session.id); if (id) byUuid.set(id, session) }
  const needOf = new Map<string, SessionNeed>()
  // 一个对话同时有几件事时，先说等回答的，再说最近的。
  for (const need of input.needs) {
    const prior = needOf.get(need.sessionId)
    if (!prior || (need.kind === 'wait' && prior.kind !== 'wait') || (need.kind === prior.kind && (need.at ?? 0) > (prior.at ?? 0))) needOf.set(need.sessionId, need)
  }

  // 子代理在跑时，主对话自己闲着也算在做。
  const byId = new Map(sessions.map(session => [session.id, session]))
  const rootOf = (session: MonitorSession) => {
    let parent: MonitorSession | undefined = session
    for (const seen = new Set<string>(); parent?.parentId && !seen.has(parent.id);) { seen.add(parent.id); parent = byId.get(parent.parentId) }
    return parent
  }
  const helpers = agents.includes('claude') ? sessions.filter(session => session.agent === 'claude' && !isMain(session) && !session.nonInteractive && running.has(session.id)) : []
  const helped = new Set(helpers.map(session => rootOf(session)?.id))

  type Draft = { key: string; name: string; dir: string; session?: MonitorSession; startedAt: number; runs: DispatchRun[] }
  const drafts = new Map<string, Draft>()
  const ownerOf = (run: DispatchRun) => run.session ? byUuid.get(run.session.toLowerCase()) : undefined
  for (const run of runs) {
    const session = ownerOf(run)
    const dir = session ? session.cwd : projectPath(run.dir)
    const key = session ? 'session:' + session.id : 'dir:' + dir
    let draft = drafts.get(key)
    if (!draft) drafts.set(key, draft = { key, name: session ? input.nameOf(session) : tail(dir) || dir, dir: tail(session ? projectPath(dir) : dir), ...(session && { session }), startedAt: session?.startedAt ?? run.startedAt, runs: [] })
    if (!session) draft.startedAt = Math.min(draft.startedAt, run.startedAt)
    draft.runs.push(run)
  }
  for (const session of mains) {
    const key = 'session:' + session.id
    if (drafts.has(key)) continue
    if (running.has(session.id) || helped.has(session.id) || needOf.has(session.id) || (now - lastAt(session) < DAY_MS && session.plan?.some(step => step.status !== 'completed'))) {
      drafts.set(key, { key, name: input.nameOf(session), dir: tail(projectPath(session.cwd)), session, startedAt: session.startedAt, runs: [] })
    }
  }
  const ordered = [...drafts.values()].sort((a, b) => a.startedAt - b.startedAt || a.key.localeCompare(b.key))
  const letters = assignLetters(input.letters, ordered.map(draft => draft.key))

  const itemsOf = new Map<string, DispatchItem[]>()
  const all: DispatchItem[] = []
  const add = (item: DispatchItem) => { all.push(item); if (item.projectKey) itemsOf.set(item.projectKey, [...itemsOf.get(item.projectKey) ?? [], item]) }
  const agentName = (agent: MonitorAgent) => t(agent === 'codex' ? 'monitor.codex' : agent === 'claude' ? 'monitor.claude' : 'monitor.ag')

  for (const draft of ordered) {
    for (const run of draft.runs) {
      const ended = run.endedAt ?? run.lastAt
      const recent = now - ended < RECENT_END_MS
      const failed = run.state === 'failed' || run.state === 'lost'
      const state: ItemState = run.state === 'running' ? 'run' : failed && recent ? 'error' : run.state === 'stopped' && recent ? 'stopped' : 'done'
      const steps = plainSteps(run.steps, t, true, run.state === 'running')
      add({
        key: 'run:' + run.id, agent: run.agent, state, ...(failed ? { ended: 'failed' as const } : run.state === 'stopped' ? { ended: 'stopped' as const } : {}),
        title: run.title, model: modelName(run.model), projectKey: draft.key, startedAt: run.startedAt, ...(run.state !== 'running' && { endedAt: ended }), lastAt: run.lastAt,
        now: nowText(run.steps, t, run.state === 'running') || (run.state === 'running' ? t('dispatch.now.none') : ''),
        stalled: stalledMinutes(run, now), files: run.files || undefined, steps, run, session: draft.session,
      })
    }
    const session = draft.session
    if (!session) continue
    const plan = session.plan ?? []
    const need = needOf.get(session.id)
    // 同时有几步在进行时，Claude 这件活先说它自己手上的那一步。
    const current = plan.find(step => step.status === 'in_progress' && step.owner === 'claude') ?? plan.find(step => step.status === 'in_progress')
    const live = running.has(session.id)
    if (need || live) {
      const raw = sessionSteps(session)
      const title = !current ? draft.name : need || current.owner === 'claude' ? current.text : t('dispatch.handoff', { agent: agentName(current.owner), title: current.text })
      add({
        key: 'session:' + session.id, agent: 'claude', state: need ? need.kind : 'run', title, model: '', projectKey: draft.key,
        startedAt: turnStart(session), lastAt: need?.at ?? lastAt(session),
        now: need ? t(need.kind === 'wait' ? 'dispatch.now.wait' : 'dispatch.now.error', { text: firstSentence(need.text) }) : nowText(raw.slice(-6), t) || t('dispatch.now.none'),
        steps: plainSteps(raw.slice(-40), t, false), files: session.files.length || undefined, session, need,
      })
    }
    // 没列清单的对话这一轮做完后，主对话本身算一件，项目页里不会空着。
    if (!need && !live && !helped.has(session.id) && !plan.length) {
      const raw = sessionSteps(session)
      add({ key: 'session:' + session.id, agent: 'claude', state: 'done', title: draft.name, now: '', model: '', projectKey: draft.key, startedAt: turnStart(session), endedAt: lastAt(session),
        steps: plainSteps(raw.slice(-40), t, false, false), files: session.files.length || undefined, session })
    }
    plan.forEach((step: PlanStep, index) => {
      if (step.status === 'pending' && agents.includes(step.owner)) add({ key: `plan:${draft.key}:${index}`, agent: step.owner, state: 'queue', title: step.text, now: '', model: '', projectKey: draft.key, steps: [], session })
      if (step.status === 'completed' && step.owner === 'claude') add({ key: `plan:${draft.key}:${index}`, agent: 'claude', state: 'done', title: step.text, now: '', model: '', projectKey: draft.key, steps: [], session, ...(step.doneAt !== undefined && { endedAt: step.doneAt }) })
    })
  }
  // 正在跑的子代理各算一件，挂在主对话的项目下。
  for (const session of helpers) {
    const parent = rootOf(session)
    const projectKey = parent && parent !== session && drafts.has('session:' + parent.id) ? 'session:' + parent.id : undefined
    const raw = sessionSteps(session)
    add({ key: 'session:' + session.id, agent: 'claude', state: 'run', title: input.nameOf(session), model: '', projectKey, startedAt: session.startedAt, lastAt: lastAt(session),
      now: nowText(raw.slice(-6), t) || t('dispatch.now.none'), steps: plainSteps(raw.slice(-40), t, false), files: session.files.length || undefined, session: parent !== session ? parent : undefined })
  }

  const projects: DispatchProject[] = ordered.map(draft => {
    const items = itemsOf.get(draft.key) ?? []
    const need = draft.session && needOf.get(draft.session.id)
    const plan = draft.session?.plan ?? []
    // 卡住的只标一格：Claude 自己手上的那一步，没有就标第一格在进行的。
    const held = need && (plan.find(step => step.status === 'in_progress' && step.owner === 'claude') ?? plan.find(step => step.status === 'in_progress'))
    const busy = (draft.session && (running.has(draft.session.id) || helped.has(draft.session.id))) || draft.runs.some(run => run.state === 'running')
    const state: ProjectState = need ? need.kind : busy ? 'run' : plan.some(step => step.status !== 'completed') ? 'idle' : 'done'
    return {
      key: draft.key, letter: letters.get(draft.key)!, name: draft.name, dir: draft.dir, session: draft.session, state, need, startedAt: draft.startedAt,
      plan: plan.map(step => step.status === 'completed' ? 'done' : step.status === 'pending' ? 'queue' : step === held ? need!.kind : 'run'),
      done: plan.filter(step => step.status === 'completed').length,
      items: sortItems(items),
    }
  })
  const columns: DispatchColumn[] = DISPATCH_ORDER.filter(agent => agents.includes(agent)).map(agent => {
    const mine = all.filter(item => item.agent === agent)
    return {
      agent, no: `0${DISPATCH_ORDER.indexOf(agent) + 1}`, left: weekLeft(input.usage, agent, now),
      items: sortItems(mine.filter(item => item.state !== 'done')),
      // 清单里做完的步骤没有时间，算进来；派出去的活只算今天交回的。
      done: mine.filter(item => item.state === 'done' && (item.endedAt === undefined || sameDay(item.endedAt, now))).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)),
    }
  })
  const count = (state: ProjectState) => projects.filter(project => project.state === state).length
  return {
    projects, columns, letters, needs: projects.filter(project => project.need).sort((a, b) => (a.state === 'wait' ? 0 : 1) - (b.state === 'wait' ? 0 : 1) || (a.need!.at ?? 0) - (b.need!.at ?? 0)),
    counts: { need: count('wait') + count('error'), run: count('run'), done: count('done'), idle: count('idle') },
  }
}

export function sortItems(items: readonly DispatchItem[]): DispatchItem[] {
  return [...items].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state)
    || (a.state === 'done' ? (b.endedAt ?? 0) - (a.endedAt ?? 0) : (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)))
}

/** 一列里各状态有几件：「等你 1 · 在做 1 · 排队 3」。 */
export function stateCounts(items: readonly DispatchItem[]): { state: ItemState; count: number }[] {
  return STATE_ORDER.map(state => ({ state, count: items.filter(item => item.state === state).length })).filter(entry => entry.count > 0)
}

/** 把现有卡点和出错清单（和左栏「等你决定」、托盘同一份）整理成每个对话需要处理的事。 */
export function sessionNeeds(
  issues: readonly { readonly session: { readonly id: string }; readonly issue: { readonly id?: string | undefined; readonly kind: 'error' | 'approval'; readonly at: number; readonly timeRecorded?: boolean | undefined; readonly label?: string | undefined } }[],
  points: readonly { readonly kind: string; readonly session?: { readonly id: string } | undefined; readonly text: string; readonly decisionId?: string | undefined; readonly approval?: unknown }[],
): SessionNeed[] {
  return issues.map(({ session, issue }) => {
    const point = issue.kind === 'approval' ? points.find(item => item.session?.id === session.id && (item.approval === issue || item.decisionId === issue.id)) : undefined
    return {
      sessionId: session.id, kind: issue.kind === 'approval' ? 'wait' as const : 'error' as const,
      text: point?.text || issue.label || '', at: issue.timeRecorded === false ? null : issue.at,
      ...(point?.kind === 'native' && { decisionId: point.decisionId }),
    }
  })
}

/** 「gpt-6.3-astra」写成「GPT-6.3 Astra」，「claude-opus-5-5-high」写成「Claude Opus 5.5」。 */
export function modelName(id: string): string {
  const words = id.replace(/-(?:low|medium|high|xhigh|max)$/u, '').replace(/(\d)-(?=\d)/gu, '$1.').split('-').filter(Boolean)
  if (words[0] === 'gpt' && words[1]) words.splice(0, 2, `GPT-${words[1]}`)
  return words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/** 「41 分」「1 小时 12 分」。 */
export function spanText(ms: number, t: Text): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return t('dispatch.time.under')
  const hours = Math.floor(minutes / 60)
  return hours ? t('dispatch.time.hours', { h: hours, m: minutes % 60 }) : t('dispatch.time.minutes', { m: minutes })
}
export function clockText(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
