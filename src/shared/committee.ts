import { isAgyReviewModel, type GroupAttach, type GroupSpeaker, type RoleId, type RoleModel } from './dispatch.ts'

/** 项目成立委员会：说一个想法，三家各看一遍，合成一份立项书，批准后建成一个新的项目群。 */

export type CommitteeAgent = Exclude<GroupSpeaker, 'me'>
export const committeeAgents: readonly CommitteeAgent[] = ['claude', 'codex', 'antigravity']
export interface CommitteeMember {
  agent: CommitteeAgent
  /** 参会用的模型，写给人看的名字。 */
  model: string
  /** 额度用完了，现在不能参会。 */
  out?: true
  /** 用完的额度这时恢复；读不到恢复时间时没有。 */
  backAt?: number
  /** 设置里关掉了，不参会，也不会收到资料。 */
  off?: true
}
/** 开会前问的一题。「你们定」和「另写一句」由界面加，不在 options 里。 */
export interface CommitteeQuestion { id: string; text: string; options: string[] }

/** 一处分歧里的一个选法。 */
export interface CommitteeOption {
  id: string
  title: string
  /** 选了会怎样。 */
  effect: string
  /** 哪几家主张。 */
  by: CommitteeAgent[]
  recommended?: true
  /** 选它时，受影响的阶段要开发几天、另外要等几天、等什么，每月花几元。立项书已按推荐的选法算好。 */
  days: number
  wait: number
  waitFor?: string
  cost: number
}
/** step 是选法影响第几个阶段，从 2 起；之后的阶段跟着顺延，之前的不动。 */
export interface CommitteeDispute { id: string; question: string; step: number; options: CommitteeOption[] }

export interface Milestone {
  id: string
  title: string
  /** 做完他能看到什么。 */
  see: string
  /** 每条是一项可单独核对的结果。 */
  pass: string[]
  /** 从批准那天起第几天。 */
  day: number
  /** 其中只能等的天数和在等什么，例如备案、试用观察。 */
  wait?: { days: number; why: string }
  /** 分歧怎么选都不影响这一步的日期。 */
  fixed?: true
  /** 这一版刚改的。 */
  changed?: true
}

/** 总负责不能删。功能开发和审查需由不同的助手承担。 */
export type BotKind = 'lead' | 'ui' | 'backend' | 'review' | 'test' | 'copy'
export interface Bot {
  kind: BotKind
  name: string
  duty: string
  agent: CommitteeAgent
  /** RoleModel.id。没有专用角色时留空。 */
  model: string
  /** 批准时记录的模型名称。 */
  modelName?: string
  effort: string
  /** false 是只能看，不能改文件。Claude Code 沿用使用者自己的权限设置，界面不写成硬限制。 */
  write: boolean
  /** 这一版刚改的：助手、模型或强度和上一版不同。 */
  changed?: true
  /** 只有开工后的总负责可能带：本项目这段对话的上限（contextLimits 里的一个）。没带按默认的上限。 */
  context?: number
}
// 岗位和脚本角色只在这里对应。没有专用角色时，不能覆盖其他岗位。
export function projectRole({ kind, agent }: Pick<Bot, 'kind' | 'agent'>): RoleId | undefined {
  switch (kind) {
    case 'lead': return 'claude-lead'
    case 'ui': return agent === 'claude' ? 'claude-ui' : undefined
    case 'backend': return agent === 'codex' ? 'codex-write' : agent === 'antigravity' ? 'agy-write' : undefined
    case 'test': return agent === 'codex' ? 'codex-read' : agent === 'antigravity' ? 'agy-read' : undefined
    case 'review': return agent === 'claude' ? undefined : 'codex-review'
    case 'copy': return agent === 'antigravity' ? 'agy-copy' : undefined
  }
}

export const followDefault = '跟随默认分工'
export const invalidReview = ({ kind, agent, model }: Pick<Bot, 'kind' | 'agent' | 'model'>) =>
  projectRole({ kind, agent }) === 'codex-review' && isAgyReviewModel(model) !== (agent === 'antigravity')

