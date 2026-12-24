import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative } from 'node:path'
import type { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify, stripVTControlCharacters } from 'node:util'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import type { ChangeFile } from '../shared/changes.ts'
import { digestOf } from '../shared/consent.ts'
import { riskKinds, type CommandKind, type ProjectAnswer, type ReleaseFacts, type ReleasePlan, type ReleaseRun, type ReleaseView, type RiskKind } from '../shared/project.ts'
import { secretName, unlock } from './automations.ts'
import { commands, environment, line, secret, worktreeRoot, type Tree } from './changes.ts'
import { redactExplainText } from './explain-sensitive.ts'
import { leaderStamp, psWait, stopGroup } from './preview-process.ts'
import { checkCarry, commandFile, parseCommands, readCommands, stepDigest, type CommandsRead, type CommandStep } from './project-commands.ts'
import { outcome, usualRemote } from './release-facts.ts'
import { cutShort, leads, mentions, pushes, stepParts, type Split } from './release-guard.ts'
import { present } from './project-stage.ts'
import { groupId, type Broken, type CheckResult, type ProjectStore, type Release as Saved } from './project-store.ts'

/**
 * 上线和退回。会动到他线上的网站，所以宁可不做，不可多做：只执行他点过头、另存下来的那一份步骤，
 * 从他看到的那一版建的干净副本里跑；清单上的任何一样变了就作废；一次同意只用一次；中途断了不接着做、不重来。
 */

type Git = Tree['git']
/** 记录里另有核对出来的两样，和 restored：上线记录是单独从备份取回来的，见 record-quiet.ts。存取的那份不认识也会原样留着。 */
type Release = Saved & ReleaseFacts & { restored?: true }
export interface ReleaseHost {
  /** 应用数据目录，要是真实路径：副本建在里面，路径上有链接就认不出是不是自己建的。 */
  root: string
  home: string
  store: ProjectStore
  now(): number
  /** 立了项的群。 */
  projects(): Promise<readonly string[]>
  /** 群所在的项目文件夹，和还没合回的事的名字。没立项的群为空。 */
  project(key: string): Promise<{ dir: string; things: string[] } | null>
  /** 这一阶段还没通过时，第几阶段、有几条没做到。只有列上线清单、或项目文件夹不在时问：算阶段的那边要来问线上的情况，别处也问就绕回来了。文件夹不在时它抛错，结了项的不抛。 */
  unmet(key: string): Promise<{ step: number; unmet: number } | undefined>
  /** 和他在终端里一样的环境，取不到为空。 */
  environment(): Promise<NodeJS.ProcessEnv | undefined>
  /** 对这一版跑自动检查，查过的直接给上次的结果。dir 是群的文件夹，不一定是仓库最外层。 */
  check(project: { key: string; dir: string }, sha: string, run: string): Promise<CheckResult | Broken>
  /** 他给这个群填的网址现在打不打得开；只收群，免得拿它访问别的地址。没填为空。 */
  reach(key: string): Promise<{ state: 'ok' | 'down' | 'unknown'; why?: string } | undefined>
  dependencies(root: string, copy: string, git: Git): Promise<void>
  /** observed-command.ts 里拆命令的那个。 */
  split: Split
  /** 这个群的上线情况变了，请界面重新取。 */
  changed(key: string): void
  /** 只有测试才改：换编号再问时，比第一遍用掉的时间多等多久。 */
  spareMs?: number
}

type Process = NonNullable<Release['process']>
type Patch = { [K in keyof Release]?: Release[K] | undefined }

const under: readonly Release['state'][] = ['agreed', 'running', 'verifying']
const doubtful = ({ state }: Release) => under.includes(state) || state === 'failed' || state === 'unclear'
/** 还等他说是哪一版。 */
const asking = ({ state, proof }: Release) => state === 'unclear' || (state === 'live' && proof === 'reachable')
/** 上线记录是单独取回来的，备份以后上过什么不知道：要他先说线上是哪一版，或者核对出来。 */
const adrift = ({ state, restored }: Release) => state === 'unclear' && restored === true
/** 步骤一行都没跑过就停下、失败的：线上没有动过。 */
const unrun = ({ state, startedAt }: Release) => state === 'failed' && startedAt === undefined
/** 没成功的，核实步骤分不出、或者没有核实步骤，只能他自己看：也收他说的，不然没有出路。他说过不对劲的不再问。 */
const byEye = (one: Release, verify: boolean) => one.state === 'failed' && !unrun(one) && (one.blind === true || (!verify && one.cause !== 'bad'))

interface Back { sha: string; from: string; /** 清单上写「换下」的那一版。 */ shown: string; half: boolean; tell?: string }
export interface Standing { now?: Release; live?: Release; /** 最后核实过的那次；now 是取回来的，就是它以前的那次。 */ sure?: Release; back?: Back; undone?: Release; /** now 那次一行都没跑，线上还是它以前那样，不算说不准。 */ still?: true; /** 上线记录取回来以后，线上是哪一版一直没定。 */ adrift?: true }
/**
 * 从历次记录算出现在的样子，records 旧的在前。live 说不准时是上一次核实过的那版；
 * back 是能退回的那版：只退到核实过的，只知道网站能打开的不算。取回来的那次还没说清以前没有它：换下来的是哪版不知道，照记录退会多退。
 */
export function standing(records: readonly Release[]): Standing {
  const sure: Release[] = []
  let now: Release | undefined, live: Release | undefined, idle: Release | undefined, before: Release | undefined, lost = false
  for (const item of records) {
    // 没动过线上的，只写它的结果；线上是哪版、能退回哪版，照它以前的算。
    idle = unrun(item) ? item : undefined
    // 没开始就收掉的（没核对过，也没问过他）一样：前面那次还等他看的，接着等。
    if (idle || (item.state === 'kept' && item.startedAt === undefined && !item.proof)) continue
    if (item.state === 'kept') {
      // 他说「没变」，只是说这次没动；之前那次没做完、还等他看的，线上照样说不准，要接着请他处理。
      if (item.proof !== 'version' && now && (doubtful(now) || asking(now))) continue
      now = item
      if (item.proof === 'version') { live = sure.at(-1); lost = false }
      continue
    }
    now = item
    before = adrift(item) ? sure.at(-1) : undefined
    if (adrift(item)) lost = true
    // 取回来的那次，当时核实过的还算核实过。
    if (item.state !== 'live' && !(adrift(item) && item.proof)) { live = sure.at(-1); continue }
    live = item
    // 退回以后，退下来的那版和它后面的都不再是「上一版」。
    const at = sure.findLastIndex(one => one.sha === item.sha)
    if (at >= 0 && item.kind === 'rollback') sure.length = at + 1
    if (item.proof === 'reachable') continue
    lost = adrift(item)
    if (sure.at(-1)?.sha === item.sha) sure.pop()
    sure.push(item)
  }
  const told = (sha: string) => records.findLast(one => one.sha === sha && one.tell !== undefined)?.tell
  let back: Back | undefined
  if (now && adrift(now)) back = undefined
  else if (now && doubtful(now)) {
    // 退回没成的，再退还是退到同一版：换回上一次核实过的，等于又放上他要退掉的那版。
    if (now.kind === 'rollback') back = { sha: now.sha, from: now.from!, shown: now.sha, half: true }
    else if (live) back = { sha: live.sha, from: now.sha, shown: now.sha, half: true }
  } else if (live) {
    const before = sure.findLast(one => one.sha !== live.sha)
    if (before) back = { sha: before.sha, from: live.sha, shown: live.sha, half: false }
  }
  const tell = back && told(back.sha), last = now && adrift(now) ? before : sure.at(-1)
  const latest = idle ?? now
  return { ...(latest && { now: latest }), ...(idle && !(now && doubtful(now)) && { still: true as const }), ...(live && { live }), ...(last && { sure: last }), ...(back && { back: { ...back, ...(tell !== undefined && { tell }) } }), ...(live?.kind === 'rollback' && { undone: live }), ...(lost && { adrift: true as const }) }
}

interface Place { dir: string; root: string; prefix: string; common: string; git: Git; head: string; branch?: string; things: string[] }
interface Ready { plan: ReleasePlan; /** 现在不能执行的原因。 */ stop?: string; place: Place; sha: string; from?: string; /** 线上还可能停着的别的版本，见 others()。 */ rest: string[]; run: string; verify?: string; carry: Record<string, string>; /** 带过、要带的文件，里面写着的值不能出现在记录里。 */ private: string[]; site?: string; /** 步骤推代码推给谁，没换成地址的。 */ sends: readonly string[]; /** 代码可能推到的每一处，见 routes()。 */ all: Routes }
interface Job {
  id: string
  phase: 'run' | 'verify' | 'look'
  /** 有步骤在跑或马上要跑，能停下。 */
  open: boolean
  pid?: number
  stopped?: true
  /** 停一整组要一会儿，停完才能放开。 */
  halt?: Promise<void>
  /** 步骤已经放行，线上可能动过了。 */
  begun?: true
  /** 终端里的变量。这一次前后几步用同一份：上线以后才取不到的，不能让核实做不成。 */
  env?: NodeJS.ProcessEnv
  /** 记录里要遮住的值。 */
  hide: string[]
}

/** 说得清的原因，直接写给他看。 */
class Refused extends Error {}
const missing = (site: string | undefined) => (title: string) => (site === undefined ? '换过以后会没有：' : '线上会没有：') + title
const has = (git: Git, sha: string) => git(['cat-file', '-e', sha + '^{commit}']).then(() => true, () => false)
/** 这个群以前上线时另外带过的文件。 */
const carriedNames = (records: readonly Release[]) => records.flatMap(one => Object.keys(one.carry ?? {}))
const names = (data: string) => data.split('\0').filter(Boolean)
const sum = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const wordOf = (kind: 'release' | 'rollback', site: string | undefined) => kind === 'rollback' ? '退回' : site === undefined ? '交付' : '上线'
const untouched = (kind: 'release' | 'rollback', site: string | undefined) => `还没有开始${wordOf(kind, site)}，${site === undefined ? '什么都' : '线上'}没有动过。`
/**
 * 除了 sha 这一版，线上还可能停着哪几版：最后核实过的，加上它以后跑过步骤的每一版。一行都没跑的、认定没上去的不算。
 * 一版都没有时，用更早跑过的另一版，只看核实步骤认不认得出版本。
 * 问的就是 sha 那一次的，records 只给到它以前：它要是没核实到的退回，会把退下来的那版也从核实过的里去掉。
 */
