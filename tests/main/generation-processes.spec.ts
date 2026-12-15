import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { claudeRegistration, createProcessPoller, sampleProcesses } from '../../src/main/generation-processes.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { runningActivity } from '../../src/renderer/workbench/monitor/running.ts'

const gitHelper = '-c exec 3<&0; "$@" & watcher=$!; wait "$watcher" sh /usr/bin/git -c protocol.ext.allow=never cat-file --batch'

// Sanitized macOS ps and lsof records. Neither wrapper is a second execution.
it('counts real workers, matches their registered or open log, and omits idle desktops and helpers', async () => {
  const uuid = '12345678-1234-4123-8123-123456789abc'
  const root = '/worker home'
  const codex = root + '/sessions/2026/12/06/rollout-' + uuid + '.jsonl'
  const other = '/default/sessions/rollout-' + uuid + '.jsonl'
  const claude = '/projects/p/' + uuid + '.jsonl'
  const ag = '/brain/' + uuid + '/.system_generated/logs/transcript_full.jsonl'
  const embedded = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
  const cc = '/Library/Application Support/Claude/claude-code/1/claude.app/Contents/MacOS/claude'
  const home = await mkdtemp(join(tmpdir(), 'monitor-app-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const contents = join(home, 'Antigravity.app/Contents')
  await mkdir(contents, { recursive: true })
  await writeFile(join(contents, 'Info.plist'), '')
  const desktop = join(contents, 'MacOS/Antigravity')
  const fixture = [
    [10, 1, '/bin/bash', 'codex-worker'], [11, 10, '/bin/codex', 'exec --json -o report'],
    [12, 1, embedded, 'app-server'], [13, 1, embedded, 'exec --json'],
    [14, 1, cc, ''], [15, 1, '/bin/claude', '-p --resume ' + uuid], [16, 1, cc, ''],
    [17, 1, '/bin/bash', 'agy-ask'], [18, 17, '/bin/agy', '--mode plan --model test --print task'],
    [19, 1, desktop, ''], [20, 1, '/Applications/Claude.app/Contents/MacOS/Claude', ''],
    [21, 1, '/bin/codex', 'login status'], [22, 1, '/bin/claude', 'auth status'],
    [23, 1, '/bin/node', 'codex exec'], [24, 1, embedded, 'app-server'], [25, 24, '/bin/zsh', '-lc work'],
    [26, 25, '/bin/sleep', '30'], [27, 12, '/bin/zsh', ''],
    [28, 12, '/bin/sh', gitHelper], [29, 28, '/usr/bin/git', ''], [30, 27, '/bin/sleep', '1000'],
    [31, 1, '/bin/agy', ''], [32, 31, '/bin/sh', gitHelper], [33, 32, '/usr/bin/git', ''],
    [34, 1, '/bin/agy', ''], [35, 34, '/bin/bash', '-c sleep 30'], [36, 35, '/bin/sleep', '30'],
  ] as const
  const logs = new Map([ [codex, { path: codex, product: 'codex' as const, configRoot: root }],
    [other, { path: other, product: 'codex' as const, configRoot: '/default' }],
    [ag, { path: ag, product: 'antigravity-cli' as const, configRoot: '/brain' }],
    [claude, { path: claude, product: 'claude' as const, configRoot: '/projects' }] ])
  const fds: Record<number, string> = { 11: root + '/thread-writer-locks/' + uuid + '.lock', 18: ag,
    24: other, 15: claude }
  const run = vi.fn(async (cmd: string, args: string[]) => {
    if (cmd.endsWith('/plutil')) return { stdout: args.includes('CFBundleIdentifier') ? 'com.google.antigravity' : 'Antigravity' }
    if (args.includes('pid=,ppid=,stat=,tty=,comm=')) return { stdout: fixture.map(([p, parent, exe]) => p + ' ' + parent + ' S ?? ' + exe).join('\n') }
    if (cmd.endsWith('/lsof')) return { stdout: Object.entries(fds).map(([owner, path]) => 'p' + owner + '\nf7\nar\nn' + codex + '\nf8\nau\nn' + path).join('\n') }
    return { stdout: args[args.indexOf('-p') + 1]!.split(',').map(id => {
      const entry = fixture.find(([p]) => p === Number(id))!
      const invoked = entry[0] === 13 ? '/Users/demo/.local/bin/codex' : entry[2]
      return id + ' Sun Dec  6 10:00:00 2026 ' + invoked + ' ' + entry[3]
    }).join('\n') }
  })
  const groups = await sampleProcesses(logs, run, async pid => pid === 14 || pid === 16
    ? { nativeId: uuid, status: pid === 14 ? 'busy' : 'idle' } : undefined)
  expect(groups.codex.filter(p => p.busy)).toEqual([
    { pid: 11, kind: 'cli', busy: true, sessionId: 'codex:' + codex },
    { pid: 13, kind: 'agent', busy: true },
    { pid: 24, kind: 'agent', busy: true, sessionId: 'codex:' + other },
  ])
  expect(groups.claude.filter(p => p.busy).map(p => [p.pid, p.sessionId])).toEqual([[14, 'claude:' + claude], [15, 'claude:' + claude]])
  expect(groups.claude.find(p => p.pid === 16)).toEqual({ pid: 16, kind: 'cli', sessionId: 'claude:' + claude })
  expect(groups.antigravity.filter(p => p.busy)).toEqual([
    { pid: 18, kind: 'cli', busy: true, sessionId: 'antigravity-cli:' + ag },
    { pid: 34, kind: 'cli', busy: true },
  ])
  expect(groups.antigravity.find(p => p.pid === 19)?.kind).toBe('desktop')
  expect(JSON.stringify(groups)).not.toContain('--print')
})

it.each([
  ['idle', false, 0], ['idle', true, 0], ['busy', false, 1], [undefined, false, 0], [undefined, true, 1],
] as const)('Claude 桌面版结束回合后保留两个 Git 辅助进程，登记 %s，另有工具命令 %s，运行数为 %i', async (status, tool, count) => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-claude-desktop-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const sessionId = '33333333-3333-4333-8333-333333333333'
  const path = join(home, '.claude/projects/demo', sessionId + '.jsonl')
  const logs = new Map([[path, { path, product: 'claude' as const, configRoot: join(home, '.claude') }]])
  const stopped = Date.parse('2020-01-13T14:23:20+08:00')
  if (status) {
    const dir = join(home, '.claude/sessions')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '42.json'), JSON.stringify({ pid: 42, sessionId, status, statusUpdatedAt: stopped,
      startedAt: Date.parse('2020-01-13T10:00:00+08:00') }))
  }
  const draft = createDraft({ product: 'claude', path, identity: path })
  ingestLines(draft, [
    { type: 'user', timestamp: stopped - 60_000, message: { role: 'user', content: '检查项目' } },
    { type: 'assistant', timestamp: stopped - 5000, message: { role: 'assistant', stop_reason: 'end_turn',
      content: [{ type: 'text', text: '检查完成。' }] } },
    { type: 'system', timestamp: stopped, subtype: 'stop_hook_summary' },
  ].map(row => JSON.stringify({ sessionId, ...row }) + '\n').join(''), stopped)
  const rows: [number, number, string, string, string][] = [
    [42, 1, '02:00:00', '/bin/claude', '--output-format stream-json --input-format stream-json --resume=' + sessionId],
    [43, 42, '02:00:00', '/bin/sh', gitHelper], [44, 43, '02:00:00', '/usr/bin/git', ''],
    [45, 42, '02:10:00', '/bin/sh', gitHelper], [46, 45, '02:10:00', '/usr/bin/git', ''],
  ]
  if (tool) rows.push([47, 42, '06:23:20', '/bin/zsh', '-lc git -c protocol.ext.allow=never fetch'],
    [48, 47, '06:23:20', '/usr/bin/git', 'fetch'])
  const processes = await sampleProcesses(logs, async (file, args) => {
    if (file.endsWith('/lsof')) return { stdout: '' }
    if (args.includes('-x')) return { stdout: rows.map(([pid, parent, , exe]) => `${pid} ${parent} S ?? ${exe}`).join('\n') }
    const ids = args[args.indexOf('-p') + 1]!.split(',').map(Number)
    return { stdout: rows.filter(([pid]) => ids.includes(pid)).map(([pid, , time, exe, command]) =>
      `${pid} Mon Jan 13 ${time} 2020 ${exe} ${command}`).join('\n') }
  }, (pid, started) => claudeRegistration(pid, started, home))
  expect(processes?.claude).toEqual([{ pid: 42, kind: 'cli', sessionId: draft.id, ...(count && { busy: true }) }])
  for (const now of [stopped, Date.parse('2020-01-13T14:31:00+08:00')]) {
    const { sessions } = publishDrafts([draft], now)
    expect(sessions).toMatchObject([{ id: draft.id, status: 'done' }])
    const activity = runningActivity(sessions, processes, now)
    expect(activity.counts.claude).toBe(count)
    expect(activity.ids).toEqual(new Set(count ? [draft.id] : []))
  }
})