/** 没有对应脚本角色时只能选助手，空编号表示沿用默认分工。 */
export function botModels(models: CommitteeSnapshot['models'], kind: BotKind, agent: CommitteeAgent): RoleModel[] {
  const list = models[agent]
  if (!projectRole({ kind, agent })) return list.length ? [{ id: '', name: followDefault, efforts: [] }] : []
  return kind === 'review' ? list.filter(m => !invalidReview({ kind, agent, model: m.id })) : list
}

export const agentNames = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }
export const effortNames = {
  default: '跟 Claude 的设置走', low: '浅', medium: '中', high: '深', xhigh: '很深', max: '极深', ultra: '最深',
}
export const accessNames = { read: '只读', write: '可修改本项目', own: '可修改本项目，其余沿用 Claude 现有权限' }
export const botAccess = (bot: Bot) => !bot.write ? 'read' : bot.agent === 'claude' ? 'own' : 'write'
export const modelText = (models: CommitteeSnapshot['models'], bot: Bot) =>
  !projectRole(bot) ? followDefault : bot.modelName ?? models[bot.agent].find(model => model.id === bot.model)?.name ?? bot.model
export const costText = (n: number | string) => n ? '约 ' + n + ' 元' : '无'

/** 功能开发和审查是不是同一家。 */
export function clashes(bots: readonly Bot[]) {
  const review = bots.find(bot => bot.kind === 'review')
  return review !== undefined && bots.some(bot => bot.kind === 'backend' && bot.agent === review.agent)
}

export const maxBots = 6
/** 项目开工后的岗位分工：岗位不增减，只换助手、模型和深度；总负责还能改本项目的上限。 */
export type BotChoice = Pick<Bot, 'agent' | 'model' | 'effort' | 'context'>
export type BotChange = 'add' | 'remove' | BotChoice
/** 项目现在的岗位分工。 */
export const projectBots = (item: Pick<CommitteeCase, 'approved' | 'proposal'>): readonly Bot[] => item.approved?.bots ?? item.proposal?.bots ?? []
/** 这个岗位不能交给哪几家，各是什么原因：总负责固定由 Claude Code 承担（清单里只列它的模型，不在这里）；设置里关掉的不能选；项目里功能开发和审查需由不同的助手承担。 */
export function botBlocks(bots: readonly Bot[], kind: BotKind, off: readonly CommitteeAgent[], apart: boolean): Partial<Record<CommitteeAgent, 'off' | 'review' | 'backend'>> {
  const blocks: Partial<Record<CommitteeAgent, 'off' | 'review' | 'backend'>> = {}
  const other = kind === 'backend' ? 'review' : kind === 'review' ? 'backend' : undefined, rival = apart && other ? bots.find(bot => bot.kind === other) : undefined
  if (rival && other) blocks[rival.agent] = other
  for (const agent of off) blocks[agent] = 'off'
  return blocks
}

export interface ProposalLine { text: string; changed?: true }
export interface Proposal {
  version: number
  title: string
  verdict: 'do' | 'smaller' | 'dont'
  /** 为什么这么建议，一句话。 */
  reason: string
  /** 从批准那天起第几天做完：顺利时、稳妥时。没批准前按今天算。 */
  days: { smooth: number; steady: number; changed?: true }
  /** 每月大约几元。 */
  cost: number
  risk: string
  disputes: CommitteeDispute[]
  goal: string
  done: ProposalLine[]
  skip: string[]
  deliver: string[]
  milestones: Milestone[]
  bots: Bot[]
  /** 默认没安排、可以再加的岗位。 */
  spares: Bot[]
  risks: { text: string; plan: string }[]
  opinions: { agent: CommitteeAgent; text: string }[]
  /** 没参加的那几家。 */
  absent: CommitteeAgent[]
  /** 和上一版比改了什么；第 1 版是空的。 */
  changes: string[]
}

export const buildSteps = ['folder', 'rules', 'list', 'group', 'first'] as const
export type BuildStep = typeof buildSteps[number]
export const buildProblems = ['identity', 'occupied', 'quit', 'claude', 'other'] as const
export type BuildProblem = typeof buildProblems[number]