function others(records: readonly Release[], sha: string) {
  const { sure } = standing(records), ran = records.filter(one => !unrun(one) && one.state !== 'kept'), rest = new Set(ran.slice(sure && ran.indexOf(sure)).map(one => one.sha))
  rest.delete(sha)
  const older = ran.findLast(one => one.sha !== sha)
  return rest.size ? [...rest] : older ? [older.sha] : []
}
const notSaved: ProjectAnswer = { state: 'failed', why: '没存上，再点一次试试。' }
const unread = ({ what, effect }: Broken) => `${what}读不出来。${effect}`

const maxTail = 4000
/** 一份记录最多留这么多，再早的不要：步骤一直往外写时，不能把硬盘写满的那份再整个读进来。 */
const maxLog = 1024 * 1024
/** 有的核实步骤会一直等到网站换成新版才结束，换了编号就等不到。它先等一会儿再看的也要等够，所以每一遍在第一遍用掉的时间上再加这么多。 */
const spareMs = 30_000
/** 重开以后隔多久看一眼还在跑的步骤做完没有。它已经不归监控台管，做完了没有通知。 */
const lookMs = 2000
/** 领头的程序结束后，跟着收尾的（比如还在写日志的）最多等这么多次、每次 50 毫秒；再不结束就是放到后台去做了。 */
const lingers = 20

// 收到放行才开始：先把是哪个程序记到盘上。监控台在这之前退出，它读不到放行，自己就结束了，什么都没做。
const gate = 'read -r <&3 || exit 1; exec 3<&-; exec /bin/zsh -c "$1"'
// 换编号再问的可能永远等不到，监控台一退出就没人停它：另留一个等在这头，那头断了就把整组停掉。
const leashed = 'read -r <&3 || exit 1; { read -r <&3; kill -9 0 } & exec 3<&-; exec /bin/zsh -c "$1"'

export class Releases {
  private readonly jobs = new Map<string, Job>()
  /** 每个群、每种清单最近给他看的那一份。没给他看过的摘要一律不认。 */
  private readonly shown = new Map<string, string>()
  private readonly checks = new Map<string, CheckResult | 'running'>()
  /** 没通过、没跑起来，而且已经给他看过的：他再打开清单时重新查。 */
  private readonly told = new Set<string>()
  /** 已经不归这里等、但还在跑的步骤：上次退出时留下的，和步骤自己放到后台的。按记录编号存。 */
  private readonly left = new Map<string, { key: string; process: Process }>()
  /** 没存上的几笔：这次打开时先顶用，下次存这个群的记录时一起补上。一直没补上就退出的，重开后按不清楚处理。 */
  private readonly unsaved = new Map<string, { key: string; patch: Patch }>()
  /** 每个群正在收拾的副本和记录。要建新副本的先等它做完，免得把新的当成上次留下的。 */
  private readonly sweeping = new Map<string, Promise<void>>()
  constructor(private readonly host: ReleaseHost) {}

  /** 正在上线、退回的是哪几个群，包括已经不归这里等、但还在跑的。只是再核对的不动线上，不算。 */
  private working() {
    return [...[...this.jobs].filter(([, job]) => job.phase !== 'look').map(([key]) => key), ...[...this.left.values()].filter(one => one.process.doing !== 'look').map(one => one.key)]
  }
  /** 正在上线或退回：这时不合回、不提交，退出前要问他。 */
  busy(key: string) { return this.working().includes(key) }
  /** 步骤放行了没有：没有的话线上还没动过，叫停就不会再开始。 */
  begun(key: string) { return this.jobs.get(key)?.begun ?? !this.jobs.has(key) }
  get count() { return this.working().length }
  /** 这个群的干净副本都建在这里面。和还没遮过的输出一样，不放在 projects 里：那里每天整个备份，密码会跟着存进去。 */
  copies(key: string) { return join(this.host.root, 'release-copy', groupId(key)) }
  /** 步骤直接写的输出，还没遮过。 */
  private raw(key: string, id: string) { return join(this.host.root, 'release-running', groupId(key), id + '.log') }
  /** 步骤里跑过的每条 git 命令，git 自己写的。远端地址里可能有密码，所以和没遮过的输出放在一起，用完就删。 */
  private trace(key: string, id: string) { return join(this.host.root, 'release-running', groupId(key), id + '.git') }

  private log(key: string, id: string) { return join(this.host.root, 'projects', groupId(key), 'release-logs', id + '.log') }

