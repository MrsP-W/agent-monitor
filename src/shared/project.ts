import type { Acceptance } from './acceptance.ts'
import type { ChangeFile } from './changes.ts'

/**
 * 立项以后的事：走到第几阶段、上线和退回、巡检、合回前检查、用量上限、备份。
 * 这里只有界面要看的几份快照和能点的动作；怎么存、怎么算由后台管。
 * 凡是推进阶段、同意命令、上线、退回、结项、恢复，都要带上他当时看到的那一份的摘要（digest），对不上就作废。
 */

/** changed 是他看过以后内容又变了，这次不算；why 是写给人看的原因。 */
export type ProjectAnswer = { state: 'ok' } | { state: 'changed' } | { state: 'blocked' | 'failed'; why: string }

/**
 * idle 这一阶段还没开始（没送到的原因在 why）；doing 在做；asked 有一题等他答，没人在干；halted 停在半路，没人在干，原因写在那件事上；checking 正在对照标准核对；
 * release 活做完了，要先上线才能核对；review 等他看结果；changed 核对以后内容又变了；unchecked 没核对成（原因在 why）；
 * confirm 要他先说现在做到第几阶段；final 各阶段都通过，等总验收；closed 已结项。
 */
export type StageState = 'idle' | 'doing' | 'asked' | 'halted' | 'checking' | 'release' | 'review' | 'changed' | 'unchecked' | 'confirm' | 'final' | 'closed'
export interface StageView {
  state: StageState
  /** 现在是第几个阶段，从 0 起；都通过了就等于阶段总数。 */
  step: number
  why?: string
  /** 这一阶段首件事的编号：「还要改」「让它查」都接着它说，不另开一件。 */
  task?: string
  /** 通过了的阶段。noted 是「先这样，记着」的条数；old 是升级或恢复前就做完的，没有核对过。 */
  passed: { step: number; at: number; noted: number; old?: true }[]
  /** 比计划晚了几天。 */
  late?: number
  /** 要他说做到第几阶段，是因为刚从备份恢复。 */
  restored?: true
  /** 进度是他自己选的、还没点开始：选错了还能重选。 */
  repick?: true
  /** 结项时先记着、没做到的那几条。 */
  closed?: { at: number; noted: string[] }
}

export type CommandKind = 'check' | 'release' | 'verify' | 'rollback'
/** 总负责写在项目里的几段命令。只执行他同意过、监控台另存的那一份。 */
export interface CommandsView {
  digest: string
  /** agreed 是他点过头；一段一段算，合回时只请他看「检查」那一段。was 是上次同意时的原文；第一次没有，没变的也没有。 */
  items: { kind: CommandKind; say: string; run: string; agreed: boolean; was?: string }[]
}
/** 这几段里还有没点过头的。 */
export const unagreed = (commands: CommandsView | undefined, kinds: readonly CommandKind[]) => commands?.items.some(item => kinds.includes(item.kind) && !item.agreed) === true
/** 上线、退回各要点过头的几段。 */
export const stepsFor = { release: ['check', 'release', 'verify', 'rollback'], rollback: ['rollback', 'verify'] } as const satisfies Record<'release' | 'rollback', readonly CommandKind[]>

/**
 * running 正在执行；verifying 执行完了，正在核实线上；live 已上线；failed 没成功；
 * unclear 中途退出或断电，不知道做到哪；kept 核对过或他看过，线上没变，这次没有上去。
 */
export interface ReleaseRun {
  id: string
  kind: 'release' | 'rollback'
  /** 这一版的内容是什么时候定下的，界面用它当版本的名字。 */
  version: number
  state: 'running' | 'verifying' | 'live' | 'failed' | 'unclear' | 'kept'
  /** 只有 failed 有：stopped 他自己点了停下；bad 他看过，网站打不开或不对劲。没有就是步骤自己没跑成。 */
  cause?: 'stopped' | 'bad'
  /** version 核实过线上就是这一版；reachable 只知道网站能打开，要他看一眼；seen 他看过，说是这一版。 */
  proof?: 'version' | 'reachable' | 'seen'
  /** 核实的步骤分不出线上是不是这一版，说的不算；没成功、又没写核实步骤的也有。都要他自己看。 */
  blind?: true
  /** 步骤一行都没跑就停下、失败了，线上还是这次以前那样。 */
  still?: true
  /** 打开网站看到什么，就是这一版。 */
  tell?: string
  startedAt: number
  endedAt?: number
  /** 没成功时最后说的那一段。 */
  tail?: string
  miss?: ReleaseMiss
  /** 没成功、不清楚时，网站现在打不打得开。 */
  reachable?: boolean
  /** 监控台重开后，那条命令还在跑。 */
  alive?: true
  /** 正在跑、能停下的是哪一步：run 上线或退回的步骤，verify 做完以后的核实，look 再核对一次。没有就没有东西可停。 */
  doing?: 'run' | 'verify' | 'look'
}
/**
 * 步骤跑完以后，对着远端和副本核对出来的不对。有它就不算上线、不算退回，核实步骤通过了也一样，要他自己看过才算。
 * still 退回：推了代码，可是要退掉的那一版还在；unsent 上线：没推上去；mixed 推上去的还夹着别的内容；
 * moved 步骤里换到了别的版本，或者跑到项目文件夹里去推。步骤自己说做成了的，都记成不清楚。
 */