it('登记文件的目录和标题随本次启动生效，标题保留前 120 个字符', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-claude-busy-'))
  const nativeId = '12345678-1234-4123-8123-123456789abc'
  // ps 以 TZ=UTC 输出启动时间，夏令时回拨也不会让本地时间重复。
  const start = 'Sun Dec 6 02:00:00 2026'
  vi.stubEnv('TZ', 'Asia/Taipei')
  onTestFinished(() => vi.unstubAllEnvs())
  try {
    const dir = join(home, '.claude', 'sessions')
    await mkdir(dir, { recursive: true })
    const row = { pid: 42, sessionId: nativeId, status: 'busy', procStart: 'Sun Dec  6 02:00:00 2026' }
    await writeFile(join(dir, '42.json'), JSON.stringify({ ...row, cwd: '/项目 A', name: '🧪'.repeat(121) }))
    expect(await claudeRegistration(42, start, home)).toEqual({ nativeId, status: 'busy', cwd: '/项目 A', name: '🧪'.repeat(120) })
    expect(await claudeRegistration(42, 'Sun Dec 6 03:00:00 2026', home)).toBeUndefined()
    await writeFile(join(dir, '42.json'), JSON.stringify({ ...row, cwd: false, name: {} }))
    expect(await claudeRegistration(42, start, home)).toEqual({ nativeId, status: 'busy' })
  } finally { await rm(home, { recursive: true, force: true }) }
})

