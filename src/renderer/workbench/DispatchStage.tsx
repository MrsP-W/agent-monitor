import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { acceptOrder, type Criterion } from '../../shared/acceptance.ts'
import type { CommitteeCase } from '../../shared/committee.ts'
import { liveSure, needsLook, type Filled, type LookAt, type ProjectBridge, type ProjectSnapshot, type StageReview, type Took } from '../../shared/project.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { AcceptanceSum, ProofView, StateMark } from './DispatchAcceptance.tsx'
import { goWord, liveWord, titles, useAct } from './DispatchProject.tsx'
import { liveText, ProjectPage } from './DispatchRelease.tsx'
import { OpenSite } from './DispatchWatch.tsx'
import page from './DispatchPage.module.css'
import accept from './DispatchAcceptance.module.css'
import css from './DispatchProject.module.css'

/** 看结果和总验收：没做到、没法核对的，每条都要他点一下才能通过，没有一次全带过的按钮。 */

export interface StagePageProps {
  root: string; item: CommitteeCase; snapshot: ProjectSnapshot; bridge: ProjectBridge; t: WorkbenchText; now: number
  loadImage: (image: string) => Promise<string | null>
  onBack: () => void
  onChanges?: (() => void) | undefined
  onPreview?: (() => void) | undefined
  /** 去合回那件：打开它的「看改动」。 */
  onThing?: ((key: string) => void) | undefined
  /** 把没做到的带进说话框，说给这一阶段那件事，由他自己发。 */
  onQuote: (filled: Filled) => void
  /** 通过了：回群里，写一句。 */
  onPassed: (says: string) => void
}
export function StagePage({ root, item, snapshot, bridge, t, now, loadImage, onBack, onChanges, onPreview, onThing, onQuote, onPassed }: StagePageProps) {
  const [review, setReview] = useState<StageReview | null>(), [away, setAway] = useState(false), [moved, setMoved] = useState<'fresh' | 'late'>()
  const { busy, error, act } = useAct(t), top = useRef<HTMLParagraphElement>(null), digest = useRef<string>(undefined), list = useRef<HTMLUListElement>(null), turn = useRef(0), closing = useRef(false)
  const load = useCallback(() => { const mine = ++turn.current; void bridge.review(root).catch(() => null).then(got => {
    if (mine !== turn.current || closing.current) return
    const next = got === 'away' ? null : got
    // 看着的时候内容变了：换成新的，点过的由后台按新的一份给。
    if (next && !next.stale && digest.current !== undefined && next.digest !== digest.current) setMoved(old => old ?? 'fresh')
    // 没读成的那次不算看过，还拿上一次看到的来比。
    if (next) digest.current = next.stale ? undefined : next.digest
    setReview(next)
    setAway(got === 'away')
  }) }, [bridge, root])
  useEffect(() => { load(); return bridge.onChange(load) }, [bridge, load])
  useEffect(() => { if (moved) top.current?.focus() }, [moved])
  // 刚核对完：换成新的一份再让他点，手上这份已经不算数。
  const checking = snapshot.stage?.state === 'checking', was = useRef(checking)
  useEffect(() => { if (was.current && !checking) { digest.current = undefined; setMoved(undefined); setReview(undefined); load() } was.current = checking }, [checking, load])
  const total = item.proposal!.milestones.length, final = review?.kind === 'final'
  const title = t(final || snapshot.stage?.state === 'final' ? 'project.review.final' : 'project.review.title')
  if (!review) return <ProjectPage name="stage" title={title} t={t} onBack={onBack}><p className={css.why}>{t(review === undefined ? 'project.review.loading' : away ? 'project.away' : 'project.review.gone')}</p>{review === null && <div className={css.acts}><button type="button" className={page.btn} onClick={load}>{t('project.review.retry')}</button></div>}</ProjectPage>

  const step = item.proposal!.milestones[review.step], stale = review.stale
  const left = review.acceptance.items.filter(one => needsLook(review, one.id) && review.took[one.id] === undefined)
  const stop = checking ? t('project.head.checking') : stale ? t(stale === 'changed' ? 'project.head.changed' : 'project.head.unchecked') : review.blocked ?? (left.length > 0 ? t('project.review.todo', { n: left.length }) : undefined)
  const take = (line: string, took: Took) => act(() => bridge.reviewLine(root, review.digest, line, took), () => { setReview(now => now && { ...now, took: { ...now.took, [line]: took } })
    // 点完去下一条还没点的；都点完了去「通过」。
    const next = acceptOrder(review.acceptance.items).find(one => one.id !== line && needsLook(review, one.id) && review.took[one.id] === undefined)
    setTimeout(() => (next ? [...list.current?.querySelectorAll<HTMLElement>('[data-id]') ?? []].find(node => node.dataset.id === next.id)?.querySelector('button[data-took]') as HTMLElement | null | undefined : list.current?.closest('[data-page]')?.querySelector<HTMLElement>('[data-pass]'))?.focus()) }, () => { setMoved('late'); load() })
  const pass = () => act(async () => { closing.current = true; const done = await (final ? bridge.close(root, review.digest) : bridge.pass(root, review.digest)).catch(() => false as const); if (done === false || done.state !== 'ok') closing.current = false; return done },
    () => onPassed(t(final ? 'project.review.closed' : 'project.review.passed', { n: review.step + 1 })), () => { setMoved('late'); load() })
  const again = () => {
    const bad = review.acceptance.items.filter(one => review.took[one.id] !== 'seen' && one.state !== 'met').map(one => `· ${one.text}${'why' in one && one.why ? `（${one.why}）` : ''}`)
    onQuote({ step: snapshot.stage?.step ?? review.step, text: bad.length ? t(final ? 'project.review.quoteFinal' : 'project.review.quote', { n: review.step + 1, lines: bad.join('\n') }) : t('project.review.quotePlain', { title: final ? t('project.review.final') : step?.title ?? '' }) })
  }
  const go = goWord(snapshot, t), live = liveWord(snapshot, t)
  const foot = <>{stale && !checking ? <button type="button" className={page.btn} data-solid="" data-pass="" disabled={busy} onClick={() => act(() => bridge.recheck(root))}>{t('project.review.recheck')}</button>
    : <button type="button" className={page.btn} data-solid="" data-pass="" disabled={busy || stop !== undefined} onClick={pass}>{final ? t('project.review.close') : review.step + 1 >= total ? t('project.review.passLast') : t('project.review.pass', { n: review.step + 2 })}</button>}
    <button type="button" className={page.btn} disabled={busy} onClick={again}>{t('project.review.again')}</button>
    <p role="status" data-wait={stop ? '' : undefined} className={error ? css.bad : undefined}>{error ?? stop}</p>
    {review.checkFailed && !stale && !checking && <p className={css.bad}>{t('project.review.checkFailed', { go })}</p>}</>
  const { release, patrol } = snapshot, site = patrol?.site
  /** 要他看的那条，直接去看的地方。 */
  const lookAt = (line: string, at: LookAt | undefined) => {
    if (!at) return undefined
    if (at.kind === 'merge') return onThing && <button type="button" className={page.btn} data-look="merge" onClick={() => onThing(at.key)}>{t('project.review.goMerge', { title: at.title })}</button>
    if (at.kind === 'file') return <button type="button" className={page.btn} data-look="file" disabled={busy} onClick={() => act(() => bridge.openLook(root, line))}>{t('project.review.goFile', { name: at.name })}</button>
    if (at.kind === 'preview') return onPreview && <button type="button" className={page.btn} data-look="preview" onClick={onPreview}>{t('project.review.goPreview')}</button>
    return site !== undefined && <OpenSite root={root} bridge={bridge} t={t} />
  }
  return <ProjectPage name="stage" title={title} side={final ? item.proposal!.title : step && t('project.review.step', { n: review.step + 1, title: step.title })} t={t} onBack={onBack} foot={foot}>
    {moved && <p ref={top} tabIndex={-1} className={css.card} role="alert">{t(`project.review.moved.${moved}`)}</p>}
    {!checking && stale && <p className={css.card}>{stale === 'changed' ? t('project.review.changed') : t('project.review.unchecked', { why: snapshot.stage?.why ?? '' })}</p>}
    <section className={css.sec}><h3>{t('project.review.summary')}</h3><p>{review.summary}</p>
      <div className={css.acts}>{onPreview && <button type="button" className={page.btn} onClick={onPreview}>{t('dispatch.preview')}</button>}{onChanges && <button type="button" className={page.btn} onClick={onChanges}>{t('dispatch.changes')}</button>}</div>
      {onPreview && <p className={css.dim}>{t('project.review.here', { live })}</p>}</section>
    {release && (final || release.live || site !== undefined) && <section className={css.sec} data-live=""><h3>{t('project.review.live', { live })}</h3><p>{liveText(release, go, live, now, t)}{release.live && (release.pending > 0 ? t('project.review.livePending', { n: release.pending, go }) : liveSure(release) && t('project.review.liveSame'))}{!release.live && final && t('project.review.liveNone', { go })}</p>
      {site !== undefined && release.live && <div className={css.acts}><span className={css.site}>{site}</span><OpenSite root={root} bridge={bridge} t={t} /></div>}</section>}
    <section className={`${accept.vars} ${accept.accept} ${css.lines}`} data-old={stale || checking ? '' : undefined} aria-label={t('project.review.lines')}>
      <div className={accept.head}><h4>{t(final ? 'project.review.linesFinal' : 'project.review.lines')}</h4><AcceptanceSum acceptance={review.acceptance} t={t} bare /></div>
      {review.partial && <p className={css.dim}>{t('project.review.partial')}</p>}
      <ul ref={list} className={accept.list}>{acceptOrder(review.acceptance.items).map(one => <Line key={one.id} line={one} took={review.took[one.id]} ask={!stale && !checking && needsLook(review, one.id)} busy={busy} t={t} loadImage={loadImage} onTake={took => take(one.id, took)}>{!stale && !checking && lookAt(one.id, review.looks?.[one.id])}</Line>)}</ul></section>
    {final && review.noted && review.noted.length > 0 && <section className={css.sec}><h3>{t('project.review.noted.title')}</h3><ul className={css.points}>{review.noted.map(one => <li key={one.text}>{t('project.review.noted.line', { n: one.step + 1, text: one.text })}</li>)}</ul></section>}
    {review.things.length + review.loose > 0 && <section className={css.sec}><h3>{t('project.review.left')}</h3><ul className={css.points}>{review.things.length > 0 && <li>{t('project.review.things', { titles: titles(review.things) })}</li>}{review.loose > 0 && <li>{t('project.review.loose', { n: review.loose })}</li>}</ul><p className={css.dim}>{t('project.review.leftNote')}</p></section>}
  </ProjectPage>
}

