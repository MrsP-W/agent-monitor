import { botKinds, clashes, everyone, posts, type BotKind } from './room-posts.ts'
import { isAgyReviewModel, type GroupAttach, type GroupSpeaker, type RoleId, type RoleModel } from './dispatch.ts'
export { clashes, type BotKind } from './room-posts.ts'

/** 项目成立委员会：说一个想法，三家各看一遍，合成一份立项书，批准后写好项目文档，交给 Claude。 */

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
}
// 岗位和脚本角色只在这里对应。没有专用角色时，不能覆盖其他岗位。
export function projectRole({ kind, agent }: Pick<Bot, 'kind' | 'agent'>): RoleId | undefined {
  switch (kind) {
    case 'lead': return 'claude-lead'
    case 'ui': return agent === 'claude' ? 'claude-ui' : undefined
    case 'routine':
    case 'backend': return agent === 'codex' ? 'codex-write' : agent === 'antigravity' ? 'agy-write' : undefined
    case 'test': return agent === 'codex' ? 'codex-read' : agent === 'antigravity' ? 'agy-read' : undefined
    case 'review': return agent === posts.review.agent ? 'codex-review' : undefined
    case 'copy': return agent === 'antigravity' ? 'agy-copy' : undefined
  }
}

export const followDefault = '跟随默认分工'
export const invalidReview = ({ kind, agent, model }: Pick<Bot, 'kind' | 'agent' | 'model'>) =>
  kind === 'review' && (agent !== posts.review.agent || isAgyReviewModel(model))

/** 没有对应脚本角色时只能选助手，空编号表示沿用默认分工。 */
export function botModels(models: CommitteeSnapshot['models'], kind: BotKind, agent: CommitteeAgent): RoleModel[] {
  if (kind === 'review' && agent !== posts.review.agent) return []
  const list = models[agent]
  if (!projectRole({ kind, agent })) return list.length ? [{ id: '', name: followDefault, efforts: [] }] : []
  return kind === 'review' ? list.filter(m => !invalidReview({ kind, agent, model: m.id })) : list
}

export const agentNames = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }
export const effortNames = {
  default: '跟随 Claude', low: '浅', medium: '中', high: '深', xhigh: '很深', max: '极深', ultra: '最深',
}
export const accessNames = { read: '只读', write: '可修改本项目', own: '可修改本项目，其余沿用 Claude 现有权限' }
export const botAccess = (bot: Bot) => !bot.write ? 'read' : bot.agent === 'claude' ? 'own' : 'write'
export const modelText = (models: CommitteeSnapshot['models'], bot: Bot) =>
  !projectRole(bot) ? followDefault : bot.modelName ?? models[bot.agent].find(model => model.id === bot.model)?.name ?? bot.model
export const costText = (n: number | string) => n ? '约 ' + n + ' 元' : '无'

export const maxBots = botKinds.length
/** 项目开工后的岗位分工：岗位不增减，只换助手、模型和深度。 */
export type BotChoice = Pick<Bot, 'agent' | 'model' | 'effort'>
export type BotChange = 'add' | 'remove' | BotChoice
// 仅供旧群校验，传入除自己外仍在用的群。
export function roomNameProblem(name: string, members: readonly { name: string }[], rooms: readonly { name: string }[]) {
  if (!name.trim()) return 'name'
  if (members.some(m => !m.name.trim() || m.name !== m.name.trim() || [everyone, 'me'].includes(m.name.toLowerCase()))) return 'members'
  const low = (text: string) => text.trim().toLowerCase()
  if (new Set(members.map(m => low(m.name))).size !== members.length || rooms.some(r => low(r.name) === low(name))) return 'same-name'
}

