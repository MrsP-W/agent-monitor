import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { record } from './committee-proposal.ts'
import { commandKinds, stepDigest, type AgreedStep, type AgreedSteps } from './project-commands.ts'
import { recordWrites, removedKeys } from './write-gate.ts'

/** 他点过头的命令、填的网址和用量上限。 */
export interface ProjectSettings {
  version: 1
  commands?: AgreedSteps
  site?: { url: string; on: boolean; at: number }
  /** 单位：token。 */
  limits?: { day?: number; task?: number }
  /** 「再加一些」加了多少，和点了「今天先停」的是哪几处。整份只管 day.date 那一天。 */
  extra?: { day?: { date: string; tokens: number }; tasks?: Record<string, number>; put?: string[] }
}

/** 一次上线或退回。 */
export interface Release {
  /** 也是 release-logs 里那份记录的文件名。 */
  id: string
  kind: 'release' | 'rollback'
  sha: string
  from?: string
  /** 这一版的内容是什么时候定下的。 */
  version: number
  /** 点同意时项目到了哪一版：退回以后靠它看出项目内容有没有再变。 */
  head: string
  /** 带上的文件和内容的摘要。 */
  carry?: Record<string, string>
  digest: string
  agreedAt: number
  /** kept 是核实过或他看过，线上没变，这次没有上去。 */
  state: 'agreed' | 'running' | 'verifying' | 'live' | 'failed' | 'unclear' | 'kept'
  /** 只有 failed 有：stopped 他点了停下；bad 他看过，打不开或不对劲。没有就是步骤自己没跑成。 */
  cause?: 'stopped' | 'bad'
  /** version 核实过是这一版；reachable 只知道网站能打开；seen 他看过，说是这一版。 */
  proof?: 'version' | 'reachable' | 'seen'
  /** 换一个编号再问，核实步骤也说是，或者前后说得不一样：靠它证明不了线上是这一版；他看过以后去掉。 */
  blind?: true
  /** 同意时清单上写的「怎么认出新版」。 */
  tell?: string
  /** 正在跑的是哪个程序、在做哪一步。 */
  process?: { pid: number; startedAt: number; doing?: 'run' | 'verify' | 'look' }
  startedAt?: number
  endedAt?: number
  tail?: string
  /** 没成功时网站打不打得开。 */
  reachable?: boolean
}

/** 合回前、上线前跑的一次检查。 */
export interface CheckResult {
  id: string
  tree: string
  commands: string
  at: number
  tookMs: number
  state: 'passed' | 'failed' | 'unrun' | 'timeout' | 'stopped'
  /** 最后 4000 字，去掉像密钥的内容。 */
  tail: string
}

export interface Patrol {
  version: 1
  /** 这份记录属于哪次设置（settings 里 site.at），对不上就从头记。 */
  of?: number
  asked?: number
  /** from 只有没查成时有：断网前最后一次看成是什么时候。 */
  last?: { at: number; state: 'ok' | 'down' | 'unknown'; why?: string; from?: number }
  outage?: { id: string; since: number; told?: number; thing?: string }
  gaps: { from: number; to: number }[]
  /** 旧的在前，只记变化。 */
  log: { at: number; state: 'ok' | 'down'; why?: string }[]
}

/** 每件等他定的事：什么时候出现、提醒过几次、上次什么时候提醒的。夜里攒着没弹的，times 还是 0。 */
export interface Reminders { version: 1; items: Record<string, { since: number; times: number; last?: number }> }

/** 列表都是旧的在前、新的接在后面。 */
export interface ProjectRecords {
  settings: ProjectSettings
  releases: { version: 1; releases: Release[] }
  checks: { version: 1; checks: CheckResult[] }
  patrol: Patrol
  reminders: Reminders
}
type Which = keyof ProjectRecords
/** 提醒是整个监控台一份，不分项目。 */
type GroupOf<K extends Which> = K extends 'reminders' ? null : string

/** id 是这一份在应用数据目录里的位置，从备份取回时用它指明是哪份；what、effect 直接给他看。 */
export interface Broken { state: 'broken'; id: string; what: string; effect: string }
export type Read<K extends Which> = { state: 'missing' } | { state: 'ok'; value: ProjectRecords[K] } | Broken

