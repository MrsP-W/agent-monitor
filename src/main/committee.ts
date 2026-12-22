import { randomUUID } from 'node:crypto'
import { access, constants, copyFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { invalidReview, projectRole, buildProblems, buildSteps, canGoWithout, clashes, projectBots, agentNames, effortNames, type Bot, committeeAgents as agents, modelText, nameProblem, type CommitteeAgent as Agent, type CommitteeCase, type CommitteeSnapshot } from '../shared/committee.ts'
import { contextLimits, defaultContextLimit, maxGroupFiles, maxGroupText, type RolesSnapshot } from '../shared/dispatch.ts'
import { uuid } from './chat-cli.ts'
import { BuildError, buildStep, ownsFolder, type ProjectGroups } from './committee-build.ts'
import { DraftFiles, privateFile } from './committee-files.ts'
import { assessment, changeBot, proposal, questions, record, stageCriteria, validText, type Reports } from './committee-proposal.ts'
import { carbon, evaluate, Exhausted, MeetingProcess, prepare, sources, synthesis } from './committee-run.ts'
import { SHUTDOWN_WAIT_MS, type GroupsOptions, type GroupAttachInput } from './groups.ts'
import type { Roles } from './roles.ts'

interface Options extends Pick<GroupsOptions, 'home' | 'store' | 'cli' | 'disabled' | 'quotas' | 'shutdownMs'> {
  groups: ProjectGroups
  roles: Pick<Roles, 'read' | 'supported'>
  folders: () => Promise<string[]>
  now?: () => number
  changed: () => void
  notify: (id: string, kind: 'approval' | 'error' | 'done', title: string, body: string) => void
}

interface Saved extends Omit<CommitteeCase, 'merger'> {
  /** 从登记项目群或下达任务退回时，允许同一立项接着使用原目录。 */
  returnedDir?: string
  replies: Record<string, string>
  files: string[]
  reports: Reports
  missing: Agent[]
  substitute?: true
  revision?: string
  lastAttempt?: number
  /** 上次是读数说还有额度才试的。仍用完就半小时后再试：读数不含单个模型的上限。 */
  trusted?: true
}

const merger = (item: Saved) => item.substitute ? 'codex' : 'claude'
function visible(saved: Saved): CommitteeCase {
  const { returnedDir, replies, files, reports, substitute, revision, lastAttempt, trusted, ...item } = saved
  return structuredClone({ ...item, merger: merger(saved) })
}

function shortage(item: Saved, missing: Agent[]) {
  delete item.merging
  item.stage = item.lastAttempt === undefined ? 'short' : 'waiting'
  item.missing = missing
}

function interrupted(item: Saved) {
  if (item.stage === 'building' && item.build && !item.build.broken) {
    item.build.broken = 'quit'
  } else if (item.revising) {
    delete item.revising
    if (item.revision !== undefined) item.reviseKept = item.revision
    delete item.revision
    item.reviseFailed = true
  } else if (!item.paused && (item.stage === 'preparing' || item.stage === 'meeting')) {
    item.paused = true
    delete item.merging
  } else return false
  return true
}

function restored(item: Saved, id: string) {
  if (item.id !== id || !validText(item.idea, maxGroupText) || !Number.isFinite(item.at) ||
    !['preparing', 'asking', 'short', 'waiting', 'meeting', 'ready', 'shelved', 'building', 'started'].includes(item.stage) ||
    !record(item.replies) || !record(item.picks) || !record(item.reports) ||
    !Array.isArray(item.files) || !Array.isArray(item.answers) || !Array.isArray(item.questions) ||
    !Array.isArray(item.missing) || !item.missing.every(a => agents.includes(a)) ||
    !Array.isArray(item.seats) || !item.seats.every(s => agents.includes(s.agent) && (s.state !== 'done' || item.reports[s.agent]))) return false
  if (item.questions.some(q => !uuid(q.id)) || item.answers.some(a => !validText(a, 200)) ||
    item.seats.some(s => !['reading', 'done', 'absent'].includes(s.state) || typeof s.model !== 'string') ||
    Object.keys(item.reports).some(key => !agents.some(a => a === key))) return false
  questions(item)
  for (const report of Object.values(item.reports)) assessment(report)
  const approved = item.stage === 'building' || item.stage === 'started'
  if (approved) {
    const a = item.approved, b = item.build
    if (!a || !Number.isFinite(a.at) || typeof a.name !== 'string' || nameProblem(a.name) ||
      !isAbsolute(a.dir) || basename(a.dir) !== a.name || join(dirname(a.dir), a.name) !== a.dir ||
      !b || !Number.isInteger(b.done) || b.done < 0 || b.done > buildSteps.length ||
      (b.broken !== undefined && !buildProblems.includes(b.broken)) ||
      (item.stage === 'started') !== (b.done === buildSteps.length) ||
      (b.done > buildSteps.indexOf('group') && a.key !== 'dir:' + a.dir)) return false
  }
  if (approved || item.stage === 'ready' || item.stage === 'shelved') {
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

function members(settings: RolesSnapshot) {
  const codex = settings.roles.find(role => role.id === 'codex-read')!.model
  return agents.map(agent => {
    const id = agent === 'claude' ? 'fable' : agent === 'codex' ? codex : 'gemini-4-carbon'
    const model = settings.models[agent].find(m => m.id === id)?.name ?? (agent === 'antigravity' ? carbon : id)
    return { agent, model }
  })
}

const minute = 60_000, retryUnknown = 30 * minute
const running = (item: Saved) => !item.paused && (item.stage === 'preparing' || item.stage === 'meeting')
const editable = (item: Saved) => !item.revising && (item.stage === 'ready' || item.stage === 'shelved')
const titles = { asking: '有问题需要确认', short: '参会额度已用完，请选择是否等待', ready: '立项书已整理好', failed: '立项评估未完成' }

export class Committee {
  private readonly items = new Map<string, Saved>()
  private readonly jobs = new Map<string, MeetingProcess>()
  private readonly builds = new Set<Promise<void>>()
  private readonly stopBuilds = new AbortController()
  private readonly drafts: DraftFiles
  private readonly now: () => number
  private loaded?: Promise<void>
  private writes = Promise.resolve()
  private pending = 0
  private timer: NodeJS.Timeout | undefined
  private closed = false

  constructor(private options: Options) {
    this.now = options.now ?? Date.now
    this.drafts = new DraftFiles(options.store)
  }

  get count() { return this.pending + this.jobs.size + this.builds.size }
  private dir(item: Saved) { return join(this.options.store, item.id) }
  private work(item: Saved) { return join(this.dir(item), 'work') }
  private save(item: Saved) { return writeFileAtomic(join(this.dir(item), 'case.json'), JSON.stringify(item), privateFile) }

  private record(item: Saved, name: string, text: string) {
    return writeFileAtomic(join(this.dir(item), name + '-' + randomUUID() + '.txt'), text, privateFile)
  }

  /** 群登记后即可查询。阶段从零开始，返回副本以免调用方改动已批准的内容。 */
  forGroup(key: string) {
    for (const { approved, proposal } of this.items.values()) {
      if (approved?.key === key && proposal) return { proposal: structuredClone({ ...proposal, bots: approved.bots ?? proposal.bots }), step: approved.step, ...(approved.bots && { changed: true }) }
    }
    return undefined
  }

  initialize() { return this.loaded ??= this.load() }
  private async load() {
    const entries = await readdir(this.options.store, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || !uuid(entry.name)) continue
      try {
        const item: Saved = JSON.parse(await readFile(join(this.options.store, entry.name, 'case.json'), 'utf8'))
        if (!restored(item, entry.name)) continue
        if (interrupted(item)) await this.save(item)
        this.items.set(item.id, item)
      } catch { /* 一份损坏的记录应留在原处，其他立项仍可继续。 */ }
    }
    this.schedule()
  }

  private schedule() {
    const waiting = !this.closed && [...this.items.values()].some(item => item.stage === 'waiting')
    if (waiting && !this.timer) this.timer = setInterval(() => void this.tick(), minute)
    if (!waiting && this.timer) { clearInterval(this.timer); this.timer = undefined }
  }

  /** 设置里关掉的助手不参会，也不收资料。 */
  private off(agent: Agent) { return this.options.disabled().includes(agent) }

  /** 关掉的助手不给出模型，立项书就不会把岗位派给它。 */
  private async settings() {
    const settings = await this.options.roles.read()
    return settings && { ...settings, models: this.models(settings) }
  }

  private models(settings: RolesSnapshot) {
    return Object.fromEntries(agents.map(agent => [agent, this.off(agent) ? [] : settings.models[agent]])) as RolesSnapshot['models']
  }

  private async supported() {
    // 至少两家才开得成会，Claude 还要建项目。
    if (this.closed || this.off('claude') || (this.off('codex') && this.off('antigravity')) || !await this.options.roles.supported()) return false
    for (const file of ['codex-worker', 'agy-ask']) {
      const path = join(this.options.home, 'bin', file)
      if (!await stat(path).then(s => s.isFile(), () => false)) return false
      if (!await access(path, constants.X_OK).then(() => true, () => false)) return false
    }
    return true
  }

  private async location() {
    const folders = await this.options.folders()
    const counts = new Map<string, number>()
    for (const dir of folders) {
      const parent = dirname(dir)
      counts.set(parent, (counts.get(parent) ?? 0) + 1)
    }
    const home = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? join(this.options.home, 'Documents')
    return { home, folders }
  }

  async checkName(name: unknown, id: unknown) {
    if (typeof name !== 'string' || name.length > 40 || nameProblem(name)) return 'taken'
    await this.initialize()
    const location = await this.location()
    const item = uuid(id) && this.items.get(id)
    if (item && await this.rejoining(item, join(location.home, name))) return 'ok'
    return await this.taken(location, name) ? 'taken' : 'ok'
  }

  private rejoining(item: Saved, dir: string) {
    return item.returnedDir === dir && ownsFolder(dir, item.id)
  }

  private async taken({ home, folders }: { home: string; folders: string[] }, name: string) {
    const names = await readdir(home).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const same = (entry: string) => entry.normalize().toLowerCase() === name.normalize().toLowerCase()
    return names.some(same) || folders.some(dir => dirname(dir) === home && same(basename(dir))) ||
      await this.options.groups.registered(join(home, name)) ||
      [...this.items.values()].some(({ approved }) =>
        approved && dirname(approved.dir) === home && same(approved.name))
  }

  private async quotas() {
    try { return await this.options.quotas?.() ?? [] } catch { return [] }
  }

  /** 模型清单和额度过期后要联网取几秒。先用上次的，取到不同的再通知页面，免得选一下、写完了都要等。 */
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
    if (!await this.supported()) return null
    await this.initialize()
    const [[settings, out], { home }] = await Promise.all([this.context(), this.location()])
    if (!settings) return null
    const items = [...this.items.values()].reverse().sort((a, b) => b.at - a.at)
    return { home, busy: this.full(), models: this.models(settings), cases: items.map(visible), members: members(settings).map(member => {
      const backAt = out.find(q => q.agent === member.agent)?.resetsAt
      return { ...member, ...(backAt !== undefined && { backAt }), ...(this.off(member.agent) && { off: true as const }) }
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

  private async publish(item: Saved, before?: Saved) {
    if (!running(item) && item.stage !== 'waiting') { delete item.lastAttempt; delete item.trusted }
    await this.save(item)
    this.items.set(item.id, item)
    this.schedule()
    if (!running(item) && !item.revising) this.jobs.delete(item.id)
    else if (!this.closed && !this.jobs.has(item.id)) {
      const job = new MeetingProcess()
      this.jobs.set(item.id, job)
      void this.run(item, job)
    }
    if (this.closed) return
    this.options.changed()
    if (!this.closed && item.stage === 'building' && !item.build!.broken) {
      // 查明文件夹是别人的以后，要等它移走，空的也不接管。
      const broken = before?.build?.broken
      const step = this.advance(item, !!broken && broken !== 'occupied')
      this.builds.add(step)
      void step.finally(() => this.builds.delete(step))
    }
    if (item.stage === 'started') this.options.notify(item.approved!.key!, 'done', '「' + item.approved!.name + '」已开工', '已下达第一阶段的样稿任务。')
    const event = item.trouble && !before?.trouble || item.reviseFailed && !before?.reviseFailed ? 'failed'
      : item.stage === 'ready' && item.proposal?.version !== before?.proposal?.version ? 'ready'
      : (item.stage === 'asking' || item.stage === 'short') && item.stage !== before?.stage ? item.stage : undefined
    if (event) this.options.notify(item.id, event === 'failed' ? 'error' : 'approval', titles[event], item.idea.slice(0, 160))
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
          await copyFile(path, join(target, file.name))
          item.files.push(join(file.id, file.name))
        }
        await this.describe(item)
        await this.publish(item)
      } catch (error) {
        await rm(this.dir(item), { recursive: true, force: true })
        throw error
      }
      for (const draft of drafts) await this.drafts.discard(draft!.file.id).catch(() => false)
      return item.id
    }, null)
  }

  private describe(item: Saved) {
    const data = { 想法: item.idea, 附件: item.files, 问题: item.questions, 回答: item.replies }
    return writeFileAtomic(join(this.work(item), '说明.md'), sources(data), privateFile)
  }

  private async enter(item: Saved, settings: RolesSnapshot, without = false) {
    const seats = members(settings).map(member => {
      const seat = item.seats.find(s => s.agent === member.agent)
      if (seat && seat.state !== 'reading') return seat
      return { ...member, state: this.off(member.agent) || (without && item.missing.includes(member.agent)) ? 'absent' as const : 'reading' as const }
    })
    if (without && item.missing.includes('claude')) item.substitute = true
    item.seats = seats
    if (!without && item.stage !== 'waiting') {
      const out = (await this.quotas()).filter(q => q.state === 'out' && this.needed(item, q.agent))
      if (out.length) return shortage(item, out.map(q => q.agent))
    }
    item.missing = []
    item.stage = 'meeting'
    delete item.merging
    await this.describe(item)
  }

  private needed(item: Saved, agent: Agent) {
    return !this.off(agent) && (agent === merger(item) || item.seats.some(s => s.agent === agent && s.state === 'reading'))
  }

  meet(id: unknown, replies: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'asking' || this.full() || !record(replies) || Object.keys(replies).length > 3) return false
      for (const [key, answer] of Object.entries(replies)) {
        if (!uuid(key) || !item.questions.some(q => q.id === key) || !validText(answer, 200)) return false
        item.replies[key] = answer
      }
      item.answers = item.questions.flatMap(q => item.replies[q.id] ? [item.replies[q.id]!] : [])
      const settings = await this.options.roles.read()
      if (!settings) return false
      await this.enter(item, settings)
      return true
    })
  }

  settle(id: unknown, how: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'short' && item.stage !== 'waiting') return false
      if (how === 'wait' && item.stage === 'short') {
        item.stage = 'waiting'
        item.lastAttempt = this.now()
        return true
      }
      if (how !== 'without' || this.full() || !canGoWithout({ ...item, merger: merger(item) })) return false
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
          item.stage = 'preparing'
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

  carryOn(id: unknown) {
    return this.change(id, async item => {
      if (!item.paused || this.full() || (item.stage !== 'preparing' && item.stage !== 'meeting')) return false
      delete item.paused
      delete item.trouble
      if (item.stage === 'meeting') {
        const settings = await this.options.roles.read()
        if (!settings) return false
        await this.enter(item, settings)
      }
      return true
    })
  }

  pick(id: unknown, dispute: unknown, option: unknown) {
    return this.change(id, item => {
      if (!editable(item) || !uuid(dispute) || !uuid(option) ||
        !item.proposal?.disputes.some(d => d.id === dispute && d.options.some(o => o.id === option))) return false
      item.picks[dispute] = option
      return true
    })
  }

  setBot(id: unknown, kind: unknown, change: unknown) {
    return this.change(id, async item => {
      if (!editable(item) || !item.proposal) return false
      const settings = await this.settings()
      if (!settings || !changeBot(item.proposal, kind, change, settings)) return false
      await this.archive(item)
      return true
    })
  }

  setProjectBot(id: unknown, kind: unknown, choice: unknown) {
    return this.serial(async () => {
      const current = uuid(id) && this.items.get(id)
      if (!current || current.stage !== 'started' || !current.approved?.key || !current.proposal || !record(choice)) return false
      const { context, ...change } = choice
      if ('context' in choice && (kind !== 'lead' || !contextLimits.some(limit => limit === context))) return false
      const item = structuredClone(current), bots = structuredClone([...projectBots(current)])
      const bot = bots.find(b => b.kind === kind), settings = await this.settings()
      if (!bot || !settings || this.off('claude')) return false
      const describe = (b: Bot) => [agentNames[b.agent], modelText(settings.models, b), projectRole(b) && effortNames[b.effort as keyof typeof effortNames],
        b.kind === 'lead' && ((b.context ?? defaultContextLimit) ? (b.context ?? defaultContextLimit) / 10000 + '万' : '不限')].filter(Boolean).join(' · ')
      const before = describe(bot)
      if (!changeBot({ ...current.proposal, bots }, kind, change, settings) || clashes(bots)) return false
      if (typeof context === 'number') bot.context = context
      const previous = projectBots(current).find(b => b.kind === kind)!
      if (previous.agent === bot.agent && previous.model === bot.model && previous.effort === bot.effort && previous.context === bot.context) return true
      delete bot.modelName
      bot.modelName = modelText(settings.models, bot)
      item.approved!.bots = bots
      // 项目、脚本副本和群消息全写入以后才发布，不重复发送开工通知。
      await this.options.groups.updateRoles(current.approved.key, bots, `${bot.name}由 ${before} 改成了 ${describe(bot)}。`,
        () => this.save(item), () => this.save(current), () => this.items.set(item.id, item))
      this.options.changed()
      return true
    }, false)
  }

  revise(id: unknown, text: unknown) {
    return this.change(id, item => {
      if (!editable(item) || !validText(text, 500)) return false
      item.revising = true
      item.revision = text
      delete item.reviseFailed
      delete item.reviseKept
      return true
    })
  }

  approve(id: unknown, name: unknown, shownHome: unknown) {
    return this.change(id, async item => {
      const p = item.proposal
      if (!editable(item) || !p || clashes(p.bots) || p.bots.some(invalidReview) || typeof name !== 'string' || name.length > 40 || nameProblem(name) ||
        p.disputes.some(d => !d.options.some(o => o.id === item.picks[d.id])) || !await this.supported()) return false
      const location = await this.location(), { home } = location
      if (home !== shownHome) {
        this.options.changed()
        return false
      }
      const dir = join(home, name), rejoining = await this.rejoining(item, dir)
      if (!rejoining && await this.taken(location, name)) return false
      const settings = this.seen?.[0] ?? await this.options.roles.read()
      // 前面几步要等，等的时候也可能刚关掉一家。
      if (!settings || p.bots.some(bot => this.off(bot.agent))) return false
      for (const bot of p.bots) bot.modelName = modelText(settings.models, bot)
      delete item.returnedDir
      item.approved = { at: this.now(), name, dir, step: 0 }
      item.build = { done: rejoining ? buildSteps.indexOf('rules') : 0 }
      item.stage = 'building'
      return true
    })
  }

  resume(id: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'building' || !item.build?.broken || !await this.supported()) return false
      delete item.build.broken
      return true
    })
  }

  back(id: unknown) {
    return this.change(id, async item => {
      if (item.stage !== 'building' || !item.build?.broken) return false
      // 登记可能已写入，随后保存创建进度才失败。
      if (item.build.done >= buildSteps.indexOf('group')) {
        item.returnedDir = item.approved!.dir
        await this.options.groups.returnProject(item.returnedDir)
      }
      delete item.approved
      delete item.build
      for (const bot of item.proposal!.bots) delete bot.modelName
      item.stage = 'ready'
      return true
    })
  }

  // 步骤在写入队列外执行。只有上一步的进度落盘后，publish 才会启动下一步。
  private async advance(current: Saved, recover: boolean) {
    const item = structuredClone(current), done = current.build!.done
    const failure = await buildStep(buildSteps[done]!, this.options.home, this.options.groups, item,
      { recover, signal: this.stopBuilds.signal }).catch((error: unknown) => ({ error }))
    await this.serial(async () => {
      try {
        if (failure) throw failure.error
        if (++item.build!.done === buildSteps.length) item.stage = 'started'
        await this.publish(item, current)
      } catch (error) {
        let detail = String(error)
        for (const text of [current.idea, ...current.answers, current.reviseKept, current.approved?.name]) {
          if (text) detail = detail.replaceAll(text, '〔已省略〕')
        }
        await this.record(current, 'build-error', detail).catch(() => {})
        const broken = this.closed ? 'quit' : error instanceof BuildError ? error.problem : 'other'
        const stopped: Saved = { ...current, build: { done, broken } }
        try { await this.publish(stopped, current) } catch {
          // 磁盘恢复后可以直接继续，重启时也会从上次写入的进度恢复。
          this.items.set(current.id, stopped)
          this.options.changed()
        }
      }
    }, undefined, current)
  }

  shelve(id: unknown) {
    return this.change(id, item => {
      if (item.stage !== 'ready' || item.revising) return false
      item.stage = 'shelved'
      return true
    })
  }

  drop(id: unknown) {
    return this.serial(async () => {
      const item = uuid(id) && this.items.get(id)
      if (!item || !['preparing', 'asking', 'short', 'waiting', 'meeting'].includes(item.stage)) return false
      await this.jobs.get(item.id)?.stop()
      this.jobs.delete(item.id)
      await rm(this.dir(item), { recursive: true, force: true })
      this.items.delete(item.id)
      this.schedule()
      this.options.changed()
      return true
    }, false)
  }

  private archive(item: Saved) {
    return writeFileAtomic(join(this.dir(item), 'proposal-' + item.proposal!.version + '.json'), JSON.stringify(item.proposal), privateFile)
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
      const ask = <T>(agent: Agent, name: string, task: string, parse: (value: unknown) => T) =>
        job.ask(this.options, this.work(start), agent, settings, task, raw(name), parse)

      if (start.stage === 'preparing') {
        const list = await ask('claude', 'questions', prepare, questions)
        if (!await update(async item => {
          item.questions = list
          if (list.length) item.stage = 'asking'
          else await this.enter(item, settings)
        })) throw new Error('未能保存问题')
      }
      const current = this.items.get(id)
      if (!current || this.jobs.get(id) !== job) return
      if (current.stage === 'meeting') {
        const missing: Agent[] = []
        await Promise.all(current.seats.filter(s => s.state === 'reading' && !this.off(s.agent)).map(async ({ agent }) => {
          try {
            const result = await ask(agent, agent, evaluate, assessment)
            await update(async item => {
              await writeFileAtomic(join(this.dir(item), agent + '.json'), JSON.stringify(result), privateFile)
              item.reports[agent] = result
              item.seats.find(s => s.agent === agent)!.state = 'done'
            })
          } catch (error) {
            if (error instanceof Exhausted) missing.push(agent)
            else await failed(agent, error)
          }
        }))
        if (!await update(item => {
          if (missing.length) {
            shortage(item, missing)
          } else if (item.seats.filter(s => s.state === 'done').length < 2) {
            item.paused = item.trouble = true
          } else {
            for (const seat of item.seats) if (seat.state === 'reading') seat.state = 'absent'
            if (item.seats.some(s => s.agent === 'claude' && s.state === 'absent')) item.substitute = true
            item.merging = true
          }
        })) throw new Error('未能保存参会结果')
      }

      const item = this.items.get(id)
      if (!item || this.jobs.get(id) !== job || !(item.merging || item.revising)) return
      speaker = this.off('codex') ? 'claude' : merger(item)
      const write = (agent: Agent) => ask(agent, item.revising ? 'revision' : 'merge', synthesis(item, item.reports, item.revision),
        value => proposal(value, { ...settings, models: this.models(settings) }, item.reports, item.proposal))
      const next = await write(speaker).catch(error => {
        if (item.revising && speaker === 'claude' && error instanceof Exhausted && !this.off('codex')) return write('codex')
        throw error
      })
      if (!await update(async draft => {
        draft.proposal = next
        draft.stage = 'ready'
        delete draft.reviseKept
        delete draft.revision
        delete draft.revising
        delete draft.merging
        draft.picks = Object.fromEntries(Object.entries(draft.picks).filter(([key, choice]) =>
          next.disputes.some(d => d.id === key && d.options.some(o => o.id === choice))))
        await this.archive(draft)
      })) throw new Error('未能保存立项书')
    } catch (error) {
      if (!(error instanceof Exhausted)) await failed('run', error)
      await update(item => {
        if (!item.revising && error instanceof Exhausted) {
          shortage(item, [speaker])
        } else {
          interrupted(item)
          if (item.paused) item.trouble = true
        }
      })
    }
  }

  async shutdown() {
    if (this.closed) return
    this.closed = true
    this.schedule()
    if (this.builds.size) {
      let timer: NodeJS.Timeout | undefined
      const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => { this.stopBuilds.abort(); resolve() }, this.options.shutdownMs ?? SHUTDOWN_WAIT_MS)
      })
      try { await Promise.race([Promise.allSettled(this.builds), deadline]) }
      finally { clearTimeout(timer) }
    }
    await this.loaded
    await this.writes
    await Promise.all([...this.jobs.values()].map(job => job.stop()))
    this.jobs.clear()
    for (const item of this.items.values()) if (interrupted(item)) await this.save(item)
    await this.drafts.clear()
  }
}
