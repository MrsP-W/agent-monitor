import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parentPort } from 'node:worker_threads'
import type { LocalUsage } from './ipc.ts'

type Item = { tokens: number; at: number; ids: string[] }
type Field = { n: number; value: number | Uint8Array }
const cache = new Map<string, { signature: string; rows: Item[]; partial: boolean; failed: boolean; rowCount: number; bytes: number }>()
function fields(bytes: Uint8Array): Field[] | null {
  let p=0; const out:Field[]=[]
  function number():number|null { let value=0, factor=1; for (let i=0;i<10 && p<bytes.length;i++) { const b=bytes[p++]!; value+=(b&127)*factor; if (!Number.isSafeInteger(value)) return null; if (!(b&128)) return value; factor*=128 } return null }
  while (p<bytes.length && out.length<10000) { const tag=number(); if (tag===null || tag<8) return null; const n=Math.floor(tag/8), wire=tag%8
    if (wire===0) { const v=number(); if (v===null) return null; out.push({ n,value:v }) }
    else if (wire===2) { const len=number(); if (len===null || len>bytes.length-p) return null; out.push({ n,value:bytes.subarray(p,p+len) }); p+=len }
    else if (wire===1 || wire===5) { p+=wire===1?8:4; if (p>bytes.length) return null } else return null
  } return p===bytes.length?out:null
}
function child(a:Field[],n:number):Field[]|null { const b=a.find(f=>f.n===n && f.value instanceof Uint8Array)?.value; return b instanceof Uint8Array?fields(b):null }
function num(a:Field[],n:number):number { const v=a.find(f=>f.n===n && typeof f.value==='number')?.value; return typeof v==='number'?v:0 }
function decode(bytes:Uint8Array, missingDates: Map<Item, string>):Item|null {
  const root=fields(bytes), model=root&&child(root,1), usage=model&&child(model,4), time=model&&child(model,9), stamp=time&&child(time,4)
  if (!usage) return null
  const seconds=stamp ? num(stamp,1) : 0, nanos=stamp ? num(stamp,2) : 0, at=seconds*1000+Math.floor(nanos/1e6)
  const tokens=num(usage,2)+num(usage,4)+num(usage,5)+Math.max(num(usage,3),num(usage,9)+num(usage,10))
  const rawId=(a:Field[],n:number) => {const v=a.find(f=>f.n===n && f.value instanceof Uint8Array)?.value;return v instanceof Uint8Array && v.length>0 && v.length<512 ? Buffer.from(v).toString('base64') : ''}
  if (!Number.isSafeInteger(tokens) || nanos >= 1e9) return null
  const ids=usage.filter(f=>[7,11,12].includes(f.n) && f.value instanceof Uint8Array && f.value.length>0 && f.value.length<512).map(f=>`${f.n}:${Buffer.from(f.value as Uint8Array).toString('base64')}`)
  const item = { tokens, at, ids }
  if (!at) {
    const uuid = rawId(root!, 4), bot = rawId(usage, 7)
    if (uuid && bot) missingDates.set(item, `${uuid}:${bot}`)
  }
  return item
}

const maxFiles = 300 // per Antigravity product
const maxRows = 200_000
const maxBytes = 64_000_000
const perFileRows = 20_000
const perFileBytes = 8_000_000