// 网址存在 settings 里，它坏了就分不出该叫上线还是交付，所以两个都写。
const words: Record<Which, Pick<Broken, 'what' | 'effect'>> = {
  settings: { what: '同意过的步骤、网址和用量上限', effect: '合回前的检查、上线或交付、巡检和用量上限先停用。' },
  releases: { what: '上线交付记录', effect: '现在不能上线、交付，也不能退回。' },
  checks: { what: '检查记录', effect: '合回前的检查先停用。' },
  patrol: { what: '巡检记录', effect: '巡检先停用。' },
  reminders: { what: '提醒记录', effect: '等你定的事先不弹提醒。' },
}
const empty: { [K in Which]: () => ProjectRecords[K] } = {
  settings: () => ({ version: 1 }),
  releases: () => ({ version: 1, releases: [] }),
  checks: () => ({ version: 1, checks: [] }),
  patrol: () => ({ version: 1, gaps: [], log: [] }),
  reminders: () => ({ version: 1, items: {} }),
}

type Test = (value: unknown) => boolean
const time: Test = value => Number.isFinite(value)
const whole: Test = value => Number.isSafeInteger(value) && value as number >= 0
const string: Test = value => typeof value === 'string'
const filled: Test = value => typeof value === 'string' && value !== ''
const matches = (pattern: RegExp): Test => value => typeof value === 'string' && pattern.test(value)
const oneOf = (...values: unknown[]): Test => value => values.includes(value)
const maybe = (test: Test): Test => value => value === undefined || test(value)
const listOf = (test: Test): Test => value => Array.isArray(value) && value.every(test)
const mapOf = (test: Test): Test => value => record(value) && Object.values(value).every(test)
/** 只查认识的字段，多出来的原样留着：同一个版本里后来加的字段，不能让这份变成坏的。 */
const shape = (fields: Record<string, Test>): Test => value => record(value) && Object.entries(fields).every(([key, test]) => test(value[key]))

// 编号要当文件名，提交号要交给 git，都不能是别的写法。
const id = matches(/^[\w-]+$/u), commit = matches(/^[0-9a-f]{40,64}$/u), digest = matches(/^[0-9a-f]{64}$/u)
const unique = (value: unknown) => new Set((value as { id: string }[]).map(item => item.id)).size === (value as unknown[]).length
const address: Test = value => {
  try {
    const url = new URL(value as string)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch { return false }
}
/** 执行的就是这里存的原文，所以要和他点头时的摘要对得上。 */
const agreed: Test = value => record(value) && Object.entries(value).every(([key, item]) => {
  const kind = commandKinds.find(one => one === key)
  if (!kind || !shape({ digest, at: time, run: filled, say: filled })(item)) return false
  return stepDigest(kind, item as AgreedStep) === (item as AgreedStep).digest
})
const release = shape({
  id, kind: oneOf('release', 'rollback'), sha: commit, from: maybe(commit), version: time, head: commit, carry: maybe(mapOf(digest)), digest, agreedAt: time,
  state: oneOf('agreed', 'running', 'verifying', 'live', 'failed', 'unclear', 'kept'),
  cause: maybe(oneOf('stopped', 'bad')), proof: maybe(oneOf('version', 'reachable', 'seen')), tell: maybe(string),
  process: maybe(shape({ pid: value => whole(value) && value !== 0, startedAt: time, doing: maybe(oneOf('run', 'verify', 'look')) })), startedAt: maybe(time), endedAt: maybe(time), tail: maybe(string),
  reachable: maybe(oneOf(true, false)), blind: maybe(oneOf(true)),
})
const valid: Record<Which, Test> = {
  settings: shape({
    commands: maybe(agreed), site: maybe(shape({ url: address, on: oneOf(true, false), at: time })),
    limits: maybe(shape({ day: maybe(whole), task: maybe(whole) })),
    extra: maybe(shape({ day: maybe(shape({ date: matches(/^\d{4}-\d\d-\d\d$/u), tokens: whole })), tasks: maybe(mapOf(whole)), put: maybe(listOf(string)) })),
  }),
  releases: shape({ releases: value => listOf(item => release(item) && ((item as Release).cause === undefined || (item as Release).state === 'failed'))(value) && unique(value) }),
  checks: shape({ checks: listOf(shape({ id, tree: commit, commands: filled, at: time, tookMs: time, state: oneOf('passed', 'failed', 'unrun', 'timeout', 'stopped'), tail: string })) }),
  patrol: shape({
    of: maybe(time), asked: maybe(time), last: maybe(shape({ at: time, state: oneOf('ok', 'down', 'unknown'), why: maybe(string), from: maybe(time) })),
    outage: maybe(shape({ id, since: time, told: maybe(time), thing: maybe(filled) })),
    gaps: listOf(shape({ from: time, to: time })), log: listOf(shape({ at: time, state: oneOf('ok', 'down'), why: maybe(string) })),
  }),
  reminders: shape({ items: mapOf(shape({ since: time, times: whole, last: maybe(time) })) }),
}

const keep = 50
function trim(which: Which, value: ProjectRecords[Which]) {
  if (which === 'checks') { const all = value as ProjectRecords['checks']; all.checks = all.checks.slice(-keep) }
  if (which === 'patrol') { const all = value as Patrol; all.log = all.log.slice(-keep) }
  // 名单可能是删掉以前取的，存的时候再去一遍。
  if (which === 'reminders') {
    const { items } = value as Reminders
    for (const id of Object.keys(items)) if (ofRemoved(id)) delete items[id]
  }
}
/** 这条提醒是不是删掉的项目的。编号写着「哪一种:谁的:…」。 */
export const ofRemoved = (id: string) => [...removedKeys].some(key => id.startsWith(key + ':', id.indexOf(':') + 1))

/** 和群记录的文件名同一个算法，立项的项目和别的群用同一套。 */
export const groupId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 24)

