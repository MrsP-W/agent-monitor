import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { appendFile, mkdtemp, mkdir, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatMonitor } from '../../src/main/chat.ts'
import { ChatSessions } from '../../src/main/chat-sessions.ts'
import { ChatCli } from '../../src/main/chat-cli.ts'
import { probeLoginShell, proxyKeys } from '../../src/main/login-shell-environment.ts'
import { GenerationMonitor, type GrantedGenerationLog } from '../../src/main/generation-monitor.ts'

const fake = vi.hoisted(() => ({ spawn: vi.fn(), exec: vi.fn(), run: vi.fn(), kill: vi.fn() }))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: fake.spawn, execFile: Object.assign(fake.exec, { [Symbol.for('nodejs.util.promisify.custom')]: fake.run }),
}))
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>()
  return { ...os, userInfo: vi.fn(os.userInfo) }
})
vi.mock('node:process', async importOriginal => ({ ...await importOriginal<typeof import('node:process')>(), kill: fake.kill }))
vi.mock('node:perf_hooks', async importOriginal => ({
  ...await importOriginal<typeof import('node:perf_hooks')>(), performance: { now: () => Date.now() },
}))
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
}))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open) }
})

let home: string
beforeEach(async () => {
  vi.clearAllMocks()
  fake.exec.mockImplementation((_file, _args, _opts, cb) => { cb(Error('模拟探测失败')); return {} })
  home = await realpath(await mkdtemp(join(tmpdir(), 'chat-backend-')))
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(home, { recursive: true, force: true })
})

function setup() {
  const id = randomUUID()
  const request = { requestId: randomUUID(), mode: 'resume', choice: 'continue', sessionId: 'codex:example',
    decision: { kind: 'question', id: '问题', at: null, digest: '1'.repeat(64) } }
  const log = { product: 'codex', configRoot: home, dev: 1n, ino: 2n }
  const session = { agent: 'codex', root: home, nativeId: id, cwd: home }
  const sessions = { lookup: () => log, reservation: () => id, refresh: vi.fn(), resolve: vi.fn(async () => session),
    prepareAnswer: vi.fn(async () => ({ text: '继续', verifyTarget: async () => undefined })) }
  const cli = new ChatCli(home, {})
  vi.spyOn(cli, 'available').mockResolvedValue({ state: { agent: 'codex', available: true }, binary: { path: 'codex', revision: '1', directories: [home] }, env: {} })
  vi.spyOn(cli, 'occupancy').mockResolvedValue(undefined)
  const changed = vi.fn()
  const monitor = new ChatMonitor(sessions as unknown as ChatSessions, cli, changed, 100, 10, 10)
  return { monitor, cli, request, sessions, session, changed }
}

it.each(['EPERM', '僵尸'])('%s 强制停止后最多等五秒即释放会话锁和名额', async failure => {
  const { monitor, request } = setup()
  vi.useFakeTimers()
  fake.kill.mockImplementation(() => {
    if (failure === 'EPERM') throw Object.assign(new Error(), { code: failure })
    return true
  })
  fake.spawn.mockImplementation(() => Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(),
    stderr: new PassThrough(), stdin: new PassThrough(), unref: vi.fn() }))
  const first = monitor.send(request)
  await vi.advanceTimersByTimeAsync(5119)
  expect(fake.kill).toHaveBeenCalledWith(-12345, 'SIGKILL')
  expect(monitor.count).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(monitor.count).toBe(0)
  expect(await first).toMatchObject({ ok: true, task: { error: 'timeout' } })
  const next = monitor.send({ ...request, requestId: randomUUID() })
  expect(monitor.count).toBe(1)
  await monitor.shutdown()
  await next
  expect(vi.getTimerCount()).toBe(0)
})

it('子进程没有分配 pid 且不发 close 时退出仍有总期限', async () => {
  const { monitor, request } = setup()
  vi.useFakeTimers()
  fake.spawn.mockReturnValue(Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: new PassThrough(), unref: vi.fn() }))
  const first = monitor.send(request)
  await vi.advanceTimersByTimeAsync(0)
  const stopped = monitor.shutdown()
  await vi.advanceTimersByTimeAsync(5020)
  expect(monitor.count).toBe(0)
  await stopped
  expect(await first).toMatchObject({ ok: true, task: { phase: 'cancelled' } })
  expect(vi.getTimerCount()).toBe(0)
})

