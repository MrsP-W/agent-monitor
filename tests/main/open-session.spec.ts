import { appendFile, utimes, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatSessions, CodexHeaderIndex, readChatLog } from '../../src/main/chat-sessions.ts'
import { sessionOpener } from '../../src/main/open-session.ts'
import { GenerationMonitor, type GrantedGenerationLog } from '../../src/main/generation-monitor.ts'
import type { GenerationProcesses } from '../../src/shared/generation-process.ts'
import { selectCodexHome, standaloneFixture } from './monitor-standalone-fixture.ts'
import { nextStep } from '../fixtures/claude-next-step.ts'
import { nativePoints } from '../../src/renderer/workbench/monitor/stuck.ts'
import { pollMonitor } from '../../src/renderer/workbench/monitor/poll.ts'
import { MONITOR_READ_MAX } from '../../src/renderer/workbench/monitor/model.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open) }
})

const cli = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const local = 'local_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
let home: string
beforeEach(async () => { home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-jump-'))) })
afterEach(async () => { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
async function json(path: string, row: object) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(row) + '\n')
}

async function scanFile(path: string) {
  const st = await stat(path, { bigint: true })
  return { dev: st.dev, ino: st.ino, size: Number(st.size), mtimeNs: st.mtimeNs,
    stamp: [st.size, st.mtimeNs, st.ctimeNs, st.mode].join(':') }
}

async function host(product: GrantedGenerationLog['product'], name = cli, thread = cli,
  configRoot = product === 'codex' ? join(home, '.codex') : home) {
  const path = join(configRoot, 'logs', name + '.jsonl')
  await json(path, { type: 'session_meta', payload: { id: thread } })
  const id = product + ':' + path
  const file = { product, path, configRoot, root: dirname(path), ...await scanFile(path), historical: false, created: 0, mtime: 0 }
  const groups: GenerationProcesses = { claude: [], codex: [], antigravity: [] }
  const run = vi.fn(async (_command: string, _args: string[]) => ({ stdout: '' }))
  const external = vi.fn(async (_url: string) => {})
  const files = new Map([[path, file]])
  const codexCatalog = vi.fn(async () => {
    for (const [path, log] of files) files.set(path, { ...log, ...await scanFile(path) })
    return files
  })
  const sessionHost = { home, run, codexCatalog, processes: async () => groups, openExternal: external, lookup: (key: string) => key === id ? files.get(path) : undefined }
  return { id, sessionHost, open: sessionOpener(sessionHost), run, groups, external, path, files, codexCatalog }
}

it.each(['desktop', 'pid'])('validates Claude desktop mapping from %s', async source => {
  const h = await host('claude')
  const desktop = source === 'desktop'
  const path = desktop ? join(home, 'Library/Application Support/Claude/claude-code-sessions/account/org', local + '.json')
    : join(home, '.claude/sessions/123.json')
  const mapping = (id: string) => desktop ? { cliSessionId: cli, sessionId: id } : { sessionId: cli, hostSessionId: id }
  await json(path, mapping(local + '&bad=1'))
  expect((await h.open(h.id)).ok).toBe(false)
  expect(h.external).not.toHaveBeenCalled()
  await json(path, mapping(local))
  await appendFile(h.path, JSON.stringify({ type: 'assistant', timestamp: Date.now(), message: { content: [
    { type: 'tool_use', name: 'ExitPlanMode', id: 'tool' },
  ] } }) + '\n')
  const file = h.files.get(h.path)!
  const offset = Buffer.byteLength(JSON.stringify({ type: 'session_meta', payload: { id: cli } })) + 1
  expect(await h.open(h.id, `approval:${file.dev}:${file.ino}:0:plan:byte:${offset}:0`)).toEqual({ ok: true })
  expect(h.external).toHaveBeenCalledExactlyOnceWith('claude://code/continue?session=' + local)
})

it('Claude 下一步收到工具回执后仍能跳回，用户作答后拒绝旧卡号', async () => {
  const h = await host('claude')
  await json(join(home, '.claude/sessions/123.json'), { sessionId: cli, hostSessionId: local })
  const prefix = JSON.stringify({ type: 'user', message: { content: '挑颜色' } }) + '\n'
  const file = h.files.get(h.path)!
  const card = `approval:${file.dev}:${file.ino}:0:question:byte:${Buffer.byteLength(prefix)}:1`
  const call = { type: 'assistant', timestamp: Date.now(), message: { content: [{ type: 'text', text: '色板就绪' }, nextStep('色板', { ask: '选主色' })] } }
  const ack = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '色板', content: '面板已显示' }] } }
  await writeFile(h.path, prefix + JSON.stringify(call) + '\n')
  expect(await h.open(h.id, card)).toEqual({ ok: false, reason: 'decision-resolved' })
  await appendFile(h.path, JSON.stringify(ack) + '\n')
  expect(await h.open(h.id, card)).toEqual({ ok: true })
  await appendFile(h.path, JSON.stringify({ type: 'user', message: { content: '蓝色' } }) + '\n')
  expect(await h.open(h.id, card)).toEqual({ ok: false, reason: 'decision-resolved' })
  expect(h.external).toHaveBeenCalledExactlyOnceWith('claude://code/continue?session=' + local)
})

