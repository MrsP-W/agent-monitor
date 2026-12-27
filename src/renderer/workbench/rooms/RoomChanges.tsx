import { useEffect, useRef, useState } from 'react'
import type { RoomTurn, RoomsBridge, UndoPlan } from '../../../shared/rooms.ts'
import type { WorkbenchText } from '../WorkbenchShell.tsx'
import page from '../DispatchPage.module.css'
import css from './Rooms.module.css'

function Files({ files, t }: { files: string[]; t: WorkbenchText }) {
  const [limit, setLimit] = useState(20)
  return <>
    <ul className={css.paths}>{files.slice(0, limit).map(file => <li key={file}><bdi>{file}</bdi></li>)}</ul>
    {limit < files.length && <button type="button" className={css.link} onClick={() => setLimit(files.length)}>{t('rooms.changes.more', { n: files.length - limit })}</button>}
  </>
}

export function RoomChanges({ room, turn, bridge, t }: { room: string; turn: RoomTurn; bridge: RoomsBridge; t: WorkbenchText }) {
  const [files, setFiles] = useState<string[]>(), [plan, setPlan] = useState<UndoPlan>()
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { if (plan) dialog.current?.showModal?.() }, [plan])
  const { count, reason, committed, nested } = turn.changes!
  const note = nested ? <span>{t('rooms.changes.nested', { n: nested })}</span> : null
  if (reason) return <p className={css.changes}>{t('rooms.changes.unavailable', { reason })}</p>
  if (!count) return note && <p className={css.changes}>{note}</p>
  const load = async (preview: boolean) => {
    setBusy(true)
    setMessage('')
    try {
      if (preview) {
        setFiles(undefined)
        const next = await bridge.previewUndo(room, turn.id)
        if (next.reason) setMessage(next.reason)
        else setPlan(next)
      } else if (files) setFiles(undefined)
      else {
        const list = await bridge.changedFiles(room, turn.id)
        if (list) setFiles(list)
        else setMessage(t('rooms.changes.expired'))
      }
    } catch { setMessage(t('rooms.changes.failed')) }
    finally { setBusy(false) }
  }
  const apply = async () => {
    if (!plan?.token) return
    setBusy(true)
    try {
      const result = await bridge.undo(room, turn.id, plan.token)
      if (result.reason) setMessage(result.reason)
      else if (result.skipped.length) setMessage(t('rooms.changes.left', { n: result.skipped.length }) + result.skipped.join('、'))
    } catch { setMessage(t('rooms.changes.failed')) }
    finally { setPlan(undefined); setBusy(false) }
  }
  return <div className={css.changes}>
    <button type="button" className={css.link} disabled={busy} aria-expanded={!!files} onClick={() => void load(false)}>{t('rooms.changes.count', { n: count })}</button>
    <button type="button" className={css.link} disabled={busy} onClick={() => void load(true)}>{t(turn.projectNotice === 'rollback' ? 'rooms.changes.reverse' : 'rooms.changes.undo')}</button>
    {!plan && note}
    {committed && !plan && <span>{t('rooms.changes.committed')}</span>}
    {files && <Files files={files} t={t} />}
    {message && <p role="status">{message}</p>}
    {plan && <dialog ref={dialog} className={css.form} aria-label={t('rooms.changes.title')} onCancel={event => { event.preventDefault(); if (!busy) setPlan(undefined) }}>
      <h2>{t('rooms.changes.title')}</h2>
      <div className={css.formBody}>
        <p>{t('rooms.changes.scope')}</p>
        {note}
        {plan.committed && <p>{t('rooms.changes.committed')}</p>}
        {plan.skipped.length > 0 && <section><b>{t('rooms.changes.left', { n: plan.skipped.length })}</b><Files files={plan.skipped} t={t} /></section>}
        {plan.files.length > 0 && <section><b>{t('rooms.changes.will', { n: plan.files.length })}</b><Files files={plan.files} t={t} /></section>}
      </div>
      <footer><i /><button type="button" className={page.btn} disabled={busy} onClick={() => setPlan(undefined)}>{t('rooms.form.cancel')}</button>
        {plan.files.length > 0 && <button type="button" className={page.btn} disabled={busy} onClick={() => void apply()}>{t('rooms.changes.confirm', { n: plan.files.length })}</button>}</footer>
    </dialog>}
  </div>
}