it('Claude 登记优先核对毫秒时间戳，缺失时按 UTC 核对 procStart，两者均容许两秒误差', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-claude-start-'))
  vi.stubEnv('TZ', 'Asia/Taipei')
  try {
    const dir = join(home, '.claude', 'sessions')
    await mkdir(dir, { recursive: true })
    const nativeId = '12345678-1234-4123-8123-123456789abc'
    const path = '/projects/test/' + nativeId + '.jsonl'
    const logs = new Map([[path, { path, configRoot: '/projects', product: 'claude' as const }]])
    const run = async (cmd: string, args: string[]) => {
      if (cmd.endsWith('/lsof')) return { stdout: '' }
      return { stdout: args.includes('-x') ? '42 1 S ?? /bin/claude' : '42 Sun Dec  6 01:57:42 2026 /bin/claude -p task' }
    }
    const sampled = Date.parse('2026-12-06T09:57:42+08:00')
    for (const [procStart, startedAt, linked] of [
      ['Sun Dec  6 09:57:42 2026', undefined, false], ['Sun Dec  6 09:57:42 2026', sampled + 2000, true],
      ['Sun Dec  6 01:57:42 2026', sampled - 2000, true], ['Sun Dec  6 01:57:42 2026', sampled - 2001, false],
      ['Sun Dec  6 01:57:42 2026', sampled + 2001, false], ['Sun Dec  6 01:57:42 2026', undefined, true],
      ['Sun Dec  6 01:57:40 2026', undefined, true], ['Sun Dec  6 01:57:44 2026', undefined, true],
      ['Sun Dec  6 01:57:39 2026', undefined, false], ['Sun Dec  6 01:57:45 2026', undefined, false],
    ] as const) {
      await writeFile(join(dir, '42.json'), JSON.stringify({ pid: 42, sessionId: nativeId, status: 'busy', procStart, startedAt }))
      const { claude } = await sampleProcesses(logs, run, (pid, started) => claudeRegistration(pid, started, home))
      expect(claude, procStart).toEqual([{ pid: 42, kind: 'cli', busy: true, ...(linked && { sessionId: 'claude:' + path }) }])
    }
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

const nativeId = '12345678-1234-4123-8123-123456789abc'
it.each([
  ['--output-format stream-json --verbose --input-format stream-json --effort=medium --model=test --permission-prompt-tool=stdio --resume=' + nativeId, true],
  ['--model test --effort high --permission-mode plan --resume ' + nativeId, true],
  // ps 抹掉了引号，正文类选项的值看不出在哪结束，遇到即停。
  ['--model test --allowedTools Read --resume ' + nativeId, false],
  ['--append-system-prompt 请看 --resume=' + nativeId, false], ['--append-system-prompt=请看 --resume=' + nativeId, false],
  ['-c 请看 --resume=' + nativeId, false], ['--name=排查 --resume=' + nativeId, false],
  ['--system-prompt-file /a --resume=' + nativeId, false], ['--plugin-dir=/a --resume=' + nativeId, false], ['--add-dir /a b --resume=' + nativeId, false],
  ['--session-id=' + nativeId.toUpperCase(), true], ['--x=y --session-id ' + nativeId, true], ['-r ' + nativeId, true],
  ['--verbose 请解释 --resume=' + nativeId, false], ['--print 分析这条命令 -r ' + nativeId, false],
  ['--verbose -- --session-id ' + nativeId, false], ['--model -- --resume=' + nativeId, false],
  ['--append-system-prompt --resume=' + nativeId, false], ['--model=--resume=' + nativeId, false],
  ['--session-id=' + nativeId + 'x', false], ['--resume x' + nativeId, false], ['exec resume ' + nativeId, false],
])('按选项边界解析会话号 %s', async (args, linked) => {
  const path = '/projects/' + nativeId + '.jsonl'
  const logs = new Map([[path, { path, configRoot: '/', product: 'claude' as const }]])
  const run = vi.fn(async (file: string, options: string[]) => ({ stdout: file.endsWith('/lsof') ? '' : options.includes('-x')
    ? '42 1 S ?? /bin/claude' : '42 Tue Dec 8 14:44:52 2026 /bin/claude ' + args }))
  const result = await sampleProcesses(logs, run, async () => undefined)
  expect(result?.claude[0]?.sessionId).toBe(linked ? 'claude:' + path : undefined)
  expect((run.mock.calls[1] as unknown[] | undefined)?.[2]).toMatchObject({ env: { TZ: 'UTC' } })
  if (!args.includes('--print')) {
    expect(result?.claude[0]?.busy).toBeUndefined()
    expect(run.mock.calls.map(([file]) => file)).toEqual(['/bin/ps', '/bin/ps'])
  }
})

it('日志移出清单后仍保留登记信息，缺少登记的进程从 lsof 及其缓存取得 cwd', async () => {
  const path = '/projects/' + nativeId + '.jsonl'
  const logs = new Map([[path, { path, configRoot: '/', product: 'claude' as const }]])
  const poll = createProcessPoller(async (file, args) => {
    if (args.includes('-x')) return { stdout: '42 1 S ?? /bin/claude\n43 1 S ?? /bin/claude' }
    if (file.endsWith('/ps')) return { stdout: [42, 43].map(pid => pid + ' Tue Dec 8 14:44:52 2026 /bin/claude -p').join('\n') }
    return { stdout: 'p43\nfcwd\nar\nn/项目 B\nf8\nau\nn' + path }
  }, async pid => pid === 42 ? { status: 'busy', nativeId, cwd: '/项目 A', name: '会话标题' } : undefined)
  const registered = { pid: 42, kind: 'cli', busy: true, cwd: '/项目 A', title: '会话标题' }
  const unregistered = { pid: 43, kind: 'cli', busy: true, cwd: '/项目 B' }
  const linked = [registered, unregistered].map(item => ({ ...item, sessionId: 'claude:' + path }))
  expect((await poll(() => logs))?.claude).toEqual(linked)
  expect((await poll(() => logs, true))?.claude).toEqual(linked)
  logs.clear()
  expect((await poll(() => logs))?.claude).toEqual([registered, unregistered])
})

it('整轮采样超时给所有等待方返回空值，下一轮可立即采样且迟到结果不覆盖新进程', async () => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const late = Promise.withResolvers<{ stdout: string }>()
  let first = true
  let signal: AbortSignal | undefined
  const poll = createProcessPoller(async (_file, args, options) => {
    expect(options.killSignal).toBe('SIGKILL')
    if (first) { first = false; signal = options.signal; return late.promise }
    return { stdout: args.includes('-x') ? '55 1 S ?? /bin/claude' : '55 Tue Dec 8 14:44:52 2026 /bin/claude' }
  }, async () => undefined)
  const waiters = [poll(), poll()]
  await vi.advanceTimersByTimeAsync(8000)
  expect(await Promise.all(waiters)).toEqual([null, null])
  expect(signal?.aborted).toBe(true)
  const fresh = await poll()
  expect(fresh?.claude).toEqual([{ pid: 55, kind: 'cli' }])
  late.resolve({ stdout: '' })
  await vi.advanceTimersByTimeAsync(0)
  expect(await poll()).toEqual(fresh)
  expect(vi.getTimerCount()).toBe(0)
})

it('requires a Codex writer lock or log from a monitored root even when the resume UUID looks unique', async () => {
  const uuid = '12345678-1234-4123-8123-123456789abc'
  const path = '/default/records/rollout-' + uuid + '.jsonl'
  const listed = path.replace('/records/', '/sessions/')
  const logs = new Map([[listed, { path, product: 'codex' as const, configRoot: '/default' }]])
  const lock = '/thread-writer-locks/' + uuid + '.lock'
  for (const [fd, match] of [['/unmonitored' + lock, false], ['', false], ['/default' + lock, true], [path, true]] as const) {
    const groups = await sampleProcesses(logs, async (cmd, args) => {
      if (cmd.endsWith('/lsof')) return { stdout: fd && 'p42\nf8\nau\nn' + fd }
      return { stdout: args.includes('-x') ? '42 1 S ?? /bin/codex' : '42 Sun Dec 6 10:00:00 2026 /bin/codex exec resume ' + uuid }
    })
    expect(groups.codex).toEqual([{ pid: 42, kind: 'cli', busy: true, ...(match && { sessionId: 'codex:' + listed }) }])
  }
})

it('associates a waiting interactive Codex tty with the lock in the correct CODEX_HOME without counting it as busy', async () => {
  const uuid = '12345678-1234-4123-8123-123456789abc'
  const logs = new Map(['/first', '/second'].map(root => {
    const path = root + '/sessions/rollout-' + uuid + '.jsonl'
    return [path, { path, configRoot: root, product: 'codex' as const }]
  }))
  const groups = await sampleProcesses(logs, async (cmd, args) => {
    if (cmd.endsWith('/lsof')) return { stdout: 'p42\nf7\nau\nn/second/thread-writer-locks/' + uuid + '.lock' }
    return { stdout: args.includes('-x') ? '42 1 S ttys003 /bin/codex' : '42 Sun Dec 6 10:00:00 2026 /bin/codex' }
  })
  expect(groups.codex).toEqual([{ pid: 42, kind: 'cli', terminal: true, sessionId: 'codex:/second/sessions/rollout-' + uuid + '.jsonl' }])
})

it('同一路径合并桌面校验，正反结果均按 plist 的 inode 和纳秒修改时间失效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-plist-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const contents = join(dir, 'Test.app/Contents')
  await mkdir(contents, { recursive: true })
  const plist = join(contents, 'Info.plist')
  const executable = join(contents, 'MacOS/ChatGPT')
  const time = new Date(1_800_000_000_000)
  await writeFile(plist, '')
  await utimes(plist, time, time)
  let identifier = 'com.openai.codex'
  const fields = vi.fn((args: string[]) => args.includes('CFBundleIdentifier') ? identifier : 'ChatGPT')
  const poll = createProcessPoller(async (file, args) => ({
    stdout: file.endsWith('/plutil') ? fields(args) : [5, 6].map(pid => pid + ' 1 S ?? ' + executable).join('\n'),
  }))
  const sample = async () => (await poll(undefined, true))!.codex.length
  expect(await sample()).toBe(2)
  expect(await sample()).toBe(2)
  expect(fields).toHaveBeenCalledTimes(2)
  identifier = 'other.app'
  await utimes(plist, time, new Date(time.getTime() + 1000))
  expect(await sample()).toBe(0)
  expect(await sample()).toBe(0)
  expect(fields).toHaveBeenCalledTimes(4)
  const previous = await stat(plist, { bigint: true })
  await writeFile(plist + '.new', '')
  await utimes(plist + '.new', time, new Date(time.getTime() + 1000))
  await rename(plist + '.new', plist)
  const next = await stat(plist, { bigint: true })
  expect(next.mtimeNs).toBe(previous.mtimeNs)
  expect(next.ino).not.toBe(previous.ino)
  identifier = 'com.openai.codex'
  expect(await sample()).toBe(2)
  expect(fields).toHaveBeenCalledTimes(6)
})

