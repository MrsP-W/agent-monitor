import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ChatAgent, ChatAgentState, ChatBlockReason } from '../shared/chat.ts'
import { loginUsername, probeLoginShell, proxyKeys, terminalVariables } from './login-shell-environment.ts'
import { resolveCodexHome } from './generation-monitor.ts'

export const uuid = (value: unknown): value is string => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value) && value.length === 36
export const outputLimit = 1024 * 1024
const run = promisify(execFile)
type Binary = { path: string; revision: string; directories: string[] }

function absolutePathDirs(value: string | undefined): string[] {
  return (value ?? '').split(':').filter(dir => dir.startsWith('/'))
}

function cache<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  if (map.size > 32) map.delete(map.keys().next().value!)
}

export function chatArgs(agent: ChatAgent, cwd: string, id: string): string[] {
  // Codex 允许项目内写入、项目外读取，命令默认断网且不申请审批；Claude 自动接受编辑，沿用预授权工具，自动拒绝其余需确认的操作。
  if (agent === 'codex') return ['-a', 'never', '-c', 'sandbox_workspace_write.writable_roots=[]',
    '-c', 'sandbox_workspace_write.network_access=false', 'exec', '-s', 'workspace-write', '-C', cwd, '--json', 'resume', id, '-']
  return ['-p', '--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--input-format', 'text',
    '--output-format', 'stream-json', '--verbose', '--resume', id]
}

export class ChatCli {
  private readonly binaries = new Map<string, Binary>()
  private readonly listings = new Map<string, { revision: string; names: string[] }>()
  private readonly logins = new Map<string, { until: number; result: Promise<ChatAgentState> }>()
  private shellEnvironment: NodeJS.ProcessEnv = {}
  private readonly snapshots = new Map<string, { until: number; result: Promise<Set<string> | undefined> }>()
  private readonly defaultRoot: Promise<string>

  constructor(readonly home = homedir(), private readonly source = process.env, private readonly systemRoot = '/') {
    this.defaultRoot = readFile(join(home, '.codex', 'config.toml'), 'utf8').catch(() => undefined)
      .then(config => resolveCodexHome(home, source, config))
  }

  async root(agent: ChatAgent) {
    const path = agent === 'codex' ? await this.defaultRoot : join(this.home, '.claude')
    return realpath(path).catch(() => path)
  }

  private get binDirs() {
    return [join(this.home, '.local/bin'), join(this.systemRoot, 'opt/homebrew/bin'), join(this.systemRoot, 'usr/local/bin')]
  }

  private fixedDirs(agent: ChatAgent | 'agy') {
    const dirs = this.binDirs
    if (agent === 'claude') dirs.splice(1, 0, join(this.home, '.claude/local'))
    return dirs
  }

  async refreshShellEnvironment(): Promise<NodeJS.ProcessEnv> {
    const shell = await probeLoginShell(this.home, this.source)
    this.shellEnvironment = { ...shell.values, PATH: shell.inspected ? shell.values.PATH : undefined }
    return this.shellEnvironment
  }

