import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { redactExplainText } from './explain-sensitive.ts'
import type { PreviewFailure, PreviewKind } from '../shared/preview.ts'

export interface PreviewProject {
  dir: string
  root: string
  kind: PreviewKind
  command?: { binary: string; args: string[]; dependencies: boolean }
}

export function packageManager(field: unknown, files: Set<string>) {
  if (typeof field === 'string') {
    const name = /^(pnpm|yarn|bun|npm)(?:@|$)/u.exec(field)?.[1]
    if (name) return name
  }
  if (files.has('pnpm-lock.yaml')) return 'pnpm'
  if (files.has('yarn.lock')) return 'yarn'
  if (files.has('bun.lock') || files.has('bun.lockb')) return 'bun'
  return 'npm'
}

const ignored = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', '__pycache__', 'venv'])
const visible = (name: string) => !name.startsWith('.') && !ignored.has(name)
async function identify(dir: string, root: string): Promise<PreviewProject | null> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = new Set(entries.filter(item => item.isFile()).map(item => item.name))
  if (files.has('package.json')) {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    const scripts = pkg.scripts ?? {}
    const names = Object.keys(scripts).filter(name => typeof scripts[name] === 'string' && scripts[name].trim())
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    const desktop = (name: string) => /\b(?:electron(?:-vite|-forge)?|tauri)\b/iu.test(scripts[name])
    const starts = ['electron:dev', 'tauri:dev', 'dev', 'start', 'preview', 'serve'].filter(name => names.includes(name))
    const start = starts.find(desktop) ?? starts[0]
    const once = names.filter(name => /^(?:run|script|main|generate|export|convert|report)$/u.test(name) ||
      (names.length === 1 && /^[\w][\w:-]*$/u.test(name) && !/^(?:pre|post|build|test|lint|install|publish|clean|deploy|prepare)/u.test(name) &&
        /^(?:node|python3?)\s+[\w./-]+\.(?:[cm]?js|py)$/u.test(scripts[name])))
    const script = start ?? (once.length === 1 ? once[0] : undefined)
    if (script) {
      const kind = desktop(script) ? 'app' : start ? 'web' : 'script'
      return { dir, root, kind, command: { binary: packageManager(pkg.packageManager, files), args: ['run', script], dependencies: Object.keys(deps).length > 0 } }
    }
    if ('electron' in deps && typeof pkg.main === 'string' && files.has(pkg.main)) {
      const modules = await modulesDirectory(dir, root) ?? join(dir, 'node_modules')
      return { dir, root, kind: 'app', command: { binary: join(modules, '.bin/electron'), args: ['.'], dependencies: true } }
    }
    if (names.length) return null
  }
  if (files.has('index.html')) return { dir, root, kind: 'web' }
  if (files.has('main.py') && [...files].filter(name => name.endsWith('.py')).length === 1) {
    return { dir, root, kind: 'script', command: { binary: 'python3', args: ['main.py'], dependencies: false } }
  }
  return null
}

export async function detectPreview(root: string): Promise<PreviewProject | null> {
  try {
    const dir = await realpath(root)
    const project = await identify(dir, dir)
    if (project) return project
    let found: PreviewProject | null = null
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isDirectory() || !visible(item.name)) continue
      const sub = await identify(join(dir, item.name), dir)
      if (!sub) continue
      if (found) return null
      found = sub
    }
    return found
  } catch { return null }
}

async function modulesDirectory(dir: string, root: string) {
  for (let current = dir; ; current = dirname(current)) {
    const modules = join(current, 'node_modules')
    if ((await stat(modules).catch(() => null))?.isDirectory()) return modules
    if (current === root) return
  }
}

export async function dependenciesReady({ dir, root, command }: PreviewProject) {
  return !command?.dependencies || !!await modulesDirectory(dir, root) ||
    (command.binary === 'yarn' && !!(await stat(join(dir, '.pnp.cjs')).catch(() => null))?.isFile())
}

export function previewEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { HOME, USER, PATH, LANG, TMPDIR } = env
  return { HOME, USER, PATH, LANG, TMPDIR, HOST: '127.0.0.1', BROWSER: 'none', COREPACK_ENABLE_NETWORK: '0',
    npm_config_offline: 'true', npm_config_update_notifier: 'false' }
}

export function previewFailure(log: string): PreviewFailure {
  if (/EADDRINUSE|address already in use|port \d+ is (?:already )?in use/iu.test(log)) return 'port'
  if (/ENOENT|MODULE_NOT_FOUND|cannot find (?:package|module)|ModuleNotFoundError|command not found|: not found|node_modules missing/iu.test(log)) return 'missing'
  return 'crash'
}

export function previewDetail(log: string, home: string) {
  return redactExplainText(stripVTControlCharacters(log).replaceAll(home, '~')).trim().slice(-4000)
}

/** 只记录运行前后有变化的普通文件，打开时再核对实际位置和身份。 */
export async function outputStamp(path: string) {
  const info = await lstat(path).catch(() => null)
  return info?.isFile() ? [info.dev, info.ino, info.ctimeMs, info.size].join(':') : undefined
}

export async function outputFiles(root: string) {
  const files = new Map<string, string>()
  async function scan(dir: string) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const name = join(dir, entry.name)
      if (entry.isDirectory()) await scan(name)
      if (entry.isFile()) {
        const stamp = await outputStamp(join(root, name))
        if (stamp) files.set(name, stamp)
      }
    }
  }
  await scan('')
  return files
}