  private async place(key: string): Promise<Place | undefined> {
    const project = await this.host.project(key)
    const root = project && await worktreeRoot(project.dir)
    if (!project || !root) return
    const dir = await realpath(project.dir), git = commands(root, await environment(this.host.home))
    const common = await realpath(line(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])))
    const head = line(await git(['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => ''))
    // 副本里照这个名字建分支，所以要原名：有同名标签时，git 给的短名会多一截。
    const branch = line(await git(['symbolic-ref', '-q', 'HEAD']).catch(() => '')).replace(/^refs\/heads\//u, '')
    return { dir, root, prefix: relative(root, dir), common, git, head, things: project.things, ...(branch && { branch }) }
  }

  private async records(key: string): Promise<Release[] | Broken> {
    const read = await this.host.store.read(key, 'releases')
    if (read.state === 'broken') return read
    return read.state === 'missing' ? [] : read.value.releases.map(item => ({ ...item, ...this.unsaved.get(item.id)?.patch }) as Release)
  }

  /** 写上线记录都走这里：以前没存上的几笔一起补上，否则重开以后，核实过的那版会变成不清楚。 */
  private async write(key: string, change: (records: Release[]) => void) {
    let late: [string, { key: string; patch: Patch }][] = []
    const done = await this.host.store.update(key, 'releases', value => {
      late = [...this.unsaved].filter(([, one]) => one.key === key)
      for (const [id, { patch }] of late) Object.assign(value.releases.find(item => item.id === id) ?? {}, patch)
      change(value.releases)
    })
    if (done.state === 'ok') for (const [id, one] of late) if (this.unsaved.get(id) === one) this.unsaved.delete(id)
    return done
  }

  /** 改一条记录，值为空的是去掉那一项。must：没存上就抛错，不往下做。 */
  private async save(key: string, id: string, patch: Patch, must = false) {
    try {
      const done = await this.write(key, records => { Object.assign(records.find(item => item.id === id) ?? {}, patch) })
      if (done.state === 'broken') throw new Error(unread(done))
    } catch (error) {
      if (must) throw error
      this.unsaved.set(id, { key, patch: { ...this.unsaved.get(id)?.patch, ...patch } })
    }
  }

  /** 要上线的那一版里的 项目命令.json：没提交的改动不带上线，也不算数。同意命令的卡片也从这里取，两边说的才是同一份。 */
  async commands(key: string): Promise<CommandsRead> {
    const place = await this.place(key)
    if (place?.head) return this.committed(place)
    const project = await this.host.project(key)
    if (project) await this.here(key, project.dir)
    return { state: 'missing' }
  }
  /** 项目文件夹不在了（外接硬盘拔了、搬走了）就抛错，当这次没读成：不能说成没有上线步骤、没有新改动。结了项的可能是他自己删的，照常往下给，这由阶段那边分。 */
  private async here(key: string, dir: string) { if (!await present(dir)) await this.host.unmet(key) }
  /** 登记过的上线、退回步骤：他点过头的，和项目里现在写着的。助手自己跑这些要拦下。 */
  async steps(key: string): Promise<string[]> {
    const project = await this.host.project(key)
    if (!project) return []
    const [settings, file] = await Promise.all([this.host.store.read(key, 'settings'), readCommands(project.dir).catch(() => undefined)])
    const all = [settings.state === 'ok' ? settings.value.commands : undefined, file?.state === 'ok' ? file.commands : undefined]
    return [...new Set(all.flatMap(one => [one?.release?.run, one?.rollback?.run]).filter(run => run !== undefined))]
  }
  private async committed({ git, head, prefix }: Place): Promise<CommandsRead> {
    const path = join(prefix, commandFile)
    if (!await git(['ls-tree', '-z', '--name-only', head, '--', path])) return { state: 'missing' }
    return parseCommands(await git(['show', `${head}:${path}`]))
  }

  /** 两版之间的改动说明。from 为空，或那一版在项目里已经找不到，就从头列。各处的改动数都从这里数。 */
  private async titles({ git }: Place, from: string | undefined, to: string) {
    if (!await has(git, to)) return []
    const known = from !== undefined && await has(git, from)
    return [...new Set(names(await git(['log', '-z', '--no-merges', '--format=%s', known ? `${from}..${to}` : to])))]
  }

  /** 上了 to 这一版，线上那一版里有、它没有的改动。同样的改动换了个提交的不算少。 */
  private async lost({ git }: Place, live: string | undefined, to: string) {
    if (live === undefined || !await has(git, live)) return []
    return [...new Set(names(await git(['log', '-z', '--no-merges', '--cherry-pick', '--right-only', '--format=%s', `${to}...${live}`])))]
  }

  private async files({ git }: Place, from: string | undefined, to: string): Promise<ChangeFile[]> {
    const known = from !== undefined && await has(git, from)
    const base = known ? from : line(await git(['hash-object', '-t', 'tree', '--stdin']))
    const parts = names(await git(['diff', '--no-ext-diff', '--ignore-submodules=none', '-M', '--name-status', '-z', base, to])), found: ChangeFile[] = []
    for (let i = 0; i < parts.length;) {
      const status = parts[i++]![0], was = status === 'R' ? parts[i++]! : undefined, path = parts[i++]!
      found.push({ path, kind: status === 'A' ? 'added' : status === 'D' ? 'deleted' : status === 'R' ? 'renamed' : 'edited', ...(was !== undefined && { from: was }), ...((secret(path) || (was !== undefined && secret(was))) && { secret: true as const }) })
    }
    return found
  }

  private async inside({ git, prefix }: Place, name: string, sha: string) { return await git(['ls-tree', '-z', '--name-only', sha, '--', join(prefix, name)]) !== '' }

  /** 要带上的文件现在的内容摘要。有一样带不了就说清是哪样。 */
  private async carried(place: Place, paths: readonly string[], sha: string, returning: boolean): Promise<Record<string, string>> {
    const fresh: string[] = [], found: Record<string, string> = {}
    for (const name of paths) {
      if (!await this.inside(place, name, sha)) fresh.push(name)
      // 版本里已经有的再带一份，等于把没提交的改动夹带上去。退回时旧版里有的，就用那一版自己的。
      else if (!returning) throw new Refused(`「${name}」这一版里已经有了，不能另外再带。`)
    }
    const problem = await checkCarry(place.dir, fresh)
    if (problem) throw new Refused(problem + '。')
    for (const name of fresh) found[name] = sum(await readFile(join(place.dir, name)).catch(() => { throw new Refused(`要带上的「${name}」找不到，或者读不出来。`) }))
    return found
  }

  /** 版本里的链接指到副本外面，步骤读到的就是项目文件夹里没提交的内容，清单却写着不会带上。 */
  private async linked({ git }: Place, sha: string) {
    for (const item of names(await git(['ls-tree', '-r', '-z', sha], { limit: 64 * 1024 * 1024 }))) {
      const [, hash, path] = /^120000 blob (\w+)\t([\s\S]+)$/u.exec(item) ?? []
      if (!hash || !path) continue
      const target = await git(['cat-file', 'blob', hash])
      if (isAbsolute(target) || normalize(join(dirname(path), target)).split('/')[0] === '..') throw new Refused(`这一版里的「${path}」是个链接，指到了这一版外面，会带上没提交的内容。在群里让总负责换成真的文件。`)
    }
  }

  /** 步骤里做出来不是点头那一版的、会删掉远端别的分支的，不能做；退回推不动旧的，上线前就要说，等出了事再发现就晚了。返回这次推代码推给谁。 */
  private async aimed(key: string, place: Place, sha: string, go: string, returning: boolean, steps: { main: CommandStep; back: CommandStep | undefined; verify: CommandStep | undefined }, bring: readonly string[]) {
    const { git, dir, root, branch, prefix } = place, { home } = this.host
    // 另外带上的脚本不在版本里，带的是项目里现在这一份。
    const read = (path: string) => git(['show', `${sha}:${join(prefix, path)}`]).catch(() => bring.some(name => normalize(name) === path) ? readFile(join(dir, path), 'utf8').catch(() => undefined) : undefined)
    // 群的文件夹可能是从旧位置的链接进来的，两种写法都认。
    const dirs = [root, (await this.host.project(key))?.dir ?? root], ask = '在群里让总负责'
    const refs = [...(await marks(git, sha)).keys()], remotes = names((await git(['remote'])).replaceAll('\n', '\0'))
    const sends = new Set<string>(), held = async (parts: readonly string[][]) => ({
      branch, prefix, remotes, theirs: refs.flatMap(ref => remotes.flatMap(one => ref.startsWith(`refs/remotes/${one}/`) ? [ref.slice(one.length + 14)] : [])),
      tags: refs.filter(ref => ref.startsWith('refs/tags/')).map(ref => ref.slice(10)), inner: parts.some(words => words.includes('submodule')) ? await this.modules(place, sha) : [],
    })
    const look = async (which: string, step: CommandStep | undefined, to = sends) => {
      if (!step) return
      const files = new Map([['', step.run]]), parts = await stepParts(step.run, this.host.split, read, files), found = pushes(parts, await held(parts), to)
      // 写在别的语言里的只看得出在推，看不出推给谁。
      if (!to.size && [...files].some(([file, text]) => file && !/\.(?:sh|bash|zsh|command|json)$/u.test(file) && /\bgit\b[^\n]{0,80}\bpush\b/u.test(text))) to.add('*')
      for (const [file, text] of files) if (mentions(text, dirs, home) || await leads(text, root, home, path => realpath(path).catch(() => undefined))) throw new Refused(`${which}的步骤${file && `叫到的「${file}」`}里写着项目文件夹的完整位置（从别处的链接进来的也算），跑起来用的是项目里此刻的内容，不是你点头的这一版。${ask}改成相对位置。`)
      if (found === 'mirror') throw new Refused(`${which}的步骤会把远端别的分支删掉。${ask}改成只推这次要用的那个分支。`)
      // 核实只是看，取远端现在的内容来比是对的。
      const looking = which === '核实'
      if (!looking && found === 'pulled') throw new Refused(`${which}的步骤会用到远端现在的内容，做出来的不一定是你点头的这一版。${ask}去掉取远端、换分支那几步；推代码的写成 git push ${which === '退回' ? '--force ' : ''}origin ${branch ?? 'HEAD'}:${branch ? '' : 'refs/heads/'}要推的分支。`)
      if (!looking && found === 'older') throw new Refused(`${which}的步骤会换到别的一版，做出来的不是你点头的这一版。${ask}去掉换版本那几步，步骤跑起来时已经停在要${which}的那一版。`)
      if (!returning && cutShort(step.run)) throw new Refused(`${which}的步骤里 $RELEASE_COMMIT 后面直接跟了冒号，跑起来会被改掉几个字，一定会失败。${ask}改成直接推分支名。`)
      return found
    }
    const now = await look(go, steps.main), later = await look('退回', returning ? undefined : steps.back, new Set())
    await look('核实', steps.verify)
    if (!returning && (steps.back ? later : now) === 'forward') throw new Refused(`${steps.back ? '退回的步骤' : '项目没写退回的步骤，照这次的步骤再做一遍，'}推不回旧的一版，出了问题退不了。${ask}写好退回的步骤。`)
    return [...sends]
  }

  /** 没查过就开始查，查完请界面重新取。again 是他重新打开了清单：东西可能已经修好，没通过的再查一次。页面自己刷新的不算，不然群里一有动静就从头查。 */
  private checked(key: string, { dir }: Place, sha: string, run: string, again: boolean): NonNullable<ReleasePlan['check']> {
    const id = digestOf([key, dir, sha, run])
    if (again && this.told.delete(id)) this.checks.delete(id)
    const known = this.checks.get(id)
    if (known === undefined) {
      this.checks.set(id, 'running')
      const none = (tail = ''): CheckResult => ({ id, tree: sha, commands: run, at: this.host.now(), tookMs: 0, state: 'unrun', tail })
      void this.host.check({ key, dir }, sha, run).then(result => result.state === 'broken' ? none(unread(result)) : result, () => none())
        .then(result => { this.checks.set(id, result); this.host.changed(key) })
    }
    if (known === undefined || known === 'running') return { state: 'running' }
    const { at, tail } = known, state = known.state === 'passed' || known.state === 'failed' ? known.state : 'unrun'
    if (state !== 'passed') this.told.add(id)
    return { state, at, ...(state !== 'passed' && tail && { tail }) }
  }

  /** 算出现在这一刻的清单和要执行的东西。清单里有的、和会影响执行的，全部进摘要。 */
  private async prepare(key: string, kind: 'release' | 'rollback', again = false): Promise<Ready | Broken | null> {
    const place = await this.place(key)
    if (!place?.head) return null
    const [records, settings] = await Promise.all([this.records(key), this.host.store.read(key, 'settings')])
    if (!Array.isArray(records)) return records
    if (settings.state === 'broken') return settings
    const { commands: agreed = {}, site: filled } = settings.state === 'ok' ? settings.value : {}, site = filled?.url
    const now = standing(records), returning = kind === 'rollback', target = returning ? now.back : undefined
    if (returning && !target) return null
    const read = await this.committed(place), project = read.state === 'ok' ? read.commands : undefined
    const sha = target?.sha ?? place.head, from = target ? target.from : now.live?.sha, go = wordOf(kind, site)
    // 退回往往是急着用：项目里那份缺了、坏了，就照他上次点过头、另存的那份做，带上次带的文件，清单上照样写明。
    const own = project ? project.rollback : returning ? agreed.rollback : undefined
    const main = returning ? own ?? agreed.release : project?.release, verify = project ? project.verify : returning ? agreed.verify : undefined
    const same = (kind: CommandKind, step: CommandStep | undefined) => !step || agreed[kind]?.digest === stepDigest(kind, step)
    const seen = returning ? same('rollback', own) && same('verify', verify) : same('check', project?.check) && same('release', main) && same('verify', verify) && same('rollback', own)
    const versionOf = (sha: string) => records.findLast(one => one.sha === sha)?.version
    const there = await place.git(['show', '-s', '--no-show-signature', '--format=%ct', sha]).then(text => Number(line(text)) * 1000, () => undefined)
    const version = there ?? versionOf(sha)!

    // 退回时有的文件不另外带，记录里就没有它，所以一样一样往前找上次带的。
    const before = (name: string) => records.findLast(one => one.carry?.[name] !== undefined)?.carry?.[name]
    const bring = project ? project.carry ?? [] : returning ? Object.keys(records.findLast(one => one.kind === 'release' && one.carry !== undefined)?.carry ?? {}) : []
    let blocked: string | undefined, carry: Record<string, string> = {}, sends: readonly string[] = []
    if (there === undefined) blocked = '上一版的内容在项目里找不到了，退不回去。'
    else if (!returning && read.state === 'broken') blocked = read.why
    else if (!main) blocked = returning ? '没有点过头的退回步骤，退不回去。' : `项目还没有写${go}的步骤，不能${go}。在群里让总负责写一份。`
    else try {
      sends = await this.aimed(key, place, sha, go, returning, { main, back: own, verify }, bring)
      await this.linked(place, sha)
      carry = await this.carried(place, bring, sha, returning)
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      blocked = error.message
    }
    // 写坏了、读不出来的不是没写过：只说哪里不能用（在 blocked），不说「还没有自动检查」。
    const check: ReleasePlan['check'] = returning || read.state === 'broken' ? undefined : !project?.check ? { state: 'none' } : !same('check', project.check) ? { state: 'unseen' } : this.checked(key, place, sha, project.check.run, again)
    const taken = there === undefined ? undefined : records.findLast(one => one.state === 'live' && (one.kind === 'release' ? one.sha : one.from) === sha)
    const known = there !== undefined, tell = returning ? target!.tell : project?.tell
    // 取回来以后没定的，只能说最后核实过的是哪版；后来又上了、只知道网站打得开的那版不算。
    const shown = target ? target.shown : now.adrift && now.live?.proof === 'reachable' ? now.sure?.sha : from
    const stage = returning ? undefined : await this.host.unmet(key), [to, all] = await Promise.all([addresses(place.git, place.branch, sends), routes(place.git, place.branch)])
    const plan: Omit<ReleasePlan, 'digest'> = {
      kind, version, ...(shown !== undefined && { from: versionOf(shown)! }), ...(target?.half && { half: true as const }), ...(now.adrift && { adrift: true as const }),
      ...(!returning && taken?.kind === 'rollback' && { undone: taken.endedAt ?? taken.agreedAt }), ...(stage && { stage }), ...(tell !== undefined && { tell }),
      changes: !known ? [] : returning ? (await this.titles(place, sha, from!)).map(missing(site)) : [...(await this.lost(place, from, sha)).map(missing(site)), ...await this.titles(place, from, sha)],
      files: !known ? [] : await this.files(place, from, sha),
      left: returning ? { files: [], things: [] } : { files: await this.loose(place, Object.keys(carry)), things: place.things },
      ...(check && { check }), risks: project?.risks ?? {}, carry: Object.entries(carry).map(([name, hash]) => ({ name, changed: before(name) !== hash })),
      back: !returning && !standing([...records, next(sha)]).back ? 'none' : (returning ? own : project?.rollback) ? 'own' : 'again',
      cannot: project?.rollback?.cannot ?? [], steps: [main, verify].flatMap(step => step ? [{ say: step.say, run: step.run }] : []), ...(to.length > 0 && { to }),
      ...(site !== undefined && { site }), ...(blocked !== undefined && { blocked }),
    }
    // 停在哪个分支，决定只写 git push、推 HEAD 时推到远端哪个分支。全部远端的地址都算：步骤推给谁总有认不出的，换了哪一个都要重新看。上一次是哪一次也算进去：做过一次以后，同一份清单的摘要就变了，旧的同意用不了第二次。
    const digest = digestOf({ plan, root: place.root, dir: place.dir, branch: place.branch, sha, from, carry, all, last: records.at(-1)?.id })
    const stop = blocked ?? (!seen ? `${go}的步骤你还没看过，先看一眼。` : !check || check.state === 'passed' ? undefined : {
      none: `项目还没有自动检查，不能${go}。在群里让总负责写一份。`, failed: `自动检查没通过，不能${go}。`, unrun: `自动检查没跑起来，不能${go}。`,
      running: `正在查这一版，查完才能${go}。`, unseen: '',
    }[check.state])
    return { plan: { digest, ...plan }, ...(stop !== undefined && { stop }), place, sha, ...(from !== undefined && { from }), rest: others(records, sha), run: main?.run ?? '', ...(verify && { verify: verify.run }), carry, private: [...new Set([...bring, ...carriedNames(records)])], sends, all, ...(site !== undefined && { site }) }
  }

  /** 改了还没提交的文件，和这一版里的子模块（副本里只有空文件夹）：不会带上线。 */
  private async loose(place: Place, carry: readonly string[]) {
    const { git, head, prefix } = place, [edited, fresh, inner] = await Promise.all([git(['diff', '--no-ext-diff', '--name-only', '-z', head]), git(['ls-files', '--others', '--exclude-standard', '--directory', '-z']), this.modules(place, head)])
    const own = new Set(carry.map(name => join(prefix, name)))
    return [...new Set(names(edited + fresh).filter(name => !own.has(name)).concat(inner.map(path => path + '（另一个仓库的内容，步骤里取了才会带上）')))].sort()
  }
  /** 这一版里的子模块在哪。 */
  private async modules({ git }: Place, sha: string) {
    return names(await git(['ls-tree', '-r', '-z', sha], { limit: 64 * 1024 * 1024 })).flatMap(item => /^160000 commit \w+\t([\s\S]+)$/u.exec(item)?.[1] ?? [])
  }

  private occupied(key: string) {
    const job = this.jobs.get(key)
    if (job) return job.phase === 'look' ? '正在核对是哪一版，等它核对完，或者先停下。' : '已经有一次在做了，等它做完，或者先停下。'
    if ([...this.left.values()].some(one => one.key === key)) return '刚才的步骤还在跑，等它跑完，或者先停下。'
  }

  /** 上线或退回前给他看的清单，打开时现算。没有上一版可退、记录读不出来时为空。again 是他重新打开的，见 checked()。 */
  async plan(key: string, kind: 'release' | 'rollback', again = false): Promise<ReleasePlan | null> {
    const ready = await this.prepare(key, kind, again)
    if (!ready || !('plan' in ready)) return null
    this.shown.set(kind + '\0' + key, ready.plan.digest)
    const busy = this.occupied(key)
    return busy === undefined ? ready.plan : { ...ready.plan, blocked: busy }
  }

  /** 触发上线和退回只有这一处，种类由摘要对应的那份清单定。返回 ok 是已经开始，做到哪看 read。 */
  async run(key: string, digest: string, ticked: readonly RiskKind[]): Promise<ProjectAnswer> {
    if (!riskKinds.every(risk => ticked.includes(risk))) return { state: 'blocked', why: '六样还没有都看过，每样都要打勾。' }
    const busy = this.occupied(key)
    if (busy !== undefined) return { state: 'blocked', why: busy }
    const kind = (['release', 'rollback'] as const).find(kind => this.shown.get(kind + '\0' + key) === digest)
    if (!kind) return { state: 'changed' }
    // 先占住再去算：连点两下时，第二下在上面就被拦住。
    const id = randomUUID(), job: Job = { id, phase: 'run', open: true, hide: [] }
    this.jobs.set(key, job)
    let begun = false, why = '清单没读出来，没有开始。再点一次试试。'
    try {
      const ready = await this.prepare(key, kind)
      if (!ready) return { state: 'changed' }
      if (!('plan' in ready)) return { state: 'failed', why: unread(ready) }
      const { plan, stop, sha, from, carry, place } = ready
      if (plan.digest !== digest) return { state: 'changed' }
      if (stop !== undefined) return { state: 'blocked', why: stop }
      const entry: Release = { id, kind, sha, version: plan.version, head: place.head, digest, agreedAt: this.host.now(), state: 'agreed', carry, ...(from !== undefined && { from }), ...(plan.tell !== undefined && { tell: plan.tell }) }
      why = '没存上，没有开始。再点一次试试。'
      const saved = await this.write(key, records => { records.push(entry) })
      if (saved.state === 'broken') return { state: 'failed', why: unread(saved) }
      this.shown.delete(kind + '\0' + key)
      begun = true
      void this.execute(key, id, job, ready)
      return { state: 'ok' }
    } catch { return { state: 'failed', why } } finally {
      if (begun) this.host.changed(key)
      else this.jobs.delete(key)
    }
  }

  private async execute(key: string, id: string, job: Job, { place, sha, rest, run, verify, carry, private: hidden, site, plan, sends, all }: Ready) {
    const copy = join(this.copies(key), id)
    let end: Patch, left: Process | undefined
    try {
      await this.equip(job)
      await this.sweeping.get(key)
      const cwd = await this.copy(place, copy, sha, carry)
      const own = within(place.git, copy)
      if (JSON.stringify([await addresses(own, place.branch, sends), await routes(own, place.branch)]) !== JSON.stringify([plan.to ?? [], all])) throw new Refused('代码要推到的地址刚刚又变了。')
      await writeFile(join(copy, noted), JSON.stringify({ refs: [...await marks(own)], branch: place.branch, sends } satisfies Noted))
      job.hide.push(...await valuesIn([cwd], hidden))
      const done = await this.launch(key, id, job, run, cwd, sha, { state: 'running', startedAt: this.host.now() })
      left = done.left
      const facts: ReleaseFacts = left ? {} : await this.facts(key, id, place)
      if (left) end = { state: 'unclear' }
      else if (job.stopped || !done.ok) end = { state: 'failed', tail: done.tail, ...(job.stopped && { cause: 'stopped' }) }
      // 核对出来不对，也可能是认错了，所以请他看：没写核实步骤的只有这样才说得出「是新版」。核实步骤说对也不算，不用再跑。
      else if (facts.miss) end = { state: 'unclear', tail: done.tail }
      else {
        Object.assign(job, { phase: 'verify', open: verify !== undefined })
        end = await this.prove(key, id, job, { place, copy, cwd, sha, rest }, verify, site)
      }
    } catch (error) {
      // 步骤已经跑过、只是后面没核实成：线上多半已经变了，不能写成没成功。
      if (job.begun) end = { state: 'unclear' }
      // 记好了、还没放行就停下的，也是一行都没跑。
      else end = { state: 'failed', startedAt: undefined, ...(job.stopped && { cause: 'stopped' }), tail: untouched(plan.kind, site) + (error instanceof Refused ? error.message : '') }
    }
    job.open = false
    if (left) {
      // 还有放到后台的在往线上写，这时放开，下一次的结果会被它盖掉。盯到它结束，副本和记录那时再收拾。
      await this.save(key, id, { ...end, endedAt: this.host.now() })
      this.left.set(id, { key, process: left })
      this.jobs.delete(key)
      this.wait(key, id, left)
      this.host.changed(key)
      return
    }
    await this.keepLog(key, id, job.hide)
    await this.save(key, id, { ...end, endedAt: this.host.now(), process: undefined })
    this.host.changed(key)
    await this.drop(place, copy, this.trace(key, id))
    this.jobs.delete(key)
    this.host.changed(key)
    if (end.state === 'failed') await this.reach(key, id, site)
  }

  /** 取好终端里的变量，像密钥的先记下来要遮。少了变量的步骤照样能跑，可能传错地方，所以取不到就不做。 */
  private async equip(job: Job) {
    const env = await this.host.environment()
    if (!env) throw new Refused('没读到你终端里的设置，再点一次试试。')
    job.env = env
    job.hide.push(...await secretsIn(env))
  }

  /**
   * 步骤跑完了，代码推上去没有、推的是不是这一版，记进这一次的记录。做完、重开以后接着等到的、再核对以前，都走这里。
   * 他已经说过是哪一版的，只补推到了哪里。
   */
  private async facts(key: string, id: string, place: Place): Promise<ReleaseFacts> {
    const copy = join(this.copies(key), id), records = await this.records(key), mine = Array.isArray(records) ? records.find(item => item.id === id) : undefined
    const start = await readFile(join(copy, noted), 'utf8').then(text => JSON.parse(text) as Noted, () => undefined)
    // 步骤一行都没跑过的，没有东西可对。没有建副本时的那一份也是：要么还没开始，要么版本记录整个换掉了，要么早就对过了。
    if (!Array.isArray(records) || !mine || !start || mine.startedAt === undefined) return {}
    const { sha, from, kind } = mine
    const found = await outcome({
      git: within(place.git, copy), copy, project: place.git, mark: join(place.prefix, commandFile), trace: this.trace(key, id), sha, branch: start.branch, sends: start.sends, before: new Map(start.refs),
      ...(kind === 'rollback' && from !== undefined && { from: { sha: from, pushed: records.findLast(one => one.sha === from && one.pushed)?.pushed } }),
      known: records.flatMap(one => one.sha === sha && one.state === 'live' && one.pushed ? [one.pushed] : []),
    })
    const open = under.includes(mine.state) || ((mine.state === 'unclear' || mine.state === 'failed') && mine.cause !== 'bad')
    const facts: ReleaseFacts = { ...(found.pushed && { pushed: found.pushed }), ...(open && found.miss && { miss: found.miss }) }
    if (Object.keys(facts).length) await this.save(key, id, facts)
    return facts
  }

  /**
   * 线上是不是 sha 这一版。核实步骤说是的，文件一个不动、只换编号，把线上可能停着的别的版本都问一遍：有一个也说是，就分不出是哪一版，说的不算（blind）。
   * 上线、退回、再核对一次都只走这里。
   */
  private async judge(key: string, id: string, job: Job, { place, copy, cwd, sha, rest }: Asked, verify: string, patch: Patch = {}): Promise<{ said: 'yes' | 'no' | 'blind'; tail: string }> {
    const ask = async (as: string, limit?: number, patch: Patch = {}) => {
      const done = await this.launch(key, id, job, verify, cwd, as, patch, limit)
      if (job.stopped) throw new Error('已经叫停')
      return done
    }
    const first = await ask(sha, undefined, patch), told = (said: 'yes' | 'no' | 'blind') => ({ said, tail: first.tail })
    if (!first.ok) return told('no')
    const turn = await turner(place.git, copy, sha, rest), limit = first.took + (this.host.spareMs ?? spareMs)
    if (!turn) return told('blind')
    // 说不是、到时限没说是的，都可能是网站正好断了、在重启：同样再问一圈，两圈都对得上才算。
    for (const again of [false, true]) {
      if (again && (!await turn.back() || !(await ask(sha, limit)).ok)) return told('blind')
      for (const other of turn.others) if (!await turn.to(other) || (await ask(other, limit)).ok) return told('blind')
    }
    return told('yes')
  }

  /** 从 sha 那一版另建一份副本问核实步骤，问完就删。 */
  private async ask(key: string, id: string, job: Job, place: Place, sha: string, rest: string[], verify: string, carry: Readonly<Record<string, string>>, hidden: readonly string[]) {
    const copy = join(this.copies(key), id)
    try {
      const cwd = await this.copy(place, copy, sha, carry)
      job.hide.push(...await valuesIn([cwd], hidden))
      return (await this.judge(key, id, job, { place, copy, cwd, sha, rest }, verify)).said
    } finally { await this.drop(place, copy) }
  }

  /** 步骤跑完了，线上是不是这一版。核实步骤分不出的，和没有写核实步骤一样，请他自己看。 */
  private async prove(key: string, id: string, job: Job, asked: Asked, verify: string | undefined, site: string | undefined): Promise<Patch> {
    // 上线的步骤已经跑完，停下的只是核实：线上多半变了，只是不知道是哪一版。judge() 抛错，由外面记成不清楚。
    const proof = verify === undefined ? undefined : await this.judge(key, id, job, asked, verify, { state: 'verifying' })
    if (proof?.said === 'no') return { state: 'failed', tail: proof.tail || '步骤跑完了，但核实没有通过。' }
    if (proof?.said === 'yes') return { state: 'live', proof: 'version' }
    job.open = false
    await this.save(key, id, { state: 'verifying', process: undefined, ...(proof && { blind: true }) })
    this.host.changed(key)
    if (site === undefined) return { state: 'live', proof: 'reachable' }
    const seen = await this.host.reach(key)
    if (seen?.state === 'ok') return { state: 'live', proof: 'reachable' }
    return seen?.state === 'down' ? { state: 'failed', tail: `步骤跑完了，但网站打不开${seen.why ? '：' + seen.why : ''}。` } : { state: 'unclear' }
  }

  /** 没成功的，看一眼网站现在打不打得开，给他拿主意用。 */
  private async reach(key: string, id: string, site: string | undefined) {
    if (site === undefined) return
    const seen = await this.host.reach(key).catch(() => undefined)
    if (!seen || seen.state === 'unknown') return
    await this.save(key, id, { reachable: seen.state === 'ok' })
    this.host.changed(key)
  }

  /** 从那一版建一份干净副本，带上依赖和点过头的那几个文件，返回步骤在哪个文件夹里跑。 */
  private async copy({ root, dir, prefix, common, git, branch }: Place, copy: string, sha: string, carry: Readonly<Record<string, string>>) {
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 })
    // 上次的没删掉就在这里停下，不在旧的内容上接着做。
    await mkdir(copy, { mode: 0o700 })
    const cwd = join(copy, prefix)
    await repository(common, git, branch, copy, sha)
    if (await realpath(cwd).catch(() => '') !== cwd) throw new Refused('这一版里没有项目的文件夹。')
    await this.host.dependencies(root, copy, git)
    // 查完到复制之间还可能被换掉，所以再查一次链接，并按复制的那份内容重新核对。
    const problem = await checkCarry(dir, Object.keys(carry))
    if (problem) throw new Refused(problem + '。')
    for (const [name, hash] of Object.entries(carry)) {
      const from = join(dir, name), to = join(cwd, name), data = await readFile(from)
      if (sum(data) !== hash) throw new Refused(`要带上的「${name}」刚刚又变了。`)
      await mkdir(dirname(to), { recursive: true })
      const parent = await realpath(dirname(to))
      if (parent !== dirname(to)) throw new Refused(`要带上的「${name}」放不进这一版里。`)
      await writeFile(to, data, { flag: 'wx', mode: (await stat(from)).mode & 0o777 })
    }
    return cwd
  }

  /** 跑一段步骤，等它结束。输出直接进文件：监控台意外退出时，步骤照样跑完，不会因为没人收而断掉。写了 limit 的到时限就停，监控台退出时也跟着停。 */
  private async launch(key: string, id: string, job: Job, run: string, cwd: string, sha: string, patch: Patch, limit?: number) {
    const file = this.raw(key, id)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const trace = this.trace(key, id)
    if (job.phase === 'run') await mkdir(trace, { recursive: true, mode: 0o700 })
    const env = { ...job.env, RELEASE_COMMIT: sha, ...(job.phase === 'run' && { GIT_TRACE2_EVENT: trace }) }, out = await open(file, 'a', 0o600)
    try {
      const { size } = await out.stat()
      const child = spawn('/bin/zsh', ['-c', limit === undefined ? gate : leashed, 'release', run], { cwd, env, detached: true, stdio: ['ignore', out.fd, out.fd, 'pipe'] })
      const ended = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), pass = child.stdio[3] as Writable
      let process: Process
      ended.catch(() => {})
      pass.on('error', () => {})
      try {
        const { pid } = child, stamp = pid === undefined ? undefined : await leaderStamp(pid)
        if (pid === undefined || !stamp) throw new Error('认不出刚起的步骤')
        process = { pid, startedAt: Date.parse(stamp), doing: job.phase }
        await this.save(key, id, { ...patch, process } as Patch, true)
        if (job.stopped) throw new Error('已经叫停')
        job.pid = pid
        job.begun = true
        if (limit === undefined) pass.end('\n')
        else pass.write('\n')
      } catch (error) {
        pass.end()
        await ended.catch(() => {})
        throw error
      }
      this.host.changed(key)
      let late = false
      const from = performance.now(), timer = limit === undefined ? undefined : setTimeout(() => { late = true; job.halt ??= stopGroup(process.pid) }, limit)
      const code = await ended, took = performance.now() - from
      clearTimeout(timer)
      if (limit !== undefined) pass.end()
      let over = await finished(process)
      // 核实只是看，结论已经有了，它留下的直接收掉；上线、退回留下的可能还在往线上传，不能替他停。
      if (!over && job.phase !== 'run') job.halt ??= stopGroup(process.pid)
      if (job.halt) { await job.halt; over = await finished(process) }
      return { ok: code === 0 && !late, took, tail: this.clean(await readEnd(file, size), job.hide).slice(-maxTail), ...(!over && job.phase === 'run' && { left: process }) }
    } finally {
      // 核实要连着问几遍，中间一直能停下。
      if (job.phase === 'run') job.open = false
      delete job.pid
      delete job.halt
      await out.close()
    }
  }

  /** 先照终端变量、带上的文件里写着的值逐个遮，长的先遮：密码叫什么名字、长什么样，靠猜认不全。 */
  private clean(text: string, hide: readonly string[]) {
    const known = hide.toSorted((a, b) => b.length - a.length).reduce((rest, value) => rest.replaceAll(value, '[已隐藏]'), stripVTControlCharacters(text))
    return redactExplainText(known.replaceAll(this.host.home, '~')).replaceAll('[已隐藏]]', '[已隐藏]').trim()
  }

  /** 步骤直接写的那份没有遮过，跑完就换成去掉像密钥的内容的，原来那份删掉。没换成的，下次打开时再换。 */
  private async keepLog(key: string, id: string, hide: readonly string[]) {
    const file = this.log(key, id), part = this.raw(key, id)
    try {
      const before = await readFile(file, 'utf8').catch(() => ''), text = this.clean(await readEnd(part, 0), hide)
      await writeFileAtomic(file, before + text + '\n', { mode: 0o600, dirMode: 0o700 })
      await rm(part, { force: true })
    } catch { /* 还没开始就停下的没有这份。 */ }
  }

  /** trace 是这一次的 git 记录，核对完了就一起删。 */
  private async drop(place: Place | undefined, copy: string, trace?: string) {
    // 带不回去的，项目下次取一次远端就有，不影响这次的结果。
    if (place) await bring(place.git, copy).catch(() => {})
    // 步骤可能留下只读的文件夹，里面的东西删不掉。还是没删掉的留在原处，下次打开时再收。
    await unlock(copy)
    for (const path of [copy, ...(trace === undefined ? [] : [trace])]) await rm(path, { recursive: true, force: true }).catch(() => {})
  }

  /** 叫停正在跑的那一步，停的是整组。上线、退回的步骤可能只做了一半，记成没成功，不替他收拾；核实、上次留下的也能停，否则它卡住时退不回去。 */
  async stop(key: string): Promise<boolean> {
    const job = this.jobs.get(key)
    if (job) {
      if (!job.open) return false
      job.stopped = true
      if (job.pid !== undefined) await (job.halt ??= stopGroup(job.pid))
      return true
    }
    let done = false
    // 停之前再认一次：编号可能已经分给别的程序。停完由 wait 收拾、放开。
    for (const { process } of [...this.left.values()].filter(one => one.key === key)) if (await alive(process).catch(() => false)) {
      await stopGroup(process.pid)
      done = true
    }
    return done
  }

  /** 再核对一次：没成功、不清楚、没认出是哪一版时，用他点过头的核实步骤看线上是不是这一版，不是再看是不是还是原来那版。 */
  async look(key: string, id: string): Promise<ProjectAnswer> {
    const busy = this.occupied(key)
    if (busy !== undefined) return { state: 'blocked', why: busy }
    const job: Job = { id, phase: 'look', open: true, hide: [] }
    this.jobs.set(key, job)
    let begun = false, settled = false
    try {
      const [place, records, settings] = await Promise.all([this.place(key), this.records(key), this.host.store.read(key, 'settings')])
      if (!Array.isArray(records)) return { state: 'failed', why: unread(records) }
      if (settings.state === 'broken') return { state: 'failed', why: unread(settings) }
      const { now } = standing(records)
      const project = place ? null : await this.host.project(key)
      if (project && !await present(project.dir)) return { state: 'blocked', why: '找不到这个项目的文件夹了，把硬盘接上，或把文件夹放回原处再点。' }
      if (!place || now?.id !== id || !(now.state === 'failed' || asking(now))) return { state: 'changed' }
      if (unrun(now)) {
        // 线上没有动过，不用问：收掉这次，照它以前的算。
        await this.save(key, id, { state: 'kept', cause: undefined, tail: undefined, reachable: undefined }, true)
        settled = true
        return { state: 'ok' }
      }
      const { commands: agreed, site } = settings.state === 'ok' ? settings.value : {}
      if (!agreed?.verify || now.blind) {
        if (now.state === 'failed') void this.reach(key, id, site?.url)
        if (agreed?.verify) return { state: 'blocked', why: '核实的步骤分不出是不是这一版，请你自己看一眼。' }
        // 写了、他还没点过头的，不能说项目没有写。
        const read = await this.committed(place)
        return { state: 'blocked', why: read.state === 'ok' && read.commands.verify ? '核实的步骤写好了，你还没看过。先打开清单看一眼步骤，点同意。' : '项目没有写怎么核实是哪一版，请你自己看一眼。' }
      }
      await this.equip(job)
      begun = true
      void this.relook(key, job, place, now, records, agreed.verify.run, site?.url)
      return { state: 'ok' }
    } catch (error) { return { state: 'failed', why: error instanceof Refused ? error.message : '没核对成，再点一次试试。' } } finally {
      if (!begun) this.jobs.delete(key)
      if (begun || settled) this.host.changed(key)
    }
  }

  private async relook(key: string, job: Job, place: Place, now: Release, records: readonly Release[], verify: string, site: string | undefined) {
    const { id } = now, { sure } = standing(records), copy = join(this.copies(key), id), hidden = carriedNames(records)
    await this.sweeping.get(key)
    // 上次中途退出留下的那份和它同名，收拾时又当成正在用的跳过了。
    job.hide.push(...await valuesIn([join(copy, place.prefix)], hidden))
    const { miss = now.miss } = await this.facts(key, id, place).catch((): ReleaseFacts => ({}))
    await this.drop(place, copy, this.trace(key, id))
    const is = async (sha: string, records: readonly Release[]) => {
      if (job.stopped) return 'no'
      try {
        // 当时带的文件后来变过的不带：这份内容他没有点过头。
        const carry: Record<string, string> = {}
        for (const [name, hash] of Object.entries(now.carry ?? {})) if (!await this.inside(place, name, sha) && await readFile(join(place.dir, name)).then(data => sum(data) === hash, () => false)) carry[name] = hash
        return await this.ask(key, id, job, place, sha, others(records, sha), verify, carry, hidden)
      } catch { return 'no' }
    }
    const settled = { miss: undefined, restored: undefined, endedAt: now.endedAt ?? this.host.now(), process: undefined, cause: undefined, tail: undefined, reachable: undefined, proof: 'version' as const }
    // 他说过不对劲的，认出是这一版也不改口：只记下线上确实是它，仍然不算能退回的那版。
    // 核对出来不对的，核实步骤说是也不算：改成不清楚，他看过网站说是新版才算。
    let said = await is(now.sha, records.slice(0, records.findIndex(one => one.id === id))), patch: Patch = { process: undefined }
    if (said === 'yes') patch = miss ? { ...patch, ...(now.cause !== 'bad' && { state: 'unclear', cause: undefined }) } : now.cause === 'bad' ? { ...patch, proof: 'version' } : { ...settled, state: 'live' }
    else if (said === 'no' && sure && sure.sha !== now.sha && (said = await is(sure.sha, records)) === 'yes') patch = { ...settled, state: 'kept' }
    if (said === 'blind') patch.blind = true
    job.open = false
    await this.keepLog(key, id, job.hide)
    await this.save(key, id, patch)
    this.jobs.delete(key)
    this.host.changed(key)
    if (!patch.state && now.state === 'failed') await this.reach(key, id, site)
  }

  /** 他看过网站以后说的：live 是这一版；unchanged 没变；bad 打不开，或者不对劲。只收还等他说的那一次。 */
  async mark(key: string, id: string, as: 'live' | 'unchanged' | 'bad'): Promise<ProjectAnswer> {
    const busy = this.occupied(key)
    if (busy !== undefined) return { state: 'blocked', why: busy }
    let done = false, lost = false, site: string | undefined
    try {
      const settings = await this.host.store.read(key, 'settings')
      if (settings.state === 'ok') site = settings.value.site?.url
      const saved = await this.write(key, records => {
        const { now, live } = standing(records)
        // 只说不对劲，还是不知道是哪一版，记下来反而照旧的退。
        lost = as === 'bad' && live !== undefined && now?.id === id && adrift(now)
        if (lost || now?.id !== id || !(asking(now) || byEye(now, canVerify(settings)))) return
        const patch: Patch = as === 'live' ? { state: 'live', proof: 'seen', cause: undefined } : as === 'unchanged' ? { state: 'kept', proof: 'seen', cause: undefined } : { state: 'failed', cause: 'bad', proof: undefined }
        Object.assign(now, { ...patch, tail: undefined, reachable: undefined, miss: undefined, blind: undefined, restored: undefined, endedAt: now.endedAt ?? this.host.now() })
        done = true
      })
      if (saved.state === 'broken') return { state: 'failed', why: unread(saved) }
    } catch { return notSaved }
    if (lost) return { state: 'blocked', why: `先说${site === undefined ? '现在用的' : '线上'}是哪一版。看不出来的，让总负责查一下，或者重新${wordOf('release', site)}一次。` }
    if (!done) return { state: 'changed' }
    this.host.changed(key)
    if (as === 'bad') void this.host.store.read(key, 'settings').then(read => this.reach(key, id, read.state === 'ok' ? read.value.site?.url : undefined))
    return { state: 'ok' }
  }

  /** 打开监控台时跑一次：没做完的一律改成不清楚，不接着做、不重来；还在跑的盯到它结束。认完就放开，副本可能有几万个文件，在后面收拾。 */
  async recover() {
    for (const key of await this.host.projects()) {
      const records = await this.records(key)
      if (!Array.isArray(records)) continue
      const kept = new Set<string>()
      for (const { id, kind, state, process } of records) {
        if (this.jobs.get(key)?.id === id) continue
        const running = process !== undefined && await stillRunning(process)
        if (running) { kept.add(id); this.left.set(id, { key, process }) }
        if (under.includes(state) || (process && !running)) await this.save(key, id, { ...(under.includes(state) && { state: 'unclear' }), ...(!running && { process: undefined }),
          // 放行以前一定先记成 running：还停在 agreed 的，步骤一行都没跑。
          ...(state === 'agreed' && { state: 'failed', tail: untouched(kind, await this.host.store.read(key, 'settings').then(read => read.state === 'ok' ? read.value.site?.url : undefined)) }) })
        if (running) this.wait(key, id, process)
      }
      void this.sweep(key, kept)
      this.host.changed(key)
    }
  }

  private wait(key: string, id: string, process: Process) {
    setTimeout(() => void (async () => {
      if (await stillRunning(process)) { this.wait(key, id, process); return }
      await this.save(key, id, { process: undefined })
      // 收拾好了才放开：先放开的话，紧接着开始的那次会被当成留下的一起收掉。
      await this.sweep(key, new Set([...this.left.keys()].filter(one => one !== id)))
      this.left.delete(id)
      this.host.changed(key)
    })(), lookMs)
  }

  /** 收掉上次留下的副本，把还没遮过的记录遮好；还在跑的、正在用的不动。一个群一次只收拾一遍。 */
  private sweep(key: string, kept: ReadonlySet<string>) {
    const work = (this.sweeping.get(key) ?? Promise.resolve()).then(() => this.clear(key, kept)).catch(() => {})
    this.sweeping.set(key, work)
    return work
  }
  private async clear(key: string, kept: ReadonlySet<string>) {
    const dir = this.copies(key), copies = await readdir(dir).catch(() => []), parts = [...new Set((await readdir(dirname(this.raw(key, ''))).catch(() => [])).map(name => name.slice(0, -4)))]
    const place = copies.length + parts.length ? await this.place(key).catch(() => undefined) : undefined, records = parts.length ? await this.records(key) : []
    const mine = (id: string) => !kept.has(id) && this.jobs.get(key)?.id !== id
    const env = parts.some(mine) ? await this.host.environment().catch(() => undefined) : undefined, words = env && await secretsIn(env)
    // 先遮记录、再删副本：副本里有当时带的那份，项目里的可能已经换过。终端的变量取不到就遮不全，两样都留到下次。
    if (words) for (const id of parts) if (mine(id)) await this.keepLog(key, id, [...words, ...await valuesIn(place ? [join(dir, id, place.prefix), place.dir] : [], Array.isArray(records) ? carriedNames(records) : [])])
    for (const id of new Set([...copies, ...parts])) if (mine(id) && (words || !parts.includes(id))) {
      if (place) await this.facts(key, id, place).catch(() => {})
      await this.drop(place, join(dir, id), this.trace(key, id))
    }
  }

  /** 给界面看的上线情况。记录坏了把是哪份交回去；没立项的群为空。 */
  async read(key: string): Promise<ReleaseView | Broken | null> {
    const project = await this.host.project(key)
    if (!project) return null
    const [records, settings] = await Promise.all([this.records(key), this.host.store.read(key, 'settings')])
    if (!Array.isArray(records)) return records
    const place = await this.place(key).catch(() => undefined), { now, live, back, undone, still } = standing(records)
    const versionOf = (sha: string) => records.findLast(one => one.sha === sha)!.version, at = (item: Release) => item.endedAt ?? item.startedAt ?? item.agreedAt
    const tree = async (sha: string) => line(await place!.git(['rev-parse', sha + '^{tree}']).catch(() => sha))
    const changed = undone && place?.head && place.head !== undone.head && await tree(place.head) !== await tree(undone.head)
    const pending = place?.head ? (await this.titles(place, live?.sha, place.head)).length : 0
    // 读完才看：读到一半拔掉的也算。
    await this.here(key, project.dir)
    const job = this.jobs.get(key), left = now && this.left.get(now.id), doing = job ? job.open && job.phase : left && (left.process.doing ?? 'run')
    const state = !now ? 'live' : now.state === 'agreed' ? 'running' : job?.phase === 'look' ? 'verifying' : now.state
    return {
      ...(live && { live: { version: live.version, at: at(live), proof: live.proof ?? 'reachable' } }), ...(back && { previous: versionOf(back.sha) }),
      ...(undone && { undone: { version: versionOf(undone.from!), at: at(undone), ...(changed && { changed: true as const }) } }),
      pending,
      ...(now && { now: { id: now.id, kind: now.kind, version: now.version, state, startedAt: now.startedAt ?? now.agreedAt, ...(now.cause && { cause: now.cause }), ...(now.proof && { proof: now.proof }), ...((now.blind || byEye(now, canVerify(settings))) && { blind: true as const }), ...(still && { still }), ...(now.tell !== undefined && { tell: now.tell }),
        ...(now.endedAt !== undefined && { endedAt: now.endedAt }), ...(now.tail !== undefined && { tail: now.tail }), ...(now.miss && { miss: now.miss }), ...(now.reachable !== undefined && { reachable: now.reachable }), ...(left && { alive: true as const }), ...(doing && { doing }) } }),
      history: records.filter(item => !under.includes(item.state)).reverse().map(item => ({ id: item.id, kind: item.kind, version: item.version, at: at(item), end: item.state === 'live' ? 'ok' : item.state === 'failed' ? item.cause ?? 'failed' : item.state as 'unclear' | 'kept' })),
    }
  }
}

