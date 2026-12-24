import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { EffectLogUsage, GroupLogUsage, LogUsage, originOf, copyOriginsOf, type EffectLogWindow, type UsageLog } from '../../src/main/log-usage.ts'
import { GenerationMonitor } from '../../src/main/generation-monitor.ts'
import { pinCodexHomeAsync, type CodexHomeGrant } from '../../src/main/codex-home-grant.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import { taskOwners, taskParts } from '../../src/shared/group-tasks.ts'

const now = new Date(2026, 11, 16, 15).getTime()
const hour = 3_600_000
const row = (value: object) => JSON.stringify(value) + '\n'
const at = (time: number) => new Date(time).toISOString()
const claude = (id: string, time: number, tokens: number, cwd = '/work/甲') => row({ type: 'assistant', timestamp: at(time), cwd,
  message: { id, usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: tokens - 6 } } })
const codex = (time: number, total: number, last: number) => row({ type: 'event_msg', timestamp: at(time),
  payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: last } } } })
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-log-usage-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}
async function log(agent: UsageLog['agent'], path: string, created: number): Promise<UsageLog> {
  const info = await stat(path, { bigint: true })
  return { id: agent + ':' + path, agent, path, home: '/h', dev: String(info.dev), ino: String(info.ino), mtime: now, created }
}

it('Claude 同一条回复只算一次并取最大值，续接抄来的旧回复算在最早的会话，追加只补新增', async () => {
  const dir = await home(), first = join(dir, '一.jsonl'), second = join(dir, '二.jsonl')
  await writeFile(first, row({ type: 'user', cwd: '/work/甲', message: { content: '正文里写着 "usage" 也不算' } })
    + claude('旧', now - 8 * 24 * hour, 900) + claude('昨天', now - 24 * hour, 100) + claude('流', now - hour, 10) + claude('流', now - hour, 50))
  await writeFile(second, claude('流', now - hour, 50, '/work/乙') + claude('新', now - hour, 7, '/work/乙'))
  const usage = new LogUsage()
  const read = async () => usage.read({ logs: [await log('claude', second, 2), await log('claude', first, 1)], now })
  const one = { id: 'claude:' + first, agent: 'claude', cwd: '/work/甲', today: 50, week: 150 }
  const two = { id: 'claude:' + second, agent: 'claude', cwd: '/work/乙', today: 7, week: 7 }
  expect(await read()).toEqual({ sessions: [one, two], partial: false })
  // 半行先不算，写完整了再算。
  const added = claude('追加', now - hour, 30, '/work/乙')
  await appendFile(second, added.slice(0, 40))
  expect((await read()).sessions).toEqual([one, two])
  await appendFile(second, added.slice(40))
  expect((await read()).sessions).toEqual([one, { ...two, today: 37, week: 37 }])
  // 日志改写后从头重算，不留旧数字。
  await writeFile(second, claude('改写', now - hour, 2000, '/work/乙') + claude('改写二', now - hour, 11, '/work/乙'))
  expect((await read()).sessions).toEqual([one, { ...two, today: 2011, week: 2011 }])
})

it('Codex 按累计数的增量算，重复上报不重算，累计数回退时只认本次用量', async () => {
  const dir = await home(), path = join(dir, 'rollout-一.jsonl')
  await writeFile(path, row({ type: 'session_meta', payload: { cwd: '/work/甲' } }) + codex(now - 30 * hour, 100, 100)
    + codex(now - hour, 160, 60) + codex(now - hour, 160, 60) + codex(now - hour, 20, 20) + codex(now - hour, 50, 30))
  expect((await new LogUsage().read({ logs: [await log('codex', path, 1)], now })).sessions)
    .toEqual([{ id: 'codex:' + path, agent: 'codex', cwd: '/work/甲', today: 110, week: 210 }])
})

it('没有换行的完整末行、毫秒时间戳都计入，缺日期时说明不完整，原地改写后重算', async () => {
  const dir = await home(), path = join(dir, '一.jsonl')
  const numeric = JSON.stringify({ ...JSON.parse(claude('数字', now - hour, 20)), timestamp: now - hour })
  await writeFile(path, claude('甲', now - hour, 10) + numeric)
  const usage = new LogUsage()
  const read = async () => usage.read({ logs: [await log('claude', path, 1)], now })
  expect(await read()).toMatchObject({ sessions: [{ today: 30 }], partial: false })
  await appendFile(path, '\n' + JSON.stringify({ ...JSON.parse(claude('缺日期', now, 40)), timestamp: undefined }) + '\n' + claude('乙', now - hour, 50))
  expect(await read()).toMatchObject({ sessions: [{ today: 80 }], partial: true })
  const text = await readFile(path, 'utf8')
  await writeFile(path, text.replace('"cache_read_input_tokens":14', '"cache_read_input_tokens":74').replace('"cache_read_input_tokens":4,', '"cache_read_input_tokens":4,'))
  expect(await read()).toMatchObject({ sessions: [{ today: 140 }] })
})

