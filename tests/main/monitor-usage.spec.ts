import childProcess, { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile as readText } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { copyFile, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { LocalUsage } from '../../src/main/ipc.ts'
import { desktopUsageFixture, standaloneFixture } from './monitor-standalone-fixture.ts'
import { MonitorUsageReader, parseDailyUsage, parseWidgetSnapshot, spawnSnapshotRead } from '../../src/main/monitor-usage.ts'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'

const worker = new URL('../../src/main/monitor-usage-worker.ts', import.meta.url)
function localReader(home: string, readSnapshot?: ConstructorParameters<typeof MonitorUsageReader>[2],
  onWidgetRead?: ConstructorParameters<typeof MonitorUsageReader>[3]) {
  const reader = new MonitorUsageReader(worker, home, readSnapshot ?? (file => spawnSnapshotRead(file, undefined, home, join(home, '系统应用'))), onWidgetRead)
  onTestFinished(() => reader.close())
  return reader
}
const enc = (n: number): number[] => n < 128 ? [n] : [n % 128 + 128, ...enc(Math.floor(n / 128))]
const integer = (n: number, value: number) => [...enc(n * 8), ...enc(value)]
const nested = (n: number, value: number[]) => [...enc(n * 8 + 2), ...enc(value.length), ...value]
const bytes = (text: string) => [...Buffer.from(text)]
const blob = (model: number[]) => Buffer.from(nested(1, model))

describe('local usage', () => {
  it.each([0, 135, 12_345.75])('只保留 Codex 的剩余点数 %s', creditsRemaining => {
    const now = Date.now()
    const entries = ['codex', 'antigravity', 'claude'].map(provider => ({ provider, creditsRemaining }))
    const usage = parseWidgetSnapshot({ generatedAt: new Date(now).toISOString(), entries }, now)
    expect(usage.codex?.creditsRemaining).toBe(creditsRemaining)
    expect(usage.antigravity).not.toHaveProperty('creditsRemaining')
    expect(usage.claude).not.toHaveProperty('creditsRemaining')
  })
  it.each([{}, { creditsRemaining: -1 }, { creditsRemaining: '12345' }, { creditsRemaining: null },
    { creditsRemaining: NaN }, { creditsRemaining: Infinity }])('忽略缺失或无效的剩余点数 %j', fields => {
    const now = Date.now()
    const entry = { provider: 'codex', updatedAt: new Date(now).toISOString(), ...fields }
    expect(parseWidgetSnapshot({ entries: [entry] }, now).codex).toStrictEqual({ state: 'ok', observedAt: now })
  })
  it('passes on the daily series in date order, without malformed, ambiguous or future days', () => {
    const now = new Date(2026, 11, 4, 18, 44).getTime()
    const rows = [
      { dayKey: '2026-12-03', totalTokens: 300, costUSD: 1.5 },
      { dayKey: '2026-12-01', totalTokens: 100, costUSD: 0.5 },
      { dayKey: '2026-12-02', totalTokens: 200 },
      { dayKey: '2026-12-04', costUSD: 2 },
      { dayKey: '2026-11-30', totalTokens: 0, costUSD: 0 },
      // No usable number, a negative or fractional count, a bad cost.
      { dayKey: '2026-11-29' },
      { dayKey: '2026-11-28', totalTokens: -1, costUSD: Number.NaN },
      { dayKey: '2026-11-27', totalTokens: 1.5, costUSD: '3' },
      // Not a calendar day, not a day key, not a row.
      { dayKey: '2026-11-31', totalTokens: 9 },
      { dayKey: '2026-11-2', totalTokens: 9 },
      { dayKey: 20261126, totalTokens: 9 },
      { totalTokens: 9 },
      null, 'row', [1],
      // Tomorrow, and a day listed twice.
      { dayKey: '2026-12-05', totalTokens: 9 },
      { dayKey: '2026-11-25', totalTokens: 9 },
      { dayKey: '2026-11-25', totalTokens: 10 },
    ]
    expect(parseDailyUsage(rows, now)).toEqual([
      { dayKey: '2026-11-25' },
      { dayKey: '2026-11-30', tokens: 0, costUSD: 0 },
      { dayKey: '2026-12-01', tokens: 100, costUSD: 0.5 },
      { dayKey: '2026-12-02', tokens: 200 },
      { dayKey: '2026-12-03', tokens: 300, costUSD: 1.5 },
      { dayKey: '2026-12-04', costUSD: 2 },
    ])
    expect(parseDailyUsage(undefined, now)).toEqual([])
    expect(parseDailyUsage({ dayKey: '2026-12-04', totalTokens: 1 }, now)).toEqual([])
    // A day split over rows is one day: fields add up across rows, and only a field the rows disagree on is dropped;
    // a day with nothing left keeps its key so totals can say they are incomplete.
    expect(parseDailyUsage([
      { dayKey: '2026-12-03', costUSD: 1.5 }, { dayKey: '2026-12-03', totalTokens: 300 },
      { dayKey: '2026-12-02', totalTokens: 200, costUSD: 1 }, { dayKey: '2026-12-02', totalTokens: 200, costUSD: 2 },
      { dayKey: '2026-12-01', totalTokens: 1, costUSD: 1 }, { dayKey: '2026-12-01', totalTokens: 2, costUSD: 2 },
    ], now)).toEqual([{ dayKey: '2026-12-01' }, { dayKey: '2026-12-02', tokens: 200 }, { dayKey: '2026-12-03', tokens: 300, costUSD: 1.5 }])
    const entry = { provider: 'claude', updatedAt: new Date(now).toISOString(), dailyUsage: rows }
    expect(parseWidgetSnapshot({ entries: [entry] }, now).claude?.daily).toHaveLength(6)
    expect(parseWidgetSnapshot({ entries: [{ ...entry, dailyUsage: [{ dayKey: '2026-12-05', totalTokens: 9 }] }] }, now).claude).not.toHaveProperty('daily')
    // The series rides along with the thirty-day totals instead of replacing them.
    const tokenUsage = { updatedAt: new Date(now).toISOString(), last30DaysTokens: 600, last30DaysCostUSD: 4 }
    expect(parseWidgetSnapshot({ entries: [{ ...entry, tokenUsage }] }, now).claude).toMatchObject({
      tokens: 600, tokenScope: 'last30days', cost: { amount: 4, scope: 'last30days' }, daily: [{ dayKey: '2026-11-25' }, { dayKey: '2026-11-30' }, {}, {}, {}, { dayKey: '2026-12-04' }],
    })
  })
  it('keeps only the thirty local days ending on the day of the read from a longer series', () => {
    const now = new Date(2026, 11, 4, 0, 5).getTime()
    const key = (ago: number) => { const d = new Date(2026, 11, 4 - ago); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
    const rows = Array.from({ length: 400 }, (_, ago) => ({ dayKey: key(ago), totalTokens: ago, costUSD: ago / 10 }))
    const daily = parseDailyUsage(rows, now)
    expect(daily).toHaveLength(30)
    expect(daily[0]).toEqual({ dayKey: key(29), tokens: 29, costUSD: 2.9 })
    expect(daily[29]).toEqual({ dayKey: key(0), tokens: 0, costUSD: 0 })
    // A minute before midnight the window still ends on the earlier day.
    expect(parseDailyUsage(rows, now - 6 * 60_000).map(day => day.dayKey)).toEqual(Array.from({ length: 30 }, (_, index) => key(30 - index)))
  })
  it.each([
    { costs: [0, -1], amount: 0 },
    { costs: [0, 0], amount: undefined },
    { costs: [-1], amount: undefined },
  ])('keeps only an unambiguous nonnegative daily estimate for $costs', ({ costs, amount }) => {
    const sample = new Date(2026, 9, 1, 12)
    const dailyUsage = costs.map(costUSD => ({ dayKey: '2026-10-01', costUSD }))
    const entry = { provider: 'codex', updatedAt: sample.toISOString(), dailyUsage }
    expect(parseWidgetSnapshot({ entries: [entry] }, sample.getTime()).codex?.cost?.amount).toBe(amount)
  })
  it('keeps per-model quota windows and rejects future snapshots', () => {
    const now = Date.parse('2026-12-02T00:00:00Z')
    const entry = { provider:'antigravity', updatedAt:'2026-12-01T23:59:00Z', usageRows:[
      { title:'Model A', window:{ usedPercent:20,windowMinutes:300 } },
      { title:'Model B', window:{ usedPercent:60,windowMinutes:300 } },
    ] }
    expect(parseWidgetSnapshot({ generatedAt: new Date(now).toISOString(), entries: [entry] }, now).widgetUpdatedAt).toBe(now)
    expect(parseWidgetSnapshot({ entries: [entry] }, now).widgetUpdatedAt).toBe(Date.parse(entry.updatedAt))
    expect(parseWidgetSnapshot({ entries:[entry] },now).antigravity?.quotas).toHaveLength(2)
    expect(parseWidgetSnapshot({ entries:[{ ...entry,updatedAt:'2026-12-03T00:00:00Z' }] },now)).toEqual({})
    const d=new Date(now);const day=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
    const daily={ provider:'codex',updatedAt:new Date(now).toISOString(),dailyUsage:[{ dayKey:day,costUSD:1.25 }] }
    expect(parseWidgetSnapshot({ entries:[daily] },now).codex?.cost).toMatchObject({ amount:1.25,kind:'estimate',scope:'today',dayKey:day })
    expect(parseWidgetSnapshot({ entries: [daily] }, now + 300_001).codex).toMatchObject({
      observedAt: now, cost: { amount: 1.25, kind: 'estimate', scope: 'today', dayKey: day },
    })
    const tokenUsage={ updatedAt:new Date(now-900000).toISOString(),last30DaysTokens:1234,last30DaysCostUSD:2.75,currencyCode:'USD' }
    const recent=parseWidgetSnapshot({ entries:[{ ...entry,tokenUsage }] },now).antigravity
    expect(recent).toMatchObject({ tokens:1234,tokenScope:'last30days',tokenObservedAt:now-900000,cost:{ amount:2.75,currency:'USD',kind:'estimate',scope:'last30days' } })
    const futureUsage = { ...tokenUsage, updatedAt: new Date(now + 1000).toISOString() }
    expect(parseWidgetSnapshot({ entries: [{ ...entry, tokenUsage: futureUsage }] }, now).antigravity?.tokens).toBeUndefined()
  })
  it('retains the cost for the snapshot day when the widget is first read after local midnight', () => {
    const sampled = new Date(2026, 9, 1, 23, 59, 55)
    const readAt = new Date(2026, 9, 2, 0, 10)
    const snapshot = { entries: [{ provider: 'codex', updatedAt: sampled.toISOString(), dailyUsage: [
      { dayKey: '2026-09-30', costUSD: 22 }, { dayKey: '2026-10-01', costUSD: 89 },
    ] }] }
    expect(parseWidgetSnapshot(snapshot, readAt.getTime()).codex?.cost).toEqual({
      scope: 'today', dayKey: '2026-10-01', amount: 89, currency: 'USD', kind: 'estimate',
    })
  })

  it('reads only bounded Antigravity metadata, deduplicates and preserves unknown dates', async () => {
    const home = await mkdtemp(join(tmpdir(),'dsh-usage-fixture-'))
    const reader = localReader(home)
    const dir = join(home,'.gemini/antigravity/conversations'); await mkdir(dir,{ recursive:true })
    const db = new DatabaseSync(join(dir,'fixture.db'))
    db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB, size INTEGER); CREATE TABLE steps (metadata BLOB, step_payload BLOB)')
    const gen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?, 0)')
    const usage = [...integer(1,777),...integer(2,100),...integer(3,20),...integer(5,30),...integer(9,3),...integer(10,10),...nested(7,bytes('bot-one'))]
    const row = Buffer.from([...nested(1,nested(4,usage)),...nested(4,bytes('uuid-one'))])
    gen.run(1,row);gen.run(2,row)
    const noId = blob(nested(4,[...integer(2,10),...integer(3,5)]))
    gen.run(3,noId)
    const stamp = [...integer(1,Math.floor(Date.parse('2026-12-02T07:00:00Z')/1000))]
    const metadata = Buffer.from([...nested(1,stamp),...nested(9,nested(7,bytes('bot-one'))),...nested(12,bytes('uuid-one'))])
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(metadata,Buffer.from('must-not-be-read'))
    db.close()
    const data = await reader.read(Date.parse('2026-12-02T08:00:00Z'))
    expect(data.antigravity).toMatchObject({ state:'ok',tokens:165,tokenScope:'observed',todayTokens:150,todayKey:'2026-12-02',latestTokenAt:Date.parse('2026-12-02T07:00:00Z') })
    expect(data.antigravity?.partial).toBeUndefined()
    expect(data.codex).toBeUndefined()
    const snapshot=join(home,'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar');await mkdir(snapshot,{ recursive:true })
    await writeFile(join(snapshot,'widget-snapshot.json'),JSON.stringify({ entries:[{ provider:'antigravity',updatedAt:'2026-12-01T23:59:00Z',primary:{ usedPercent:25,windowMinutes:300 } }] }))
    const merged=await reader.read(Date.parse('2026-12-02T08:00:00Z'))
    expect(merged.antigravity?.quotas?.[0]?.usedPercent).toBe(25)
    expect(merged.antigravity?.tokens).toBe(165)
    for (let n=0;n<12;n++) expect((await reader.read(Date.parse('2026-12-02T08:00:00Z'))).antigravity?.tokens).toBe(165)
    const changed=new DatabaseSync(join(dir,'fixture.db'));changed.prepare('INSERT INTO gen_metadata VALUES (?, ?, 0)').run(4,blob(nested(4,[...integer(2,5),...integer(3,5)])));changed.close()
    expect((await reader.read(Date.parse('2026-12-02T08:00:00Z'))).antigravity?.tokens).toBe(175)
  })
})