/** 有他点过头的核实步骤。设置读不出来的当成有：不多问他。 */
const canVerify = (settings: Awaited<ReturnType<ProjectStore['read']>>) => settings.state === 'broken' || (settings.state === 'ok' && 'commands' in settings.value && settings.value.commands?.verify !== undefined)

/** 假定这一版上去了，用来算上去以后有没有上一版可退。 */
const next = (sha: string): Release => ({ id: '', kind: 'release', sha, version: 0, head: sha, digest: '', agreedAt: 0, state: 'live', proof: 'version' })

const ps = promisify(execFile)
/**
 * 那一步还有没有程序在跑。按整组看：领头的结束了，它放到后台的还算在做。
 * 程序编号会被系统重新分给别的程序，要连启动时间一起对上才是它；一组还有人时，编号不会再分出去。自己脱离这一组的认不出。
 */
async function alive({ pid, startedAt }: Process) {
  const { stdout } = await ps('/bin/ps', ['-axo', 'pid=,pgid=,stat=,lstart='], { env: { LC_ALL: 'C' }, timeout: psWait, maxBuffer: 16 * 1024 * 1024 })
  const group = stdout.split('\n').flatMap(text => { const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(text); return row && Number(row[2]) === pid ? [{ pid: Number(row[1]), state: row[3]!, at: Date.parse(row[4]!) }] : [] })
  const leader = group.find(one => one.pid === pid)
  // 领头的已经不在时没有启动时间可对，至少要是这次开机以后的：重启电脑以后编号从头分。
  if (leader ? leader.at !== startedAt : startedAt < Date.now() - uptime() * 1000) return false
  return group.some(one => !one.state.startsWith('Z'))
}
/** 查不成的当成还在跑：宁可多等，不能同时上两次。 */
const stillRunning = (process: Process) => alive(process).catch(() => true)
async function finished(process: Process) {
  for (let i = 0; i < lingers; i++) {
    if (!await stillRunning(process)) return true
    await delay(50)
  }
  return false
}