it('慢采样完成后三秒内共用快照，只查匹配 PID，按进程启动时间和仍授权的日志复用 lsof', async () => {
  vi.useFakeTimers({ now: 1000 })
  onTestFinished(() => vi.useRealTimers())
  const logs = new Map(['/one', '/two'].map(path => [path, { path, configRoot: '/', product: 'codex' as const }]))
  let pids = [10, 11]
  let start = 5
  let idle = false
  const details = vi.fn((ids: string) => ids.split(',').map(id =>
    id + ' Sun Dec  ' + (id === '10' ? start : 5) + ' 10:00:00 2026 /bin/codex' + (idle ? '' : ' exec task')).join('\n'))
  const fds = vi.fn((ids: string) => ids.split(',').map(id => 'p' + id + '\nf7\nau\nn' + (id === '10' && logs.has('/one') ? '/one' : '/two')).join('\n'))
  const first = Promise.withResolvers<void>()
  const run = vi.fn(async (file: string, args: string[]) => {
    if (args.includes('-x')) {
      await first.promise
      return { stdout: [...pids.map(id => id + ' 1 S ?? /bin/codex'), '12 1 S ?? /bin/zsh'].join('\n') }
    }
    const ids = args[args.indexOf('-p') + 1]!
    if (file.endsWith('/ps')) expect(args).toEqual(['-ww', '-p', ids, '-o', 'pid=,lstart=,command='])
    return { stdout: file.endsWith('/lsof') ? fds(ids) : details(ids) }
  })
  const poll = createProcessPoller(run, async () => undefined)
  const sample = () => poll(() => logs)
  const pending = [sample(), sample()]
  vi.advanceTimersByTime(4500)
  first.resolve()
  await Promise.all(pending)
  expect(run).toHaveBeenCalledTimes(3)
  expect(details.mock.calls).toEqual([['10,11']])
  vi.advanceTimersByTime(2999)
  await sample()
  expect(run).toHaveBeenCalledTimes(3)
  vi.advanceTimersByTime(1)
  pids = [10, 11, 13]
  expect((await sample())!.codex.map(item => item.sessionId)).toEqual(['codex:/one', 'codex:/two', 'codex:/two'])
  expect(fds.mock.calls).toEqual([['10,11'], ['13']])
  start++
  vi.advanceTimersByTime(3000)
  await sample()
  expect(fds.mock.calls).toEqual([['10,11'], ['13'], ['10']])
  logs.delete('/one')
  expect((await sample())!.codex[0]?.sessionId).toBeUndefined()
  vi.advanceTimersByTime(3000)
  expect((await sample())!.codex[0]?.sessionId).toBe('codex:/two')
  expect(fds.mock.calls).toEqual([['10,11'], ['13'], ['10'], ['10']])
  idle = true
  vi.advanceTimersByTime(3000)
  expect((await sample())!.codex[0]?.sessionId).toBeUndefined()
  idle = false
  vi.advanceTimersByTime(3000)
  expect((await sample())!.codex[0]?.sessionId).toBe('codex:/two')
  expect(fds.mock.calls.at(-1)).toEqual(['10,11,13'])
  expect(fds).toHaveBeenCalledTimes(5)
})

