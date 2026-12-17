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

export interface DispatchSnapshot { at: number; runs: DispatchRun[] }
export interface DispatchDetail { run: DispatchRun; task: string; report: string }
export type DispatchStop = 'stopped' | 'ended' | 'failed'

/** 开场白会写进打开 Claude 的链接，Claude 只收 14336 个字符。 */
export const maxIdeaLength = 8000

export interface DispatchBridge {
  /** 最近 24 小时派出的和还在跑的活；没装派活脚本时为 null。 */
  state(): Promise<DispatchSnapshot | null>
  detail(id: string): Promise<DispatchDetail | null>
  stop(id: string): Promise<DispatchStop>
  /** 打开系统的选目录窗口，取消时为 null。 */
  pickFolder(): Promise<string | null>
  /** 在 Claude 里开一个填好想法的新对话。folder 只能是 pickFolder 选过的目录或已有 Claude 对话的目录。 */
  start(idea: string, folder: string): Promise<boolean>
}
