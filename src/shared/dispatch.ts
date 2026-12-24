import type { Acceptance } from './acceptance.ts'
import type { ChangesSnapshot, ChangeText, CommitResult, DropResult, MergeAgreed, MergeResult } from './changes.ts'
import type { CommitteeBridge } from './committee.ts'
import type { PreviewBridge } from './preview.ts'
import type { ProjectBridge } from './project.ts'

/** 派活脚本留下的一条运行记录。脚本是使用者本机的工具，没装时整页不出现。 */
export interface DispatchStep {
  at: number
  /** say 是助手自己说的话，read 包含搜索和看改动，test 是跑测试或检查。 */
  kind: 'say' | 'read' | 'edit' | 'test' | 'command'
  /** say 为原话，edit 为文件名，其余为命令或读取的文件。 */
  text: string
  /** 已经有结果时给出是否成功。 */
  ok?: boolean
}

/**
 * 派活没正常做完时的原因（运行中、正常做完或认不出原因时为空）：
 * - stalled：15 分钟没有进展，被自动停下（退出码 124）
 * - time-limit：运行总时长超过上限，被自动停下（退出码 124）
 * - handoff：额度用完或需要换人接手（退出码 75）
 * - quota：从错误日志末尾认出额度用完
 * - signed-out：从错误日志末尾认出没登录或登录失效
 * - sandbox：从错误日志末尾认出沙箱拦了命令或写入
 * - network：从错误日志末尾认出网络超时或连接失败
 * - stopped：收到终止信号被停下（退出码 129、130、143）
 * - lost：进程没了也没留下结束记录
 */
export type DispatchReason =
  | 'stalled'
  | 'time-limit'
  | 'handoff'
  | 'quota'
  | 'signed-out'
  | 'sandbox'
  | 'network'
  | 'stopped'
  | 'lost'

/** 每次开口都要把整段上下文重读一遍。可选的上限（token 数），到了就自动压缩；0 表示不限，用各家自己的默认。 */
export const contextLimits = [100_000, 150_000, 200_000, 300_000, 0] as const
/** 没设过时的上限。和派活脚本 _agent-common.sh 里的默认值一致，改一边要改另一边。 */
export const defaultContextLimit = 150_000
/** 一段对话现在的上下文。 */
export interface ContextUse {
  /** 最近一次调用读进去的 token 数；刚压缩完、还没再开口时是压缩后的大小。 */
  used: number
  /** 这段对话开起来时用的上限；0 表示不限，读不到时为空。 */
  limit?: number
  /** 压缩过几次，没压过为空。 */
  compactions?: number
}
/** 项目群里 Claude Code 那段一直接着说的对话。 */
export interface GroupContext extends ContextUse {
  limit: number
  /** 正在压缩（手动或自动）。 */
  compacting?: true
  /** 最近一次压缩前后的大小。 */
  last?: { at: number; before: number; after: number; auto: boolean }
}
/** 手动压缩：busy 正在说话或动手，等这一轮完再压；small 本来就不大，没什么可压；其余同 GroupSay。 */
export type GroupCompact = GroupSay | 'busy' | 'interrupted' | 'small'

export interface DispatchRun {
  /** 「脚本名/记录目录名」。 */
  id: string
  agent: 'codex' | 'antigravity'
  role: 'write' | 'read' | 'review' | 'plan' | 'copy' | 'research' | 'browse'
  model: string
  title: string
  dir: string
  /** 派出这件活的 Claude 对话编号，空串表示不是从 Claude 对话派出的。 */
  session: string
  /** lost 表示进程没了却没留下结束记录。 */
  state: 'running' | 'done' | 'failed' | 'stopped' | 'lost'
  /** 还在跑，但模型已经写完，脚本正在验收（check）或审查（review）。 */
  gate?: 'check' | 'review'
  /** 读到 exit 文件时的退出码；运行中或 lost 时为空。 */
  exitCode?: number
  /** 没正常做完时的原因；运行中、正常做完或认不出时为空。 */
  reason?: DispatchReason
  /** 只有 stopped 有：是总指挥自己在监控台点停的。别处把进程结束了、旧记录都没有这一笔，照出错算。 */
  byMe?: true
  startedAt: number
  endedAt?: number
  /** 最后一次有动静的时间。 */
  lastAt: number
  /** 按时间升序。快照里只带最近 6 步，详情里最多 200 步。 */
  steps: DispatchStep[]
  /** 动过的不同文件数。 */
  files: number
  /** 还没开口或记录里读不到用量时为空。 */
  context?: ContextUse
}

/** Claude 桌面应用左栏里的一段对话。 */
export interface DispatchChatSource {
  /** 所在项目目录，工作树算在原项目里。 */
  dir: string
  /** 已归档或由定时任务开的，左栏里不显示。 */
  hidden: boolean
}
/** Claude 桌面应用左栏里的一个项目，顺序和左栏一致。key 是分组编号或「dir:目录」。 */
export interface DispatchProjectSource { key: string; name: string; chats: DispatchChatSource[] }