it('终态请求保留最近使用的二百条，满一天后重新核验', async () => {
  const { monitor, request, sessions, cli } = setup()
  vi.mocked(cli.available).mockResolvedValue({ state: { agent: 'codex', available: false, problem: 'not-installed' } })
  const make = () => ({ ...request, requestId: randomUUID() })
  const kept = make(), oldest = make()
  await monitor.send(kept)
  await monitor.send(oldest)
  for (let i = 0; i < 198; i++) await monitor.send(make())
  await monitor.send(kept)
  await monitor.send(make())
  await monitor.send(kept)
  expect(sessions.resolve).toHaveBeenCalledTimes(201)
  await monitor.send(oldest)
  expect(sessions.resolve).toHaveBeenCalledTimes(202)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 3600_000)
  await monitor.send(kept)
  expect(sessions.resolve).toHaveBeenCalledTimes(203)
})

it('登录 Shell 一次读取地址、代理和 PATH，快捷回复复用探测并按优先级去重', async () => {
  const source = { OTHER_KEY: '测试' }
  const cli = new ChatCli(home, source)
  vi.spyOn(cli, 'discover').mockResolvedValue({ path: 'codex', revision: '1', directories: [home] })
  fake.run.mockResolvedValue({ stdout: 'Logged in using ChatGPT', stderr: '' })
  const marker = '\0AGENT_MONITOR_ENV\0'
  fake.exec.mockImplementation((_file, _args, _opts, callback) => {
    callback(null, '启动提示' + marker + ['https://example.invalid', ...proxyKeys, '/usr/bin:/shell/bin:.:/shell/bin'].join('\0') + '\0' + marker)
    return { stdin: { end() {} } }
  })
  const [shell, available] = await Promise.all([probeLoginShell(home, source), cli.available('codex', home)])
  expect(fake.exec).toHaveBeenCalledTimes(1)
  expect(fake.exec.mock.calls[0]![2].env).toMatchObject({ DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true', ZSH_TMUX_AUTOSTART: 'false' })
  expect(fake.exec.mock.calls[0]![2].env.OTHER_KEY).toBe(source.OTHER_KEY)
  expect(available.env).not.toHaveProperty('OTHER_KEY')
  expect(shell.values).not.toHaveProperty('OTHER_KEY')
  expect(shell.values.DEEPSEEK_BASE_URL).toBe('https://example.invalid')
  expect(available.env?.PATH?.split(':')).toEqual([home, '/usr/bin', '/shell/bin', join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/bin', '/usr/sbin', '/sbin'])
  expect(available.env?.HTTP_PROXY).toBe('HTTP_PROXY')
  expect(available.env).not.toHaveProperty('DEEPSEEK_BASE_URL')
})

it.each(['EACCES', 'EBUSY', 'ENOENT'])('%s 稍后重试，同次日志里的坏行不影响身份判定', async code => {
  const nativeId = randomUUID()
  const path = join(home, nativeId + '.jsonl')
  await writeFile(path, '坏行\nnull\n' + JSON.stringify({ type: 'result', sessionId: nativeId, cwd: home }))
  const info = await stat(path, { bigint: true })
  const file: GrantedGenerationLog = { path, product: 'claude', root: home, configRoot: home, dev: info.dev, ino: info.ino,
    size: Number(info.size), mtime: 0, created: 0, stamp: '1' }
  const sessions = new ChatSessions(() => ({ discovered: new Map([[path, file]]) }) as GenerationMonitor)
  vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error(), { code }))
  const id = 'claude:' + path
  expect((await sessions.resolve(id))?.reason).toBe('unknown')
  expect((await sessions.resolve(id))?.reason).toBe('unknown')
  expect(open).toHaveBeenCalledTimes(1)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
  expect(await sessions.resolve(id)).toMatchObject({ nativeId, cwd: home })
  expect(await sessions.resolve(id, true)).toMatchObject({ nativeId, cwd: home })
})

it('列表中的多个 Codex 会话用一次 Perl 探测并按位置解释结果', async () => {
  const { monitor, sessions, session } = setup()
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  ids.forEach((nativeId, i) => sessions.resolve.mockResolvedValueOnce({ ...session, nativeId, root: join(home, String(i)) }))
  fake.run.mockResolvedValue({ stdout: '0\n3\n2\n' })
  const result = await monitor.state(ids)
  expect(fake.run).toHaveBeenCalledTimes(1)
  expect(fake.run.mock.calls[0]![0]).toBe('/usr/bin/perl')
  expect(fake.run.mock.calls[0]![1].slice(-3)).toEqual(ids.map((id, i) => join(home, String(i), 'thread-writer-locks', id + '.lock')))
  expect(result.targets?.map(row => row.reason)).toEqual([undefined, 'open-elsewhere', 'unknown'])
})

it('安装版本轮换后缓存数量受限，淘汰的版本重新核验', async () => {
  const cli = new ChatCli(home, Object.fromEntries(proxyKeys.map(key => [key, ''])), home)
  const base = join(home, 'Library/Application Support/Claude/claude-code')
  fake.run.mockResolvedValue({ stdout: '{"loggedIn":true,"apiProvider":"firstParty","authMethod":"claude.ai"}' })
  for (let i = 0; i < 34; i++) {
    const dir = join(base, '1.0.' + i, 'a/claude.app/Contents/MacOS')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'claude'), '', { mode: 0o755 })
    await cli.available('claude', home)
  }
  for (const key of ['binaries', 'listings', 'logins'] as const) expect(cli[key].size).toBeLessThanOrEqual(32)
})

