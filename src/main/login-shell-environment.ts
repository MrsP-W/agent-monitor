import { execFile } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { resolveDurationMs } from './duration-env.ts'
const FALLBACK_SHELLS = ['/bin/zsh', '/bin/bash', '/bin/sh'] as const

/** Validated login-shell read settings. */
export interface DesktopLoginShellConfig {
  /** Deadline for each candidate shell, in milliseconds. */
  readonly timeoutMs: number
}

/** Keep oh-my-zsh update prompts and tmux autostart plugins from blocking a non-terminal read. */
const PROBE_ENVIRONMENT = { DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true', ZSH_TMUX_AUTOSTART: 'false' } as const

/**
 * Resolve login-shell read settings.
 * @param env - Desktop process environment.
 * @param fallback - Deadline when `DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS` is unset.
 * @returns Validated per-candidate deadline.
 */
export function resolveDesktopLoginShellConfig(env: NodeJS.ProcessEnv, fallback = 10_000): DesktopLoginShellConfig {
  return { timeoutMs: resolveDurationMs(env, 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS', fallback) }
}

function accountShell() {
  try { return userInfo().shell } catch { return null }
}

export function loginShellCandidates(account = accountShell()): readonly string[] {
  return [...new Set([...(account ? [account] : []), ...FALLBACK_SHELLS])]
}

export const proxyKeys = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap(key => [key, key.toUpperCase()])
const fields = ['DEEPSEEK_BASE_URL', ...proxyKeys, 'PATH']
const marker = '\0AGENT_MONITOR_ENV\0'
const delimiter = "printf '\\0AGENT_MONITOR_ENV\\0'"
const command = [delimiter, ...fields.map(key => `/usr/bin/printenv ${key}; printf '\\0'`), delimiter].join('; ')
type Probe = { inspected: boolean; values: NodeJS.ProcessEnv }
const probes = new WeakMap<NodeJS.ProcessEnv, { home: string; result: Promise<Probe>; until: number }>()

export function probeLoginShell(home = homedir(), source = process.env): Promise<Probe> {
  const cached = probes.get(source)
  if (cached?.home === home && cached.until > Date.now()) return cached.result
  const entry = { home, until: Infinity, result: inspectLoginShell(home, source).catch((): Probe => ({ inspected: false, values: {} })) }
  probes.set(source, entry)
  void entry.result.then(probe => { if (!probe.inspected) entry.until = Date.now() + 5000 })
  return entry.result
}

/** 断网打开登录终端跑一条命令，取两个标记中间打印的；打不开、认不出的换下一种。 */
async function ask<T>(home: string, source: NodeJS.ProcessEnv, command: string, maxBuffer: number, parse: (values: string[]) => T | undefined, shells = loginShellCandidates(accountShell()), { timeoutMs } = resolveDesktopLoginShellConfig(source)): Promise<{ shell: string; value: T } | undefined> {
  const env = { ...source, HOME: home, USER: source.USER ?? loginUsername(source), ...PROBE_ENVIRONMENT }
  for (const shell of shells) {
    const output = await new Promise<string | undefined>(done => {
      const child = execFile('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', shell, '-ilc', command], {
        cwd: home, env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer,
      }, (error, stdout) => done(error ? undefined : stdout))
      child.stdin?.end()
    })
    const parts = output?.split(marker), value = parts?.length === 3 ? parse(parts[1]!.split('\0')) : undefined
    if (value !== undefined) return { shell, value }
  }
}

async function inspectLoginShell(home: string, source: NodeJS.ProcessEnv): Promise<Probe> {
  const account = accountShell()
  const found = await ask(home, source, command, 65536, values => values.length !== fields.length + 1 ? undefined : Object.fromEntries(fields.flatMap((key, i) =>
    values[i] ? [[key, values[i].replace(/\n$/u, '')]] : [])))
  return found ? { inspected: found.shell === account, values: found.value } : { inspected: false, values: {} }
}

/** 终端自己记账用的、上面为了不卡住临时加的，都不是他设的。 */
const own = ['_', 'PWD', 'OLDPWD', 'SHLVL', ...Object.keys(PROBE_ENVIRONMENT)]
/**
 * 登录终端里的全部变量，和他自己打开终端时一样。每次现取，他刚改过的也算；取不到为空。变量的值里可以有换行，所以用空字符隔开。
 * 只问他自己用的那种：换一种也打得开，但读不到他写的设置，会少掉大半变量又看不出来。电脑忙时开得慢，所以多等一会儿。
 */
export async function terminalVariables(home = homedir(), source = process.env): Promise<NodeJS.ProcessEnv | undefined> {
  const all = `${delimiter}; /usr/bin/perl -e 'print map { "$_=$ENV{$_}\\0" } keys %ENV'; ${delimiter}`
  const account = accountShell()
  const found = await ask(home, source, all, 4 * 1024 * 1024, values => values.some(value => value.startsWith('PATH=')) ? values.filter(value => value.includes('=')) : undefined, account ? [account] : FALLBACK_SHELLS, resolveDesktopLoginShellConfig(source, 30_000))
  return found && Object.fromEntries(found.value.map(value => [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)]).filter(([key]) => !own.includes(key!)))
}

export function loginUsername(source: NodeJS.ProcessEnv) {
  try { return userInfo().username } catch { return source.USER }
}
