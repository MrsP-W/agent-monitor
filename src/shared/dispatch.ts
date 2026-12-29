import type { BotKind, CommitteeBridge } from './committee.ts'
import type { DailyBridge } from './daily-plan.ts'
import type { ProjectBridge } from './project.ts'

/** 每次开口都要把整段上下文重读一遍。可选的上限（token 数），到了就自动压缩；0 表示不限，用各家自己的默认。 */
export const contextLimits = [100_000, 150_000, 200_000, 300_000, 0] as const
/** 没设过时的上限。和派活脚本 _agent-common.sh 里的默认值一致，改一边要改另一边。 */
export const defaultContextLimit = 150_000
/** 动手前必须先问总指挥的几类事。群里、直接派活、立项写的规则都用这一句。 */
export const mustAsk = '删数据、停服、花钱、对外发消息、改产品方向、新建、轮换或停用密钥、修改权限、正式上线'
/** 总负责没设过时的上限：它要记着整件事，压得太勤会停下来等、还丢细节，放宽一档。只在监控台里用，派活脚本不读。 */
export const leadContextLimit = 200_000
export const contextDefault = (id: RoleId): number => id === 'claude-lead' ? leadContextLimit : defaultContextLimit

/** 群里一句话最多写多少字。 */
export const maxGroupText = 8000

export type GroupSpeaker = 'me' | 'claude' | 'codex' | 'antigravity'
/** 一个附件最大多少字节，一句话最多带几个附件。 */
export const maxGroupFileBytes = 20 * 1024 * 1024
export const maxGroupFiles = 10
/** 总指挥发到群里的图片或文件；主进程拷一份存在群记录旁边，id 指那份拷贝。 */
export interface GroupFile {
  id: string
  name: string
  /** image：png、jpeg、gif、webp 且不超过 5 MB，直接给 Claude 看图；其余是 file，只告诉它存在哪。 */
  kind: 'image' | 'file'
  size: number
}
/** too-big 超过 maxGroupFileBytes；其余读不到或存不下都是 failed。 */
export type GroupAttach = GroupFile | 'too-big' | 'failed'
/** 语音开始听：denied 没给麦克风或语音识别权限；unavailable 这台 Mac 不能在本机识别中文；busy 已经在听。 */
export type GroupListen = 'ok' | 'denied' | 'unavailable' | 'busy' | 'failed'
/** 停下后识别出的整段文字；没听到话时 text 为空串。 */
export type GroupHeard = { text: string } | 'failed'

interface DispatchStep {
  at: number
  kind: 'say' | 'read' | 'edit' | 'test' | 'command'
  text: string
  ok?: boolean
  unsure?: true
  cut?: true
  note?: string
}
interface GroupShot { id: string; name: string; width: number; height: number }
interface StepSum { read?: number; edit?: number; test?: number; failed?: number; passed?: boolean; command?: number }
interface TrailPart { at: number; say?: string; did?: StepSum; shots?: GroupShot[] }
type TrailDetail = (TrailPart & { steps: DispatchStep[] })[]
interface GroupResult { name: string; kind: 'file' | 'link'; target: string }
interface GroupPermit {
  /** 工具名，例如 Bash、Write。 */
  tool: string
  /** 要做的这一步的完整原文，一字不省；看不见的控制字符已换成看得见的写法。 */
  detail: string
}

/** 旧群记录消息结构，供旧记录搬迁、备份静默化与权限模块读取。 */
export interface GroupMessage {
  id: string
  at: number
  from: GroupSpeaker
  kind: 'say' | 'plan' | 'report' | 'ask' | 'summary' | 'failed' | 'stopped' | 'note' | 'status'
  text: string
  goal?: string
  results?: GroupResult[]
  began?: number
  query?: true
  over?: string
  tasks?: { from: Exclude<GroupSpeaker, 'me'>; post?: string; text: string }[]
  options?: string[]
  files?: GroupFile[]
  run?: string
  work?: { ms: number; did: StepSum; parts?: TrailDetail }
  shots?: GroupShot[]
  role?: 'write' | 'read' | 'review' | 'plan' | 'copy' | 'research' | 'browse'
  post?: BotKind
  byMe?: true
  idle?: boolean
  direct?: string
  directTo?: Exclude<GroupSpeaker, 'me'>[]
  missed?: Exclude<GroupSpeaker, 'me'>
  answer?: string
  owner?: string
  origin?: string
  task?: string
  look?: boolean
  tap?: 'pass' | 'start' | 'investigate' | 'phone'
  quota?: string
  permit?: GroupPermit
  expired?: string
  accept?: string
  withdraws?: string
  decided?: { question: string; choice: string }
}

/** 「都停下」没停成时，那句话的结尾。 */
export const haltAgain = '再点一次「都停下」。'
/** 是总指挥自己点的停，不算出错。 */
export const stoppedByMe = (message: Pick<GroupMessage, 'kind' | 'from' | 'byMe'>) => message.kind === 'stopped' && (message.from === 'claude' || message.byMe === true)
/** 权限询问只有这两个回答，第一个只放行这一步。 */
export const permitOptions = ['允许这一次', '不允许'] as const