it('Codex 同一会话的副本和归档只算一次，不同目录分开算，链接和换掉的目录不读', async () => {
  const dir = await realpath(await home()), archived = join(dir, 'archived_sessions'), live = join(dir, 'rollout-甲.jsonl')
  const text = row({ type: 'session_meta', payload: { id: '同一个', cwd: '/work/甲' } }) + codex(Date.now() - 1000, 40, 40)
  const other = join(dir, '别处')
  await mkdir(join(other, 'archived_sessions'), { recursive: true })
  await writeFile(join(other, 'archived_sessions', 'rollout-外.jsonl'), text.replace('同一个', '外面的'))
  await writeFile(live, text)
  const listed = { ...await log('codex', live, 1), home: dir, mtime: Date.now() }
  const info = await stat(dir, { bigint: true })
  const archive = { home: dir, dev: String(info.dev), ino: String(info.ino) }
  const usage = new LogUsage()
  const read = (logs = [listed], from = archive) => usage.read({ logs, archive: from, now: Date.now() })
  expect(await read()).toMatchObject({ sessions: [{ id: 'codex:' + live, week: 40 }], partial: false })
  await mkdir(archived)
  await writeFile(join(archived, 'rollout-甲.jsonl'), text)
  await symlink(join(other, 'archived_sessions', 'rollout-外.jsonl'), join(archived, 'rollout-链接.jsonl'))
  expect((await read()).sessions).toMatchObject([{ week: 40 }])
  expect((await read([listed, { ...listed, id: 'codex:另一目录', home: other }])).sessions.map(item => item.week)).toEqual([40, 40])
  // 搬进归档后，清单里的旧位置读不到，归档里的同一份照算。
  await rm(live)
  expect(await read()).toMatchObject({ sessions: [{ id: 'codex:' + join(archived, 'rollout-甲.jsonl'), week: 40 }], partial: true })
  // 归档目录或主目录换成指向别处的链接，一条也不读。
  await rm(archived, { recursive: true })
  await symlink(join(other, 'archived_sessions'), archived)
  expect((await read([])).sessions).toEqual([])
  expect(await read([], { ...archive, ino: '1' })).toEqual({ sessions: [], partial: true })
})

it('归档只看当前主目录，设了别的主目录就不读 ~/.codex 的归档，个别日志不可读时其余照算', async () => {
  const dir = await realpath(await home()), old = join(dir, '.codex'), primary = join(dir, '主目录')
  for (const root of [old, primary]) for (const name of ['sessions/2026/12/16', 'archived_sessions']) await mkdir(join(root, name), { recursive: true })
  const text = (id: string) => row({ type: 'session_meta', payload: { id, cwd: '/work/' + id } }) + codex(Date.now() - 1000, 40, 40)
  for (const root of [old, primary]) {
    const name = root === old ? '旧' : '主'
    await writeFile(join(root, 'sessions/2026/12/16', `rollout-2026-12-16T00-00-00-${name}.jsonl`), text(name))
    await writeFile(join(root, 'archived_sessions', `rollout-${name}归档.jsonl`), text(name + '归档'))
  }
  const read = async (homes: CodexHomeGrant[]) => {
    const monitor = new GenerationMonitor(undefined, { CODEX_HOME: primary }, dir, undefined, homes)
    const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), dir)
    try { return (await reader.projects(async () => ({ ...await monitor.usageLogs(['codex']), antigravity: false })))?.sessions.map(item => item.cwd).sort() }
    finally { await monitor.close(); await reader.close() }
  }
  expect(await read([await pinCodexHomeAsync(old)])).toEqual(['/work/主', '/work/主归档', '/work/旧'])
  expect(await read([])).toEqual(['/work/主', '/work/主归档'])
  // 统计途中改了主目录，旧主目录的归档不交付。
  await writeFile(join(old, 'config.toml'), `CODEX_HOME = "${primary}"\n`)
  const monitor = new GenerationMonitor(undefined, {}, dir, undefined, [])
  onTestFinished(() => monitor.close())
  const source = await monitor.usageLogs(['codex'])
  expect(source.archive?.home).toBe(primary)
  expect(await source.verify()).toBe(true)
  await writeFile(join(old, 'config.toml'), '\n')
  expect(await source.verify()).toBe(false)
})

