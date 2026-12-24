import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { askOutcomes, type AgentQuota, type DispatchRun, type GroupMessage } from '../shared/dispatch.ts'
import { taskParts } from '../shared/group-tasks.ts'
import { thingTitle } from '../renderer/workbench/monitor/dispatch-view.ts'
import { worktreeRoot } from './changes.ts'
import { stopGroup } from './chat.ts'
import { names, resetTime } from './group-quota.ts'
import type { GroupsOptions } from './groups.ts'
import { handoff } from './handoff.ts'

export const reportRule = '交回的报告第一行以『给总指挥：』开头，用两三句大白话说做了什么、结果怎样，后面最多再写五行：改了哪些文件、检查结果、没做完的。大方案、审查和调研的报告不受五行限制。'

type Worker = DispatchRun['agent']
const mention = /@(codex|antigravity)(?![\w-])/giu
export function mentions(text: string) {
  return [...new Set([...text.matchAll(mention)].map(m => m[1]!.toLowerCase() as Worker))]
}

const ASK_LIMIT = 1500
const MORE = '…（后面略，原文见群记录）'

/** 拍板原题超长时按字符截断并加省略提示，与 handoff 保持一致。 */
function clipAsk(text: string): string {
  const chars = Array.from(text)
  if (chars.length <= ASK_LIMIT) return text
  return chars.slice(0, ASK_LIMIT - Array.from(MORE).length).join('') + MORE
}

interface Assignment {
  message: string
  task: string
  look: boolean
  files: boolean
  reason: string
}
/** 找出总指挥这句话回答的是哪道拍板题；没带 answer 时按群里的 askOutcomes 规则配对。 */
export function answeredAsk(message: GroupMessage, history: readonly GroupMessage[]): GroupMessage | undefined {
  if (message.answer !== undefined) return history.find(item => item.kind === 'ask' && item.id === message.answer)
  const all = history.some(item => item.id === message.id) ? history : [...history, message]
  const { replies } = askOutcomes(all)
  const askedId = [...replies].find(([, reply]) => reply.id === message.id)?.[0]
  return askedId !== undefined ? history.findLast(item => item.kind === 'ask' && item.id === askedId) : undefined
}

export function assignment(message: GroupMessage, history: GroupMessage[], dir: string, files: string, reason: string): Assignment {
  // 任务第一行最多二十个字，截断时的省略号也算在内。
  const title = thingTitle(message.text.replace(mention, ''), 19) || '总指挥点名的活'
  const asked = answeredAsk(message, history)
  const focus = (message.owner === message.id ? 'new' : message.owner) ?? message.task ?? (asked ? taskParts(history).find(part => part.messages.some(item => item.id === asked.id))?.id : undefined)
  // 回答拍板题（点选项或手打回复）时原样带上原题，避免被背景里的长话挤掉或和别的待答题混掉。
  const question = asked ? '总指挥回答的这道题：' + clipAsk(asked.text) : ''
  const task = [title, question, '总指挥原话：' + message.text, '背景：' + handoff(history, { dir, ...(focus !== undefined && { task: focus }) }), files,
    '边界：删数据、停服、花钱、对外发消息、正式上线、改产品方向、新建或轮换密钥、修改权限都不做，遇到就停下在报告里说明。不提交、不发布。' +
      (message.look ? '只看不改，只查清楚、说结论。' : ''), reportRule].filter(Boolean).join('\n')
  return { message: message.id, task, look: !!message.look, files: !!files, reason }
}

/** 只存监控台自己派的活。登记时用会话、开始时间和进程号核对，不能凭标题猜。 */
export interface DirectJob extends Assignment {
  agent: Worker
  session: string
  at: number
  pid: number
  root?: string
  switched: boolean
  stopped?: true
  run?: string
}
export interface DirectGroup { dir: string; session?: string; direct?: DirectJob[]; runOrigins?: Record<string, string> }

const recovery = (agent: Worker, quotas: AgentQuota[]) => {
  const time = quotas.find(q => q.agent === agent)?.resetsAt
  return names[agent] + (time ? ' 预计 ' + resetTime(time) + ' 恢复' : ' 的恢复时间还不知道')
}