it('账号暂不可读、探针超时后只短暂冷却，恢复时能读取依赖继承变量的网关', async () => {
  const env = { USER: 'fixture', COMPANY_GATEWAY: 'https://gateway.invalid' }
  vi.mocked(userInfo).mockImplementation(() => { throw Error('账号不可读') })
  const cli = new ChatCli(home, env)
  expect(cli.environment('codex', home).USER).toBe('fixture')
  fake.exec.mockImplementation((_file, _args, _opts, cb) => { cb(Error('超时')); return {} })
  expect(await probeLoginShell(home, env)).toEqual({ inspected: false, values: {} })
  const count = fake.exec.mock.calls.length
  await probeLoginShell(home, env)
  expect(fake.exec).toHaveBeenCalledTimes(count)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5001)
  vi.mocked(userInfo).mockRestore()
  fake.exec.mockImplementation((_file, _args, opts, cb) => {
    const marker = '\0AGENT_MONITOR_ENV\0'
    cb(null, marker + opts.env.COMPANY_GATEWAY + '\0'.repeat(proxyKeys.length + 2) + marker)
    return {}
  })
  expect(await probeLoginShell(home, env)).toEqual({ inspected: true, values: { DEEPSEEK_BASE_URL: env.COMPANY_GATEWAY } })
})

it('固定目录未命中时复用登录 Shell 缓存发现命令，未装齐不重复起 Shell，续跑继承含 node 的 PATH 且不透传额外变量', async () => {
  const system = join(home, '系统')
  const nodeDir = join(home, '.nvm/versions/node/v22/bin')
  const toolDir = join(home, 'fnm/bin')
  const fixed = join(home, '.local/bin/codex')
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await mkdir(toolDir, { recursive: true })
  await writeFile(fixed, '#!/bin/sh\n', { mode: 0o755 })

  const source = { OTHER_KEY: '不应透传' }
  const cli = new ChatCli(home, source, system)
  expect((await cli.discover('codex'))?.path).toBe(fixed)
  expect(fake.exec).not.toHaveBeenCalled()
  await rm(fixed)

  // 探测失败报未安装，冷却期内重复轮询不重起 Shell。
  expect(await cli.available('codex', home)).toEqual({ state: { agent: 'codex', available: false, problem: 'not-installed' } })
  const failedCalls = fake.exec.mock.calls.length
  expect(failedCalls).toBeGreaterThan(0)
  expect(await cli.discover('codex')).toBeUndefined()
  expect(fake.exec).toHaveBeenCalledTimes(failedCalls)

  // 冷却过后探测恢复，即使命令尚未安装也会缓存登录 Shell 结果，不反复起 Shell。
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 5001)
  const marker = '\0AGENT_MONITOR_ENV\0'
  fake.exec.mockImplementation((_file, _args, _opts, cb) => {
    cb(null, marker + ['https://example.invalid', ...proxyKeys.map(() => ''), `:.:relative/bin:${nodeDir}:${toolDir}`].join('\0') + '\0' + marker)
    return { stdin: { end() {} } }
  })
  expect(await cli.discover('codex')).toBeUndefined()
  const cachedCalls = fake.exec.mock.calls.length
  expect(cachedCalls).toBe(failedCalls + 1)
  expect(await cli.discover('codex')).toBeUndefined()
  expect(fake.exec).toHaveBeenCalledTimes(cachedCalls)

  // 用户之后把命令装进 PATH 目录，沿用缓存即可发现，登录检查和续跑都能拿到含 node 的 PATH。
  const installed = join(toolDir, 'codex')
  await writeFile(installed, '#!/usr/bin/env node\n', { mode: 0o755 })
  fake.run.mockResolvedValue({ stdout: 'Logged in using ChatGPT', stderr: '' })
  const found = await cli.available('codex', home)
  expect(fake.exec).toHaveBeenCalledTimes(cachedCalls)
  expect(found.binary?.path).toBe(installed)
  expect(found.state).toEqual({ agent: 'codex', available: true })
  expect(found.env?.PATH?.split(':')).toEqual(expect.arrayContaining([toolDir, nodeDir]))
  expect(found.env?.PATH?.split(':')).not.toContain('relative/bin')
  expect(found.env).not.toHaveProperty('OTHER_KEY')
  expect(found.env).not.toHaveProperty('DEEPSEEK_BASE_URL')

  const { request, sessions } = setup()
  vi.spyOn(cli, 'occupancy').mockResolvedValue(undefined)
  const child = Object.assign(new EventEmitter(), { pid: 23456, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), unref: vi.fn() })
  fake.spawn.mockImplementation(() => {
    queueMicrotask(() => {
      child.emit('spawn')
      child.stdout.write('{"type":"turn.started"}\n')
      child.emit('exit')
      child.emit('close')
    })
    return child
  })
  fake.kill.mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  const monitor = new ChatMonitor(sessions as unknown as ChatSessions, cli, vi.fn(), 100, 10, 10)
  expect(await monitor.send(request)).toMatchObject({ ok: true, task: { delivered: true } })
  expect(fake.spawn.mock.calls[0]![0]).toBe(installed)
  const spawnEnv = fake.spawn.mock.calls[0]![2].env as NodeJS.ProcessEnv
  expect(spawnEnv.PATH?.split(':')).toEqual(expect.arrayContaining([toolDir, nodeDir]))
  expect(spawnEnv).not.toHaveProperty('OTHER_KEY')
  expect(spawnEnv).not.toHaveProperty('DEEPSEEK_BASE_URL')
  await monitor.shutdown()
})