it('统计途中撤销目录授权，旧结果作废，等着的请求按新授权重算', async () => {
  const dir = await realpath(await home()), path = join(dir, '一.jsonl')
  await writeFile(path, claude('甲', Date.now() - 1000, 10))
  const listed = { ...await log('claude', path, 1), mtime: Date.now() }
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), dir)
  onTestFinished(() => reader.close())
  const source = { logs: [listed], antigravity: false, incomplete: false, verify: async () => true }
  let calls = 0
  // 第一次在交付前撤销，第二次清单里已经没有这个目录。
  const load = vi.fn(async () => ++calls === 1 ? { ...source, verify: async () => { reader.resetProjects(); return true } } : { ...source, logs: [] })
  const first = reader.projects(load)
  expect(reader.projects(load)).toBe(first)
  expect((await first)?.sessions).toEqual([])
  expect(load).toHaveBeenCalledTimes(2)
  // 扫描开始后立刻撤销，线程中断后也重算。
  calls = 0
  const interrupted = vi.fn(async () => { if (++calls === 1) { setImmediate(() => reader.resetProjects()); return source } return { ...source, logs: [] } })
  expect((await reader.projects(interrupted))?.sessions).toEqual([])
  // 复核不通过就不交付。
  expect(await reader.projects(async () => ({ ...source, verify: async () => false }))).toBeNull()
  expect((await reader.projects(async () => source))?.sessions).toMatchObject([{ today: 10 }])
})

it('Antigravity 按会话给出项目目录，和日志用量一起返回，定时采样不受影响', async () => {
  const dir = await home(), conversations = join(dir, '.gemini/antigravity-cli/conversations')
  await mkdir(conversations, { recursive: true })
  const enc = (n: number): number[] => n < 128 ? [n] : [n % 128 + 128, ...enc(Math.floor(n / 128))]
  const integer = (n: number, value: number) => [...enc(n * 8), ...enc(value)]
  const nested = (n: number, value: number[]) => [...enc(n * 8 + 2), ...enc(value.length), ...value]
  const seconds = Math.floor(Date.now() / 1000) - 1
  const db = new DatabaseSync(join(conversations, 'aaaa.db'))
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)')
  db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(Buffer.from(nested(1, [...nested(4, integer(2, 73)), ...nested(9, nested(4, integer(1, seconds)))])))
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', Buffer.from(nested(1, nested(1, [...Buffer.from('file:///work/%E7%94%B2')]))))
  db.close()
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), dir, () => ({ text: Promise.resolve('{"entries":[]}'), kill() {} }))
  onTestFinished(() => reader.close())
  const load = (antigravity: boolean) => async () => ({ logs: [], antigravity, incomplete: false, verify: async () => true })
  const [usage, projects] = await Promise.all([reader.read(), reader.projects(load(true))])
  expect(usage.antigravity).toMatchObject({ state: 'ok', tokens: 73 })
  expect(projects).toMatchObject({ sessions: [{ id: 'antigravity-cli:aaaa', agent: 'antigravity', cwd: '/work/甲', week: 73 }], partial: false })
  expect((await reader.projects(load(false)))?.sessions).toEqual([])
})

it('副本和已删除副本的 Claude、Codex、Antigravity 用量都算回原项目目录', async () => {
  const dir = await realpath(await home())
  const projectDir = join(dir, 'work/网店')
  const liveCopy = join(dir, '.agent-monitor/copies/1/网店')
  const deletedCopy = join(dir, '.agent-monitor/copies/2/网店')
  // liveCopy 存在，deletedCopy 故意不创建以模拟已经删掉的副本。
  await mkdir(liveCopy, { recursive: true })
  const copies = copyOriginsOf({
    'cg-1': { dir: projectDir },
    'thing:1': {
      dir: liveCopy,
      thing: { parent: 'cg-1', title: '修登录', state: 'open', openedAt: now - hour, copy: liveCopy, branch: 't/1', base: 'a' },
    },
    'thing:2': {
      dir: deletedCopy,
      thing: { parent: 'cg-1', title: '改结账', state: 'dropped', openedAt: now - 2 * hour, copy: deletedCopy, branch: 't/2', base: 'a' },
    },
  })

  expect(originOf(liveCopy, copies)).toBe(projectDir)
  expect(originOf(join(liveCopy, 'packages/web'), copies)).toBe(projectDir)
  expect(originOf(deletedCopy, copies)).toBe(projectDir)
  expect(originOf(join(deletedCopy, '.claude/worktrees/甲'), copies)).toBe(projectDir)

  // Claude 和 Codex 日志指向活跃副本和已删除副本时，cwd 都还原为原项目目录。
  const claudeFile = join(dir, 'claude-copy.jsonl')
  const codexFile = join(dir, 'codex-deleted.jsonl')
  await writeFile(claudeFile, claude('r1', now - hour, 120, join(liveCopy, 'src')))
  await writeFile(codexFile, row({ type: 'session_meta', payload: { id: 'c-del', cwd: deletedCopy } }) + codex(now - hour, 80, 80))
  const usage = new LogUsage()
  const res = await usage.read({
    logs: [await log('claude', claudeFile, 1), await log('codex', codexFile, 2)],
    copies,
    now,
  })
  expect(res.sessions).toEqual([
    { id: 'claude:' + claudeFile, agent: 'claude', cwd: projectDir, today: 120, week: 120 },
    { id: 'codex:' + codexFile, agent: 'codex', cwd: projectDir, today: 80, week: 80 },
  ])

  // Antigravity 会话指向已删除副本目录时，经 worker 也会还原为原项目目录。
  const conversations = join(dir, '.gemini/antigravity-cli/conversations')
  await mkdir(conversations, { recursive: true })
  const enc = (n: number): number[] => n < 128 ? [n] : [n % 128 + 128, ...enc(Math.floor(n / 128))]
  const integer = (n: number, value: number) => [...enc(n * 8), ...enc(value)]
  const nested = (n: number, value: number[]) => [...enc(n * 8 + 2), ...enc(value.length), ...value]
  const seconds = Math.floor(Date.now() / 1000) - 1
  const db = new DatabaseSync(join(conversations, 'bbbb.db'))
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)')
  db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(Buffer.from(nested(1, [...nested(4, integer(2, 95)), ...nested(9, nested(4, integer(1, seconds)))])))
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', Buffer.from(nested(1, nested(1, [...Buffer.from('file://' + encodeURI(deletedCopy))]))))
  db.close()
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), dir, () => ({ text: Promise.resolve('{"entries":[]}'), kill() {} }))
  onTestFinished(() => reader.close())
  const projects = await reader.projects(async () => ({ logs: [], antigravity: true, copies, incomplete: false, verify: async () => true }))
  expect(projects).toMatchObject({ sessions: [{ id: 'antigravity-cli:bbbb', agent: 'antigravity', cwd: projectDir, week: 95 }], partial: false })
})

