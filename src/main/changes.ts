import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { probeLoginShell } from './login-shell-environment.ts'

const MAX_TEXT = 1024 * 1024

export class GitError extends Error {
  constructor(readonly code: number | null, message: string, readonly stopped?: 'timeout' | 'overflow', readonly output = '') { super(message) }
}

export async function environment(home: string) {
  const shell = await probeLoginShell(home)
  const dirs = [shell.inspected ? shell.values.PATH : '', process.env.PATH ?? '', '/usr/bin:/bin']
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: [...new Set(dirs.join(':').split(':').filter(isAbsolute))].join(':'),
    GIT_TERMINAL_PROMPT: '0' }
  // 从终端启动时，不能让外层 Git 的工作树或暂存区覆盖群目录。
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX',
    'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_OPTIONAL_LOCKS', 'GIT_LITERAL_PATHSPECS', 'GIT_NO_LAZY_FETCH']) delete env[key]
  return env
}

/** slow：要成批写文件的操作。半路掐断会留下只更新了一半的文件夹，多等一会儿。stop：退出监控台时停掉这一步。spawned：告诉进程编号。 */
type Git = (args: string[], options?: { input?: string; index?: string; limit?: number; slow?: boolean; stop?: AbortSignal | undefined; spawned?: (pid: number) => void }) => Promise<string>

export function commands(dir: string, env: NodeJS.ProcessEnv, always?: AbortSignal): Git {
  // 项目检查脚本也会调用 Git，不能让它们把通配符当成文件名。
  const literal = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1' }
  return (args, { input, index, limit = 16 * MAX_TEXT, slow = false, stop: signal = always, spawned } = {}) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const committing = args[0] === 'commit', base = committing ? env : literal
    // 使用者若让 Git 省掉空白行前的空格，逐行解析会少算行号，读取时统一关掉。
    const child = spawn('git', committing ? args : ['-c', 'core.fsmonitor=false', '-c', 'diff.suppressBlankEmpty=false', ...args], {
      cwd: dir, env: index ? { ...base, GIT_INDEX_FILE: index } : base, detached: true,
    })
    if (child.pid) spawned?.(child.pid)
    let bytes = 0, stopped: 'timeout' | 'overflow' | undefined
    const output: Buffer[] = [], errors: Buffer[] = []
    // 检查脚本还会开子进程。只杀 git 会留下它们继续写文件、占住管道。
    const stop = (reason: 'timeout' | 'overflow') => {
      if (stopped || !child.pid) return
      stopped = reason
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
    const abort = () => stop('timeout')
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, committing || slow ? 5 * 60_000 : 10_000)
    const collect = (chunks: Buffer[]) => (data: Buffer) => {
      bytes += data.length
      if (bytes > limit) stop('overflow')
      else chunks.push(data)
    }
    child.stdout.on('data', collect(output))
    child.stderr.on('data', collect(errors))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('error', reject)
    let tail: NodeJS.Timeout | undefined
    const finish = (code: number | null) => {
      signal?.removeEventListener('abort', abort)
      clearTimeout(timer)
      clearTimeout(tail)
      // 留下的程序照常让它跑，它再写什么都读走不要，免得把它堵住。
      for (const stream of [child.stdout, child.stderr]) stream.removeAllListeners('data').resume()
      if (stopped || code !== 0) reject(new GitError(code, Buffer.concat(errors).toString().trim(), stopped, Buffer.concat(output).toString()))
      else resolve(Buffer.concat(output).toString())
    }
    child.on('close', finish)
    // 项目的检查可能留下后台程序，一直占着输出。Git 自己退出了就算提交完，最多再等 1.5 秒收齐它写的话。
    if (committing) child.on('exit', code => { tail = setTimeout(finish, 1_500, code) })
  })
}

export async function hasIdentity(git: Git) {
  // 有些机器会拿系统账号和主机名推测身份，不能代替用户设置的姓名和邮箱。
  for (const role of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    try { await git(['-c', 'user.useConfigOnly=true', 'var', role]) } catch (error) {
      if (error instanceof GitError && error.code === 128) return false
      throw error
    }
  }
  return true
}