interface Host {
  rolesFile(key: string): Promise<string>
  writing(key: string, agent: Worker, message: string, words?: string): Promise<void>
  save(): Promise<void>
  /** 用量到线了，不再派新的活。message 是引出它的那句话。 */
  over(key: string, message: string): Promise<boolean>
  /** 引出它的那件事，他现在说的是不是只看不改。 */
  looked(key: string, message: string): Promise<boolean>
  /** missed 写明是哪一家没派出去或没留下结果，任务卡按没做完算。 */
  status(key: string, text: string, origin: string, missed?: Worker): Promise<void>
  claudeDirs(): string[]
  active(): boolean
  changed(): void
  /** 派活脚本退出了，马上去查结果。 */
  finished(): void
  now(): number
}

export class DirectDispatch {
  private readonly children = new Map<DirectJob, { child: ChildProcess; key: string }>()
  private readonly generations = new Map<string, number>()
  private readonly writing = new Map<string, Worker>()
  /** 正在进行的「都停下」。 */
  private readonly halts = new Set<Promise<void>>()
  constructor(private readonly options: GroupsOptions, private readonly host: Host) {}

  generation(key: string) { return this.generations.get(key) ?? 0 }
  interrupt(key: string) { this.generations.set(key, this.generation(key) + 1) }
  /** 「都停下」开始时登记，返回停完时要调的。 */
  halting() {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.halts.add(promise)
    return () => { this.halts.delete(promise); resolve() }
  }
  get active() { return this.children.size > 0 }
  get keys() { return [...this.children.values()].map(item => item.key) }
  /** 点了停就先记下，不再换人。返回点的时候开着的这几份，后面只停它们：等的时候他可能又点名派了一份。 */
  mark(group: DirectGroup | undefined) {
    const jobs = [...group?.direct ?? []]
    for (const job of jobs) job.stopped = true
    return jobs
  }
  /** 已经登记的活先由派活脚本自己收尾，这里只停还没登记的和没停下来的。 */
  async stop(group: DirectGroup, jobs = this.mark(group)) {
    await Promise.all(jobs.map(async job => {
      const child = this.children.get(job)?.child
      if (child?.pid && child.exitCode === null && !child.signalCode)
        await stopGroup(child.pid, 2_000, 3_000, new AbortController().signal)
    }))
    if (jobs.length) await this.host.save()
  }

  private async writer(root: string) {
    for (const run of (await this.options.dispatch.state())?.runs ?? []) {
      if (run.state === 'running' && run.role === 'write' && run.dir && await worktreeRoot(run.dir) === root) return names[run.agent]
    }
    for (const dir of this.host.claudeDirs()) if (await worktreeRoot(dir) === root) return names.claude
    for (const [job, { child }] of this.children) if (job.root === root && child.exitCode === null && !child.signalCode) return names[job.agent]
  }

  async dispatch(key: string, group: DirectGroup, work: Assignment, targets: Worker[], quotas: AgentQuota[], generation: number, named: string) {
    let writer: Worker | undefined
    for (const target of targets) {
      if (writer) {
        await this.host.status(key, `这次没派给 ${names[target]}，请等 ${names[writer]} 改完这个项目再派。`, work.message, target)
        continue
      }
      const agent = await this.send(key, group, work, target, quotas, generation, false, named)
      if (agent && !work.look) writer = agent
    }
  }

