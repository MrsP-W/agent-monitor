import { execFile } from 'node:child_process'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { createDraft, ingestLines, publishDrafts } from '../renderer/workbench/monitor/parse.ts'
import { currentSessionIssues } from '../renderer/workbench/monitor/model.ts'
import { CodexHeaderIndex, readChatLog, rolloutId } from './chat-sessions.ts'
import { uuid } from './chat-cli.ts'
import { logIdentity, readGenerationSlice, sameLogAccess, type GrantedGenerationLog } from './generation-monitor.ts'
import { terminalDevice } from './generation-processes.ts'
import type { OpenSession } from '../shared/native-decision.ts'
import type { GenerationProcesses } from '../shared/generation-process.ts'

const execute = promisify(execFile)
type Run = (file: string, args: string[]) => Promise<{ stdout: string }>
const runFile: Run = (file, args) => execute(file, args, { timeout: 5000 })
const localId = (id: unknown): id is string => typeof id === 'string' && id.startsWith('local_') && uuid(id.slice(6))

async function claudeDesktopId(home: string, cli: string) {
  const mappings = new Set<string>()
  async function scan(dir: string, desktop: boolean) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (desktop && entry.isDirectory()) { await scan(path, true); continue }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const name = basename(entry.name, '.json')
      if (desktop ? !localId(name) : !/^\d+$/u.test(name)) continue
      try {
        const row = JSON.parse(await readFile(path, 'utf8'))
        const source = desktop ? row.cliSessionId : row.sessionId
        const target = desktop ? row.sessionId : row.hostSessionId
        if (uuid(source) && source.toLowerCase() === cli.toLowerCase() && localId(target) &&
          (!desktop || entry.name === target + '.json')) mappings.add(target)
      } catch { /* An incomplete mapping cannot identify a window. */ }
    }
  }
  await Promise.all([scan(join(home, 'Library/Application Support/Claude/claude-code-sessions'), true),
    scan(join(home, '.claude/sessions'), false)])
  return mappings.size === 1 ? [...mappings][0] : undefined
}

async function decisionPending(file: GrantedGenerationLog, listed: string, decisionId: string) {
  const draft = createDraft({ identity: logIdentity(file), product: file.product, path: listed })
  const version = await readChatLog(file, lines => {
    if (lines.length) ingestLines(draft, lines.join('\n') + '\n', Date.now())
  })
  const now = Date.now()
  const session = publishDrafts([draft], now).sessions[0]
  if (!session || !currentSessionIssues(session, now).some(issue => issue.kind === 'approval' && issue.id === decisionId)) return false
  const latest = await readGenerationSlice(file.path, Number.MAX_SAFE_INTEGER, 1, [file.root], file)
  if (latest?.version !== version) throw new Error('复核期间日志已变化')
  return true
}

const selectTerminal = `on run argv
  tell application "/System/Applications/Utilities/Terminal.app"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is item 1 of argv then
          set selected tab of w to t
          set index of w to 1
          activate
          return
        end if
      end repeat
    end repeat
  end tell
  error "Terminal tab missing"
end run`

/** 除了系统自带的终端，别的只能把应用调到前面，认不出是哪个标签页。exact 时遇到这种就不调，回 'tab'。 */
async function openTerminal(pid: number, run: Run, current: () => boolean, exact: boolean) {
  const tty = terminalDevice((await run('/bin/ps', ['-p', String(pid), '-o', 'tty='])).stdout.trim())
  if (!tty) return false
  const visited = new Set<number>()
  let parent = pid
  let owner: string | undefined
  while (current() && parent > 1 && !visited.has(parent)) {
    visited.add(parent)
    const row = (await run('/bin/ps', ['-p', String(parent), '-o', 'ppid=,comm='])).stdout.trim()
    const match = /^(\d+)\s+(.+)$/u.exec(row)
    if (!match) return false
    // The executable may live inside Contents/Frameworks/... Helper.app of its owning application.
    const app = parent !== pid && /^(\/.+?\.app)\/Contents\//u.exec(match[2]!)?.[1]
    if (app) owner = app
    parent = Number(match[1])
  }
  if (!current() || !owner || parent > 1) return false
  if (owner === '/System/Applications/Utilities/Terminal.app') await run('/usr/bin/osascript', ['-e', selectTerminal, tty])
  else if (exact) return 'tab'
  else await run('/usr/bin/open', ['-a', owner])
  return true
}

