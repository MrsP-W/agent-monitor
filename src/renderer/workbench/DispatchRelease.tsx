import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { doubtful, liveSure, riskKinds, stepsFor, unagreed, type PatrolView, type ProjectBridge, type ProjectSnapshot, type ReleasePlan, type ReleaseRun, type ReleaseView, type RiskKind } from '../../shared/project.ts'
import { IconCheckOutlineMedium, IconChevronLeftOutlineMedium, IconCloseOutlineMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { stampText } from './DispatchPage.tsx'
import { CommandsCard } from './DispatchCheck.tsx'
import { AskBox, Fold, goWord, liveWord, near, sinceText, useAct, versionText } from './DispatchProject.tsx'
import { OpenSite, WatchRows } from './DispatchWatch.tsx'
import page from './DispatchPage.module.css'
import css from './DispatchProject.module.css'

/** 上线和退回：先看清单、逐项打勾，点了同意才动；之后看进行到哪、成没成。退回走同一套。 */

/** 上线比平时久多少才说一声。 */
const LONG_MS = 30 * 60_000

/** 占聊天位置的一页：页头、能滚的正文、下面的按钮。打开时焦点在返回上。 */
export function ProjectPage({ name, title, side, t, onBack, foot, children }: { name: string; title: string; side?: string | undefined; t: WorkbenchText; onBack: () => void; foot?: ReactNode; children: ReactNode }) {
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  return <section className={page.chat} data-page={name} aria-label={title}>
    <header className={page.cHead}><button ref={back} type="button" className={page.back} data-always="" aria-label={t('project.review.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{title}</h2>{side && <span className={page.cDir}>{side}</span>}</header>
    <div className={css.page}><div className={css.sheet}>{children}</div></div>
    {foot && <footer className={css.foot}>{foot}</footer>}
  </section>
}

/** 线上是哪一版：只说核实过的；最近一次没做完、没核实的，写上一次核实过的是哪版。各处都用这一句。 */
export function liveText(release: ReleaseView, go: string, live: string, now: number, t: WorkbenchText): string {
  if (!release.live) return t(doubtful(release) ? 'project.live.noneDoubt' : 'project.live.none', { go })
  return t(doubtful(release) ? 'project.live.doubt' : liveSure(release) ? 'project.live.now' : 'project.live.nowMaybe', { live, version: near(versionText(release.live.version, now, t)) })
}
/** 最近一次没成、不清楚，或上线了没核实到版本：再核对一次。正在跑的不用；核实步骤分不出是哪一版的，再核对也说明不了什么；没有点过头的核实步骤时，上线了的再点也只会请他自己看。 */
const canLook = (run: ReleaseRun | undefined, verify: boolean): run is ReleaseRun => run !== undefined && !run.alive && !run.blind && (run.state === 'failed' || run.state === 'unclear' || (verify && run.state === 'live' && run.proof === 'reachable'))

/** 有他点过头的核实步骤。 */
export const canVerify = (snapshot: ProjectSnapshot) => snapshot.commands?.items.some(item => item.kind === 'verify' && item.agreed) === true

/** 展开区里的上线、网址、巡检三行。 */
export function ReleaseRows({ root, release, patrol, bridge, go, busyRun, verify = false, t, now, onPage, noOpen }: { root: string; release: ReleaseView; patrol: PatrolView; bridge: ProjectBridge; go: string; busyRun: boolean; t: WorkbenchText; now: number; onPage: (page: 'release' | 'rollback' | 'live') => void
  /** 同一页上面已经有「打开网站」了。 */
  noOpen?: boolean
  /** 有他点过头的核实步骤。 */
  verify?: boolean }) {
  const { live, previous, pending, history, now: run } = release, { busy, error, act } = useAct(t)
  return <div className={css.rows}>
    <div className={css.line}><b>{go}</b>
      <div>{liveText(release, go, liveWord({ patrol }, t), now, t)}
        {!doubtful(release) && live && (pending > 0 || liveSure(release)) && <small>{pending > 0 ? t('project.live.pending', { n: pending, go }) : t('project.live.same')}</small>}
        {history.length > 0 && <Fold label={t('project.live.history', { go, n: history.length })}><ul className={css.points}>{history.map(({ id, kind, version, at, end }) => <li key={id}>{t(end === 'ok' ? `project.live.history.${kind}` : kind === 'release' ? 'project.live.history.tryRelease' : 'project.live.history.tryRollback', { go, version: near(versionText(version, now, t)) })} <small>{stampText(at, now, t)}{end !== 'ok' && ` · ${t(kind === 'rollback' && (end === 'kept' || end === 'bad') ? `project.live.end.${end}Back` : `project.live.end.${end}`)}`}</small></li>)}</ul></Fold>}</div>
      <div className={css.acts}>{canLook(run, verify) && <button type="button" className={page.btn} data-quiet="" disabled={busy} onClick={() => act(() => bridge.lookRelease(root, run.id))}>{t('project.live.look')}</button>}
        {(pending > 0 || !live) && <button type="button" className={page.btn} data-quiet="" disabled={busyRun} onClick={() => onPage('release')}>{t('project.live.seePlan', { go })}</button>}
        {/* 网站打不开时，「退回上一版」只在上面那段里留一个。 */}
        {previous !== undefined && !patrol.outage && <button type="button" className={page.btn} data-quiet="" disabled={busyRun} onClick={() => onPage('rollback')}>{t('project.down.back')}</button>}</div></div>
    {error && <p className={css.alert} role="alert">{error}</p>}
    <WatchRows root={root} patrol={patrol} bridge={bridge} t={t} now={now} {...(noOpen && { noOpen })} />
  </div>
}

/** 存密码和设置的文件，名字看不懂，前面写明是什么。 */
const carryName = (name: string, t: WorkbenchText) => /(?:^|\/)\.env(?:\.|$)/u.test(name) ? t('project.plan.carryEnv', { name }) : name

export interface ReleasePlanProps {
  root: string; kind: 'release' | 'rollback'; snapshot: ProjectSnapshot; bridge: ProjectBridge; t: WorkbenchText; now: number; onBack: () => void
  /** 点了同意，去看进行到哪。 */
  onLive: () => void
  /** 让总负责把没说明的几样说清楚、把没通过的检查修好：带进说话框，由他自己发。 */
  onQuote: (text: string) => void
  /** 步骤已经不是最新的：重新读一遍项目状态。 */
  onRefresh?: (() => void) | undefined
}
/** 上线或退回前的清单。先写清楚换什么、什么退不回来，勾选放在最后。勾和同意只对这一份有效：内容变了就换成新的、重新勾。 */
export function ReleasePlanPage({ root, kind, snapshot, bridge, t, now, onBack, onLive, onQuote, onRefresh }: ReleasePlanProps) {
  const [plan, setPlan] = useState<ReleasePlan | null | 'lost'>(), [ticked, setTicked] = useState<ReadonlySet<RiskKind>>(new Set()), [moved, setMoved] = useState<'fresh' | 'late'>()
  const { busy, error, act } = useAct(t), seen = useRef<{ digest: string; waiting: boolean }>(undefined), top = useRef<HTMLParagraphElement>(null), turn = useRef(0)
  const load = useCallback(({ late = false, again = false } = {}) => { const mine = ++turn.current; void bridge.plan(root, kind, again).catch(() => 'lost' as const).then(got => {
    const next = got === 'lost' ? null : got
    if (mine !== turn.current && !late) return
    // 看着的时候内容变了：勾全部作废。还没查完时不能勾，查出结果不算变。
    if (late || (next && seen.current !== undefined && next.digest !== seen.current.digest)) { setTicked(new Set()); if (late || !seen.current?.waiting) setMoved(late ? 'late' : old => old ?? 'fresh') }
    // 没读成的那次不算看过：还拿上一次看到的来比，不然换了内容旧的勾还算数。
    if (next) seen.current = { digest: next.digest, waiting: next.check?.state === 'running' || next.check?.state === 'unseen' }
    setPlan(got)
  }) }, [bridge, root, kind])
  useEffect(() => { load({ again: true }); return bridge.onChange(() => load()) }, [bridge, load])
  useEffect(() => { if (moved) top.current?.focus() }, [moved])
  const go = kind === 'rollback' ? t('project.rollback') : goWord(snapshot, t), title = t('project.plan.title', { go }), { commands } = snapshot
  if (!plan || plan === 'lost') return <ProjectPage name={kind} title={title} t={t} onBack={onBack}><p className={css.why}>{t(plan === undefined ? 'project.plan.loading' : plan === null && kind === 'rollback' && snapshot.release && snapshot.release.previous === undefined ? 'project.live.noBack' : 'project.plan.gone', { go })}</p>{plan !== undefined && <div className={css.acts}><button type="button" className={page.btn} onClick={() => load()}>{t('project.review.retry')}</button></div>}</ProjectPage>
  const left = riskKinds.length - ticked.size, unseen = unagreed(commands, stepsFor[kind]), unsaid = riskKinds.filter(risk => plan.risks[risk] === undefined)
  const check = kind === 'release' ? plan.check : undefined, checked = check === undefined || check.state === 'passed'
  // 检查、步骤、怎么退、花不花钱都写在步骤文件里：写坏了、读不出来的不画成从没写过，只在最下面说哪里不能用。
  const torn = kind === 'release' && check === undefined
  const stopped = plan.blocked ?? (unseen ? t('project.plan.stepsFirst', { go }) : !checked ? t(`project.plan.check.${check.state}`, { go, time: '' }) : undefined)
  const version = versionText(plan.version, now, t), from = plan.from === undefined ? '' : versionText(plan.from, now, t), deliver = snapshot.patrol?.site === undefined
  const foot = <><button type="button" className={page.btn} data-solid="" data-agree="" disabled={busy || stopped !== undefined || left > 0} onClick={() => act(() => bridge.release(root, plan.digest, [...ticked]), onLive, () => load({ late: true }))}>{t('project.plan.go', { go })}</button>
    <button type="button" className={page.btn} onClick={onBack}>{t('project.no')}</button>
    <p role="status" data-wait={stopped !== undefined || left > 0 ? '' : undefined} className={error ? css.bad : undefined}>{error ?? stopped ?? (left > 0 ? t('project.plan.todo', { n: left }) : t('project.plan.once'))}</p></>
  return <ProjectPage name={kind} title={title} t={t} onBack={onBack} foot={foot}>
    {moved && <p ref={top} tabIndex={-1} className={css.card} role="alert">{t(`project.plan.moved.${moved}`)}</p>}
    {plan.undone !== undefined && kind === 'release' && <p className={css.card} data-tone="plain" data-undone="">{t('project.plan.undone', { time: near(stampText(plan.undone, now, t)) })}</p>}
    <section className={css.sec}><h3>{t('project.plan.what', { go })}</h3><p>{kind === 'rollback' ? t(plan.half ? 'project.plan.backHalf' : 'project.plan.back', { version: near(version), from: near(from) }) : t(`project.plan.${plan.from === undefined ? 'first' : 'swap'}${plan.adrift ? 'Lost' : ''}${deliver ? 'Deliver' : ''}`, { version: near(version), from: near(from), go, live: liveWord(snapshot, t) })}</p>
      {plan.adrift && kind === 'rollback' && <p className={css.warn}>{t(deliver ? 'project.plan.backLostDeliver' : 'project.plan.backLost')}</p>}
      {!deliver && <p data-site="">{t('project.plan.site', { site: plan.site ?? '' })}</p>}
      {plan.stage && kind === 'release' && <p className={css.warn} data-stage="">{t(plan.stage.unmet > 0 ? 'project.plan.stageUnmet' : 'project.plan.stage', { n: plan.stage.step + 1, unmet: plan.stage.unmet })}</p>}
      <ul className={css.points}>{plan.changes.map(text => <li key={text}>{text}</li>)}</ul>
      {plan.tell && <p className={css.dim}>{plan.tell}</p>}
      {plan.files.length > 0 && <Fold label={t('project.plan.files', { n: plan.files.length })}><ul className={css.points}>{plan.files.map(file => <li key={file.path}>{file.path} <small>{t(`project.plan.file.${file.kind}`)}</small></li>)}</ul></Fold>}</section>
    <section className={css.sec} data-cannot=""><h3>{t('project.plan.cannot')}</h3><ul className={css.points}><li>{t('project.plan.cannot.fixed')}</li>{plan.cannot.map(text => <li key={text}>{text}</li>)}</ul></section>
    {kind === 'release' && !torn && <section className={css.sec}><h3>{t('project.plan.undo')}</h3><p>{t(plan.adrift && plan.back === 'none' ? 'project.live.noBack' : `project.plan.undo.${plan.back}`)}</p></section>}
    {kind === 'release' && <section className={css.sec}><h3>{t('project.plan.left')}</h3>{plan.left.files.length + plan.left.things.length === 0 ? <p>{t('project.plan.leftNone')}</p>
      : <ul className={css.points}>{plan.left.things.map(thing => <li key={thing}>{t('project.plan.leftThing', { title: thing })}</li>)}{/* 另一个仓库的内容自己带着说明，它不是改了没提交。 */}{plan.left.files.map(file => <li key={file}>{file.endsWith('（另一个仓库的内容，步骤里取了才会带上）') ? file : t('project.plan.leftFile', { file })}</li>)}</ul>}<p className={css.dim}>{t('project.plan.leftDeps')}</p></section>}
    {plan.carry.length > 0 && <section className={css.sec}><h3>{t('project.plan.carry')}</h3><ul className={css.points}>{plan.carry.map(({ name, changed }) => <li key={name}>{carryName(name, t)} <small>{t(changed ? 'project.plan.carryChanged' : 'project.plan.carrySame')}</small></li>)}</ul><p className={css.dim}>{t('project.plan.carryNote')}</p></section>}
    {check && <section className={css.sec}><h3>{t('project.plan.check')}</h3><p className={css.acts} role="status">{check.state === 'passed' ? <IconCheckOutlineMedium size={12} /> : check.state === 'failed' || check.state === 'unrun' || check.state === 'none' ? <IconCloseOutlineMedium size={12} /> : null}<span>{t(`project.plan.check.${check.state}`, { go, time: check.at === undefined ? '' : stampText(check.at, now, t) })}</span></p>{check.tail && <pre className={css.raw} tabIndex={0}>{check.tail}</pre>}
      {(check.state === 'failed' || check.state === 'unrun') && <div className={css.acts}><button type="button" className={page.btn} onClick={() => onQuote(t(`project.plan.fix.${check.state as 'failed' | 'unrun'}`, { go }) + (check.tail ? t('project.plan.fix.tail', { tail: check.tail }) : ''))}>{t('project.check.fix')}</button></div>}</section>}
    {unseen && commands ? <CommandsCard root={root} commands={commands} kinds={stepsFor[kind]} go={goWord(snapshot, t)} bridge={bridge} t={t} onStale={() => { onRefresh?.(); load(); return true }} />
      : !torn && <section className={css.sec}><h3>{t('project.plan.steps')}</h3><ul className={css.commands}>{plan.steps.map(({ say, run }) => <li key={say}><p>{say}</p><Fold label={t('project.commands.raw')}><pre className={css.raw} tabIndex={0}>{run}</pre></Fold></li>)}</ul></section>}
    {plan.to && <section className={css.sec} data-to=""><p>{t('project.plan.to', { to: plan.to.join('、') })}</p></section>}
    {!torn && <section className={css.sec} data-risks=""><h3>{t('project.plan.risks')}</h3><p className={css.dim}>{t('project.plan.risksNote')}</p>
      <ul className={css.risks}>{riskKinds.map(risk => { const said = plan.risks[risk]; return <li key={risk}><label className={css.risk}><input type="checkbox" data-risk={risk} checked={ticked.has(risk)} disabled={busy || stopped !== undefined} onChange={event => { const next = new Set(ticked); if (event.target.checked) next.add(risk); else next.delete(risk); setTicked(next) }} />
        <b>{t(`project.risk.${risk}`)}</b><span data-unsaid={said === undefined ? '' : undefined}>{said ?? <>{t('project.risk.unsaid')}<small>{t('project.risk.unsaidNote')}</small></>}</span></label></li> })}</ul>
      {unsaid.length > 0 && <div className={css.acts}><button type="button" className={page.btn} onClick={() => onQuote(t('project.risk.askText', { go, names: unsaid.map(risk => t(`project.risk.${risk}`)).join('、') }))}>{t('project.risk.ask')}</button></div>}</section>}
  </ProjectPage>
}

/** 上线记录是单独从备份取回来的，线上是哪一版要他说：不清楚的那次总有核实过的能退，只有这种不给退回。 */
const adrift = ({ now, live, previous }: ReleaseView) => now?.state === 'unclear' && live !== undefined && previous === undefined
/** 取回来以后还没说是哪一版，再上的一次又一行都没跑：只有这种没成功的，有核实过的却没有能退的。 */
const covered = ({ now, live, previous }: ReleaseView) => now?.state === 'failed' && !now.still && live !== undefined && previous === undefined
/** 这一次换下来的那版；和它是同一版的，分不出是哪一次，不问。 */
function replaced({ now, history }: ReleaseView) {
  const one = history.slice(history.findIndex(item => item.id === now?.id) + 1).find(item => item.end === 'ok')
  return one?.version === now?.version ? undefined : one?.version
}
export interface ReleaseLiveProps {
  root: string; snapshot: ProjectSnapshot; bridge: ProjectBridge; t: WorkbenchText; now: number; onBack: () => void; onPage: (page: 'release' | 'rollback') => void
  /** 让它查：只看不改，带进说话框，由他自己发。 */
  onQuote: (text: string) => void
  /** 上线记录没读出来时，再读一遍。 */
  onRefresh?: (() => void) | undefined
}
/** 上线或退回进行到哪、成没成。只有核实过、或他看过说是，才写成了；没成、不清楚都给退路。 */
export function ReleaseLivePage({ root, snapshot, bridge, t, now, onBack, onPage, onQuote, onRefresh }: ReleaseLiveProps) {
  const { busy, error, act } = useAct(t), [asking, setAsking] = useState(false), release = snapshot.release, run = release?.now, doing = run?.doing
  const word = goWord(snapshot, t), live = liveWord(snapshot, t), back = run?.kind === 'rollback', go = back ? t('project.rollback') : word, title = t('project.live.title', { go })
  // 换到下一步、停下来了：刚才问的那句就不对了。
  useEffect(() => setAsking(false), [doing])
  const patrol = snapshot.patrol, state = run?.state, site = patrol?.site, unsure = state === 'live' && run?.proof === 'reachable'
  const stuck = state === 'failed' || state === 'unclear', askHim = !run?.alive && (unsure || state === 'unclear' || (state === 'failed' && run?.blind === true)), deliver = site === undefined, lost = release !== undefined && adrift(release), prior = lost ? replaced(release) : undefined
  const isThis = (version: number) => t('project.live.isThis', { version: near(versionText(version, now, t)) })
  // 为什么要他自己看。写了还没点同意的一次都没跑过，不能说它分不出；同意要在清单里点。旧的一份点过头、跑过的，分不出说的就是它。
  const step = snapshot.commands?.items.find(item => item.kind === 'verify'), see = !stuck ? t('project.live.seePlan', { go: word }) : t(back ? 'project.down.back' : 'project.live.replan')
  const why = !step ? 'maybeNote' : run?.blind && (step.agreed || step.was !== undefined) ? 'maybeBlind' : canVerify(snapshot) ? 'maybeLook' : 'maybeUnseen'
  const seeSite = !deliver && (stuck || state === 'live' || state === 'kept')
  const stop = doing === 'verify' ? { label: t('project.live.stopVerify'), title: t('project.live.stopVerifyTitle'), body: t(back ? 'project.live.stopVerifyBodyBack' : 'project.live.stopVerifyBody', { go }) }
    : doing === 'look' ? { label: t('project.live.stopLook'), title: t('project.live.stopLookTitle'), body: t('project.live.stopLookBody') }
    : { label: t('project.live.stop'), title: t('project.live.stopTitle', { go }), body: t(deliver ? 'project.live.stopBodyDeliver' : 'project.live.stopBody') }
  const mark = (as: 'live' | 'unchanged' | 'bad') => act(() => bridge.markRelease(root, run!.id, as))
  return <ProjectPage name="live" title={title} t={t} onBack={onBack}>
    {!release ? <><p className={css.why}>{t('project.live.gone', { go })}</p>{onRefresh && <div className={css.acts}><button type="button" className={page.btn} onClick={onRefresh}>{t('project.review.retry')}</button></div>}</> : !run ? <p className={css.why}>{liveText(release, go, live, now, t)}</p> : <>
      <section className={css.sec} role="status"><LiveText run={run} release={release} go={go} live={live} deliver={deliver} byEye={t(`project.live.${why}${deliver ? 'Deliver' : ''}`, { live, see })} t={t} now={now} /></section>
      {(seeSite || askHim) && <section className={css.sec} data-look-site="">{seeSite && <div className={css.acts}><span className={css.site}>{site}</span><OpenSite root={root} bridge={bridge} t={t} /></div>}
        {run.tell && (stuck || unsure) && <p>{run.tell}</p>}
        {askHim && <div className={css.acts} role="group" aria-label={t('project.live.which')}>
          <button type="button" className={page.btn} disabled={busy} onClick={() => mark('live')}>{lost ? isThis(run.version) : t(back ? 'project.live.isBack' : deliver ? 'project.live.isNewDeliver' : 'project.live.isNew')}</button>
          {(!lost || prior !== undefined) && <button type="button" className={page.btn} disabled={busy} onClick={() => mark('unchanged')}>{prior !== undefined ? isThis(prior) : t(back ? 'project.live.notBack' : 'project.live.isOld')}</button>}
          {!lost && <button type="button" className={page.btn} disabled={busy} onClick={() => mark('bad')}>{t(deliver ? 'project.live.isBadDeliver' : 'project.live.isBad')}</button>}</div>}</section>}
      {doing && (asking ? <AskBox plain={doing !== 'run'} title={stop.title} body={stop.body} yes={stop.label} no={t('project.live.stopNo')} busy={busy} error={error} onYes={() => act(() => bridge.stopRelease(root), () => setAsking(false))} onNo={() => setAsking(false)} />
        : <div className={css.acts}><button type="button" className={page.btn} onClick={() => setAsking(true)}>{stop.label}</button></div>)}
      {stuck && !run.alive && <div className={css.acts} data-ways="">
        {release.previous !== undefined && <button type="button" className={page.btn} onClick={() => onPage('rollback')}>{t('project.down.back')}</button>}
        <button type="button" className={page.btn} onClick={() => onQuote(t(lost ? 'project.live.fixLost' : run.cause === 'bad' ? deliver ? 'project.live.fixBadDeliver' : 'project.live.fixBad' : missing(run) ? 'project.live.fixMiss' : state === 'unclear' ? 'project.live.fixUnclear' : 'project.live.fixText', { go: lost ? word : go, live, tail: run.tail ?? '', miss: missText(run, t) }))}>{t('project.live.fix')}</button>
        {(run.kind === 'release' || lost) && <button type="button" className={page.btn} onClick={() => onPage('release')}>{t('project.live.replan')}</button>}
        {!run.blind && <button type="button" className={page.btn} disabled={busy} onClick={() => act(() => bridge.lookRelease(root, run.id))}>{t('project.live.look')}</button>}</div>}
      {stuck && !run.alive && !lost && release.previous === undefined && <p className={css.dim}>{t(covered(release) ? 'project.live.noBackLost' : 'project.live.noBack', { live })}</p>}
      {error && !asking && <p className={css.alert} role="alert">{error}</p>}
      {(state === 'live' || state === 'kept') && patrol && <ReleaseRows root={root} release={release} patrol={patrol} bridge={bridge} go={word} busyRun={run.alive === true || doing !== undefined} verify={canVerify(snapshot)} t={t} now={now} onPage={to => { if (to !== 'live') onPage(to) }} noOpen />}
    </>}
  </ProjectPage>
}
/** 他自己停下的，没推上去不用再解释。 */
const missing = (run: ReleaseRun) => run.cause === undefined && !run.alive && run.miss !== undefined
/** 步骤跑完以后核对出来哪里不对。 */
function missText({ miss }: ReleaseRun, t: WorkbenchText) {
  if (!miss) return ''
  const { kind, branches = [], files = [], more } = miss
  return t((kind === 'still' || kind === 'unsent') && !branches.length ? `project.live.miss.${kind}Any` : `project.live.miss.${kind}`, { branches: branches.join('、') })
    + (files.length ? t(more ? 'project.live.miss.filesMore' : 'project.live.miss.files', { files: files.join('、'), n: more ?? 0 }) : '')
}
/** 现在怎样，和重开以后那条命令是不是还在跑：不管写的是哪种结果，还在跑就要说清楚。 */
function LiveText(props: LiveTextProps) {
  const { run, go, t } = props
  return <><LiveState {...props} />{run.alive && <p>{t(run.doing === 'verify' || run.doing === 'look' ? 'project.live.aliveLook' : 'project.live.alive', { go })}</p>}</>
}
interface LiveTextProps { run: ReleaseRun; release: ReleaseView; go: string; /** 现在这一版在哪，同 liveWord。 */ live: string; /** 没填网址：不提网站。 */ deliver: boolean; /** 为什么要他自己看。 */ byEye: string; t: WorkbenchText; now: number }
function LiveState({ run, release, go, live, deliver, byEye, t, now }: LiveTextProps) {
  const version = near(versionText(run.version, now, t)), spent = Math.max(0, now - run.startedAt), back = run.kind === 'rollback'
  if (run.state === 'running') return <><p className={css.lead}>{t('project.live.running', { go, version: versionText(run.version, now, t) })}</p><p>{sinceText(spent, t)}</p><p className={css.dim}>{t(spent > LONG_MS ? 'project.live.long' : 'project.live.close')}</p></>
  if (run.state === 'verifying') return <p className={css.lead}>{t(run.doing === 'look' ? 'project.live.looking' : 'project.live.verifying', { live, version })}</p>
  if (run.state === 'live') return <><p className={css.lead}>{t(run.proof !== 'reachable' ? 'project.live.ok' : deliver ? 'project.live.maybeDeliver' : 'project.live.maybe', { live, version })}</p><p>{run.proof === 'reachable' ? byEye : t(run.proof === 'seen' ? 'project.live.okSeen' : 'project.live.okAt', { time: stampText(run.endedAt ?? run.startedAt, now, t) })}</p></>
  if (run.state === 'kept') return <p className={css.lead}>{t(release.live ? back ? 'project.live.keptBack' : 'project.live.kept' : 'project.live.keptNone', { live, version: near(versionText(release.live?.version ?? 0, now, t)) })}</p>
  if (run.state === 'failed') return <><p className={css.lead}>{t(run.cause === 'stopped' ? 'project.live.stopped' : run.cause === 'bad' ? deliver ? 'project.live.badDeliver' : 'project.live.bad' : 'project.live.failed', { go })}</p>{run.cause === 'bad' && run.proof === 'version' && <p>{t('project.live.badSame', { live })}</p>}{missing(run) && <p>{missText(run, t)}{t('project.live.miss.again', { go })}</p>}{!deliver && run.reachable !== undefined && <p>{t(run.reachable ? 'project.live.reachable' : 'project.live.unreachable')}</p>}<p>{liveText(release, go, live, now, t)}</p>{run.blind && !run.alive && <p>{byEye}</p>}
    {run.tail && <><p className={css.dim}>{t('project.live.tail')}</p><pre className={css.raw} tabIndex={0}>{run.tail}</pre></>}</>
  if (adrift(release)) return <><p className={css.lead}>{t('project.live.lost', { live })}</p>{!run.alive && <p>{t(deliver ? 'project.live.lostNoteDeliver' : 'project.live.lostNote')}</p>}<p>{liveText(release, go, live, now, t)}</p></>
  if (missing(run)) return <><p className={css.lead}>{t('project.live.unclearMiss', { go })}</p><p>{missText(run, t)}{t('project.live.miss.look', { live })}</p><p>{liveText(release, go, live, now, t)}</p></>
  return <><p className={css.lead}>{t('project.live.unclear', { go })}</p>{!run.alive && <p>{run.blind ? byEye : t(deliver ? 'project.live.unclearNoteDeliver' : 'project.live.unclearNote', { go })}</p>}<p>{liveText(release, go, live, now, t)}</p></>
}