it.each(['重放', '失败', '子会话', '超长子会话记录'])('下一步冷启动与打开时的全量核验一致，%s', async mode => {
  const h = await host('claude')
  await json(join(home, '.claude/sessions/123.json'), { sessionId: cli, hostSessionId: local })
  const at = Date.now()
  const row = (value: object) => JSON.stringify({ timestamp: at, ...value }) + '\n'
  const prefix = '{}'.padEnd(350_000) + '\n'
    + row({ type: 'system', isSidechain: mode === '子会话' || mode === '超长子会话记录',
      ...(mode === '超长子会话记录' && { text: 'x'.repeat(4 * 1024 * 1024) }) })
    + row({ type: 'user', message: { content: '帮我选择目录' } })
  const ask = row({ type: 'assistant', message: { content: [nextStep('目录', { ask: '选择目录' })] } })
  const result = row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '目录', is_error: mode === '失败' }] } })
  const bytes = Buffer.from(prefix + ask + '{}'.padEnd(MONITOR_READ_MAX) + '\n' + ask + result)
  await writeFile(h.path, bytes)
  const file = h.files.get(h.path)!
  const identity = `${file.dev}:${file.ino}:0`
  const card = `approval:${identity}:question:byte:${Buffer.byteLength(prefix)}:0`
  const snapshot = await pollMonitor({
    files: async () => [{ path: h.path, product: 'claude', identity, stamp: '1', size: bytes.length }],
    read: async (_, offset, max) => {
      const part = bytes.subarray(offset, offset + max)
      return { data: part, bytes: part.length, size: bytes.length, version: '1' }
    }, readText: async () => null,
  }, new Map(), at)
  expect(nativePoints(snapshot.sessions, {}, at).map(point => point.decisionId)).toEqual(mode === '重放' ? [card] : [])
  expect(await h.open(h.id, card)).toEqual(mode === '重放' ? { ok: true } : { ok: false, reason: 'decision-resolved' })
})

