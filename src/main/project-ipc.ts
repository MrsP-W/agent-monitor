import type { OpenThing } from '../shared/dispatch.ts'
import { projectActions, riskKinds, siteProblem, type BrokenRecord, type CommandKind, type ProjectAnswer, type ProjectBridge, type ProjectSnapshot, type SavedDraft, type SiteProblem } from '../shared/project.ts'
import { record } from './committee-proposal.ts'
import { draftId, isNotePlace, type DraftStore } from './draft-store.ts'
import type { Limits } from './limits.ts'
import { agreeSteps, commandKinds, commandsView, type ProjectCommands } from './project-commands.ts'
import { present, type Stages } from './project-stage.ts'
import { groupId, type Broken, type ProjectSettings, type ProjectStore } from './project-store.ts'
import type { RecordBackup } from './record-backup.ts'
import type { Releases } from './release.ts'
import type { SiteWatch } from './site-watch.ts'

/**
 * 界面上立项以后的每一个动作都从这里进来：先看传来的东西对不对、这个群给不给用，再交给各自的模块。
 * 没做成的，不管哪里出的错，都交回界面认识的样子，不能让按钮一直转。
 */
export interface ProjectHost {
  store: ProjectStore
  stages: Pick<Stages, 'read' | 'review' | 'recheck' | 'reviewLine' | 'pass' | 'close' | 'start' | 'setStep' | 'repick' | 'lookFile' | 'tick'>
  releases: Pick<Releases, 'commands' | 'read' | 'plan' | 'run' | 'stop' | 'look' | 'mark'>
  watch: Pick<SiteWatch, 'view' | 'set' | 'now' | 'question' | 'opened'>
  limits: Pick<Limits, 'view' | 'set' | 'more'>
  drafts: Pick<DraftStore, 'read' | 'save' | 'clear'>
  backup: Pick<RecordBackup, 'list' | 'newest' | 'request' | 'byHand' | 'restored' | 'seenRestored' | 'elsewhere' | 'upgradeSaved'>
  /** 看得见的项目群才有。另开的事、旧群、没有的群一律不理。 */
  project(key: string): Promise<{ dir: string } | undefined>
  /** 委员会立的项目：阶段、上线、巡检只有它们有。 */
  founded(key: string): boolean
  /** 这个群的验收标准读坏了没有。 */
  acceptanceBroken(key: string): Promise<boolean>
  /** 自动开工的安排读坏了没有。 */
  rulesBroken(key: string): Promise<boolean>
  /** 这个群的立项记录里读不出来的那几份。 */
  councilBroken(key: string): Promise<Broken[]>
  mergeCheck(key: string): ProjectSnapshot['checking'] | undefined
  stopMergeCheck(key: string): boolean
  /** 上次合回时请他看的那一份步骤。它在合并以后的内容里，项目里还没有。 */
  mergeCommands(key: string): ProjectCommands | undefined
  /** 另开一件只看不改的事去查网站，第一句话用这个编号。 */
  investigate(key: string, text: string, id: string): Promise<OpenThing>
  /** 另开的那件还开着，或副本正在建。 */
  going(thing: string): Promise<boolean>
  /** 那件事的第一句进没进群；副本还在建时要等。 */
  arrived(id: string): Promise<boolean>
  /** 他放宽了上限：各件事里被挡住没核对的重新排上。 */
  raised(key: string): void
  /** 记进「决定记录」。 */
  decided(key: string, question: string, choice: string): Promise<void>
  /** 还有活在干的，恢复以前要先停下：写给他看的名字。 */
  busy(): Promise<string[]>
  openFile(path: string): Promise<boolean>
  openSite(url: string): Promise<boolean>
  /** 恢复已经记下了，重新打开监控台。 */
  restart(): void
  changed(key: string): void
  now(): number
}

type Method = keyof typeof projectActions
type Result<M extends Method> = Awaited<ReturnType<ProjectBridge[M]>>
type Test = (value: unknown) => boolean
interface Row<M extends Method> {
  /** 每个参数要是什么样，一个对一个，多传、少传都不收。 */
  takes: Test[]
  /** 没做成时交回什么。 */
  fail: Result<M>
  /** 只有委员会立的项目才有。 */
  founded?: true
  /** 要往升级前就有的立项记录里写。别的都写进新文件，旧版不认识、也不会碰。 */
  upgrades?: true
  run: (...args: Parameters<ProjectBridge[M]>) => Promise<Result<M>>
}

