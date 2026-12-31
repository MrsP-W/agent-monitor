import { spawn } from 'node:child_process'
import { kill } from 'node:process'
import { outputLimit } from './chat-cli.ts'

/** 跑一条只读命令并取回标准输出；失败、输出过大、超过 60 秒或被取消时为空。已经取消的不再起。 */
export function runCommand(path: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, controller: AbortController): Promise<string | undefined> {
  const { signal } = controller
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve, reject) => {
    const child = spawn(path, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const output: Buffer[] = []
    let bytes = 0
    // 命令退出后也要结束仍持有输出管道的子进程，否则收不到 close。
    const stop = () => {
      if (!child.pid) return
      try { kill(-child.pid, 'SIGKILL') } catch { /* 进程组已退出。 */ }
    }
    const timer = setTimeout(() => controller.abort(), 60_000)
    signal.addEventListener('abort', stop)
    const collect = (chunk: Buffer, stdout: boolean) => {
      bytes += chunk.length
      if (bytes > outputLimit) controller.abort()
      else if (stdout) output.push(chunk)
    }
    child.stdout.on('data', chunk => collect(chunk, true))
    child.stderr.on('data', chunk => collect(chunk, false))
    child.once('error', reject)
    child.once('exit', stop)
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      resolve(code === 0 && !signal.aborted ? Buffer.concat(output).toString('utf8') : undefined)
    })
  })
}

/** 隔一段时间才重跑一次的命令。在途和间隔内复用上一次的结果。 */
export class PolledCommand<T> {
  private lastAttempt = -Infinity
  private latest: Promise<T | undefined> = Promise.resolve(undefined)
  private settled: T | undefined
  private controller: AbortController | undefined

  /**
   * @param failed - 查询失败时交回什么，参数是上一次的结果。
   * @param late - 等太久时先交回什么，参数是上一次的结果；不写就原样交回。
   */
  constructor(private readonly query: (now: number, controller: AbortController) => Promise<T>,
    private readonly failed: (previous: T | undefined) => T | undefined,
    private readonly late: (previous: T | undefined) => T | undefined = previous => previous) {}

  get last(): T | undefined { return this.settled }
  /** 正在跑，而且手上还没有结果。 */
  get first(): boolean { return this.controller !== undefined && this.settled === undefined }

  read(now: number, gap: number): Promise<T | undefined> {
    // 系统时间往回调过也重跑，不等它追上来。
    if (this.controller || Math.abs(now - this.lastAttempt) < gap) return this.briefly()
    this.lastAttempt = now
    this.controller = new AbortController()
    this.latest = this.query(now, this.controller)
      .catch(() => this.failed(this.settled))
      .then(value => { this.settled = value; return value })
      .finally(() => { this.controller = undefined })
    return this.briefly()
  }

  /** 最多等 5 秒：命令卡住时先交回上一次的结果，不拖慢额度刷新。 */
  private briefly(): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined
    const wait = new Promise<T | undefined>(resolve => { timer = setTimeout(() => resolve(this.late(this.settled)), 5_000) })
    return Promise.race([this.latest, wait]).finally(() => clearTimeout(timer))
  }

  cancel() {
    this.controller?.abort()
    return this.latest
  }
}