/** 一家还能不能接活：out 用完了；low 快用完了；ok 够用。读不到就没有这一条。 */
export interface AgentQuota {
  agent: Exclude<GroupSpeaker, 'me'>
  state: 'ok' | 'low' | 'out'
  window: '5h' | 'week'
  /** 还剩百分之几。 */
  left: number
  resetsAt?: number
  /** 按现在的速度撑不到重置时，预计几点用完。 */
  runsOutAt?: number
}

/** 还没回的拍板问题，供旧记录静默化按事归拢。 */
export function openAsks(messages: readonly GroupMessage[]): ReadonlySet<string> {
  const open = new Set<string>(), permits = new Set<string>()
  for (const message of messages) {
    if (message.expired !== undefined) open.delete(message.expired)
    if (message.kind === 'ask') {
      open.delete(message.id); open.add(message.id)
      if (message.permit) permits.add(message.id)
    } else if (message.from === 'me' && !message.query && message.tap !== 'phone') {
      if (message.answer !== undefined) {
        open.delete(message.answer)
      } else {
        let latest: string | undefined
        for (const id of open) { if (permits.has(id)) open.delete(id); else latest = id }
        if (latest !== undefined && message.task === undefined) open.delete(latest)
      }
    }
  }
  return open
}

/** 旧群里另开的一件事结构，供旧记录备份静默化读取。 */
export interface GroupThing {
  parent: string
  title: string
  state: 'preparing' | 'open' | 'failed' | 'merged' | 'dropped'
  openedAt: number
  first?: string
  closedAt?: number
  unmerged?: 'failed' | 'unrun' | 'timeout' | 'stopped'
  auto?: string
}

/** 权限模块返回状态。 */
export type GroupSay = 'ok' | 'not-installed' | 'signed-out' | 'folder-missing' | 'full' | 'closed' | 'limit' | 'checking' | 'failed'

/** 分工里的角色。名字和派活脚本读的 roles.json 里一致，改名要两边一起改。 */
export const roleIds = ['claude-lead', 'claude-ui', 'codex-write', 'codex-read', 'codex-review', 'agy-write', 'agy-read', 'agy-plan', 'agy-copy'] as const
export type RoleId = typeof roleIds[number]
/** 派活脚本会把这两类模型交给 Antigravity，审查不能选用。 */
export const isAgyReviewModel = (model: string): boolean => model.startsWith('gemini-') || model.startsWith('claude-')
/** 可以选的模型。efforts 是能选的思考强度，由浅到深；空的表示这个模型不分强度。Claude 的第一项 default 表示跟着 Claude 自己的设置走。 */
export interface RoleModel { id: string; name: string; efforts: string[] }
export interface RoleSetting {
  id: RoleId
  /** 当前由哪一家执行。 */
  agent: Exclude<GroupSpeaker, 'me'>
  model: string
  /** 模型不分强度时为空。 */
  effort: string
  /** 上下文上限，contextLimits 里的一个。claude-ui 是分工那段对话里的帮手，跟 claude-lead 用同一个上限，不能单独设；派活脚本还不会读上限时 Codex、Antigravity 的也为空。 */
  context?: number
  /** 和默认不一样，可以恢复默认。 */
  changed: boolean
  /** 现在选的模型已经不在清单里，派活会失败或换成后备，要重选。 */
  missing?: true
}
export interface RolesSnapshot {
  roles: RoleSetting[]
  /** 没读到某一家的清单时是空的，那一家只能看不能改。 */
  models: Record<Exclude<GroupSpeaker, 'me'>, RoleModel[]>
  /** 在设置里关掉的几家：打开后才能选，和没读到清单分开说。都开着就不带。 */
  off?: Exclude<GroupSpeaker, 'me'>[]
}

export interface DispatchBridge {
  /** 开始听：录音和识别都在本机，不往外传。 */
  listen(): Promise<GroupListen>
  /** 停下并拿到整段文字。 */
  stopListening(): Promise<GroupHeard>
  /** 边说边出的文字（整段替换，不是追加）；done 为 true 时是助手自己停了（到五分钟或出错），界面该收尾。返回取消订阅。 */
  onHearing(listener: (text: string, done: boolean) => void): () => void
  /** 每个角色用哪个模型。派活脚本还不会读分工配置时为 null，入口不出现。 */
  roles(): Promise<RolesSnapshot | null>
  /** 改一个角色；不带 choice 是恢复默认，上限也一起恢复；choice 不带 context 时上限不动。下一件派出去的活就按新的来。没存上时为 null。 */
  setRole(id: RoleId, choice?: { model: string; effort: string; context?: number }): Promise<RolesSnapshot | null>
  /** 项目成立委员会。后台还不会时不带，入口不出现。 */
  committee?: CommitteeBridge
  /** 今日分工。脚本不可用时由主进程返回 null，入口不出现。 */
  daily?: DailyBridge
  onFocus?(listener: (key: string) => void): () => void
  project?: Pick<ProjectBridge, 'backups' | 'backupNow' | 'restore' | 'onChange' | 'notes' | 'saveNote'>
}