/** 没读全时，头一次隔多久再读。 */
const REREAD_MS = 5_000
const OK: ProjectAnswer = { state: 'ok' }, CHANGED: ProjectAnswer = { state: 'changed' }
const failed = (why = '没做成，再点一次试试。') => ({ state: 'failed' as const, why })
const notSaved = failed('升级前的备份还没做成，先不改项目的进度。到「设置」的「记录备份」里点一下「现在备份」，做成了再点。')
const unread = ({ what }: Broken) => failed(`${what}读不出来，没有存上。`)
const text: Test = value => typeof value === 'string'
const filled: Test = value => text(value) && value !== ''
/** 要是一个看得见的项目群：call() 见到它，动手以前会先问 host。 */
const group: Test = value => filled(value)
const digest: Test = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const whole: Test = value => Number.isSafeInteger(value) && value as number >= 0
const maybe = (test: Test): Test => value => value === undefined || test(value)
const oneOf = (...values: readonly unknown[]): Test => value => values.includes(value)
/** 几样里挑的，不重复。 */
const some = (values: readonly unknown[]): Test => value => Array.isArray(value) && value.every(item => values.includes(item)) && new Set(value).size === value.length

const site: Record<SiteProblem, string> = { empty: '先填一个网址。', address: '这不像一个网址。要以 https:// 或 http:// 开头。', login: '网址里不能带账号和密码。' }
const notOpened: Record<Exclude<OpenThing['state'], 'ok'>, string> = {
  full: '同时在做的事已经满了，等做完一件再点。',
  'no-repo': '项目还没有版本记录，没法另开一件事去查。',
  'folder-missing': '项目文件夹不在了，找回来再点。',
  limit: '被用量上限挡住了，先不开始新的活。先在说话框上面选怎么办，再点一次。',
  failed: '没开成，再点一次试试。',
}
/** 没填网址的项目不叫「上线」，叫「交付」。 */
const goOf = (site: ProjectSettings['site']) => site ? '上线' : '交付'
const stepNames: Record<Exclude<CommandKind, 'release'>, string> = { check: '检查', verify: '核实', rollback: '退回' }

const methods = new Map(Object.entries(projectActions).map(([method, action]) => [action as string, method as Method]))

export class ProjectCalls {
  /** 坏了的那份能从哪份备份取回，找一次要把备份读一遍。 */
  private readonly saved = new Map<string, ReturnType<RecordBackup['newest']>>()
  /** 没读全的群：在等着请界面重新取的那一次，和这次等多久。 */
  private readonly rereads = new Map<string, { timer?: ReturnType<typeof setTimeout> | undefined; wait: number }>()
  /** 正在另开的「去查一下」：连点两下只开一件。 */
  private readonly asking = new Map<string, Promise<Result<'investigate'>>>()
  constructor(private readonly host: ProjectHost) {}

  /** 现在不能用时交回什么：正在退出，或者记录恢复到一半停住了。 */
  refused(action: string): unknown {
    const method = methods.get(action)
    return method ? this.rows[method].fail : null
  }

  async call(action: string, args: unknown[]): Promise<unknown> {
    const method = methods.get(action)
    if (!method) return null
    const { takes, fail, founded, upgrades, run } = this.rows[method] as Row<Method>, key = args[0] as string
    try {
      if (args.length > takes.length || !takes.every((test, i) => test(args[i]))) return fail
      if (takes[0] === group && (!await this.host.project(key) || (founded && !this.host.founded(key)))) return fail
      if (upgrades && !this.host.backup.upgradeSaved) return notSaved
      return await (run as (...args: unknown[]) => Promise<unknown>)(...args)
    } catch { return fail }
  }