export interface DispatchSnapshot { at: number; runs: DispatchRun[] }
export interface DispatchDetail { run: DispatchRun; task: string; report: string }
export type DispatchStop = 'stopped' | 'ended' | 'failed'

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
/** 做出来的东西，点一下能打开。file 的 target 是完整路径，link 是网址。 */
export interface GroupResult { name: string; kind: 'file' | 'link'; target: string }
export interface GroupMessage {
  id: string
  at: number
  from: GroupSpeaker
  /**
   * say 普通的话；plan 分工；report 做完自己那份的汇报；ask 等总指挥拍板；summary 全做完后的收尾；failed 出错没做完；stopped 被停下；
   * note 记下总指挥定过的长期要求或项目目标，换新对话时一直带着；status 监控台自己算出来说的（答进度、用量超线），没有调模型，from 固定是 claude 但界面写「监控台」。 */
  kind: 'say' | 'plan' | 'report' | 'ask' | 'summary' | 'failed' | 'stopped' | 'note' | 'status'
  text: string
  /** 只有 plan 有：这件事的目标，一句话。和上一件写得一样就是接着做上一件。 */
  goal?: string
  /** 只有 report、summary 可能有：成果。 */
  results?: GroupResult[]
  /** Codex、Antigravity 的消息：这件活是什么时候派出去的，用来归到当时那件事。 */
  began?: number
  /** 总指挥这句只是问进度，监控台自己答了，没有送给 Claude；不算新的事，也不算回答拍板。 */
  query?: true
  /** 只有用量超线的 status 有：「task:<这件事的 id>」或「day:<年-月-日>」，同一条只提醒一次。 */
  over?: string
  /** 只有 plan 有：谁做什么。 */
  tasks?: { from: Exclude<GroupSpeaker, 'me'>; text: string }[]
  /** 只有 ask 有：可以直接点的回答，第一个是推荐的。 */
  options?: string[]
  /** 只有总指挥的话可能有：随这句话发出的附件。 */
  files?: GroupFile[]
  /** Codex、Antigravity 的汇报对应哪件活，用来看细节。 */
  run?: string
  /** 只有 stopped 有：总指挥自己点停了这件活。判断用 stoppedByMe。 */
  byMe?: true
  /** 只有 Claude 的 say、report、summary 可能有。true：这件事最近一次出错或停下以后，它没改东西也没派活，只是说话，或只看了看文件。false：那以后动过手。旧记录和接回来说不准的没有。 */
  idle?: boolean
  /** 监控台直接派的活交回时，指向总指挥的原话。 */
  direct?: string
  /** Claude Code 用不了、监控台按点名直接派活时，总指挥的话里记下点到的几家，都交回才算做完。旧记录没有。 */
  directTo?: DispatchRun['agent'][]
  /** 只有 status 有：点到的这一家没派出去，或没留下结果，正文就是原因。 */
  missed?: DispatchRun['agent']
  /** 总指挥点了某个问题的选项时，是哪一条 ask 的 id。 */
  answer?: string
  /** 发话时的初步归属，没指定事时仍可由分工目标修正。 */
  owner?: string
  /** 实际触发这一轮或这次派活的原话，拍板沿用那一句的权限。 */
  origin?: string
  /** 总指挥指定这句说给哪件事，值是那件事（GroupTask）的 id，「new」是新的一件。 */
  task?: string
  /** 总指挥的话：这句选了「只看不改」，没有就是「动手做」，旧记录也是。ask：问的那一刻是不是只看，旧记录没有。 */
  look?: boolean
  /** 他没打字，是点了按钮以后监控台替他下达的：pass 通过上一阶段，start 开始这一阶段，investigate 去查网站。界面写「你点了……」，不写成他说的。 */
  tap?: 'pass' | 'start' | 'investigate'
  /** 只有额度提醒的 status 有：「哪一家:哪个窗口:low 或 out:重置时间」，同一个群里同一条只提醒一次。 */
  quota?: string
  /** 只有 ask 有：Claude Code 被权限拦住的一步，要总指挥点「允许这一次」才做。 */
  permit?: GroupPermit
  /** 只有 status 有：这条 ask 的询问已经失效（Claude 停了、撤回了），没有执行，不用再答。 */
  expired?: string
  /** 只有 status 有：这是哪件事（GroupTask.id）的标准变动或核对结果，点了打开任务卡。 */
  accept?: string
  /** 只有 status 有：撤回了哪一句，值是那条消息的 id。那句没送到，改放进「没发出去」，算事情、算拍板时都当它没说过。 */
  withdraws?: string
  /** 只有 status 有：他在页面上点定的一件事，列进决定记录。只当记录看，哪里都不拿它做判断。 */
  decided?: { question: string; choice: string }
}
/** 「都停下」没停成时，那句话的结尾。 */
export const haltAgain = '再点一次「都停下」。'
/** 是总指挥自己点的停，不算出错。Claude Code 说「都停下了」只有他点了停才会有，旧记录也认得出；派出去的活要看有没有记下是他点的。 */
export const stoppedByMe = (message: Pick<GroupMessage, 'kind' | 'from' | 'byMe'>) => message.kind === 'stopped' && (message.from === 'claude' || message.byMe === true)
export interface GroupPermit {
  /** 工具名，例如 Bash、Write。 */
  tool: string
  /** 要做的这一步的完整原文，一字不省；看不见的控制字符已换成看得见的写法。界面必须原样显示，不当 Markdown 画。 */
  detail: string
}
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
/** 总指挥最近一句选的是不是「只看不改」；问进度的不算。before 只看这个时间之前说的。 */
export const lookAt = (messages: readonly GroupMessage[], before = Infinity) =>
  messages.findLast(message => message.from === 'me' && !message.query && message.at <= before)?.look === true