type Host = {
  lookup(id: string): GrantedGenerationLog | undefined
  codexCatalog(): Promise<ReadonlyMap<string, GrantedGenerationLog & { historical: boolean }> | undefined>
  processes(): Promise<GenerationProcesses | null>
  openExternal(url: string): Promise<void>
  headers?: CodexHeaderIndex
  home?: string
  run?: Run
  /** 打开后他会直接粘贴、发送：认不准是哪个标签页的，就不打开。 */
  exact?: boolean
}
export function sessionOpener(host: Host): OpenSession {
  const headers = host.headers ?? new CodexHeaderIndex()
  return async (sessionId, decisionId) => {
    if (typeof sessionId !== 'string' || (decisionId !== undefined && (typeof decisionId !== 'string' || !decisionId.startsWith('approval:')))) return { ok: false, reason: 'invalid' }
    const file = host.lookup(sessionId)
    if (!file) return { ok: false, reason: 'missing-session' }
    const current = () => sameLogAccess(file, host.lookup(sessionId))
    const listed = sessionId.slice(sessionId.indexOf(':') + 1)
    const run = host.run ?? runFile
    try {
      if (!await readGenerationSlice(file.path, 0, 1, [file.root], file)) return { ok: false, reason: 'missing-session' }
      if (decisionId && !await decisionPending(file, listed, decisionId)) return { ok: false, reason: 'decision-resolved' }
      if (!current()) return { ok: false, reason: 'missing-session' }
      if (file.product === 'antigravity' || file.product === 'antigravity-cli') {
        await run('/usr/bin/open', ['-b', 'com.google.antigravity'])
        return { ok: true }
      }
      const workers = (await host.processes().catch(() => null))?.[file.product] ?? []
      for (const worker of workers) {
        if (!current() || !worker.terminal || worker.sessionId !== sessionId) continue
        try {
          const opened = await openTerminal(worker.pid, run, current, host.exact === true)
          if (opened) return opened === 'tab' ? { ok: false, reason: 'terminal-tab' } : { ok: true }
        }
        catch { /* The process or its tab may have exited during the probe. */ }
      }
      if (!current()) return { ok: false, reason: 'missing-session' }
      let url: string
      if (file.product === 'codex') {
        const desktop = await realpath(join(host.home ?? homedir(), '.codex')).catch(() => undefined)
        if (file.configRoot !== desktop) return { ok: false, reason: 'non-desktop-home' }
        const files = await host.codexCatalog().catch(() => undefined)
        const target = files?.get(listed)
        if (!files || !target || target.configRoot !== desktop || target.ino !== file.ino || target.dev !== file.dev) {
          return { ok: false, reason: 'unverified-catalog' }
        }
        headers.reconcile(files)
        const header = await headers.get(target).catch(() => undefined)
        const id = rolloutId(header?.header, target.path, listed)
        if (!header || !id) return { ok: false, reason: 'missing-session' }
        for (const [path, peer] of files) {
          if (path === listed) continue
          const conflict = await headers.conflict(path, peer, id)
          if (conflict) return { ok: false, reason: conflict }
        }
        if (!await headers.confirmTarget(target, header, listed, id)) {
          return { ok: false, reason: 'missing-session' }
        }
        if (decisionId && !await decisionPending(file, listed, decisionId)) return { ok: false, reason: 'decision-resolved' }
        url = 'codex://threads/' + id
      } else {
        const cli = basename(file.path, '.jsonl')
        const id = uuid(cli) && await claudeDesktopId(host.home ?? homedir(), cli)
        if (!id) return { ok: false, reason: 'missing-window' }
        url = 'claude://code/continue?session=' + id
      }
      if (!current()) return { ok: false, reason: 'missing-session' }
      await host.openExternal(url)
      return { ok: true }
    } catch { return { ok: false, reason: current() ? 'open-failed' : 'missing-session' } }
  }
}