/** 点名靠岗位名认：名字里的空格去掉，「@设计 复核一下」才不会认成「设计 复核」；重名的后一个带上序号，不会两个一起点到。 */
export function distinctNames(bots: readonly Bot[]): readonly Bot[] {
  const used = new Set<string>()
  const next = bots.map(bot => {
    const base = bot.name.replace(/\s+/gu, '') || bot.name
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = base + n
    used.add(name.toLowerCase())
    return name === bot.name ? bot : { ...bot, name }
  })
  return next.every((bot, i) => bot === bots[i]) ? bots : next
}
/** 项目现在的岗位分工。名字在写立项书、读进来时就理顺了，立项书、项目文件和派活用的是同一个。 */
export const projectBots = (item: Pick<CommitteeCase, 'approved' | 'proposal'>): readonly Bot[] => item.approved?.bots ?? item.proposal?.bots ?? []
export function botBlocks(bots: readonly Bot[], kind: BotKind, off: readonly CommitteeAgent[], fixed: boolean) {
  const blocks: Partial<Record<CommitteeAgent, 'off' | 'review'>> = {}
  if (fixed && (kind === 'backend' || kind === 'routine' || kind === 'review')) {
    for (const agent of committeeAgents) {
      if (clashes(bots.map(bot => bot.kind === kind ? { kind, agent } : bot))) blocks[agent] = 'review'
    }
  }
  for (const agent of off) blocks[agent] = 'off'
  return blocks
}

/** 可能已经够用的现成办法：先试几天，再定要不要立项。 */
export interface Trial {
  /** 用什么，一句话。 */
  tool: string
  /** 照着做就能试起来的几步。 */
  steps: string[]
  /** 试的时候看什么，每条都能答是或否。 */
  look: string[]
  /** 试成什么样就不用立项了。 */
  enough: string
  days: number
  /** 试用要花几元，不花写 0。 */
  cost: number
}
/** 做好以后怎么上线：auto 审查和测试通过就上线；local 先装到他电脑上，他说发布才公开；ask 每次先问。 */
export const releases = ['auto', 'local', 'ask'] as const
export type Release = typeof releases[number]
/** 写进给 Claude 的规矩。没选过的旧立项照原来的，每次先问。 */
const releaseRules: Record<Release, string> = {
  auto: '审查和测试都通过，就直接上线，不用再问用户。上线后核对线上结果，再向用户汇报。',
  local: '审查和测试都通过，就直接装到用户这台电脑上，不用再问。用户说「发布」，才公开发布。',
  ask: '每次上线或公开发布前，先问用户，得到明确同意再做。',
}
export const releaseLine = (release: Release) => '上线：' + releaseRules[release]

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
  trial?: Trial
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

/** 一位委员交回的完整意见。 */
export interface CommitteeView {
  /** 本人原话。 */
  opinion: string
  verdict: Proposal['verdict']
  scope: string
  /** 分几步做。 */
  milestones: string[]
  bots: string[]
  risks: string[]
  /** 做好以后每月约几元。 */
  cost: number
  /** 对他回答的看法。 */
  answers: string
}
/** 立项书写好以前他补充的一句，汇总时一起考虑。 */
export interface CommitteeNote { at: number; text: string }
export const maxResearch = 1000
export type ResearchWhy = 'permission' | 'helper' | 'busy' | 'timeout' | 'stopped' | 'other'
export const maxNotes = 10, maxNote = 500
/** 还能补充的几步。立项书写好以后改用「提出修改」。 */
export const canAddNote = (stage: CommitteeCase['stage']) => stage === 'preparing' || stage === 'asking' || stage === 'scoping' || stage === 'confirming' || stage === 'researching' || stage === 'waiting' || stage === 'meeting'

export const buildSteps = ['folder', 'docs', 'list'] as const
export type BuildStep = typeof buildSteps[number]
export const buildProblems = ['identity', 'occupied', 'quit', 'claude', 'other'] as const
export type BuildProblem = typeof buildProblems[number]