/** 建副本、来回带记录是监控台自己做的，不跑使用者装的钩子；步骤里的照跑。 */
const noHooks = ['-c', 'core.hooksPath=/dev/null']
const within = (git: Git, copy: string): Git => (args, options) => git(['-C', copy, ...args], options)

/** 拿这份副本去问核实步骤：rest 是线上还可能停着的别的版本。 */
interface Asked { place: Place; copy: string; cwd: string; sha: string; rest: string[] }
/**
 * 换编号用的：只挪副本里的 Git 停在哪一笔，文件和暂存区不动。没有别的版本可问、或者有的已经找不到了，就照原样另做一笔空的顶上，只在副本里。
 * 步骤把副本的 Git 弄坏了，做不成就是空的。
 */
async function turner(git: Git, copy: string, sha: string, rest: readonly string[]) {
  // 写明是哪份仓库：副本的那份被步骤删掉时，git 会往上找，挪到别人的仓库上去。
  const own = (...args: string[]) => git(['--git-dir', join(copy, '.git'), ...noHooks, ...args])
  const to = (id: string) => own('update-ref', 'HEAD', id).then(() => true, () => false)
  try {
    const home = line(await own('rev-parse', '--verify', 'HEAD^{commit}'))
    const there = await Promise.all(rest.map(id => own('cat-file', '-e', id + '^{commit}').then(() => true, () => false))), others = rest.filter((_id, i) => there[i])
    if (!others.length || others.length < rest.length) others.push(line(await own('-c', 'user.name=监控台', '-c', 'user.email=monitor@localhost', 'commit-tree', '-p', sha, '-m', '换个编号再问', sha + '^{tree}')))
    // 先把步骤推过的记录带回项目，再收掉开头记的那份：挪动以后中途退出，重开时不能当成步骤换了版本。
    await bring(git, copy).catch(() => {})
    await rm(join(copy, noted), { force: true })
    return { others, to, back: () => to(home) }
  } catch { return }
}