export interface ReleaseMiss {
  kind: 'still' | 'unsent' | 'mixed' | 'moved'
  /** 是远端的哪几条分支；说不准是哪条的是空的。 */
  branches?: string[]
  /** 和点头那一版不一样的文件，最多列几个，还有多少在 more。 */
  files?: string[]
  more?: number
}
/** 上线记录里，跑完以后核对出来的两样。以前的记录没有。 */
export interface ReleaseFacts {
  /** 这一次推到了哪几条远端分支、各是哪一笔。退回时靠它看退没退掉。 */
  pushed?: Record<string, string>
  miss?: ReleaseMiss
}
export interface ReleaseView {
  /** 上一次核实过的线上版本；没上线过为空。最近一次没做完、没核实时，它不等于线上现在的样子，见 doubtful。 */
  live?: { version: number; at: number; proof: 'version' | 'reachable' | 'seen' }
  /** 能退回的那一版：上线成了是换下来的那版；没做完、不清楚时是上一次核实过的那版。 */
  previous?: number
  /** 刚从线上退下来的那一版；changed 是退下来以后项目内容又变过，这时才再请他看清单。 */
  undone?: { version: number; at: number; changed?: true }
  /** 比线上多出几处改动。 */
  pending: number
  /** 最近一次上线或退回。 */
  now?: ReleaseRun
  /** 新的在前。每一次都留着，没成的写明是哪种没成。 */
  history: { id: string; kind: 'release' | 'rollback'; version: number; at: number; end: 'ok' | 'failed' | 'stopped' | 'bad' | 'unclear' | 'kept' }[]
}
/** 最近一次没做完、没成或不清楚，而且还没核实：线上是哪一版说不准，各处都按上一次核实过的写。 */
export const doubtful = (release: Pick<ReleaseView, 'now'>) => release.now !== undefined && !release.now.still && ['running', 'verifying', 'failed', 'unclear'].includes(release.now.state)
/** 线上就是记着的那一版：核实过，或他看过。只知道网站能打开的不算，不能说「和项目里的一样」。 */
export const liveSure = (release: Pick<ReleaseView, 'now' | 'live'>) => release.live !== undefined && release.live.proof !== 'reachable' && !doubtful(release)

export const riskKinds = ['money', 'delete', 'downtime', 'message', 'secret', 'permission'] as const
export type RiskKind = typeof riskKinds[number]
/** 上线或退回前给他看的清单；digest 包含这里的全部内容。 */
export interface ReleasePlan {
  digest: string
  kind: 'release' | 'rollback'
  version: number
  /** 换下线上的哪一版；第一次上线为空。上线时有 adrift 的，是最后核实过的那一版。 */
  from?: number
  /** 上线记录是从备份取回来的，到现在还没定线上是哪一版：不能说换下的就是 from。 */
  adrift?: true
  /** 换下的那一版没做完，或不清楚做到哪。 */
  half?: true
  /** 这一版以前上过、又退下来了：什么时候退的。 */
  undone?: number
  /** 这一阶段还没通过：第几个，几条没做到。活做完了、等上线才能核对的不算。 */
  stage?: { step: number; unmet: number }
  /** 打开网站看到什么，就是这一版。 */
  tell?: string
  changes: string[]
  files: ChangeFile[]
  /** 不会带上线的。 */
  left: { files: string[]; things: string[] }
  /** 对这一版跑的自动检查。none 是项目还没有检查；unseen 是检查的步骤他还没点过头，没有跑过；running 正在查。退回不用再查；上线的没有这一项，就是步骤文件写坏了、读不出来。 */
  check?: { state: 'passed' | 'failed' | 'unrun' | 'none' | 'unseen' | 'running'; at?: number; tail?: string }
  /** 总负责自己写的；没写的为空，界面写「没说明」。 */
  risks: Partial<Record<RiskKind, string>>
  /** 要带上、但不在版本记录里的文件，只有名字和变没变。 */
  carry: { name: string; changed: boolean }[]
  /** own 有专门的退回步骤；again 把上一版重新上线一遍；none 没有上一版可退。 */
  back: 'own' | 'again' | 'none'
  /** 退不回去的，固定的三条之外另写的。 */
  cannot: string[]
  steps: { say: string; run: string }[]
  /** 步骤会把代码推到哪几个地址，账号密码去掉了；不推代码的没有。 */
  to?: string[]
  site?: string
  /** 现在不能上线的原因，写给人看。 */
  blocked?: string
}