  private async send(key: string, group: DirectGroup, work: Assignment, requested: Worker, quotas: AgentQuota[], generation: number, resume = false, named?: string) {
    const missed = (text: string) => this.host.status(key, text, work.message, requested)
    // 他那句已经在群里了，不说一声，重开以后看着就像派出去了。
    const left = () => missed(resume ? '监控台退出了，没有换人接着做。要接着做再发一次。' : '监控台退出了，这次没派出去。要的话再发一次。')
    if (await this.host.over(key, work.message)) return this.host.active() ? missed('被用量上限挡住了，这次没派出去。') : left()
    const other = requested === 'codex' ? 'antigravity' : 'codex'
    const out = (agent: Worker) => quotas.some(q => q.agent === agent && q.state === 'out')
    const switched = resume || out(requested)
    if (switched && out(other)) return missed('两家的额度都用完了。' + recovery(requested, quotas) + '，' + recovery(other, quotas) + '。')
    if (switched && !work.look && requested === 'codex') return missed(recovery(requested, quotas) + '。改文件的活不会自动转给 Antigravity，想换就 @Antigravity 重新说一遍要做什么。')
    const agent = switched ? other : requested
    if (work.look && work.files && agent === 'antigravity') return missed(switched ? recovery('codex', quotas) + '。只看不改时 Antigravity 看不到附件，没法换给它，这次没派出去。' : '只看不改时 Antigravity 看不到附件，这次没派出去。请改成 @Codex。')
    // 设置里关掉的那家不读它的记录，派出去就收不到汇报。
    if (this.options.disabled().includes(agent)) return missed('「设置」里没打开 ' + names[agent] + '，这次没派出去。先打开再发一次。')
    const root = work.look ? undefined : await worktreeRoot(group.dir)
    if (!work.look && !root) return missed('这个文件夹没有用 Git 管理版本，Claude Code 用不了时不能直接让别家改文件。只是查问题的话，切到「只看不改」再发一次。')
    if (root) {
      let busy = await this.writer(root)
      // 占着项目的那份可能正在停，停完再看。换人的不等：「都停下」最后也要查一遍派活，会互相等死。
      if (busy && this.halts.size && !resume) {
        await Promise.all(this.halts)
        if (generation !== this.generation(key)) return
        busy = await this.writer(root)
      }
      // 检查期间别的群可能抢先派出，登记前也只允许一家写。
      const owner = this.writing.get(root)
      if (busy || owner) return missed(`这次没派给 ${names[agent]}，请等 ${busy ?? names[owner!]} 改完这个项目再派。`)
      this.writing.set(root, agent)
    }
    const told = Promise.withResolvers<void>()
    try {
      const cli = this.options.cli
      await cli.refreshShellEnvironment()
      const rolesFile = await this.host.rolesFile(key)
      const env = cli.environment(agent === 'codex' ? 'codex' : 'agy', await cli.root('codex'))
      if (generation !== this.generation(key)) return
      if (!this.host.active()) return left()
      // 前一家干着的时候他可能改了主意，换人不能替他接着改。
      if (resume && !work.look && await this.host.looked(key, work.message)) return missed('你已经改成只看不改，没有换人接着改。要接着改再说一句。')
      if (!work.look) await this.host.writing(key, agent, work.message, named)
      if (generation !== this.generation(key)) return
      if (!this.host.active()) return left()
      const session = group.session!
      const task = resume ? work.task.replace('\n', '\n前一家做到一半停了，已有的改动留着，接着做。\n') : work.task
      const script = agent === 'codex' ? 'codex-worker' : work.look ? 'agy-ask' : 'agy-worker'
      const args = work.look ? ['--read', group.dir, task] : [agent === 'codex' ? group.dir : root!, task]
      let child: ChildProcess
      const at = this.host.now()
      try {
        child = spawn(join(this.options.home, 'bin', script), args, { cwd: group.dir, detached: true, stdio: 'ignore',
          env: { ...env, AGENT_ROLES_FILE: rolesFile, CLAUDE_CODE_SESSION_ID: session } })
        await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      } catch { return missed('没能启动 ' + names[agent] + '，这次没有派出去。') }
      child.unref()
      const job: DirectJob = { ...work, agent, session, switched, pid: child.pid!, at, ...(root && { root }) }
      group.direct ??= []
      group.direct.push(job)
      this.children.set(job, { child, key })
      // 脚本可能一启动就退出，等「已经派给谁」写完、让出文件夹再查，免得结果排到它前面。
      child.once('exit', () => { void told.promise.then(() => this.host.finished()) })
      this.host.changed()
      if (generation !== this.generation(key)) {
        // 只停这一份，等的时候可能又派了别的。
        job.stopped = true
        await this.stop(group, [job])
        return
      }
      // 已经派出去了，登记没存上也不能让总指挥再派一遍，下次存盘一起补。
      await this.host.save().catch(() => {})
      const why = switched ? names[requested] + (resume ? ' 没做完就停了，已经换给 ' : ' 额度用完了，已经换给 ') : '已经直接派给 '
      await this.host.status(key, work.reason + '，' + why + names[agent] + '，做完会在群里汇报' + (work.look ? '。' : '。改动不会自动提交，请到「看改动」里核对。'), work.message)
      return agent
    } finally {
      if (root) this.writing.delete(root)
      told.resolve()
    }
  }