it('returns database tokens within three seconds and uses a late widget on the next sample', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-delayed-widget-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const started = Promise.withResolvers<undefined>()
  const blocked = Promise.withResolvers<string>()
  const readFile = vi.fn((_file: string) => { started.resolve(undefined); return { text: blocked.promise, kill() {} } })
  const observed = vi.fn()
  const reader = localReader(home, readFile, observed)
  const dir = join(home, '.gemini/antigravity/conversations')
  await mkdir(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'sample.db'))
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(blob(nested(4, integer(2, 73))))
  } finally { db.close() }

  const widgetDir = join(home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar')
  await mkdir(widgetDir, { recursive: true })
  const widget = join(widgetDir, 'widget-snapshot.json')
  await writeFile(widget, '{"entries":[]}')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const first = reader.read()
    await started.promise
    expect(readFile).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_000)
    const waiting = { widgetState: 'pending', antigravity: { state: 'ok', tokens: 73 } }
    expect(await first).toMatchObject(waiting)
    await vi.advanceTimersByTimeAsync(27_000)
    expect(await reader.read()).toMatchObject(waiting)
    expect(observed).not.toHaveBeenCalled()

    const readAt = Date.now()
    blocked.resolve(JSON.stringify({ entries: [{ provider: 'antigravity', updatedAt: new Date(readAt).toISOString(), primary: { usedPercent: 25 } }] }))
    await vi.advanceTimersByTimeAsync(0)
    expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ antigravity: expect.objectContaining({ quotas: expect.any(Array) }) }), readAt)
    await vi.advanceTimersByTimeAsync(30_000)
    const recovered = await reader.read()
    expect(observed).toHaveBeenCalledOnce()
    expect(recovered.widgetReadAt).toBe(readAt)
    expect(recovered.widgetState).toBeUndefined()
    expect(recovered.antigravity).toMatchObject({ tokens: 73, quotas: [{ usedPercent: 25 }] })
    expect(readFile.mock.calls.filter(([path]) => path === widget)).toHaveLength(1)
    readFile.mockImplementation(file => ({ text: readText(file, 'utf8'), kill() {} }))
    expect((await reader.read()).antigravity?.quotas).toBeUndefined()
  } finally {
    blocked.resolve('{"entries":[]}')
    vi.useRealTimers()
  }
})

