import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * 停掉上次监控台被强行关掉时还在干的 Claude。空着的断了管道自己会退出，干着活的要把那一轮干完才退：
 * 界面写着没人在做，他一说话就又起一个，两个 Claude 同时改一个文件夹。
 * 只认监控台起的：命令行末尾是 sessions 里的对话编号，而且起它的程序已经没了（macOS 上这时上级是 1）。上级还在的是别的监控台正用着的。
 * 有的装法在外面套一层，参数一样，没了上级的只有外层：里面的跟着外层算。
 * 停法和正常退出一样，只停 Claude 本身，派出去的活照常干；值是真的（自动开工）连它起的命令一起停。
 */
export async function stopLeftClaudes(sessions: ReadonlyMap<string, boolean>) {
  if (!sessions.size) return
  // 按 C 语言环境取，参数里的换行会写成转义，一个进程只占一行。
  const { stdout } = await run('/bin/ps', ['-ww', '-u', String(process.getuid!()), '-o', 'pid=,ppid=,command='], { env: { LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })
  const found = new Map<number, { parent: number; session: string }>()
  for (const [, pid, parent, session] of stdout.matchAll(/^ *(\d+) +(\d+) .* --permission-prompt-tool stdio .* --(?:resume|session-id) ([\da-f-]{36})$/gmu)) {
    if (sessions.has(session!)) found.set(Number(pid), { parent: Number(parent), session: session! })
  }
  for (const [pid, { parent, session }] of found) {
    let top = parent
    for (let outer = found.get(top); outer?.session === session; outer = found.get(top)) top = outer!.parent
    if (top !== 1) continue
    try { process.kill(sessions.get(session) ? -pid : pid, 'SIGKILL') } catch { /* 已经退出了。 */ }
  }
}