  /** 脚本登记前，进度和看板先用刚派出时的资料。 */
  pending(group: DirectGroup, runs: DispatchRun[], transfers?: Map<string, string>) {
    const origins: Record<string, string> = {}
    for (const job of group.direct ?? []) {
      const transfer = [...transfers ?? []].find(([id]) => job.run === id || (!job.run && id.endsWith('-' + job.pid)))
      const run = runs.find(item => transfer ? item.id === transfer[1] && item.session === job.session : this.matches(job, item))
      if (run) {
        origins[run.id] = job.message
        this.align(job, run, runs)
        continue
      }
      const child = this.children.get(job)?.child
      if (!child || child.exitCode !== null || child.signalCode) continue
      const id = 'direct:' + job.message + ':' + job.pid
      origins[id] = job.message
      runs.push({ id, agent: job.agent, role: job.look ? 'read' : 'write', session: job.session,
        state: 'running', dir: group.dir, startedAt: job.at, lastAt: job.at, model: '', steps: [], files: 0, title: job.task.split('\n')[0]! })
    }
    return origins
  }

  private align(job: DirectJob, run: DispatchRun, runs: DispatchRun[]) {
    // 派活记录只精确到秒，不能把交回时间排到总指挥开口以前。
    const start = Math.max(job.at, run.startedAt)
    runs[runs.indexOf(run)] = { ...run, startedAt: start, lastAt: Math.max(start, run.lastAt),
      ...(run.endedAt !== undefined && { endedAt: Math.max(start, run.endedAt) }) }
  }

  private matches(job: DirectJob, run: DispatchRun) {
    return run.session === job.session && (job.run ? job.run === run.id :
      run.id.endsWith('-' + job.pid) && run.startedAt >= Math.floor(job.at / 1000) * 1000)
  }

  owns(group: DirectGroup, id: string, transfers?: Map<string, string>) {
    if (id.startsWith('direct:')) return true
    const parent = [...transfers ?? []].find(([, child]) => child === id)?.[0]
    return group.direct?.some(job => job.run === id || (parent ?? id).endsWith('-' + job.pid))
  }

  /** 扫描期间刚退出的脚本，要等下次看到它的完整记录再判断。 */
  completed() {
    return new Set([...this.children].filter(([, { child }]) => child.exitCode !== null || child.signalCode).map(([job]) => job))
  }

  async reconcile(key: string, group: DirectGroup, runs: DispatchRun[], transfers: Map<string, string> | undefined,
    completed: Set<DirectJob>, settled: (run: DispatchRun) => boolean, read: () => Promise<AgentQuota[]>) {
    const generation = this.generation(key), direct = new Map<string, string>()
    for (const job of [...group.direct ?? []]) {
      const transfer = [...transfers ?? []].find(([id]) => job.run === id || (!job.run && id.endsWith('-' + job.pid)))
      const run = runs.find(item => transfer ? item.id === transfer[1] && item.session === job.session : this.matches(job, item))
      if (run) {
        direct.set(run.id, job.message)
        this.align(job, run, runs)
      }
      if (run && job.run !== run.id) {
        job.run = run.id
        group.runOrigins ??= {}
        group.runOrigins[run.id] = job.message
        if (transfer) {
          job.switched = true
          await this.host.status(key, 'Antigravity 已经换给 Codex 接着查，做完会在群里汇报。', job.message)
        }
        await this.host.save()
      }
      const child = this.children.get(job)?.child
      if (run ? !settled(run) : child && !completed.has(job)) continue
      if (!this.host.active()) continue
      this.children.delete(job)
      group.direct = group.direct!.filter(item => item !== job)
      if (!group.direct.length) delete group.direct
      await this.host.save()
      if (job.stopped || generation !== this.generation(key)) continue
      const quota = run ? run.state === 'failed' && (run.reason === 'quota' || run.reason === 'handoff' || run.exitCode === 75) : child?.exitCode === 75
      if (quota && !job.switched) {
        const { task, look, files, reason, message } = job
        const next = await this.send(key, group, { task, look, files, reason, message }, job.agent, await read(), generation, true)
        // 已换人接手，前一家的失败不算这份任务的最终结果。
        if (next && run) direct.set(run.id, '')
      } else if (!run) await this.host.status(key, names[job.agent] + ' 没有留下派活记录，没能确认结果。', job.message, job.agent)
    }
    return direct
  }
}