it.each(['ENOENT', 'EIO'])('rereads the widget on the next sample after a late %s', async (code) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-late-widget-error-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const started = Promise.withResolvers<undefined>()
  const blocked = Promise.withResolvers<string>()
  const readFile = vi.fn((file: string) => ({ text: readText(file, 'utf8'), kill() {} }))
    .mockImplementationOnce(() => { started.resolve(undefined); return { text: blocked.promise, kill() {} } })
  const observed = vi.fn()
  const reader = localReader(home, readFile, observed)
  const dir = join(home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'widget-snapshot.json'), JSON.stringify({ entries: [
    { provider: 'claude', updatedAt: new Date().toISOString(), primary: { usedPercent: 25 } },
  ] }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const first = reader.read()
    await started.promise
    expect(readFile).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await first).widgetState).toBe('pending')
    expect(observed).not.toHaveBeenCalled()
    const readAt = Date.now()
    blocked.reject(Object.assign(new Error(code), { code }))
    await vi.advanceTimersByTimeAsync(0)
    if (code === 'ENOENT') expect(observed).toHaveBeenCalledExactlyOnceWith({}, readAt)
    else expect(observed).not.toHaveBeenCalled()
    const next = await reader.read()
    expect(readFile).toHaveBeenCalledTimes(2)
    expect(next.widgetState).toBeUndefined()
    expect(next.claude?.quotas?.[0]?.usedPercent).toBe(25)
  } finally {
    blocked.resolve('{"entries":[]}')
    vi.useRealTimers()
  }
})