it('opens only validated rollout metadata, and only activates Antigravity', async () => {
  const h = await host('codex', 'rollout')
  expect(await h.open(h.id)).toEqual({ ok: true })
  expect(h.external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
  const bad = await host('codex', 'bad', cli + '?url=https://other.test')
  expect(await bad.open(bad.id)).toEqual({ ok: false, reason: 'missing-session' })
  expect(bad.external).not.toHaveBeenCalled()
  for (const product of ['antigravity', 'antigravity-cli'] as const) {
    const ag = await host(product)
    expect(await ag.open(ag.id)).toEqual({ ok: true })
    expect(ag.run).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-b', 'com.google.antigravity'])
    expect(ag.external).not.toHaveBeenCalled()
  }
})

it.each(['Terminal', 'iTerm'])('prefers a verified live tty in %s to a desktop link', async app => {
  const h = await host('codex')
  h.groups.codex.push({ pid: 123, sessionId: h.id, kind: 'cli', terminal: true })
  h.run.mockImplementation(async (cmd, args) => {
    if (cmd !== '/bin/ps') return { stdout: '' }
    if (args.includes('tty=')) return { stdout: 'ttys003\n' }
    return { stdout: args.includes('123') ? '456 /bin/codex' : (app === 'Terminal' ? '1 /System/Applications/Utilities/' : '1 /Applications/') + app + '.app/Contents/MacOS/' + app }
  })
  expect(await h.open(h.id)).toEqual({ ok: true })
  if (app === 'Terminal') expect(h.run).toHaveBeenLastCalledWith('/usr/bin/osascript', ['-e', expect.stringContaining('set selected tab of w to t'), '/dev/ttys003'])
  else expect(h.run).toHaveBeenLastCalledWith('/usr/bin/open', ['-a', '/Applications/iTerm.app'])
  expect(h.external).not.toHaveBeenCalled()
  // 他过去就要粘贴的：认得准标签页才打开，认不准就不动。
  h.run.mockClear()
  const exact = sessionOpener({ ...h.sessionHost, exact: true })
  expect(await exact(h.id)).toEqual(app === 'Terminal' ? { ok: true } : { ok: false, reason: 'terminal-tab' })
  expect(h.run.mock.calls.filter(([cmd]) => cmd !== '/bin/ps')).toHaveLength(app === 'Terminal' ? 1 : 0)
  expect(h.external).not.toHaveBeenCalled()
})

it.each(['Terminal', 'iTerm'])('查询 %s 父进程期间撤权，停止跳回', async app => {
  const h = await host('codex')
  h.groups.codex.push({ pid: 123, sessionId: h.id, kind: 'cli', terminal: true })
  h.run.mockImplementation(async (_cmd, args) => {
    if (args.includes('tty=')) return { stdout: 'ttys003' }
    if (args.includes('123')) return { stdout: '456 /bin/codex' }
    h.files.delete(h.path)
    return { stdout: '1 ' + (app === 'Terminal' ? '/System/Applications/Utilities/' : '/Applications/') + app + '.app/Contents/MacOS/' + app }
  })
  expect((await h.open(h.id)).ok).toBe(false)
  expect(h.run.mock.calls.every(([cmd]) => cmd === '/bin/ps')).toBe(true)
  expect(h.external).not.toHaveBeenCalled()
})

it('rejects a malformed tty without passing it to osascript', async () => {
  const h = await host('claude')
  h.groups.claude.push({ pid: 42, sessionId: h.id, kind: 'cli', terminal: true })
  h.run.mockResolvedValue({ stdout: '/dev/ttys1 && open /tmp/project' })
  expect((await h.open(h.id)).ok).toBe(false)
  expect(h.run.mock.calls.map(([cmd]) => cmd)).toEqual(['/bin/ps'])
  expect(h.external).not.toHaveBeenCalled()
})

it('rejects renderer-supplied URLs and forged native decisions through the bundled IPC handlers', async () => {
  const path = join(home, '.claude/projects/demo', cli + '.jsonl')
  await json(path, { type: 'assistant', sessionId: cli, timestamp: Date.now(), cwd: home, message: {
    content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'call', input: {} }],
  } })
  const h = await standaloneFixture(home)
  try {
    const id = 'claude:' + path
    await h.bridge.files()
    const open = h.handlers.get('monitor:open-session')!
    for (const args of [[{ sessionId: id, url: 'https://example.test' }], [id, 'codex://threads/' + cli], [id, 'approval:call', 'open'], ['codex://threads/' + cli]]) {
      expect(await open(h.event, ...args)).toMatchObject({ ok: false })
    }
    for (const kind of ['approval', 'question', 'plan', 'permission']) {
      expect(await h.invoke('monitor:chat-send', { mode: 'resume', sessionId: id, choice: 'continue', requestId: crypto.randomUUID(),
        decision: { kind, id: 'approval:call', at: Date.now(), digest: '1'.repeat(64) } })).toEqual({ ok: false, error: 'invalid' })
    }
    expect((await h.bridge.chat!.state()).tasks).toEqual([])
    expect(h.openExternal).not.toHaveBeenCalled()
  } finally { h.dispose() }
})

