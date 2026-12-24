import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { siteProblem, type PatrolView, type ProjectBridge, type SiteProblem } from '../../shared/project.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { stampText } from './DispatchPage.tsx'
import { near, useAct } from './DispatchProject.tsx'
import { isEscape } from './monitor/keys.ts'
import page from './DispatchPage.module.css'
import css from './DispatchProject.module.css'

/** 「打开网站」：用系统浏览器打开他自己填的那个网址。凡是请他看一眼网站的地方都用它。 */
export function OpenSite({ root, bridge, t, quiet }: { root: string; bridge: ProjectBridge; t: WorkbenchText; quiet?: boolean }) {
  const { busy, error, act } = useAct(t)
  return <><button type="button" className={page.btn} data-open-site="" data-quiet={quiet ? '' : undefined} disabled={busy} onClick={() => act(() => bridge.openSite(root))}>{t('project.site.open')}</button>
    {error && <span className={css.alert} role="alert">{error}</span>}</>
}

/** 网址和巡检两行。网址只能由他自己填；巡检默认关，填了网址才有。 */
export function WatchRows({ root, patrol, bridge, t, now, noOpen }: { root: string; patrol: PatrolView; bridge: ProjectBridge; t: WorkbenchText; now: number
  /** 同一页上面已经有「打开网站」了。 */
  noOpen?: boolean }) {
  const { site, on, asked, last, gaps, outage } = patrol, { busy, error, act, clear } = useAct(t)
  const [draft, setDraft] = useState<string>(), [problem, setProblem] = useState<SiteProblem>(), field = useId(), edit = useRef<HTMLButtonElement>(null), address = useRef<HTMLInputElement>(null), editing = draft !== undefined
  useEffect(() => { if (editing) address.current?.focus() }, [editing])
  const done = () => { setDraft(undefined); setProblem(undefined); clear(); setTimeout(() => edit.current?.focus({ preventScroll: true })) }
  /** 填过的网址删空了再存，就是清掉。 */
  const clearing = site !== undefined && draft?.trim() === ''
  const save = (event: FormEvent) => {
    event.preventDefault()
    const wrong = clearing ? undefined : siteProblem(draft ?? '')
    setProblem(wrong)
    if (!wrong) act(() => bridge.setSite(root, draft!.trim(), on && !clearing), done)
  }
  const turn = (next: boolean) => act(() => bridge.setSite(root, site!, next))
  return <>
    <div className={css.line}><b>{t('project.site')}</b>
      {draft === undefined ? <><div>{site ?? t('project.site.none')}</div>
        <div className={css.acts}>{site !== undefined && !noOpen && <OpenSite root={root} bridge={bridge} t={t} quiet />}<button ref={edit} type="button" className={page.btn} data-quiet="" aria-label={t(site ? 'project.site.edit' : 'project.site.fill')} onClick={() => setDraft(site ?? 'https://')}>{t(site ? 'project.site.edit' : 'project.site.fill')}</button></div></>
        : <form className={css.form} style={{ gridColumn: 'span 2' }} noValidate onSubmit={save} onKeyDown={event => { if (isEscape(event)) { event.preventDefault(); event.stopPropagation(); done() } }}>
          <input ref={address} className={css.input} type="url" aria-label={t('project.site')} aria-invalid={problem ? true : undefined} aria-describedby={field} value={draft} onChange={event => { setDraft(event.target.value); setProblem(undefined) }} />
          <button type="submit" className={page.btn} data-solid="" disabled={busy}>{t(clearing ? 'project.site.clear' : 'project.site.save')}</button><button type="button" className={page.btn} onClick={done}>{t('project.site.cancel')}</button>
          <p id={field} className={problem || error ? css.alert : css.dim} role={problem || error ? 'alert' : undefined} style={{ flexBasis: '100%' }}>{problem ? t(`project.site.${problem}`) : error ?? t(clearing ? 'project.site.clearNote' : site === undefined ? 'project.site.note' : 'project.site.noteEdit')}</p></form>}
    </div>
    {site !== undefined && <div className={css.line} data-watch=""><b>{t('project.watch')}</b>
      {!on && !asked ? <><div>{t('project.watch.ask')}<small>{t('project.watch.limit')}</small></div>
        <div className={css.acts}><button type="button" className={page.btn} data-solid="" disabled={busy} onClick={() => turn(true)}>{t('project.watch.start')}</button><button type="button" className={page.btn} disabled={busy} onClick={() => turn(false)}>{t('project.watch.no')}</button></div></>
        : <><div>{t(on ? 'project.watch.on' : 'project.watch.off')}{on && last && ` · ${t(last.why && !(outage && last.state === 'down') ? `project.watch.${last.state}Why` : `project.watch.${last.state}`, { time: stampText(last.at, now, t), why: last.why ?? '' })}`}
          {on && gaps.map(gap => <small key={gap.from}>{t('project.watch.gap', { from: stampText(gap.from, now, t), to: near(stampText(gap.to, now, t)) })}</small>)}<small>{t('project.watch.limit')}</small></div>
          {/* 打不开的时候，「再看一次」只在上面那段里留一个。 */}
          <div className={css.acts}>{on && !outage && <button type="button" className={page.btn} data-quiet="" disabled={busy} onClick={() => act(() => bridge.watchNow(root))}>{t('project.watch.now')}</button>}
            <button type="button" className={page.btn} data-quiet="" disabled={busy} onClick={() => turn(!on)}>{t(on ? 'project.watch.stop' : 'project.watch.start')}</button></div></>}
    </div>}
    {draft === undefined && error && <p className={css.alert} role="alert">{error}</p>}
  </>
}