interface Routes { remotes: [name: string, to: string[], specs: string[]][]; usual: string; branch: string[] }
/** 每个远端各推到哪几个地址、没写推哪条时推到哪几条，和没写推给谁时推给哪个：步骤推给谁总有认不出的，哪一样换了都要重新看。几个远端共用一个地址的也分开记，换掉其中一个才看得出来。 */
async function routes(git: Git, branch: string | undefined): Promise<Routes> {
  const rows = async (...args: string[]) => (await git(args).catch(() => '')).split('\n').filter(Boolean)
  return {
    remotes: await Promise.all((await rows('remote')).map(async (name): Promise<Routes['remotes'][number]> => [name, (await rows('remote', 'get-url', '--push', '--all', name)).map(bare), await rows('config', '--get-all', `remote.${name}.push`)])),
    usual: bare(await usualRemote(git, branch)),
    branch: (await Promise.all(['push.default', ...(branch === undefined ? [] : [`branch.${branch}.merge`])].map(key => rows('config', '--get', key)))).map(([value = '']) => value),
  }
}
/** 去掉地址里的账号密码：只换了这个的不算换了地方。 */
const bare = (url: string) => /^[a-z][\w+.-]*:\/\//iu.test(url) ? url.replace(/^([^/]*\/\/)[^/]*@/u, '$1').replace(/[?#].*$/u, '') : url.replace(/^[^/]*@/u, '')