it('按 UTF-8 参数字节分批查询锁，某一批失败仍保留前后批结果', async () => {
  const paths = Array.from({ length: 190 }, (_, i) => join(home, '路'.repeat(315) + i))
  const cli = new ChatCli(home, {})
  const expected: (string | undefined)[] = []
  let batch = 0
  fake.run.mockImplementation(async (_file, args: string[]) => {
    const names = args.slice(args.indexOf('--') + 1)
    expect(names.reduce((n, name) => n + Buffer.byteLength(name) + 1, 0)).toBeLessThanOrEqual(65536)
    batch++
    expected.push(...names.map(() => batch === 2 ? 'unknown' : undefined))
    if (batch === 2) throw Error('该批失败')
    return { stdout: '0\n'.repeat(names.length) }
  })
  const result = await cli.codexLocks(paths)
  expect(batch).toBeGreaterThanOrEqual(3)
  expect(result).toEqual(expected)
})

it('首批锁探测返回后撤权，下一批只打开仍有授权的路径并保留结果位置', async () => {
  const paths = Array.from({ length: 190 }, (_, i) => join(home, '路'.repeat(315) + i))
  const seen: string[] = []
  const cli = new ChatCli(home, {})
  fake.run.mockImplementation(async (_file, args: string[]) => {
    const batch = args.slice(args.indexOf('--') + 1)
    seen.push(...batch)
    return { stdout: '0\n'.repeat(batch.length) }
  })
  const results = await cli.codexLocks(paths, index => !seen.length || index % 2 === 0)
  expect(seen.length).toBeLessThan(paths.length)
  expect(seen).toContain(paths.at(-2))
  expect(seen).not.toContain(paths.at(-1))
  expect(results).toEqual(paths.map(path => seen.includes(path) ? undefined : 'missing'))
})

it.each([true, false])('请求回执淘汰后仍拦住已写入的请求，收到送达确认=%s', async acknowledged => {
  const { monitor, request, cli } = setup()
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), unref: vi.fn() })
  fake.spawn.mockReturnValue(child)
  fake.kill.mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  const sent = monitor.send(request)
  await vi.advanceTimersByTimeAsync(0)
  child.emit('spawn')
  if (acknowledged) child.stdout.write('{"type":"turn.started"}\n')
  child.emit('exit')
  child.emit('close')
  await vi.advanceTimersByTimeAsync(1)
  const receipt = await sent
  expect(receipt.ok && receipt.task.delivered === true).toBe(acknowledged)
  vi.mocked(cli.available).mockResolvedValue({ state: { agent: 'codex', available: false, problem: 'not-installed' } })
  for (let i = 0; i < 201; i++) await monitor.send({ ...request, requestId: randomUUID() })
  expect(monitor['requests'].has(request.requestId)).toBe(false)
  expect(await monitor.send(request)).toEqual({ ok: false, error: 'stale' })
  expect(fake.spawn).toHaveBeenCalledTimes(1)
})