export interface CommitteeCase {
  id: string
  idea: string
  at: number
  /**
   * preparing 正在想要问什么；asking 问几句；short 有一家额度用完，等他选；waiting 等那家恢复；meeting 开会中；
   * ready 立项书好了；shelved 先放着；building 正在建项目；started 已开工。
   */
  stage: 'preparing' | 'asking' | 'short' | 'waiting' | 'meeting' | 'ready' | 'shelved' | 'building' | 'started'
  questions: CommitteeQuestion[]
  /** 他答过的，写给人看的原话。 */
  answers: string[]
  /** 额度用完、正等着的几家；short 和 waiting 时才有。 */
  missing?: CommitteeAgent[]
  seats: { agent: CommitteeAgent; model: string; state: 'reading' | 'done' | 'absent' }[]
  /** 准备问题或开会停在半路：写好的留着，等他点「继续评估」。 */
  paused?: true
  /** 停下是因为没评估成，不是应用退出；和 paused 一起出现。 */
  trouble?: true
  /** 三家都写好了，正在合并。 */
  merging?: true
  merger: 'claude' | 'codex'
  proposal?: Proposal
  /** 正在按他说的改。 */
  revising?: true
  /** 上一次没改成：原来那一版还在。 */
  reviseFailed?: true
  /** 修改失败时保留原话，方便再次提交。 */
  reviseKept?: string
  /** 每处分歧选了哪个：分歧 id → 选法 id。 */
  picks: Record<string, string>
  approved?: {
    at: number
    name: string
    dir: string
    /** 建好的群。 */
    key?: string
    /** 现在是第几个里程碑，从 0 起。 */
    step: number
    /** 开工后在群里改过的岗位分工；没改过时没有，按立项书的。立项书保留批准时的记录，不跟着改。 */
    bots?: Bot[]
  }
  /** 已完成的步数和下一步中断的原因。 */
  build?: { done: number; broken?: BuildProblem }
}

export function milestoneDate(base: number, days: number) {
  const date = new Date(base)
  date.setDate(date.getDate() + days)
  return date
}

/** 最晚完成日期给开发天数留六成余量，只能等的天数照实算。 */
export const steadyDays = (smooth: number, waits: number) => Math.ceil((smooth - waits) * 1.6) + waits

/** 立项书按推荐的选法编写，选了别的才按差额调整受影响的阶段；推荐项的天数和费用不能再加一遍。 */
export function schedule(proposal: Proposal, picks: CommitteeCase['picks']) {
  let cost = proposal.cost
  const steps = proposal.milestones.map(({ day, wait }, i) => ({ work: day - (proposal.milestones[i - 1]?.day ?? 0) - (wait?.days ?? 0), wait }))
  for (const { id, step, options } of proposal.disputes) {
    const base = options.find(option => option.recommended), chosen = options.find(option => option.id === picks[id]), at = steps[step - 1]
    if (!base || !chosen || !at || chosen === base) continue
    cost += chosen.cost - base.cost
    at.work += chosen.days - base.days
    // 去掉推荐选法要等的，换成这个选法要等的；阶段里原本就要等的保留。
    const rest = Math.max(0, (at.wait?.days ?? 0) - base.wait), days = rest + chosen.wait
    at.wait = days ? { days, why: [rest && at.wait?.why, chosen.wait && chosen.waitFor].filter(Boolean).join('、') } : undefined
  }
  // 同一阶段可能有几处分歧，差额合计完再保证至少一天，结果才和先后顺序无关。
  let smooth = 0, waits = 0
  const days = steps.map(({ work, wait }) => { waits += wait?.days ?? 0; return smooth += Math.max(1, work) + (wait?.days ?? 0) })
  return { days, waits: steps.map(step => step.wait), smooth, steady: steadyDays(smooth, waits), cost: Math.max(0, cost) }
}

export function canGoWithout(item: Pick<CommitteeCase, 'stage' | 'missing' | 'merger' | 'seats'>): boolean {
  const { stage, missing, seats, merger } = item
  if ((stage !== 'short' && stage !== 'waiting') || !missing?.length) return false
  // 已交回的意见仍然有效，但还要有一家能汇总。
  if (missing.includes('codex') && (merger === 'codex' || missing.includes('claude'))) return false
  return committeeAgents.filter(agent => {
    const seat = seats.find(s => s.agent === agent)
    return seat?.state === 'done' || (seat?.state !== 'absent' && !missing.includes(agent))
  }).length >= 2
}

