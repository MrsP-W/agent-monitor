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
 * @returns Validated per-candidate deadline; `DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS` defaults to 10000.
 */
export function resolveDesktopLoginShellConfig(env: NodeJS.ProcessEnv): DesktopLoginShellConfig {
  return { timeoutMs: resolveDurationMs(env, 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS', 10_000) }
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

async function inspectLoginShell(home: string, source: NodeJS.ProcessEnv): Promise<Probe> {
  const env = { ...source, HOME: home, USER: source.USER ?? loginUsername(source), ...PROBE_ENVIRONMENT }
  const account = accountShell()
  const shells = loginShellCandidates(account)
  for (const shell of shells) {
    const output = await new Promise<string | undefined>(done => {
      const child = execFile('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', shell, '-ilc', command], {
        cwd: home, env, timeout: resolveDesktopLoginShellConfig(source).timeoutMs, killSignal: 'SIGKILL', maxBuffer: 65536,
      }, (error, stdout) => done(error ? undefined : stdout))
      child.stdin?.end()
    })
    const parts = output?.split(marker)
    const values = parts?.[1]?.split('\0')
    if (parts?.length === 3 && values?.length === fields.length + 1) {
      return { inspected: shell === account, values: Object.fromEntries(fields.flatMap((key, i) =>
        values[i] ? [[key, values[i].replace(/\n$/u, '')]] : [])) }
    }
  }
  return { inspected: false, values: {} }
}

export function loginUsername(source: NodeJS.ProcessEnv) {
  try { return userInfo().username } catch { return source.USER }
}