/** 6.0 新加的几份记录都从这里读写。root 是应用数据目录。 */
export class ProjectStore {
  private readonly queues = new Map<string, Promise<unknown>>()
  constructor(private readonly root: string) {}

  private id(group: string | null, which: Which) { return group === null ? `${which}.json` : `projects/${groupId(group)}/${which}.json` }

  /** 只有文件不存在才算没有。读不了、对不上、版本比认识的新，都算坏了：停用那一项，原文件不动。 */
  read<K extends Which>(group: GroupOf<K>, which: K): Promise<Read<K>> { return this.load(this.id(group, which), which) }
  /** 只知道在哪个位置、认不出是哪个群的也能读。这个位置不归这里存就返回 undefined。 */
  async at(id: string): Promise<Read<Which> | undefined> {
    const which = /^(?:projects\/[0-9a-f]{24}\/(settings|releases|checks|patrol)|(reminders))\.json$/u.exec(id)?.slice(1).find(Boolean) as Which | undefined
    return which && this.load(id, which)
  }
  private async load<K extends Which>(id: string, which: K): Promise<Read<K>> {
    try {
      const value: unknown = JSON.parse(await readFile(join(this.root, id), 'utf8'))
      if (record(value) && value.version === 1 && valid[which](value)) return { state: 'ok', value: value as unknown as ProjectRecords[K] }
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' } }
    return { state: 'broken', id, ...words[which] }
  }

  /**
   * 同一份排队改，change 直接改拿到的那一份，没改动就不写。坏了的不调 change、不写，把哪份坏了交回来。
   * 没存上会抛错，由点的那一步告诉他没存上。
   */
  update<K extends Which>(group: GroupOf<K>, which: K, change: (value: ProjectRecords[K]) => void | Promise<void>): Promise<Exclude<Read<K>, { state: 'missing' }>> {
    const id = this.id(group, which)
    const work = (this.queues.get(id) ?? Promise.resolve()).then(async () => {
      const now = await this.read(group, which)
      if (now.state === 'broken') return now
      const value = now.state === 'ok' ? now.value : empty[which](), before = JSON.stringify(value)
      await change(value)
      trim(which, value)
      const text = JSON.stringify(value), next = JSON.parse(text) as ProjectRecords[K]
      if (text !== before) {
        // 存进去一份自己都读不回来的，这一项就一直停用了。
        if (next.version !== 1 || !valid[which](next)) throw new Error(`${id} 改完的内容不对，没有存。`)
        await recordWrites.write(async () => {
          if (group !== null && removedKeys.has(group)) throw new Error(`${id} 的项目已经删了，没有存。`)
          await writeFileAtomic(join(this.root, id), text, { mode: 0o600, dirMode: 0o700 })
        })
      }
      return { state: 'ok' as const, value: next }
    })
    this.queues.set(id, work.catch(() => {}))
    return work
  }

  /** 项目删了：它的几份连同上线日志整个去掉，提醒里它的那几条也去掉。要先记进 removedKeys。 */
  async remove(group: string) {
    await recordWrites.write(() => rm(join(this.root, 'projects', groupId(group)), { recursive: true, force: true }))
    await this.update(null, 'reminders', () => {})
  }
}
