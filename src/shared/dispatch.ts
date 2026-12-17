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
  startedAt: number
  endedAt?: number
  /** 最后一次有动静的时间。 */
  lastAt: number
  /** 按时间升序。快照里只带最近 6 步，详情里最多 200 步。 */
  steps: DispatchStep[]
  /** 动过的不同文件数。 */
  files: number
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
export interface GroupMessage {
  id: string
  at: number
  from: GroupSpeaker
  /** say 普通的话；plan 分工；report 做完自己那份的汇报；ask 等总指挥拍板；summary 全做完后的收尾；failed 出错没做完；stopped 被停下。 */
  kind: 'say' | 'plan' | 'report' | 'ask' | 'summary' | 'failed' | 'stopped'
  text: string
  /** 只有 plan 有：谁做什么。 */
  tasks?: { from: Exclude<GroupSpeaker, 'me'>; text: string }[]
  /** 只有 ask 有：可以直接点的回答，第一个是推荐的。 */
  options?: string[]
  /** Codex、Antigravity 的汇报对应哪件活，用来看细节。 */
  run?: string
  /** 总指挥点了某个问题的选项时，是哪一条 ask 的 id。 */
  answer?: string
}
/** 还没回的拍板问题。点选项只回那一题；自己打字回的，前面的问题都算回过了。 */
export function openAsks(messages: readonly GroupMessage[]): ReadonlySet<string> {
  const open = new Set<string>()
  for (const message of messages) {
    if (message.kind === 'ask') open.add(message.id)
    else if (message.from === 'me') { if (message.answer === undefined) open.clear(); else open.delete(message.answer) }
  }
  return open
}
export interface GroupInfo {
  key: string
  name: string
  /** 三家干活用的文件夹，完整路径。 */
  dir: string
  last?: GroupMessage
  /** 有人在干活。 */
  busy: boolean
  /** 有拍板的问题还没回。 */
  waiting: boolean
}
export interface GroupsSnapshot {
  at: number
  groups: GroupInfo[]
  /** 刚点了这个群的系统通知，页面切过去；at 变了才算新的一次。 */
  focus?: { key: string; at: number }
  /** 派活脚本会读分工配置，可以给角色选模型。 */
  roles?: true
}
export interface GroupChat {
  key: string
  /** 按时间升序，最多最近 400 条。 */
  messages: GroupMessage[]
  /** Codex、Antigravity 正在跑的活，只带最近 6 步。 */
  runs: DispatchRun[]
  /** Claude Code 自己正在干什么；只是在等另外两家交回时没有。 */
  claude?: { text: string; startedAt: number; lastAt: number }
}
/** ok 已经送到；folder-missing 群的文件夹不在了；其余是 Claude Code 用不了的原因。 */
export type GroupSay = 'ok' | 'not-installed' | 'signed-out' | 'folder-missing' | 'failed'

/** 分工里的角色。名字和派活脚本读的 roles.json 里一致，改名要两边一起改。 */
export const roleIds = ['claude-lead', 'claude-ui', 'codex-write', 'codex-read', 'codex-review', 'agy-write', 'agy-read', 'agy-plan', 'agy-copy', 'agy-research'] as const
export type RoleId = typeof roleIds[number]
/** 可以选的模型。efforts 是能选的思考强度，由浅到深；空的表示这个模型不分强度。Claude 的第一项 default 表示跟着 Claude 自己的设置走。 */
export interface RoleModel { id: string; name: string; efforts: string[] }
export interface RoleSetting {
  id: RoleId
  agent: Exclude<GroupSpeaker, 'me'>
  model: string
  /** 模型不分强度时为空。 */
  effort: string
  /** 和默认不一样，可以恢复默认。 */
  changed: boolean
  /** 现在选的模型已经不在清单里，派活会失败或换成后备，要重选。 */
  missing?: true
}
export interface RolesSnapshot {
  roles: RoleSetting[]
  /** 没读到某一家的清单时是空的，那一家只能看不能改。 */
  models: Record<Exclude<GroupSpeaker, 'me'>, RoleModel[]>
}

export interface DispatchBridge {
  /** 没装派活脚本或关掉了 Claude Code 时为 null，这一页不出现。 */
  groups(): Promise<GroupsSnapshot | null>
  chat(key: string): Promise<GroupChat | null>
  /** 点拍板选项时带上那条 ask 的 id。 */
  say(key: string, text: string, ask?: string): Promise<GroupSay>
  /** 让这个群里的三家都停下。 */
  halt(key: string): Promise<boolean>
  /** 打开系统的选文件夹窗口，把选中的文件夹加成一个群，返回群的 key；取消时为 null。 */
  addFolder(): Promise<string | null>
  /** 每个角色用哪个模型。派活脚本还不会读分工配置时为 null，入口不出现。 */
  roles(): Promise<RolesSnapshot | null>
  /** 改一个角色；不带 choice 是恢复默认。下一件派出去的活就按新的来。没存上时为 null。 */
  setRole(id: RoleId, choice?: { model: string; effort: string }): Promise<RolesSnapshot | null>
  detail(id: string): Promise<DispatchDetail | null>
  stop(id: string): Promise<DispatchStop>
}
