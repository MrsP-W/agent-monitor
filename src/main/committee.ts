import { compareWaitingOrder } from '../shared/waiting-order.ts'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, constants, copyFile, mkdir, open, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { daysSince, docsNewer, invalidReview, projectWait, resumeDoneText, resumeText, waitText, underway, type ProjectProgress, openingText, buildProblems, buildSteps, canAddNote, canGoWithout, clashes, committeeFocus, maxResearch, maxNote, maxNotes, agentNames, type BotKind, committeeAgents as agents, modelText, nameProblem, onlyMerge, releases, type CommitteeAgent as Agent, type CommitteeCase, type CommitteeSnapshot } from '../shared/committee.ts'
import { maxGroupFiles, maxGroupText, type AgentQuota, type RolesSnapshot } from '../shared/dispatch.ts'
import { firstSentence } from '../renderer/workbench/monitor/dispatch-view.ts'
import { uuid } from './chat-cli.ts'
import { BuildError, buildStep, ownsFolder, updateStaff } from './committee-build.ts'
import { readProgress } from './committee-progress.ts'
import { DraftFiles, privateFile, type GroupAttachInput } from './committee-files.ts'
import type { Waiting } from './reminders.ts'
import { recordWrites } from './write-gate.ts'
import { assessment, changeBot, proposal, questions, record, stageCriteria, validText, validTrial, type Reports } from './committee-proposal.ts'
import { carbon, evaluate, Exhausted, MeetingProcess, prepare, scope, researchRules, sources, synthesis } from './committee-run.ts'
import { firstLookup, ResearchJob, researchPath, validLookup, validResearch, type Lookup } from './committee-research.ts'
import { isExplainSensitive } from './explain-sensitive.ts'
import type { MeetingHost } from './committee-run.ts'
import type { Broken } from './project-store.ts'
import { roleDefaults, type Roles } from './roles.ts'

interface Options extends MeetingHost {
  store: string
  sensitiveWords?: () => readonly string[]
  shutdownMs?: number
  openResearch?: () => Duplex
  quotas: () => Promise<AgentQuota[]>
  findSession: (dir: string, refresh: boolean, /** 只认这个时间以后新开的。 */ since?: number) => Promise<{ id: string; /** exact 时认不准是哪个标签页的就不打开，回 'tab'。 */ open: (exact: boolean) => Promise<boolean | 'tab'> } | undefined>
  openExternal: (url: string) => Promise<void>
  openPath: (dir: string) => Promise<string>
  roles: Pick<Roles, 'read' | 'supported'>
  folders: () => Promise<string[]>
  now?: () => number
  changed: () => void
  /** 出错了。等他定的在 waiting() 里，由提醒名单统一弹；listed 是出错的这一件名单里也有。 */
  notify: (id: string, title: string, body: string, listed?: boolean) => void
}

interface Saved extends Omit<CommitteeCase, 'merger' | 'views'> {
  /** 只有亲手选过型号的岗位，交接时才指定模型。 */
  pinned?: BotKind[]
  parked?: 'scoping' | 'confirming'
  lookup?: Lookup
  /** 建到一半退回过的目录，换过名字的都记着，同一立项可以接着用；用之前会核对文件夹里的立项标记。 */
  returnedDirs?: string[]
  /** 7.4.0 和更早的版本批准时存下的那一段，原样留着：里面有每个阶段的验收记录和结项时间。 */
  formerApproval?: Record<string, unknown>
  /** 这里存的是相对位置，给界面时只留名字。 */
  files: string[]
  reports: Reports
  missing: Agent[]
  substitute?: true
  revision?: string
  lastAttempt?: number
  /** 上次是读数说还有额度才试的。仍用完就半小时后再试：读数不含单个模型的上限。 */
  trusted?: true
  /** 在这台电脑上开的工，因为退出停下时下次打开自己接着做。从备份取回的、没做成的、旧版留下的没有这个标记，等他点继续。 */
  auto?: true
  /** 改版时有过认不出的亲选。从那以后新出现的分歧都请他选，不替他按推荐定。 */
  unsure?: true
  /** 当前等待轮次标记与进入等待的时间，用于各入口统一按等得最久排序。 */
  waitingRound?: string
  waitingAt?: number
}

/** 解析路径的规范实路径；目标或尾部子目录不存在时沿最近存在的祖先解析，避免 macOS 符号链接前缀失配。 */
async function canonicalPath(target: string): Promise<string> {
  let current = resolve(target)
  const tail: string[] = []
  while (true) {
    try {
      const real = await realpath(current)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(target)
      tail.push(basename(current))
      current = parent
    }
  }
}