it('群用量统计里重复传入同一份派活日志只算一遍', async () => {
  const dir = await home(), path = join(dir, 'events.jsonl')
  await writeFile(path, row({ step_update: { step_id: 1, usage: { input_tokens: 30, cache_read_tokens: 10, output_tokens: 5 } } }))
  const info = await stat(path, { bigint: true })
  const entry = {
    agent: 'antigravity' as const,
    path,
    dev: String(info.dev),
    ino: String(info.ino),
    session: 's-1',
    startedAt: now - 10_000,
    endedAt: now - 5_000,
  }
  const usage = new GroupLogUsage().read({
    key: 'cg-1',
    now,
    sessions: ['s-1'],
    parts: [{ id: 'p-1', startedAt: now - 20_000 }],
    logs: [entry, { ...entry }],
  })
  expect(usage.today).toEqual({ antigravity: 45 })
  expect(usage.tasks.get('p-1')).toEqual({ antigravity: 45 })
})

it('成效用量按派活起止时间截取增量，排除派活前与只读或临时目录挡板时段', async () => {
  const dir = await home()
  const rollout = join(dir, 'rollout-t1.jsonl')
  const t0 = now - 60_000
  // 派活前累计 100；活 1 (t0..t0+10s) 增量 40 + 交界 500ms 内增量 10；只读续接挡板 (t0+15s..t0+25s) 增量 500；挡板后越界增量 200；续接活 1 (t0+30s..t0+40s) 增量 25。
  await writeFile(rollout,
    row({ type: 'session_meta', payload: { id: 't1', cwd: '/work/demo' } })
    + codex(t0 - 5_000, 100, 100)
    + codex(t0 + 2_000, 140, 40)
    + codex(t0 + 10_500, 150, 10)
    + codex(t0 + 12_000, 180, 30)
    + codex(t0 + 20_000, 680, 500)
    + codex(t0 + 27_000, 880, 200)
    + codex(t0 + 35_000, 905, 25))
  const info = await stat(rollout, { bigint: true })
  const base = { agent: 'codex' as const, session: 't1', path: rollout, dev: String(info.dev), ino: String(info.ino) }
  const usage = new EffectLogUsage()
  const res = usage.read({
    logs: [
      { ...base, job: 'job-1', startedAt: t0, endedAt: t0 + 10_000 },
      { ...base, startedAt: t0 + 15_000, endedAt: t0 + 25_000 },
      { ...base, job: 'job-1', startedAt: t0 + 30_000, endedAt: t0 + 40_000 },
    ],
  })
  expect(res).toEqual({ totals: { 'job-1': 75 }, incomplete: [] })

  // 即使前段有效派活缺少 endedAt，紧随其后的挡板窗口也会截断，不把只读时段算进有效活。
  const truncated = usage.read({
    logs: [
      { ...base, job: 'job-1', startedAt: t0 },
      { ...base, startedAt: t0 + 15_000, endedAt: t0 + 25_000 },
    ],
  })
  // t0+2s(40) + t0+10.5s(10) + t0+12s(30) = 80；t0+20s(500) 被挡板吞掉；t0+27s 和 t0+35s 都在挡板 endedAt+1s 之后不归任何窗口。
  expect(truncated).toEqual({ totals: { 'job-1': 80 }, incomplete: [] })
})