  private readonly rows: { [M in Method]: Row<M> } = {
    read: { takes: [group], fail: null, run: key => this.snapshot(key) },

    review: { takes: [group], fail: null, founded: true, run: key => this.host.stages.review(key).catch(async error => {
      if (!await this.away(key)) throw error
      this.reread(key, true)
      return 'away' as const
    }) },
    recheck: { takes: [group], fail: failed(), founded: true, run: key => this.host.stages.recheck(key) },
    reviewLine: { takes: [group, digest, text, oneOf('seen', 'noted')], fail: failed(), founded: true, run: (key, seen, line, took) => this.host.stages.reviewLine(key, seen, line, took) },
    pass: { takes: [group, digest], fail: failed(), founded: true, upgrades: true, run: (key, seen) => this.host.stages.pass(key, seen) },
    close: { takes: [group, digest], fail: failed(), founded: true, upgrades: true, run: (key, seen) => this.host.stages.close(key, seen) },
    start: { takes: [group], fail: failed(), founded: true, upgrades: true, run: key => this.host.stages.start(key) },
    setStep: { takes: [group, whole], fail: failed(), founded: true, upgrades: true, run: (key, step) => this.host.stages.setStep(key, step) },
    repick: { takes: [group], fail: failed(), founded: true, upgrades: true, run: key => this.host.stages.repick(key) },
    openLook: { takes: [group, text], fail: false, founded: true, run: async (key, line) => {
      const path = await this.host.stages.lookFile(key, line)
      return path !== null && this.host.openFile(path)
    } },

    agreeCommands: { takes: [group, digest, value => some(commandKinds)(value) && (value as unknown[]).length > 0], fail: failed(), run: (key, seen, kinds) => this.agree(key, seen, kinds) },
    // 传项目群的，停正在查的那件；传某件事的，排着队的也能停，所以不问是不是项目群。没在查、不认得的什么都不做。
    stopCheck: { takes: [filled], fail: false, run: async key => this.host.stopMergeCheck(key) },

    plan: { takes: [group, oneOf('release', 'rollback'), maybe(oneOf(true, false))], fail: null, founded: true, run: (key, kind, again) => this.host.releases.plan(key, kind, again) },
    release: { takes: [group, digest, some(riskKinds)], fail: failed(), founded: true, run: async (key, seen, ticked) => {
      const { releases, store } = this.host, answer = await releases.run(key, seen, ticked)
      if (answer.state !== 'ok') return answer
      // 已经开始了，记不记得上都不能说成没开始。
      await Promise.all([releases.read(key), store.read(key, 'settings')]).then(([view, settings]) => {
        const go = view && 'now' in view && view.now?.kind === 'rollback' ? '退回' : goOf(settings.state === 'ok' ? settings.value.site : undefined)
        return this.host.decided(key, `${go}前看一眼`, `同意，${go}`)
      }).catch(() => {})
      return answer
    } },
    stopRelease: { takes: [group], fail: false, founded: true, run: key => this.host.releases.stop(key) },
    lookRelease: { takes: [group, text], fail: failed(), founded: true, run: (key, id) => this.host.releases.look(key, id) },
    markRelease: { takes: [group, text, oneOf('live', 'unchanged', 'bad')], fail: failed(), founded: true, run: (key, id, as) => this.host.releases.mark(key, id, as) },

    openSite: { takes: [group], fail: false, founded: true, run: async key => {
      const settings = await this.host.store.read(key, 'settings'), url = settings.state === 'ok' && settings.value.site?.url
      return !!url && this.host.openSite(url)
    } },
    setSite: { takes: [group, text, oneOf(true, false)], fail: failed(), founded: true, run: async (key, typed, on) => {
      const url = typed.trim(), problem = url === '' ? undefined : siteProblem(url)
      return problem ? failed(site[problem]) : this.host.watch.set(key, url, on)
    } },
    watchNow: { takes: [group], fail: false, founded: true, run: key => this.host.watch.now(key) },
    investigate: { takes: [group], fail: failed(notOpened.failed), founded: true, run: key => {
      const going = this.asking.get(key) ?? this.investigate(key).finally(() => this.asking.delete(key))
      this.asking.set(key, going)
      return going
    } },

    setLimits: { takes: [group, value => record(value) && Object.keys(value).every(one => one === 'day' || one === 'task')], fail: failed(), run: (key, limits) => this.raised(key, this.host.limits.set(key, limits)) },
    limitMore: { takes: [group, value => record(value) && digest(value.digest) && maybe(text)(value.task), whole], fail: failed(), run: (key, { task, digest }, tokens) => {
      const work = this.host.limits.more(key, { ...(task !== undefined && { task }), digest }, tokens)
      // 点的是「今天先停」，就没有要接着做的。
      return tokens ? this.raised(key, work) : this.told(key, work)
    } },

    // 没读出来的交回 null：不能说成一份备份、一句草稿都没有。
    backups: { takes: [], fail: null, run: async () => {
      const { backup, busy } = this.host, [list, names, elsewhere] = await Promise.all([backup.list(), busy.call(this.host), backup.elsewhere()])
      return { ...list, busy: names, ...(elsewhere.length && { elsewhere }) }
    } },
    backupNow: { takes: [], fail: failed(), run: async () => {
      const done = await this.host.backup.byHand()
      this.saved.clear()
      return done.state === 'ok' ? OK : failed(`没备份成：${done.why}。以前的都还在。`)
    } },
    restore: { takes: [text, maybe(text)], fail: failed(), run: async (id, only) => {
      // 退出会先问正在干的活，他点了取消，就会留下一次以后才自己发生的恢复。所以先都停下。
      const names = await this.host.busy()
      if (names.length) return { state: 'blocked', why: `${names.map(name => `「${name}」`).join('')}还有活在干，先去停下再恢复。` }
      this.saved.clear()
      const asked = await this.host.backup.request(id, only)
      if (asked.state === 'ok') setImmediate(() => this.host.restart())
      return asked
    } },
    seenRestored: { takes: [group], fail: false, run: async key => this.changedIf(key, await this.host.backup.seenRestored(key)) },

    drafts: { takes: [], fail: null, run: async () => (await this.host.drafts.read()).drafts.flatMap(({ place, value }) => place.startsWith('say:') ? [value as SavedDraft] : []) },
    // 退出途中也要收，那时群已经查不了，所以不问是不是看得见的群；内容对不对由存的那边逐项看。
    saveDraft: { takes: [filled, value => value === null || record(value)], fail: false, run: (key, draft) => this.host.drafts.save(`say:${key}`, draft) },
    notes: { takes: [], fail: null, run: async () => (await this.host.drafts.read()).drafts.filter(({ place }) => isNotePlace(place)) },
    saveNote: { takes: [isNotePlace, value => value === null || record(value)], fail: false, run: async (place, value) => isNotePlace(place) && this.host.drafts.save(place, value) },
    // 退出时放回输入框的字存上以后才来清，那时群也查不了，和存草稿一样不问；是不是这个群的由下面看。
    clearLetter: { takes: [filled, text], fail: false, run: async (key, id) => {
      if (!(await this.host.drafts.read()).letters.some(letter => letter.id === id && letter.root === key)) return false
      await this.host.drafts.clear(id)
      return this.changedIf(key, true)
    } },
  }

