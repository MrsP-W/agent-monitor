import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { digestOf } from '../../shared/consent.ts'
import type { RoomCheck } from '../../shared/rooms.ts'
import { safeToolText } from '../../renderer/workbench/monitor/tool-text.ts'
import { record } from '../committee-proposal.ts'
import { hideSecrets } from '../doing.ts'
import { readCommands } from '../project-commands.ts'

interface Command { run: string; detail: string; digest: string }
const none = '没有能自动跑的检查'
const safe = (text: string) => hideSecrets(safeToolText(stripVTControlCharacters(text), Infinity))

export async function checkCommand(dir: string): Promise<Command | string> {
  const read = await readCommands(dir)
  if (read.state === 'broken') return safe(read.why)
  if (read.state === 'ok') {
    const step = read.commands.check
    if (!step) return none
    return { run: step.run, detail: safe(step.run), digest: digestOf({ dir, run: step.run }) }
  }
  let pkg: unknown
  try { pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? none : 'package.json 读不出来，请检查文件格式'
  }
  const broken = 'package.json 里的检查命令格式不对'
  if (!record(pkg)) return broken
  if (pkg.scripts === undefined) return none
  const scripts = pkg.scripts
  if (!record(scripts)) return broken
  const name = ['check', 'test', 'typecheck'].find(k => Object.hasOwn(scripts, k))
  if (!name) return none
  const lines: string[] = []
  for (const key of ['pre' + name, name, 'post' + name]) {
    const body = scripts[key]
    if (body === undefined) continue
    if (typeof body !== 'string' || !body.trim() || /[\0\p{Bidi_Control}]/u.test(body)) return broken
    lines.push(key + '：' + body)
  }
  let manager: string
  if (pkg.packageManager !== undefined) {
    if (typeof pkg.packageManager !== 'string' || !/^(npm|pnpm|yarn|bun)(?:@[^\s]+)?$/u.test(pkg.packageManager)) return '认不出 package.json 里指定的包管理器'
    manager = pkg.packageManager.split('@')[0]!
  } else {
    const files = await readdir(dir)
    const locks = { pnpm: ['pnpm-lock.yaml'], yarn: ['yarn.lock'], bun: ['bun.lock', 'bun.lockb'], npm: ['package-lock.json', 'npm-shrinkwrap.json'] }
    const matches = Object.entries(locks).filter(([, names]) => names.some(file => files.includes(file)))
    if (matches.length > 1) return '项目里有多种包管理器的记录，无法确定用哪一个'
    manager = matches[0]?.[0] ?? 'npm'
  }
  const run = manager + ' run ' + name
  return { run, detail: safe([run, ...lines].join('\n')), digest: digestOf({ dir, run, lines, manager: pkg.packageManager }) }
}

export const skipped = (reason: string): RoomCheck => ({ state: 'skipped', reason })

function outcome(code: number | null, output: string): RoomCheck {
  if (code === 0) return { state: 'passed', reason: '项目的检查没有发现问题' }
  // 自己写错的引用路径以点或斜杠开头，那是代码问题，要交回去修。
  if (/Cannot find (?:module|package) ['"](?![./~#]|@\/)|ModuleNotFoundError|No module named|missing dependencies|node_modules missing|install dependencies|依赖未安装/iu.test(output))
    return skipped('没核对成，检查需要的依赖还没装齐')
  if (code === 127 || /command not found|spawn \S+ ENOENT/iu.test(output))
    return skipped('没核对成，找不到检查用的命令')
  if (code === null || code === 126) return skipped('没核对成，检查程序无法运行或中途退出')
  return { state: 'failed', reason: '项目的检查发现了问题' }
}

function processes(withEnvironment: boolean) {
  return new Promise<string>(resolve => {
    execFile('/bin/ps', [withEnvironment ? '-xEww' : '-xww', '-o', 'pid=,ppid=,lstart=,command='],
      { maxBuffer: 64 << 20 }, (error, out) => resolve(error ? '' : out))
  })
}

/** 两份清单中进程号、父进程、启动时间和命令都要一致。只在多出来的环境变量里找整项标记。 */
export function checkProcesses(withEnvironment: string, commands: string, mark: string) {
  const marker = 'MONITOR_CHECK=' + mark
  const marked = new Map<number, string>()
  const identity = /^\s*(\d+)\s+(\d+)\s+/
  for (const line of withEnvironment.split('\n')) {
    const found = identity.exec(line)
    if (found && line.includes(marker)) marked.set(+found[1]!, line.trimStart())
  }
  const left = new Set<number>(), children = new Map<number, number[]>()
  for (const line of commands.split('\n')) {
    const found = identity.exec(line)
    if (!found) continue
    const pid = +found[1]!, parent = +found[2]!
    const full = marked.get(pid), prefix = line.trimStart() + ' '
    if (full?.startsWith(prefix) && full.slice(prefix.length).split(' ').includes(marker)) left.add(pid)
    const siblings = children.get(parent) ?? []
    siblings.push(pid)
    children.set(parent, siblings)
  }
  // 有些系统程序看不到环境变量，只跟着已确认的父进程清理。
  for (const pid of left) for (const child of children.get(pid) ?? []) left.add(child)
  return left
}

async function closeLeft(mark: string) {
  for (let round = 0; round < 5; round++) {
    const list = await processes(true)
    if (!list.includes('MONITOR_CHECK=' + mark)) return
    const left = checkProcesses(list, await processes(false), mark)
    // 启动时间可能前后差一秒，两份清单对不上时再列一次。
    if (!left.size) continue
    for (const pid of left) {
      try { process.kill(pid, 'SIGKILL') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
  }
}

export function runCheck(dir: string, home: string, path: string | undefined, command: Command) {
  const start = performance.now(), mark = randomUUID()
  let left: Promise<void> | undefined
  const child = spawn('/bin/sh', ['-c', command.run], {
    cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: home, PATH: path, LANG: 'en_US.UTF-8', COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true', MONITOR_CHECK: mark },
  })
  let tail = '', stopped = '', truncated = false
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (text: string) => {
      tail += text
      if (tail.length > 16384) { tail = tail.slice(-16384); truncated = true }
    })
  }
  const kill = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
      if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code!)) throw error
    }
  }
  const stop = (reason: string) => { stopped = reason; kill() }
  const timer = setTimeout(() => stop('没核对成，超过 10 分钟还没有结果'), 600_000)
  const result = new Promise<RoomCheck>(resolve => {
    child.once('error', () => { stopped = '没核对成，无法启动检查程序' })
    // 组长先退、后台命令还占着输出管道时，不能等管道关闭才清理。
    // 自成一组的后台程序另外找出来关掉；关不到的也不能让它一直占着项目。
    child.once('exit', () => {
      kill()
      left = closeLeft(mark).catch(error => console.error('没能关掉检查留下的后台程序', error))
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 2_000)
    })
    child.once('close', async code => {
      clearTimeout(timer)
      await left
      // 截断的第一行可能只剩密钥的后半截。
      const tailStart = truncated ? tail.indexOf('\n') + 1 : 0
      const output = truncated && !tailStart ? '' : safe(tail.slice(tailStart)).trimEnd().slice(-4096)
      const check = stopped ? skipped(stopped) : outcome(code, tail)
      resolve({ ...check, command: command.detail, ms: Math.round(performance.now() - start),
        ...check.state !== 'passed' && output && { output } })
    })
  })
  return { result, stop }
}
