import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type { BackupsView, ProjectBridge } from '../../shared/project.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { stampText } from './DispatchPage.tsx'
import { near, useAct } from './DispatchProject.tsx'
import { isEscape } from './monitor/keys.ts'
import css from './WorkbenchShell.module.css'
import own from './DispatchProject.module.css'

/** 设置里的「记录备份」：上次什么时候、现在备份、恢复到哪一天。恢复前写明会变旧，焦点落在「先不」。 */
export function MonitorBackups({ bridge, t, now }: { bridge: ProjectBridge; t: WorkbenchText; now: number }) {
  const [view, setView] = useState<BackupsView>(), [unread, setUnread] = useState(false), [shown, setShown] = useState(false), [asking, setAsking] = useState<string>(), { busy, error, act, clear } = useAct(t)
  const load = useCallback(() => void bridge.backups().catch(() => null).then(got => { setUnread(!got); if (got) setView(got) }), [bridge])
  useEffect(() => { load(); return bridge.onChange(load) }, [bridge, load])
  const keep = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (asking !== undefined) keep.current?.focus() }, [asking])
  // 没读出来不能写成「还没有备份过」。
  if (!view) return unread ? <section className={css.settingsGroup} data-backups="" aria-label={t('project.backup')}><h3>{t('project.backup')}</h3>
    <div className={css.settingRow}><span role="alert">{t('project.backup.unread')}<small>{t('project.backup.help')}</small></span><div className={css.settingActions}><button type="button" className={css.settingsButton} onClick={load}>{t('project.review.retry')}</button></div></div></section> : null
  const items = view.items.toSorted((a, b) => b.at - a.at), last = items.find(item => !item.bad)
  const no = () => { clear(); setAsking(undefined) }
  return <section className={css.settingsGroup} data-backups="" aria-label={t('project.backup')}>
    <h3>{t('project.backup')}</h3>
    <div className={css.settingRow}><span>{view.failed ? t('project.backup.failed', { why: view.failed }) : last ? t('project.backup.last', { time: stampText(last.at, now, t) }) : t('project.backup.never')}<small>{t('project.backup.help')}</small></span>
      <div className={css.settingActions}><button type="button" className={css.settingsButton} disabled={busy} onClick={() => act(() => bridge.backupNow(), load)}>{t(busy && !asking ? 'project.backup.doing' : 'project.backup.now')}</button>
        {items.length > 0 && <button type="button" className={css.settingsButton} aria-expanded={shown} onClick={() => { setShown(!shown); no() }}>{t(shown ? 'project.backup.hide' : 'project.backup.show')}</button>}</div></div>
    {error && !asking && <p className={own.note} role="alert">{error}</p>}
    {view.elsewhere && view.elsewhere.length > 0 && <div className={own.note} data-elsewhere=""><h4>{t('project.backup.elsewhere')}</h4><ul>{view.elsewhere.map((text, index) => <li key={index}>{text}</li>)}</ul></div>}
    {shown && view.busy.length > 0 && <p className={own.note} role="status">{t('project.backup.busy', { names: view.busy.map(name => `「${name}」`).join('') })}</p>}
    {shown && items.map(item => { const time = stampText(item.at, now, t), title = t('project.backup.askTitle', { time: near(time) }); return <Fragment key={item.id}>
      <div className={css.settingRow} data-backup={item.id}><span>{time}<small>{item.bad ? t('project.backup.bad', { why: item.bad }) : t(`project.backup.kind.${item.kind}`)}</small></span>
        <div className={css.settingActions}><button type="button" className={css.settingsButton} disabled={busy || item.bad !== undefined || view.busy.length > 0} aria-label={`${t('project.backup.pick')}：${time}`} onClick={() => { clear(); setAsking(item.id) }}>{t('project.backup.pick')}</button></div></div>
      {asking === item.id && <div className={own.ask} role="alertdialog" aria-label={title} onKeyDown={event => { if (isEscape(event) && !busy) { event.preventDefault(); event.stopPropagation(); no() } }}><p><b>{title}</b>{t('project.backup.askBody')}</p>
        {error && <p role="alert">{error}</p>}
        <div><button type="button" className={css.settingsButton} disabled={busy} onClick={() => act(() => bridge.restore(item.id))}>{t(busy ? 'project.backup.restoring' : 'project.backup.yes')}</button><button ref={keep} type="button" className={css.settingsButton} disabled={busy} onClick={no}>{t('project.no')}</button></div></div>}
    </Fragment> })}
  </section>
}