it('reports absent, empty, unreadable and recovered local usage separately', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-usage-health-'))
  const reader = localReader(home)
  const dir = join(home, '.gemini/antigravity/conversations')
  const widget = join(home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar/widget-snapshot.json')
  try {
    expect((await reader.read()).antigravity).toMatchObject({ state: 'missing' })
    await mkdir(dir, { recursive: true })
    expect((await reader.read()).antigravity).toMatchObject({ state: 'missing' })
    const bad = join(dir, 'bad.db')
    await writeFile(bad, 'damaged')
    expect((await reader.read()).antigravity).toMatchObject({ state: 'error' })
    await rm(bad)
    const empty = new DatabaseSync(bad)
    empty.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
    empty.close()
    expect((await reader.read()).antigravity?.state).toBe('missing')
    await mkdir(join(widget, '..'), { recursive: true })
    await writeFile(widget, '{')
    expect((await reader.read()).claude?.state).toBe('error')
    await writeFile(widget, JSON.stringify({ entries: [{ provider: 'antigravity', updatedAt: new Date().toISOString(), primary: { usedPercent: 20 } }] }))
    const recovered = await reader.read()
    expect(recovered.antigravity).toMatchObject({ state: 'ok', quotas: [{ usedPercent: 20 }] })
    expect(recovered.claude).toBeUndefined()
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('includes the most recently modified database when its name sorts beyond the cap', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-usage-limit-'))
  const reader = localReader(home)
  const dir = join(home, '.gemini/antigravity/conversations')
  try {
    await mkdir(dir, { recursive: true })
    const seed = join(dir, 'old000.db')
    const db = new DatabaseSync(seed)
    db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
    db.close()
    for (let i = 1; i < 300; i++) await copyFile(seed, join(dir, `old${i}.db`))
    const newest = join(dir, 'z-new.db')
    await copyFile(seed, newest)
    const active = new DatabaseSync(newest)
    active.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, blob(nested(4, integer(2, 42))))
    try {
      const later = new Date(Date.now() + 10_000)
      await utimes(newest, later, later)
      expect((await reader.read()).antigravity).toMatchObject({ state: 'ok', tokens: 42, partial: true })
      active.exec('PRAGMA journal_mode=WAL')
      active.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, blob(nested(4, integer(2, 7))))
      await utimes(newest, 100, 100)
      await utimes(newest + '-wal', later, later)
      expect((await reader.read()).antigravity).toMatchObject({ state: 'ok', tokens: 49, partial: true })
    } finally { active.close() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('reads token metadata with the minified desktop ESM worker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-esm-'))
  try {
    const dir = join(home, '.gemini/antigravity/conversations')
    await mkdir(dir, { recursive: true })
    const db = new DatabaseSync(join(dir, 'sample.db'))
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
      db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(blob(nested(4, integer(2, 73))))
    } finally { db.close() }
    const usage = await desktopUsageFixture(home)
    expect(usage.antigravity).toMatchObject({ state: 'ok', tokens: 73 })
    expect(usage.antigravity.partial).toBeUndefined()
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('evicts the least recently used decoded database across scans under both global budgets', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-usage-cache-'))
  const reopened: string[] = []
  const port = Object.assign(new EventEmitter(), { postMessage: vi.fn() })
  vi.doMock('node:worker_threads', () => ({ parentPort: port }))
  vi.doMock('node:sqlite', () => ({
    DatabaseSync: class extends DatabaseSync {
      constructor(file: string, options: { readOnly: boolean }) {
        super(file, options)
        reopened.push(basename(fileURLToPath(file)))
      }
    },
  }))
  try {
    await import('../../src/main/monitor-usage-worker.ts')
    for (const budget of ['bytes', 'rows'] as const) {
      const root = join(home, budget)
      const dir = join(root, '.gemini/antigravity/conversations')
      await mkdir(dir, { recursive: true })
      const seed = join(root, 'seed.db')
      const db = new DatabaseSync(seed)
      try {
        if (budget === 'bytes') {
          // Eight valid 1 MB protobuf rows per database. SQLite generates the padding on demand.
          const usage = blob(nested(4, integer(2, 1)))
          const padding = 1_000_000 - usage.length - 4
          const prefix = Buffer.concat([usage, Buffer.from([18, ...enc(padding)])]).toString('hex')
          db.exec(`CREATE VIEW gen_metadata AS WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<8)
            SELECT i AS idx, CAST(X'${prefix}' || zeroblob(${padding}) AS BLOB) AS data FROM r`)
        } else {
          // One token row and 19,999 date rows exercise the row budget without retaining large blobs.
          db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
          db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(Buffer.from([
            ...nested(1, nested(4, [...integer(2, 1), ...nested(7, bytes('bot'))])), ...nested(4, bytes('uuid')),
          ]))
          db.exec("CREATE VIEW steps AS WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<19999) SELECT X'' AS metadata FROM r")
        }
      } finally { db.close() }
      const databases = budget === 'bytes' ? 8 : 10
      for (let i = 0; i < databases; i++) {
        const file = join(dir, i + '.db')
        await copyFile(seed, file)
        await utimes(file, 100 + i * 2, 100 + i * 2)
      }
      const scan = () => {
        reopened.length = 0
        port.emit('message', { home: root, now: Date.now() })
        expect(port.postMessage.mock.lastCall?.[0]).toMatchObject({ state: 'ok' })
        return [...reopened]
      }
      expect(scan()).toHaveLength(databases)
      expect(scan()).toEqual([])
      // All retained candidates except 0.db are touched before the new one consumes the remaining budget.
      const extra = join(dir, 'extra.db')
      await copyFile(seed, extra)
      await utimes(extra, 101, 101)
      expect(scan()).toEqual(['extra.db'])
      expect(port.postMessage.mock.lastCall?.[0]).toMatchObject({ partial: true })
      await rm(extra)
      expect(scan()).toEqual(['0.db'])
    }
  } finally {
    vi.doUnmock('node:sqlite')
    vi.doUnmock('node:worker_threads')
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

it('reads the snapshot in a child process: one at a time while it hangs, and close() ends it at once', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-hung-widget-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const pidFile = join(home, 'reader.pid')
  // Stands in for an open() that macOS holds until the access prompt is answered.
  const directory = join(home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'widget-snapshot.json'), '{}')
  const program = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 60_000)"
  const spawned = vi.fn((file: string) => spawnSnapshotRead(file, [process.execPath, '-e', program, pidFile]))
  const reader = localReader(home, spawned)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const first = reader.read()
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await first).widgetState).toBe('pending')
    for (let round = 0; round < 3; round++) {
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await reader.read()).widgetState).toBe('pending')
    }
    expect(spawned).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
  await vi.waitFor(async () => expect((await readText(pidFile, 'utf8')).trim()).toMatch(/^\d+$/u))
  const pid = Number((await readText(pidFile, 'utf8')).trim())
  expect(() => process.kill(pid, 0)).not.toThrow()
  const before = performance.now()
  await reader.close()
  expect(performance.now() - before).toBeLessThan(1_000)
  expect(() => process.kill(pid, 0)).toThrow()
  expect((await reader.read()).codex?.state).toBe('error')
  expect(spawned).toHaveBeenCalledTimes(1)
})

