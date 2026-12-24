import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { milestoneDate, modelText, projectBots, schedule, type CommitteeCase, type CommitteeSnapshot } from '../../shared/committee.ts'
import { headline, type HeadGo } from '../../shared/project-head.ts'
import type { ProjectAnswer, ProjectBridge, ProjectSnapshot, SavedDraft } from '../../shared/project.ts'
import { IconCheckOutlineMedium, IconChevronRightOutlineMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { stampText } from './DispatchPage.tsx'
import { foregroundSnapshot, subscribeForeground } from './foreground.ts'
import { Ava, Tag } from './DispatchParts.tsx'
import { canVerify, ReleaseRows } from './DispatchRelease.tsx'
import { OpenSite } from './DispatchWatch.tsx'
import { EMPTY_DRAFT, missingFiles, type Draft } from './monitor/draft-view.ts'
import { spanText } from './monitor/dispatch-view.ts'
import { subscribeVisible, visibleSnapshot } from './foreground.ts'
import { isEscape } from './monitor/keys.ts'
import page from './DispatchPage.module.css'
import css from './DispatchProject.module.css'

/** 立项以后，群顶部那一条和它下面的提示卡；另外几页共用的小部件也在这里。 */

/** 展开了哪些项目的那一条：换页、换群回来还是原样。自己打开的（选阶段、网站打不开），他在里面点过就一直开着，不在他手底下收起来。 */
const opened = new Map<string, boolean>()
export function resetProjectMemory() { opened.clear(); lifts.clear(); cleared.clear(); lapsed.clear(); endings.clear(); clearTimeout(keeper?.timer); keeper = undefined }

/** 让后台清掉的那几句：沿用上一次看到的时，不能又冒出来。 */
const cleared = new Set<string>()
/** 后台没清成的：重新读一遍，还在就照样列出来。 */
const lapsed = new Set<string>(), rereads = new Set<() => void>()
/** 不是没送到的话、是从收尾的副本里移来的意见：清掉时不找后台那几句，做这里写的。 */
const endings = new Map<string, () => void>()
export const onCleared = (id: string, end: () => void) => { endings.set(id, end) }
/** 已经让后台清掉的：读回新的以前也不再列。 */
export const letterCleared = (id: string) => cleared.has(id)
export function clearLetter(bridge: Pick<ProjectBridge, 'clearLetter'> | undefined, root: string, id: string) {
  cleared.add(id)
  const end = endings.get(id)
  if (end) { endings.delete(id); end() }
  else void bridge?.clearLetter(root, id).catch(() => false).then(ok => { if (!ok) { lapsed.add(id); for (const read of rereads) read() } })
  for (const redraw of keeper?.watchers ?? []) redraw()
}
/** 上限一样都没读到：分不清是没填还是没读出来。 */
const noLimits = ({ used, hit, day, task }: ProjectSnapshot['limits']) => used === null && !hit && day === undefined && task === undefined
export const limitsUnread = (snapshot: ProjectSnapshot) => snapshot.missed === true && noLimits(snapshot.limits)
/** 有一样这次没读成：缺的先照上一次看到的，免得顶上那条、正开着的页面和没送到的话突然没了。 */
function fillMissed(was: ProjectSnapshot, next: ProjectSnapshot): ProjectSnapshot {
  if (!next.missed) return next
  const { stage, commands, release, patrol } = was, { limits, letters, broken } = next
  return { ...(stage && { stage }), ...(commands && { commands }), ...(release && { release }), ...(patrol && { patrol }), ...next,
    limits: noLimits(limits) ? was.limits : limits,
    letters: letters.length > 0 ? letters : was.letters.filter(({ id }) => !cleared.has(id)),
    broken: [...broken, ...was.broken.filter(({ id }) => !broken.some(item => item.id === id))] }
}
const heldBy = ({ hit }: ProjectSnapshot['limits']) => !!hit && !hit.go
/** 每个群的用量上限放开过几次。看改动、看效果里的红字，要回群里才能放开，那时写着红字的那一页已经关了，所以记在页面外面。 */
const lifts = new Map<string, { held: boolean; times: number }>()
function noteLift(root: string, { missed, limits }: ProjectSnapshot) {
  if (missed && noLimits(limits)) return
  const held = heldBy(limits), was = lifts.get(root)
  lifts.set(root, { held, times: (was?.times ?? 0) + Number(was?.held === true && !held) })
}
/** 没发出去的原因；被用量上限挡的，另记当时放开过几次。 */
export interface Refusal { readonly text: string; readonly lifts?: number }
export const refusal = (root: string, text: string, limit: boolean): Refusal => ({ text, ...(limit && { lifts: lifts.get(root)?.times ?? 0 }) })
/** 现在还要不要写：被用量上限挡的，放开以后就不写了，不然像没加成。 */
export const refusalText = (root: string, said: Refusal | undefined) => said && (said.lifts === undefined || said.lifts === (lifts.get(root)?.times ?? 0)) ? said.text : undefined
/** 一个项目的现状，和马上重新读一遍的办法。后台没有这项能力时不取，也不重画。 */
export function useProject(bridge: ProjectBridge | undefined, key: string | undefined): [snapshot: ProjectSnapshot | undefined, refresh: () => void] {
  const [got, setGot] = useState<{ key: string; value: ProjectSnapshot | null }>(), read = useRef(() => {})
  useEffect(() => {
    if (!bridge || key === undefined) return
    let live = true, asked = 0, shown = 0
    const load = () => { const turn = ++asked, again = [...lapsed]; void bridge.read(key).then(value => { if (live && turn > shown) { shown = turn; if (value) noteLift(key, value); if (value && !value.missed) for (const id of again) { cleared.delete(id); lapsed.delete(id) } setGot(was => ({ key, value: value && was?.key === key && was.value ? fillMissed(was.value, value) : value })) } }, () => {}) }
    load()
    read.current = load
    rereads.add(load)
    const off = bridge.onChange(load)
    // 他在别处提交了新的一版，监控台不会收到消息：切回来就重读一次。
    const back = subscribeForeground(() => { if (foregroundSnapshot()) load() })
    return () => { live = false; read.current = () => {}; rereads.delete(load); off(); back() }
  }, [bridge, key])
  return [got && got.key === key ? got.value ?? undefined : undefined, useCallback(() => read.current(), [])]
}

const SAVE_MS = 500
/** 草稿存盘。记在页面外面：离开页面以后才回来的话，也要存上才能清掉后台那一份。 */
interface Keeper {
  readonly bridge: ProjectBridge
  drafts: ReadonlyMap<string, Draft>
  /** 每个群上一次存的是哪一份，lost 是没存上、下次再存；没读到上次的草稿以前没有，先不存，免得盖掉。 */
  stored?: Map<string, Draft | undefined | 'lost'>
  /** 上次的草稿没读出来：说一声，下次要存以前再读一遍。 */
  unread?: boolean; load?: (() => void) | undefined
  /** 放回输入框、还没存上的话：草稿存上以后才让后台清。 */
  readonly owed: Map<string, Set<string>>
  /** 最近一次没存上的群；每个群存到第几次。 */
  failed: ReadonlySet<string>; readonly turns: Map<string, number>
  timer?: ReturnType<typeof setTimeout>
  readonly watchers: Set<() => void>
}
let keeper: Keeper | undefined
const NO_ROOTS: ReadonlySet<string> = new Set()
const savedDraft = (root: string, draft: Draft | undefined): SavedDraft | null => draft && (draft.text || draft.files.length + missingFiles(draft).length > 0) ? { root, text: draft.text, files: [...draft.files.map(file => file.name), ...missingFiles(draft)], ...(draft.look !== undefined && { look: draft.look }), ...(draft.aside && { aside: true as const }), ...(draft.quoted && { quoted: draft.quoted }), ...(draft.filled && { filled: draft.filled }), ...(draft.letter !== undefined && { letter: draft.letter }),
  ...(draft.aim && { aim: { id: draft.aim.id, key: draft.aim.key, look: draft.aim.look, seen: draft.aim.seen, ...(draft.aim.title !== undefined && { title: draft.aim.title }), ...(draft.aim.task !== undefined && { task: draft.aim.task }), ...(draft.aim.unread && { unread: true as const }), ...(draft.aim.ask !== undefined && { ask: draft.aim.ask }), ...(draft.aim.apart && { apart: true as const }) } }) } : null

/** 变过的群马上各存一次。 */
export function saveDraftsNow() {
  const now = keeper, stored = now?.stored
  if (!now) return
  if (!stored) { if (now.unread) now.load?.(); return }
  clearTimeout(now.timer)
  for (const root of new Set([...stored.keys(), ...now.drafts.keys()])) {
    const draft = now.drafts.get(root)
    if (stored.get(root) === draft) continue
    stored.set(root, draft)
    const turn = (now.turns.get(root) ?? 0) + 1, owed = [...now.owed.get(root) ?? []]
    now.turns.set(root, turn)
    void (async () => now.bridge.saveDraft(root, savedDraft(root, draft)))().catch(() => false).then(ok => {
      if (ok) for (const id of owed) if (now.owed.get(root)?.delete(id)) clearLetter(now.bridge, root, id)
      if (now.turns.get(root) !== turn) return
      if (!ok) stored.set(root, 'lost')
      if (now.failed.has(root) === !ok) return
      const failed = new Set(now.failed)
      if (ok) failed.delete(root); else failed.add(root)
      now.failed = failed
      for (const redraw of now.watchers) redraw()
    })
  }
}
/** 草稿变了：停笔半秒存一次。 */
export function draftsChanged(drafts: ReadonlyMap<string, Draft>) {
  if (!keeper || keeper.drafts === drafts) return
  keeper.drafts = drafts
  clearTimeout(keeper.timer)
  keeper.timer = setTimeout(saveDraftsNow, SAVE_MS)
}
/** 这几句放回输入框了：等草稿存上，再让后台清掉它们。草稿没处存的，当场就清。 */
export function oweLetters(root: string, ids: readonly string[]) { if (keeper) keeper.owed.set(root, new Set([...keeper.owed.get(root) ?? [], ...ids])); else for (const id of ids) clearLetter(undefined, root, id) }
export const owedLetters = (root: string): ReadonlySet<string> => keeper?.owed.get(root) ?? NO_ROOTS
/** 上次的草稿没读出来，这次写的先不存，免得盖掉。 */
export const draftsUnread = () => keeper?.unread === true
/** 要把输入框里的发出去了：先不清，等有了结果再说。 */
export function takeOwed(root: string): readonly string[] { const ids = [...owedLetters(root)]; keeper?.owed.delete(root); return ids }
/** 草稿存盘：停笔半秒存一次，离开页面、关窗、窗口收起时马上存，清空了也记下；打开应用后把上次的放回去，只放一次。返回哪几个群的字没存上。 */
export function useSavedDrafts(bridge: ProjectBridge | undefined, drafts: ReadonlyMap<string, Draft>, onRestore: (root: string, draft: Draft, files: readonly string[]) => void): ReadonlySet<string> {
  const restore = useRef(onRestore), [, redraw] = useState(0)
  restore.current = onRestore
  useEffect(() => {
    if (!bridge) return
    if (keeper?.bridge !== bridge) { clearTimeout(keeper?.timer); keeper = { bridge, drafts, owed: new Map(), failed: NO_ROOTS, turns: new Map(), watchers: new Set() } }
    const now = keeper, sync = () => redraw(n => n + 1), hide = () => { if (!visibleSnapshot()) saveDraftsNow() }
    let live = true, reading = false
    now.watchers.add(sync)
    const load = () => { if (reading || now.stored) return; reading = true; void (async () => { const list = await bridge.drafts(); if (!Array.isArray(list)) throw new Error('没读出来'); return list })().then(list => {
      if (!live || now.stored) return
      now.unread = false
      const stored = now.stored = new Map<string, Draft | undefined | 'lost'>()
      for (const { root, files, aim, ...rest } of list) {
        const typed = now.drafts.has(root)
        restore.current(root, { ...EMPTY_DRAFT, ...rest, ...(aim && { aim: { ...aim, picked: true } }) }, files)
        // 等着读的时候他已经写了新的：放回来的不算，新写的要存。
        if (!typed) stored.set(root, now.drafts.get(root))
      }
      clearTimeout(now.timer)
      now.timer = setTimeout(saveDraftsNow, SAVE_MS)
      sync()
    }, () => { now.unread = true; if (live) sync() }).finally(() => { reading = false }) }
    now.load = load
    load()
    const off = subscribeVisible(hide)
    window.addEventListener('pagehide', saveDraftsNow)
    return () => { live = false; if (now.load === load) now.load = undefined; now.watchers.delete(sync); off(); window.removeEventListener('pagehide', saveDraftsNow); saveDraftsNow() }
  }, [bridge])
  useEffect(() => draftsChanged(drafts), [drafts])
  return keeper && keeper.bridge === bridge ? keeper.failed : NO_ROOTS
}

/** 没有网址的项目没有「上线」，只说「交付」。 */
export const goWord = (snapshot: ProjectSnapshot | null | undefined, t: WorkbenchText) => t(!snapshot ? 'project.commands.release' : snapshot.patrol?.site === undefined ? 'project.deliver' : 'project.release')
/** 现在这一版在哪：没有网址的项目没有「线上」。 */
export const liveWord = (snapshot: Pick<ProjectSnapshot, 'patrol'> | null | undefined, t: WorkbenchText) => t(snapshot?.patrol?.site === undefined ? 'project.using' : 'project.online')
/** 版本用它定下来的时间当名字。 */
export const versionText = (at: number, now: number, t: WorkbenchText) => t('project.version', { time: stampText(at, now, t) })

/** 接在汉字后面的时间、版本：数字开头的空一格，「昨天」这样的直接接上。 */
export const near = (text: string) => /^[\w]/u.test(text) ? ` ${text}` : text
/** 过了多久：刚开始的不写「已经不到 1 分钟」。 */
export const sinceText = (ms: number, t: WorkbenchText) => ms < 60_000 ? t('project.span.just') : t('project.span.since', { span: spanText(ms, t) })

/** 点了要后台做的按钮：做完之前不能再点；没做成写原因。changed 交给外面处理。 */
export function useAct(t: WorkbenchText): { busy: boolean; error: string | undefined; act: (call: () => Promise<ProjectAnswer | boolean>, done?: () => void, changed?: () => void) => void; clear: () => void } {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>(), going = useRef(false), alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const act = (call: () => Promise<ProjectAnswer | boolean>, done?: () => void, changed?: () => void) => {
    // 连点两下只算一次：重画之前也拦得住。
    if (going.current) return
    going.current = true
    setBusy(true); setError(undefined)
    void call().catch((): boolean => false).then(answer => {
      going.current = false
      if (!alive.current) return
      setBusy(false)
      if (answer === true || (typeof answer === 'object' && answer.state === 'ok')) done?.()
      else if (typeof answer === 'object' && answer.state === 'changed' && changed) changed()
      else setError(typeof answer === 'object' && 'why' in answer ? answer.why : t('project.failed'))
    })
  }
  return { busy, error, act, clear: useCallback(() => setError(undefined), []) }
}

/** 用量上限不再挡着这个群了（加过、改大了、点过「这次继续」）：叫一次 done，把「被用量上限挡住了」收走，不然像没加成。 */
export function useLifted(snapshot: ProjectSnapshot | undefined, root: string | undefined, done: () => void) {
  const held = !!snapshot && heldBy(snapshot.limits), last = useRef({ root, held })
  useEffect(() => {
    if (last.current.root === root && last.current.held && !held) done()
    last.current = { root, held }
  }, [root, held, done])
}

/** 先问一句；焦点落在「先不」上，免得一下回车就做了。 */
export function AskBox({ title, body, yes, no, busy, error, plain, onYes, onNo }: { /** 只是再确认一下、不会弄坏东西的：不用红的。 */ plain?: boolean; title: string; body: string; yes: string; no: string; busy: boolean; error?: string | undefined; onYes: () => void; onNo: () => void }) {
  const last = useRef<HTMLButtonElement>(null)
  useEffect(() => { last.current?.focus({ preventScroll: false }) }, [])
  return <div className={css.confirm} data-plain={plain ? '' : undefined} role="alertdialog" aria-label={title} onKeyDown={event => { if (isEscape(event) && !busy) { event.preventDefault(); event.stopPropagation(); onNo() } }}><p><b>{title}</b>{body}</p>
    <div className={css.acts}><button type="button" className={page.btn} data-danger={plain ? undefined : ''} data-solid={plain ? '' : undefined} disabled={busy} onClick={onYes}>{yes}</button><button ref={last} type="button" className={page.btn} disabled={busy} onClick={onNo}>{no}</button></div>
    {error && <p className={css.alert} role="alert">{error}</p>}</div>
}
/** 点开才看的一段。 */
export function Fold({ label, children }: { label: ReactNode; children: ReactNode }) {
  const [shown, setShown] = useState(false), id = useId()
  return <div className={css.fold}><button type="button" aria-expanded={shown} aria-controls={shown ? id : undefined} onClick={() => setShown(!shown)}><IconChevronRightOutlineMedium size={10} />{label}</button>
    {shown && <div id={id}>{children}</div>}</div>
}

const tags = { ask: 'ask', bad: 'failed', live: 'live', calm: 'report' } as const

export interface ProjectStripProps {
  root: string; item: CommitteeCase; models: CommitteeSnapshot['models']; snapshot: ProjectSnapshot; bridge: ProjectBridge; t: WorkbenchText; now: number
  onProposal: () => void; onRoles?: (() => void) | undefined
  /** 打开看结果、上线清单、退回清单、上线情况。 */
  onPage: (page: 'stage' | 'release' | 'rollback' | 'live') => void
  /** 去看查网站的那件事。 */
  onThing: (thing: string) => void
}

/** 群顶部那一条：现在到哪一步、最多一个按钮；展开是各阶段、岗位、上线和巡检。 */
export function ProjectStrip({ root, item, models, snapshot, bridge, t, now, onProposal, onRoles, onPage, onThing }: ProjectStripProps) {
  const [, redraw] = useState(0), list = useId(), stages = useRef<HTMLOListElement>(null), { busy, error, act, clear } = useAct(t)
  useLifted(snapshot, root, clear)
  /** 选的是第几阶段，还没点确定；刚看过一次、网站还是打不开。 */
  const [chosen, setChosen] = useState<number>(), [still, setStill] = useState(false)
  const head = headline(snapshot), stage = snapshot.stage, proposal = item.proposal, approved = item.approved
  useEffect(() => { if (stage?.state !== 'confirm') setChosen(undefined) }, [stage?.state])
  const outage = snapshot.patrol?.outage, since = outage?.since
  useEffect(() => setStill(false), [since])
  if (!head || !stage || !proposal || !approved) return null
  // 顶上先说更要紧的那件时，展开以后也要能选：下面的提示卡正叫他来选。
  const picking = stage.state === 'confirm', shown = opened.get(root) ?? (head.kind === 'confirm' || head.kind === 'down')
  const toggle = (next: boolean) => { opened.set(root, next); redraw(n => n + 1) }
  const total = proposal.milestones.length, step = proposal.milestones[stage.step], go = goWord(snapshot, t), release = snapshot.release, run = release?.now
  const word = run && ['running', 'verifying', 'unclear', 'failed', 'unsure'].includes(head.kind) && run.kind === 'rollback' ? t('project.rollback') : go
  const old = stage.passed.filter(one => one.old).length
  const title = step ? t('dispatch.committee.strip', { n: stage.step + 1, total, title: step.title }) : t(old > 0 ? 'project.strip.doneOld' : 'project.strip.done', { total, n: old })
  const says = head.kind === 'closed' && (stage.closed?.noted.length ?? 0) > 0 ? t('project.head.closedNoted', { n: stage.closed!.noted.length })
    : head.kind === 'undone' ? t(release?.live ? 'project.head.undone' : 'project.head.undoneNone', { version: near(versionText(release?.live?.version ?? 0, now, t)) })
    : head.kind === 'verifying' && run?.doing === 'look' ? t('project.live.looking', { live: liveWord(snapshot, t) })
    : t(head.kind === 'unsure' && run?.kind === 'rollback' ? 'project.head.unsureBack' : head.kind === 'failed' && run?.cause ? run.cause === 'bad' && snapshot.patrol?.site === undefined ? 'project.head.badDeliver' : `project.head.${run.cause}` : `project.head.${head.kind}`, { go: word })
  const press = (to: HeadGo) => {
    if (to === 'investigate') { let thing = ''; act(async () => { const made = await bridge.investigate(root); if (made.state === 'ok') { thing = made.thing; return true } return made }, () => onThing(thing)) }
    else if (to === 'thing') onThing(outage!.thing!)
    // 名单多半已经展开着，不能一点反倒收起来：直接停在能选的那几个阶段上。
    else if (to === 'pick') { flushSync(() => { setChosen(undefined); toggle(true) }); stages.current?.querySelector('button')?.focus() }
    else if (to === 'start') act(() => bridge.start(root))
    else onPage(to)
  }
  const plan = schedule(proposal, item.picks), passed = new Map(stage.passed.map(one => [one.step, one]))
  const dateOf = (index: number) => { const day = milestoneDate(approved.at, plan.days[index]!); return t('dispatch.date', { m: day.getMonth() + 1, d: day.getDate() }) }
  /** 在等他看结果的那一阶段：顶上被别的事占着时，也能从这里进去。 */
  const look = ['review', 'changed', 'unchecked'].includes(stage.state), finals = !step && !['closed', 'checking', 'confirm'].includes(stage.state)
  return <section className={css.strip} data-project-strip="" data-tone={head.tone} data-open={shown ? '' : undefined} aria-label={t('project.stages')}>
    <div className={css.head}>
      <button type="button" aria-expanded={shown} aria-controls={shown ? list : undefined} onClick={() => toggle(!shown)}><IconChevronRightOutlineMedium size={10} /><span className={css.name}>{title}</span></button>
      <span className={css.now} role="status"><Tag s={tags[head.tone]}>{says}</Tag></span>
      {head.go && <button type="button" className={`${page.btn} ${css.go}`} data-solid={head.tone === 'live' ? undefined : ''} data-go={head.go} disabled={busy} onClick={() => press(head.go!)}>{t(head.kind === 'final' ? 'project.go.final' : `project.go.${head.go}`)}</button>}
    </div>
    {(shown || error || stage.why) && <div id={list} className={css.body} onClickCapture={() => { if (shown) opened.set(root, true) }}>
      {error && <p className={css.alert} role="alert">{error}</p>}
      {stage.why && <p className={css.why}>{stage.why}</p>}
      {shown && <>
        {outage && <div className={css.part} data-outage=""><p className={css.why}>{t('project.down.line', { time: near(stampText(outage.since, now, t)), why: outage.why })}</p><p className={css.dim}>{t('project.down.doubt')}</p>
          <div className={css.acts}>{release?.previous !== undefined && <button type="button" className={page.btn} onClick={() => onPage('rollback')}>{t('project.down.back')}</button>}
            <button type="button" className={page.btn} data-quiet="" disabled={busy} onClick={() => { setStill(false); act(() => bridge.watchNow(root), () => setStill(true)) }}>{t(busy ? 'project.down.looking' : 'project.down.again')}</button>
            <OpenSite root={root} bridge={bridge} t={t} quiet />{still && !busy && <span className={css.dim} role="status">{t('project.down.still')}</span>}</div></div>}
        {stage.closed && stage.closed.noted.length > 0 && <div className={css.part}><h4>{t('project.closed.noted')}</h4><ul className={css.points}>{stage.closed.noted.map(text => <li key={text}>{text}</li>)}</ul></div>}
        <div className={css.pair}>
          <div className={css.part}><h4>{t('project.stages')}</h4>
            {picking && chosen === undefined && <p className={css.dim}>{t(stage.restored ? 'project.pick.restored' : 'project.pick.why')}</p>}
            <ol ref={stages} className={css.stages}>{proposal.milestones.map((milestone, index) => {
              const past = passed.get(index), state = picking ? chosen === undefined ? 'todo' : index < chosen ? 'done' : index === chosen ? 'doing' : 'todo' : past ? 'done' : index === stage.step ? 'doing' : 'todo'
              return <li key={milestone.id} data-state={state}><i className={css.mark} data-state={state} aria-hidden="true">{state === 'done' && <IconCheckOutlineMedium size={10} />}</i><span>{milestone.title}</span>
                {picking ? chosen === undefined && <button type="button" className={page.btn} disabled={busy} aria-label={`${milestone.title}：${t('project.pick.here')}`} onClick={() => setChosen(index)}>{t('project.pick.here')}</button>
                  : past ? <small>{past.old ? t('project.stage.old') : t(past.noted > 0 ? 'project.stage.noted' : 'project.stage.passed', { time: stampText(past.at, now, t), n: past.noted })}</small>
                  : <small>{t('dispatch.committee.strip.next', { date: dateOf(index) })}{index === stage.step && stage.late ? ` · ${t('project.stage.late', { n: stage.late })}` : ''}</small>}
                {!picking && index === stage.step && look && <button type="button" className={page.btn} data-review="" onClick={() => onPage('stage')}>{t('project.go.stage')}</button>}</li>
            })}
              {finals && <li data-state="doing"><i className={css.mark} data-state="doing" aria-hidden="true" /><span>{t('project.review.final')}</span><button type="button" className={page.btn} data-review="" onClick={() => onPage('stage')}>{t('project.go.final')}</button></li>}
              {stage.closed && <li data-state="done"><i className={css.mark} data-state="done" aria-hidden="true"><IconCheckOutlineMedium size={10} /></i><span>{t('project.review.final')}</span><small>{t('project.stage.closed', { time: stampText(stage.closed.at, now, t) })}</small></li>}</ol>
            {picking && (chosen === undefined ? <div className={css.acts}><button type="button" className={page.btn} data-quiet="" disabled={busy} onClick={() => setChosen(total)}>{t('project.pick.all')}</button></div>
              : <AskBox plain title={chosen === total ? t('project.pick.sureAll') : t('project.pick.sure', { title: proposal.milestones[chosen]!.title })} body={chosen === 0 ? t('project.pick.bodyFirst') : t(chosen === total ? 'project.pick.bodyAll' : 'project.pick.body', { n: chosen })} yes={t('project.pick.yes')} no={t('project.pick.redo')} busy={busy} onYes={() => act(() => bridge.setStep(root, chosen))} onNo={() => setChosen(undefined)} />)}
            {!picking && stage.repick && <div className={css.acts}><button type="button" className={page.btn} data-quiet="" disabled={busy} onClick={() => act(() => bridge.repick(root))}>{t('project.pick.redo')}</button></div>}
          </div>
          <div className={css.part}><h4>{t('dispatch.committee.bots')}</h4>
            <ul className={css.bots}>{projectBots(item).map(bot => <li key={bot.kind} data-agent={bot.agent}><Ava who={bot.agent} small t={t} /><b>{bot.name}</b><span>{modelText(models, bot)}</span></li>)}</ul>
            <div className={css.acts}>{onRoles && <button type="button" className={page.btn} data-quiet="" data-roles="" onClick={onRoles}>{t('project.roles')}</button>}
              <button type="button" className={page.btn} data-quiet="" onClick={onProposal}>{t('dispatch.committee.strip.open')}</button></div></div>
        </div>
        {release && snapshot.patrol && <ReleaseRows root={root} release={release} patrol={snapshot.patrol} bridge={bridge} go={go} busyRun={run?.state === 'running' || run?.state === 'verifying' || run?.alive === true} verify={canVerify(snapshot)} t={t} now={now} onPage={onPage} noOpen={outage !== undefined} />}
      </>}
    </div>}
  </section>
}

/** 那一条下面的提示：刚从备份恢复、哪份记录读不出来。没有就什么也不画。 */
export function ProjectNotices({ root, snapshot, bridge, t, now }: { root: string; snapshot: ProjectSnapshot; bridge: ProjectBridge; t: WorkbenchText; now: number }) {
  const { busy, error, act, clear } = useAct(t), [asking, setAsking] = useState<string>(), restored = snapshot.restored, seen = useAct(t)
  return <>
    {restored && <section className={css.card} data-tone="calm" aria-label={t('project.backup')}><h4>{t('project.restored.title', { time: near(stampText(restored.to, now, t)) })}</h4>
      {restored.gone.length + restored.extra.length === 0 ? <p>{t(snapshot.stage?.state === 'confirm' ? 'project.restored.same' : 'project.restored.samePlain')}</p> : <>
        {restored.gone.length > 0 && <p>{t('project.restored.gone', { titles: titles(restored.gone) })}</p>}
        {restored.extra.length > 0 && <p>{t('project.restored.extra', { titles: titles(restored.extra) })}</p>}
        <p>{t('project.restored.stay')}</p></>}
      <div className={css.acts}><button type="button" className={page.btn} disabled={seen.busy} onClick={() => seen.act(() => bridge.seenRestored(root))}>{t('project.restored.ok')}</button>{seen.error && <span className={css.alert} role="alert">{seen.error}</span>}</div></section>}
    {snapshot.broken.map(({ id, what, effect, back }) => <section key={id} className={css.card} data-tone="bad" data-broken={id} aria-label={t('project.broken.title', { what })}>
      <h4>{t('project.broken.title', { what })}</h4><p>{effect}{t('project.broken.keep')}</p>
      {!back ? <p>{t('project.broken.none')}</p> : asking === id
        ? <AskBox title={t('project.broken.askTitle', { time: near(stampText(back.at, now, t)), what })} body={t('project.broken.askBody')} yes={busy ? t('project.backup.restoring') : t('project.broken.yes')} no={t('project.no')} busy={busy} error={error} onYes={() => act(() => bridge.restore(back.id, id))} onNo={() => { clear(); setAsking(undefined) }} />
        : <div className={css.acts}><button type="button" className={page.btn} data-solid="" onClick={() => setAsking(id)}>{t('project.broken.get', { time: near(stampText(back.at, now, t)) })}</button></div>}
    </section>)}
  </>
}
/** 群登记在应用数据目录里的位置，和后台的坏记录编号是同一种写法。 */
const registryId = 'groups/groups.json'
/** 群登记坏了、哪个群都打不开时：能从哪天的备份取回。没有能用的备份就什么也不画，照上面写的自己找回来。 */
export function RegistryBack({ bridge, t, now }: { bridge: ProjectBridge; t: WorkbenchText; now: number }) {
  const { busy, error, act, clear } = useAct(t), [back, setBack] = useState<{ id: string; at: number }>(), [asking, setAsking] = useState(false), what = t('project.registry')
  useEffect(() => {
    let live = true
    void bridge.backups().then(got => { if (live && got) setBack(got.items.filter(item => !item.bad).toSorted((a, b) => b.at - a.at)[0]) }, () => {})
    return () => { live = false }
  }, [bridge])
  if (!back) return null
  const time = near(stampText(back.at, now, t))
  return <div style={asking ? { textAlign: 'start' } : undefined}>{asking ? <AskBox title={t('project.broken.askTitle', { time, what })} body={t('project.broken.askBody')} yes={busy ? t('project.backup.restoring') : t('project.broken.yes')} no={t('project.no')} busy={busy} error={error} onYes={() => act(() => bridge.restore(back.id, registryId))} onNo={() => { clear(); setAsking(false) }} />
    : <button type="button" className={page.btn} data-solid="" onClick={() => setAsking(true)}>{t('project.registry.get', { time })}</button>}</div>
}
export const titles = (list: readonly string[]) => list.map(title => `「${title}」`).join('')