it('成效用量跨多份日志对同会话重复步骤去重，打回换会话时一份日志只归一件活', async () => {
  const dir = await home()
  const agyTry = join(dir, 'agy-try1.jsonl')
  const agyRoot = join(dir, 'agy-root.jsonl')
  const agyOther = join(dir, 'agy-other-session.jsonl')
  const t0 = now - 60_000
  // 同会话 s1 的 step_id=1 出现在 try-1 和 root 两份日志里，应只算一次并取较大值 50；step_id=2 正常累加 70 -> 合计 120。
  await writeFile(agyTry,
    row({ conversation_id: 's1', timestamp: at(t0 + 1_000), step_update: { step_id: 1, usage: { input_tokens: 40, cache_read_tokens: 0, output_tokens: 0 } } }))
  await writeFile(agyRoot,
    row({ conversation_id: 's1', timestamp: at(t0 + 1_000), step_update: { step_id: 1, usage: { input_tokens: 50, cache_read_tokens: 0, output_tokens: 0 } } })
    + row({ conversation_id: 's1', timestamp: at(t0 + 3_000), step_update: { step_id: 2, usage: { input_tokens: 60, cache_read_tokens: 5, output_tokens: 5 } } }))
  // 打回换了新会话 s2，step_id=1 与 s1 不是同一会话，不应被误去重。
  await writeFile(agyOther,
    row({ conversation_id: 's2', timestamp: at(t0 + 5_000), step_update: { step_id: 1, usage: { input_tokens: 30, cache_read_tokens: 0, output_tokens: 0 } } }))

  // Codex 打回换会话：活 1 用 t1 (t0..t0+10s)，活 2 打回前 try-1 用 t1、主日志换 t2 (t0+20s..t0+30s)，同一 rollout-t1 不双计。
  const rolloutT1 = join(dir, 'rollout-t1.jsonl')
  const rolloutT2 = join(dir, 'rollout-t2.jsonl')
  await writeFile(rolloutT1,
    row({ type: 'session_meta', payload: { id: 't1', cwd: '/work/demo' } })
    + codex(t0 + 2_000, 100, 100)
    + codex(t0 + 22_000, 160, 60))
  await writeFile(rolloutT2,
    row({ type: 'session_meta', payload: { id: 't2', cwd: '/work/demo' } })
    + codex(t0 + 26_000, 200, 200))

  const win = async (agent: EffectLogWindow['agent'], session: string, path: string, job: string, startedAt: number, endedAt: number): Promise<EffectLogWindow> => {
    const info = await stat(path, { bigint: true })
    return { agent, session, path, dev: String(info.dev), ino: String(info.ino), job, startedAt, endedAt }
  }
  const res = new EffectLogUsage().read({
    logs: [
      await win('antigravity', 's1', agyTry, 'agy-job', t0, t0 + 10_000),
      await win('antigravity', 's1', agyRoot, 'agy-job', t0, t0 + 10_000),
      await win('antigravity', 's2', agyOther, 'agy-job', t0, t0 + 10_000),
      await win('codex', 't1', rolloutT1, 'codex-1', t0, t0 + 10_000),
      await win('codex', 't1', rolloutT1, 'codex-2', t0 + 20_000, t0 + 30_000),
      await win('codex', 't2', rolloutT2, 'codex-2', t0 + 20_000, t0 + 30_000),
    ],
  })
  expect(res).toEqual({
    totals: { 'agy-job': 150, 'codex-1': 100, 'codex-2': 260 },
    incomplete: [],
  })

  // 无时间戳的 Antigravity 日志被两件活同时引用时，每条步骤只归最早一件活，不双计。
  const noTs = join(dir, 'agy-no-ts.jsonl')
  await writeFile(noTs, row({ conversation_id: 's3', step_update: { step_id: 1, usage: { input_tokens: 90 } } }))
  const noTsInfo = await stat(noTs, { bigint: true })
  const shared = new EffectLogUsage().read({
    logs: [
      { agent: 'antigravity', session: 's3', path: noTs, dev: String(noTsInfo.dev), ino: String(noTsInfo.ino), job: 'a', startedAt: t0, endedAt: t0 + 10_000 },
      { agent: 'antigravity', session: 's3', path: noTs, dev: String(noTsInfo.dev), ino: String(noTsInfo.ino), job: 'b', startedAt: t0 + 20_000, endedAt: t0 + 30_000 },
    ],
  })
  expect(shared).toEqual({ totals: { a: 90 }, incomplete: [] })
})

