import { appendFile, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { LogUsage, type UsageLog } from '../../src/main/log-usage.ts'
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
  return { id: agent + ':' + path, agent, path, dev: String(info.dev), ino: String(info.ino), mtime: now, created }
}

it('Claude 同一条回复只算一次并取最大值，续接抄来的旧回复算在最早的会话，追加只补新增', async () => {
  const dir = await home(), first = join(dir, '一.jsonl'), second = join(dir, '二.jsonl')
  await writeFile(first, row({ type: 'user', cwd: '/work/甲', message: { content: '正文里写着 "usage" 也不算' } })
    + claude('旧', now - 8 * 24 * hour, 900) + claude('昨天', now - 24 * hour, 100) + claude('流', now - hour, 10) + claude('流', now - hour, 50))
  await writeFile(second, claude('流', now - hour, 50, '/work/乙') + claude('新', now - hour, 7, '/work/乙'))
  const usage = new LogUsage()
  const read = async () => usage.read({ logs: [await log('claude', second, 2), await log('claude', first, 1)], archived: [], now })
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
  expect(new LogUsage().read({ logs: [await log('codex', path, 1)], archived: [], now }).sessions)
    .toEqual([{ id: 'codex:' + path, agent: 'codex', cwd: '/work/甲', today: 110, week: 210 }])
})

it('归档会话也计入且不和原位置重复，链接和换掉的文件不读', async () => {
  const dir = await home(), archived = join(dir, 'archived_sessions'), live = join(dir, 'rollout-甲.jsonl')
  await mkdir(archived)
  const text = row({ type: 'session_meta', payload: { cwd: '/work/甲' } }) + codex(Date.now() - 1000, 40, 40)
  await writeFile(live, text)
  const listed = await log('codex', live, 1)
  await writeFile(join(dir, '别处.jsonl'), text)
  await symlink(join(dir, '别处.jsonl'), join(archived, 'rollout-链接.jsonl'))
  const usage = new LogUsage()
  const read = () => usage.read({ logs: [{ ...listed, mtime: Date.now() }], archived: [archived, join(dir, '没有')], now: Date.now() })
  expect(read()).toMatchObject({ sessions: [{ id: 'codex:' + live, week: 40 }], partial: false })
  await rename(live, join(archived, 'rollout-甲.jsonl'))
  // 清单里的旧位置读不到，归档里的同一份照算。
  expect(read()).toMatchObject({ sessions: [{ id: 'codex:' + join(archived, 'rollout-甲.jsonl'), week: 40 }], partial: true })
  await writeFile(live, text)
  expect(read().sessions).toHaveLength(1)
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
  const logs = { logs: [], archived: [], incomplete: false }
  const [usage, projects] = await Promise.all([reader.read(), reader.projects(logs, true)])
  expect(usage.antigravity).toMatchObject({ state: 'ok', tokens: 73 })
  expect(projects).toMatchObject({ sessions: [{ id: 'aaaa', agent: 'antigravity', cwd: '/work/甲', week: 73 }], partial: false })
  expect((await reader.projects(logs, false))?.sessions).toEqual([])
})