/** 点拍板选项时不看输入框旁选的是什么，照问这一题时的来；没记下的按引出它的那句话，派出去的活问的看派它出去的时候。 */
export const lookOf = (messages: readonly GroupMessage[], ask: GroupMessage) => !ask.permit && (ask.look ?? (ask.origin
  ? messages.find(message => message.id === ask.origin)?.look === true
  : lookAt(messages, ask.began ?? ask.at)))
/**
 * 拍板问题的现状与回答。点选项只关那一题，且只有当时还没关的才记回答；
 * 自己打字只关最近还没回的那条普通问题，指定了说给哪件事（task）又没带 answer 的一条都不关；权限询问只有点了选项才算答过，被打字作废的、失效的都不记回答。
 */
export function askOutcomes(messages: readonly GroupMessage[]): { open: ReadonlySet<string>; replies: ReadonlyMap<string, GroupMessage> } {
  const open = new Set<string>(), permits = new Set<string>(), replies = new Map<string, GroupMessage>()
  for (const message of messages) {
    if (message.expired !== undefined) open.delete(message.expired)
    if (message.kind === 'ask') {
      open.delete(message.id); open.add(message.id)
      if (message.permit) permits.add(message.id)
    } else if (message.from === 'me' && !message.query) {
      if (message.answer !== undefined) {
        if (open.delete(message.answer)) replies.set(message.answer, message)
      } else {
        let latest: string | undefined
        for (const id of open) { if (permits.has(id)) open.delete(id); else latest = id }
        if (latest !== undefined && message.task === undefined) {
          open.delete(latest)
          replies.set(latest, message)
        }
      }
    }
  }
  return { open, replies }
}
/**
 * 还没回的拍板问题。点选项只关那一题；自己打字只关最近还没回的那一题，其余的留着。
 * 权限询问不一样：自己打字就是没点允许，等着的全部作废，不顶掉别的问题。
 */
export function openAsks(messages: readonly GroupMessage[]): ReadonlySet<string> {
  return askOutcomes(messages).open
}
/** 一个群同时最多有几件事在干，群里原来那段对话在干时也算一件。 */
export const maxThings = 3
/**
 * 群里另开的一件事。它有自己的 key、副本文件夹、Claude 对话和消息记录，
 * chat、say、attach、halt、compact、changes 这些按 key 取用的接口直接传它的 key。
 */
export interface GroupThing {
  /** 所在群的 key。 */
  parent: string
  /** 这件事是什么：Claude 分工时写的目标；还没分工时是他说的第一句话，太长的截短。 */
  title: string
  /** preparing 正在建副本；open 可以说话、可以合回；failed 副本没建成；merged 已合回；dropped 不要了。后两种副本已删，只剩记录可看。 */
  state: 'preparing' | 'open' | 'failed' | 'merged' | 'dropped'
  openedAt: number
  /** 第一句话的编号。再发一次时后台靠它认出是同一件，界面靠它认出自己刚发的那句开成了哪一件。 */
  first?: string
  /** 合回或不要的时间。 */
  closedAt?: number
  /** 上一次合回没成，是检查没让过；修好或再查通过就没有了。 */
  unmerged?: 'failed' | 'unrun' | 'timeout' | 'stopped'
  /** 自动开工的：来自哪条规则。总指挥自己在这件事里说过话就没有了，从那以后和普通的事一样。 */
  auto?: string
}
/** 一个群最多几条自动开工规则；检查命令最长多少字；同一次检查没过，最多自动修几次。 */
export const maxRules = 10
export const maxCheckText = 500
export const maxFixes = 2
/** 总指挥填的内容。time 是本机时间 HH:mm，每天到点做一次。say 到点另开一件事说这句话；check 到点在副本里跑这条命令，没过才叫 Claude 修。 */
export type AutoDraft = { time: string } & ({ kind: 'say'; text: string } | { kind: 'check'; command: string })
/**
 * 一条规则最近一次的结果。
 * checking 正在跑检查；working Claude 在干；waiting 停下等总指挥（要授权或有问题要定）；
 * passed 检查通过，没动用模型；review 做完了、有改动等他看；done 做完了，没有改动；
 * stuck 修了 maxFixes 次还没过，停下了；stopped 总指挥叫停、接手了，或这件事已经合回、不要了；
 * missed 到点时监控台没开或电脑在睡觉，不补跑；skipped 到点了但没开工，看 why；failed 没跑成，看 text。
 */