export interface CommitteeCase {
  id: string
  idea: string
  at: number
  /**
   * preparing 正在想要问什么；asking 等他答追问；scoping 按回答起草要查的问题；confirming 等他确认查什么、怎么查；researching 调研或等空位开评；waiting 有额度用完的，等它恢复；meeting 开会中；
   * ready 立项书好了；shelved 先放着；building 正在建文件夹、写文档；started 文档写好了，交给 Claude 的情况看 approved.handoff。
   */
  stage: 'preparing' | 'asking' | 'scoping' | 'confirming' | 'researching' | 'waiting' | 'meeting' | 'ready' | 'shelved' | 'building' | 'started'
  research?: {
    question: string
    deep: boolean
    state: 'draft' | 'running' | 'done' | 'failed' | 'skipped'
    text?: string
    why?: ResearchWhy
    /** 确认发送的时间。 */
    at?: number
  }
  questions: CommitteeQuestion[]
  /** 他答过的，写给人看的原话。 */
  answers: string[]
  /** 哪一题答的是什么：题目 id → 回答。没答的由委员会定。 */
  replies: Record<string, string>
  /** 随想法交上来的附件，只有名字。 */
  files: string[]
  /** 他补充的话，按先后。 */
  notes?: CommitteeNote[]
  /** 各位委员交回的意见，交回一份多一份。 */
  views: Partial<Record<CommitteeAgent, CommitteeView>>
  /** 额度用完、正等着的几家；waiting 时才有。 */
  missing?: CommitteeAgent[]
  /** took 是评估用了几毫秒。 */
  seats: { agent: CommitteeAgent; model: string; state: 'reading' | 'done' | 'absent'; took?: number }[]
  /** 正在做的这一步从几点开始；停着时没有。 */
  since?: number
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
  /** 他亲手选过的分歧。没选过的才跟着新一版的推荐走。 */
  chosen?: string[]
  /** 等额度恢复后接着做哪一步。没写的从准备问题开始。 */
  resume?: 'scoping'
  /** 改到一半，能改的几家额度都用完了：等哪几家，恢复了自己接着改。 */
  reviseWaiting?: CommitteeAgent[]
  /** 上一次没改成：原来那一版还在。 */
  reviseFailed?: true
  /** 修改失败时保留原话，方便再次提交。 */
  reviseKept?: string
  /** 每处分歧选了哪个：分歧 id → 选法 id。 */
  picks: Record<string, string>
  /** 正在试现成的办法，这时 stage 是 shelved。到了 until 就请他定；enough 是他说够用，不立项了。 */
  trying?: { at: number; until: number; enough?: true }
  /** 试过、不够用：试的是什么，从哪天试起。改过立项书也留着。 */
  tried?: { at: number; tool: string }
  /** 退回立项书以前选的上线办法，重新批准时先选好它。 */
  release?: Release
  /** 建好的项目文件夹已经不在了；只在读出来给页面看时有。 */
  folderGone?: true
  approved?: {
    at: number
    /** 旧记录没有，按每次先问算。 */
    release?: Release
    name: string
    dir: string
    /** 原来的文件夹没了、重新建的时间：同一个位置更早的 Claude 会话是旧项目的，不接。 */
    since?: number
    /** 开工后改过的岗位分工；没改过时没有，按立项书的。立项书保留批准时的记录，不跟着改。 */
    bots?: Bot[]
    /** 交给 Claude 的情况。没有就是还没交过。 */
    handoff?: {
      /** 上次打开 Claude 新会话草稿的时间；打开不等于已经发送。 */
      openedAt: number
      /** 在这个文件夹里找到的 Claude 会话编号，有了就算接手。 */
      session?: string
      /** 把「文档更新了」那段话复制走的时间。 */
      toldAt?: number
    }
    /** 上次写文档的时间：写好、重新批准、换岗位都算。 */
    docsAt?: number
    /** 这几份文档他自己改过，这次没有覆盖。 */
    kept?: string[]
  }
  /** 开工以后做到哪里，读「项目进度.md」得来；只在读出来给页面看时有。 */
  progress?: ProjectProgress
  /** 已完成的步数和下一步中断的原因。 */
  build?: { done: number; broken?: BuildProblem; detail?: string }
}