/** 一条标准：结论、差在哪、凭什么；要他看的在下面点一个。 */
function Line({ line, took, ask, busy, t, loadImage, onTake, children }: { /** 直接去看的按钮。 */ children?: ReactNode; line: Criterion; took: Took | undefined; ask: boolean; busy: boolean; t: WorkbenchText; loadImage: StagePageProps['loadImage']; onTake: (took: Took) => void }) {
  return <li className={accept.item} data-id={line.id} data-s={took === undefined ? line.state : 'took'} tabIndex={-1}><StateMark state={line.state} t={t} />
    <div className={accept.main}><p className={accept.text}>{line.text}</p>
      {(line.state === 'unmet' || line.state === 'unsure') && <p className={accept.why}>{line.why}</p>}
      {(line.state === 'met' || line.state === 'unmet') && line.proof.map((proof, index) => <ProofView key={index} proof={proof} t={t} loadImage={loadImage} />)}
      {children && <div className={css.acts}>{children}</div>}
      {ask && <div className={accept.acts} role="group" aria-label={line.text}>
        <button type="button" className={accept.btn} data-took="seen" data-solid={took === 'seen' ? '' : undefined} aria-pressed={took === 'seen'} disabled={busy} onClick={() => onTake('seen')}>{t('project.review.seen')}</button>
        <button type="button" className={accept.btn} data-took="noted" data-solid={took === 'noted' ? '' : undefined} aria-pressed={took === 'noted'} disabled={busy} onClick={() => onTake('noted')}>{t('project.review.noted')}</button></div>}
      {ask && took && <p className={css.took}>{t(took === 'seen' ? 'project.review.tookSeen' : 'project.review.tookNoted')}</p>}</div></li>
}