export interface AutoResult {
  at: number
  state: 'checking' | 'working' | 'waiting' | 'passed' | 'review' | 'done' | 'stuck' | 'stopped' | 'missed' | 'skipped' | 'failed'
  /** 只有 skipped 有。quota Claude 额度快用完或用完；unread 读不到额度，到点的等满半小时才算；full 已有三件在干；active 上次自动开的那件还没了结。quota 和 unread 在检查没过、不能去修时也用。 */
  why?: 'quota' | 'unread' | 'full' | 'active'
  /** 检查输出的末尾、Claude 的总结，或没跑成的原因。 */
  text?: string
  /** 自动开的那件事的 key，点了能切过去；检查通过时没有。 */
  thing?: string
  /** 已经修了几次，只有检查没过的有。 */
  fixes?: number
}
export type AutoRule = AutoDraft & { id: string; paused: boolean; createdAt: number; /** 下次几点开工；暂停时没有。 */ next?: number; last?: AutoResult }
/**
 * 开一件事的结果。full 同时在干的已经满了；no-repo 文件夹没用 Git 管理或还没有第一次提交，不能建副本；
 * limit 用量到线；其余同 GroupSay。ok 时副本可能还在建，建好才会把话送出去。
 */
export type OpenThing = { state: 'ok'; key: string } | { state: 'full' | 'no-repo' | 'folder-missing' | 'limit' | 'failed' }
export interface GroupInfo {
  key: string
  /** 只有另开的事有；name 仍是所在群的名字，dir 是副本文件夹。 */
  thing?: GroupThing
  name: string
  /** 三家干活用的文件夹，完整路径。 */
  dir: string
  /** 群里 Claude Code 用过的全部会话编号（日志文件名去掉 .jsonl），按先后，最后一个是现在这段。一件事做完会换一段新的。界面用它把群自己从「另有对话在改这个项目」里排除；还没开过口的群没有。 */
  sessions?: string[]
  last?: GroupMessage
  /** 最近一件事是总指挥点停的，还没接着干；后来 Claude 说过话也还是。 */
  halted?: true
  /** 有人在干活。 */
  busy: boolean
  /** 有拍板的问题还没回。 */
  waiting: boolean
  /** 总指挥最近一次自己打字时选的是「只看不改」，输入框旁默认接着用它；点拍板选项的不算。 */
  look?: true
}
export interface GroupsSnapshot {
  /** 还有未在调度里显示的旧群。 */
  hidden?: true
  /**
   * 群登记读坏过：restored 是换回了上一份能用的，broken 是坏了、也没有能用的上一份；unreadable 是没权限或磁盘出错读不了，也没有能用的上一份。
   * 恢复备份时：restoring 是正在换，几秒就好；halted 是换到一半停住了，要重新打开监控台才会接着做完，这次什么都不能用。
   */
  registry?: 'restored' | 'broken' | 'unreadable' | 'restoring' | 'halted' | undefined
  /** 读不出登记时带上它在哪个文件夹，好让使用者找回。 */
  folder?: string
  at: number
  groups: GroupInfo[]
  /** 刚点了这个群的系统通知，页面切过去；at 变了才算新的一次。 */
  focus?: { key: string; at: number }
  /** 派活脚本会读分工配置，可以给角色选模型。 */
  roles?: true
}
/** 花掉的 token，口径和「项目用量」页一样：读进去的（含缓存）加写出来的。 */
export type GroupTokens = Partial<Record<Exclude<GroupSpeaker, 'me'>, number>>
/** 一件事用到这么多、一个项目一天用到这么多，各提醒一次。 */
export const taskTokenLine = 20_000_000
export const dayTokenLine = 50_000_000
export interface GroupTaskStep {
  from: Exclude<GroupSpeaker, 'me'>
  text: string
  /** stopped 是总指挥自己点停的，不是出错。 */
  state: 'waiting' | 'running' | 'done' | 'failed' | 'stopped'
}
/** 群里的一件事。全部由监控台从群消息和派活记录算出来，不调模型。 */
export interface GroupTask {
  /** 起头那句话的消息 id。 */
  id: string
  goal: string
  /** 总指挥最近一句要求；只说过一句而且就是目标时为空。 */
  latest?: { text: string; at: number }
  /** running 有人在干；waiting 等总指挥拍板；blocked 出错卡住了；stopped 总指挥自己点了停下，没做完；done 做完了；idle 没做完，但现在没人在干。 */
  state: 'running' | 'waiting' | 'blocked' | 'stopped' | 'done' | 'idle'
  /** 最近一次分工里每家做到哪一步；没分过工时是空的。 */
  steps: GroupTaskStep[]
  /** 停在哪：等拍板的问题、还没补救成功的失败，或总指挥点停的那条；message 是那条消息的 id。 */
  blocked?: { text: string; message: string }
  /** 成果，新的在前，最多 5 个；message、index 用来打开。 */
  results: (Omit<GroupResult, 'target'> & { message: string; index: number })[]
  /** 做完时的那句总结。 */
  summary?: string
  startedAt: number
  /** 这件事里最后一次有动静。 */
  lastAt: number
  /** 还没统计出来时为空。 */
  tokens?: GroupTokens
  /** 做到什么算完；没列过标准的事没有，界面和原来一样。 */
  acceptance?: Acceptance
}
export interface GroupChat {
  /** 用完整群记录确定，截取最近消息后仍能找到原来的事。 */
  owners?: Record<string, string>
  key: string
  /** 按时间升序，一般是最近 400 条；总看板上列着的、没答的和 chat 指定的那条再早也带上。 */
  messages: GroupMessage[]
  /** 这段记录里有几行读不出来，没有就不带。 */
  lost?: number
  /** 已经在群里、还没送给 Claude 的消息编号：前面那件的一轮做完才送。没有在等的就没有这一项。 */
  queued?: string[]
  /** Codex、Antigravity 正在跑的活，只带最近 6 步。 */
  runs: DispatchRun[]
  /** Claude Code 自己正在干什么；只是在等另外两家交回时没有。 */
  claude?: { text: string; startedAt: number; lastAt: number; /** 这一步几点开始，页面据此写已经多久。 */ stepAt?: number; /** 正在做的是哪件事（GroupTask 的 id）。 */ task?: string }
  /** 还没开过口、读不到用量时为空。 */
  context?: GroupContext
  /** 主群最近 20 件事，副本带齐所有事供合回核对。新的在前，第一件是现在这件；从没说过事的群是空的。 */
  tasks: GroupTask[]
  /** 这个群今天花了多少，含群外派到这个项目的活；还没统计出来时为空。 */
  today?: GroupTokens
  /** 群外（Claude 桌面普通对话、终端等）派到这个项目的活：在跑的全部，加今天结束的；按开始时间倒序，只带最近 6 步。 */
  outside: DispatchRun[]
  /** 群的文件夹是 Git 仓库，可以看改动。 */
  repo?: true
}