/** 「项目进度.md」由 Claude 随做随记，监控台只读。状态只有这四种。 */
export const stageStates = ['未开始', '进行中', '等验收', '已验收'] as const
export interface ProjectStage {
  n: number
  title: string
  state: typeof stageStates[number]
  /** 哪天做完的，写成 2026-01-31。 */
  done?: string
  /** 验收标准逐条写了结果的，各有几条。 */
  checks?: { passed: number; open: number; dropped: number }
}
export interface ProjectProgress {
  /** 从第 1 阶段往下排。有一个阶段认不出来，就一个也不给，改给原文。 */
  stages: ProjectStage[]
  /** 要他动手才能接着做的。旧格式的文档没有这一栏。 */
  waits?: { text: string; since?: string }[]
  /** 没审、没测、没核实、等别人的。from 是哪个阶段留下的，plan 是打算什么时候补。 */
  left?: { text: string; from?: number; plan?: string }[]
  /** 认不出来时的原文。阶段和原文都没有，就是没读到这份文档。 */
  raw?: string
}
/** 等验收的最先，再是正在做的、该做的；都验收了就没有。前面有阶段还开着，后面先做完的也要看得到。 */
export const currentStage = ({ stages }: ProjectProgress) => (['等验收', '进行中', '未开始'] as const).flatMap(state => stages.find(stage => stage.state === state) ?? [])[0]
/** 文档动过没有。监控台写好的那一版，每个阶段都是「未开始」，两栏都空着。 */
export const underway = ({ stages, waits, left, raw }: ProjectProgress) => stages.some(stage => stage.state !== '未开始') || !!(waits?.length || left?.length || raw)
/** 项目停下来等他的：做完一个阶段等他验收，或者写明了要他动手。清单、总览、菜单栏都按这一份说。 */
export function projectWait(progress: ProjectProgress): { stage: ProjectStage; since?: string | undefined } | { items: NonNullable<ProjectProgress['waits']>; since?: string | undefined } | undefined {
  const stage = currentStage(progress), { waits = [] } = progress
  if (stage?.state === '等验收') return { stage, since: stage.done }
  if (waits.length) return { items: waits, since: waits.flatMap(({ since }) => since ?? []).sort()[0] }
}
/** 从那天到今天过了几天；没写日期、写到以后去了的，算 0。 */
export function daysSince(day: string | undefined, now: number) {
  if (!day) return 0
  const [y, m, d] = day.split('-').map(Number), today = new Date(now)
  return Math.max(0, Math.round((Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(y!, m! - 1, d)) / 86_400_000))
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

/** 没额度的那几家意见都交了，只差汇总：不是少一家评估，是换一家汇总。 */
export const onlyMerge = ({ seats }: Pick<CommitteeCase, 'seats'>, missing: readonly CommitteeAgent[]): boolean => missing.every(agent => seats.find(seat => seat.agent === agent)?.state === 'done')
export function canGoWithout(item: Pick<CommitteeCase, 'stage' | 'missing' | 'merger' | 'seats'>, off: readonly string[] = []): boolean {
  const { stage, missing, seats, merger } = item
  if (stage !== 'waiting' || !missing?.length) return false
  // 已交回的意见仍然有效，但还要有一家能汇总。
  if (missing.includes('codex') && (merger === 'codex' || missing.includes('claude'))) return false
  if (off.includes(missing.includes('claude') ? 'codex' : merger)) return false
  return committeeAgents.filter(agent => {
    const seat = seats.find(s => s.agent === agent)
    return seat?.state === 'done' || (seat?.state !== 'absent' && !missing.includes(agent) && !off.includes(agent))
  }).length >= 2
}

/** 点了委员会的系统通知：调度焦点编号用这个开头，后面接立项 id。 */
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
  /** 答完追问：题目 id → 回答；没答的由委员会定。接着起草调研问题，没装提问助手时直接开评。 */
  meet(id: string, answers: Record<string, string>): Promise<boolean>
  /** 确认查什么、怎么查；null 是不查，直接开评。 */
  lookup(id: string, research: { question: string; deep: boolean } | null): Promise<boolean>
  /** 有一家额度用完：等它恢复，还是先看另外两家的。 */
  settle(id: string, how: 'without'): Promise<boolean>
  /** 调研时不再等，直接开评。其余时候接着准备问题或开会，只补没写完的那几家。 */
  carryOn(id: string): Promise<boolean>
  /** 补充一句，汇总时一起考虑；正在汇总的会带上它重新汇总。立项书已经写好、写满了为 false。 */
  note(id: string, text: string): Promise<boolean>
  /** 不立项了，停下并删掉这一次；已搁置的也能删，这时 shelved 为真。建好的项目文件夹不动。 */
  drop(id: string, shelved: boolean): Promise<boolean>
  pick(id: string, dispute: string, option: string): Promise<boolean>
  setBot(id: string, kind: BotKind, change: BotChange): Promise<boolean>
  revise(id: string, text: string): Promise<boolean>
  shelve(id: string): Promise<boolean>
  /** 现成的办法：start 开始试，more 再试两天，enough 够用、不立项，short 不够用、回到立项书。 */
  tryFirst(id: string, how: 'start' | 'more' | 'enough' | 'short'): Promise<boolean>
  /** 名称是否已占用。退回的立项可以接回自己的文件夹。 */
  checkName(name: string, id: string): Promise<'ok' | 'taken'>
  /** 批准并开始建项目；只有这一步之后才动磁盘。 */
  approve(id: string, name: string, home: string, release: Release): Promise<boolean>
  /** 从断的那一步接着建。 */
  resume(id: string): Promise<boolean>
  /** 创建中断后，或文档写好以后要改立项书时，回到立项书。已经创建的内容和交接情况都保留，重新批准时更新文档。 */
  back(id: string): Promise<boolean>
  /** 文档写好以后换某个岗位的助手或模型：更新「员工配置.md」并提交。edited 是他自己改过这份文档，没有覆盖。 */
  setProjectBot(id: string, kind: BotKind, choice: BotChoice): Promise<'ok' | 'edited' | 'failed'>
  /** 交给 Claude：这个文件夹已有 Claude 会话就打开它（existing），没有就打开填好开场白的新会话草稿（opened），由他自己点发送。 */
  /** done 是他办好的那件在等他的事（waitText 的写法）：要新开会话时，把回话一起填好；会话开在终端里、认不准是哪个标签页时不打开，回 'tab'。 */
  handoff(id: string, done?: string): Promise<'opened' | 'existing' | 'tab' | 'failed'>
  /** 他复制走了「文档更新了」那段话，不再提醒。 */
  told(id: string): Promise<boolean>
  /** 在访达里打开项目文件夹。 */
  openFolder(id: string): Promise<boolean>
}