export interface PatrolView {
  /** 他自己填的网址；没填就没有巡检，「上线」写成「交付」。 */
  site?: string
  on: boolean
  /** 问过他要不要开。 */
  asked?: true
  /** why 是没看成的原因，比如电脑没联网。 */
  last?: { at: number; state: 'ok' | 'down' | 'unknown'; why?: string }
  /** 这一次打不开：什么时候起、什么情况、去查的那件事。 */
  outage?: { since: number; why: string; thing?: string }
  /** 没查的几段：电脑休眠、监控台没开、断网。 */
  gaps: { from: number; to: number }[]
}

/** 单位都是 token。 */
export interface LimitsView {
  day?: number
  task?: number
  /** 今天用了多少；读不到时为 null，不当成 0。 */
  used: number | null
  /** 填了上限，今天用了多少这一次没读到（没读完也算）：没有 hit 不等于没到线。 */
  missed?: true
  /** 最近几天每天大约用多少、一件事一般用多少，填上限时作参考；还没有就不写。 */
  usual?: { day: number; task: number }
  /**
   * 到线了，或读不到用量：挡住了什么，说不出具体是哪件就不写。put 是他点了「今天先停」。digest 认的是他看到的这张卡，点的时候原样交回来。
   * idle 是读不到用量、但还没挡住什么，不用催他。go 是读不到用量时他点过「这次继续」、还没用掉，不用再问他：again 挡住的是他自己那句，要再发一次；on 挡住的是后台的活，让它接着做就行；next 当时没挡住什么，他接下来说的一句能开始。
   */
  hit?: { kind: 'day' | 'task' | 'unread'; used: number; max: number; task?: string; title?: string; held?: string; put?: true; idle?: true; go?: 'again' | 'on' | 'next'; digest: string }
}
/** 他点的是哪张到线卡。 */
export type LimitCard = Pick<NonNullable<LimitsView['hit']>, 'task' | 'digest'>

/** 一份读不出来的记录：停用它，原文件不动。back 是能取回它的那份备份。 */
export interface BrokenRecord { id: string; what: string; effect: string; back?: { id: string; at: number } }
/**
 * 上次关掉监控台时没送到的话。key、task、look、apart 是当时说给谁、怎么说的，放回去照原样；unsure 是不确定有没有送到，再发时沿用 id，已经送到的就不会重复。
 * files 是带过的附件名字，要请他重新放。named 是他亲手写的那部分，别的是引用来的，里面点到的名字不算他点的。
 */
export interface SavedLetter { id: string; key: string; text: string; files?: string[]; task?: string; look?: true; apart?: true; named?: string; unsure?: true }

/** 替他填进输入框的一段：原样是什么、从第几阶段的结果里来。没改过就能换掉、清掉。 */
export interface Filled { text: string; step?: number }
/** 存盘的草稿：字、说给谁、是不是只看不改，附件只记名字。重开后原样放回，绝不自动发出。 */
export interface SavedDraft { root: string; text: string; look?: boolean; aim?: { id: string; key: string; title?: string; task?: string; unread?: true; ask?: string; apart?: true; look: boolean; seen: readonly string[] }; aside?: true; quoted?: readonly (readonly [number, number])[]; filled?: Filled; files: string[]; /** 不确定有没有送到、放回来再发的那句原来的编号；他改了字就去掉。 */ letter?: string }

export interface ProjectSnapshot {
  /** 委员会立的项目才有阶段、上线、巡检。 */
  stage?: StageView
  commands?: CommandsView
  release?: ReleaseView
  patrol?: PatrolView
  limits: LimitsView
  /** 正在做合回前的检查。 */
  checking?: { key: string; startedAt: number }
  broken: BrokenRecord[]
  /** 刚从备份恢复：回到什么时候，哪些对不上。gone 有记录没副本，extra 有副本没记录。 */
  restored?: { to: number; gone: string[]; extra: string[] }
  letters: SavedLetter[]
  /** 有的这一次没读成，少了的不等于没有。提醒名单靠它，不把没读到的当成处理了。 */
  missed?: true
  /** 没读成是因为项目文件夹不在了：要他接上硬盘，或把文件夹放回原处。 */
  away?: true
}

