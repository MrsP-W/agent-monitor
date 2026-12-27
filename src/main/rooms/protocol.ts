import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import type { Duplex } from 'node:stream'
import { failureText } from '../../shared/failure-text.ts'
import type { CommitteeAgent } from '../../shared/committee.ts'
import type { AgentQuota } from '../../shared/dispatch.ts'
import type { RoomMember, RoomPermit, RoomsBridge, RoomStep, TurnProblem } from '../../shared/rooms.ts'
import type { ChatCli } from '../chat-cli.ts'

export type Launch = (args: string[], dir: string, extra?: NodeJS.ProcessEnv) => Promise<ChildProcessWithoutNullStreams>
export interface RoomsOptions extends Pick<RoomsBridge, 'models' | 'pickFolder'> {
  store: string
  home: string
  now: () => number
  launch: Record<CommitteeAgent, Launch>
  quotas: () => Promise<AgentQuota[]>
  defaults: (member: RoomMember) => Promise<{ model?: string; effort?: string; context?: number }>
  disabled: () => readonly string[]
  openPath: (path: string) => Promise<boolean>
  rolesSupported?: () => Promise<boolean>
  checkPath?: () => string | undefined
  finished?: (key: string, name: string, member: string, state: 'done' | 'failed', thread: string, result?: string) => void
  research?: () => Duplex
  /** 每段会话今天的用量，编号里带着会话号。 */
  usage?: () => Promise<{ id: string; today: number }[] | undefined>
  overspent?: (key: string, name: string, tokens: number) => void
}

export function roomLaunchers(cli: Pick<ChatCli, 'discover' | 'environment' | 'root' | 'refreshShellEnvironment'>): RoomsOptions['launch'] {
  const launcher = (agent: 'claude' | 'codex' | 'agy'): Launch => async (args, cwd, extra) => {
    const binary = await cli.discover(agent)
    if (!binary) throw new Error('找不到助手程序')
    await cli.refreshShellEnvironment()
    const env = cli.environment(agent, agent === 'codex' ? await cli.root(agent) : '', binary)
    return spawn(binary.path, args, { cwd, env: { ...env, ...extra }, detached: true, stdio: 'pipe' })
  }
  return { claude: launcher('claude'), codex: launcher('codex'), antigravity: launcher('agy') }
}

export type Signal =
  | { type: 'session'; id: string }
  | { type: 'context'; fraction: number }
  | { type: 'text'; text: string; block?: string | number } | { type: 'break' }
  | { type: 'step'; id: string; kind: RoomStep['kind']; text: string; state: RoomStep['state'] }
  | { type: 'permit'; permit: RoomPermit; request: number | string; text: string; detail: string; paths: string[]; readOnly?: boolean; reads?: string[]; cwd?: string; respond: (allow: boolean) => void }
  | { type: 'cancel'; request: number | string }
  | { type: 'received' | 'rejected'; id: string }
  | { type: 'compacted' }
  | { type: 'done' }
  | { type: 'failure'; problem: TurnProblem; message: string; reset?: number | undefined; gone?: true }

export interface Connection {
  launch: Launch
  dir: string
  model: string
  effort: string
  /** 记忆到多少 token 就自动整理，0 是不限。 */
  context: number
  emit: (event: Signal) => void
}

// 三种命令行协议的动态字段只在适配器内读取。
export type Packet = Record<string, any>
const gone = /^(?:No conversation found with session ID: |no rollout found for thread id |Session not found: )\S+$/i
const quota = failureText('quota')
const login = failureText('signed-out')

function reported(message: string, pattern: RegExp) {
  // 共享规则要保留对单独状态码的识别，但错误名本身也可能被否定。
  const match = pattern.exec(message)
  return match && !/\bnot (?:a )?$/i.test(message.slice(0, match.index))
}

export function failure(error: unknown, reset?: number): Extract<Signal, { type: 'failure' }> {
  const packet = error && typeof error === 'object' ? error as Packet : {}
  const reason = [packet.result, ...[packet.errors].flat(), packet.message, error]
    .find((s): s is string => typeof s === 'string' && !!s.trim())?.trim()
  // 通用执行失败和数字请求错误没有给出原因，只有这种情况才看原句。
  const kind = packet.codexErrorInfo ?? (typeof packet.error === 'string' ? packet.error : packet.error?.type) ?? packet.stopReason ??
    (typeof packet.code === 'string' ? packet.code : undefined) ??
    (packet.subtype === 'error_during_execution' || packet.subtype === 'success' && packet.is_error ? undefined : packet.subtype)
  const message = reason || '助手未能完成这一步。'
  let problem: TurnProblem = 'other'
  if (kind !== undefined) {
    if (['usageLimitExceeded', 'rateLimitExceeded', 'spendLimitExceeded', 'rate_limit', 'rate_limit_error', 'RESOURCE_EXHAUSTED'].includes(kind)) problem = 'quota'
    else if (['unauthorized', 'authentication_failed', 'authentication_error'].includes(kind)) problem = 'login'
    else if (kind === 'ENOENT') problem = 'missing'
  } else if (reported(message, quota)) problem = 'quota'
  else if (reported(message, login)) problem = 'login'
  else if (message === '找不到助手程序') problem = 'missing'
  else if (gone.test(message)) return { type: 'failure', message, problem, gone: true }
  return { type: 'failure', message, problem, reset }
}