  private changedIf(key: string, done: boolean) {
    if (done) this.host.changed(key)
    return done
  }
  private async told(key: string, work: Promise<ProjectAnswer>) {
    const answer = await work
    this.host.changed(key)
    return answer
  }
  /** 上限改了：到线时没开始的核对，现在能做的马上接着做。 */
  private async raised(key: string, work: Promise<ProjectAnswer>) {
    const answer = await this.told(key, work)
    if (answer.state !== 'ok') return answer
    if (this.host.founded(key)) void this.host.stages.tick(key)
    this.host.raised(key)
    return answer
  }

  /** 这个项目现在的状态。key 要是看得见的项目群。 */
  async snapshot(key: string): Promise<ProjectSnapshot> {
    const { store, stages, releases, watch, limits, backup, drafts } = this.host, founded = this.host.founded(key)
    // 一样没读成，只少那一样，不能让群顶部整条都没了。
    let missed = false as boolean
    const quiet = <T>(work: Promise<T>) => work.catch(() => { missed = true; return undefined }), mine = <T>(work: () => Promise<T>) => founded ? quiet(work()) : undefined
    const [settings, checks, reminders, stage, written, release, patrol, patrolled, limit, restored, saved, book, rules, council] = await Promise.all([
      // 立项记录整份坏了时，认不出这个群是立项来的，所以每个群都问。

      store.read(key, 'settings'), store.read(key, 'checks'), store.read(null, 'reminders'),
      mine(() => stages.read(key)), mine(() => releases.commands(key)), mine(() => releases.read(key)), mine(() => watch.view(key)), mine(() => store.read(key, 'patrol')),
      quiet(limits.view(key)), quiet(backup.restored(key)), quiet(drafts.read()), quiet(this.host.acceptanceBroken(key)), quiet(this.host.rulesBroken(key)), quiet(this.host.councilBroken(key)),
    ])
    // 查的那件合回了、不要了，就当没在查，顶上重新给「去查一下」。
    const outage = patrol?.outage
    if (outage?.thing !== undefined && await quiet(this.host.going(outage.thing)) === false) delete outage.thing
    const checking = this.host.mergeCheck(key), releasing = release && 'state' in release ? release : undefined
    const broken: Broken[] = [settings, releasing, checks, patrolled, reminders].flatMap(item => item?.state === 'broken' ? [item] : [])
    if (book) broken.push({ state: 'broken', id: `groups/${groupId(key)}.acceptance.json`, what: '验收标准记录', effect: '现在不能核对，也不能通过。' })
    if (rules) broken.push({ state: 'broken', id: 'groups/automations.json', what: '自动开工的安排', effect: '到点的活先不开始，也不能改。' })
    broken.push(...council ?? [])
    // 别的群的草稿在那个群里说；没送到的话坏了，认不出是哪个群的，就都说。
    broken.push(...(saved?.broken ?? []).filter(({ id }) => id === draftId(`say:${key}`) || id.startsWith('drafts/sending/')))
    this.reread(key, missed)
    const away = missed && founded && !stage && await this.away(key)
    return {
      ...(stage && { stage }),
      ...(written?.state === 'ok' && settings.state !== 'broken' && { commands: commandsView(written.commands, settings.state === 'ok' ? settings.value.commands : undefined) }),
      ...(release && !('state' in release) && { release }), ...(patrol && { patrol }),
      limits: limit ?? { used: null }, ...(checking && { checking }),
      broken: await Promise.all(broken.map(item => this.back(item))),
      ...(restored && { restored }),
      letters: (saved?.letters ?? []).filter(letter => letter.root === key).map(({ id, key, text, files, task, look, apart, named, unsure }) => ({
        id, key, text, ...(files?.length && { files: files.map(({ name }) => name) }), ...(task !== undefined && { task }), ...(look && { look }), ...(apart && { apart }),
        ...(named !== undefined && { named }), ...(unsure && { unsure }),
      })),
      ...(missed && { missed: true as const }), ...(away && { away: true as const }),
    }
  }
  private async away(key: string) {
    const project = await this.host.project(key)
    return project !== undefined && !await present(project.dir)
  }
  /**
   * 有没读出来的，过几秒请界面重新取，不用他自己再点开。一直读不出来就越等越久，最长一分钟。
   * 总看板和提醒也会来读，它们读全了界面上还是旧的，所以等着的那一次不撤。
   */
  private reread(key: string, missed: boolean) {
    const last = this.rereads.get(key)
    if (!missed) { if (last) last.wait = REREAD_MS; return }
    if (last?.timer) return
    const next: { timer?: ReturnType<typeof setTimeout> | undefined; wait: number } = last ?? { wait: REREAD_MS }
    next.timer = setTimeout(() => { next.timer = undefined; this.host.changed(key) }, next.wait)
    next.wait = Math.min(next.wait * 2, 60_000)
    this.rereads.set(key, next)
  }
  private async back({ id, what, effect }: Broken): Promise<BrokenRecord> {
    if (!this.saved.has(id)) this.saved.set(id, this.host.backup.newest(id))
    const back = await this.saved.get(id)!.catch(() => undefined)
    return { id, what, effect, ...(back && { back }) }
  }