/** seen 他看过，做到了；noted 先这样，记着。 */
export type Took = 'seen' | 'noted'
/** 要他看的那条，点哪里去看：merge 去合回那件；file 打开那份文件；preview 在这台电脑上打开试试；site 打开线上的网站。 */
export type LookAt = { kind: 'merge'; key: string; title: string } | { kind: 'file'; name: string } | { kind: 'preview' | 'site' }
/** 看结果、总验收那一页。 */
export interface StageReview {
  digest: string
  kind: 'stage' | 'final'
  step: number
  summary: string
  acceptance: Acceptance
  /** 逐条标准他点了哪个。 */
  took: Record<string, Took>
  /** 哪几条能直接去看。 */
  looks?: Record<string, LookAt>
  /** 核对的那一家自己也动过手：除了监控台亲自跑出来的，每条都要他看过。 */
  partial?: true
  /** 核对前跑的自动检查没通过：只写明，不拦。上线那里没通过本来就上不了。 */
  checkFailed?: true
  /** 现在不能通过的原因，写给人看。 */
  blocked?: string
  /** 内容和核对时不同，或没核对成：先重新核对。 */
  stale?: 'changed' | 'unchecked'
  /** 还没合回的事、还没提交的文件数：只列明，不拦。 */
  things: string[]
  loose: number
  /** 总验收才有：以前先记着的几条。 */
  noted?: { step: number; text: string }[]
}
/** 这一条要不要他亲自看过才能通过。 */
export const needsLook = (review: Pick<StageReview, 'acceptance' | 'partial'>, id: string) => {
  const item = review.acceptance.items.find(one => one.id === id)
  if (!item) return false
  return item.state !== 'met' || (review.partial === true && !item.proof.some(proof => proof.by === 'monitor'))
}

export interface BackupItem {
  id: string
  at: number
  /** day 每天一份；hand 他自己点的；upgrade 升级前；before 恢复前。 */
  kind: 'day' | 'hand' | 'upgrade' | 'before'
  /** 这份不能用的原因。 */
  bad?: string
}
export interface BackupsView {
  items: BackupItem[]
  /** 今天没备份成的原因。 */
  failed?: string
  /** 正在干活的项目：先停下才能恢复。 */
  busy: string[]
  /** 恢复以后对不上、又没有哪个群能写的，每条是一句话，不带句号：后来新建的项目，所属的群不显示的事。 */
  elsewhere?: string[]
}

export interface ProjectBridge {
  /** 不是项目群时为 null。 */
  read(key: string): Promise<ProjectSnapshot | null>
  onChange(listener: () => void): () => void

  /** away 是项目文件夹不在了，后台过一会儿会自己请页面重读；null 是别的原因没读成。 */
  review(key: string): Promise<StageReview | 'away' | null>
  recheck(key: string): Promise<ProjectAnswer>
  /** 记下他对一条标准点了什么。 */
  reviewLine(key: string, digest: string, line: string, took: Took): Promise<ProjectAnswer>
  pass(key: string, digest: string): Promise<ProjectAnswer>
  close(key: string, digest: string): Promise<ProjectAnswer>
  start(key: string): Promise<ProjectAnswer>
  /** 选定现在做到第几阶段。只记下，不开工：要他点「开始」。 */
  setStep(key: string, step: number): Promise<ProjectAnswer>
  /** 选错了：回到让他选的样子。点过「开始」就不行了。 */
  repick(key: string): Promise<ProjectAnswer>
  /** 打开一条标准要他看的那份文件；是哪份由后台定，这里不传路径。 */
  openLook(key: string, line: string): Promise<boolean>

  /** 只同意列出来的这几段。 */
  agreeCommands(key: string, digest: string, kinds: readonly CommandKind[]): Promise<ProjectAnswer>
  stopCheck(key: string): Promise<boolean>

  /** 上线和退回的清单，打开时现算。again 是他重新打开清单：没通过、没跑起来的检查再查一次；页面自己刷新时不带。 */
  plan(key: string, kind: 'release' | 'rollback', again?: boolean): Promise<ReleasePlan | null>
  /** 上线和退回只有这一个入口；kind 由摘要对应的那份清单定。 */
  release(key: string, digest: string, ticked: readonly RiskKind[]): Promise<ProjectAnswer>
  stopRelease(key: string): Promise<boolean>
  /** 没成功、不清楚、没核实到版本时再核对一次。 */
  lookRelease(key: string, id: string): Promise<ProjectAnswer>
  /** 他看过网站以后说的：live 是这一版；unchanged 没变；bad 打不开，或者不对劲。 */
  markRelease(key: string, id: string, as: 'live' | 'unchanged' | 'bad'): Promise<ProjectAnswer>