it('tells a missing snapshot from an unreadable one through the child reader', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-child-widget-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await expect(spawnSnapshotRead(join(home, 'absent.json')).text).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(spawnSnapshotRead(home).text).rejects.not.toHaveProperty('code')
  await writeFile(join(home, 'present.json'), '{"entries":[]}')
  expect(await spawnSnapshotRead(join(home, 'present.json')).text).toBe('{"entries":[]}')
})

it('子进程拒绝命名管道、符号链接和悬空链接', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-widget-fifo-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const fifo = join(home, 'widget-snapshot.json')
  execFileSync('mkfifo', [fifo])
  const regular = join(home, 'regular')
  await writeFile(regular, '{}')
  await symlink(regular, join(home, 'link'))
  await symlink(join(home, 'absent'), join(home, 'broken'))
  for (const file of [fifo, join(home, 'link'), join(home, 'broken')]) {
    const read = spawnSnapshotRead(file)
    onTestFinished(read.kill)
    await expect(read.text).rejects.toThrow('普通文件')
  }
})

it('额度读取主进程不得引入文件系统访问，检查和读取都交给子进程', async () => {
  const source = await readText(new URL('../../src/main/monitor-usage.ts', import.meta.url), 'utf8')
  expect(source).not.toMatch(/['"](?:node:)?fs(?:\/promises)?['"]/u)
})

async function usageDatabase() {
  const home = await mkdtemp(join(tmpdir(), 'monitor-usage-'))
  const dir = join(home, '.gemini/antigravity/conversations')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'sample.db')
  const db = new DatabaseSync(file)
  onTestFinished(async () => {
    db.close()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (metadata BLOB)')
  const gen = db.prepare('INSERT INTO gen_metadata(data) VALUES (?)')
  const step = db.prepare('INSERT INTO steps VALUES (?)')
  const add = (id: string, at?: number) => {
    const usage = nested(4, [...integer(2, 1), ...nested(7, bytes(id))])
    const time = at ? nested(9, nested(4, integer(1, at / 1000))) : []
    gen.run(Buffer.from([...nested(1, [...usage, ...time]), ...nested(4, bytes(id))]))
  }
  const date = (id: string, at: number) => step.run(Buffer.from([
    ...nested(1, integer(1, at / 1000)), ...nested(9, nested(7, bytes(id))), ...nested(12, bytes(id)),
  ]))
  return { home, dir, db, gen, step, add, date }
}

describe('Antigravity 用量扫描', () => {
  const port = Object.assign(new EventEmitter(), { postMessage: vi.fn<(_usage: LocalUsage) => void>() })
  beforeAll(async () => {
    vi.resetModules()
    vi.doMock('node:worker_threads', () => ({ parentPort: port }))
    await import('../../src/main/monitor-usage-worker.ts')
  })
  afterAll(() => { vi.doUnmock('node:worker_threads'); vi.resetModules() })
  const scan = (home: string, now: number) => {
    port.emit('message', { home, now })
    return port.postMessage.mock.lastCall![0]
  }
  const now = new Date(2026, 11, 8, 12).getTime()

  it('跳过两张表中间的超大字段，占用行数并继续统计和回填', async () => {
    const { home, gen, step, add, date } = await usageDatabase()
    add('a')
    gen.run(Buffer.alloc(1_000_001))
    add('b')
    date('a', now - 1_000)
    step.run(Buffer.alloc(1_000_001))
    date('b', now)
    const writes = vi.spyOn(Map.prototype, 'set')
    try {
      expect(scan(home, now)).toMatchObject({ state: 'ok', partial: true, tokens: 2, todayTokens: 2, latestTokenAt: now })
      const cached = writes.mock.calls.find(([key]) => typeof key === 'string' && key.endsWith('/sample.db'))?.[1]
      expect(cached?.rowCount).toBe(6)
    } finally { writes.mockRestore() }
  })

  it('日期回填键和原始字段不进入行缓存', async () => {
    const { home, add, date } = await usageDatabase()
    add('a')
    add('b', now)
    date('a', now)
    const writes = vi.spyOn(Map.prototype, 'set')
    try {
      expect(scan(home, now)).toMatchObject({ tokens: 2, todayTokens: 2 })
      const cached = writes.mock.calls.find(([key]) => typeof key === 'string' && key.endsWith('/sample.db'))?.[1]
      expect(cached?.rows).toEqual(['a', 'b'].map(id => ({ tokens: 1, at: now, ids: ['7:' + Buffer.from(id).toString('base64')] })))
    } finally { writes.mockRestore() }
  })

  it('全命中时跳过去重，未来记录到期及跨本地午夜时重算', async () => {
    const { home, add } = await usageDatabase()
    const midnight = new Date(2026, 11, 9).getTime()
    add('a', now)
    add('b', now + 60_000)
    add('c', now + 90_000)
    const sample = (at: number, rebuild: boolean) => {
      const writes = vi.spyOn(Map.prototype, 'set')
      try {
        const usage = scan(home, at)
        const rows = writes.mock.calls.filter(([key]) => typeof key === 'string' && key.startsWith('sample.db:7:'))
        expect(rows).toHaveLength(rebuild ? 3 : 0)
        expect(usage.observedAt).toBe(at)
        return usage
      } finally { writes.mockRestore() }
    }
    expect(sample(now, true)).toMatchObject({ todayTokens: 1, partial: true })
    expect(sample(now + 59_999, false).tokens).toBe(1)
    expect(sample(now + 60_000, true)).toMatchObject({ tokens: 2, partial: true })
    expect(sample(now + 89_999, false).tokens).toBe(2)
    expect(sample(now + 90_000, true).partial).toBeUndefined()
    expect(sample(midnight - 1, false)).toMatchObject({ todayKey: '2026-12-08', todayTokens: 3 })
    expect(sample(midnight, true)).not.toHaveProperty('todayTokens')
    expect(sample(midnight + 1, false).tokens).toBe(3)
  })

  it.each(['gen_metadata', 'steps'])('%s 遇到 WAL 写锁时保留读数，锁解除后重试', async table => {
    const { home, db, add, date } = await usageDatabase()
    db.exec('PRAGMA journal_mode=WAL')
    add('a')
    date('a', now)
    const prepare = DatabaseSync.prototype.prepare
    let busy = true
    const timeouts: number[] = []
    const mock = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes('FROM ' + table)) {
        timeouts.push(Number(prepare.call(this, 'PRAGMA busy_timeout').get()?.timeout))
        if (busy) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      return prepare.call(this, sql)
    })
    try {
      expect(scan(home, now)).toMatchObject({ state: 'ok', partial: true })
      busy = false
      expect(scan(home, now)).toMatchObject({ state: 'ok', tokens: 1, todayTokens: 1 })
      add('b', now)
      busy = true
      for (let i = 0; i < 2; i++) {
        expect(scan(home, now)).toMatchObject({ state: 'ok', partial: true, tokens: 1, todayTokens: 1 })
      }
      busy = false
      const recovered = scan(home, now)
      expect(recovered).toMatchObject({ state: 'ok', tokens: 2, todayTokens: 2 })
      expect(recovered.partial).toBeUndefined()
      expect(timeouts).toEqual(Array(5).fill(200))
    } finally { mock.mockRestore() }
  })

  it.each([true, false])('忙库行缓存为 %s 时，新库计入且已删除库退出汇总', async cached => {
    const { home, dir, db, add, gen } = await usageDatabase()
    db.exec('PRAGMA journal_mode=WAL')
    add('a', now)
    gen.run(null)
    const seed = join(home, 'seed')
    const empty = new DatabaseSync(seed)
    empty.exec('CREATE VIEW gen_metadata AS WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<20000) SELECT i AS idx, NULL AS data FROM r')
    empty.close()
    const later = new Date(Date.now() + 60_000)
    for (let i = 0; !cached && i < 9; i++) {
      const file = join(dir, i + '.db')
      await copyFile(seed, file)
      await utimes(file, later, later)
    }
    const other = (name: string, tokens: number) => {
      const database = new DatabaseSync(join(dir, name))
      database.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)')
      database.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(blob(nested(4, integer(2, tokens))))
      database.close()
    }
    other('keep.db', 10)
    other('removed.db', 100)
    expect(scan(home, now)).toMatchObject({ tokens: 111, partial: true })
    add('b', now)
    await rm(join(dir, 'removed.db'))
    other('new.db', 2)
    const prepare = DatabaseSync.prototype.prepare
    const lock = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes('FROM gen_metadata') && this.location()?.endsWith('/sample.db')) throw Object.assign(new Error('database is locked'), { errcode: 5 })
      return prepare.call(this, sql)
    })
    try {
      expect(scan(home, now + 30_000)).toMatchObject({ state: 'ok', tokens: cached ? 13 : 12, partial: true, observedAt: now + 30_000 })
    } finally { lock.mockRestore() }
    expect(scan(home, now + 60_000)).toMatchObject({ tokens: 14, partial: true })
  })

  it.each([true, false])('读取时 WAL 连续变化，行缓存为 %s 时只采用核验过的读数', async cached => {
    const { home, db, add } = await usageDatabase()
    db.exec('PRAGMA journal_mode=WAL')
    add('a', now)
    if (cached) expect(scan(home, now).tokens).toBe(1)
    add('b', now)
    let writes = 0
    const prepare = DatabaseSync.prototype.prepare
    const racing = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const stmt = prepare.call(this, sql)
      if (sql.includes('FROM gen_metadata')) add('change' + ++writes, now)
      return stmt
    })
    try {
      for (let i = 0; i < 2; i++) {
        const result = scan(home, now)
        expect(result).toMatchObject({ state: 'ok', partial: true })
        expect(result.tokens).toBe(cached ? 1 : undefined)
      }
    } finally { racing.mockRestore() }
    const stable = scan(home, now)
    expect(stable.tokens).toBe(4)
    expect(stable.partial).toBeUndefined()
  })

  it('多个 WAL 分摊每轮三秒等待预算，预算用完仍读取普通库，下轮可恢复', async () => {
    const { home, dir, db, add } = await usageDatabase()
    add('a', now)
    const handles: DatabaseSync[] = []
    let clock = 0
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    const timeouts: number[] = []
    try {
      for (let i = 0; i < 20; i++) {
        const file = join(dir, i + '.db')
        await copyFile(db.location()!, file)
        const wal = new DatabaseSync(file)
        handles.push(wal)
        wal.exec('PRAGMA journal_mode=WAL; CREATE TABLE marker (i INTEGER)')
        wal.prepare('UPDATE gen_metadata SET data=?').run(blob(nested(4, integer(2, 1))))
      }
      const prepare = DatabaseSync.prototype.prepare
      const lock = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql.includes('FROM gen_metadata') && !this.location()?.endsWith('/sample.db')) {
          const timeout = Number(prepare.call(this, 'PRAGMA busy_timeout').get()!.timeout)
          clock += timeouts.length ? timeout : 125
          timeouts.push(timeout)
          throw Object.assign(new Error('database is locked'), { errcode: 5 })
        }
        return prepare.call(this, sql)
      })
      try {
        for (let round = 1; round <= 2; round++) {
          timeouts.length = 0
          expect(scan(home, now)).toMatchObject({ state: 'ok', tokens: 1, partial: true })
          expect(timeouts).toEqual([...Array(15).fill(200), 75])
          expect(clock).toBe(3_000 * round)
        }
      } finally { lock.mockRestore() }
      const slowRead = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
        if (sql.includes('FROM gen_metadata')) clock += 250
        return prepare.call(this, sql)
      })
      try {
        const recovered = scan(home, now)
        expect(recovered).toMatchObject({ tokens: 21, state: 'ok' })
        expect(recovered.partial).toBeUndefined()
      } finally { slowRead.mockRestore() }
    } finally { timer.mockRestore(); for (const wal of handles) wal.close() }
  })
})