export function timestamp(value: unknown) {
  const n = typeof value === 'string' && !Number(value) ? Date.parse(value) : Number(value)
  if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n
}

export abstract class Adapter {
  private child?: ChildProcessWithoutNullStreams
  private closed = false
  private launch?: Promise<ChildProcessWithoutNullStreams>
  private closing?: Promise<void>
  protected session = ''
  protected get emit() { return this.config.emit }
  constructor(protected config: Connection) {}
  abstract open(resume?: string): Promise<void>
  abstract prompt(text: string, id: string): void
  abstract steer(text: string, id: string): void
  abstract get steerable(): boolean
  /** 插话没赶上这一段时，助手自己排着，说完接着做。 */
  readonly queues: boolean = false
  abstract interrupt(): void
  abstract compact(): void
  protected abstract receive(packet: Packet): void

  protected async start(args: string[], extra?: NodeJS.ProcessEnv) {
    this.launch = this.config.launch(args, this.config.dir, extra)
    const child = await this.launch
    this.child = child
    const lost = () => {
      if (this.closed) return
      void this.close()
      this.emit({ type: 'failure', problem: 'lost', message: '' })
    }
    child.once('error', lost)
    child.once('exit', lost)
    child.stdin.on('error', lost)
    child.stderr.resume()
    if (this.closed) throw new Error('已停下')
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (this.closed || !line.trim()) return
      try { this.receive(JSON.parse(line)) } catch { lost() }
    })
  }
  get writable() { return !this.closed && !!this.child?.stdin.writable }
  protected write(data: object) {
    if (this.writable) this.child!.stdin.write(JSON.stringify(data) + '\n')
  }
  protected identify(id: string) {
    if (!id) throw new Error('没有收到会话编号')
    this.session = id
    this.emit({ type: 'session', id })
  }
  protected usage(used: number, window: number) {
    // 占了多少按真正会整理的那条线算，不按模型最多能装多少算。
    const size = Math.min(window, this.config.context || window)
    if (size > 0 && Number.isFinite(used)) this.emit({ type: 'context', fraction: Math.min(1, Math.max(0, used / size)) })
  }
  async stop() {
    if (this.child && !this.closed) {
      this.interrupt()
      // 先让命令行读到中断，随后仍要回收整个进程组。
      await delay(50)
    }
    await this.close()
  }
  close() {
    this.closed = true
    return this.closing ??= this.terminate()
  }
  private async terminate() {
    const child = await this.launch?.catch(() => undefined)
    if (!child?.pid) return
    const pid = child.pid
    const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve()
      : new Promise<void>(resolve => child.once('exit', () => resolve()))
    const signal = (action: NodeJS.Signals | 0) => {
      try { process.kill(-pid, action); return true }
      catch (error) {
        // macOS 上只剩僵尸进程时，进程组仍可见，但已经不能收了。
        const { code } = error as NodeJS.ErrnoException
        if (code !== 'ESRCH' && code !== 'EPERM') throw error
        return false
      }
    }
    // 组长退出不代表它启动的命令已退出，管道也可能还在子进程手中。
    if (signal('SIGTERM')) {
      const deadline = performance.now() + 3000
      while (signal(0)) {
        if (performance.now() >= deadline) { signal('SIGKILL'); break }
        await delay(25)
      }
    }
    await exited
  }
}

export abstract class Rpc extends Adapter {
  private next = 0
  private calls = new Map<number, {
    resolve: (p: Packet) => void
    reject: (error: unknown) => void
    reply: ((result?: Packet) => void) | undefined
  }>()
  protected abstract handle(method: string, params: Packet, id?: number | string): void
  protected override write(data: object) { super.write({ jsonrpc: '2.0', ...data }) }
  protected call(method: string, params: object, reply?: (result?: Packet) => void) {
    const id = ++this.next
    return new Promise<Packet>((resolve, reject) => {
      this.calls.set(id, { resolve, reject, reply })
      this.write({ id, method, params })
    })
  }
  protected receive({ id, method, params, result, error }: Packet) {
    if (method) return this.handle(method, params ?? {}, id)
    const call = this.calls.get(id)
    this.calls.delete(id)
    // 应答后面可能紧跟审批或回合结束。按原顺序处理，断线时没有应答，不能当作明确拒收。
    call?.reply?.(error ? undefined : result ?? {})
    if (error) call?.reject(error)
    else call?.resolve(result ?? {})
  }
  override close() {
    const closing = super.close()
    for (const call of this.calls.values()) call.reject(new Error('连接已关闭'))
    this.calls.clear()
    return closing
  }
}