/** 点了委员会的系统通知：GroupsSnapshot.focus.key 用这个开头，后面接立项 id。 */
export const committeeFocus = 'committee:'
/** 立项时写进群里的岗位分工和本期不做的事项，这条消息的编号用这个开头，后面接立项 id。 */
export const charterPrefix = 'committee:'

export interface CommitteeSnapshot {
  /** 同时评估的立项已达到上限。 */
  busy: boolean
  /** 现在不能评估新想法的原因：agents 只开着 Claude Code 一家，tools 派活工具缺失或不能运行。已有的立项和项目照常能看。 */
  blocked?: 'agents' | 'tools'
  members: CommitteeMember[]
  /** 新的在前。 */
  cases: CommitteeCase[]
  /** 哪几份在等他动手，立项的编号。和提醒、菜单栏是同一份名单。 */
  waiting: string[]
  /** 有几份立项记录读不出来，又认不出是哪个项目的。没有就不写。 */
  lost?: number
  /** 新项目放在哪个文件夹下。 */
  home: string
  models: Record<CommitteeAgent, RoleModel[]>
}

/** 返回 false 是没做成，界面提示再试。 */
export interface CommitteeBridge {
  /** 关掉了 Claude，或者不能立项又没有任何立项记录时为 null，入口不出现。 */
  read(): Promise<CommitteeSnapshot | null>
  /** 有变化就叫一声，由界面重新 read。返回取消订阅。 */
  onChange(listener: () => void): () => void
  attach(file: File): Promise<GroupAttach>
  discard(file: string): Promise<boolean>
  /** 说出想法，返回新的立项 id；没开成为 null。 */
  begin(text: string, files: string[]): Promise<string | null>
  /** 答完去开会：题目 id → 回答；没答的由委员会定。 */
  meet(id: string, answers: Record<string, string>): Promise<boolean>
  /** 有一家额度用完：等它恢复，还是先看另外两家的。 */
  settle(id: string, how: 'wait' | 'without'): Promise<boolean>
  /** 接着准备问题或开会，只补没写完的那几家。 */
  carryOn(id: string): Promise<boolean>
  /** 不立项了，停下并删掉这一次。 */
  drop(id: string): Promise<boolean>
  pick(id: string, dispute: string, option: string): Promise<boolean>
  setBot(id: string, kind: BotKind, change: BotChange): Promise<boolean>
  revise(id: string, text: string): Promise<boolean>
  shelve(id: string): Promise<boolean>
  /** 名称是否已占用。退回的立项可以接回自己的文件夹。 */
  checkName(name: string, id: string): Promise<'ok' | 'taken'>
  /** 批准并开始建项目；只有这一步之后才动磁盘。 */
  approve(id: string, name: string, home: string): Promise<boolean>
  /** 从断的那一步接着建。 */
  resume(id: string): Promise<boolean>
  /** 创建中断后回到立项书，保留已经创建的内容。 */
  back(id: string): Promise<boolean>
  /** 开工后在群里改某个岗位由谁负责、用哪个模型：只影响这个项目，从下一件活起生效。没有这项能力的后台，群里不出现「岗位分工」。 */
  setProjectBot?(id: string, kind: BotKind, choice: BotChoice): Promise<boolean>
}

export const maxName = 20
export type NameProblem = 'empty' | 'space' | 'date' | 'symbol' | 'long'
/** 项目名就是文件夹名：不带空格、日期和特殊符号。 */
export function nameProblem(name: string): NameProblem | undefined {
  if (!name) return 'empty'
  if (/\s/u.test(name)) return 'space'
  if (/(?:19|20)\d{2}[-_./年]?(?:0?[1-9]|1[0-2])(?!\d)|(?:19|20)\d{6}|\d{1,2}月\d{1,2}|(?:19|20)\d{2}年/u.test(name)) return 'date'
  if (!/^[\p{L}\p{N}]+$/u.test(name)) return 'symbol'
  return Array.from(name).length > maxName ? 'long' : undefined
}