it('monitor:usage 在隐藏、最小化、锁屏和休眠时只读快照，恢复可见后补查', async () => {
  const { home, add } = await usageDatabase()
  const now = Math.floor(Date.now() / 1000) * 1000
  let usedPercent = 5
  const readWidget = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
    const done = args.at(-1)
    if (args[0] !== '/bin/sh' || typeof done !== 'function') throw new Error('预期由子进程读取快照')
    done(null, JSON.stringify({ entries: [{ provider: 'antigravity', updatedAt: new Date(now).toISOString(), primary: { usedPercent } }] }), '')
    return new childProcess.ChildProcess()
  })
  const post = vi.spyOn(Worker.prototype, 'postMessage')
  try {
    const host = await standaloneFixture(home)
    try {
      const sample = async () => (await host.bridge.usage())?.antigravity
      const scans = () => post.mock.calls.filter(([message]) => message?.home === home).length
      host.window.hide()
      add('a', now)
      expect((await sample())?.tokens).toBeUndefined()
      expect(scans()).toBe(0)
      host.window.show()
      host.window.focused = false
      expect(await sample()).toMatchObject({ tokens: 1, quotas: [{ usedPercent: 5 }] })
      add('b', now)
      usedPercent = 95
      host.window.minimized = true
      expect(await sample()).toMatchObject({ tokens: 1, quotas: [{ usedPercent: 95 }] })
      host.window.minimized = false
      host.powerMonitor.emit('lock-screen')
      expect((await sample())?.tokens).toBe(1)
      host.powerMonitor.emit('suspend')
      host.powerMonitor.emit('unlock-screen')
      expect((await sample())?.tokens).toBe(1)
      expect(scans()).toBe(1)
      host.powerMonitor.emit('resume')
      expect(await sample()).toMatchObject({ tokens: 2, quotas: [{ usedPercent: 95 }] })
      expect(scans()).toBe(2)
      // 只数读快照：没装 agy 时另有一次登录 Shell 查询，用来找安装位置。
      expect(readWidget.mock.calls.filter(([file]) => file === '/bin/sh')).toHaveLength(6)
    } finally { host.dispose() }
  } finally { readWidget.mockRestore(); post.mockRestore() }
})