/** 总看板上的一件事。project 是它归到的群的 key，群外派的活也按项目归到对应的群。 */
/** 总看板、决定记录和每日小结里，来自另开的事时带上：点开去 key 那段对话。project 始终是群的 key。 */
export interface ThingRef { key: string; title: string }
export interface BoardItem {
  /** 同一件事在多次刷新间保持不变，例如「ask:<消息 id>」「run:<派活 id>」。 */
  id: string
  project: string
  thing?: ThingRef
  projectName: string
  /** ask 等总指挥拍板；blocked 出错、后来还没做成；running 正在干；stopped 总指挥自己点停的，后来还没做成；done 今天交付。 */
  kind: 'ask' | 'blocked' | 'running' | 'stopped' | 'done'
  /** 一两句大白话，不带文件名和命令；只有 ask 是问题的完整原文，在看板上直接回答的人要看得到自己答应了什么。 */
  text: string
  from: Exclude<GroupSpeaker, 'me'>
  at: number
  /** 点开去哪：群里的某条消息、某件派活的细节。 */
  source: { type: 'message'; id: string } | { type: 'run'; id: string }
  /** 只有 ask 有：可以直接点的回答，第一个是推荐的。 */
  options?: string[]
  /** 只有权限询问有：要做的这一步的原文，和群里显示一样。 */
  permit?: GroupPermit
  /** 只有 ask 可能有：点选项会按「只看不改」来（lookOf）。 */
  look?: true
  /** 不是从项目群派的。 */
  outside?: true
}
export interface BoardSnapshot {
  at: number
  /** 按 kind（ask、blocked、running、stopped、done）再按时间倒序。done 只有今天的。 */
  items: BoardItem[]
}
/** 总指挥定过的一件事。全部从群消息里整理，不另存，也不调模型。 */
export interface Decision {
  /** 那条提问（或那条长期要求）的消息 id，点了跳到它。 */
  id: string
  project: string
  thing?: ThingRef
  projectName: string
  /** choice 答了拍板的问题；permit 点了「允许这一次」或「不允许」；note 记下的长期要求或项目目标。 */
  kind: 'choice' | 'permit' | 'note'
  /** 问题的原文；note 没有。 */
  question?: string
  /** 总指挥的回答，选项或自己打的字；只发了附件时是附件名；note 是记下的那句话。 */
  choice: string
  /** 只有 permit 有：当时要做的那一步的原文。 */
  permit?: GroupPermit
  /** 谁问的；note 是 claude。 */
  from: Exclude<GroupSpeaker, 'me'>
  /** 什么时候定的：回答的时间，note 是记下的时间。 */
  at: number
}
export interface DecisionsSnapshot {
  at: number
  /** 全部项目的全部决定，新的在前。没回的、作废的、失效的不算。 */
  items: Decision[]
}
/** 每日小结里做完的一件事。 */
export interface RecapDone {
  id: string
  project: string
  thing?: ThingRef
  projectName: string
  /** 这件事是什么：群里是目标，群外是活的标题。 */
  goal: string
  /** 做成了什么，一两句大白话；和 goal 一样或没有可写的时为空。 */
  text?: string
  from: Exclude<GroupSpeaker, 'me'>
  at: number
  source: BoardItem['source']
  /** 能打开的成果，口径和 GroupTask.results 一样。 */
  results: GroupTask['results']
  outside?: true
}
/** 每日小结里还没完的一件事，是那天结束时（今天就是现在）的样子。 */
export interface RecapTodo {
  id: string
  project: string
  thing?: ThingRef
  projectName: string
  /** ask 等总指挥拍板；blocked 出错卡住；stopped 总指挥自己点停的；idle 没做完，也没人在干；running 还在干，或话已收下、在等前面那件做完。 */
  kind: 'ask' | 'blocked' | 'stopped' | 'idle' | 'running'
  /** 哪件事。 */
  goal: string
  /** 等着回的问题，或卡在哪，一两句；没有可写的时为空。 */
  text?: string
  from: Exclude<GroupSpeaker, 'me'>
  at: number
  source: BoardItem['source']
  outside?: true
  /** 只有看以前的日子可能有：后来已经回了或做完了。 */
  settled?: true
}
export interface DayRecap {
  /** 年-月-日，本机时间。 */
  day: string
  at: number
  /** 前后最近一个有记录的日子；没有就不带。newer 最晚到今天，今天没有记录也能翻到。 */
  older?: string
  newer?: string
  /** 那天做完的，新的在前。 */
  done: RecapDone[]
  /** 按 ask、blocked、stopped、idle、running，再按时间倒序。 */
  todo: RecapTodo[]
}
/** 派活把关脚本写进 outcome.json 的结果取值。 */
export const outcomeResults = [
  'passed',
  'blocked',
  'unreviewed',
  'out_of_scope',
  'check_failed',
  'not_run',
  'error',
  'no_card',
] as const
export type OutcomeResult = typeof outcomeResults[number]
/** 成效里每件活的最后结果：有 outcome.json 时用其中的 result（no_card 且退出码非 0 改记 unfinished）；没有时按退出码分做完（0）、交回没过检查（3）和没做完（其余非 0）。总指挥自己点停的是 stopped，仍算没做完。 */
export type EffectResult = OutcomeResult | 'done' | 'returned' | 'unfinished' | 'stopped'
export type EffectDays = 7 | 30
/** 成效统计里的一件写代码活（同一助手同一会话编号的续接合成一件）。 */
export interface EffectJob {
  /** 最后一次派活的编号，可用于查看详情。 */
  id: string
  title: string
  /** 归属的项目 key（同总看板）；未归到群时为「dir:<目录>」或空串。 */
  project: string
  projectName: string
  agent: 'codex' | 'antigravity'
  model: string
  /** 最后一次派出时间（毫秒）。 */
  at: number
  /** 各次派活用时之和（毫秒）；缺少结束时间时为空。 */
  durationMs?: number
  /** 各次派活总用量（token，与「项目用量」口径一致）；读不到时为空。 */
  tokens?: number
  /** 返工次数 = 各次 retries 之和 + 续接次数。 */
  rework: number
  /** 前后一共派了几次；只派过一次时为空。 */
  runs?: number
  result: EffectResult
}
/** 一次通过计数（原始数，不在主进程算百分比）。 */
export interface EffectPassCount {
  passed: number
  total: number
}
/** 单家助手的成效汇总。 */
export interface EffectAgentSummary {
  /** 写代码总件数（不含正在跑的）。 */
  jobs: number
  /** 没做完的件数。 */
  unfinished: number
  /** 返工过（rework > 0）的件数。 */
  reworked: number
  /** 每件用量的中位数；没有任何可读用量时为空。 */
  medianTokens?: number
  /** 每件用时的中位数（毫秒）；没有任何可读用时时为空。 */
  medianDurationMs?: number
  /** 验收一次通过：只算第一次派活有 outcome.json 且 result 为 passed/blocked/unreviewed/check_failed/out_of_scope 的；retries 为 0 且 passed/blocked/unreviewed 算通过。 */
  checkFirstPass: EffectPassCount
  /** 审查一次通过：只算第一次派活 result 为 passed 或 blocked 的。 */
  reviewFirstPass: EffectPassCount
}
/** 代码审查汇总（codex-review，退出码 0/2/3）。 */
export interface EffectReviewSummary {
  total: number
  blocked: number
}
export interface EffectSnapshot {
  days: EffectDays
  at: number
  /** 历史上最早一条有效 outcome.json 的派活时间（毫秒），与所选 7 天或 30 天无关，没有为 null。 */
  outcomeSince: number | null
  agents: Record<'codex' | 'antigravity', EffectAgentSummary>
  reviews: EffectReviewSummary
  /** 用量最多的 8 件活（按用量降序）。 */
  top: EffectJob[]
}
/** ok 已经送到；folder-missing 群的文件夹不在了；full 这个群同时在干的已经有 maxThings 件；closed 这件事已经合回或不要了；limit 用量到线，先问他；checking 这件事正在做合回前的检查或排着队，查完才能说；其余是 Claude Code 用不了的原因。 */
export type GroupSay = 'ok' | 'not-installed' | 'signed-out' | 'folder-missing' | 'full' | 'closed' | 'limit' | 'checking' | 'failed'