/** 交接的文档，都在新项目文件夹的最上层。 */
export const handoffFiles = { product: '产品说明.md', staff: '员工配置.md', progress: '项目进度.md', research: '调研资料.md' } as const
/** 「项目进度.md」最前面的两栏，监控台按这两个标题读。 */
export const progressSections = { waits: '在等用户', left: '还没了结' } as const
const { waits, left } = progressSections
/** 这几条既写进新项目的 AGENTS.md，也发给老项目的 Claude，两处说的一样。me 是对着 Claude 说话时的自称。 */
export const progressRules = (me: '用户' | '我') => [
  `要${me}动手才能接着做的事，写进「${waits}」，一件一行，直接写要做什么：- 2026-01-31 起：重新登录后台。能接着做了就删掉。等验收只改阶段的状态，不写在这里。`,
  `没审、没测、没核实、在等别人的事，都写进「${left}」，一件一行：- 第 1 阶段：手机上没试过。打算：第 2 阶段一起试。做完了，或者${me}说不做了，才删掉。`,
  '这两栏的标题都留着，一件也没有就写「无」。',
  '「检查结果」按验收标准逐条写，每条开头是「已验证」「没验证」或「不做了」，后面写依据。试过没通过的也写「没验证」，写清哪里不行。',
  `汇报验收时，先说几条验证了、几条没有，再说「${left}」里有哪几件、要${me}定什么，最后放逐条结果。`,
  `${me}说通过，只表示可以做下一个阶段，「${left}」照样留着。下一个阶段开头，先说上次留下几件、这次先补哪几件。`,
]
/** 老项目的进度文档没有这两栏，或者写得认不出来：由他把这段话发给 Claude 补上。 */
export const formatText = `请把「${handoffFiles.progress}」整理成下面的格式，没有这份就新建。只整理格式，不算我验收通过：原来在等我验收、等我回话的，整理完继续等；原来正在做的，接着做。

1. 最前面加「## ${waits}」和「## ${left}」两节，一件也没有就写「无」。前面几个阶段留下的，也补进去。
2. 每个阶段的标题写成「## 第 1 阶段：名称」，按 1、2、3 往下编号，下面一行写「- 状态：」，只用这四种：${stageStates.join('、')}。
3. 做完了的阶段，对着「${handoffFiles.product}」里的验收标准，在「- 检查结果：」下面逐条补上结果，一条一行。

以后照这几条做，也写进 AGENTS.md，写进去时把「我」换成「用户」：
${progressRules('我').map(rule => '- ' + rule).join('\n')}`
/** 交给过 Claude 以后文档又改过，还没告诉它。 */
export const docsNewer = ({ docsAt, handoff }: NonNullable<CommitteeCase['approved']>) =>
  handoff !== undefined && docsAt !== undefined && docsAt > Math.max(handoff.openedAt, handoff.toldAt ?? 0)