it('冷启动采样在途时合并显示事件，之后从隐藏恢复立即取得新用量', async () => {
  const { home, add } = await usageDatabase()
  const now = Math.floor(Date.now() / 1000) * 1000
  add('a', now)
  const read = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
    const done = args.at(-1)
    if (args[0] !== '/bin/sh' || typeof done !== 'function') throw new Error('预期读取额度快照')
    done(null, '{"entries":[]}', '')
    return new childProcess.ChildProcess()
  })
  onTestFinished(() => read.mockRestore())
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const received: (number | undefined)[] = []
  const pending = Promise.withResolvers<void>()
  const usage = vi.fn(async () => {
    const value = await host.bridge.usage()
    received.push(value?.antigravity?.tokens)
    if (received.length === 1) await pending.promise
    return value
  })
  vi.stubGlobal('window', host.pageWindow)
  vi.stubGlobal('document', host.pageDocument)
  vi.stubGlobal('dshDesktop', { generationMonitor: { usage, files: async () => [], subscribe: () => () => {} } })
  onTestFinished(() => vi.unstubAllGlobals())
  const stop = startMonitor(() => {})
  try {
    expect(host.window.hidden).toBe(true)
    await vi.waitFor(() => expect(received).toEqual([undefined]))
    host.window.emit('ready-to-show')
    host.window.webContents.emit('did-finish-load')
    expect(usage).toHaveBeenCalledTimes(1)
    pending.resolve()
    await vi.waitFor(() => expect(received).toEqual([undefined, 1]))
    host.window.hide()
    add('b', now)
    host.window.show()
    host.window.emit('restore')
    expect(usage).toHaveBeenCalledTimes(3)
    await vi.waitFor(() => expect(received).toEqual([undefined, 1, 2]))
  } finally { pending.resolve(); stop() }
  host.window.hide()
  host.window.show()
  expect(usage).toHaveBeenCalledTimes(3)
})