it('成效用量在日志缺失、软链、单行超限或整文件超限时标不完整且不给部分用量', async () => {
  const dir = await home()
  const t0 = now - 60_000
  const good = join(dir, 'good.jsonl')
  const bigLine = join(dir, 'big-line.jsonl')
  const bigTail = join(dir, 'big-tail.jsonl')
  const bigFile = join(dir, 'big-file.jsonl')
  const realTarget = join(dir, 'real-target.jsonl')
  const sym = join(dir, 'sym.jsonl')
  await writeFile(good, row({ conversation_id: 'ok', timestamp: at(t0 + 1_000), step_update: { step_id: 1, usage: { input_tokens: 50 } } }))
  await writeFile(bigLine, '{"pad":"' + 'x'.repeat(300) + '"}\n' + row({ conversation_id: 'l', timestamp: at(t0 + 1_000), step_update: { step_id: 1, usage: { input_tokens: 50 } } }))
  await writeFile(bigTail, '{"pad":"' + 'y'.repeat(300) + '"}')
  await writeFile(bigFile, row({ conversation_id: 'f', timestamp: at(t0 + 1_000), step_update: { step_id: 1, usage: { input_tokens: 50 } } }) + ' '.repeat(1200))
  await writeFile(realTarget, row({ conversation_id: 'sym', timestamp: at(t0 + 1_000), step_update: { step_id: 1, usage: { input_tokens: 50 } } }))
  await symlink(realTarget, sym)

  const make = async (path: string, job?: string): Promise<EffectLogWindow> => {
    const info = await stat(path, { bigint: true })
    return { agent: 'antigravity', path, dev: String(info.dev), ino: String(info.ino), ...(job && { job }), startedAt: t0, endedAt: t0 + 10_000 }
  }
  const usage = new EffectLogUsage({ maxLine: 200, maxFileBytes: 1000 })
  const res = usage.read({
    logs: [
      await make(good, 'ok-job'),
      // 同一件活有一份可读日志和一份缺失日志：整件活必须标不完整且不给部分用量。
      await make(good, 'missing-job'),
      { agent: 'antigravity', path: join(dir, 'gone.jsonl'), dev: '1', ino: '2', job: 'missing-job', startedAt: t0, endedAt: t0 + 10_000 },
      await make(bigLine, 'line-limit-job'),
      await make(bigTail, 'tail-limit-job'),
      await make(bigFile, 'file-limit-job'),
      await make(sym, 'sym-job'),
      // 仅挡板窗口引用的缺失日志不污染其他有效活。
      { agent: 'antigravity', path: join(dir, 'gone-excluded.jsonl'), dev: '1', ino: '3', startedAt: t0, endedAt: t0 + 10_000 },
    ],
  })
  expect(res.totals).toEqual({ 'ok-job': 50 })
  expect(res.incomplete.sort()).toEqual(['file-limit-job', 'line-limit-job', 'missing-job', 'sym-job', 'tail-limit-job'])
})

it('群用量按 activeAt 和 activeOrder 归属，旧事恢复后互不串算，旧格式请求仍可照常读', async () => {
  const dir = await home()
  const t0 = now - 60_000
  const claudeFile = join(dir, 'claude.jsonl')
  const codexFile = join(dir, 'codex.jsonl')
  await writeFile(claudeFile,
    claude('a-1', t0 + 2_000, 100, '/work/demo')
    + claude('b-1', t0 + 15_000, 200, '/work/demo')
    + claude('a-2', t0 + 35_000, 400, '/work/demo'))
  await writeFile(codexFile,
    row({ type: 'session_meta', payload: { id: 'c1', cwd: '/work/demo' } })
    + codex(t0 + 12_000, 300, 300)
    + codex(t0 + 32_000, 800, 500))
  const cInfo = await stat(claudeFile, { bigint: true })
  const xInfo = await stat(codexFile, { bigint: true })
  const logs = [
    { agent: 'claude' as const, path: claudeFile, dev: String(cInfo.dev), ino: String(cInfo.ino) },
    { agent: 'codex' as const, path: codexFile, dev: String(xInfo.dev), ino: String(xInfo.ino), session: 's-1', startedAt: t0 + 11_000, endedAt: t0 + 14_000 },
    { agent: 'codex' as const, path: codexFile, dev: String(xInfo.dev), ino: String(xInfo.ino), session: 's-1', startedAt: t0 + 31_000, endedAt: t0 + 34_000 },
  ]
  const reader = new GroupLogUsage()
  // 旧格式只传 startedAt 时照常读取并写入内存缓存。
  const legacy = reader.read({
    key: 'cg-1',
    now,
    sessions: ['s-1'],
    parts: [{ id: 'a', startedAt: t0 }, { id: 'b', startedAt: t0 + 10_000 }],
    logs,
  })
  expect(legacy.tasks.get('a')).toEqual({ claude: 100 })
  expect(legacy.tasks.get('b')).toEqual({ claude: 600, codex: 800 })

  // 复用缓存并带上 activeAt/activeOrder：甲恢复后乙的用量不算给甲，甲恢复后的用量也不算给乙。
  const split = reader.read({
    key: 'cg-1',
    now,
    sessions: ['s-1'],
    parts: [
      { id: 'b', startedAt: t0 + 10_000, activeAt: [t0 + 10_000], activeOrder: [2] },
      { id: 'a', startedAt: t0, activeAt: [t0, t0 + 30_000], activeOrder: [0, 4] },
    ],
    logs,
  })
  expect(split.tasks.get('a')).toEqual({ claude: 500, codex: 500 })
  expect(split.tasks.get('b')).toEqual({ claude: 200, codex: 300 })

  // 同毫秒切换时按 activeOrder 归属，不按数组顺序错算。
  const sameMs = join(dir, 'same-ms.jsonl')
  await writeFile(sameMs, claude('s-1', t0 + 10_000, 77, '/work/demo'))
  const sInfo = await stat(sameMs, { bigint: true })
  const ordered = reader.read({
    key: 'cg-2',
    now,
    sessions: ['s-1'],
    parts: [
      { id: 'b', startedAt: t0 + 10_000, activeAt: [t0 + 10_000], activeOrder: [2] },
      { id: 'a', startedAt: t0, activeAt: [t0, t0 + 10_000], activeOrder: [0, 1] },
    ],
    logs: [{ agent: 'claude' as const, path: sameMs, dev: String(sInfo.dev), ino: String(sInfo.ino) }],
  })
  expect(ordered.tasks.get('b')).toEqual({ claude: 77 })
  expect(ordered.tasks.get('a')).toBeUndefined()
})

