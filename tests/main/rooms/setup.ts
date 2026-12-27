import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Duplex } from 'node:stream'
import { afterEach, expect, vi } from 'vitest'
import { Rooms, type RoomsOptions } from '../../../src/main/rooms/index.ts'
import type { RoomDraft, RoomMember, RoomTurn } from '../../../src/shared/rooms.ts'

export const members: RoomMember[] = [
  { name: '甲', kind: 'lead', agent: 'claude', duty: '负责安排任务' },
  { name: '乙', kind: 'review', agent: 'codex', duty: '负责审查' },
  { name: '丙', kind: 'copy', agent: 'antigravity' },
  { name: '查', kind: 'research', agent: 'gemini' },
]
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn()
})

export async function setup(change: Partial<RoomDraft> = {}) {
  const base = realpathSync(mkdtempSync(join(import.meta.dirname, '.临时-')))
  const dir = join(base, '项目'), store = join(base, '群')
  mkdirSync(dir)
  const launch = (agent: string) => async (args: string[], cwd: string, extra?: NodeJS.ProcessEnv) =>
    spawn(process.execPath, [join(import.meta.dirname, 'fake.mjs'), agent, ...args], { cwd, detached: true, env: { HOME: base, ...extra }, stdio: 'pipe' })
  const queries: object[] = []
  const options: RoomsOptions = {
    store, home: base, now: () => Date.now(), launch: { claude: launch('claude'), codex: launch('codex'), antigravity: launch('antigravity') },
    quotas: async () => [], defaults: async () => ({}), disabled: () => [], pickFolder: async () => dir,
    models: async () => ({ claude: [], codex: [], antigravity: [] }), openPath: async path => !!readFileSync(path),
    research: () => new Duplex({
      read() {},
      write(chunk, _, done) {
        const data = JSON.parse(chunk.toString())
        queries.push(data)
        this.push(JSON.stringify({ type: 'done', code: data.question === '失败' ? 6 : 0, text: '结果为十元' }) + '\n')
        done()
      },
    }),
  }
  const rooms = new Rooms(options)
  cleanup.push(async () => { await rooms.shutdown(); rmSync(base, { recursive: true }) })
  await rooms.start()
  const draft: RoomDraft = { name: '测试机密群', members, dir, reply: { mode: 'mentions' }, access: 'ask', phone: true, ...change }
  const created = await rooms.create(draft)
  if (created.state !== 'ok') throw new Error(created.state)
  const { key } = created, thread = (await rooms.list()).rooms[0]!.threads[0]!.id
  const read = async () => (await rooms.read(key, thread))!
  const turns = async () => (await read()).entries.filter((e): e is RoomTurn => e.type === 'turn')
  const send = (text: string, extra = {}) => rooms.send({ key, thread, id: randomUUID(), text, ...'origin' in extra && { dir }, ...extra })
  const trace = () => readFileSync(join(dir, '记录'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const sent = () => trace().filter(row => row.text)
  const wait = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 6000, interval: 20 })
  const done = async () => wait(async () => {
    const all = await turns()
    expect(all.length).toBeGreaterThan(0)
    expect(all.every(t => ['done', 'failed', 'stopped'].includes(t.state))).toBe(true)
  })
  const restart = async () => { await rooms.shutdown(); await rooms.start() }
  return { rooms, key, thread, store, dir, draft, send, read, turns, done, wait, trace, sent, queries, restart, options }
}