/** 推代码推给谁，换成真的会推到的地址：远端另设的推送地址、改写规则都算上，账号密码去掉。sends 是 pushes() 认出来的。 */
async function addresses(git: Git, branch: string | undefined, sends: readonly string[]) {
  if (!sends.length) return []
  const rows = async (...args: string[]) => (await git(args).catch(() => '')).split('\n').filter(Boolean), remotes = await rows('remote'), found: string[] = []
  // 直接写地址的，git 先看只管推送的改写规则，写得最长的那条算数；ls-remote 只看平常的那种。
  const written = async (url: string) => {
    const rules = (await git(['config', '-z', '--get-regexp', '^url\\..*\\.pushinsteadof$']).catch(() => '')).split('\0').flatMap(row => { const cut = row.indexOf('\n'); return cut > 0 && url.startsWith(row.slice(cut + 1)) ? [[row.slice(4, cut - '.pushinsteadof'.length), row.slice(cut + 1)] as const] : [] })
    const best = rules.toSorted((a, b) => b[1].length - a[1].length)[0]
    return best ? [best[0] + url.slice(best[1].length)] : rows('ls-remote', '--get-url', url)
  }
  for (const to of sends) for (const name of to === '*' ? remotes : [to || await usualRemote(git, branch)]) found.push(...await (remotes.includes(name) ? rows('remote', 'get-url', '--push', '--all', name) : written(name)))
  return [...new Set(found.map(bare))]
}