function pathInside(parent: string, target: string): boolean {
  const rel = relative(parent, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 递归检查立项记录目录：任意深度存在 .git（文件、目录或链接）或任一目录读不全时返回 true，阻止删除。 */
async function hasGitOrUnreadable(root: string): Promise<boolean> {
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()!
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (current === root && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
      return true
    }
    for (const entry of entries) {
      if (entry.name === '.git') return true
      if (entry.isDirectory()) stack.push(join(current, entry.name))
    }
  }
  return false
}

/** 项目文件夹被删掉或移走了。上一层也不在的多半是硬盘没插，不算。 */
const vanished = async (dir: string) => await stat(dir).then(() => false, error => error.code === 'ENOENT') && await stat(dirname(dir)).then(() => true, () => false)

const merger = (item: Saved) => item.substitute ? 'codex' : 'claude'
function visible(saved: Saved): CommitteeCase {
  const { lookup, parked, pinned, returnedDirs, formerApproval, files, reports, substitute, revision, lastAttempt, trusted, auto, unsure, waitingRound, waitingAt, ...item } = saved
  return structuredClone({ ...item, files: files.map(path => basename(path)), views: reports, merger: merger(saved) })
}

function pinModel(item: Saved, kind: unknown, change: unknown) {
  const pinned = (item.pinned ?? []).filter(k => k !== kind)
  if (record(change) && change.model) pinned.push(kind as BotKind)
  item.pinned = pinned
}

/** 额度不够就等，恢复了自己接着做；不想等的，页面上可以点「先由两家评估」。 */
function shortage(item: Saved, missing: Agent[], now: number) {
  delete item.merging
  item.stage = 'waiting'
  item.lastAttempt ??= now
  item.missing = missing
}

/**
 * 分歧先按推荐选好，他亲手选过的留着。没记过谁选的是旧记录，那时都是他选的。
 * 改版后他选过的那一处对不上了，不能悄悄换成推荐：没了的选法、说不清是不是同一处的新分歧都空着，请他再选。
 */
function fillPicks(item: Saved, old?: Saved['proposal']) {
  const disputes = item.proposal?.disputes ?? [], own = item.chosen ?? Object.keys(item.picks)
  const chosen = own.filter(id => disputes.some(d => d.id === id && d.options.some(option => option.id === item.picks[id])))
  // 上一版还欠着没选的也算：再改一版不能就当他选过了。
  if (old && (own.some(id => !chosen.includes(id)) || old.disputes.some(d => !item.picks[d.id]))) item.unsure = true
  item.picks = Object.fromEntries(disputes.flatMap(({ id, options }) => {
    const known = old?.disputes.some(d => d.id === id)
    if (!chosen.includes(id) && (own.includes(id) || (known ? !item.picks[id] : old && item.unsure))) return []
    const pick = chosen.includes(id) ? item.picks[id] : options.find(option => option.recommended)?.id
    return pick ? [[id, pick]] : []
  }))
  item.chosen = chosen
}

/** 因为退出停在半路的，重新打开后不用他点，自己接着做。没做成的不算，要他看过再说。 */
const halted = (item: Saved) => item.auto === true && (item.paused === true && !item.trouble || item.build?.broken === 'quit')

/** quit 是退出停下的；修改到一半的留着原样，下次打开重做这一次。 */
function interrupted(item: Saved, quit = false) {
  delete item.since
  if (quit && item.revising) return true
  if (item.stage === 'building' && item.build && !item.build.broken) {
    item.build.broken = 'quit'
    if (quit) item.auto = true
    delete item.build.detail
  } else if (item.revising) {
    delete item.revising
    delete item.reviseWaiting
    if (item.revision !== undefined) item.reviseKept = item.revision
    delete item.revision
    item.reviseFailed = true
  } else if (!item.paused && (item.stage === 'preparing' || item.stage === 'scoping' || item.stage === 'meeting')) {
    item.paused = true
    if (quit) item.auto = true
    delete item.merging
  } else return false
  return true
}

/** 7.4.0 和更早的版本建项目分五步，后两步是建群和派第一件事，approved.step 记着做到第几阶段。改成现在的样子，读过再存就是新格式。 */
function upgrade(item: Saved) {
  // 那时没有问题要答、只等确认调研的，也停在 asking。
  if (item.stage === 'asking' && Array.isArray(item.questions) && !item.questions.length) item.stage = validResearch(item.research) && item.research.state === 'draft' ? 'confirming' : 'scoping'
  // 8.6.0 和更早的版本额度不够时停下来问要不要等，分歧也要他逐项选。停着的分不清是不是从备份取回的，等他点一次继续。
  if (item.stage as string === 'short') Object.assign(item, { stage: item.seats.length ? 'meeting' : 'preparing', paused: true, trouble: true })
  if (item.chosen !== undefined && !Array.isArray(item.chosen)) delete item.chosen
  if (item.proposal && (item.stage === 'ready' || item.stage === 'shelved') && Array.isArray(item.proposal.disputes) && record(item.picks)) {
    if (!item.chosen) fillPicks(item)
    // 选的不是推荐的，只能是他选的：退回旧版选过再升级时没有记下来。
    else for (const { id, options } of item.proposal.disputes) if (!item.chosen.includes(id) && options.some(option => option.id === item.picks[id] && !option.recommended)) item.chosen.push(id)
  }
  const a = item.approved as (NonNullable<Saved['approved']> & { step?: unknown; key?: unknown }) | undefined, b = item.build
  if (!record(a) || a.step === undefined) return
  item.formerApproval ??= structuredClone(a) as Record<string, unknown>
  delete a.step
  delete a.key
  delete (a as { progress?: unknown }).progress
  if (!record(b)) return
  // 已经开工的算交接过，不再催他交给 Claude。没建完的从写文档接着做：那时没有员工配置和项目进度。
  if (item.stage === 'started' && b.done === 5) { b.done = buildSteps.length; a.handoff ??= { openedAt: a.at } }
  else if (item.stage === 'building' && Number.isInteger(b.done) && b.done > 1 && b.done < 5) b.done = 1
}

function restored(item: Saved, id: string) {
  upgrade(item)
  if (item.id !== id || !validText(item.idea, maxGroupText) || !Number.isFinite(item.at) ||
    !['preparing', 'asking', 'scoping', 'confirming', 'researching', 'waiting', 'meeting', 'ready', 'shelved', 'building', 'started'].includes(item.stage) ||
    !record(item.replies) || !record(item.picks) || !record(item.reports) ||
    !Array.isArray(item.files) || !Array.isArray(item.answers) || !Array.isArray(item.questions) ||
    !Array.isArray(item.missing) || !item.missing.every(a => agents.includes(a)) ||
    !Array.isArray(item.seats) || !item.seats.every(s => agents.includes(s.agent) && (s.state !== 'done' || item.reports[s.agent]))) return false
  if (item.questions.some(q => !uuid(q.id)) || item.answers.some(a => !validText(a, 200)) ||
    item.seats.some(s => !['reading', 'done', 'absent'].includes(s.state) || typeof s.model !== 'string') ||
    Object.keys(item.reports).some(key => !agents.some(a => a === key)) ||
    Object.values(item.replies).some(a => !validText(a, 200)) || item.files.some(path => typeof path !== 'string') ||
    (item.notes !== undefined && !(Array.isArray(item.notes) && item.notes.every(note => record(note) && Number.isFinite(note.at) && validText(note.text, maxNote))))) return false
  questions(item)
  if (!validResearch(item.research)) delete item.research
  if (item.stage !== 'researching' || item.research?.state !== 'running' || !validLookup(item.lookup)) delete item.lookup
  if ((item.stage === 'confirming' || item.parked === 'confirming') && item.research?.state !== 'draft') return false
  if (item.parked && (item.stage !== 'shelved' || !['scoping', 'confirming'].includes(item.parked))) return false
  if (item.proposal?.trial !== undefined && !validTrial(item.proposal.trial)) delete item.proposal.trial
  if (item.trying !== undefined && !(item.stage === 'shelved' && item.proposal?.trial && Number.isFinite(item.trying?.at) && Number.isFinite(item.trying.until))) delete item.trying
  if (item.tried !== undefined && !(Number.isFinite(item.tried?.at) && typeof item.tried.tool === 'string')) delete item.tried
  if (item.approved?.release !== undefined && !releases.includes(item.approved.release)) delete item.approved.release
  if (item.approved?.since !== undefined && !Number.isFinite(item.approved.since)) delete item.approved.since
  if (item.release !== undefined && !releases.includes(item.release)) delete item.release
  if (item.reviseWaiting !== undefined && !(item.revising && Array.isArray(item.reviseWaiting) && item.reviseWaiting.length && item.reviseWaiting.every(a => agents.includes(a)))) delete item.reviseWaiting
  if (item.resume !== undefined && !(item.resume === 'scoping' && item.stage === 'waiting')) delete item.resume
  if (item.waitingRound !== undefined && typeof item.waitingRound !== 'string') delete item.waitingRound
  if (item.waitingAt !== undefined && (!Number.isFinite(item.waitingAt) || item.waitingAt <= 0)) delete item.waitingAt
  for (const report of Object.values(item.reports)) assessment(report)
  const approved = item.stage === 'building' || item.stage === 'started'
  if (approved || item.approved) {
    const a = item.approved, b = item.build
    if (!a || !Number.isFinite(a.at) || typeof a.name !== 'string' || nameProblem(a.name) ||
      !isAbsolute(a.dir) || basename(a.dir) !== a.name || join(dirname(a.dir), a.name) !== a.dir ||
      (a.docsAt !== undefined && !Number.isFinite(a.docsAt)) || (a.handoff && (!Number.isFinite(a.handoff.openedAt) || a.handoff.session !== undefined && typeof a.handoff.session !== 'string' ||
        a.handoff.toldAt !== undefined && !Number.isFinite(a.handoff.toldAt)))) return false
    if (approved && (!b || !Number.isInteger(b.done) || b.done < 0 || b.done > buildSteps.length ||
      (b.broken !== undefined && !buildProblems.includes(b.broken)) ||
      (item.stage === 'started') !== (b.done === buildSteps.length))) return false
  }
  if (approved || item.stage === 'ready' || item.stage === 'shelved' && !item.parked) {
    const p = item.proposal
    if (!p?.days || !Number.isInteger(p.version) || !validText(p.title, 40) ||
      !p.milestones?.length || !p.bots?.length || !p.bots.some(bot => bot.kind === 'lead') ||
      !p.disputes.every(d => uuid(d.id) && Number.isInteger(d.step) && d.options.every(o => uuid(o.id) && Array.isArray(o.by))) ||
      !p.milestones.every(m => uuid(m.id) && Number.isInteger(m.day)) ||
      ![p.milestones, p.bots, p.spares, p.done, p.skip, p.deliver, p.disputes, p.opinions, p.absent, p.changes, p.risks].every(Array.isArray)) return false
    for (const milestone of p.milestones) stageCriteria(milestone.pass)
  }
  return true
}

export function validCase(value: unknown, id: string) {
  if (!record(value)) return false
  try { return restored(value as unknown as Saved, id) } catch { return false }
}

function members(settings: RolesSnapshot | null) {
  const codex = (settings?.roles.find(role => role.id === 'codex-read') ?? roleDefaults['codex-read']).model
  return agents.map(agent => {
    const id = agent === 'claude' ? 'fable' : agent === 'codex' ? codex : 'gemini-4-carbon'
    const model = settings?.models[agent].find(m => m.id === id)?.name ?? (agent === 'antigravity' ? carbon : id)
    return { agent, model }
  })
}

const unreadable = (id: string, what: string, effect: string): Broken => ({ state: 'broken', id: `committee/${id}/case.json`, what, effect })

const day = 86_400_000, minute = 60_000, retryUnknown = 30 * minute
const running = (item: Saved) => !item.paused && (item.stage === 'preparing' || item.stage === 'scoping' || item.stage === 'meeting')
const queued = (item: Saved) => item.stage === 'researching' && item.research?.state !== 'running'
const editable = (item: Saved) => !item.revising && (item.stage === 'ready' || item.stage === 'shelved')
/** 提醒和菜单栏里说是哪一份。名字太长，后面要他做什么就被截掉了。 */
const called = (item: Saved) => `「${firstSentence(item.approved?.name ?? item.proposal?.title ?? item.idea, 20).replace(/[。！？；!?;.]+$/u, '')}」`
const unrevised = (item: Saved) => ({ title: called(item) + '的立项书没改成', body: '还是上一版，你写的修改意见留着。可以点「提出修改」再交一次，或者就按这一版批准。' })

/** 他不动手就没法往下走的，要他做什么。正在评估、正在修改、正在建、等额度自己恢复的、退出过正要自动接着做的，都不算；搁置的是他自己放下的，也不算。 */
function waitsFor(item: Saved, now: number): { round: string; title: string; body: string; at?: number } | undefined {
  const { stage, build, questions, missing = [], proposal } = item, name = called(item)
  if (item.revising || halted(item)) return
  if (item.paused) return { round: 'paused:' + stage, title: name + '的评估停在半路',
    body: `这次没评估成，做完的都留着。点「${stage !== 'meeting' ? '继续' : item.seats.length && item.seats.every(seat => seat.state !== 'reading') ? '继续汇总' : '继续评估'}」接着做。` }
  if (build?.broken) return { round: `broken:${build.done}:${build.broken}`, title: name + '没建成，停在半路', body: build.detail ?? '打开看看停在哪一步，处理好以后点「继续创建」。' }
  if (stage === 'started' && !item.approved!.handoff) return { round: 'handoff', title: name + '的项目文档写好了', body: '看过以后，点「交给 Claude」开工。' }
  if (stage === 'confirming') return {
    round: 'confirming', title: name + '等你确认调研问题',
    body: '可以改好问题再发给 Gemini，也可以跳过调研直接评估。',
  }
  if (stage === 'asking') return { round: 'asking:' + questions[0]!.id, title: `${name}有 ${questions.length} 个问题要你答`, body: '没选的问题由委员会决定。' }
  if (item.trying && !item.trying.enough && item.trying.until <= now) return { round: 'trial:' + item.trying.until, at: item.trying.until,
    title: name + '试用到期，等你定', body: '现成的办法够用，就不立项了；不够用，再回来批准。' }
  if (stage !== 'ready') return
  if (item.reviseFailed) return { round: `ready:${proposal!.version}:failed`, ...unrevised(item) }
  return { round: 'ready:' + proposal!.version, title: name + '的立项书写好了，等你看', body: '看过以后，可以批准、提出修改，或者先搁置。' }
}

/** 开工以后停下来等他的。文档里写着在等就算，到不再这么写为止；不弹提醒。 */
function projectWaits(item: Saved, progress: ProjectProgress, now: number, written: number): Waiting | undefined {
  const wait = projectWait(progress), name = called(item)
  if (!wait) return
  const since = new Date(now), session = item.approved!.handoff?.session, first = 'items' in wait ? wait.items[0]!.text : ''
  since.setHours(0, 0, 0, 0)
  since.setDate(since.getDate() - daysSince(wait.since, now))
  return {
    id: `case:${item.id}:${'stage' in wait ? 'check:' + wait.stage.n : 'await:' + wait.items.map(({ text }) => text).join('\n')}`,
    key: committeeFocus + item.id, quiet: true, at: wait.since ? Math.min(since.getTime(), written) : written,
    ...(session && { session }),
    title: 'stage' in wait ? `${name}第 ${wait.stage.n} 阶段做完了，等你验收` : wait.items.length > 1 ? `${name}有 ${wait.items.length} 件事在等你` : `${name}在等你：${first}`,
    body: '在 Claude 的会话里告诉它，就能接着做。',
  }
}

/** 同步当前轮次的开始等待时间：新进入一轮等待时记下当前时刻，离开等待时清除。 */
function syncWaiting(item: Saved, now: number) {
  const waits = waitsFor(item, now)
  if (!waits) {
    delete item.waitingRound
    delete item.waitingAt
    return
  }
  if (item.waitingRound !== waits.round) {
    item.waitingRound = waits.round
    item.waitingAt = now
  }
}

/** 往记录末尾添一行。只写自己建的那份：换成快捷方式、或和别处共用内容的都不写。 */
async function addLine(path: string, text: string) {
  const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1) throw Error('调研记录被换成了别的文件')
    await file.appendFile(text)
  } finally { await file.close() }
}