async function pendingClaude() {
  const id = randomUUID(), path = join(home, id + '.jsonl')
  const question = (uuid: string) => JSON.stringify({ sessionId: id, cwd: home, type: 'assistant', uuid, timestamp: Date.now(),
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '继续吗？' }] } })
  await writeFile(path, question('first') + '\n')
  const st = await stat(path, { bigint: true })
  const file = { product: 'claude' as const, root: home, configRoot: home, path, dev: st.dev, ino: st.ino,
    historical: false, mtime: Date.now(), created: Date.now(), mtimeNs: st.mtimeNs, size: Number(st.size), stamp: [st.size, st.mtimeNs, st.ctimeNs, st.mode].join(':') }
  const discovered = new Map([[path, file]])
  const resumeCatalog = vi.fn(async () => discovered)
  const sessions = new ChatSessions(() => ({ files: async () => [], discovered, resumeCatalog }) as unknown as GenerationMonitor)
  const sessionId = 'claude:' + path
  const old = (await sessions.resolve(sessionId, true))!.decision!
  const { options: _options, ...decision } = old
  return { sessions, sessionId, decision, resumeCatalog, path, id, question }
}

it('核对目录期间被另一窗口占用时，快捷回复不会启动 CLI', async () => {
  const { sessions, sessionId, decision, resumeCatalog } = await pendingClaude()
  const { cli, request } = setup()
  vi.mocked(cli.occupancy).mockImplementation(async () => resumeCatalog.mock.calls.length ? 'open-elsewhere' : undefined)
  const monitor = new ChatMonitor(sessions, cli, vi.fn())
  expect(await monitor.send({ ...request, sessionId, decision })).toEqual({ ok: false, error: 'open-elsewhere' })
  expect(fake.spawn).not.toHaveBeenCalled()
})

it('问句后的损坏记录阻止发送，直到后续对话能证实新的待答问题', async () => {
  const { sessions, sessionId, decision, path, id, question } = await pendingClaude()
  await appendFile(path, '{"type":"user"\n{"type":"system"}\n')
  const { cli, request } = setup()
  const monitor = new ChatMonitor(sessions, cli, vi.fn())
  expect(await monitor.send({ ...request, sessionId, decision })).toEqual({ ok: false, error: 'busy' })
  expect(fake.spawn).not.toHaveBeenCalled()
  await appendFile(path, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: '好了' } }) + '\n' + question('second'))
  const next = await sessions.resolve(sessionId, true)
  expect(next?.decision?.id).toBeDefined()
  expect(next?.decision?.id).not.toBe(decision.id)
})

it.each([true, false])('Codex 占用查询期间新增会话后重新核验，同项目=%s', async sameProject => {
  const root = join(home, '.codex')
  const add = async (day: string, cwd: string, at: number) => {
    const id = randomUUID()
    const directory = join(root, 'sessions/2026/01', day)
    await mkdir(directory, { recursive: true })
    const path = join(directory, 'rollout-' + id + '.jsonl')
    const records = [{ type: 'session_meta', timestamp: at, payload: { id, cwd } },
      { type: 'event_msg', timestamp: at, payload: { type: 'agent_message', message: '继续吗？' } },
      { type: 'event_msg', timestamp: at, payload: { type: 'task_complete' } }]
    await writeFile(path, records.map(row => JSON.stringify(row)).join('\n') + '\n')
    return 'codex:' + path
  }
  const at = Date.now() - 1000
  const sessionId = await add('01', home, at)
  const discovery = new GenerationMonitor(undefined, {}, home)
  try {
    const sessions = new ChatSessions(() => discovery)
    await sessions.refresh()
    const { options: _options, ...decision } = (await sessions.resolve(sessionId, true))!.decision!
    const { cli, request } = setup()
    vi.mocked(cli.occupancy).mockImplementationOnce(async () => {
      await add('02', sameProject ? home : root, at + 500)
      return undefined
    }).mockResolvedValue('open-elsewhere')
    const chat = new ChatMonitor(sessions, cli, vi.fn())
    expect(await chat.send({ ...request, sessionId, decision })).toEqual({ ok: false, error: sameProject ? 'stale' : 'open-elsewhere' })
    expect(cli.occupancy).toHaveBeenCalledTimes(sameProject ? 1 : 2)
    expect(fake.spawn).not.toHaveBeenCalled()
  } finally { discovery.close() }
})
