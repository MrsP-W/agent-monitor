import { kill } from 'node:process'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { sessionDecisionExpired, sessionDecisionLifetime } from '../shared/chat-decision.ts'
import { type ChatError, type ChatSendRequest, type ChatSendResult,
  type ChatAgent, type ChatState, type ChatTarget, type ChatTask } from '../shared/chat.ts'
import { ChatCli, chatArgs, uuid } from './chat-cli.ts'
import { logIdentity, sameLogAccess, type GrantedGenerationLog } from './generation-monitor.ts'
import { ChatOutput } from './chat-output.ts'
import { ChatSessions, sessionKey } from './chat-sessions.ts'

function request(value: unknown): ChatSendRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const r = value as Record<string, unknown>
  if (!uuid(r.requestId) || (r.choice !== 'continue' && (typeof r.choice !== 'number' || !Number.isSafeInteger(r.choice) || r.choice < 0))) return
  const keys = Object.keys(r)
  if (r.mode !== 'resume' || typeof r.sessionId !== 'string' || keys.length !== 5 ||
    !keys.every(k => ['requestId', 'mode', 'sessionId', 'decision', 'choice'].includes(k))) return
  if (!r.decision || typeof r.decision !== 'object') return
  const d = r.decision as Record<string, unknown>
  if (Object.keys(d).length !== 4 || typeof d.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(d.digest) || d.kind !== 'question' || typeof d.id !== 'string' || !d.id || d.id.startsWith('approval:') ||
    (d.at !== null && (typeof d.at !== 'number' || !Number.isFinite(d.at)))) return
  return { requestId: r.requestId.toLowerCase(), mode: 'resume', sessionId: r.sessionId, choice: r.choice, decision: { kind: d.kind, id: d.id, at: d.at, digest: d.digest } }
}

type Active = {
  task: ChatTask
  key?: string
  nativeId?: string
  root?: string
  abandon?: () => void
  terminate?: () => void
  stop?: 'timeout' | 'cancelled'
  timer?: ReturnType<typeof setTimeout>
  reply: ReturnType<typeof Promise.withResolvers<ChatSendResult>>
  closed: ReturnType<typeof Promise.withResolvers<void>>
}
const reject = (error: ChatError): ChatSendResult => ({ ok: false, error })

