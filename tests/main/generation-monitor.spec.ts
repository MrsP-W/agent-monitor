/** Local log discovery stays read-only and skips secrets and compressed history. */
import { appendFile, chmod, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import * as tree from '../../src/main/codex-session-tree.ts'
import * as grants from '../../src/main/codex-home-grant.ts'
import { sessionOpener } from '../../src/main/open-session.ts'
import { openCodexLog } from '../../src/main/codex-session-tree.ts'
import { pinCodexHome } from '../../src/main/codex-home-grant.ts'
import { realpathSync, statSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { quotaSlots, usageAlertReport, usageStatus } from '../../src/renderer/workbench/monitor/usage-alerts.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { sessionIssues, sessionRequests, stuckPoints } from '../../src/renderer/workbench/monitor/stuck.ts'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { classifyGenerationProcesses, codexHomeCandidates, isGenerationGuiBundle, collectGenerationLogs, discoveredGenerationLogs, listGenerationLogs, monitorPathAllowed, readGenerationSlice, resolveCodexHome, GenerationMonitor } from '../../src/main/generation-monitor.ts'

const utf8 = (slice: { data: Uint8Array } | null | undefined) => slice ? Buffer.from(slice.data).toString() : undefined

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, realpathSync: vi.fn(fs.realpathSync), statSync: vi.fn(fs.statSync) }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), readdir: vi.fn(fs.readdir), stat: vi.fn(fs.stat), readFile: vi.fn(fs.readFile) }
})

describe('generation monitor paths', () => {
  it('counts only recognized executable names and excludes helpers and ordinary Claude', () => {
    expect(classifyGenerationProcesses(['1 /opt/bin/codex', '10 /Applications/Outer.app/Contents/Resources/Inner.app/Contents/MacOS/codex', '11 /Applications/Codex.app/Contents/MacOS/Codex', '2 /Applications/Antigravity.app/Contents/MacOS/Antigravity', '3 /opt/antigravity', '4 /x/agy', '5 /x/claude', '6 /Applications/Claude.app/Contents/MacOS/Claude', '7 /x/Antigravity Helper', '8 /x/node', '9 /x/codex-code-mode-host']))
      .toEqual({ codex: [{ pid: 1, kind: 'cli' }, { pid: 10, kind: 'agent' }, { pid: 11, kind: 'agent' }], antigravity: [{ pid: 2, kind: 'agent' }, { pid: 3, kind: 'cli' }, { pid: 4, kind: 'cli' }], claude: [{ pid: 5, kind: 'cli' }] })
    expect(classifyGenerationProcesses([])).toEqual({ codex: [], antigravity: [], claude: [] })
    const codexGui = '/Applications/Codex.app/Contents/MacOS/Codex'
    expect(classifyGenerationProcesses([`11 ${codexGui}`], new Set([codexGui])).codex).toEqual([{ pid: 11, kind: 'desktop' }])
    const chat = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
    expect(classifyGenerationProcesses([`12 ${chat}`]).codex).toEqual([])
    expect(classifyGenerationProcesses([`12 ${chat}`], new Set([chat])).codex).toEqual([{ pid: 12, kind: 'desktop' }])
    expect(isGenerationGuiBundle('com.openai.codex', 'ChatGPT', chat, 'com.openai.codex')).toBe(true)
    expect(isGenerationGuiBundle('other.app', 'ChatGPT', chat, 'com.openai.codex')).toBe(false)
    expect(isGenerationGuiBundle('com.openai.codex', 'Other', chat, 'com.openai.codex')).toBe(false)
    const ag = '/Applications/Antigravity.app/Contents/MacOS/Antigravity'
    expect(classifyGenerationProcesses([`13 ${ag}`], new Set(), new Set([ag])).antigravity).toEqual([{ pid: 13, kind: 'desktop' }])
    expect(isGenerationGuiBundle('other.app', 'Antigravity', ag, 'com.google.antigravity')).toBe(false)
  })

  it('finds distinct Codex roots, recently updated older files and Claude subagent logs without duplicates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-roots-'))
    const custom = join(home, 'custom-codex')
    const defaultDay = join(home, '.codex', 'sessions', '2020', '01', '02')
    const customDay = join(custom, 'sessions', '2026', '12', '01')
    const childDir = join(home, '.claude', 'projects', 'demo', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'subagents')
    await Promise.all([defaultDay, customDay, childDir].map(dir => mkdir(dir, { recursive: true })))
    const older = join(defaultDay, 'rollout-old.jsonl')
    const current = join(customDay, 'rollout-current.jsonl')
    const child = join(childDir, 'agent-abc123.jsonl')
    await Promise.all([older, current, child].map(path => writeFile(path, '{}\n')))
    const logs = await listGenerationLogs(new Date(), { CODEX_HOME: custom }, home)
    expect(logs.filter(log => log.path === older)).toHaveLength(1)
    expect(logs.filter(log => log.path === current)).toHaveLength(1)
    expect(logs.filter(log => log.path === child && log.product === 'claude')).toHaveLength(1)
    const allowed = await discoveredGenerationLogs(logs, { CODEX_HOME: custom }, home)
    expect(allowed.has(older) && allowed.has(current) && allowed.has(child)).toBe(true)
  })

  it('reports inaccessible roots as errors while other sources remain available', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-source-health-'))
    const bad = join(home, '.claude', 'projects')
    const good = join(home, '.gemini', 'antigravity', 'brain')
    await Promise.all([mkdir(bad, { recursive: true }), mkdir(good, { recursive: true })])
    await chmod(bad, 0)
    try {
      const result = await collectGenerationLogs(new Date(), {}, home)
      expect(result.health.claude).toBe('error')
      expect(result.health.antigravity).toBe('ok')
      expect(result.health.codex).toBe('missing')
    } finally { await chmod(bad, 0o700) }
    expect((await collectGenerationLogs(new Date(), {}, home)).health.claude).toBe('ok')
  })

  it('仅按环境变量、配置文件、XDG 和用户常规目录的顺序发现 Codex', () => {
    const env = { CODEX_HOME: '/opt/codex', XDG_CONFIG_HOME: '/example/config' }
    expect(codexHomeCandidates('/Users/alice', env, 'CODEX_HOME = "/from/config"')).toEqual([
      '/opt/codex', '/from/config', '/example/config/codex', '/Users/alice/.codex', '/Users/alice/.config/codex',
    ])
    expect(resolveCodexHome('/Users/me', { CODEX_HOME: '/opt/codex' }, 'CODEX_HOME = "/ignored"')).toBe('/opt/codex')
    expect(resolveCodexHome('/Users/me', {}, 'CODEX_HOME = "/from/config"\n')).toBe('/from/config')
    expect(resolveCodexHome('/Users/me', {}, undefined)).toBe('/Users/me/.codex')
  })

  it('refuses credentials, browser state, archives, and paths outside the home', () => {
    const roots = ['/Users/me']
    expect(monitorPathAllowed('/Users/me/.codex/auth.json', roots)).toBe(false)
    expect(monitorPathAllowed('/Users/me/Library/Application Support/Google/Chrome/Cookies', roots)).toBe(false)
    expect(monitorPathAllowed('/Users/me/.codex/archived_sessions/old.jsonl', roots)).toBe(false)
    expect(monitorPathAllowed('/Users/me/.codex/thread_history_1.sqlite', roots)).toBe(false)
    expect(monitorPathAllowed('/etc/passwd', roots)).toBe(false)
    expect(monitorPathAllowed('/Users/me/Projects/demo-app/src/cli.ts', roots)).toBe(true)
  })

  it('grants only discovered transcripts within their canonical source tree', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-scope-'))
    const dir = join(home, '.claude', 'projects', 'demo')
    await mkdir(dir, { recursive: true })
    const good = join(dir, 'good.jsonl')
    const outside = join(home, 'private.jsonl')
    const link = join(dir, 'linked.jsonl')
    await writeFile(good, '{}\n'); await writeFile(outside, 'private'); await symlink(outside, link)
    const allowed = await discoveredGenerationLogs([{ path: good, product: 'claude' }, { path: link, product: 'claude' }, { path: outside, product: 'claude' }], {}, home)
    expect(allowed.has(good)).toBe(true)
    expect(allowed.has(link)).toBe(false)
    expect(allowed.has(outside)).toBe(false)
    const grant = allowed.get(good)!
    expect(utf8(await readGenerationSlice(grant.path, 0, 100, [grant.root], grant))).toBe('{}\n')
    await rename(good, join(dir, 'old.jsonl'))
    await writeFile(good, '{"replaced":true}\n')
    expect(await readGenerationSlice(grant.path, 0, 100, [grant.root], grant)).toBeNull()
  })

  it.each(['2026', '2026/12', '2026/12/06', '2026/12/06/rollout-test.jsonl'])(
    'requires an unlinked path through every granted Codex component (%s)', async component => {
      const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-granted-tree-')))
      const root = join(home, 'worker')
      const sessions = join(root, 'sessions')
      const day = join(sessions, '2026/12/06')
      const log = { path: join(day, 'rollout-test.jsonl'), product: 'codex' as const }
      await mkdir(day, { recursive: true })
      await writeFile(log.path, 'record')
      const grant = pinCodexHome(root)
      const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant])
      try {
        expect(await monitor.files()).toHaveLength(1)
        const file = monitor.discovered.get(log.path)!
        const read = () => readGenerationSlice(file.path, 0, 10, [file.root], file)
        expect(utf8(await read())).toBe('record')
        // Both names stay inside the fixture, and both still resolve to the very same inode.
        const entry = join(sessions, component)
        await rename(entry, entry + '-saved')
        await symlink(entry + '-saved', entry)
        expect(await read()).toBeNull()
        expect((await monitor.files(new Date(), ['codex:' + log.path])).some(item => item.path === log.path)).toBe(false)
        expect((await discoveredGenerationLogs([log], {}, home, [grant])).has(log.path)).toBe(false)
        expect((await monitor.resumeCatalog('codex', root))?.has(log.path)).not.toBe(true)
      } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
    })

  it('stats and reads the opened Codex file even if its directory entry is replaced', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-granted-fd-')))
    try {
      const dir = join(home, 'sessions/2026/12/06')
      await mkdir(dir, { recursive: true })
      const name = 'rollout-a.jsonl'
      const path = join(dir, name)
      await writeFile(path, 'first')
      const handle = await openCodexLog(pinCodexHome(home), '2026/12/06/' + name)
      try {
        const original = await handle.stat()
        await rename(path, join(dir, 'rollout-b.jsonl'))
        await writeFile(path, 'other')
        expect((await handle.stat()).ino).toBe(original.ino)
        expect((await stat(path, { bigint: true })).ino).not.toBe(original.ino)
        const { buffer } = await handle.read(Buffer.alloc(5), 0, 5, 0)
        expect(buffer.toString()).toBe('first')
      } finally { await handle.close() }
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  it('versions equal-length rewrites of the same openable log', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-version-'))
    try {
      const path = join(home, 'sample.jsonl')
      await writeFile(path, 'old\n')
      const old = await readGenerationSlice(path, 0, 4, [home])
      expect(old?.version).toEqual(expect.any(String))
      expect((await readGenerationSlice(path, 4, 4, [home]))?.version).toBe(old?.version)
      await writeFile(path, 'new\n')
      await utimes(path, 100, 100)
      const next = await readGenerationSlice(path, 0, 4, [home])
      expect(next).toMatchObject({ data: Buffer.from('new\n'), size: old?.size })
      expect(next?.version).not.toBe(old?.version)
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  it('returns readable bytes and flags growth during a descriptor read', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-append-'))
    try {
      const path = join(home, 'sample.jsonl')
      await writeFile(path, 'old\n')
      const handle = await open(path, 'r')
      vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
        const before = await stat(path, { bigint: true })
        await appendFile(path, 'new\n')
        return before
      })
      vi.mocked(open).mockResolvedValueOnce(handle)
      expect(await readGenerationSlice(path, 0, 100, [home])).toMatchObject({ data: Buffer.from('old\n'), bytes: 4, size: 8, grew: true, sizeBeforeGrowth: 4 })
      expect(await readGenerationSlice(path, 4, 100, [home])).toMatchObject({ data: Buffer.from('new\n'), bytes: 4, size: 8 })
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  it('rejects short reads before a truncated descriptor regrows past its original size', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-short-read-'))
    const monitor = new GenerationMonitor(undefined, {}, home)
    try {
      const dir = join(home, '.claude/projects/test')
      const path = join(dir, 'sample.jsonl')
      await mkdir(dir, { recursive: true })
      const user = (content: string) => JSON.stringify({ type: 'user', timestamp: 100, message: { content } }) + '\n'
      await writeFile(path, user('original'))
      const cursors = new Map<string, LogCursor>()
      const bridge = {
        files: () => monitor.files(), read: (file: string, offset: number, max: number) =>
          readGenerationSlice(file, offset, max, [dir], monitor.discovered.get(file)),
        usage: async () => null, readText: async () => null, subscribe: () => () => {},
      }
      expect((await pollMonitor(bridge, cursors, 100)).sessions[0]?.prompt).toBe('original')
      const original = cursors.get(path)
      await appendFile(path, user('extra'))
      const handle = await open(path, 'r')
      const before = await handle.stat({ bigint: true })
      await writeFile(path, '')
      const replacement = user('replacement'.repeat(20))
      vi.spyOn(handle, 'stat').mockResolvedValueOnce(before).mockImplementationOnce(async () => {
        await appendFile(path, replacement)
        return stat(path, { bigint: true })
      })
      vi.mocked(open).mockResolvedValueOnce(handle)
      expect(await bridge.read(path, 2, 6)).toBeNull()
      expect((await pollMonitor(bridge, cursors, 100)).sessions[0]?.prompt).toBe('replacement'.repeat(20))
      expect(cursors.get(path)).not.toBe(original)
    } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
  })

  it('retains an incomplete UTF-8 sequence until the remaining bytes arrive', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-utf8-'))
    const file = join(home, 'sample.jsonl')
    const bytes = Buffer.from('甲中文乙\n')
    await writeFile(file, bytes.subarray(0, 5))
    const first = await readGenerationSlice(file, 0, 100, [home])
    expect(utf8(first)).toBe('甲')
    expect(first?.bytes).toBe(3)
    await appendFile(file, bytes.subarray(5))
    const second = await readGenerationSlice(file, first!.bytes, 100, [home])
    expect(utf8(first) + utf8(second)).toBe('甲中文乙\n')
  })

  it('lists today\'s rollout and the full transcript, and skips compressed history', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-'))
    const day = join(home, '.codex', 'sessions', '2026', '11', '28')
    await mkdir(day, { recursive: true })
    await writeFile(join(day, 'rollout-2026-11-28T12-06-00-00000000-0000-4000-8000-0000000000c1.jsonl'), '{}\n')
    await writeFile(join(day, 'rollout-old.jsonl.zst'), 'compressed')
    const brain = join(home, '.gemini', 'antigravity', 'brain', 'conv', '.system_generated', 'logs')
    await mkdir(brain, { recursive: true })
    await writeFile(join(brain, 'transcript_full.jsonl'), '{}\n')
    await writeFile(join(brain, 'transcript.jsonl'), '{}\n')
    const claude = join(home, '.claude', 'projects', '-work-demo')
    await mkdir(claude, { recursive: true })
    await writeFile(join(claude, 'session.jsonl'), '{}\n')
    await writeFile(join(claude, 'ignore.txt'), '{}\n')
    const logs = await listGenerationLogs(new Date(2026, 10, 28, 12, 0, 0), {}, home)
    expect(logs.map(log => log.product).sort()).toEqual(['antigravity', 'claude', 'codex'])
    expect(logs.some(log => log.path.endsWith('.zst'))).toBe(false)
    expect(logs.some(log => log.path.endsWith('transcript.jsonl') && !log.path.endsWith('transcript_full.jsonl'))).toBe(false)
    const text = await readGenerationSlice(logs.find(log => log.product === 'codex')?.path ?? '', 0, 20, [home])
    expect(utf8(text)).toBe('{}\n')
    expect(await readGenerationSlice(join(home, '.codex', 'auth.json'), 0, 20, [home])).toBeNull()
  })
})