export class Committee {
  private readonly items = new Map<string, Saved>()
  /** 整份读不出来的，记的是文件夹的名字。 */
  private readonly unread = new Set<string>()
  private readonly opening = new Map<string, Promise<'opened' | 'existing' | 'tab' | 'failed'>>()
  private readonly jobs = new Map<string, MeetingProcess>()
  private readonly researchJobs = new Map<string, ResearchJob>()
  /** 还没收尾的调研，停下以后记录也要写完才算。 */
  private readonly researching = new Set<Promise<void>>()
  /** 每份调研记录写到哪了。立项删掉时先停笔。 */
  private readonly trails = new Map<string, { written: Promise<void>; closed?: true }>()
  private readonly entering = new Set<string>()
  private readonly builds = new Set<Promise<void>>()
  private readonly stopBuilds = new AbortController()
  private readonly drafts: DraftFiles
  private readonly now: () => number
  private loaded?: Promise<void>
  private writes = Promise.resolve()
  private pending = 0
  private timer: NodeJS.Timeout | undefined
  /** 最近一份试用到期的时候叫一声，页面和菜单栏才会跟着变。 */
  private trialTimer: NodeJS.Timeout | undefined
  private closed = false

  constructor(private options: Options) {
    this.now = options.now ?? Date.now
    this.drafts = new DraftFiles(options.store)
  }

  get count() { return this.pending + this.jobs.size + this.builds.size + this.researching.size }
  private dir(item: Saved) { return join(this.options.store, item.id) }
  private work(item: Saved) { return join(this.dir(item), 'work') }
  /** flush 是真的写进磁盘才算存好。 */
  private async save(item: Saved, flush = false) {
    const path = join(this.dir(item), 'case.json')
    await this.write(path, JSON.stringify(item), flush)
  }
  private write(path: string, text: string, flush = false) { return recordWrites.write(() => writeFileAtomic(path, text, { ...privateFile, flush })) }

  private record(item: Saved, name: string, text: string) {
    return this.write(join(this.dir(item), name + '-' + randomUUID() + '.txt'), text)
  }

  /** 还在调研、开会、修改立项书或建项目的，写给他看的名字。恢复备份以前要先停下。 */
  working() {
    return [...this.items.values()].flatMap(item => running(item) || item.stage === 'researching' || item.revising && !item.reviseWaiting || item.stage === 'building' && !item.build!.broken
      ? [item.approved?.name ?? item.proposal?.title ?? firstSentence(item.idea, 20)] : [])
  }
  /** 等他动手的那几份。提醒、菜单栏、左栏都只认这一份名单。同一轮的编号每次一样，换一轮才变。 */
  waiting(): Waiting[] {
    return [...this.items.values()].flatMap(item => {
      // 文件夹没了就没法交给 Claude，不催。
      if (item.stage === 'started' && this.gone.has(item.id)) return []
      const project = item.stage === 'started' && this.following.get(item.id)?.waiting
      if (project) return [project]
      const waits = waitsFor(item, this.now())
      const at = waits?.at ?? (typeof item.waitingAt === 'number' && Number.isFinite(item.waitingAt) && item.waitingAt > 0 ? item.waitingAt : undefined)
      return waits ? [{ id: `case:${item.id}:${waits.round}`, key: committeeFocus + item.id, title: waits.title, body: waits.body, ...(at !== undefined && { at }) }] : []
    }).sort((a, b) => compareWaitingOrder({ at: a.at, key: a.id }, { at: b.at, key: b.id }))
  }
  /** 整份读不出来，又认不出是哪个项目的。 */
  async lost(): Promise<Broken[]> {
    await this.initialize()
    if (!this.unread.size) return []
    const folders = await this.options.folders(), found: Broken[] = []
    for (const id of this.unread) {
      if (!(await Promise.all(folders.map(dir => ownsFolder(dir, id)))).includes(true)) found.push(unreadable(id, '立项书', '认不出是哪个项目的，在这里看不到它。'))
    }
    return found
  }