/** 分工里的角色。名字和派活脚本读的 roles.json 里一致，改名要两边一起改。 */
export const roleIds = ['claude-lead', 'claude-ui', 'codex-write', 'codex-read', 'codex-review', 'agy-write', 'agy-read', 'agy-plan', 'agy-copy'] as const
export type RoleId = typeof roleIds[number]
/** 审查代码（codex-review）按模型编号区分由哪一家审查：gemini- 或 claude- 开头由 Antigravity 审，其余由 Codex 审。 */
export const isAgyReviewModel = (model: string): boolean => model.startsWith('gemini-') || model.startsWith('claude-')
/** 可以选的模型。efforts 是能选的思考强度，由浅到深；空的表示这个模型不分强度。Claude 的第一项 default 表示跟着 Claude 自己的设置走。 */
export interface RoleModel { id: string; name: string; efforts: string[] }
export interface RoleSetting {
  id: RoleId
  /** 当前由哪一家执行。codex-review 随所选模型可能是 codex 或 antigravity，其余角色固定为所属那一家。 */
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
  /** 「看效果」；后台还没有这项能力时不带，入口不出现。 */
  previews?: PreviewBridge
  /** 总指挥对一条已核对的标准下结论：met 是亲眼看过、做到了，unmet 是还不对。task 是 GroupTask.id，criterion 是 Criterion.id。后台还没有这项能力时不带，两个按钮不出现。 */
  judge?(key: string, task: string, criterion: string, verdict: 'met' | 'unmet'): Promise<boolean>
  /** 没装派活脚本或关掉了 Claude Code 时为 null，这一页不出现。 */
  groups(): Promise<GroupsSnapshot | null>
  /** 某个群有变化，只给群编号、不带内容；漏了由定时取补上。 */
  onGroupChanged?(listener: (key: string) => void): () => void
  /** 跨项目总看板；和 groups 一样，没装派活脚本或关掉 Claude Code 时为 null。 */
  board(): Promise<BoardSnapshot | null>
  /** 定过的事。null 的情况和 board 一样。 */
  decisions(): Promise<DecisionsSnapshot | null>
  /** 某一天的小结，day 不带就是今天。null 的情况和 board 一样，日子写得不对也是 null。 */
  recap(day?: string): Promise<DayRecap | null>
  /** 近 7 天或近 30 天各家写代码和审查的结果与用量。没装派活脚本、关掉 Claude Code 或天数不对时为 null。 */
  effect(days: EffectDays): Promise<EffectSnapshot | null>
  /** upto 是某条消息的 id：那条再早也带上，从那条起的消息都有；找不到就当没带。 */
  chat(key: string, upto?: string): Promise<GroupChat | null>
  /** 点拍板选项时带上那条 ask 的 id。files 是 attach 拿到的附件 id；带附件时 text 可以是空串。look 是「只看不改」，带 ask 时不看它，照问那一题时的来（lookOf）。named 是整句里他亲手写的那部分，带了就只在里面找点名派活；不带就看整句。task 是说给哪件事：GroupTask 的 id 或「new」，不带就按原来的规则归；那件事有没答的普通问题时要同时带上 ask，不然那一题不算答过。id 是这句话的编号，界面用 crypto.randomUUID() 生成；不确定有没有送到、再发一次时沿用原来的，已经在群里就不重复送。 */
  say(key: string, text: string, ask?: string, files?: string[], look?: boolean, named?: string, task?: string, id?: string): Promise<GroupSay>
  /** 加一个附件（拖进来、粘贴、点按钮选的都走这里），发之前先存好。 */
  attach(key: string, file: File): Promise<GroupAttach>
  /** 图片附件的缩略图（data: 地址，长边不超过 480 像素）；不是图片或找不到时为 null。 */
  preview(id: string): Promise<string | null>
  /** 打开一个成果：常见文档、图片、音视频和网页直接打开，其余在访达里指出来；文件不在了为 false。 */
  openResult(key: string, message: string, index: number): Promise<boolean>
  /** 用系统默认程序打开附件。 */
  openFile(id: string): Promise<boolean>
  /** 发之前去掉的附件：删掉存下的那份；已经随话发出去的不删。 */
  discard(key: string, id: string): Promise<boolean>
  /** 开始听：录音和识别都在本机，不往外传。 */
  listen(): Promise<GroupListen>
  /** 停下并拿到整段文字。 */
  stopListening(): Promise<GroupHeard>
  /** 边说边出的文字（整段替换，不是追加）；done 为 true 时是助手自己停了（到五分钟或出错），界面该收尾。返回取消订阅。 */
  onHearing(listener: (text: string, done: boolean) => void): () => void
  /** 让这个群里的三家都停下。 */
  halt(key: string): Promise<boolean>
  /** 把群里 Claude Code 的对话压缩成摘要接着用，做完才返回。 */
  compact(key: string): Promise<GroupCompact>
  /** 每个角色用哪个模型。派活脚本还不会读分工配置时为 null，入口不出现。 */
  roles(): Promise<RolesSnapshot | null>
  /** 改一个角色；不带 choice 是恢复默认，上限也一起恢复；choice 不带 context 时上限不动。下一件派出去的活就按新的来。没存上时为 null。 */
  setRole(id: RoleId, choice?: { model: string; effort: string; context?: number }): Promise<RolesSnapshot | null>
  /** 在群里另开一件事：从项目最近一次提交建一份副本，把这句话交给副本里新开的 Claude。files 是用群的 key attach 来的，随话挪过去；named、id 和 say 的一样。 */
  openThing(key: string, text: string, files?: string[], look?: boolean, named?: string, id?: string): Promise<OpenThing>
  /**
   * 把一件事的全部改动并成一次提交，合回群的文件夹现在的分支，然后删掉副本。只在本机，不推送。
   * stamp 来自 changes(key)；text 是提交说明；secrets 为 true 表示看过名单，像密钥的文件也一起合回。
   * 副本里没入库的文件（能重新生成的目录除外）先复制到项目同一位置，带不过去的停下列名单；agreed 是看过名单以后答应的。
   * 项目有自动检查的，先对合并后的样子查，通过才合，最长要十分钟；同一个项目前面还有一件在合回时，排在它后面。
   * 除了 ok，群的文件夹都原样不动，副本也留着。
   */
  mergeThing(key: string, stamp: string, text: string, secrets?: boolean, agreed?: MergeAgreed): Promise<MergeResult>
  /** 不要这件事了：删掉副本和里面没合回的改动，记录留着。还在干活时先停下再删；副本里还有没进项目的成果、或只留在它自己那条分支上的提交时先列名单，带着 agreed 再来一次才删。 */
  dropThing(key: string, agreed?: string): Promise<DropResult>
  /**
   * 这个项目改了什么；文件夹不在了、不是 Git 仓库或读不出来时为 null。只读，不动仓库。
   * 传另开的事的 key 时只有一个 place，files 是它和项目相比的全部改动（在副本里提交没提交都算），commits 为空，不能用 commitChanges 提交。
   */
  changes(key: string): Promise<ChangesSnapshot | null>
  /** 一个文件具体改了哪些行。place 是 ChangePlace.id，commit 不带就是还没提交的。文件已经不在改动里时为 null。 */
  changeText(key: string, place: string, path: string, commit?: string): Promise<ChangeText | null>
  /** 把勾选的文件提交到那个文件夹现在的分支，只在本机，不推送。paths 是 ChangeFile.path。 */
  commitChanges(key: string, place: string, paths: string[], stamp: string, text: string): Promise<CommitResult>
  /** 这个群的自动开工规则，按时间排；传群的 key。还没加过就是空的，读不出来时为 null。 */
  rules(key: string): Promise<AutoRule[] | null>
  /** 加一条；带 id 是改那一条，上次结果留着，内容变了时重新算下次时间。没存上（内容不对、满了、规则不在了）时为 null。 */
  saveRule(key: string, draft: AutoDraft, id?: string): Promise<AutoRule[] | null>
  /** 暂停或恢复。暂停只管以后，不停正在干的那件。 */
  pauseRule(key: string, id: string, paused: boolean): Promise<AutoRule[] | null>
  /** 删掉规则；已经开的事不动。 */
  removeRule(key: string, id: string): Promise<AutoRule[] | null>
  /** 现在就跑一次，暂停着也能跑；限制和到点自动跑的一样。结果写进 last。只登记、马上返回，不等跑完。 */
  runRule(key: string, id: string): Promise<AutoRule[] | null>
  detail(id: string): Promise<DispatchDetail | null>
  stop(id: string): Promise<DispatchStop>
  /** 项目成立委员会。后台还不会时不带，入口不出现。 */
  committee?: CommitteeBridge
  /** 立项以后的事：阶段验收、上线退回、巡检、合回前检查、用量上限、备份。后台还不会时不带，页面和原来一样。 */
  project?: ProjectBridge
}