function optionalStat(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

function candidate(dir: string, name: string) {
  const file = join(dir, name)
  const db = fs.lstatSync(file)
  const wal = optionalStat(file + '-wal')
  if (!db.isFile() || fs.realpathSync(file) !== file || (wal && !wal.isFile())) throw new Error('Expected regular database files')
  const signature = [db, wal].map(st => st && [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':')).join('|')
  return { file, name, signature, activeWal: !!wal?.size, modified: Math.max(db.mtimeMs, wal?.mtimeMs ?? 0) }
}

type Candidate = ReturnType<typeof candidate>
type Summary = {
  usage: LocalUsage
  entries: Candidate[]
  dayStart: number
  sampledAt: number
  nextFutureAt: number
  fileLimitReached: boolean
}
let summary: Summary | undefined

function sameCandidates(previous: Candidate[], current: Candidate[]): boolean {
  return previous.length === current.length && current.every((entry, i) => {
    const prior = previous[i]!
    return entry.file === prior.file && entry.signature === prior.signature
  })
}

function isBusy(error: unknown): boolean {
  // node:sqlite 的 errcode 低八位是 SQLite 主错误码，5 表示 SQLITE_BUSY。
  return typeof error === 'object' && error !== null && 'errcode' in error
    && typeof error.errcode === 'number' && (error.errcode & 255) === 5
}
function readRows(entry: Candidate, rowBudget: number, byteBudget: number, walWait: { remaining: number }) {
  const rows: Item[] = []
  const missingDates = new Map<Item, string>()
  let partial = false
  let failed = false
  let bytes = 0
  let rowCount = 0
  if (entry.activeWal && !optionalStat(entry.file + '-shm')?.isFile()) throw new Error('Missing shared WAL index')
  const file = entry.activeWal ? entry.file : `${pathToFileURL(entry.file).href}?immutable=1`
  const db = new DatabaseSync(file, { readOnly: true })
  // 多取一行，用来区分刚好读完和预算耗尽。
  function take(blob: unknown, index: number): Uint8Array | 'skip' | 'stop' {
    if (index >= perFileRows || rowCount >= rowBudget
      || (blob instanceof Uint8Array && bytes + blob.length > Math.min(perFileBytes, byteBudget))) {
      partial = true
      return 'stop'
    }
    rowCount++
    if (!(blob instanceof Uint8Array)) {
      partial = true
      return 'skip'
    }
    bytes += blob.length
    return blob
  }
  function readDates(dates: Map<string, number>): void {
    const steps = db.prepare('SELECT CASE WHEN length(metadata) <= 1000000 THEN metadata END AS metadata FROM steps LIMIT ?')
    let index = 0
    for (const step of steps.iterate(perFileRows + 1)) {
      const metadata = take(step.metadata, index++)
      if (metadata === 'stop') break
      if (metadata === 'skip') continue
      const item = fields(metadata)
      const stamp = item && child(item, 1)
      const model = item && child(item, 9)
      const id = item?.find(f => f.n === 12)?.value
      const bot = model?.find(f => f.n === 7)?.value
      if (!stamp || !(id instanceof Uint8Array) || !(bot instanceof Uint8Array) || id.length > 512 || bot.length > 512) continue
      const key = `${Buffer.from(id).toString('base64')}:${Buffer.from(bot).toString('base64')}`
      const seconds = num(stamp, 1), nanos = num(stamp, 2)
      const at = seconds * 1000 + Math.floor(nanos / 1e6)
      if (!seconds || nanos >= 1e9 || !Number.isSafeInteger(at)) continue
      const prior = dates.get(key)
      dates.set(key, prior === undefined || prior === at ? at : 0)
    }
  }
  try {
    db.exec('PRAGMA query_only=ON')
    if (entry.activeWal) {
      db.exec(`PRAGMA busy_timeout=${Math.min(200, Math.floor(walWait.remaining))}`)
      const started = performance.now()
      try {
        // 首次读取锁定 WAL 快照，两张表共用读事务，后面的解码不占等锁预算。
        db.exec('BEGIN; PRAGMA schema_version')
      } finally { walWait.remaining -= performance.now() - started }
    }
    const generations = db.prepare('SELECT idx, CASE WHEN length(data) <= 1000000 THEN data END AS data FROM gen_metadata ORDER BY idx LIMIT ?')
    let index = 0
    for (const row of generations.iterate(perFileRows + 1)) {
      const data = take(row.data, index++)
      if (data === 'stop') break
      if (data === 'skip') continue
      const item = decode(data, missingDates)
      if (!item) { partial = true; continue }
      if (!item.ids.length) item.ids.push(`row:${entry.name}:${String(row.idx)}`)
      rows.push(item)
    }
    if (missingDates.size) {
      const dates = new Map<string, number>()
      try { readDates(dates) } catch (error) {
        if (isBusy(error)) throw error
        failed = true
      }
      for (const [row, key] of missingDates) row.at = dates.get(key) ?? 0
    }
  } finally { db.close() }
  return { signature: entry.signature, rows, partial, failed, rowCount, bytes }
}

function scan(home: string, now: number): LocalUsage {
  const entries: Candidate[] = []
  let failed = false
  let partial = false
  const newest = (a: Candidate, b: Candidate) => b.modified - a.modified || a.file.localeCompare(b.file)
  for (const relative of ['.gemini/antigravity/conversations', '.gemini/antigravity-cli/conversations']) {
    let dir: string, names: string[]
    try {
      dir = fs.realpathSync(join(home, relative))
      names = fs.readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed = true
      continue
    }
    const files: Candidate[] = []
    for (const name of names) {
      if (!/^[a-zA-Z0-9_-]+\.db$/u.test(name)) continue
      try { files.push(candidate(dir, name)) } catch { failed = true }
    }
    if (files.length > maxFiles) partial = true
    entries.push(...files.sort(newest).slice(0, maxFiles))
  }
  const day = new Date(now)
  const dayStart = day.setHours(0, 0, 0, 0)
  const fileLimitReached = partial
  entries.sort(newest)
  const previous = summary
  if (!failed && previous && previous.fileLimitReached === fileLimitReached && previous.dayStart === dayStart
    && now >= previous.sampledAt && now < previous.nextFutureAt && sameCandidates(previous.entries, entries)) {
    return { ...previous.usage, observedAt: now }
  }
  summary = undefined
  const selected = new Set(entries.map(entry => entry.file))
  let cachedRows = 0, cachedBytes = 0
  for (const [file, data] of cache) {
    if (!selected.has(file)) cache.delete(file)
    else { cachedRows += data.rowCount; cachedBytes += data.bytes }
  }
  const records = new Map<string, Item>()
  const conflicts = new Set<string>()
  let retry = false
  const walWait = { remaining: 3_000 }
  function readStable(entry: Candidate, rowBudget: number, byteBudget: number) {
    if (entry.activeWal && walWait.remaining < 1) return
    const remaining = walWait.remaining
    const started = performance.now()
    try {
      const fresh = readRows(entry, rowBudget, byteBudget, walWait)
      if (candidate(dirname(entry.file), entry.name).signature === entry.signature) return fresh
    } catch (error) {
      if (!isBusy(error)) throw error
      if (entry.activeWal) walWait.remaining = remaining - (performance.now() - started)
    }
  }
  let rowBudget = maxRows, byteBudget = maxBytes
  let success = false
  for (const entry of entries) {
    if (!rowBudget || !byteBudget) { partial = true; break }
    try {
      const cached = cache.get(entry.file)
      let data = cached
      if (data?.signature !== entry.signature || data.rowCount > rowBudget || data.bytes > byteBudget) {
        const fresh = readStable(entry, rowBudget, byteBudget)
        if (fresh) data = fresh
        else {
          // 遇锁、等待预算用尽或签名变动时，只复用本库已核验的行。
          retry = true
          partial = true
          if (!data || data.rowCount > rowBudget || data.bytes > byteBudget) continue
        }
      }
      if (cached) {
        cache.delete(entry.file)
        cachedRows -= cached.rowCount
        cachedBytes -= cached.bytes
      }
      if (data === cached || (!data.failed && (!data.partial || (rowBudget >= perFileRows * 2 && byteBudget >= perFileBytes)))) {
        // Reinserting a hit moves it behind older entries, including candidates a scan skipped.
        cachedRows += data.rowCount
        cachedBytes += data.bytes
        while (cachedRows > maxRows || cachedBytes > maxBytes) {
          const [oldest, evicted] = cache.entries().next().value!
          cache.delete(oldest)
          cachedRows -= evicted.rowCount
          cachedBytes -= evicted.bytes
        }
        cache.set(entry.file, data)
      }
      success = true
      partial ||= data.partial
      failed ||= data.failed
      rowBudget -= data.rowCount
      byteBudget -= data.bytes
      for (const row of data.rows) {
        const key = `${entry.name}:${row.ids[0]}`
        const prior = records.get(key)
        if (prior && (prior.tokens !== row.tokens || prior.at !== row.at)) {
          records.delete(key); conflicts.add(key); partial = true
        } else if (!conflicts.has(key)) records.set(key, row)
      }
    } catch { failed = true }
  }
  const used = new Set<string>()
  let total = 0, count = 0, todayTotal = 0, latest = 0
  let nextFutureAt = Infinity
  for (const item of records.values()) {
    if (item.at > now) {
      nextFutureAt = Math.min(nextFutureAt, item.at)
      partial = true
      continue
    }
    if (item.ids.some(id => used.has(id))) { partial = true; continue }
    for (const id of item.ids) used.add(id)
    total += item.tokens
    count++
    if (item.at > 0) {
      latest = Math.max(latest, item.at)
      if (item.at >= dayStart) todayTotal += item.tokens
    }
  }
  const usage: LocalUsage = { state: failed ? 'error' : count || partial ? 'ok' : 'missing', observedAt: now,
    ...(count > 0 && { tokens: total, tokenScope: 'observed' }),
    ...(todayTotal > 0 && { todayTokens: todayTotal, todayKey: `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` }),
    ...(latest > 0 && { latestTokenAt: latest }),
    ...((partial || (failed && success)) && { partial: true }) }
  if (!failed && !retry && entries.every(entry => cache.get(entry.file)?.signature === entry.signature)) {
    summary = { usage, entries, dayStart, sampledAt: now, nextFutureAt, fileLimitReached }
  }
  return usage
}

parentPort!.on('message', ({ home, now }: { home: string; now: number }) => {
  try { parentPort!.postMessage(scan(home, now)) }
  catch { parentPort!.postMessage({ state: 'error' }) }
})