class TestWatcher extends EventEmitter {
  readonly close = vi.fn()
  constructor(readonly change: (event: string, name: string | null) => void) { super() }
}

it.each(['antigravity-cli', 'antigravity'])('%s 按运行日志区分一次性末问和交互末问，同一会话恢复交互后照常计数', async product => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-agy-print-'))
  const root = join(home, '.gemini', product)
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const dir = join(root, 'brain', id, '.system_generated/logs')
  const path = join(dir, 'transcript_full.jsonl')
  const runtime = join(root, 'log/cli-20200101_200049.log')
  const sent = new Date(2020, 0, 1, 20, 0, 53).getTime()
  const now = sent + 689 * 60_000
  const turn = (step: number, at: number) => [
    { step_index: step, created_at: new Date(at).toISOString(), status: 'DONE', type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '请设计月亮图书馆的导览路线' },
    { step_index: step + 1, created_at: new Date(at + 1000).toISOString(), status: 'DONE', type: 'PLANNER_RESPONSE', source: 'MODEL', content: '先参观星空厅，还是先去童话屋？' },
  ].map(row => JSON.stringify(row) + '\n').join('')
  const monitor = new GenerationMonitor(undefined, {}, home)
  const cursors = new Map<string, LogCursor>()
  const read = async () => {
    const { sessions } = await pollMonitor({ files: () => monitor.windowFiles(new Date(now)), read: monitor.readWindow.bind(monitor), readText: async () => null }, cursors, now)
    expect(sessions[0]?.decisionMessage?.text).toBe('先参观星空厅，还是先去童话屋？')
    const requests = sessionRequests(sessions, {}, [])
    const points = stuckPoints(sessions, requests.waitingMessages, requests.owners, [], {}, {}, now)
    return [points.map(p => p.kind), sessionIssues(sessions, points, [], now).map(item => item.issue.label)]
  }
  try {
    await Promise.all([mkdir(dir, { recursive: true }), mkdir(join(root, 'log'), { recursive: true })])
    await writeFile(path, turn(0, sent + 1000))
    const marker = 'I0101 20:00:53.999001       1 session.go:211] Print mode: conversation=' + id + ', sending message\n'
    await writeFile(join(root, 'log/cli-20200101_200048.log'), marker.replace(id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'))
    expect(await read()).toEqual([['question'], ['等你回答']])
    await writeFile(runtime, marker)
    expect(await read()).toEqual([[], []])
    expect(monitor.discovered.get(path)?.printDispatchTimes).toEqual([sent + 999])
    await chmod(runtime, 0)
    expect(await read()).toEqual([[], []])
    await rm(runtime)
    expect(await read()).toEqual([[], []])
    await writeFile(join(root, 'log/cli-20200101_200200.log'), marker.replace('20:00:53', '20:02:01'))
    expect(await read()).toEqual([[], []])
    await appendFile(path, turn(2, sent + 300_000))
    expect(await read()).toEqual([['question'], ['等你回答']])
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('两个 Antigravity 后台任务同一秒启动、日志互相覆盖时，按结束行认出丢了发送记录的那个', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-agy-collide-'))
  const root = join(home, '.gemini/antigravity-cli')
  const lost = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kept = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', live = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const path = (id: string) => join(root, 'brain', id, '.system_generated/logs/transcript.jsonl')
  const started = new Date(2020, 0, 1, 20, 0, 32).getTime(), now = started + 60_000
  const turn = (step: number, at: number) => [
    { step_index: step, created_at: new Date(at).toISOString(), status: 'DONE', type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '查一下' },
    { step_index: step + 1, created_at: new Date(at + 1000).toISOString(), status: 'DONE', type: 'PLANNER_RESPONSE', source: 'MODEL', content: '先改哪个？' },
  ].map(row => JSON.stringify(row) + '\n').join('')
  const monitor = new GenerationMonitor(undefined, {}, home)
  const cursors = new Map<string, LogCursor>()
  const asking = async () => {
    const { sessions } = await pollMonitor({ files: () => monitor.windowFiles(new Date(now)), read: monitor.readWindow.bind(monitor), readText: async () => null }, cursors, now)
    const requests = sessionRequests(sessions, {}, [])
    return [lost, kept, live].filter(id => requests.waitingMessages.has('antigravity:' + path(id)) || requests.waitingMessages.has('antigravity-cli:' + path(id)))
  }
  const exit = (id: string) => 'I0101 20:00:50.000000 633 server.go:1553] Stream goroutine exited for ' + id + ', sending completion signal\n'
  try {
    await mkdir(join(root, 'log'), { recursive: true })
    for (const id of [lost, kept, live]) {
      await mkdir(join(path(id), '..'), { recursive: true })
      await writeFile(path(id), turn(0, started + (id === kept ? 9000 : 5000)))
    }
    const runtime = join(root, 'log/cli-20200101_200032.log')
    await writeFile(runtime, 'I0101 20:00:32.488499 1 printmode.go:213] Print mode: starting (promptLength=1)\n'
      + 'I0101 20:00:41.158176 1 session.go:221] Print mode: conversation=' + kept + ', sending message\n' + '运行中\n'.repeat(4000))
    // 交互窗口退出也写结束行，没有后台启动标记的不算。
    await writeFile(join(root, 'log/cli-20200101_200033.log'), exit(live))
    await asking()
    expect(await asking()).toEqual([lost, live])
    await appendFile(runtime, exit(lost))
    // 结尾这次没读到，下一轮要重读，不能当成没有结束行。
    const real = vi.mocked(open).getMockImplementation()!
    let opened = 0
    vi.mocked(open).mockImplementation((...args) => String(args[0]).endsWith('/cli-20200101_200032.log') && ++opened === 2
      ? Promise.reject(new Error('读不到')) : real(...args))
    expect(await asking()).toEqual([lost, live])
    vi.mocked(open).mockImplementation(real)
    expect(await asking()).toEqual([live])
    // 后台那条在第 5 秒，用户第 15 秒就接手问，照常算待答。
    await appendFile(path(lost), turn(2, started + 15_000))
    expect(await asking()).toEqual([lost, live])
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('Antigravity 已缓存转录后补写发送记录，通知前重新读文件头并拒绝旧清单', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-agy-late-'))
  const root = join(home, '.gemini/antigravity-cli')
  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const dir = join(root, 'brain', id, '.system_generated/logs')
  const path = join(dir, 'transcript.jsonl')
  const runtime = join(root, 'log/cli-20200101_200049.log')
  const session = 'antigravity-cli:' + path
  const wake = vi.fn()
  const watchers = new Map<string, TestWatcher>()
  const monitor = new GenerationMonitor(wake, {}, home, (root, change) => {
    const watcher = new TestWatcher(change)
    watchers.set(root, watcher)
    return watcher
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await Promise.all([mkdir(dir, { recursive: true }), mkdir(join(root, 'log'), { recursive: true })])
    await writeFile(path, '{}\n')
    await writeFile(runtime, '启动\n')
    await monitor.windowFiles()
    vi.advanceTimersByTime(250)
    await monitor.windowFiles()
    wake.mockClear()
    // 日志还可能在缓冲中。末问刚写完时先暂缓，旧清单仍能读取转录。
    expect(await monitor.verifyWindowIssue(session, () => true, true)).toBe(false)
    expect(await monitor.readWindow(path, 0, 5)).not.toBeNull()
    await appendFile(runtime, 'I0101 20:00:53.500000 1 session.go:211] Print mode: conversation=' + id + ', sending message\n')
    expect(await monitor.verifyWindowIssue(session, () => true, true)).toBe(false)
    expect(await monitor.readWindow(path, 0, 5)).toBeNull()
    // 已复核的旧通知被撤回；随后另一次新日志事件也会独立唤醒窗口。
    wake.mockClear()
    const next = join('log', 'cli-20200101_200050.log')
    await writeFile(join(root, next), '启动\n')
    watchers.get(await realpath(root))!.change('rename', next)
    vi.advanceTimersByTime(250)
    expect(wake).toHaveBeenCalledOnce()
    const failed = new Set<string>()
    expect(monitor.deferStaleWindowLogs(failed)).toBe(true)
    expect([...failed]).toEqual([session])
    await rm(join(root, next))
    expect((await monitor.windowFiles())[0]?.printDispatchTimes).toEqual([new Date(2020, 0, 1, 20, 0, 53, 500).getTime()])
    expect(await monitor.verifyWindowIssue(session, () => true, true)).toBe(true)
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it('Antigravity 首次列清单不读命令行日志，复查只看前 32 KiB，命中或读满后追加也不再打开', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-agy-head-')))
  const root = join(home, '.gemini/antigravity')
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const dir = join(root, 'brain', id, '.system_generated/logs')
  const log = join(root, 'log')
  const first = join(log, 'cli-20200101_200048.log'), second = join(log, 'cli-20200101_200049.log')
  const marker = 'I0101 20:00:53.123456 1 session.go:4] Print mode: conversation=' + id + ', sending message\n'
  const runtimeReads = () => vi.mocked(open).mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(log + '/')).sort()
  const monitor = new GenerationMonitor(() => {}, {}, home, (_root, change) => new TestWatcher(change))
  try {
    await Promise.all([mkdir(dir, { recursive: true }), mkdir(log, { recursive: true })])
    await writeFile(join(dir, 'transcript.jsonl'), '{}\n')
    await writeFile(first, '启动\n' + marker)
    await writeFile(second, 'x'.repeat(32 * 1024 - 1) + '\n' + marker.replace('53.123456', '54.000000'))
    expect((await monitor.windowFiles()).map(file => file.path)).toEqual([join(dir, 'transcript.jsonl')])
    expect(runtimeReads()).toEqual([])
    const times = [new Date(2020, 0, 1, 20, 0, 53, 123).getTime()]
    expect((await monitor.windowFiles())[0]?.printDispatchTimes).toEqual(times)
    expect(runtimeReads()).toEqual([first, second])
    await Promise.all([appendFile(first, '运行中\n'), appendFile(second, '运行中\n')])
    expect((await monitor.windowFiles())[0]?.printDispatchTimes).toEqual(times)
    expect(runtimeReads()).toEqual([first, second])
    // 整个日志目录暂时不可读时，已列出的转录继续沿用原来的时间。
    await rename(log, log + '-移走')
    expect((await monitor.windowFiles())[0]?.printDispatchTimes).toEqual(times)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('reuses directory entries and metadata for 500 idle sessions and reads only the equal-length rewrite', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-500-'))
  const dir = join(home, '.claude/projects/demo')
  const watchers: TestWatcher[] = []
  const monitor = new GenerationMonitor(() => {}, {}, home, (_root, change) => {
    const watcher = new TestWatcher(change)
    watchers.push(watcher)
    return watcher
  })
  const bridge = {
    files: () => monitor.files(),
    read: vi.fn((path: string, offset: number, max: number) => {
      const file = monitor.discovered.get(path)!
      return readGenerationSlice(file.path, offset, max, [file.root], file)
    }),
    readText: async () => null,
    subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  const sample = async () => {
    vi.mocked(readdir).mockClear()
    vi.mocked(stat).mockClear()
    bridge.read.mockClear()
    await pollMonitor(bridge, cursors, Date.now())
    return { directories: vi.mocked(readdir).mock.calls.length, stats: vi.mocked(stat).mock.calls.length,
      reads: bridge.read.mock.calls.length,
    }
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < 500; i += 10) await Promise.all(Array.from({ length: 10 }, (_, j) => writeFile(join(dir, (i + j) + '.jsonl'), '{}\n')))
    const newest = new Date(Date.now() + 5000)
    for (const name of ['497', '498', '499']) await utimes(join(dir, name + '.jsonl'), newest, newest)
    expect(await sample()).toEqual({ directories: 2, stats: 502, reads: 500 })
    vi.advanceTimersByTime(250)
    expect(await sample()).toEqual({ directories: 2, stats: 502, reads: 0 })
    vi.advanceTimersByTime(1500)
    expect(await sample()).toEqual({ directories: 0, stats: 5, reads: 0 })
    await writeFile(join(dir, '10.jsonl'), '[]\n')
    watchers[0]!.change('change', join('demo', '10.jsonl'))
    expect(await sample()).toEqual({ directories: 0, stats: 6, reads: 1 })
    expect(bridge.read.mock.calls[0]?.slice(0, 2)).toEqual([join(dir, '10.jsonl'), 0])
    // The watcher stays attached but silently drops the next append.
    await appendFile(join(dir, '10.jsonl'), '{}\n')
    vi.advanceTimersByTime(1500)
    expect(await sample()).toEqual({ directories: 0, stats: 6, reads: 1 })
    expect(bridge.read.mock.calls[0]?.slice(0, 2)).toEqual([join(dir, '10.jsonl'), 3])
    expect(await bridge.read.mock.results[0]?.value).toEqual({ data: Buffer.from('{}\n'), bytes: 3, size: 6, version: expect.any(String) })
    vi.advanceTimersByTime(65_000)
    await sample()
    vi.advanceTimersByTime(1500)
    expect(await sample()).toEqual({ directories: 0, stats: 2, reads: 0 })
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
}, 20_000)

it('discovers new nested roots, revokes replaced files and recovers from denied directories and lost watches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-recover-'))
  const clocks = Date.now()
  const watchers: TestWatcher[] = []
  const wake = vi.fn()
  const monitor = new GenerationMonitor(wake, {}, home, (_root, change) => {
    const watcher = new TestWatcher(change)
    watchers.push(watcher)
    return watcher
  })
  const dir = join(home, '.claude/projects/project')
  const path = join(dir, 'one.jsonl')
  try {
    expect(await monitor.files()).toEqual([])
    await mkdir(dir, { recursive: true })
    await writeFile(path, '{}\n')
    const initial = (await monitor.files())[0]!
    const grant = monitor.discovered.get(path)!
    await rename(path, path + '.old')
    await writeFile(path, '[]\n')
    expect(await readGenerationSlice(grant.path, 0, 100, [grant.root], grant)).toBeNull()
    watchers[0]!.change('rename', join('project', 'one.jsonl'))
    const replacement = (await monitor.files())[0]!
    expect(replacement.identity).not.toBe(initial.identity)
    watchers[0]!.emit('error', new Error('watch unavailable'))
    await chmod(dir, 0)
    try {
      expect(await monitor.files()).toEqual([])
      expect(monitor.health?.claude).toBe('error')
    } finally { await chmod(dir, 0o700) }
    // While detached the ordinary poll must see writes without a watch event.
    await writeFile(join(dir, 'two.jsonl'), '{}\n')
    expect(await monitor.files()).toHaveLength(2)
    expect(monitor.health?.claude).toBe('ok')
    expect(watchers[0]?.close).toHaveBeenCalledOnce()
    await monitor.files(new Date(clocks + 10_000))
    expect(watchers).toHaveLength(2)
    const nested = join(dir, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'subagents')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'agent-abc.jsonl'), '{}\n')
    watchers[1]!.change('rename', join('project', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))
    expect(await monitor.files()).toHaveLength(3)
    await vi.waitFor(() => expect(wake).toHaveBeenCalled())
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
  expect(watchers[1]?.close).toHaveBeenCalledOnce()
})

it('coalesces continuous nested writes across the three sources and reconciles missed events', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-events-'))
  const watchers: TestWatcher[] = []
  const wake = vi.fn()
  let visible = true
  const monitor = new GenerationMonitor(wake, {}, home, (_root, change) => {
    const watcher = new TestWatcher(change)
    watchers.push(watcher)
    return watcher
  }, [], () => visible)
  const paths = [
    join(home, '.codex/sessions/2026/12/01/rollout-demo.jsonl'),
    join(home, '.gemini/antigravity/brain/demo/.system_generated/logs/transcript_full.jsonl'),
    join(home, '.claude/projects/demo/session.jsonl'),
  ]
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    for (const path of paths) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, '{}\n') }
    const now = new Date()
    expect(await monitor.files(now)).toHaveLength(3)
    expect(watchers).toHaveLength(3)
    for (let i = 0; i < 12; i++) {
      for (const watcher of watchers) watcher.change('change', null)
      vi.advanceTimersByTime(20)
    }
    expect(wake).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10)
    expect(wake).toHaveBeenCalledTimes(1)
    visible = false
    for (let i = 0; i < 76; i++) {
      watchers[0]!.change('change', null)
      vi.advanceTimersByTime(20)
    }
    expect(wake).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1480)
    expect(wake).toHaveBeenCalledTimes(3)
    await appendFile(paths[2]!, '{}\n')
    expect((await monitor.files(new Date(now.getTime() + 60_000))).find(file => file.path === paths[2])?.size).toBe(6)
    // 写入早于保底唤醒时，合并推送取消保底；写入稍晚时，保底顺带处理待推送的变化。
    for (const delay of [8000, 9500]) {
      wake.mockClear()
      await monitor.windowFiles(now, [], true)
      vi.advanceTimersByTime(delay)
      watchers[0]!.change('change', null)
      vi.advanceTimersByTime(11000 - delay)
      expect(wake).toHaveBeenCalledOnce()
    }
    for (const watcher of watchers) watcher.change('change', null)
    monitor.close()
    vi.advanceTimersByTime(1500)
    expect(wake).toHaveBeenCalledOnce()
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it('keeps inactive Codex history on its minute scan while polling active old sessions after watch failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-old-'))
  const monitor = new GenerationMonitor(() => {}, {}, home, () => { throw new Error('No directory watcher') })
  const now = new Date()
  try {
    const dir = join(home, '.codex/sessions/2020/01/01')
    await mkdir(dir, { recursive: true })
    const active = join(dir, 'rollout-active.jsonl')
    const inactive = join(dir, 'rollout-inactive.jsonl')
    await writeFile(active, '{}\n')
    await writeFile(inactive, '{}\n')
    await utimes(inactive, 100, 100)
    expect((await monitor.files(now)).map(file => file.path)).toEqual([active])
    await appendFile(active, '{}\n')
    await appendFile(inactive, '{}\n')
    vi.mocked(stat).mockClear()
    expect(await monitor.files(new Date(now.getTime() + 1500))).toMatchObject([{ path: active, size: 6 }])
    const checked = vi.mocked(stat).mock.calls.map(([path]) => basename(String(path)))
    expect(checked).toContain(basename(active))
    expect(checked).not.toContain(basename(inactive))
    expect(await monitor.files(new Date(now.getTime() + 60_000))).toHaveLength(2)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('coalesces a fresh directory scan after each recursive watch registration, including recovery', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-watch-registration-'))
  const dir = join(home, '.claude/projects/demo')
  const wake = vi.fn()
  const watchers: TestWatcher[] = []
  const monitor = new GenerationMonitor(wake, {}, home, (_root, change) => {
    const watcher = new TestWatcher(change)
    watchers.push(watcher)
    return watcher
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < 2; i++) {
      expect(await monitor.files()).toHaveLength(i)
      await writeFile(join(dir, i + '.jsonl'), '{}\n')
      vi.advanceTimersByTime(250)
      expect(wake).toHaveBeenCalledTimes(i + 1)
      expect(await monitor.files()).toHaveLength(i + 1)
      watchers[i]!.emit('error', new Error('watch lost'))
      vi.advanceTimersByTime(1500)
    }
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it('rechecks every recently updated pre-existing log on the first regular poll, including equal-size rewrites', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-warm-'))
  const dir = join(home, '.claude/projects/demo')
  const monitor = new GenerationMonitor(vi.fn(), {}, home, (_root, change) => new TestWatcher(change))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    vi.setSystemTime(Date.now() + 120_000)
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < 8; i++) {
      const path = join(dir, i + '.jsonl')
      await writeFile(path, '{}\n')
      await utimes(path, new Date(), new Date())
    }
    await monitor.files()
    vi.advanceTimersByTime(250)
    const before = await monitor.files()
    for (const { path } of before) await writeFile(path, '[]\n')
    vi.advanceTimersByTime(1500)
    const after = await monitor.files()
    expect(before).toHaveLength(8)
    expect(after).toHaveLength(8)
    for (const item of after) {
      expect(item.size).toBe(3)
      const original = before.find(other => item.path === other.path)!
      expect(item.stamp).not.toBe(original.stamp)
      expect(item.identity).not.toBe(original.identity)
    }
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it('rechecks a newly selected cold session even when another window is already polling', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-concurrent-'))
  const path = join(home, '.claude/projects/demo/cold.jsonl')
  const monitor = new GenerationMonitor(vi.fn(), {}, home, (_root, change) => new TestWatcher(change))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, '{}\n')
    await utimes(path, 100, 100)
    await monitor.files()
    vi.advanceTimersByTime(250)
    await monitor.files()
    await appendFile(path, '[]\n')
    const [background, selected] = await Promise.all([monitor.files(), monitor.files(new Date(), ['claude:' + path])])
    expect(background[0]?.size).toBe(3)
    expect(selected[0]?.size).toBe(6)
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it('元数据变化使扫描失效，只有内容改写或缩短才换卡号，旧发现条目保持原代', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-identity-'))
  const dir = join(home, '.claude/projects/demo')
  const path = join(dir, 'demo.jsonl')
  const monitor = new GenerationMonitor(undefined, {}, home)
  const scan = async () => (await monitor.files(new Date(), ['claude:' + path]))[0]!
  try {
    await mkdir(dir, { recursive: true })
    const body = '外'.repeat(100_000) + '甲' + '边'.repeat(100_000)
    await writeFile(path, body)
    const first = await scan()
    const original = monitor.discovered.get(path)!
    for (const change of [() => chmod(path, 0o400), () => chmod(path, 0o600), () => utimes(path, 60, 60)]) {
      await change()
      const metadata = await scan()
      expect.soft(metadata.stamp).not.toBe(first.stamp)
      expect.soft(metadata.identity).toBe(first.identity)
    }
    await writeFile(path, body.replace('甲', '乙'))
    const edited = await scan()
    expect(edited.identity).not.toBe(first.identity)
    await writeFile(path, '{}\n')
    expect((await scan()).identity).not.toBe(edited.identity)
    expect(original.rewrites?.count).toBe(0)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('短读后复核旧内容，纯追加保持原代', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-short-'))
  const dir = join(home, '.claude/projects/demo')
  const path = join(dir, 'demo.jsonl')
  const monitor = new GenerationMonitor(undefined, {}, home)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(path, 'old\n')
    const [before] = await monitor.files()
    const file = monitor.discovered.get(path)!
    const handle = await open(path, 'r')
    vi.spyOn(handle, 'read').mockResolvedValueOnce({ bytesRead: 1, buffer: Buffer.from('o') })
    vi.mocked(open).mockResolvedValueOnce(handle)
    expect(await readGenerationSlice(path, 0, 4, [dir], file)).toBeNull()
    await appendFile(path, 'new\n')
    expect((await monitor.files())[0]?.identity).toBe(before?.identity)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it.each([false, true])('同一 inode 改写后增长会从头读取，此前有过追加 %s', async warm => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-regrowth-'))
  const dir = join(home, '.codex/sessions/2026/12/01')
  const path = join(dir, 'rollout-project.jsonl')
  const header = (cwd: string) => JSON.stringify({ type: 'session_meta', payload: { cwd, id: 'project' } }) + '\n'
  const line = '{"type":"event_msg","payload":{"type":"agent_message","message":"收到"}}\n'
  const monitor = new GenerationMonitor(undefined, {}, home)
  const cursors = new Map<string, LogCursor>()
  const read = vi.fn((path: string, offset: number, max: number) =>
    readGenerationSlice(path, offset, max, [dir], monitor.discovered.get(path)))
  const poll = () => pollMonitor({ files: () => monitor.files(), read, readText: async () => null }, cursors, Date.now())
  try {
    await mkdir(dir, { recursive: true })
    let original = header('/proj/old') + line
    await writeFile(path, original)
    expect((await poll()).sessions[0]?.cwd).toBe('/proj/old')
    const first = monitor.discovered.get(path)!
    expect(first.digest).toHaveLength(32)
    expect(first).not.toHaveProperty('stream')
    if (warm) {
      await appendFile(path, line)
      read.mockClear()
      expect((await poll()).sessions[0]?.cwd).toBe('/proj/old')
      expect(read.mock.calls.map(call => call[1])).toEqual([Buffer.byteLength(original)])
      expect(monitor.discovered.get(path)?.rewrites).toBe(first.rewrites)
      expect(monitor.discovered.get(path)).not.toHaveProperty('stream')
      original += line
    }
    await writeFile(path, original.replace('/proj/old', '/proj/new'))
    await appendFile(path, line)
    read.mockClear()
    expect((await poll()).sessions[0]?.cwd).toBe('/proj/new')
    expect(read.mock.calls[0]?.[1]).toBe(0)
    expect(monitor.discovered.get(path)).toMatchObject({ ino: first.ino, cursorRevision: 1, rewrites: { count: 0 } })
    await monitor.files(new Date(Date.now() + 60_001))
    expect(monitor.discovered.get(path)).not.toHaveProperty('stream')
    expect(monitor.discovered.get(path)?.digest).toHaveLength(32)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('128 份 1 MiB 日志并发核验，先核实选中和近期文件，触碰末批旧日志卡号稳定', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-batches-')))
  const dir = join(home, '.claude/projects/demo')
  const monitor = new GenerationMonitor(vi.fn(), {}, home, (_root, change) => new TestWatcher(change))
  const paths = Array.from({ length: 128 }, (_, i) => join(dir, i + '.jsonl'))
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  try {
    await mkdir(dir, { recursive: true })
    await Promise.all(paths.map(async (path, i) => {
      await writeFile(path, '')
      await truncate(path, 1024 * 1024)
      await utimes(path, 100 + i, 100 + i)
    }))
    let peak = 0, running = 0
    const opened: string[] = []
    vi.mocked(open).mockImplementation(async (...args) => {
      opened.push(String(args[0]))
      peak = Math.max(peak, ++running)
      try { return await fs.open(...args) } finally { running-- }
    })
    const selected = paths[1]!
    const first = await monitor.files(new Date(), ['claude:' + selected])
    expect(peak).toBeGreaterThanOrEqual(8)
    expect(peak).toBeLessThanOrEqual(16)
    expect(opened.slice(0, 12).sort()).toEqual([selected, ...paths.slice(-11)].sort())
    expect(first.map(file => file.path).sort()).toEqual(paths.slice().sort())
    expect(monitor.unreadableLogs).toHaveLength(0)
    const cold = paths[0]!
    await utimes(cold, 1000, 1000)
    const second = await monitor.files(new Date(), ['claude:' + cold])
    expect(second).toHaveLength(128)
    expect(second.find(file => file.path === cold)?.identity).toBe(first.find(file => file.path === cold)?.identity)
    expect(monitor.discovered.get(cold)).not.toHaveProperty('stream')
  } finally {
    vi.mocked(open).mockImplementation(fs.open)
    monitor.close()
    await rm(home, { recursive: true, force: true })
  }
})

it('增删目录只撤销对应授权和监听，进行中的扫描不能恢复已删除的目录', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-update-roots-')))
  const roots = [join(home, '.codex'), join(home, 'one'), join(home, 'two')]
  const paths = roots.map(root => join(root, 'sessions/2026/12/01/rollout-test.jsonl'))
  const watchers = new Map<string, TestWatcher>()
  for (const path of paths) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, '{}\n') }
  const one = pinCodexHome(roots[1]!), two = pinCodexHome(roots[2]!)
  const monitor = new GenerationMonitor(vi.fn(), {}, home, (root, change) => {
    const watcher = new TestWatcher(change)
    watchers.set(root, watcher)
    return watcher
  }, [one])
  try {
    expect(await monitor.files()).toHaveLength(2)
    const retained = monitor.discovered.get(paths[0]!)!
    const pending = monitor.files()
    monitor.setExtraHomes([two])
    expect(watchers.get(one.sessions)?.close).toHaveBeenCalledOnce()
    expect(monitor.discovered.has(paths[1]!)).toBe(false)
    expect((await pending).map(file => file.path).sort()).toEqual([paths[0], paths[2]].sort())
    expect(monitor.discovered.get(paths[0]!)).toBe(retained)
    expect(watchers.get(join(roots[0]!, 'sessions'))?.close).not.toHaveBeenCalled()
    expect(watchers.has(two.sessions)).toBe(true)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('轮询与读取异步核验目录身份，配置仅在文件版本变化后重读', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-config-cache-')))
  const config = join(home, '.codex/config.toml')
  const root = join(home, 'extra')
  const dir = join(root, 'sessions/2026/12/01')
  const path = join(dir, 'rollout-extra.jsonl')
  await mkdir(join(config, '..'))
  await mkdir(dir, { recursive: true })
  await writeFile(config, '# old')
  await writeFile(path, '{}\n')
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [pinCodexHome(root)])
  try {
    vi.mocked(realpathSync).mockClear()
    vi.mocked(statSync).mockClear()
    vi.mocked(readFile).mockClear()
    for (let i = 0; i < 2; i++) {
      expect(await monitor.files()).toHaveLength(1)
      const file = monitor.discovered.get(path)!
      expect(utf8(await readGenerationSlice(file.path, 0, 3, [file.root], file))).toBe('{}\n')
    }
    expect(vi.mocked(readFile).mock.calls.filter(call => call[0] === config)).toHaveLength(1)
    const primary = join(home, 'configured')
    const configured = join(primary, 'sessions/2026/12/01/rollout-new.jsonl')
    await mkdir(join(configured, '..'), { recursive: true })
    await writeFile(configured, '{}\n')
    await writeFile(config + '.new', 'CODEX_HOME = "' + primary + '"\n')
    await rename(config + '.new', config)
    expect(await monitor.files()).toHaveLength(2)
    expect(vi.mocked(readFile).mock.calls.filter(call => call[0] === config)).toHaveLength(2)
    expect(realpathSync).not.toHaveBeenCalled()
    expect(statSync).not.toHaveBeenCalled()
    const file = monitor.discovered.get(path)!
    await rename(root, root + '-old')
    await symlink(root + '-old', root)
    expect(await readGenerationSlice(file.path, 0, 3, [file.root], file)).toBeNull()
    expect((await monitor.files()).map(log => log.path)).toEqual([configured])
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it.each([true, false])('中段改写并增长当轮核实，分钟边界继续写入 %s 时原位置卡号均稳定', async writing => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-stream-digest-')))
  const dir = join(home, '.claude/projects/demo')
  const path = join(dir, 'large.jsonl')
  const monitor = new GenerationMonitor(undefined, {}, home)
  const now = Date.now()
  const scan = async (elapsed: number) => (await monitor.files(new Date(now + elapsed)))[0]!
  try {
    await mkdir(dir, { recursive: true })
    const old = 'a'.repeat(128 * 1024) + '旧' + 'b'.repeat(128 * 1024)
    await writeFile(path, old)
    const initial = await scan(0)
    await appendFile(path, '一')
    expect((await scan(1000)).identity).toBe(initial.identity)
    await appendFile(path, '二')
    expect((await scan(2000)).identity).toBe(initial.identity)
    const edited = old.replace('旧', '新') + '一二三'
    await writeFile(path, edited)
    expect(await scan(3000)).toMatchObject({ identity: initial.identity, cursorRevision: 1 })
    if (writing) await appendFile(path, '四')
    expect(await scan(61_001)).toMatchObject({ identity: initial.identity, cursorRevision: 1 })
    expect(monitor.discovered.get(path)?.digest).toEqual(createHash('sha256').update(edited + (writing ? '四' : '')).digest())
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('24 份较新的不可读日志会退避，首次就能发布较旧的可读会话', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-denied-')))
  const dir = join(home, '.claude/projects/demo')
  const monitor = new GenerationMonitor(undefined, {}, home)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  try {
    await mkdir(dir, { recursive: true })
    const good = join(dir, 'good.jsonl')
    await writeFile(good, '{}\n')
    await utimes(good, 100, 100)
    const denied = Array.from({ length: 24 }, (_, i) => join(dir, i + '.jsonl'))
    await Promise.all(denied.map(path => writeFile(path, '{}\n')))
    let attempts = 0
    vi.mocked(open).mockImplementation(async (...args) => {
      if (denied.includes(String(args[0]))) {
        attempts++
        throw Object.assign(new Error('无读取权限'), { code: 'EACCES' })
      }
      return fs.open(...args)
    })
    const now = Date.now()
    for (const elapsed of [0, 10, 50, 100, 1000]) {
      expect((await monitor.files(new Date(now + elapsed))).map(log => log.path)).toEqual([good])
      expect(attempts).toBe(24)
      expect(monitor.failedInspections.size).toBe(24)
    }
    vi.mocked(open).mockImplementation(fs.open)
    expect(await monitor.files(new Date(now + 1500))).toHaveLength(25)
    expect(monitor.failedInspections.size).toBe(0)
  } finally { vi.mocked(open).mockImplementation(fs.open); monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('配置原地等长改写并恢复 mtime 或撤销读取权限后，旧目录不能继续提供日志', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-config-version-')))
  const roots = [join(home, 'one'), join(home, 'two')]
  const files = roots.map(root => join(root, 'sessions/2026/12/01/rollout-demo.jsonl'))
  const config = join(home, '.codex/config.toml')
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [])
  const switchHome = async (root: string) => {
    await writeFile(config, 'CODEX_HOME = "' + root + '"\n')
    await utimes(config, 1700000000, 1700000000)
  }
  try {
    await mkdir(join(config, '..'))
    for (const path of files) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, '{}\n') }
    await switchHome(roots[0]!)
    const first = await stat(config, { bigint: true })
    expect((await monitor.files()).map(log => log.path)).toEqual([files[0]])
    await switchHome(roots[1]!)
    const second = await stat(config, { bigint: true })
    expect([second.ino, second.size, second.mtimeNs]).toEqual([first.ino, first.size, first.mtimeNs])
    await appendFile(files[0]!, '{}\n')
    expect((await monitor.files()).map(log => log.path)).toEqual([files[1]])
    expect(monitor.discovered.has(files[0]!)).toBe(false)
    await chmod(config, 0)
    expect(await monitor.files()).toHaveLength(0)
    expect(monitor.health?.codex).toBe('error')
    await chmod(config, 0o600)
    expect((await monitor.files()).map(log => log.path)).toEqual([files[1]])
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('摘要读取期间首部改写并继续增长，不发布混合版本，下次从头核实', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-digest-race-')))
  const path = join(home, '.claude/projects/demo/race.jsonl')
  const monitor = new GenerationMonitor(undefined, {}, home)
  try {
    await mkdir(join(path, '..'), { recursive: true })
    const body = 'a'.repeat(300_000)
    await writeFile(path, body)
    const [original] = await monitor.files()
    await appendFile(path, '1')
    await monitor.files()
    await appendFile(path, '2')
    const handle = await open(path, 'r')
    const read = handle.read.bind(handle)
    vi.spyOn(handle, 'read').mockImplementationOnce(async (...args) => {
      const result = await read(...args)
      await writeFile(path, 'b' + body.slice(1) + '123')
      return result
    })
    vi.mocked(open).mockResolvedValueOnce(handle)
    expect(await monitor.files()).toEqual([])
    expect(await monitor.files()).toMatchObject([{ identity: original!.identity, cursorRevision: 1 }])
    expect(monitor.discovered.get(path)?.digest).toEqual(createHash('sha256').update(await readFile(path)).digest())
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('读取摘要期间每块都在追加时，核实并发布清单边界内的快照', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-busy-')))
  const path = join(home, '.claude/projects/demo/busy.jsonl')
  const monitor = new GenerationMonitor(undefined, {}, home)
  try {
    await mkdir(join(path, '..'), { recursive: true })
    const body = 'a'.repeat(400_000)
    await writeFile(path, body)
    const handle = await open(path, 'r')
    const read = handle.read.bind(handle)
    vi.spyOn(handle, 'read').mockImplementation(async (...args) => {
      const result = await read(...args)
      await appendFile(path, 'x')
      return result
    })
    vi.mocked(open).mockResolvedValueOnce(handle)
    expect(await monitor.files()).toMatchObject([{ size: body.length }])
    expect(monitor.discovered.get(path)?.digest).toEqual(createHash('sha256').update(body).digest())
    expect((await monitor.files())[0]!.size).toBeGreaterThan(body.length)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

async function grantedFixture(count = 1) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-grant-review-')))
  const root = join(home, 'extra')
  const dir = join(root, 'sessions/2026/12/01')
  await mkdir(dir, { recursive: true })
  const paths = Array.from({ length: count }, (_, i) => join(dir, 'rollout-' + i + '.jsonl'))
  for (const path of paths) await writeFile(path, '{}\n')
  return { home, root, dir, grant: pinCodexHome(root), paths }
}

it('补写卷标识后，正在运行的监控立即作废未绑定卷的旧读取许可', async () => {
  const { home, grant, paths: [path] } = await grantedFixture()
  const { volume, ...old } = grant
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [old])
  try {
    await monitor.windowFiles()
    expect(utf8(await monitor.readWindow(path!, 0, 3))).toBe('{}\n')
    monitor.setExtraHomes([{ ...old, volume: volume ?? '原卷' }])
    expect(monitor.discovered.has(path!)).toBe(false)
    expect(await monitor.readWindow(path!, 0, 3)).toBeNull()
    if (volume) expect((await monitor.windowFiles()).map(file => file.path)).toContain(path)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('工作流派出的子 Agent 日志也列进项目用量，同目录的流水记录不算', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-workflow-')))
  const session = join(home, '.claude/projects/demo/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  await mkdir(join(session, 'subagents/workflows/wf_1'), { recursive: true })
  const paths = [session + '.jsonl', join(session, 'subagents/agent-a1.jsonl'), join(session, 'subagents/workflows/wf_1/agent-b2.jsonl')]
  for (const path of [...paths, join(session, 'subagents/workflows/wf_1/journal.jsonl')]) await writeFile(path, '{}\n')
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [])
  try {
    const { logs, incomplete } = await monitor.usageLogs(['claude'])
    expect(logs.map(log => log.path).sort()).toEqual(paths.sort())
    expect(incomplete).toBe(false)
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('额外目录授权失效时项目用量说明没算全，续跑清单照常给出其余目录', async () => {
  const { home, grant, paths } = await grantedFixture()
  const day = join(home, '.codex/sessions/2026/12/01'), main = join(day, 'rollout-main.jsonl')
  await mkdir(day, { recursive: true })
  await writeFile(main, '{}\n')
  const read = async (item: typeof grant) => {
    const monitor = new GenerationMonitor(undefined, {}, home, undefined, [item])
    try {
      const { logs, incomplete } = await monitor.usageLogs(['codex'])
      return { paths: logs.map(log => log.path).sort(), incomplete, catalog: (await monitor.resumeCatalog('codex'))?.has(main) }
    } finally { monitor.close() }
  }
  try {
    expect(await read(grant)).toEqual({ paths: [main, ...paths].sort(), incomplete: false, catalog: true })
    expect(await read({ ...grant, identity: '换过的目录' })).toEqual({ paths: [main], incomplete: true, catalog: true })
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('额外目录断开和接回都通知一次界面，设置里的「需要重新选择」跟着变', async () => {
  const { home, grant } = await grantedFixture(), away = grant.path + '-拔掉了'
  const changes: (readonly string[] | undefined)[] = []
  const monitor = new GenerationMonitor(revoked => { if (revoked) changes.push(revoked) }, {}, home, undefined, [grant])
  const scan = async () => { monitor.invalidateWindow(); await monitor.files() }
  try {
    await scan()
    expect(changes).toEqual([])
    await rename(grant.path, away)
    await scan(); await scan()
    expect(changes).toEqual([[]])
    await rename(away, grant.path)
    await scan(); await scan()
    expect(changes).toEqual([[], []])
    // 原位置换成了别的目录，授权对不上，也一样。
    await rename(grant.path, away)
    await mkdir(join(grant.path, 'sessions'), { recursive: true })
    await scan(); await scan()
    expect(changes.slice(2)).toEqual([[grant.path]])
    await rm(grant.path, { recursive: true })
    await rename(away, grant.path)
    await scan(); await scan()
    expect(changes.slice(3)).toEqual([[]])
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

describe.each(['发现', '续跑清单'])('%s 遇到授权撤销', operation => {
  it.each(['解析目录', '遍历目录', '检查首批文件'])('%s 返回后不会再向已撤销目录发起访问', async stage => {
    const { home, root, grant } = await grantedFixture(25)
    const second = join(home, 'second')
    await mkdir(join(second, 'sessions'), { recursive: true })
    const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant, pinCodexHome(second)])
    const callsAfter: string[] = []
    let revoked = false
    const track = (name: string) => { if (revoked) callsAfter.push(name) }
    const revoke = (here: string) => {
      if (here === stage && !revoked) { monitor.setExtraHomes([]); revoked = true }
    }
    const match = grants.matchesCodexHome, list = tree.listCodexDirectory, openLog = tree.openCodexLog
    const matchSpy = vi.spyOn(grants, 'matchesCodexHome').mockImplementation(async (...args) => {
      track('目录核验 ' + args[0].path)
      const result = await match(...args)
      revoke('解析目录')
      return result
    })
    const listSpy = vi.spyOn(tree, 'listCodexDirectory').mockImplementation(async (...args) => {
      track('列目录 ' + args[1])
      const result = await list(...args)
      revoke('遍历目录')
      return result
    })
    const openSpy = vi.spyOn(tree, 'openCodexLog').mockImplementation(async (...args) => {
      track('打开 ' + args[1])
      const handle = await openLog(...args)
      revoke('检查首批文件')
      const stat = handle.stat
      handle.stat = () => { track('检查文件 ' + args[1]); return stat() }
      return handle
    })
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(stat).mockImplementation((...args) => {
      if (String(args[0]).startsWith(root) || String(args[0]).startsWith(second)) track('检查目录 ' + args[0])
      return fs.stat(...args)
    })
    try {
      if (operation === '发现') expect(await monitor.files()).toEqual([])
      else expect(await monitor.resumeCatalog('codex')).toBeUndefined()
      expect(revoked).toBe(true)
      expect(callsAfter).toEqual([])
      expect(monitor.discovered.size).toBe(0)
    } finally {
      monitor.close(); matchSpy.mockRestore(); listSpy.mockRestore(); openSpy.mockRestore()
      vi.mocked(stat).mockImplementation(fs.stat)
      await rm(home, { recursive: true, force: true })
    }
  })
})

it.each(['发现摘要', '窗口分片复核', '窗口分片直读'])('%s 在第一个 256 KiB 块撤权后立即停止，已打开的文件仍会关闭', async operation => {
  const { home, grant, paths: [path] } = await grantedFixture()
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant])
  const reads: number[] = []
  let closes = 0
  try {
    const body = 'x'.repeat(256 * 1024 - 1) + '跨块' + 'y'.repeat(2 * 256 * 1024)
    await writeFile(path!, body)
    if (operation !== '发现摘要') {
      expect(await monitor.windowFiles()).toHaveLength(1)
      expect(utf8(await monitor.readWindow(path!, 0, Buffer.byteLength(body)))).toBe(body)
      if (operation === '窗口分片复核') await appendFile(path!, 'x')
    }
    const openLog = tree.openCodexLog
    const spy = vi.spyOn(tree, 'openCodexLog').mockImplementation(async (...args) => {
      const handle = await openLog(...args)
      const read = handle.read, close = handle.close
      handle.read = async (...args) => {
        const result = await read(...args)
        reads.push(args[2])
        if (reads.length === 1) monitor.setExtraHomes([])
        return result
      }
      handle.close = async () => { closes++; await close() }
      return handle
    })
    try {
      if (operation !== '发现摘要') expect(await monitor.readWindow(path!, 7, Buffer.byteLength(body))).toBeNull()
      else expect(await monitor.files()).toEqual([])
      expect(reads).toEqual([256 * 1024])
      expect(closes).toBe(spy.mock.calls.length)
      const opened = spy.mock.calls.length
      monitor.setExtraHomes([grant])
      expect(await monitor.readWindow(path!, 0, 1)).toBeNull()
      expect(spy).toHaveBeenCalledTimes(opened)
    } finally { spy.mockRestore() }
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it.each(['EACCES', 'EPERM'])('额外目录中单个文件 %s 时保留目录快照和失败标记，退避结束恢复可读', async code => {
  const { home, dir, grant, paths: [bad, good] } = await grantedFixture(2)
  const now = new Date()
  let watcher!: TestWatcher
  const monitor = new GenerationMonitor(vi.fn(), {}, home, (_root, change) => watcher = new TestWatcher(change), [grant])
  const openLog = tree.openCodexLog
  let denied = true
  const spy = vi.spyOn(tree, 'openCodexLog').mockImplementation(async (...args) => {
    if (args[1].endsWith('/' + basename(bad!)) && denied) throw Object.assign(new Error('暂时不可读'), { code })
    return openLog(...args)
  })
  const attempts = () => spy.mock.calls.filter(([, path]) => path.endsWith('/' + basename(bad!))).length
  const scan = (elapsed: number) => monitor.files(new Date(+now + elapsed), ['codex:' + bad])
  try {
    expect((await scan(0)).map(log => log.path)).toEqual([good])
    const retained = monitor.discovered.get(good!)
    const added = join(dir, 'rollout-added.jsonl')
    await writeFile(added, '{}\n')
    watcher.change('rename', added.slice(grant.sessions.length + 1))
    for (const elapsed of [50, 500, 1499]) {
      expect((await scan(elapsed)).map(log => log.path).sort()).toEqual([added, good].sort())
      expect(monitor.failedInspections).toEqual(new Set(['codex:' + bad]))
      expect(attempts()).toBe(1)
      expect(monitor.discovered.get(good!)).toBe(retained)
    }
    denied = false
    expect(await scan(1500)).toHaveLength(3)
    expect(attempts()).toBe(3)
    expect(monitor.failedInspections.size).toBe(0)
  } finally { monitor.close(); spy.mockRestore(); await rm(home, { recursive: true, force: true }) }
})

it('窗口分片已经读取但尚未交付时再核对游标版本，关闭后收回整个清单', async () => {
  const { home, grant, paths: [path] } = await grantedFixture()
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant])
  try {
    await monitor.windowFiles()
    const openLog = tree.openCodexLog
    const spy = vi.spyOn(tree, 'openCodexLog').mockImplementationOnce(async (...args) => {
      const handle = await openLog(...args)
      const close = handle.close
      handle.close = async () => {
        await close()
        const current = monitor.discovered.get(path!)!
        monitor.discovered.set(path!, { ...current, cursorRevision: 1 })
      }
      return handle
    })
    try {
      expect(await monitor.readWindow(path!, 0, 3)).toBeNull()
      expect(await monitor.readWindow(path!, 0, 3)).toBeNull()
      expect(spy).toHaveBeenCalledTimes(1)
      await monitor.windowFiles()
      expect(utf8(await monitor.readWindow(path!, 0, 3))).toBe('{}\n')
      monitor.close()
      expect(await monitor.readWindow(path!, 0, 3)).toBeNull()
    } finally { spy.mockRestore() }
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('授权变更打断保留目录的在途枚举后，重试能继续枚举该目录', async () => {
  const { home, grant, paths } = await grantedFixture()
  const monitor = new GenerationMonitor(vi.fn(), {}, home, (_root, change) => new TestWatcher(change), [grant])
  const second = join(home, 'second')
  await mkdir(join(second, 'sessions'), { recursive: true })
  const added = pinCodexHome(second)
  const list = tree.listCodexDirectory
  const spy = vi.spyOn(tree, 'listCodexDirectory').mockImplementationOnce(async (...args) => {
    monitor.setExtraHomes([grant, added])
    return list(...args)
  })
  try {
    expect((await monitor.windowFiles()).map(log => log.path)).toEqual(paths)
    expect(await monitor.readWindow(paths[0]!, 0, 3)).toMatchObject({ data: Buffer.from('{}\n') })
  } finally { monitor.close(); spy.mockRestore(); await rm(home, { recursive: true, force: true }) }
})

it('保留同一授权时窗口仍可读取旧清单，撤销再授权时旧窗口和续跑清单均失效', async () => {
  const { home, grant, paths: [path] } = await grantedFixture()
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant])
  try {
    await monitor.windowFiles()
    monitor.setExtraHomes([{ ...grant }])
    await appendFile(path!, '第二行\n')
    await monitor.files()
    expect(utf8(await monitor.readWindow(path!, 0, 64))).toBe('{}\n')
    const old = (await monitor.resumeCatalog('codex'))!.get(path!)!
    monitor.setExtraHomes([])
    monitor.setExtraHomes([grant])
    await monitor.files()
    const spy = vi.spyOn(tree, 'openCodexLog')
    try {
      expect(await monitor.readWindow(path!, 0, 64)).toBeNull()
      expect(await readGenerationSlice(old.path, 0, 64, [old.root], old)).toBeNull()
      expect(spy).not.toHaveBeenCalled()
      await monitor.windowFiles()
      expect(utf8(await monitor.readWindow(path!, 0, 64))).toBe('{}\n第二行\n')
    } finally { spy.mockRestore() }
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it.each(['首块', '前缀复核首块', '交付'])('托盘跳回复核在%s撤销额外目录，立即结束本次读取', async stage => {
  const { home, grant, paths: [path] } = await grantedFixture()
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant])
  const openLog = tree.openCodexLog
  const run = vi.fn(), openExternal = vi.fn()
  const jump = sessionOpener({ lookup: () => monitor.discovered.get(path!), codexCatalog: async () => undefined,
    processes: async () => null, run, openExternal })
  try {
    await writeFile(path!, '{}'.padEnd(512 * 1024) + '\n{}\n')
    await monitor.files()
    const offsets: number[] = []
    const spy = vi.spyOn(tree, 'openCodexLog').mockImplementation(async (...args) => {
      const handle = await openLog(...args)
      const read = handle.read, close = handle.close
      let fullRead = false
      handle.read = async (...args) => {
        const result = await read(...args)
        if (args[2] === 1 && !fullRead) return result
        fullRead = true
        offsets.push(args[3])
        if (stage === '首块' || (stage === '前缀复核首块' && args[3] === 0 && offsets.length > 1)) monitor.setExtraHomes([])
        else if (stage === '前缀复核首块' && offsets.length === 1) await appendFile(path!, '{}\n')
        return result
      }
      handle.close = async () => { await close(); if (stage === '交付' && fullRead) monitor.setExtraHomes([]) }
      return handle
    })
    try {
      const result = await jump('codex:' + path, 'approval:q')
      expect(offsets).toEqual(stage === '首块' ? [0] : stage === '前缀复核首块' ? [0, 512 * 1024, 0] : [0, 512 * 1024])
      expect(result).toEqual({ ok: false, reason: 'missing-session' })
      expect(run).not.toHaveBeenCalled()
      expect(openExternal).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  } finally { monitor.close(); await rm(home, { recursive: true, force: true }) }
})

it('首份清单包含全部可读日志，首次额度报告按记录时间选中冷文件的新样本', async () => {
  const { home, grant, paths } = await grantedFixture(80)
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const now = Date.parse('2026-12-01T12:00:00')
  const quota = (at: number, used: number) => JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(),
    payload: { type: 'token_count', rate_limits: { primary: { used_percent: used, window_minutes: 300 } } } }) + '\n'
  try {
    await writeFile(paths[0]!, quota(now - 1000, 15))
    await utimes(paths[0]!, 100, 100)
    await writeFile(paths.at(-1)!, quota(now - 10_000, 99))
    const first = await monitor.windowFiles(new Date(now), ['codex:' + paths[1]])
    expect(first.map(log => log.path).sort()).toEqual([...paths].sort())
    for (const file of monitor.discovered.values()) {
      expect(file.initialRecords?.original.size).toBe(1)
      expect(file.initialRecords?.cards.keys).toBeUndefined()
    }
    const snapshot = await pollMonitor({ files: async () => first, read: (...args) => monitor.readWindow(...args),
      readText: async () => null }, new Map(), now)
    expect(snapshot.usage?.codex?.quotas).toMatchObject([{ usedPercent: 15, observedAt: now - 1000 }])
    const alerts = usageAlertReport(usageStatus(snapshot.usage, now), [{ agent: 'codex', slots: quotaSlots(snapshot.usage?.codex, now) }])
    expect(alerts).toEqual([])
    monitor.releaseInitialRecords(() => false)
    const open = vi.spyOn(tree, 'openCodexLog')
    try {
      await vi.advanceTimersByTimeAsync(1500)
      expect(open).not.toHaveBeenCalled()
    } finally { open.mockRestore() }
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it('后台补算卡片时窗口仍能读取全部日志，撤权后关闭描述符并丢弃在途结果', async () => {
  const { home, grant, paths } = await grantedFixture()
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>()
  const openLog = tree.openCodexLog
  const spy = vi.spyOn(tree, 'openCodexLog')
  try {
    expect(await monitor.windowFiles()).toHaveLength(paths.length)
    const cards = monitor.discovered.get(paths[0]!)!.initialRecords!.cards
    spy.mockImplementationOnce(async (...args) => {
      const handle = await openLog(...args)
      const read = handle.read, close = handle.close
      handle.read = async (...range) => {
        entered.resolve()
        await resume.promise
        return read(...range)
      }
      handle.close = async () => { await close(); closed.resolve() }
      return handle
    })
    await entered.promise
    expect(await monitor.readWindow(paths[0]!, 0, 3)).toMatchObject({ data: Buffer.from('{}\n') })
    monitor.setExtraHomes([])
    resume.resolve()
    await closed.promise
    await cards.reading
    expect(cards.keys).toBeUndefined()
    expect(await monitor.windowFiles()).toEqual([])
  } finally { resume.resolve(); monitor.close(); spy.mockRestore(); await rm(home, { recursive: true, force: true }) }
})

it('首扫核对摘要时撤权，立即关闭描述符并丢弃在途结果', async () => {
  const { home, grant, paths } = await grantedFixture()
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [grant], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>()
  const openLog = tree.openCodexLog
  const spy = vi.spyOn(tree, 'openCodexLog')
  try {
    spy.mockImplementation(async (...args) => {
      const handle = await openLog(...args)
      const read = handle.read, close = handle.close
      handle.read = async (...range) => {
        entered.resolve()
        await resume.promise
        return read(...range)
      }
      handle.close = async () => { await close(); closed.resolve() }
      return handle
    })
    const listing = monitor.windowFiles()
    await entered.promise
    expect(await monitor.readWindow(paths[0]!, 0, 3)).toBeNull()
    monitor.setExtraHomes([])
    resume.resolve()
    await closed.promise
    expect(await listing).toEqual([])
    expect(monitor.discovered.size).toBe(0)
  } finally { resume.resolve(); monitor.close(); spy.mockRestore(); await rm(home, { recursive: true, force: true }) }
})

it('首扫读完时发生等长改写，丢弃尚未通过版本校验的行摘要', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-cards-race-')))
  const path = join(home, '.claude/projects/demo/a.jsonl')
  const at = Date.now()
  const row = (question: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question }] } },
  ] } }) + '\n'
  const change = vi.fn()
  const monitor = new GenerationMonitor(change, {}, home, () => { throw new Error('测试使用轮询') }, undefined, undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, row('旧题'))
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await fs.open(...args)
      const read = handle.read.bind(handle)
      let reads = 0
      handle.read = async (...range: Parameters<typeof read>) => {
        const result = await read(...range)
        if (++reads === 1) await writeFile(path, row('新题'))
        return result
      }
      return handle
    })
    expect(await monitor.windowFiles()).toEqual([])
    expect(monitor.discovered.has(path)).toBe(false)
    expect(change).not.toHaveBeenCalled()
    expect(await monitor.windowFiles()).toHaveLength(1)
    expect(monitor.discovered.get(path)?.initialRecords?.cards.keys).toBeUndefined()
    expect(monitor.initialRecordChanged('claude:' + path, 0, '')).toBe(false)
  } finally { monitor.close(); vi.useRealTimers(); await rm(home, { recursive: true, force: true }) }
})

it.each(['同一版本', '版本变化'])('首次读错后每分钟最多重试一次，%s时恢复', async mode => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-cards-error-')))
  const path = join(home, '.claude/projects/demo/a.jsonl')
  const monitor = new GenerationMonitor(undefined, {}, home, undefined, [], undefined, {
    needsBaseline: () => true, awaitingBaseline: () => true, observeLogs() {}, observeFailed() {},
  })
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, '{}\n')
    let attempts = 0
    vi.mocked(open).mockImplementation(async (...args) => {
      if (args[0] === path) {
        attempts++
        throw new Error('模拟日志读取失败')
      }
      return fs.open(...args)
    })
    for (let i = 0; i < 5; i++) {
      expect(await monitor.windowFiles()).toEqual([])
      await vi.advanceTimersByTimeAsync(1500)
    }
    await vi.advanceTimersByTimeAsync(59_999 - 7500)
    expect(await monitor.windowFiles()).toEqual([])
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await monitor.windowFiles()).toEqual([])
    expect(await monitor.windowFiles()).toEqual([])
    expect(attempts).toBe(2)
    vi.mocked(open).mockImplementation(fs.open)
    if (mode === '版本变化') await appendFile(path, '{}\n')
    else await vi.advanceTimersByTimeAsync(60_000)
    expect(await monitor.windowFiles()).toHaveLength(1)
  } finally {
    vi.mocked(open).mockImplementation(fs.open)
    monitor.close()
    vi.useRealTimers()
    await rm(home, { recursive: true, force: true })
  }
})