/** 开工以后找不到原来的会话，重新开一个时用这段。 */
export const resumeText = (name: string) => `接着做「${name}」。请先读 AGENTS.md、${handoffFiles.product} 和 ${handoffFiles.progress}，告诉我做到哪里、还有什么没了结、有什么在等我，等我确认再继续。`
/** 在等他的一件事，带上从哪天起：两件事写得一样时靠它分清。 */
export const waitText = ({ text, since }: { text: string; since?: string }) => (since ? since + ' 起：' : '') + text
/** 他点了「办好了」：复制给他，粘贴到这个项目的 Claude 会话里发。Claude 只认新会话带着的话，打开原来的会话带不进去。写上项目名，粘错了会话对方也看得出来。 */
export const doneText = (name: string, item: string) => `「${name}」在等我办的这一件办好了，请接着做，并更新「${handoffFiles.progress}」里的「${waits}」：\n${item}`
/** 点「办好了」时找不到原来的会话，新开一个用这段。 */
export const resumeDoneText = (name: string, item: string) => `请先读 AGENTS.md、${handoffFiles.product} 和 ${handoffFiles.progress}。\n${doneText(name, item)}`
/** AGENTS.md 写好以后又改过的，监控台不动那份文件，由他发这段话让 Claude 换上线办法。填进 Claude 新会话的开场白；自动打开不了时，他复制过去用的也是这一段。updated 是交给过 Claude 以后又改了文档。 */
export const openingText = ({ name, release, kept }: Pick<NonNullable<CommitteeCase['approved']>, 'name' | 'release' | 'kept'>, updated = false) => (updated
  ? `「${name}」的项目文档更新了。请重新读 AGENTS.md、${handoffFiles.product} 和 ${handoffFiles.staff}，先告诉我有哪些变化、会影响哪些已经做的事，等我确认再继续。`
  : `这是刚立项的「${name}」。请先读 AGENTS.md、${handoffFiles.product} 和 ${handoffFiles.staff}，用几句话复述目标、第一阶段要交什么、每个岗位由谁做，然后只做第一阶段，做完停下来给我看。`)
  + (release && kept?.includes('AGENTS.md') ? `\n\nAGENTS.md 写好以后又改过，里面的上线办法没有跟着换。先把它改成这一句，写得更严的要求照旧：\n${releaseLine(release)}` : '')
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
