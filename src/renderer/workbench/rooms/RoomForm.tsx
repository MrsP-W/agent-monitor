import { useEffect, useRef, useState } from 'react'
import { agentNames, type CommitteeAgent } from '../../../shared/committee.ts'
import { posts, roomPosts, postOf, reviewProblem } from '../../../shared/room-posts.ts'
import type { Room, RoomDraft, RoomMember, RoomsBridge } from '../../../shared/rooms.ts'
import type { WorkbenchText } from '../WorkbenchShell.tsx'
import page from '../DispatchPage.module.css'
import { Face } from './parts.tsx'
import css from './Rooms.module.css'

const agents = Object.entries(agentNames) as [CommitteeAgent, string][]

export function RoomForm({ room, bridge, t, onClose, onSaved, onRemoved }: { room?: Room | undefined; bridge: RoomsBridge; t: WorkbenchText; onClose: () => void; onSaved: (key: string) => void; onRemoved: () => void }) {
  const box = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(room?.name ?? ''), [dir, setDir] = useState(room?.dir), [phone, setPhone] = useState(room?.phone ?? false)
  // 群里原有的岗位名字和职责都照旧，缺的几种列在后面可以加。
  const [rows, setRows] = useState(() => [...(room?.members ?? []).map(member => ({ member, on: true })), ...roomPosts.filter(post => !room?.members.some(member => postOf(member) === post || member.name === post.name)).map(member => ({ member, on: !room }))])
  const [models, setModels] = useState<Awaited<ReturnType<RoomsBridge['models']>>>()
  const [error, setError] = useState<string>(), [busy, setBusy] = useState(false), [asking, setAsking] = useState(false)
  useEffect(() => { box.current?.showModal?.(); void bridge.models().then(setModels, () => {}) }, [bridge])
  const change = (at: number, next: Partial<{ on: boolean; member: RoomMember }>) => { setError(undefined); setRows(rows.map((row, index) => index === at ? { ...row, ...next } : row)) }
  const save = async () => {
    const members = rows.filter(row => row.on).map(row => row.member)
    const wrong = !name.trim() ? 'name' : members.length < (room ? 1 : 2) ? 'members' : reviewProblem(members, room?.members) ? 'review' : !room && !dir ? 'folder' : undefined
    if (wrong) { setError(t(`rooms.form.error.${wrong}`)); return }
    setBusy(true)
    const draft: RoomDraft = { name: name.trim(), members, phone, access: room?.access ?? 'ask', reply: room?.reply ?? { mode: 'member', name: members[0]!.name }, ...(!room && dir && { dir }) }
    const result = await (room ? bridge.update(room.key, { name: draft.name, members, phone, ...(dir && dir !== room.dir && { dir }) }) : bridge.create(draft)).catch(() => ({ state: 'failed' as const }))
    setBusy(false)
    if (result.state === 'ok') onSaved(result.key); else setError(t(`rooms.form.error.${result.state}`))
  }
  const remove = async () => {
    setBusy(true)
    const ok = await bridge.remove(room!.key).catch(() => false)
    setBusy(false)
    if (ok) onRemoved(); else setError(t('rooms.remove.failed'))
  }
  return <dialog ref={box} className={css.form} aria-label={t(room ? 'rooms.form.edit' : 'rooms.form.new')} onCancel={event => { event.preventDefault(); if (!busy) onClose() }}>
    <h2>{t(room ? 'rooms.form.edit' : 'rooms.form.new')}</h2>
    <div className={css.formBody}>
      <label className={css.field}><span>{t('rooms.form.name')}</span><input value={name} maxLength={40} onChange={event => { setName(event.target.value); setError(undefined) }} /></label>
      <div className={css.field}><span>{t('rooms.form.folder')}</span><b title={dir}>{dir ? dir.split('/').at(-1) : t('rooms.form.noFolder')}</b>
        {(!room || room.missing) && <button type="button" className={page.btn} onClick={() => void bridge.pickFolder().then(found => { if (found) { setDir(found); setError(undefined); if (!name) setName(found.split('/').at(-1)!) } }, () => setError(t('rooms.form.error.folder')))}>{t('rooms.form.pick')}</button>}</div>
      <ul className={css.posts}>{rows.map(({ member, on }, at) => {
        const own = member.agent !== 'gemini' ? models?.[member.agent] : undefined
        return <li key={member.kind + member.name} data-off={on ? undefined : ''}>
          <label><input type="checkbox" checked={on} onChange={event => change(at, { on: event.target.checked })} /><Face name={member.name} agent={member.agent} /><span><b>{member.name}</b><small>{member.duty}</small></span></label>
          {member.agent === 'gemini' ? <em>Gemini</em> : <span className={css.picks}>
            <select aria-label={t('rooms.form.agent', { who: member.name })} disabled={!on} value={member.agent} onChange={event => { const { model: _model, effort: _effort, ...rest } = member; change(at, { member: { ...rest, agent: event.target.value as CommitteeAgent } }) }}>{agents.map(([id, label]) => <option key={id} disabled={member.kind === 'review' && id !== posts.review.agent} value={id}>{label}</option>)}</select>
            <select aria-label={t('rooms.form.model', { who: member.name })} disabled={!on || !own} value={member.model ?? ''} onChange={event => { const { model: _model, effort: _effort, ...rest } = member; change(at, { member: { ...rest, ...(event.target.value && { model: event.target.value }) } }) }}>
              <option value="">{t('rooms.form.follow')}</option>{own?.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}</select></span>}
        </li>
      })}</ul>
      <label className={css.check}><input type="checkbox" checked={phone} onChange={event => setPhone(event.target.checked)} /><span>{t('rooms.form.phone')}<small>{t('rooms.form.phoneHelp')}</small></span></label>
      {room && asking && <p role="alert">{t('rooms.remove.ask', { name: room.name })}</p>}
      {error && <p className={css.error} role="alert">{error}</p>}
    </div>
    <footer>
      {room && <button type="button" className={page.btn} data-danger={asking ? '' : undefined} data-quiet={asking ? undefined : ''} disabled={busy} onClick={() => asking ? void remove() : setAsking(true)}>{t(asking ? 'rooms.remove.sure' : 'rooms.remove')}</button>}
      <i />
      <button type="button" className={page.btn} disabled={busy} onClick={() => asking ? setAsking(false) : onClose()}>{t('rooms.form.cancel')}</button>
      {!asking && <button type="button" className={page.btn} data-solid="" disabled={busy} onClick={() => void save()}>{t(busy ? 'rooms.form.saving' : room ? 'rooms.form.save' : 'rooms.form.create')}</button>}
    </footer>
  </dialog>
}