  /** 用系统浏览器打开他自己填的网址；网址由后台取，这里不传。 */
  openSite(key: string): Promise<boolean>
  /** 换了网址、清掉（空串）或关掉巡检，正在报的那次打不开当场了结。 */
  setSite(key: string, site: string, on: boolean): Promise<ProjectAnswer>
  watchNow(key: string): Promise<boolean>
  /** 开一件只看不改的事去查；同一次打不开只开一件。 */
  investigate(key: string): Promise<{ state: 'ok'; thing: string } | { state: 'failed'; why: string }>

  setLimits(key: string, limits: { day?: number; task?: number }): Promise<ProjectAnswer>
  /** 今天再加一些；tokens 为 0 是今天先停；读不到用量时点「这次继续」传 1，只放行一次。card 是他看到的那张，情形变了就不算。 */
  limitMore(key: string, card: LimitCard, tokens: number): Promise<ProjectAnswer>

  /** null 是没读出来，下面几个也一样。 */
  backups(): Promise<BackupsView | null>
  backupNow(): Promise<ProjectAnswer>
  /** 恢复到那一天；带 only 是只取回那一份。成了会重开监控台。 */
  restore(id: string, only?: string): Promise<ProjectAnswer>
  /** 恢复后的提示看过了。 */
  seenRestored(key: string): Promise<boolean>
  /** 上次没发的草稿；停笔半秒存一次，清空了传 null。 */
  drafts(): Promise<SavedDraft[] | null>
  saveDraft(root: string, draft: SavedDraft | null): Promise<boolean>
  /** 没送到的话放回输入框了，或不要了。 */
  clearLetter(key: string, id: string): Promise<boolean>
  /** 说话框以外没写完的：看改动、看效果的意见，自动开工没存的，立项的想法、修改意见、没答完的题。重开后放回去，绝不自动发出；里面的内容由那一处自己认，认不出就当没有。 */
  notes(): Promise<{ place: string; value: object }[] | null>
  /** 传 null 是清空。返回存上没有。 */
  saveNote(place: string, value: object | null): Promise<boolean>
}

type ProjectMethod = Exclude<keyof ProjectBridge, 'onChange'>
/** 每个方法在通道里叫什么。两头都照这一张：少一个、多一个、写错方法名，类型就过不了。 */
export const projectActions = {
  read: 'project-read', review: 'project-review', recheck: 'project-recheck', reviewLine: 'project-review-line', pass: 'project-pass', close: 'project-close',
  start: 'project-start', setStep: 'project-set-step', repick: 'project-repick', openLook: 'project-look-open',
  agreeCommands: 'project-commands-agree', stopCheck: 'project-check-stop',
  plan: 'project-release-plan', release: 'project-release', stopRelease: 'project-release-stop', lookRelease: 'project-release-look', markRelease: 'project-release-mark',
  openSite: 'project-site-open', setSite: 'project-site', watchNow: 'project-watch-now', investigate: 'project-investigate',
  setLimits: 'project-limits', limitMore: 'project-limit-more',
  backups: 'project-backups', backupNow: 'project-backup-now', restore: 'project-restore', seenRestored: 'project-restored-seen',
  drafts: 'project-drafts', saveDraft: 'project-draft-save', clearLetter: 'project-letter-clear',
  notes: 'project-notes', saveNote: 'project-note-save',
} as const satisfies Record<ProjectMethod, `project-${string}`>

export type SiteProblem = 'empty' | 'address' | 'login'
/** 网址只许 http、https，不许带账号密码。 */
export function siteProblem(text: string): SiteProblem | undefined {
  if (!text.trim()) return 'empty'
  let url: URL
  try { url = new URL(text.trim()) } catch { return 'address' }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'address'
  return url.username || url.password ? 'login' : undefined
}

/** 网站恢复以后群里记的一句。同一分钟里就好了的，不写成从几点到几点。 */
export function recoveredText(since: number, until: number): string {
  const clock = (at: number) => { const time = new Date(at); return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` }
  return clock(since) === clock(until) ? `网站 ${clock(since)} 打不开过，不到 1 分钟就好了。` : `网站 ${clock(since)} 到 ${clock(until)} 打不开，现在能打开了。`
}