  initialize() { return this.loaded ??= this.load() }
  private async load() {
    const entries = await readdir(this.options.store, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || !uuid(entry.name)) continue
      try {
        const item: Saved = JSON.parse(await readFile(join(this.options.store, entry.name, 'case.json'), 'utf8'))
        if (!restored(item, entry.name)) { this.unread.add(entry.name); continue }
        // 存不下时先用着，原来那份还在，下次打开再改。
        if (interrupted(item, item.auto === true)) { syncWaiting(item, this.now()); await this.save(item).catch(() => {}) }
        this.items.set(item.id, item)
      } catch (error) {
        // 一份损坏的记录应留在原处，其他立项仍可继续。只有文件夹、没有记录的，是新建时没建完，不算坏。
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unread.add(entry.name)
      }
    }
    for (const item of this.items.values()) {
      if (!this.closed && item.stage === 'researching' && item.research?.state === 'running') this.research(item, false)
    }
    this.schedule()
  }

  private schedule() {
    const waiting = !this.closed && [...this.items.values()].some(item => item.stage === 'waiting' || item.reviseWaiting || queued(item) || this.idle(item))
    if (waiting) this.pickUp()
    if (waiting && !this.full()) this.openMeetings()
    if (waiting && !this.timer) this.timer = setInterval(() => void this.tick(), minute)
    if (!waiting && this.timer) { clearInterval(this.timer); this.timer = undefined }
    clearTimeout(this.trialTimer)
    const now = this.now(), next = Math.min(...[...this.items.values()].flatMap(({ trying }) => trying && !trying.enough && trying.until > now ? [trying.until] : []))
    // 电脑睡过去时计时会停，所以最多隔一分钟看一次。
    if (!this.closed && Number.isFinite(next)) this.trialTimer = setTimeout(() => { if (this.now() >= next) this.options.changed(); this.schedule() }, Math.min(next - now, minute))
  }

  /** 退出时停在半路、现在没有在做的。 */
  private idle(item: Saved) { return halted(item) || item.revising === true && !item.reviseWaiting && !this.jobs.has(item.id) }
  /** 自己接着做。没有空位或工具暂时不可用时由 tick 再试。 */
  private pickUp() {
    for (const { id } of [...this.items.values()].filter(item => this.idle(item))) {
      if (this.entering.has(id)) continue
      this.entering.add(id)
      let tried = false
      void this.change(id, async item => {
        if (!this.idle(item) || !await this.supported() || item.paused && this.full()) return false
        tried = true
        if (item.revising) return true
        if (item.build?.broken) { delete item.build.broken; return true }
        return this.proceed(item)
      }).then(async done => { if (!done && tried) await this.giveUp(id) }).finally(() => this.entering.delete(id))
    }
  }
  /** 试了却没接上，照实写停在哪，等他点。 */
  private giveUp(id: string) {
    return this.serial(async () => {
      const current = this.items.get(id)
      if (!current || !this.idle(current)) return
      const item = structuredClone(current)
      delete item.auto
      if (item.revising) interrupted(item)
      else if (item.build?.broken) item.build.broken = 'other'
      else item.trouble = true
      try { await this.publish(item, current) } catch {
        this.keep(item)
      }
    }, undefined)
  }
  /** 存不下时先在这次运行里写明。 */
  private keep(item: Saved) {
    syncWaiting(item, this.now())
    this.items.set(item.id, item)
    this.options.changed()
  }
  /** 从停下的那一步往下做。 */
  private async proceed(item: Saved) {
    if (!item.paused || this.full() || (item.stage !== 'preparing' && item.stage !== 'scoping' && item.stage !== 'meeting') || !await this.supported()) return false
    delete item.paused
    delete item.trouble
    if (item.stage === 'meeting') {
      const settings = await this.options.roles.read()
      if (!settings) return false
      await this.enter(item, settings)
    }
    return true
  }

  /** 调研结果先存盘。每次有空位就试着开评，工具暂时不可用时由 tick 再试。 */
  private openMeetings() {
    for (const { id } of [...this.items.values()].filter(queued)) {
      if (this.entering.has(id)) continue
      this.entering.add(id)
      void this.change(id, async item => {
        if (!queued(item) || this.full() || !await this.supported()) return false
        const settings = await this.options.roles.read()
        if (!settings) return false
        await this.enter(item, settings)
        return true
      }).finally(() => this.entering.delete(id))
    }
  }

  /** 设置里关掉的助手不参会，也不收资料。 */
  private off(agent: Agent) { return this.options.disabled().includes(agent) }

  /** 关掉的助手不给出模型，不能手动改派给它。 */
  private async settings() {
    const settings = await this.options.roles.read()
    return settings && { ...settings, models: this.models(settings), off: agents.filter(agent => this.off(agent)) }
  }

  private models(settings: RolesSnapshot) {
    return Object.fromEntries(agents.map(agent => [agent, this.off(agent) ? [] : settings.models[agent]])) as RolesSnapshot['models']
  }

  /** 能不能叫人评估、建项目。看已有的立项不受它限制。 */
  private async supported() { return !this.closed && !this.off('claude') && !await this.blocked() }
  private async blocked(): Promise<CommitteeSnapshot['blocked']> {
    // 至少两家才开得成会。
    if (this.off('codex') && this.off('antigravity')) return 'agents'
    if (!await this.options.roles.supported()) return 'tools'
    for (const file of ['codex-worker', 'agy-ask']) {
      const path = join(this.options.home, 'bin', file)
      if (!await stat(path).then(s => s.isFile(), () => false)) return 'tools'
      if (!await access(path, constants.X_OK).then(() => true, () => false)) return 'tools'
    }
    return undefined
  }

  private async location() {
    const folders = await this.options.folders()
    const counts = new Map<string, number>()
    // 委员评估时在记录目录里干活，项目不能建到那里面：删立项记录时会一起删掉。
    const outside = (dir: string) => !(dir + sep).startsWith(this.options.store + sep)
    for (const dir of folders.filter(outside)) {
      const parent = dirname(dir)
      counts.set(parent, (counts.get(parent) ?? 0) + 1)
    }
    const latest = [...this.items.values()].flatMap(item => item.approved ?? []).filter(a => outside(a.dir)).sort((a, b) => b.at - a.at)[0]
    const home = latest ? dirname(latest.dir) : [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? join(this.options.home, 'Documents')
    return { home, folders }
  }

  async checkName(name: unknown, id: unknown) {
    if (typeof name !== 'string' || name.length > 40 || nameProblem(name)) return 'taken'
    await this.initialize()
    const location = await this.location()
    const item = uuid(id) && this.items.get(id)
    if (item && item.approved && !await vanished(item.approved.dir)) return item.approved.name === name && await ownsFolder(item.approved.dir, item.id) ? 'ok' : 'taken'
    if (item && await this.rejoining(item, join(location.home, name))) return 'ok'
    return await this.taken(location, name, item || undefined) ? 'taken' : 'ok'
  }

  private rejoining(item: Saved, dir: string) {
    return !item.approved && !!item.returnedDirs?.includes(dir) && ownsFolder(dir, item.id)
  }

  private async taken({ home, folders }: { home: string; folders: string[] }, name: string, own?: Saved) {
    const names = await readdir(home).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const same = (entry: string) => entry.normalize().toLowerCase() === name.normalize().toLowerCase()
    return names.some(same) || folders.some(dir => dir !== own?.approved?.dir && !own?.returnedDirs?.includes(dir) && dirname(dir) === home && same(basename(dir))) ||
      [...this.items.values()].some(({ id, approved }) =>
        id !== own?.id && approved && dirname(approved.dir) === home && same(approved.name))
  }

  private async quotas() {
    try { return await this.options.quotas() } catch { return [] }
  }

  /** 模型清单和额度过期后要联网取几秒。先用上次的，取到不同的再通知页面，免得选一下、写完了都要等。 */
  /** 建好的项目文件夹已经不在了的那几份，每次读和每次提醒前重看一遍。 */
  private gone = new Set<string>()
  /** 交给 Claude 的项目做到哪里了，和上面那份一起重看。 */
  private following = new Map<string, { progress: ProjectProgress; waiting?: Waiting }>()
  private looks = 0
  private async follow(item: Saved): Promise<[string, { progress: ProjectProgress; waiting?: Waiting }][]> {
    const doc = await readProgress(item.approved!.dir, item.id)
    if (!doc) return []
    const { progress } = doc, now = this.now(), waiting = projectWaits(item, progress, now, doc.at ?? now)
    return [[item.id, { progress, ...(waiting && { waiting }) }]]
  }
  async look() {
    const turn = ++this.looks
    const made = [...this.items.values()].filter(item => item.approved && item.stage !== 'building')
    const gone = new Set((await Promise.all(made.map(async ({ id, approved }) => await vanished(approved!.dir) ? [id] : []))).flat())
    const following = new Map((await Promise.all(made.filter(item => item.stage === 'started' && item.approved!.handoff && !gone.has(item.id)).map(item => this.follow(item).catch(() => [])))).flat())
    // 等的时候又看过一遍的，以后来那一遍为准。
    if (turn !== this.looks) return
    const same = gone.size === this.gone.size && [...gone].every(id => this.gone.has(id)) && JSON.stringify([...following]) === JSON.stringify([...this.following])
    this.gone = gone
    this.following = following
    if (!same && !this.closed) this.options.changed()
  }

  private seen: undefined | [RolesSnapshot | null, { agent: Agent; resetsAt?: number | undefined }[]]
  private asked = 0
  private async context() {
    const turn = ++this.asked
    const fresh = Promise.all([this.options.roles.read(), this.quotas()]).then(([settings, quotas]) => {
      // 只比页面用得到的，用量数字每次都在变，全比会不停地重画。
      const next: NonNullable<typeof this.seen> = [settings, quotas.filter(q => q.state === 'out').map(({ agent, resetsAt }) => ({ agent, resetsAt }))]
      // 先问的后回来，不能盖掉更新的。
      if (turn < this.asked && this.seen) return next
      const differs = this.seen && JSON.stringify(this.seen) !== JSON.stringify(next)
      this.seen = next[0] ? next : undefined
      if (differs && !this.closed) this.options.changed()
      return next
    })
    if (!this.seen) return fresh
    fresh.catch(() => {})
    return this.seen
  }

  async read(): Promise<CommitteeSnapshot | null> {
    if (this.closed || this.off('claude')) return null
    await this.initialize()
    let blocked = await this.blocked()
    if (blocked && !this.items.size) return null
    const [[settings, out], { home }] = await Promise.all([this.context(), this.location()])
    if (!settings) {
      if (!this.items.size) return null
      blocked ??= 'tools'
    }
    for (const current of this.items.values()) {
      // 只为打开过的草稿补会话。第一次交接要成功打开现有会话后才登记。
      const a = current.approved, handoff = a?.handoff
      if (current.stage !== 'started' || !a || !handoff || handoff.session) continue
      const session = await this.options.findSession(a.dir, false, a.since).catch(() => undefined)
      if (session) await this.serial(async () => {
        if (this.items.get(current.id) === current) await this.saveHandoff(current, { ...handoff, session: session.id })
      }, undefined)
    }
    const items = [...this.items.values()].reverse().sort((a, b) => b.at - a.at), lost = (await this.lost()).length
    await this.look()
    // 马上就会自己接着做的，不闪一下「已中断」；接不下去时才照实写。
    const going = (item: Saved) => !halted(item) || blocked || item.paused && this.full() ? item : { ...item, paused: undefined, build: item.build && { ...item.build, broken: undefined } }
    const cases = items.map(item => ({ ...visible(going(item) as Saved), ...(this.gone.has(item.id) && { folderGone: true as const }), ...(item.stage === 'started' && this.following.has(item.id) && { progress: this.following.get(item.id)!.progress }) }))
    return { home, busy: this.full(), ...(blocked && { blocked }), ...(lost && { lost }), models: settings ? this.models(settings) : { claude: [], codex: [], antigravity: [] }, cases, waiting: this.waiting().map(({ key }) => key.slice(committeeFocus.length)), members: members(settings).map(member => {
      const used = out.find(q => q.agent === member.agent), backAt = used?.resetsAt
      return { ...member, ...(used && { out: true as const }), ...(backAt !== undefined && { backAt }), ...(this.off(member.agent) && { off: true as const }) }
    }) }
  }

  // 只有落盘和状态变更排队。模型在队列外并行运行，完成时重新核对是否还是同一轮。
  private serial<T>(action: () => Promise<T>, refused: T, finishing?: Saved): Promise<T> {
    this.pending++
    const result = this.writes.then(async () => {
      await this.initialize()
      // 退出期间只接受当前步骤在期限内交回的进度。
      if (finishing) {
        if (this.stopBuilds.signal.aborted || this.items.get(finishing.id) !== finishing) return refused
      } else if (this.closed) return refused
      return action()
    }).catch(() => refused)
    this.writes = result.then(() => { this.pending-- })
    return result
  }

  private change(id: unknown, update: (item: Saved) => Promise<boolean> | boolean, job?: MeetingProcess) {
    return this.serial(async () => {
      const current = uuid(id) && this.items.get(id)
      if (!current || (job && this.jobs.get(current.id) !== job)) return false
      const item = structuredClone(current)
      if (!await update(item)) return false
      await this.publish(item, current)
      return true
    }, false)
  }

  /** again 是换一轮重新做，不等正在跑的那一轮。 */
  private async publish(item: Saved, before?: Saved, again = false) {
    if (!running(item) && item.stage !== 'waiting' && !item.revising) { delete item.lastAttempt; delete item.trusted }
    // 开工时就写下来，停在哪一刻都分得清是不是自己的。
    if (running(item) || item.revising || item.stage === 'building' && !item.build!.broken) item.auto = true
    else if (!halted(item)) delete item.auto
    const working = running(item) || item.revising === true && !item.reviseWaiting, starting = working && !this.closed && (again || before?.stage !== item.stage || !this.jobs.has(item.id))
    // 页面上写「已用几分钟」，从这一步开始算起，停着的不算。
    if (starting && item.stage === 'scoping') await this.describe(item)
    if (starting) item.since = this.now()
    else if (!working) delete item.since
    syncWaiting(item, this.now())
    await this.save(item, item.stage === 'researching' && (before?.stage === 'confirming' || item.lookup?.chat !== before?.lookup?.chat))
    this.items.set(item.id, item)
    if (before?.stage === 'researching' && item.research?.state !== 'running') this.stopResearch(item.id)
    if (!this.closed && item.stage === 'researching' && before?.stage === 'confirming' && item.research?.state === 'running') this.research(item, true)
    this.schedule()
    if (!working) this.jobs.delete(item.id)
    else if (starting) {
      const job = new MeetingProcess()
      this.jobs.set(item.id, job)
      void this.run(item, job)
    }
    if (this.closed) return
    this.options.changed()
    if (!this.closed && item.stage === 'building' && !item.build!.broken) {
      // 查明文件夹是别人的以后，要等它移走，空的也不接管。退出后自动接着建的，同样不接管认不出归属的。
      const broken = before?.build?.broken
      const step = this.advance(item, !!broken && broken !== 'occupied' && broken !== 'quit')
      this.builds.add(step)
      void step.finally(() => this.builds.delete(step))
    }
    if (item.stage === 'waiting' && before && before.stage !== 'waiting' && before.lastAttempt === undefined) {
      this.options.notify(item.id, called(item) + '在等 ' + item.missing.map(agent => agentNames[agent]).join('、') + ' 的额度恢复',
        '恢复后自动接着做，不用管它。' + (canGoWithout({ ...item, merger: merger(item) }, this.options.disabled()) ? '不想等，点进来可以现在就接着做。' : ''), false)
    }
    if (item.reviseWaiting && !before?.reviseWaiting && before?.lastAttempt === undefined) {
      this.options.notify(item.id, called(item) + '在等 ' + item.reviseWaiting.map(agent => agentNames[agent]).join('、') + ' 的额度恢复',
        '恢复后自动按你的意见接着改，不用管它。', false)
    }
    if (item.trouble && !before?.trouble || item.reviseFailed && !before?.reviseFailed) {
      // 名单里没有的只有一种：搁置着让改，没改成。
      const waits = waitsFor(item, this.now()), { title, body } = waits ?? unrevised(item)
      this.options.notify(item.id, title, body, waits !== undefined)
    }
  }

  attach(source: GroupAttachInput) {
    return this.serial(async () => await this.supported() ? this.drafts.attach(source) : 'failed' as const, 'failed' as const)
  }
  discard(id: unknown) { return this.serial(() => this.drafts.discard(id), false) }

  private full() { return [...this.items.values()].filter(running).length >= 2 }

  begin(idea: unknown, files: unknown) {
    return this.serial(async () => {
      if (!validText(idea, maxGroupText) || !Array.isArray(files) || files.length > maxGroupFiles ||
        new Set(files).size !== files.length || this.full() || !await this.supported()) return null
      const drafts = [...files].map(id => this.drafts.get(id))
      if (drafts.some(d => !d)) return null
      const item: Saved = { id: randomUUID(), idea: idea.trim(), at: this.now(), stage: 'preparing', files: [], questions: [],
        answers: [], replies: {}, seats: [], picks: {}, reports: {}, missing: [] }
      await mkdir(this.work(item), { recursive: true, mode: 0o700 })
      try {
        for (const draft of drafts) {
          const { file, path } = draft!
          const target = join(this.work(item), file.id)
          await mkdir(target, { mode: 0o700 })
          await recordWrites.write(() => copyFile(path, join(target, file.name)))
          item.files.push(join(file.id, file.name))
        }
        await this.describe(item)
        await this.publish(item)
      } catch (error) {
        await recordWrites.write(() => rm(this.dir(item), { recursive: true, force: true }))
        throw error
      }
      for (const draft of drafts) await this.drafts.discard(draft!.file.id).catch(() => false)
      return item.id
    }, null)
  }

  private describe(item: Saved) {
    const research = item.research?.state === 'done' ? '调研.md' : item.research?.state === 'failed' ? '这次没查成，以下问题尚未查实：' + item.research.question : undefined
    const data = { 调研: research, 想法: item.idea, 附件: item.files, 问题: item.questions, 回答: item.replies, 补充: item.notes?.map(note => note.text) }
    return this.write(join(this.work(item), '说明.md'), sources(data))
  }

  private async enter(item: Saved, settings: RolesSnapshot, without = false) {
    const seats = members(settings).map(member => {
      const seat = item.seats.find(s => s.agent === member.agent)
      if (seat && seat.state !== 'reading') return seat
      return { ...member, state: this.off(member.agent) || (without && item.missing.includes(member.agent)) ? 'absent' as const : 'reading' as const }
    })
    if (without && item.missing.includes('claude')) item.substitute = true
    delete item.resume
    item.seats = seats
    if (!without && item.stage !== 'waiting') {
      const out = (await this.quotas()).filter(q => q.state === 'out' && this.needed(item, q.agent))
      if (out.length) return shortage(item, out.map(q => q.agent), this.now())
    }
    item.missing = []
    item.stage = 'meeting'
    item.since = this.now()
    delete item.merging
    await this.describe(item)
  }

  private needed(item: Saved, agent: Agent) {
    return !this.off(agent) && (agent === merger(item) || item.seats.some(s => s.agent === agent && s.state === 'reading'))
  }

  private publicQuestion(question: unknown): question is string {
    return validText(question, maxResearch) && !isExplainSensitive(question, this.options.sensitiveWords?.() ?? [])
  }

  private stopResearch(id: string) {
    this.researchJobs.get(id)?.stop()
    this.researchJobs.delete(id)
  }

  private research(start: Saved, send: boolean) {
    const work = this.lookInto(start, send).finally(() => this.researching.delete(work))
    this.researching.add(work)
  }

  private async lookInto(start: Saved, send: boolean) {
    const { id } = start
    // 界面只说一类原因，事后要靠这份查清停在哪一步、问题发出去了没有。走一步记一步，重开应用接着记；查成了就删掉。
    const trail = join(this.dir(start), `research-${start.research!.at}.txt`)
    const notes: { written: Promise<void>; closed?: true } = { written: Promise.resolve() }
    this.trails.set(id, notes)
    // 排着队写，不让提问等着写盘。
    const log = (line: string) => { if (notes.closed) return; const text = `${new Date(this.now()).toISOString()} ${line}\n`; notes.written = notes.written.then(() => recordWrites.write(() => addLine(trail, text))).catch(() => {}) }
    const job = new ResearchJob(this.options.home, this.now, this.options.openResearch, log)
    this.researchJobs.set(id, job)
    const result = await job.run(start.research!, start.lookup, send, lookup => this.change(id, item => {
      if (this.researchJobs.get(id) !== job) return false
      item.lookup = lookup
      return true
    }))
    let kept = false
    const saved = await this.change(id, async item => {
      if (this.researchJobs.get(id) !== job) return false
      delete item.lookup
      if (result.state === 'done') {
        try { await this.write(join(this.work(item), '调研.md'), result.text) }
        catch (error) {
          log('存报告时出错：' + String(error))
          item.research = { ...item.research!, state: 'failed', why: 'other' }
          return true
        }
        kept = true
      }
      item.research = { ...item.research!, ...result }
      return true
    })
    await notes.written
    // 立项记录确实存好了才删，没存好的留着查。
    if (saved && kept) await recordWrites.write(() => rm(trail, { force: true })).catch(() => {})
    if (this.trails.get(id) === notes) this.trails.delete(id)
  }

  meet(id: unknown, replies: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'asking' || !record(replies) || Object.keys(replies).length > 3 || this.full() || !await this.supported()) return false
      for (const [key, answer] of Object.entries(replies)) {
        if (!uuid(key) || !item.questions.some(q => q.id === key) || !validText(answer, 200)) return false
        item.replies[key] = answer
      }
      item.answers = item.questions.flatMap(q => item.replies[q.id] ? [item.replies[q.id]!] : [])
      item.stage = 'scoping'
      return true
    })
  }

  lookup(id: unknown, research: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'confirming' || item.research?.state !== 'draft' || !await this.supported()) return false
      if (research === null) item.research.state = 'skipped'
      else {
        if (!record(research) || Object.keys(research).length !== 2 || typeof research.deep !== 'boolean' ||
          !this.publicQuestion(research.question)) return false
        const at = this.now()
        item.research = { question: research.question.trim(), deep: research.deep, state: 'running', at }
        item.lookup = firstLookup(at, research.deep)
      }
      item.stage = 'researching'
      return true
    })
  }

  settle(id: unknown, how: unknown) {
    return this.change(id, async item => {
      // 不等着改了，先用现在这一版，意见留着。
      if (item.reviseWaiting && how === 'without') {
        interrupted(item)
        delete item.reviseFailed
        return true
      }
      if (item.stage !== 'waiting' || how !== 'without' || this.full() || !canGoWithout({ ...item, merger: merger(item) }, this.options.disabled()) || !await this.supported()) return false
      // 等的这会儿，别家也可能用完了。意见已经交了的也看：可能要由它汇总。
      const out = (await this.quotas()).filter(q => q.state === 'out' && !this.off(q.agent)).map(q => q.agent)
      item.missing = [...new Set([...item.missing, ...out])]
      if (!canGoWithout({ ...item, merger: merger(item) }, this.options.disabled())) return true
      delete item.lastAttempt
      delete item.trusted
      const settings = await this.options.roles.read()
      if (!settings) return false
      await this.enter(item, settings, true)
      return true
    })
  }

  async tick() {
    await this.initialize()
    if (!await this.supported()) return
    this.pickUp()
    if (!this.full()) this.openMeetings()
    for (const { id } of [...this.items.values()].filter(item => item.reviseWaiting)) await this.change(id, item => this.reviseAgain(item))
    for (const entry of this.items.values()) {
      if (entry.stage !== 'waiting') continue
      await this.change(entry.id, async item => {
        if (item.stage !== 'waiting' || this.full()) return false
        const now = this.now()
        const quotas = await this.quotas()
        const missing = agents.filter(agent => {
          if (!this.needed(item, agent)) return false
          const reading = quotas.find(q => q.agent === agent)
          return reading ? reading.state === 'out' : item.missing.includes(agent)
        })
        // 未读到额度的成员只能定时试跑。其余成员明确用完时，先等他们恢复。
        const out = quotas.some(q => q.state === 'out' && missing.includes(q.agent))
        if (!missing.length && item.trusted && now - (item.lastAttempt ?? 0) < retryUnknown) return false
        if (out || (missing.length && now - (item.lastAttempt ?? 0) < retryUnknown)) {
          if (missing.length === item.missing.length && missing.every(a => item.missing.includes(a))) return false
          item.missing = missing
          return true
        }
        item.lastAttempt = now
        if (missing.length) delete item.trusted
        else item.trusted = true
        if (!item.seats.length) {
          item.stage = item.resume ?? 'preparing'
          delete item.resume
          item.missing = []
        } else {
          const settings = await this.options.roles.read()
          if (!settings) return false
          await this.enter(item, settings)
        }
        return true
      })
    }
  }

  /** 能改的有一家恢复了就接着改。读不到额度，或读数说有却又用完的，隔半小时再试。 */
  private async reviseAgain(item: Saved) {
    if (!item.reviseWaiting) return false
    const quotas = await this.quotas(), now = this.now(), writers = this.writers()
    const left = writers.filter(agent => quotas.find(q => q.agent === agent)?.state !== 'out')
    if (!left.length) return false
    const read = left.some(agent => quotas.some(q => q.agent === agent))
    if ((!read || item.trusted) && now - (item.lastAttempt ?? 0) < retryUnknown) return false
    item.lastAttempt = now
    if (read) item.trusted = true
    else delete item.trusted
    delete item.reviseWaiting
    return true
  }
  /** 能写立项书的。 */
  private writers() { return (['claude', 'codex'] as const).filter(agent => !this.off(agent)) }

  /** 立项书写好以前他补充的一句。正在评估的不打断，起草调研问题和汇总时带上新补充重做。 */
  note(id: unknown, text: unknown) {
    return this.serial(async () => {
      const current = uuid(id) && this.items.get(id)
      if (!current || !canAddNote(current.stage) || !validText(text, maxNote) || (current.notes?.length ?? 0) >= maxNotes) return false
      const item = structuredClone(current), previous = (item.merging || item.stage === 'scoping') ? this.jobs.get(item.id) : undefined
      item.notes = [...item.notes ?? [], { at: this.now(), text: text.trim() }]
      // 先存好、换上新的一轮，再停旧的：没存上时原来那次照常往下走。换下来的就算交回来也不作数。
      await this.publish(item, current, !!previous)
      await previous?.stop()
      return true
    }, false)
  }

  carryOn(id: unknown) {
    return this.change(id, async item => {
      if (item.stage === 'researching' && item.research?.state === 'running') {
        item.research = { ...item.research, state: 'failed', why: 'stopped' }
        delete item.lookup
        return true
      }
      if (item.stage === 'shelved' && item.parked) {
        if (item.parked === 'scoping' && (this.full() || !await this.supported())) return false
        item.stage = item.parked
        delete item.parked
        return true
      }
      return this.proceed(item)
    })
  }

  pick(id: unknown, dispute: unknown, option: unknown) {
    return this.change(id, item => {
      if (!editable(item) || !uuid(dispute) || !uuid(option) ||
        !item.proposal?.disputes.some(d => d.id === dispute && d.options.some(o => o.id === option))) return false
      item.chosen = [...new Set([...item.chosen ?? Object.keys(item.picks), dispute])]
      item.picks[dispute] = option
      return true
    })
  }

  setBot(id: unknown, kind: unknown, change: unknown) {
    return this.change(id, async item => {
      if (!editable(item) || !item.proposal) return false
      const settings = await this.settings()
      if (!settings || !changeBot(item.proposal, kind, change, settings)) return false
      pinModel(item, kind, change)
      await this.archive(item)
      return true
    })
  }

  setProjectBot(id: unknown, kind: unknown, choice: unknown) {
    return this.serial<'ok' | 'edited' | 'failed'>(async () => {
      const current = uuid(id) && this.items.get(id)
      if (!current || current.stage !== 'started' || !current.approved || !current.proposal || !record(choice)) return 'failed'
      const settings = await this.settings()
      if (!settings || this.off('claude')) return 'failed'
      const item = structuredClone(current), approved = item.approved!
      const bots = approved.bots ?? structuredClone(item.proposal!.bots)
      if (!changeBot({ ...item.proposal!, bots }, kind, choice, settings) || clashes(bots)) return 'failed'
      const bot = bots.find(b => b.kind === kind)!
      delete bot.modelName
      bot.modelName = modelText(settings.models, bot)
      approved.bots = bots
      approved.docsAt = this.now()
      pinModel(item, kind, choice)
      const result = await updateStaff(this.options.home, item)
      const saved = result === 'edited' ? structuredClone(current) : item
      if (approved.kept) saved.approved!.kept = approved.kept
      await this.save(saved)
      this.items.set(saved.id, saved)
      this.options.changed()
      return result
    }, 'failed')
  }

  private async saveHandoff(current: Saved, handoff: NonNullable<NonNullable<CommitteeCase['approved']>['handoff']>) {
    const item = structuredClone(current)
    item.approved!.handoff = handoff
    await this.save(item, true)
    this.items.set(item.id, item)
    this.options.changed()
  }

  handoff(id: unknown, done?: unknown) {
    if (!uuid(id)) return Promise.resolve('failed' as const)
    const pending = this.opening.get(id)
    if (pending) return pending
    const action = this.serial<'opened' | 'existing' | 'tab' | 'failed'>(async () => {
      const item = this.items.get(id), a = item?.approved
      if (item?.stage !== 'started' || !a || !await ownsFolder(a.dir, id)) return 'failed'
      const wait = done === undefined ? undefined : this.following.get(id)?.progress.waits?.map(waitText).find(text => text === done)
      if (done !== undefined && wait === undefined) return 'failed'
      const session = await this.options.findSession(a.dir, true, a.since)
      if (session) {
        const opened = await session.open(wait !== undefined)
        if (!opened) return 'failed'
        if (opened === 'tab') return 'tab'
        await this.saveHandoff(item, { ...a.handoff ?? { openedAt: this.now() }, session: session.id })
        return 'existing'
      }
      const updated = docsNewer(a), progress = this.following.get(id)?.progress
      const text = wait !== undefined ? resumeDoneText(a.name, wait) : progress && underway(progress) && !updated ? resumeText(a.name) : openingText(a, updated)
      await this.options.openExternal('claude://code/new?folder=' + encodeURIComponent(a.dir) + '&q=' + encodeURIComponent(text))
      await this.saveHandoff(item, { openedAt: this.now() })
      return 'opened'
    }, 'failed').finally(() => this.opening.delete(id))
    this.opening.set(id, action)
    return action
  }

  told(id: unknown) {
    return this.serial(async () => {
      const item = uuid(id) && this.items.get(id), handoff = item && item.approved?.handoff
      if (!item || !handoff) return false
      await this.saveHandoff(item, { ...handoff, toldAt: this.now() })
      return true
    }, false)
  }

  openFolder(id: unknown) {
    return this.serial(async () => {
      const item = uuid(id) && this.items.get(id)
      return !!item && !!item.approved && await ownsFolder(item.approved.dir, item.id) && await this.options.openPath(item.approved.dir) === ''
    }, false)
  }

  revise(id: unknown, text: unknown) {
    return this.change(id, async item => {
      if (!editable(item) || !item.proposal || !validText(text, 500) || !await this.supported()) return false
      if (item.trying) { delete item.trying; item.stage = 'ready' }
      item.revising = true
      item.revision = text
      delete item.reviseFailed
      delete item.reviseKept
      return true
    })
  }

  tryFirst(id: unknown, how: unknown) {
    return this.change(id, item => {
      const { proposal, trying } = item, now = this.now()
      if (how === 'start') {
        if (!editable(item) || !proposal?.trial || trying || item.tried || item.approved) return false
        item.trying = { at: now, until: now + proposal.trial.days * day }
        item.stage = 'shelved'
        return true
      }
      if (!trying || item.revising) return false
      if (how === 'more') {
        if (trying.enough || trying.until > now) return false
        item.trying = { at: trying.at, until: now + 2 * day }
      }
      else if (how === 'enough') item.trying = { ...trying, enough: true }
      else if (how === 'short') {
        item.tried = { at: trying.at, tool: proposal!.trial!.tool }
        delete item.trying
        item.stage = 'ready'
      } else return false
      return true
    })
  }

  approve(id: unknown, name: unknown, shownHome: unknown, release: unknown = 'ask') {
    return this.change(id, async item => {
      const way = releases.find(one => one === release)
      if (!way || item.trying) return false
      const p = item.proposal
      if (!editable(item) || !p || clashes(p.bots) || p.bots.some(invalidReview) || typeof name !== 'string' || name.length > 40 || nameProblem(name) ||
        p.disputes.some(d => !d.options.some(o => o.id === item.picks[d.id])) || !await this.supported()) return false
      const location = await this.location(), { home } = location
      if (home !== shownHome) {
        this.options.changed()
        return false
      }
      // 文件夹已经不在了的，当没建过，重新起名新建。
      const made = item.approved && !await vanished(item.approved.dir) ? item.approved : undefined
      const dir = made?.dir ?? join(home, name)
      if (made) {
        if (made.name !== name || !await ownsFolder(dir, item.id)) return false
      } else if (!await this.rejoining(item, dir) && await this.taken(location, name, item)) return false
      if (p.bots.some(b => !agents.includes(b.agent))) return false
      const settings = this.seen?.[0] ?? await this.options.roles.read()
      // 前面几步要等，等的时候也可能刚关掉一家。
      if (!settings || p.bots.some(bot => this.off(bot.agent))) return false
      for (const bot of p.bots) bot.modelName = modelText(settings.models, bot)
      const handoff = made?.handoff, rebuilt = made ? made.since : item.approved && this.now()
      delete item.release
      item.approved = { at: this.now(), release: way, name, dir, ...(rebuilt && { since: rebuilt }), ...(handoff && { handoff }) }
      item.build = { done: 0 }
      item.stage = 'building'
      return true
    })
  }

  resume(id: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'building' || !item.build?.broken || !await this.supported()) return false
      delete item.build.broken
      delete item.build.detail
      return true
    })
  }

  back(id: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'started' && (item.stage !== 'building' || !item.build?.broken)) return false
      const { dir, bots, handoff } = item.approved!
      if (bots) {
        item.proposal!.bots = bots
        delete item.approved!.bots
      }
      item.release = item.approved!.release ?? 'ask'
      if (item.stage === 'building' && !handoff) {
        item.returnedDirs = [...new Set([...item.returnedDirs ?? [], dir])]
        delete item.approved
      }
      delete item.build
      for (const bot of item.proposal!.bots) delete bot.modelName
      item.stage = 'ready'
      return true
    })
  }

  // 步骤在写入队列外执行。只有上一步的进度落盘后，publish 才会启动下一步。
  private async advance(current: Saved, recover: boolean) {
    const item = structuredClone(current), done = current.build!.done
    const failure = await buildStep(buildSteps[done]!, this.options.home, item,
      { recover, signal: this.stopBuilds.signal }).catch((error: unknown) => ({ error }))
    await this.serial(async () => {
      try {
        if (failure) throw failure.error
        if (++item.build!.done === buildSteps.length) {
          item.stage = 'started'
          item.approved!.docsAt = this.now()
        }
        await this.publish(item, current)
      } catch (error) {
        let detail = String(error)
        for (const text of [current.idea, ...current.answers, ...(current.notes ?? []).map(note => note.text), current.reviseKept, current.approved?.name]) {
          if (text) detail = detail.replaceAll(text, '〔已省略〕')
        }
        await this.record(current, 'build-error', detail).catch(() => {})
        // 退出时强行停掉 Git，查身份会跟着失败，那不算查明；文件夹是别人的一直算数。
        const known = error instanceof BuildError && (error.problem === 'occupied' || !this.stopBuilds.signal.aborted)
        const broken = known ? error.problem : this.stopBuilds.signal.aborted ? 'quit' : 'other'
        const stopped: Saved = { ...current, build: { done, broken }, ...(broken === 'quit' && { auto: true as const }) }
        if (broken === 'claude' && error instanceof BuildError) stopped.build!.detail = error.message
        try { await this.publish(stopped, current) } catch {
          // 磁盘恢复后可以直接继续，重启时也会从上次写入的进度恢复。
          this.items.set(current.id, stopped)
          this.options.changed()
        }
      }
    }, undefined, current)
  }

  shelve(id: unknown) {
    return this.serial(async () => {
      const current = uuid(id) && this.items.get(id)
      if (!current || current.revising) return false
      const item = structuredClone(current), job = this.jobs.get(item.id)
      if (item.stage === 'scoping' || item.stage === 'confirming') {
        item.parked = item.stage
        delete item.paused
        delete item.trouble
      } else if (item.stage !== 'ready') return false
      item.stage = 'shelved'
      await this.publish(item, current)
      await job?.stop()
      return true
    }, false)
  }

  private async hasProtectedProjectDir(dir: string): Promise<boolean> {
    const dirAbs = resolve(dir)
    const dirReal = await canonicalPath(dirAbs)
    for (const other of this.items.values()) {
      const dirs = [other.approved?.dir, ...(other.returnedDirs ?? [])]
      for (const candidate of dirs) {
        if (!candidate) continue
        const candidateAbs = resolve(candidate)
        if (pathInside(dirAbs, candidateAbs)) return true
        if (pathInside(dirReal, await canonicalPath(candidateAbs))) return true
      }
    }
    return false
  }

  /** shelved 是删已搁置的，不带是取消正在立项的；点的时候和现在不是同一种就不删。 */
  drop(id: unknown, shelved: unknown = false) {
    return this.serial(async () => {
      const item = uuid(id) && this.items.get(id)
      if (!item || !(shelved === true ? item.stage === 'shelved' && !item.revising : shelved === false && canAddNote(item.stage))) return false
      // 目录内任意深度有 .git、目录读不全、或有立项已批准/退回保留的项目路径落入此目录时，绝不删除。
      const dir = this.dir(item)
      if (await hasGitOrUnreadable(dir) || await this.hasProtectedProjectDir(dir)) return false
      this.stopResearch(item.id)
      // 一边删一边往里写，文件夹会删不掉。
      const notes = this.trails.get(item.id)
      if (notes) { notes.closed = true; await notes.written }
      await this.jobs.get(item.id)?.stop()
      this.jobs.delete(item.id)
      await recordWrites.write(() => rm(dir, { recursive: true, force: true }))
      this.items.delete(item.id)
      this.schedule()
      this.options.changed()
      return true
    }, false)
  }

  private archive(item: Saved) {
    return this.write(join(this.dir(item), 'proposal-' + item.proposal!.version + '.json'), JSON.stringify(item.proposal))
  }

  private async run(start: Saved, job: MeetingProcess) {
    const { id } = start
    const update = (action: (item: Saved) => Promise<void> | void) => this.change(id, async item => {
      await action(item)
      return true
    }, job)
    const raw = (name: string) => async (answer: string) => {
      const saved = await this.serial(async () => {
        if (this.jobs.get(id) !== job) return false
        await this.record(start, name, answer)
        return true
      }, false)
      if (!saved) throw new Error('未能保存回答')
    }
    // 没评估成时界面只说未完成，原因留在这次立项的目录里，不然事后查不到。
    const failed = (name: string, error: unknown) => raw(name + '-error')(String(error)).catch(() => {})
    let speaker: Agent = 'claude'
    try {
      const settings = await this.settings()
      if (!settings) throw new Error('无法读取分工')
      const research = start.research?.state === 'done' ? researchRules : start.research?.state === 'failed'
        ? '\n说明.md 列出的调研问题尚未查实。逐条说明哪些判断仍需核实，不要当作已有事实。' : ''
      const ask = <T>(agent: Agent, name: string, task: string, parse: (value: unknown) => T) =>
        job.ask(this.options, this.work(start), agent, settings, task + research, raw(name), parse)

      if (start.stage === 'preparing') {
        const list = await ask('claude', 'questions', prepare, questions)
        if (!await update(item => {
          item.questions = list
          item.stage = list.length ? 'asking' : 'scoping'
        })) throw new Error('未能保存问题')
        return
      }
      if (start.stage === 'scoping') {
        let draft: unknown
        if (existsSync(researchPath(this.options.home))) {
          try { draft = await ask('claude', 'scope', scope, value => record(value) ? value.research : undefined) }
          catch (error) {
            if (error instanceof Exhausted) throw error
            await failed('scope', error)
          }
        }
        if (!await update(async item => {
          if (this.publicQuestion(draft)) {
            item.research = { question: draft.trim(), deep: false, state: 'draft' }
            item.stage = 'confirming'
          } else await this.enter(item, settings)
        })) throw new Error('未能保存调研问题')
        return
      }
      const current = this.items.get(id)
      if (!current || this.jobs.get(id) !== job) return
      if (current.stage === 'meeting') {
        const missing: Agent[] = []
        await Promise.all(current.seats.filter(s => s.state === 'reading' && !this.off(s.agent)).map(async ({ agent }) => {
          try {
            const result = await ask(agent, agent, evaluate, assessment)
            await update(async item => {
              await this.write(join(this.dir(item), agent + '.json'), JSON.stringify(result))
              item.reports[agent] = result
              Object.assign(item.seats.find(s => s.agent === agent)!, { state: 'done', took: Math.max(0, this.now() - (item.since ?? this.now())) })
            })
          } catch (error) {
            if (error instanceof Exhausted) missing.push(agent)
            else await failed(agent, error)
          }
        }))
        if (!await update(item => {
          if (missing.length) {
            shortage(item, missing, this.now())
          } else if (item.seats.filter(s => s.state === 'done').length < 2) {
            item.paused = item.trouble = true
          } else {
            for (const seat of item.seats) if (seat.state === 'reading') seat.state = 'absent'
            if (item.seats.some(s => s.agent === 'claude' && s.state === 'absent')) item.substitute = true
            item.merging = true
            item.since = this.now()
          }
        })) throw new Error('未能保存参会结果')
      }

      const item = this.items.get(id)
      if (!item || this.jobs.get(id) !== job || !(item.merging || item.revising)) return
      speaker = this.off('codex') ? 'claude' : merger(item)
      // 修改时谁有额度谁来改，已知用完的不叫。
      const out = item.revising ? (await this.quotas()).filter(q => q.state === 'out').map(q => q.agent) : []
      const able = this.writers().filter(agent => !out.includes(agent)), other = () => able.find(agent => agent !== speaker)
      if (item.revising && !able.length) throw new Exhausted()
      if (item.revising && !able.some(agent => agent === speaker)) speaker = able[0]!
      const write = (agent: Agent) => ask(agent, item.revising ? 'revision' : 'merge', synthesis(item, item.reports, item.revision),
        value => proposal(value, { ...settings, models: this.models(settings) }, item.reports, item.proposal, agents.filter(agent => this.off(agent))))
      const next = await write(speaker).catch(error => {
        const next = item.revising && error instanceof Exhausted && other()
        if (next && !this.off(next)) return write(next)
        throw error
      })
      if (!await update(async draft => {
        for (const bot of next.bots) {
          const before = draft.proposal?.bots.find(b => b.kind === bot.kind)
          if (before && draft.pinned?.includes(bot.kind)) Object.assign(bot, { agent: before.agent, model: before.model, effort: before.effort })
        }
        if (draft.pinned) draft.pinned = draft.pinned.filter(kind => next.bots.some(b => b.kind === kind))
        const old = draft.proposal
        draft.proposal = next
        draft.stage = 'ready'
        delete draft.reviseKept
        delete draft.revision
        delete draft.revising
        delete draft.merging
        fillPicks(draft, old)
        await this.archive(draft)
      })) throw new Error('未能保存立项书')
    } catch (error) {
      if (!(error instanceof Exhausted)) await failed('run', error)
      const saved = await update(item => {
        if (error instanceof Exhausted && item.revising) {
          item.reviseWaiting = this.writers()
          item.lastAttempt ??= this.now()
        } else if (error instanceof Exhausted) {
          if (item.stage === 'scoping') item.resume = 'scoping'
          shortage(item, [speaker], this.now())
        } else {
          interrupted(item)
          if (item.paused) item.trouble = true
        }
      })
      // 做完了却存不下，不能一直写着正在做。
      if (!saved) await this.serial(async () => {
        const current = this.items.get(id)
        if (!current || this.jobs.get(id) !== job) return
        const item = structuredClone(current)
        interrupted(item)
        if (item.paused) item.trouble = true
        this.jobs.delete(id)
        this.keep(item)
      }, undefined)
    }
  }

  async shutdown() {
    if (this.closed) return
    this.closed = true
    for (const id of this.researchJobs.keys()) this.stopResearch(id)
    this.schedule()
    if (this.builds.size) {
      let timer: NodeJS.Timeout | undefined
      const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => { this.stopBuilds.abort(); resolve() }, this.options.shutdownMs ?? 8_000)
      })
      try { await Promise.race([Promise.allSettled(this.builds), deadline]) }
      finally { clearTimeout(timer) }
    }
    await this.loaded
    await Promise.allSettled(this.researching)
    await this.writes
    await Promise.all([...this.jobs.values()].map(job => job.stop()))
    this.jobs.clear()
    for (const item of this.items.values()) if (interrupted(item, true)) { syncWaiting(item, this.now()); await this.save(item) }
    await this.drafts.clear()
  }
}