it('同批 PID 部分退出仍使用剩余结果，未关联的进程在发现新日志后重新核对', async () => {
  const logs = new Map<string, { path: string; configRoot: string; product: 'codex' }>()
  let fds = 0
  const poll = createProcessPoller(async (file, args) => {
    if (args.includes('-x')) return { stdout: '40 1 S ?? /bin/codex\n41 1 S ?? /bin/codex' }
    if (file.endsWith('/ps')) throw Object.assign(new Error('进程已退出'), { code: 1, stdout: '41 Sun Dec 6 10:00:00 2026 /bin/codex exec' })
    fds++
    expect(args[2]).toBe('41')
    return { stdout: 'p41\nf7\nau\nn/session' }
  })
  const sample = async () => (await poll(() => logs, true))!.codex
  expect((await sample())[1]).toEqual({ pid: 41, kind: 'cli', busy: true })
  await sample()
  expect(fds).toBe(1)
  logs.set('/session', { path: '/session', configRoot: '/', product: 'codex' })
  expect((await sample())[1]?.sessionId).toBe('codex:/session')
  expect(fds).toBe(2)
})

it('相同 PID 在已有日志间切换时三十秒后更新，首次空句柄三秒后再查', async () => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const logs = new Map(['/a', '/b'].map(path => [path, { path, configRoot: '/', product: 'codex' as const }]))
  let file = ''
  const fds = vi.fn(() => ({ stdout: 'p42\nf7\nau\nn' + file }))
  const poll = createProcessPoller(async (cmd, args) => cmd.endsWith('/lsof') ? fds() : { stdout: args.includes('-x')
    ? '42 1 S ttys001 /bin/codex' : '42 Sun Dec 6 10:00:00 2026 /bin/codex' })
  const sample = async () => (await poll(() => logs, true))!.codex[0]?.sessionId
  expect(await sample()).toBeUndefined()
  file = '/a'
  vi.advanceTimersByTime(2999)
  expect(await sample()).toBeUndefined()
  vi.advanceTimersByTime(1)
  expect(await sample()).toBe('codex:/a')
  file = '/b'
  vi.advanceTimersByTime(29_999)
  expect(await sample()).toBe('codex:/a')
  vi.advanceTimersByTime(1)
  expect(await sample()).toBe('codex:/b')
  expect(fds).toHaveBeenCalledTimes(3)
})

it('批量 ps 隔离输出溢出的批次，其余已匹配进程仍有详情', async () => {
  const pids = Array.from({ length: 97 }, (_, i) => i + 20)
  const batches: number[][] = []
  const poll = createProcessPoller(async (cmd, args) => {
    if (args.includes('-x')) return { stdout: '9 1 S ?? /bin/zsh\n' + pids.map(id => id + ' 1 S ttys001 /bin/codex').join('\n') }
    if (cmd.endsWith('/lsof')) return { stdout: '' }
    const batch = args[args.indexOf('-p') + 1]!.split(',').map(Number)
    batches.push(batch)
    if (batch.includes(60)) throw Object.assign(new Error('输出超限'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
    return { stdout: batch.map(id => id + ' Sun Dec 6 10:00:00 2026 /bin/codex exec').join('\n') }
  })
  const sample = (await poll())!
  expect(batches.flat()).toEqual(pids)
  expect(batches.length).toBeGreaterThan(2)
  const failed = batches.find(batch => batch.includes(60))!
  expect(sample.codex.filter(p => p.busy && p.terminal).map(p => p.pid)).toEqual(pids.filter(id => !failed.includes(id)))
})