it('uses the current file size and the same metadata and filename identity as resume', async () => {
  const h = await host('codex', 'rollout-' + cli)
  await writeFile(h.path, JSON.stringify({ padding: 'x'.repeat(66000) }) + '\n' +
    JSON.stringify({ type: 'session_meta', payload: { session_id: cli } }))
  expect(await h.open(h.id)).toEqual({ ok: true })
  expect(h.external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
  for (const payload of [{ id: local.slice(6) }, { id: cli, session_id: local.slice(6) }]) {
    await json(h.path, { type: 'session_meta', payload })
    expect(await h.open(h.id)).toEqual({ ok: false, reason: 'missing-session' })
  }
  expect(h.external).toHaveBeenCalledTimes(1)
})

it('normalizes matching UUID fields before opening the desktop thread', async () => {
  const h = await host('codex')
  await json(h.path, { type: 'session_meta', payload: { id: cli.toUpperCase(), session_id: cli } })
  expect(await h.open(h.id)).toEqual({ ok: true })
  expect(h.external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
})

it('shows the monitor for a resolved Codex decision through the bundled IPC handler', async () => {
  const path = join(home, '.codex/sessions/2022/01/01', 'rollout-' + cli + '.jsonl')
  await json(path, { type: 'session_meta', payload: { id: cli } })
  const payloads = [
    { type: 'function_call', name: 'request_user_input', call_id: 'ask', arguments: '{}' },
    { type: 'function_call_output', call_id: 'ask', output: '{"answers":{}}' },
  ]
  for (const payload of payloads) await appendFile(path, JSON.stringify({ type: 'response_item', timestamp: Date.now(), payload }) + '\n')
  const app = await standaloneFixture(home)
  try {
    await app.bridge.files()
    app.window.hide()
    expect(await app.bridge.openSession!('codex:' + path, 'approval:ask')).toEqual({ ok: false, reason: 'decision-resolved' })
    expect(app.window.hidden).toBe(false)
    expect(app.openExternal).not.toHaveBeenCalled()
  } finally { app.dispose() }
})

it('checks all monitored homes including dormant forked rollouts before using a desktop link', async () => {
  const desktop = join(home, '.codex'), extra = join(home, 'custom-codex-home')
  const path = (root: string, date: string, name: string) => join(root, 'sessions', date, 'rollout-' + name + '.jsonl')
  const p = path(desktop, '2022/01/01', cli)
  const fork = path(extra, '2022/01/02', 'copied')
  const row = (cwd: string) => ({ type: 'session_meta', payload: { id: cli, cwd } })
  await json(p, row('/original'))
  await json(fork, row('/different'))
  const monitor = new GenerationMonitor(undefined, {}, home)
  monitor.setExtraHomes(await selectCodexHome(home, extra))
  const external = vi.fn(async () => {})
  const workers: GenerationProcesses = { codex: [], claude: [], antigravity: [] }
  const run = vi.fn(async (_cmd: string, args: string[]) => ({ stdout: args.includes('tty=') ? 'ttys009' :
    args.includes('50') ? '51 /bin/codex' : '1 /Applications/iTerm.app/Contents/MacOS/iTerm2' }))
  const open = sessionOpener({ home, run, lookup: id => monitor.discovered.get(id.slice(6)),
    codexCatalog: () => monitor.resumeCatalog('codex'), openExternal: external, processes: async () => workers })
  try {
    await monitor.files()
    expect(await open('codex:' + fork)).toEqual({ ok: false, reason: 'non-desktop-home' })
    workers.codex.push({ pid: 50, kind: 'cli', terminal: true, sessionId: 'codex:' + fork })
    expect(await open('codex:' + fork)).toEqual({ ok: true })
    expect(run).toHaveBeenLastCalledWith('/usr/bin/open', ['-a', '/Applications/iTerm.app'])
    await utimes(fork, 1, 1)
    expect(await open('codex:' + p)).toEqual({ ok: false, reason: 'duplicate-session' })
    expect(external).not.toHaveBeenCalled()
    await rm(fork)
    expect(await open('codex:' + p)).toEqual({ ok: true })
    expect(external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
  } finally { monitor.close() }
})

it.each([true, false])('continues after a failed ps or a tmux tty with no owning app, next terminal=%s', async next => {
  const h = await host('codex')
  for (const pid of next ? [50, 51, 52] : [50, 51]) h.groups.codex.push({ pid, kind: 'cli', terminal: true, sessionId: h.id })
  h.run.mockImplementation(async (cmd, args) => {
    if (args[1] === '50') throw new Error('exited')
    if (args.includes('tty=')) return { stdout: 'ttys009' }
    if (cmd !== '/bin/ps') return { stdout: '' }
    const rows: Record<string, string> = { '51': '60 /bin/codex', '60': '1 /bin/tmux', '52': '61 /bin/codex',
      '61': '62 /Applications/Inner.app/Contents/MacOS/helper',
      '62': '1 /Applications/Outer.app/Contents/Frameworks/Helper.app/Contents/MacOS/helper' }
    return { stdout: rows[args[1]!]! }
  })
  expect(await h.open(h.id)).toEqual({ ok: true })
  expect(h.run.mock.calls.some(([cmd]) => cmd === '/usr/bin/osascript')).toBe(false)
  if (next) {
    expect(h.run).toHaveBeenLastCalledWith('/usr/bin/open', ['-a', '/Applications/Outer.app'])
    expect(h.external).not.toHaveBeenCalled()
  } else expect(h.external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
})

it('checks the current decision in the log even before the next tray report', async () => {
  const h = await host('antigravity')
  const ask = { source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 7, status: 'DONE',
    tool_calls: [{ name: 'ask_question', args: {} }], timestamp: Date.now() }
  await json(h.path, ask)
  const file = h.files.get(h.path)!
  const card = `approval:${file.dev}:${file.ino}:0:question:byte:0:0`
  expect(await h.open(h.id, card)).toEqual({ ok: true })
  await appendFile(h.path, JSON.stringify({ timestamp: Date.now(), source: 'USER', type: 'USER_INPUT', content: '完成', step_index: 8 }) + '\n')
  expect(await h.open(h.id, card)).toEqual({ ok: false, reason: 'decision-resolved' })
  expect(h.run).toHaveBeenCalledTimes(1)
})

it('refuses a unique thread in an extra CODEX_HOME even when the monitor inherited it', async () => {
  const extra = join(home, 'worker')
  const path = join(extra, 'sessions/2022/01/01', 'rollout-' + cli + '.jsonl')
  await json(path, { type: 'session_meta', payload: { id: cli, cwd: '/worker' } })
  const monitor = new GenerationMonitor(undefined, { CODEX_HOME: extra }, home)
  const external = vi.fn(async () => {})
  try {
    await monitor.files()
    const open = sessionOpener({ home, lookup: id => monitor.discovered.get(id.slice(6)),
      codexCatalog: () => monitor.resumeCatalog('codex'), processes: async () => null, openExternal: external })
    expect(await open('codex:' + path)).toEqual({ ok: false, reason: 'non-desktop-home' })
    expect(external).not.toHaveBeenCalled()
  } finally { monitor.close() }
})

async function crossHomeRollouts() {
  const target = await host('codex')
  const peerId = local.slice(6)
  const peer = await host('codex', 'copied-rollout', peerId, join(home, 'worker'))
  target.files.set(peer.path, peer.files.get(peer.path)!)
  return { target, peer, peerId }
}

it.each(['append', 'rewrite and append'])('checks the actual prefix when a peer grows during a descriptor read: %s', async change => {
  const { target, peer, peerId } = await crossHomeRollouts()
  await writeFile(peer.path, '{"type":"note"}\n')
  const handle = await open(peer.path, 'r')
  const before = await handle.stat({ bigint: true })
  vi.spyOn(handle, 'stat').mockResolvedValueOnce(before).mockImplementationOnce(async () => {
    if (change === 'rewrite and append') await writeFile(peer.path, '{"type":"edit"}\n')
    await appendFile(peer.path, JSON.stringify({ type: 'session_meta', payload: { id: peerId } }) + '\n')
    return stat(peer.path, { bigint: true })
  })
  vi.mocked(open).mockResolvedValueOnce(handle)
  const lines: string[] = []
  const reading = readChatLog(target.files.get(peer.path)!, batch => { lines.push(...batch) })
  if (change === 'append') {
    await reading
    expect(lines.some(line => line.includes(peerId))).toBe(true)
  } else await expect(reading).rejects.toThrow('日志前缀发生变化')
})

it('日志连续增长时用同一描述符追到新会话头，只复核一次前缀', async () => {
  const { target, peer } = await crossHomeRollouts()
  const block = JSON.stringify({ padding: 'x'.repeat(512 * 1024 - 15) }) + '\n'
  await writeFile(peer.path, block.repeat(3))
  const handle = await open(peer.path, 'r')
  const positions: number[] = []
  const read = handle.read.bind(handle)
  vi.spyOn(handle, 'read').mockImplementation(async (buffer, offset, length, position) => {
    positions.push(Number(position))
    const result = await read(buffer, offset, length, position)
    if (positions.length <= 2 || position === 0 && positions.length > 1) await appendFile(peer.path, block)
    if (positions.length === 3) await appendFile(peer.path, JSON.stringify({ type: 'session_meta', payload: { id: cli } }))
    return result
  })
  vi.mocked(open).mockResolvedValueOnce(handle)
  const lines: string[] = []
  await readChatLog(target.files.get(peer.path)!, batch => { lines.push(...batch); return batch.some(line => line.includes(cli)) })
  expect(lines.at(-1)).toContain(cli)
  expect(positions.filter(position => position === 0)).toHaveLength(2)
  expect(positions.slice(0, 2)).toEqual([0, 512 * 1024])
  expect(positions.slice(positions.length / 2)).toEqual(positions.slice(0, positions.length / 2))
})

it('跳回和快捷回复共用一百份历史会话头，内容换代后重新判重', async () => {
  const h = await host('codex')
  const target = h.files.get(h.path)!
  const catalog = new Map([[h.path, { ...target, historical: true }]])
  for (let i = 0; i < 100; i++) {
    const path = join(target.root, 'rollout-' + i + '.jsonl')
    await writeFile(path, i ? JSON.stringify({ type: 'session_meta', payload: { id: local.slice(6) } }) : '')
    const st = await stat(path, { bigint: true })
    catalog.set(path, { ...target, path, dev: st.dev, ino: st.ino, size: Number(st.size), mtimeNs: st.mtimeNs, stamp: [st.size, st.mtimeNs, st.ctimeNs, st.mode].join(':'), historical: true })
  }
  const resumeCatalog = vi.fn(async () => catalog)
  const sessions = new ChatSessions(() => ({ discovered: catalog, resumeCatalog }) as GenerationMonitor)
  const openSession = sessionOpener({ home, headers: sessions.headers, lookup: () => target, codexCatalog: async () => catalog,
    processes: async () => null, openExternal: h.external })
  const decision = { kind: 'question' as const, id: '提问', digest: '1'.repeat(64), at: null }
  const st = await stat(h.path, { bigint: true })
  const prepare = () => sessions.prepareAnswer(target, { agent: 'codex', root: target.configRoot, nativeId: cli,
    version: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'), decision: { ...decision, options: [] } },
  { mode: 'resume', sessionId: h.id, decision, choice: 'continue', requestId: cli })
  const peerReads = () => vi.mocked(open).mock.calls.filter(([path]) => path !== h.path)
  vi.mocked(open).mockClear()
  expect(await openSession(h.id)).toEqual({ ok: true })
  expect(peerReads()).toHaveLength(100)
  const answer = await prepare()
  if ('error' in answer) throw Error(answer.error)
  expect(await answer.verifyTarget()).toBeUndefined()
  expect(resumeCatalog).toHaveBeenCalledTimes(2)
  expect(await openSession(h.id)).toEqual({ ok: true })
  expect(peerReads()).toHaveLength(100)
  const path = join(target.root, 'rollout-1.jsonl')
  await json(path, { type: 'session_meta', payload: { id: cli } })
  const changed = await stat(path, { bigint: true })
  catalog.set(path, { ...catalog.get(path)!, size: Number(changed.size), mtimeNs: changed.mtimeNs, stamp: [changed.size, changed.mtimeNs, changed.ctimeNs, changed.mode].join(':') })
  expect(await prepare()).toEqual({ error: 'duplicate-session' })
  expect(await openSession(h.id)).toEqual({ ok: false, reason: 'duplicate-session' })
  expect(peerReads()).toHaveLength(101)
  await writeFile(h.path, '')
  catalog.set(h.path, { ...target, ...await scanFile(h.path), historical: true })
  expect(await openSession(h.id)).toEqual({ ok: false, reason: 'missing-session' })
})

it.each(['unrelated', 'id', 'session_id', 'unknown', 'unreadable'])('skips malformed lines, verifies both UUID fields in a peer: %s', async scenario => {
  const { target, peer, peerId } = await crossHomeRollouts()
  const payload = { id: scenario === 'id' ? cli.toUpperCase() : peerId, session_id: scenario === 'session_id' ? cli.toUpperCase() : peerId.toUpperCase() }
  await writeFile(peer.path, 'not JSON\nnull\n' + (scenario === 'unknown' ? '' : JSON.stringify({ type: 'session_meta', payload })))
  if (scenario === 'unreadable') await rm(peer.path)
  const result = await target.open(target.id)
  if (scenario === 'unrelated') {
    expect(result).toEqual({ ok: true })
    expect(target.external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
  } else {
    expect(result).toEqual({ ok: false, reason: ['id', 'session_id'].includes(scenario) ? 'duplicate-session' : 'unverified-catalog' })
    expect(target.external).not.toHaveBeenCalled()
  }
})

it('Antigravity 原生题状态重放后点击旧通知仍打开该题', async () => {
  const h = await host('antigravity')
  const ask = { source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 5, status: 'RUNNING',
    tool_calls: [{ name: 'ask_question', args: {} }], timestamp: Date.now() }
  await json(h.path, ask)
  const file = h.files.get(h.path)!
  const id = `approval:${file.dev}:${file.ino}:0:question:byte:0:0`
  expect(await h.open(h.id, id)).toEqual({ ok: true })
  await appendFile(h.path, JSON.stringify({ ...ask, status: 'DONE' }) + '\n')
  expect(await h.open(h.id, id)).toEqual({ ok: true })
})

it('等长改写保留修改时间时仍发现重号，也拒绝目录扫描与实读版本不一致的结果', async () => {
  const { target, peer, peerId } = await crossHomeRollouts()
  const head = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id } })
  await writeFile(peer.path, head(peerId))
  await utimes(peer.path, 1000, 1000)
  const file = { ...peer.files.get(peer.path)!, ...await scanFile(peer.path) }
  const index = new CodexHeaderIndex()
  expect(await index.conflict(peer.path, file, cli)).toBeUndefined()
  await writeFile(peer.path, head(cli))
  await utimes(peer.path, 1000, 1000)
  const next = { ...file, ...await scanFile(peer.path) }
  expect(next.mtimeNs).toBe(file.mtimeNs)
  expect(next.stamp).not.toBe(file.stamp)
  expect(await index.conflict(peer.path, next, cli)).toBe('duplicate-session')
  expect(await new CodexHeaderIndex().conflict(peer.path, file, cli)).toBe('unverified-catalog')
  index.reconcile(new Map([[file.path, { ...file, configRoot: target.files.get(target.path)!.configRoot }]]))
  expect(index['entries'].size).toBe(0)
})

it.each([{ parent_thread_id: cli }, { subagent_history_start_ordinal: 0 }])('会话头保留子会话来源 %o', async marker => {
  const peer = await host('codex')
  await json(peer.path, { type: 'session_meta', payload: { id: cli, ...marker } })
  const entry = await new CodexHeaderIndex().get({ ...peer.files.get(peer.path)!, ...await scanFile(peer.path) })
  expect(entry.header).toMatchObject(marker)
})

it.each([true, false])('无会话头的非空记录只有归档后可跳过，且仍按文件名判重，历史=%s', async historical => {
  const { target, peer } = await crossHomeRollouts()
  await writeFile(peer.path, '{"type":"note"}\n')
  const log = { ...peer.files.get(peer.path)!, historical, ...await scanFile(peer.path) }
  target.files.set(peer.path, log)
  expect(await target.open(target.id)).toEqual(historical ? { ok: true } : { ok: false, reason: 'unverified-catalog' })
  const index = new CodexHeaderIndex()
  expect(await index.conflict(join(home, 'rollout-' + cli + '.jsonl'), log, cli)).toBe('duplicate-session')
})

it('大目录会话头索引保留的文件数有上限', async () => {
  const h = await host('codex'), index = new CodexHeaderIndex()
  const file = h.files.get(h.path)!
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementation(() => fs.open(h.path, 'r'))
  try {
    for (let i = 0; i < 2050; i += 25) {
      await Promise.all(Array.from({ length: 25 }, (_, j) => index.get({ ...file, path: join(file.root, (i + j) + '.jsonl') })))
    }
    expect(index['entries'].size).toBeLessThanOrEqual(2048)
    expect(index['entries'].has(join(file.root, '0.jsonl'))).toBe(false)
  } finally { vi.mocked(open).mockImplementation(fs.open) }
})

it('判重期间经摘要核实的追加可用，新结果不会命中旧目录版本', async () => {
  const { target, peer, peerId } = await crossHomeRollouts()
  const file = target.files.get(peer.path)!
  const handle = await open(peer.path, 'r')
  const before = await handle.stat({ bigint: true })
  vi.spyOn(handle, 'stat').mockResolvedValueOnce(before).mockImplementationOnce(async () => {
    await appendFile(peer.path, '{"type":"note"}\n')
    return stat(peer.path, { bigint: true })
  })
  vi.mocked(open).mockResolvedValueOnce(handle)
  const index = new CodexHeaderIndex()
  expect(await index.conflict(peer.path, file, cli)).toBeUndefined()
  vi.mocked(open).mockClear()
  expect(await index.conflict(peer.path, file, cli)).toBe('unverified-catalog')
  expect(vi.mocked(open)).toHaveBeenCalled()
  expect(await index.get({ ...file, ...await scanFile(peer.path) })).toMatchObject({ header: { id: peerId } })
})

it.each(['纯追加', '改写再追加', '等长改写', '截断', '未换行的会话头被续写'])('跳回前目标变化时校验原始前缀：%s', async mode => {
  const { target, peer } = await crossHomeRollouts()
  const header = JSON.stringify({ type: 'session_meta', payload: { id: cli } })
  const original = mode === '未换行的会话头被续写' ? header : header + '\n{"value":"a"}\n'
  await writeFile(target.path, original)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let edited = false
  vi.mocked(open).mockImplementation(async (path, ...args) => {
    if (path === peer.path && !edited) {
      edited = true
      if (mode === '纯追加') await appendFile(target.path, '{"value":"c"}\n')
      if (mode === '改写再追加') await writeFile(target.path, original.replace('"a"', '"b"') + '{}\n')
      if (mode === '等长改写') await writeFile(target.path, original.replace('"a"', '"b"'))
      if (mode === '截断') await writeFile(target.path, header)
      if (mode === '未换行的会话头被续写') await appendFile(target.path, 'broken\n')
    }
    return fs.open(path, ...args)
  })
  try {
    const result = await target.open(target.id)
    expect(edited).toBe(true)
    if (mode === '纯追加') {
      expect(result).toEqual({ ok: true })
      expect(target.external).toHaveBeenCalledExactlyOnceWith('codex://threads/' + cli)
    } else {
      expect(result).toEqual({ ok: false, reason: 'missing-session' })
      expect(target.external).not.toHaveBeenCalled()
    }
  } finally { vi.mocked(open).mockImplementation(fs.open) }
})