  environment(agent: ChatAgent | 'agy', root: string, binary?: Binary): NodeJS.ProcessEnv {
    const systemDirs = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
    // 拿到登录 shell 的 PATH 时按用户终端的原顺序放在前面，只留绝对路径，免得 `.` 这类相对目录盖过系统命令。
    const loginDirs = absolutePathDirs(this.shellEnvironment.PATH)
    const dirs = [...(binary?.directories ?? []), ...loginDirs, ...this.binDirs, ...systemDirs]
    const env: NodeJS.ProcessEnv = { HOME: this.home, USER: loginUsername(this.source), LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp', PATH: [...new Set(dirs)].join(':') }
    for (const key of proxyKeys) {
      const value = this.source[key] ?? this.shellEnvironment[key]
      if (value !== undefined) env[key] = value
    }
    if (agent === 'codex' && root !== join(this.home, '.codex')) env.CODEX_HOME = root
    return env
  }

  /**
   * 上线、退回的步骤用：登录终端里的全部变量，托管平台的登录信息多半放在这里。
   * GIT_ 开头的会让干净副本里的 git 指到别处，去掉。取不到为空，不拿平常那几项凑数：少了变量照样跑，会传错地方。
   */
  async terminalEnvironment(): Promise<NodeJS.ProcessEnv | undefined> {
    const all = await terminalVariables(this.home, this.source)
    return all && Object.fromEntries(Object.entries(all).filter(([key]) => !key.startsWith('GIT_')))
  }

  private async directories(path: string) {
    const info = await stat(path)
    const revision = [info.dev, info.ino, info.ctimeMs].join(':')
    const cached = this.listings.get(path)
    if (cached?.revision === revision) return cached.names
    const names = (await readdir(path, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name)
    cache(this.listings, path, { revision, names })
    return names
  }

  private async executable(path: string): Promise<Binary | undefined> {
    try {
      const resolved = await realpath(path)
      const info = await stat(resolved)
      if (!info.isFile()) return
      // nvm 的 bin/codex 本身也可能链接到 npm 包里的脚本，node 在这个中间目录。
      let current = path
      const directories = [dirname(path)]
      for (let hops = 0; current !== resolved; hops++) {
        // realpath 已经找到命令；链路里的某一跳按字面拼不出来时，只少收几个目录，不把能用的命令判成没装。
        const target = await readlink(current).catch(() => undefined)
        if (!target) break
        if (hops === 16) return
        current = resolve(dirname(current), target)
        directories.push(dirname(current))
      }
      directories.push(dirname(resolved))
      const revision = JSON.stringify([directories, resolved, info.dev, info.ino, info.size, info.ctimeMs])
      const cached = this.binaries.get(path)
      if (cached?.revision === revision) return cached
      await access(resolved, constants.X_OK)
      const binary = { path: resolved, revision, directories }
      cache(this.binaries, path, binary)
      return binary
    } catch { return }
  }

  private async discoverFixed(agent: ChatAgent | 'agy'): Promise<{ binary: Binary | undefined; checked: string[] }> {
    if (agent === 'agy' && this.source.ANTIGRAVITY_CLI_PATH !== undefined) {
      return { binary: await this.executable(this.source.ANTIGRAVITY_CLI_PATH), checked: [] }
    }
    if (agent === 'claude') {
      const desktop = await this.desktopClaude()
      if (desktop) return { binary: desktop, checked: [] }
    }
    const dirs = this.fixedDirs(agent)
    for (const dir of dirs) {
      const binary = await this.executable(join(dir, agent))
      if (binary) return { binary, checked: dirs }
    }
    return { binary: undefined, checked: dirs }
  }

  private async discoverInDirs(name: string, dirs: string[], seen: Set<string>): Promise<Binary | undefined> {
    for (const dir of dirs) {
      const normalized = resolve(dir)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      const binary = await this.executable(join(normalized, name))
      if (binary) return binary
    }
  }

  async discover(agent: ChatAgent | 'agy'): Promise<Binary | undefined> {
    const fixed = await this.discoverFixed(agent)
    if (fixed.binary || (agent === 'agy' && this.source.ANTIGRAVITY_CLI_PATH !== undefined)) return fixed.binary
    // 固定目录未命中时，再用登录 Shell 的 PATH 查找版本管理工具安装的命令。
    const shell = await this.refreshShellEnvironment()
    return this.discoverInDirs(agent, absolutePathDirs(shell.PATH), new Set(fixed.checked.map(dir => resolve(dir))))
  }

  private async desktopClaude() {
    const base = join(this.home, 'Library/Application Support/Claude/claude-code')
    try {
      const versions = (await this.directories(base)).filter(name => /^\d+\.\d+\.\d+$/u.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      for (const version of versions) {
        const directory = join(base, version)
        for (const hash of await this.directories(directory)) {
          const binary = await this.executable(join(directory, hash, 'claude.app/Contents/MacOS/claude'))
          if (binary) return binary
        }
      }
    } catch { /* Installation absent or being replaced. */ }
    return
  }

  async hasAssistantExecutable(): Promise<boolean> {
    const codex = await this.discoverFixed('codex')
    if (codex.binary) return true
    const claude = await this.discoverFixed('claude')
    if (claude.binary) return true
    for (const root of [this.home, this.systemRoot]) {
      for (const name of ['Antigravity', 'Codex']) {
        if (await this.executable(join(root, 'Applications', name + '.app', 'Contents/MacOS', name))) return true
      }
    }
    const agy = await this.discoverFixed('agy')
    if (agy.binary) return true
    const binDirs = this.binDirs
    for (const dir of binDirs) if (await this.executable(join(dir, 'antigravity'))) return true
    const shell = await this.refreshShellEnvironment()
    const loginDirs = absolutePathDirs(shell.PATH)
    if (!loginDirs.length) return false
    const candidates: Array<[string, string[]]> = [
      ['codex', codex.checked],
      ['claude', claude.checked],
      ...(this.source.ANTIGRAVITY_CLI_PATH === undefined ? [['agy', agy.checked] as [string, string[]]] : []),
      ['antigravity', binDirs],
    ]
    for (const [name, checked] of candidates) {
      if (await this.discoverInDirs(name, loginDirs, new Set(checked.map(dir => resolve(dir))))) return true
    }
    return false
  }

  async available(agent: ChatAgent, root: string, taskCwd?: string, authorized = () => true) {
    const binary = await this.discover(agent)
    if (!binary) return { state: { agent, available: false, problem: 'not-installed' } as ChatAgentState }
    await this.refreshShellEnvironment()
    if (!authorized()) return { state: { agent, available: false } as ChatAgentState }
    const env = this.environment(agent, root, binary)
    if (taskCwd !== undefined) return { state: await this.login(agent, binary.path, taskCwd, env), binary, env }
    const key = JSON.stringify([agent, root, binary.revision, env.PATH])
    let cached = this.logins.get(key)
    if (!cached || cached.until <= Date.now()) {
      cached = { until: Date.now() + 60_000, result: this.login(agent, binary.path, this.home, env) }
      cache(this.logins, key, cached)
    }
    return { state: await cached.result, binary, env }
  }

  private async login(agent: ChatAgent, path: string, cwd: string, env: NodeJS.ProcessEnv): Promise<ChatAgentState> {
    let problem: ChatAgentState['problem'] = 'signed-out'
    try {
      const { stdout, stderr } = await run(path, agent === 'codex' ? ['login', 'status'] : ['auth', 'status'],
        { env, cwd, timeout: 5000, maxBuffer: outputLimit })
      if (agent === 'codex') {
        const status = stdout + '\n' + stderr
        if (/^Logged in (?:using|with) ChatGPT\b/imu.test(status)) return { agent, available: true }
        if (/^Logged in\b/imu.test(status)) problem = 'unsupported-login'
      } else {
        const status = JSON.parse(stdout)
        if (status.loggedIn === true) {
          if (status.apiProvider === 'firstParty' && status.authMethod === 'claude.ai') return { agent, available: true }
          problem = 'unsupported-login'
        }
      }
    } catch { /* Status output may contain credentials. Only the classification leaves this method. */ }
    return { agent, available: false, problem }
  }

  private async claudeSessions(binary: Binary, root: string): Promise<Set<string> | undefined> {
    try {
      const { stdout } = await run(binary.path, ['agents', '--json'], {
        env: this.environment('claude', root, binary), cwd: this.home, timeout: 5000, maxBuffer: outputLimit,
      })
      const rows: unknown = JSON.parse(stdout)
      if (!Array.isArray(rows)) return
      const ids = new Set<string>()
      for (const row of rows) {
        const id: unknown = row?.sessionId ?? row?.session_id ?? row?.id
        if (!uuid(id)) return
        ids.add(id.toLowerCase())
      }
      return ids
    } catch { return }
  }

  async occupancy(agent: ChatAgent, root: string, nativeId: string, binary: Binary, polling = false): Promise<ChatBlockReason | undefined> {
    if (agent === 'codex') return (await this.codexLocks([join(root, 'thread-writer-locks', nativeId + '.lock')]))[0]
    const key = JSON.stringify([root, binary.revision])
    let snapshot = this.snapshots.get(key)
    if (!polling || !snapshot || snapshot.until <= Date.now()) {
      const current = { until: Infinity, result: this.claudeSessions(binary, root) }
      void current.result.then(() => { current.until = Date.now() + 5000 })
      cache(this.snapshots, key, current)
      snapshot = current
    }
    const ids = await snapshot.result
    return ids ? ids.has(nativeId) ? 'open-elsewhere' : undefined : 'unknown'
  }

  async codexLocks(paths: string[], authorized = (_index: number) => true): Promise<(ChatBlockReason | undefined)[]> {
    const results: (ChatBlockReason | undefined)[] = []
    let batch: string[] = [], bytes = 0
    const probe = async () => {
      const start = results.length
      const allowed = batch.map((_, index) => authorized(start + index))
      const paths = batch.filter((_, index) => allowed[index])
      const statuses = paths.length ? await this.lockBatch(paths) : []
      let next = 0
      for (const readable of allowed) results.push(readable ? statuses[next++] : 'missing')
    }
    for (const path of paths) {
      const length = Buffer.byteLength(path) + 9
      if (batch.length && bytes + length > 64 * 1024) {
        await probe()
        batch = []
        bytes = 0
      }
      batch.push(path)
      bytes += length
    }
    if (batch.length) await probe()
    return results
  }

  private async lockBatch(paths: string[]): Promise<(ChatBlockReason | undefined)[]> {
    // 只读探测全部锁，每行结果与输入路径一一对应。
    const probe = `sub probe {
      open(my $fh, "<", $_[0]) or return ($! == ENOENT ? 0 : 2);
      (-f $fh) or return 2;
      flock($fh, LOCK_SH | LOCK_NB) and return 0;
      return ($! == EWOULDBLOCK || $! == EAGAIN) ? 3 : 2;
    }
    foreach (@ARGV) { print probe($_), "\\n" }`
    try {
      const { stdout } = await run('/usr/bin/perl', ['-MFcntl=:flock', '-MErrno=ENOENT,EWOULDBLOCK,EAGAIN', '-e', probe, '--', ...paths],
        { env: this.environment('codex', join(this.home, '.codex')), cwd: this.home, timeout: 5000, maxBuffer: outputLimit })
      const rows = stdout.trimEnd().split('\n')
      if (rows.length === paths.length) return rows.map(row => row === '0' ? undefined : row === '3' ? 'open-elsewhere' : 'unknown')
    } catch { /* 本轮探测失败。 */ }
    return paths.map(() => 'unknown')
  }
}