/** 远端分支的记录和标签，各指到哪个编号。指向别的记录的（比如 origin/HEAD）不算。 */
async function marks(git: Git, merged?: string) {
  const read = async (...args: string[]) => (await git(['for-each-ref', '--format=%(objectname) %(refname) %(symref)', ...args])).split('\n').flatMap(row => { const [id = '', ref, to] = row.split(' '); return ref && !to ? [[ref, id] as const] : [] })
  return new Map([...await read('refs/remotes'), ...await read(...(merged === undefined ? [] : ['--merged', merged]), 'refs/tags')])
}

/**
 * 项目的版本记录设置，写成副本自己的那份。项目专有的照原来的顺序全带；全局的副本自己也读得到，只补它读不到的：
 * 使用者会按文件夹换账号和邮箱，副本不在那个文件夹里，不补就会用错身份去推。
 */
async function settings(git: Git, own: Git, common: string) {
  const read = async (from: Git) => {
    const parts = (await from(['config', '--list', '--includes', '--show-scope', '-z'])).split('\0')
    return parts.flatMap((scope, i) => { const [, key, value] = /^([^\n]+)(?:\n([\s\S]*))?$/u.exec(parts[i + 1] ?? '') ?? []; return i % 2 || !key ? [] : [{ scope, key, value }] })
  }
  // 副本自己是什么样的仓库由它自己定；引进来的别的文件已经展开了；推送时镜像的，会按副本里有的把远端别的分支删掉；
  // 盯着文件变化的那个程序会一直留着，步骤就像没跑完，副本用完就删，用不着它。
  const kept = (await read(git)).filter(({ key }) => !/^(?:core\.(?:repositoryformatversion|bare|worktree|fsmonitor)$|extensions\.|include\.|includeif\.|remote\..*\.mirror$)/u.test(key))
  const wide = ({ scope }: { scope: string }) => scope === 'global' || scope === 'system'
  const mine = await read(own), theirs = Map.groupBy(mine.filter(wide), one => one.key), added = [...Map.groupBy(kept.filter(wide), one => one.key)].flatMap(([key, ours]) => {
    const seen = theirs.get(key) ?? [], at = ours.findIndex((one, i) => one.value !== seen[i]?.value)
    // 同一项写了几次的，最后一次算数，所以从第一处不一样的往后都补上。
    return at >= 0 ? ours.slice(at) : seen.length > ours.length ? ours.slice(-1) : []
  })
  const local = kept.filter(({ scope }) => scope === 'local' || scope === 'worktree'), unset = (key: string) => !kept.some(one => one.key === key)
  local.push({ scope: 'local', key: 'core.fsmonitor', value: 'false' })
  // 步骤推动了哪几条远端分支，靠 git 自己的变动记录看，使用者关掉了的也要有。
  local.push({ scope: 'local', key: 'core.logallrefupdates', value: 'true' })
  if (unset('core.hookspath')) local.push({ scope: 'local', key: 'core.hookspath', value: join(common, 'hooks') })
  if (unset('lfs.storage') && await stat(join(common, 'lfs')).catch(() => undefined)) local.push({ scope: 'local', key: 'lfs.storage', value: join(common, 'lfs') })
  const quoted = (text: string) => `"${text.replace(/[\\"]/gu, '\\$&').replaceAll('\n', '\\n')}"`
  const write = (items: readonly { key: string; value: string | undefined }[]) => items.map(({ key, value }) => {
    const first = key.indexOf('.'), last = key.lastIndexOf('.')
    return `[${key.slice(0, first)}${first === last ? '' : ' ' + quoted(key.slice(first + 1, last))}]\n\t${key.slice(last + 1)}${value === undefined ? '' : ' = ' + quoted(value)}\n`
  }).join('')
  // 补的另放一个文件、写在最前面引进来：同一项在一个文件里写两遍，步骤再改它会报错。
  return { extra: write(added), config: write([...(added.length ? [{ key: 'include.path', value: extra }] : []), ...mine.filter(({ scope, key }) => scope === 'local' && !local.some(one => one.key === key)), ...local]) }
}
const extra = '监控台补的设置'

/**
 * 副本是单独一份仓库，不挂在项目下面，当前分支就停在点头那一版：步骤里不管怎么写，推分支名、推 HEAD、只写 git push，推上去的都是它。
 * 内容不复制，直接读项目那份。别的本地分支不带，步骤去推就如实报错。
 */
async function repository(common: string, git: Git, branch: string | undefined, copy: string, sha: string) {
  const own = within(git, copy), format = line(await git(['rev-parse', '--show-object-format']))
  await git(['-c', 'init.defaultRefFormat=files', 'init', '-q', '--object-format=' + format, ...(branch === undefined ? [] : ['--initial-branch=' + branch]), '--template=', copy])
  await writeFile(join(copy, '.git/objects/info/alternates'), join(common, 'objects') + '\n')
  await mkdir(join(copy, '.git/info'), { recursive: true })
  // 项目自己另写的忽略规则、换行和大文件的处理办法，不在版本里，原来的副本是读得到的。
  for (const name of ['shallow', 'info/exclude', 'info/attributes']) if (await stat(join(common, name)).catch(() => undefined)) await copyFile(join(common, name), join(copy, '.git', name))
  // 先停到那一版再写设置：有的设置按所在分支生效。
  await own([...noHooks, 'update-ref', ...(branch === undefined ? ['--no-deref'] : []), 'HEAD', sha])
  const text = await settings(git, own, common), config = join(copy, '.git/config')
  // 远端地址里可能写着密码，两份都只有自己能读。
  await chmod(config, 0o600)
  await writeFile(config, text.config)
  await writeFile(join(copy, '.git', extra), text.extra, { mode: 0o600 })
  // 一次写成一个文件：一条一条建，几万条要半分钟。
  await writeFile(join(copy, '.git/packed-refs'), [...await marks(git, sha)].map(([ref, id]) => `${id} ${ref}\n`).join(''))
  // 使用者可能设了连子模块一起换，副本里没有子模块的内容，不关掉这一步会失败。
  await own([...noHooks, '-c', 'submodule.recurse=false', 'reset', '-q', '--hard'], { slow: true })
}

/** 步骤开始前，副本里的远端记录和标签是什么样，记在这里：收拾时靠它看出哪些是这次变的，重开以后也认得。没有它就没跑过步骤，不用带。 */
const noted = '.git/监控台带来的.json'
/** branch 是副本停在哪个分支：重开以后项目可能已经换了。sends 是照文字认出来的推给谁，可能带着密码，所以只放在副本里。 */
interface Noted { refs: [string, string][]; branch?: string | undefined; sends: readonly string[] }
/**
 * 步骤推过代码、打过标签以后，只有副本知道，删掉以前带回项目，否则项目还以为没推过，下次推会被远端拒绝。
 * 只带这次变了的，项目那边还是原来那样才写：它自己更新过的，不能盖回旧的。
 */
async function bring(git: Git, copy: string) {
  const was = new Map((JSON.parse(await readFile(join(copy, noted), 'utf8')) as Noted).refs), mine = await marks(git)
  const changed = [...await marks(within(git, copy))].filter(([ref, id]) => id !== was.get(ref) && mine.get(ref) === was.get(ref))
  if (!changed.length) return
  // 使用者可能设了取的时候顺带清理，不写明会删掉项目里别的远端记录。
  await git([...noHooks, 'fetch', '-q', '--no-prune', '--no-prune-tags', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--stdin', copy], { input: changed.map(([ref]) => ref + '\n').join(''), slow: true })
  await git([...noHooks, 'update-ref', '--stdin', '-z'], { input: changed.map(([ref, id]) => `update ${ref}\0${id}\0${was.get(ref) ?? '0'.repeat(id.length)}\0`).join('') })
}

/** 从 start 往后读，太长只留最后一段，并从整行开始：半行里的密钥认不出来。 */
async function readEnd(file: string, start: number) {
  const input = await open(file, 'r')
  try {
    const { size } = await input.stat(), from = Math.max(start, size - maxLog), data = Buffer.alloc(size - from)
    const { bytesRead } = await input.read(data, 0, data.length, from), text = data.subarray(0, bytesRead).toString()
    return from === start ? text : text.slice(text.indexOf('\n') + 1)
  } finally { await input.close() }
}

/** 设置文件最多看这么大；再大的不是写设置的。 */
const maxSettings = 64 * 1024
/** 这些文件里写着的值：名字=值、名字: 值、JSON 里的、整行就是一串的，和网址里的密码。太短的（端口、开关）不算。 */
async function valuesIn(dirs: readonly string[], paths: readonly string[]) {
  const found = new Set<string>()
  const walk = (value: unknown) => { if (value !== null && typeof value === 'object') Object.values(value).forEach(walk); else found.add(String(value)) }
  for (const dir of dirs) for (const path of paths) {
    const text = (await readFile(join(dir, path)).catch(() => Buffer.alloc(0))).subarray(0, maxSettings).toString()
    try { walk(JSON.parse(text)) } catch { /* 不是 JSON，按行看。 */ }
    for (const [, word] of text.matchAll(/:\/\/[^\s/:@]*:([^\s/@]+)@/gu)) found.add(word!)
    for (const line of text.split(/\r?\n/u).map(line => line.trim())) {
      if (!/\s/u.test(line)) found.add(line)
      const value = /^(?:export\s+|-\s+)?["']?[^\s:=]+["']?\s*[:=]\s*(.+?),?$/u.exec(line)?.[1]
      if (value) found.add(/^(["'])(.*?)\1/u.exec(value)?.[2] ?? value.replace(/\s+#.*$/u, ''))
    }
  }
  return [...found].filter(long)
}
/** 太短的到处都是，遮了反而看不懂。 */
const long = (value: string) => value.trim().length >= 6
/** 终端变量里名字像密钥的，值要遮；有好几行的，每行也单独遮。写的是本机真有的文件、文件夹的不算。 */
async function secretsIn(env: NodeJS.ProcessEnv) {
  const found: string[] = []
  for (const [name, value = ''] of Object.entries(env)) if (secretName.test(name) && !(isAbsolute(value) && await stat(value).catch(() => undefined))) found.push(value, ...value.split(/\r?\n/u))
  return found.filter(long)
}
