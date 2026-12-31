import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LogUsage, originOf, copyOriginsOf, startOfDay, type UsageLog } from '../../src/main/log-usage.ts'
import { GenerationMonitor } from '../../src/main/generation-monitor.ts'
import { pinCodexHomeAsync, type CodexHomeGrant } from '../../src/main/codex-home-grant.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'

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
  const { days, ...rest } = await read()
  expect(rest).toEqual({ sessions: [one, two], partial: false })
  // 每天的数和逐会话的数出自同一批去重后的记录，加起来一样。
  expect(days.map(day => day.claude ?? 0)).toEqual([0, 0, 0, 0, 0, 100, 57])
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

it('近 7 天每天一条：零点前后分到两天，七天以前的和缺日期的不算进哪一天', async () => {
  const dir = await home(), one = join(dir, '一.jsonl'), two = join(dir, 'rollout-二.jsonl'), midnight = startOfDay(now, 0), first = startOfDay(now, 6)
  await writeFile(one, claude('太早', first - 1, 1000) + claude('第一天', first, 11) + claude('零点前', midnight - 1, 20) + claude('零点', midnight, 30)
    + JSON.stringify({ ...JSON.parse(claude('缺日期', now, 4000)), timestamp: undefined }) + '\n')
  await writeFile(two, codex(midnight - 1, 40, 40) + codex(midnight + 1, 45, 5))
  const { days, sessions, partial } = await new LogUsage().read({ logs: [await log('claude', one, 1), await log('codex', two, 1)], now })
  expect(days.map(day => day.at)).toEqual([6, 5, 4, 3, 2, 1, 0].map(ago => startOfDay(now, ago)))
  expect([days[0], days[5], days[6]]).toEqual([{ at: first, claude: 11 }, { at: startOfDay(now, 1), claude: 20, codex: 40 }, { at: midnight, claude: 30, codex: 5 }])
  expect(days.slice(1, 5).every(day => Object.keys(day).length === 1)).toBe(true)
  expect(partial).toBe(true)
  // 每天加起来就是逐会话的近 7 天。
  expect(days.reduce((sum, day) => sum + (day.claude ?? 0) + (day.codex ?? 0), 0)).toBe(sessions.reduce((sum, item) => sum + item.week, 0))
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

it('Codex 同一会话的副本和归档只算一次，拷进另一个目录也一样，链接和换掉的目录不读', async () => {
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
  expect((await read([listed, { ...listed, id: 'codex:另一目录', home: other }])).sessions.map(item => item.week)).toEqual([40])
  // 搬进归档后，清单里的旧位置读不到，归档里的同一份照算。
  await rm(live)
  expect(await read()).toMatchObject({ sessions: [{ id: 'codex:' + join(archived, 'rollout-甲.jsonl'), week: 40 }], partial: true })
  // 归档目录或主目录换成指向别处的链接，一条也不读。
  await rm(archived, { recursive: true })
  await symlink(join(other, 'archived_sessions'), archived)
  expect((await read([])).sessions).toEqual([])
  expect(await read([], { ...archive, ino: '1' })).toMatchObject({ sessions: [], partial: true })
})

it('同一会话拷进另一个 Codex 目录后各自接着用：共有的只算一次，新增的都算；会话头只写 session_id 也认得', async () => {
  const dir = await realpath(await home()), a = join(dir, '甲'), b = join(dir, '乙')
  const head = row({ type: 'session_meta', payload: { session_id: '同一个', cwd: '/work/甲' } }) + codex(now - 2 * hour, 100, 100)
  await writeFile(a, head + codex(now - hour, 150, 50))
  await writeFile(b, head + codex(now - hour + 1, 140, 40))
  const logs = [{ ...await log('codex', a, 1), home: '/一' }, { ...await log('codex', b, 2), home: '/二' }]
  const { sessions, partial } = await new LogUsage().read({ logs, now })
  expect(sessions.map(item => item.week)).toEqual([150, 40])
  expect(partial).toBe(false)
})

it('同一会话的一份副本缺了中间几条：按完整的那份算，和先读哪份无关', async () => {
  const dir = await realpath(await home()), full = join(dir, '全'), part = join(dir, '缺')
  const head = row({ type: 'session_meta', payload: { id: '同一个', cwd: '/work/甲' } }) + codex(now - 3 * hour, 50, 50)
  await writeFile(full, head + codex(now - 2 * hour, 100, 50) + codex(now - hour, 150, 50))
  await writeFile(part, head + codex(now - hour, 150, 50))
  for (const [first, second] of [[full, part], [part, full]] as const) {
    const logs = [{ ...await log('codex', first, 1), home: '/一' }, { ...await log('codex', second, 2), home: '/二' }]
    const { sessions } = await new LogUsage().read({ logs, now })
    expect(sessions.reduce((sum, item) => sum + item.week, 0)).toBe(150)
  }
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

it('统计途中关掉一家：正在收集的清单马上停，后面的项目不再看，也不报错', async () => {
  const dir = await realpath(await home())
  for (const name of ['甲', '乙', '丙']) {
    await mkdir(join(dir, '.claude/projects', name), { recursive: true })
    await writeFile(join(dir, '.claude/projects', name, '一.jsonl'), claude(name, Date.now() - 1000, 10))
  }
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => { report.mockRestore() })
  const monitor = new GenerationMonitor(undefined, {}, dir, undefined, []), reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), dir)
  onTestFinished(async () => { await reader.close(); monitor.close() })
  const products: ('codex' | 'claude')[] = ['claude']
  let asked = 0
  const result = await reader.projects(async current => ({ ...await monitor.usageLogs(products, () => {
    if (products.length && ++asked === 3) { products.length = 0; reader.resetProjects(false) }
    return current()
  }), antigravity: false }))
  expect(asked).toBe(3)
  expect(result?.sessions).toEqual([])
  expect(report).not.toHaveBeenCalled()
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
  // 每天的数也带上 Antigravity；再扫一次走缓存，数还在；关掉它就不算。
  const antigravity = (value: typeof projects) => value!.days.reduce((sum, day) => sum + (day.antigravity ?? 0), 0)
  expect([projects!.days.length, antigravity(projects)]).toEqual([7, 73])
  expect(antigravity(await reader.projects(load(true)))).toBe(73)
  const off = await reader.projects(load(false))
  expect([off!.sessions, off!.days.length, antigravity(off)]).toEqual([[], 7, 0])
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