it.each([true, false])('分工改判归属后，重算同一份回复和派活日志跟着原话走，上一件已总结 %s', async closed => {
  const dir = await home(), lead = join(dir, '主会话'), worker = join(dir, '派活')
  const base = now - 10_000, reader = new GroupLogUsage()
  await writeFile(lead, claude('回答', base + 4500, 80))
  await writeFile(worker, codex(base + 4600, 250, 250))
  const run = { id: '派活', startedAt: base + 4000 }
  const logs = [
    { ...await log('claude', lead, base), agent: 'claude' as const, session: '群' },
    { ...await log('codex', worker, base), ...run, agent: 'codex' as const, session: '群' },
  ]
  for (const planned of [false, true]) {
    const messages = [
      { id: 'a', at: base, from: 'me', kind: 'say', text: '查甲', owner: 'a' },
      { id: 'p', at: base + 1000, from: 'claude', kind: 'plan', text: '', goal: '甲', origin: 'a' },
      ...(closed ? [{ id: 's', at: base + 2000, from: 'claude', kind: 'summary', text: '好了', origin: 'a' } as const] : []),
      { id: 'b', at: base + 4200, from: 'me', kind: 'say', text: '再查', owner: closed ? 'b' : 'a' },
      ...(planned ? [{ id: 'q', at: base + 5000, from: 'claude', kind: 'plan', text: '', goal: closed ? '甲' : '乙', origin: 'b' } as const] : []),
    ] as const
    const parts = taskParts(messages)
    const usage = reader.read({ key: '项目', now, logs, sessions: ['群'], parts,
      turns: [{ session: '群', origin: 'b', at: base + 4200 }], owners: taskOwners(messages, parts, [run], { 派活: 'b' }) })
    expect([...usage.tasks]).toEqual([[planned === closed ? 'a' : 'b', { claude: 80, codex: 250 }]])
  }
})

it('转派按活的编号归属，回复按实际轮次归属，重读仍按原始起止时间截取', async () => {
  const dir = await home(), lead = join(dir, '主会话'), worker = join(dir, '转派')
  const base = now - 10_000
  await writeFile(lead, claude('新回复', base + 3200, 120) + claude('晚写入', base + 3199, 80))
  await writeFile(worker, codex(base + 3999, 100, 100) + codex(base + 4100, 350, 250) + codex(base + 6000, 390, 40))
  const logs = [
    { ...await log('claude', lead, base), agent: 'claude' as const, session: '群' },
    { ...await log('codex', worker, base), agent: 'codex' as const, session: '群', id: '接手', startedAt: base + 4000, endedAt: base + 5000 },
  ]
  for (const reader of [new GroupLogUsage(), new GroupLogUsage()]) {
    const usage = reader.read({
      key: '项目', now, sessions: ['群'], logs,
      parts: [{ id: '甲', startedAt: base }, { id: '乙', startedAt: base + 3000 }],
      turns: [{ session: '群', origin: '甲原话', at: base }, { session: '群', origin: '乙原话', at: base + 3200 }],
      owners: { 甲原话: '甲', 乙原话: '乙', 接手: '甲' },
    })
    expect(usage.tasks.get('甲')).toEqual({ claude: 80, codex: 250 })
    expect(usage.tasks.get('乙')).toEqual({ claude: 120 })
    expect(usage.today).toEqual({ claude: 200, codex: 250 })
  }
})