function groupAlive(pid: number) {
  try { kill(-pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

// 返回留给管道排空的毫秒数。发送 SIGKILL 后，进程组和管道共用最后五秒。
export async function stopGroup(pid: number, grace: number, termGrace: number, signal: AbortSignal) {
  let killDeadline = Infinity
  for (const [action, wait] of [['SIGINT', grace], ['SIGTERM', termGrace], ['SIGKILL', 5000]] as const) {
    if (signal.aborted) return 0
    if (!groupAlive(pid)) return 3000
    try {
      kill(-pid, action)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 3000
    }
    const deadline = performance.now() + wait
    if (action === 'SIGKILL') killDeadline = deadline
    while (performance.now() < deadline && groupAlive(pid)) {
      try { await delay(Math.min(50, deadline - performance.now()), undefined, { signal }) }
      catch { return 0 }
    }
  }
  return Math.max(0, Math.min(3000, killDeadline - performance.now()))
}

export class ChatMonitor {
  private readonly written = new Map<string, { digest: string; at: ChatSendRequest['decision']['at']; sessionId: string; generation: string }>()
  private readonly requests = new Map<string, { digest: string; expires?: number; result: Promise<ChatSendResult> }>()
  private readonly active = new Map<string, Active>()
  private readonly locks = new Set<string>()
  private readonly recent = new Map<string, ChatTask>()
  private quitting = false

  constructor(private readonly sessions: ChatSessions, private readonly cli: ChatCli, private readonly changed: (task: ChatTask) => void,
    private readonly timeout = 15 * 60_000, private readonly grace = 10_000, private readonly termGrace = 5_000) {}

  get count() { return this.active.size }

  async state(id?: unknown): Promise<ChatState> {
    const ids: unknown[] = Array.isArray(id) ? [...new Set(id)] : id === undefined ? [] : [id]
    const sessionIds = ids.filter((value): value is string => typeof value === 'string')
    const original = sessionIds.map(key => this.sessions.lookup(key))
    if (sessionIds.length !== ids.length || (typeof id === 'string' && !original[0])) throw new Error('invalid')
    await this.sessions.refresh(sessionIds)
    const files = sessionIds.map((key, i) => original[i] ?? this.sessions.lookup(key))
    const authorized = (index: number) => sameLogAccess(files[index], this.sessions.lookup(sessionIds[index]!))
    const metas = await Promise.all(sessionIds.map((key, i) => authorized(i) ? this.sessions.resolve(key) : undefined))
    const available = new Map<string, ReturnType<ChatCli['available']>>()
    const ownersByRoot = new Map<string, number[]>()
    for (const [index, meta] of metas.entries()) {
      if (!meta?.agent) continue
      const key = JSON.stringify([meta.agent, meta.root])
      const owners = ownersByRoot.get(key)
      if (owners) owners.push(index)
      else ownersByRoot.set(key, [index])
    }
    const check = (agent: ChatAgent, root: string) => {
      const key = JSON.stringify([agent, root])
      const value = available.get(key) ?? this.cli.available(agent, root, undefined, () => ownersByRoot.get(key)?.some(authorized) ?? true)
      available.set(key, value)
      return value
    }
    const agents = await Promise.all((['codex', 'claude'] as const).map(async agent => {
      const index = metas.findIndex((meta, index) => meta?.agent === agent && authorized(index))
      return index < 0 ? check(agent, await this.cli.root(agent)) : check(agent, metas[index]!.root)
    }))
    const entries = await Promise.all(metas.map((meta, index) => meta?.agent && authorized(index) ? check(meta.agent, meta.root) : undefined))
    const paths = new Map<string, number>()
    const owners: number[][] = []
    for (const [i, meta] of metas.entries()) {
      if (meta?.agent === 'codex' && meta.nativeId && entries[i]?.binary && !this.logReason(sessionIds[i]!, meta.reason) &&
        !this.locks.has(sessionKey(meta.agent, meta.root, meta.nativeId))) {
        const path = join(meta.root, 'thread-writer-locks', meta.nativeId + '.lock')
        if (!authorized(i)) continue
        const index = paths.get(path)
        if (index === undefined) { paths.set(path, paths.size); owners.push([i]) }
        else owners[index]!.push(i)
      }
    }
    const locks = await this.cli.codexLocks([...paths.keys()], index => owners[index]!.some(authorized))
    const targets = await Promise.all(sessionIds.map(async (sessionId, index): Promise<ChatTarget> => {
      const meta = metas[index]
      const agent = meta?.agent ?? null
      const entry = entries[index]
      let reason = meta && authorized(index) ? this.logReason(sessionId, meta.reason) : 'missing' as const
      if (!reason && meta?.nativeId && agent) {
        if (this.locks.has(sessionKey(agent, meta.root, meta.nativeId))) reason = 'running'
        else if (agent === 'codex') {
          const i = paths.get(join(meta.root, 'thread-writer-locks', meta.nativeId + '.lock'))
          reason = i === undefined ? 'unknown' : locks[i]
        } else reason = entry?.binary ? await this.cli.occupancy(agent, meta.root, meta.nativeId, entry.binary, true) : 'unknown'
      }
      return { sessionId, agent, canResume: !reason && entry?.state.available === true, ...(reason && { reason }),
        ...(entry?.state.problem && { problem: entry.state.problem }) }
    }))
    for (const [index, target] of targets.entries()) {
      if (!authorized(index)) targets[index] = { sessionId: target.sessionId, agent: target.agent, canResume: false, reason: 'missing' }
    }
    return { agents: agents.map(item => item.state), ...(Array.isArray(id) ? { targets } : targets[0] && { target: targets[0] }),
      tasks: [...this.active.values()].map(run => run.task).concat([...this.recent.values()].reverse()) }
  }

  private logReason(id: string, reason: ChatTarget['reason']) {
    const mtime = this.sessions.lookup(id)?.mtime
    if (reason === 'running' && mtime !== undefined && Date.now() - mtime > 3 * 60_000) return undefined
    return reason
  }

  send(value: unknown): Promise<ChatSendResult> {
    const input = request(value)
    if (!input) return Promise.resolve(reject('invalid'))
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    this.pruneRequests(input.sessionId)
    const prior = this.requests.get(input.requestId)
    if (prior) {
      if (prior.digest !== digest) return Promise.resolve(reject('invalid'))
      this.requests.delete(input.requestId)
      this.requests.set(input.requestId, prior)
      return prior.result
    }
    const written = this.written.get(input.requestId)
    if (written) return Promise.resolve(reject(written.digest === digest ? 'stale' : 'invalid'))
    if (sessionDecisionExpired(input.decision.at, Date.now())) return Promise.resolve(reject('stale'))
    if (this.quitting) return Promise.resolve(reject('quitting'))
    const file = this.sessions.lookup(input.sessionId)
    const agent = file?.product
    if (!file || (agent !== 'claude' && agent !== 'codex')) return Promise.resolve(reject('invalid'))
    const key = this.sessions.reservation(input.sessionId, file)
    if (this.count >= 3 || this.locks.has(key)) return Promise.resolve(reject('busy'))
    const task: ChatTask = { requestId: input.requestId, taskId: randomUUID(), agent, mode: input.mode, phase: 'starting', startedAt: Date.now(),
      sessionId: input.sessionId }
    const run: Active = { task, key, reply: Promise.withResolvers(), closed: Promise.withResolvers() }
    this.requests.set(input.requestId, { digest, result: run.reply.promise })
    this.active.set(task.taskId, run)
    this.locks.add(key)
    run.timer = setTimeout(() => this.stop(run, 'timeout'), this.timeout)
    void this.start(run, input, file).catch(() => this.fail(run, 'launch'))
    return run.reply.promise
  }

  private claim(run: Active, id: string) {
    const key = sessionKey(run.task.agent, run.root!, id)
    if (key !== run.key && this.locks.has(key)) return false
    if (run.key) this.locks.delete(run.key)
    this.locks.add(key)
    run.key = key
    run.nativeId = id
    return true
  }

  private async start(run: Active, input: ChatSendRequest, original: GrantedGenerationLog) {
    const { agent } = run.task
    await this.sessions.refresh([input.sessionId])
    const current = this.sessions.lookup(input.sessionId)
    if (!current || !sameLogAccess(original, current)) return this.fail(run, 'missing')
    const meta = await this.sessions.resolve(input.sessionId, true)
    if (run.stop) return
    if (meta?.nativePending) return this.fail(run, 'stale')
    const reason = this.logReason(input.sessionId, meta?.reason)
    if (!meta || meta.agent !== agent || !meta.nativeId || !meta.cwd || reason) {
      return this.fail(run, reason === 'running' || reason === 'unknown' ? 'busy' : 'missing')
    }
    const cwd = meta.cwd
    run.root = meta.root
    if (!this.claim(run, meta.nativeId)) return this.fail(run, 'busy')
    const authorized = () => sameLogAccess(current, this.sessions.lookup(input.sessionId))
    const { binary, state, env } = await this.cli.available(agent, run.root, cwd, authorized)
    if (run.stop) return
    if (!authorized()) return this.fail(run, 'missing')
    if (!binary || !state.available) return this.fail(run, state.problem ?? 'not-installed')
    const answer = await this.sessions.prepareAnswer(current, meta, input)
    if (run.stop) return
    if ('error' in answer) return this.fail(run, answer.error)
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!authorized()) return this.fail(run, 'missing')
      const occupancy = await this.cli.occupancy(agent, run.root, run.nativeId!, binary)
      if (run.stop) return
      if (occupancy) return this.fail(run, occupancy === 'open-elsewhere' ? occupancy : 'busy')
      if (!authorized()) return this.fail(run, 'missing')
      const changed = await answer.verifyTarget()
      if (run.stop) return
      if (sessionDecisionExpired(input.decision.at, Date.now())) return this.fail(run, 'stale')
      if (!changed) break
      if (changed !== 'catalog-changed') return this.fail(run, changed)
      if (attempt === 1) return this.fail(run, 'busy')
    }
    if (!authorized()) return this.fail(run, 'missing')
    const args = chatArgs(agent, cwd, meta.nativeId)
    const child = spawn(binary.path, args, { cwd, env, shell: false, stdio: 'pipe', detached: true })
    const taskId = run.task.taskId
    const output = new ChatOutput(agent, answer.text, () => {
      if (!this.active.has(taskId) || run.task.delivered) return
      this.update(run, { phase: 'sent', delivered: true })
      run.reply.resolve({ ok: true, task: run.task })
    })
    child.stdout.on('data', (data: Buffer) => output.stdout(data))
    child.stderr.on('data', (data: Buffer) => output.errors(data))
    child.stdin.on('error', () => { /* Delivery is confirmed only by the protocol. */ })
    child.once('error', () => { if (!child.pid) this.fail(run, 'launch') })
    let wroteInput = false
    child.once('spawn', () => {
      if (!this.active.has(taskId)) return
      if (run.stop) run.terminate?.()
      this.update(run, { pid: child.pid! })
      wroteInput = !run.stop
      if (wroteInput) this.written.set(input.requestId, { digest: this.requests.get(input.requestId)!.digest, at: input.decision.at,
        sessionId: input.sessionId, generation: logIdentity(current) })
      child.stdin.end(wroteInput ? answer.text : undefined)
    })

    const closed = Promise.withResolvers<void>()
    let cleaning = false
    const finish = () => {
      if (!this.active.has(taskId)) return
      output.end()
      const status = output.finish(!!run.task.delivered, wroteInput, run.stop)
      if (status.phase === 'failed' && !run.task.delivered && status.error === 'open-elsewhere') run.reply.resolve(reject(status.error))
      this.finish(run, { ...status, ...(!run.stop && child.exitCode && { exitCode: child.exitCode }),
        ...(!run.stop && child.signalCode && { signal: child.signalCode, phase: run.task.delivered ? 'failed' : status.phase }) })
    }
    const controller = new AbortController()
    let drain: ReturnType<typeof setTimeout>
    run.abandon = () => {
      controller.abort()
      clearTimeout(drain)
      child.stdout.destroy()
      child.stderr.destroy()
      child.stdin.destroy()
      child.unref()
      closed.resolve()
      finish()
    }
    run.terminate = () => {
      if (cleaning || !child.pid) return
      cleaning = true
      void stopGroup(child.pid, this.grace, this.termGrace, controller.signal).then(async drainMs => {
        if (!this.active.has(taskId)) return
        if (!drainMs) return run.abandon?.()
        drain = setTimeout(() => run.abandon?.(), drainMs)
        await closed.promise
        clearTimeout(drain)
        finish()
      })
    }
    child.once('exit', () => run.terminate?.())
    child.once('close', () => closed.resolve())
  }

  private update(run: Active, patch: Partial<ChatTask>) {
    run.task = { ...run.task, ...patch }
    const request = this.requests.get(run.task.requestId)
    if (run.task.delivered && request) request.result = Promise.resolve({ ok: true, task: run.task })
    this.changed(run.task)
  }

  private fail(run: Active, error: ChatError) {
    if (!this.active.has(run.task.taskId)) return
    run.reply.resolve(reject(error))
    this.finish(run, { phase: 'failed', error })
  }

  private pruneRequests(sessionId?: string) {
    const now = Date.now()
    const file = sessionId && this.sessions.lookup(sessionId)
    const generation = file && logIdentity(file)
    for (const [id, receipt] of this.written) {
      if (sessionDecisionExpired(receipt.at, now) || sessionId === receipt.sessionId && generation && generation !== receipt.generation) this.written.delete(id)
    }
    for (const [id, entry] of this.requests) {
      if (entry.expires !== undefined && (entry.expires <= now || this.requests.size - this.active.size > 200)) this.requests.delete(id)
    }
  }

  private finish(run: Active, patch: Partial<ChatTask>) {
    clearTimeout(run.timer)
    if (run.key) this.locks.delete(run.key)
    this.active.delete(run.task.taskId)
    const entry = this.requests.get(run.task.requestId)
    if (entry) {
      entry.expires = Date.now() + sessionDecisionLifetime
      this.requests.delete(run.task.requestId)
      this.requests.set(run.task.requestId, entry)
    }
    this.pruneRequests()
    this.update(run, { ...patch, endedAt: Date.now() })
    this.recent.set(run.task.taskId, run.task)
    if (this.recent.size > 40) {
      const oldest = this.recent.keys().next().value!
      this.recent.delete(oldest)
    }
    run.reply.resolve({ ok: true, task: run.task })
    run.closed.resolve()
  }

  private stopped(reason: 'timeout' | 'cancelled'): Partial<ChatTask> {
    return reason === 'timeout' ? { phase: 'failed', error: 'timeout' } : { phase: 'cancelled' }
  }

  private stop(run: Active, reason: 'timeout' | 'cancelled') {
    if (run.stop) return
    run.stop = reason
    if (!run.terminate) {
      this.finish(run, this.stopped(reason))
      return
    }
    run.terminate()
  }

  async shutdown() {
    this.quitting = true
    const runs = [...this.active.values()]
    for (const run of runs) this.stop(run, 'cancelled')
    if (!runs.length) return
    const deadline = setTimeout(() => {
      for (const run of runs) if (this.active.has(run.task.taskId)) run.abandon?.()
    }, this.grace + this.termGrace + 5000)
    try { await Promise.all(runs.map(run => run.closed.promise)) }
    finally { clearTimeout(deadline) }
  }
}

export function chatQuit(chat: { readonly count: number; shutdown(): Promise<unknown> }, confirm: (n: number) => boolean | Promise<boolean>, quit: () => void) {
  let stopping = false
  let ready = false
  return (event: { preventDefault(): void }) => {
    if (ready || (!stopping && !chat.count)) return true
    event.preventDefault()
    if (!stopping) {
      stopping = true
      const answered = (yes: boolean) => {
        if (yes) void chat.shutdown().then(() => { ready = true; quit() })
        else stopping = false
      }
      const answer = confirm(chat.count)
      if (typeof answer === 'boolean') answered(answer)
      else void answer.then(answered)
    }
    return false
  }
}