  /** 只同意他看到的这一份里的这几段。合回时请他看的那份在合并以后的内容里，和项目里已经有的那份都认。 */
  private async agree(key: string, seen: string, kinds: readonly CommandKind[]): Promise<ProjectAnswer> {
    const { store, releases } = this.host, written = this.host.founded(key) ? await releases.commands(key) : undefined
    let done = false
    const saved = await store.update(key, 'settings', settings => {
      const found = [this.host.mergeCommands(key), written?.state === 'ok' ? written.commands : undefined].find(one => one && commandsView(one, settings.commands).digest === seen)
      if (!found || kinds.some(kind => !found[kind])) return
      settings.commands = { ...settings.commands, ...agreeSteps(found, kinds, this.host.now()) }
      done = true
    })
    if (saved.state === 'broken') return unread(saved)
    if (!done) return CHANGED
    await this.host.decided(key, `项目写的步骤：${kinds.map(kind => kind === 'release' ? goOf(saved.value.site) : stepNames[kind]).join('、')}`, '可以，用这一份').catch(() => {})
    this.host.changed(key)
    return OK
  }

  private async investigate(key: string): Promise<Result<'investigate'>> {
    const { watch, releases } = this.host, release = await releases.read(key).catch(() => null)
    const asked = await watch.question(key, release && 'live' in release ? release.live?.version : undefined)
    if (!asked) return failed('网站已经能打开了。')
    if (asked.thing && await this.host.going(asked.thing)) return { state: 'ok', thing: asked.thing }
    const opened = await this.host.investigate(key, asked.text, asked.id)
    if (opened.state !== 'ok') return failed(notOpened[opened.state])
    // 副本还在建，界面不等它。第一句真的进了群才算在查了，没进就不记，他还能再点。
    void this.host.arrived(asked.id).then(async sent => { if (sent) await watch.opened(key, asked.id, opened.key); else this.host.changed(key) }).catch(() => {})
    return { state: 'ok', thing: opened.key }
  }
}