it('采样在途时短暂显示又隐藏会取消补扫，后台仍按原定三十秒采样', async () => {
  const page = new EventTarget()
  const dataset = { visible: 'false' }
  const first = Promise.withResolvers<null>()
  const usage = vi.fn(async () => null).mockImplementationOnce(() => first.promise)
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', { documentElement: { dataset } })
  vi.stubGlobal('dshDesktop', { generationMonitor: { usage, files: async () => [], subscribe: () => () => {} } })
  vi.useFakeTimers()
  const stop = startMonitor(() => {})
  try {
    expect(usage).toHaveBeenCalledOnce()
    for (const visible of ['true', 'false']) {
      dataset.visible = visible
      page.dispatchEvent(new Event('monitor-visible'))
    }
    first.resolve(null)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(usage).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(28_499)
    expect(usage).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(usage).toHaveBeenCalledTimes(2)
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('子进程能读到 8 MB 快照并限制更大的输出', async () => {
  let output = ' '.repeat(8_000_000)
  const execFile = vi.fn((_command, _args, options, callback) => {
    callback(output.length > options.maxBuffer ? new Error('输出超限') : null, output, '')
    return { kill() {} }
  })
  vi.resetModules()
  vi.doMock('node:child_process', () => ({ execFile }))
  try {
    const { spawnSnapshotRead } = await import('../../src/main/monitor-usage.ts')
    expect((await spawnSnapshotRead('widget-snapshot.json').text).length).toBe(8_000_000)
    output += ' '
    await expect(spawnSnapshotRead('widget-snapshot.json').text).rejects.toThrow('读取失败')
    expect(execFile).toHaveBeenCalledTimes(2)
  } finally { vi.doUnmock('node:child_process'); vi.resetModules() }
})

it('缺快照时核对两个应用目录，只有快照也能显示原有额度', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-codexbar-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const reader = localReader(home)
  expect((await reader.read()).widgetState).toBe('not-installed')
  for (const dir of ['Applications', '系统应用']) {
    const app = join(home, dir, 'CodexBar.app')
    await mkdir(app, { recursive: true })
    expect((await reader.read()).widgetState).toBeUndefined()
    await rm(app, { recursive: true })
  }
  const dir = join(home, 'Library/Group Containers/Y5PE65HELJ.com.steipete.codexbar')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'widget-snapshot.json'), JSON.stringify({ entries: [
    { provider: 'codex', updatedAt: new Date(0).toISOString(), primary: { usedPercent: 25 } },
  ] }))
  const usage = await reader.read()
  expect(usage.widgetState).toBeUndefined()
  expect(usage.codex?.quotas?.[0]).toMatchObject({ usedPercent: 25, observedAt: 0 })
})

it('超时后确认没装 CodexBar，下一次采样复用结果', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-late-install-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const blocked = Promise.withResolvers<string>()
  const read = vi.fn(() => ({ text: blocked.promise, kill() {} }))
  const reader = localReader(home, read)
  vi.useFakeTimers()
  try {
    const first = reader.read(undefined, false)
    await vi.advanceTimersByTimeAsync(3000)
    expect((await first).widgetState).toBe('pending')
    blocked.reject(Object.assign(new Error('没有快照'), { code: 'ENOENT', missingApp: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect((await reader.read(undefined, false)).widgetState).toBe('not-installed')
    expect(read).toHaveBeenCalledTimes(1)
    await reader.read(undefined, false)
    expect(read).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers() }
})