it('后台帮手的日志一直算派它的那件事；又被叫去干别的，从那时起算新的；没记下是谁派的按时间', async () => {
  const dir = await home(), paths = ['主会话', '帮手', '没记下的帮手'].map(name => join(dir, name)), base = now - 10_000
  await writeFile(paths[0]!, claude('主', base + 3500, 20))
  await writeFile(paths[1]!, claude('记下之前', base + 3100, 10) + claude('还是甲的', base + 3500, 100) + claude('乙叫去的', base + 5500, 1000))
  await writeFile(paths[2]!, claude('按时间', base + 3500, 10_000))
  const logs = await Promise.all(paths.map(async (path, i) => ({ ...await log('claude', path, base), agent: 'claude' as const, session: '群', ...(i && { helper: '帮手' + i }) })))
  const usage = new GroupLogUsage().read({ key: '项目', now, sessions: ['群'], logs,
    parts: [{ id: '甲', startedAt: base }, { id: '乙', startedAt: base + 3000 }],
    turns: [{ session: '群', origin: '甲原话', at: base }, { session: '群', origin: '乙原话', at: base + 3000 },
      { session: '帮手1', origin: '甲原话', at: base + 3200 }, { session: '帮手1', origin: '乙原话', at: base + 5000 }],
    owners: { 甲原话: '甲', 乙原话: '乙' } })
  expect(usage.tasks.get('甲')).toEqual({ claude: 110 })
  expect(usage.tasks.get('乙')).toEqual({ claude: 11_020 })
})

it('旧版派的帮手没有记录，换新版后又被乙叫起来：以前的用量还算甲，叫起来以后的才算乙', async () => {
  const dir = await home(), paths = ['主会话', '帮手'].map(name => join(dir, name)), base = now - 600_000, woken = now - 10_000
  await writeFile(paths[0]!, claude('主', base + 1000, 20))
  await writeFile(paths[1]!, claude('以前', base + 2000, 300_000) + claude('又被叫起来', woken + 500, 7))
  const logs = await Promise.all(paths.map(async (path, i) => ({ ...await log('claude', path, base), agent: 'claude' as const, session: '群', ...(i && { helper: '帮手' }) })))
  const usage = new GroupLogUsage().read({ key: '项目', now, sessions: ['群'], logs,
    parts: [{ id: '甲', startedAt: base }, { id: '乙', startedAt: woken - 1000 }],
    turns: [{ session: '群', origin: '甲原话', at: base }, { session: '群', origin: '乙原话', at: woken - 1000 }, { session: '帮手', origin: '乙原话', at: woken }],
    owners: { 甲原话: '甲', 乙原话: '乙' } })
  expect([usage.tasks.get('甲'), usage.tasks.get('乙')]).toEqual([{ claude: 300_020 }, { claude: 7 }])
})

it('验收归属：核对和普通轮次并存，同毫秒开工的两件事只有甲计入核对用量且只算一次', async () => {
  const dir = await home(), lead = join(dir, '主会话'), worker = join(dir, '核对')
  const base = now - 10_000, reader = new GroupLogUsage()
  await writeFile(lead, claude('回答乙', base + 3000, 80))
  await writeFile(worker, codex(base + 4500, 250, 250))
  const check = { ...await log('codex', worker, base), agent: 'codex' as const, id: '核对甲', checkRun: '核对甲',
    taskAt: base, startedAt: base + 4000, session: '核对会话' }
  const logs = [{ ...await log('claude', lead, base), agent: 'claude' as const, session: '群' }, check, { ...check }]
  const parts = taskParts([
    { id: 'a', from: 'me', kind: 'say', text: '甲', at: base },
    { id: 'b', from: 'me', kind: 'say', text: '乙', at: base, task: 'new' },
  ])
  for (let i = 0; i < 2; i++) {
    const usage = reader.read({ key: '项目', now, sessions: ['群'], parts, logs,
      owners: { 核对甲: 'a', 乙原话: 'b' }, turns: [{ session: '群', origin: '乙原话', at: base }] })
    expect(usage.tasks.get('a')).toEqual({ codex: 250 })
    expect(usage.tasks.get('b')).toEqual({ claude: 80 })
    expect(usage.today).toEqual({ claude: 80, codex: 250 })
  }
})

it('有一份日志打不开就算没读成，不把它当成没用过；已经不在了的不算出错，别的照样往下读', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-locked-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const now = Date.now(), line = (id: string, tokens: number) => JSON.stringify({ type: 'assistant', timestamp: new Date(now - 1000).toISOString(), message: { id, usage: { input_tokens: tokens } } }) + '\n'
  const files = ['甲', '乙', '丙'].map(name => join(home, name + '.jsonl'))
  for (const [i, file] of files.entries()) await writeFile(file, line('第' + i, 10 ** i))
  const logs = await Promise.all(files.map(async path => { const { dev, ino } = await stat(path, { bigint: true }); return { agent: 'claude' as const, path, dev: String(dev), ino: String(ino) } }))
  const reader = new GroupLogUsage(), read = () => reader.read({ key: 'g', now, sessions: [], parts: [{ id: '事', startedAt: 0 }], logs }).today
  expect(read()).toEqual({ claude: 111 })
  await chmod(files[0]!, 0)
  await appendFile(files[2]!, line('又一句', 1000))
  expect(read).toThrow('EACCES')
  await chmod(files[0]!, 0o600)
  expect(read()).toEqual({ claude: 1111 })
  await rm(files[1]!)
  expect(read()).toEqual({ claude: 1101 })
})
