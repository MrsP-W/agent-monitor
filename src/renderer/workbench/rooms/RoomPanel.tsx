import { useRef, useState } from 'react'
import { itemStates, sendProblems, type ItemState, type Room, type RoomItem, type RoomPage, type RoomsBridge } from '../../../shared/rooms.ts'
import { agentNames } from '../../../shared/committee.ts'
import { IconChevronDownOutlineMedium, IconChevronLeftOutlineMedium, IconPanelLeftOutlineMedium, IconSettingsOutlineMedium } from '../../primitives/icons/index.tsx'
import { isComposing } from '../monitor/keys.ts'
import { stampText } from './shared.tsx'
import type { WorkbenchText } from '../WorkbenchShell.tsx'
import page from '../DispatchPage.module.css'
import { Face, Faces, Menu } from './parts.tsx'
import css from './Rooms.module.css'

export const agentName = (agent: string) => agent === 'gemini' ? 'Gemini' : agentNames[agent as keyof typeof agentNames]

/** 右边：岗位和事项。够高时清单和一件事项上下都看得见，不够高就点开哪件换成哪件。 */
export function RoomPanel({ room, chat, items, bridge, t, now, onAt, onJump, onManage, onClose, onChanged, onTell }: {
  room: Room; chat: RoomPage | undefined; items: readonly RoomItem[]; bridge: RoomsBridge; t: WorkbenchText; now: number
  onAt: (name: string) => void; onJump: (thread: string, entry?: string) => void; onManage: () => void; onClose: () => void; onChanged: () => void; onTell: (text: string) => void
}) {
  const [words, setWords] = useState(''), [mine, setMine] = useState(false), [open, setOpen] = useState<string>()
  const shown = items.filter(item => (!mine || item.state === 'need') && (!words.trim() || (item.title + item.detail).includes(words.trim())))
  const chosen = items.find(item => item.id === open), picked = chosen ?? itemStates.flatMap(state => items.filter(item => item.state === state))[0], topic = (id: string) => room.threads.find(thread => thread.id === id)
  const working = new Set(chat?.entries.flatMap(entry => entry.type === 'turn' && ['starting', 'running', 'waiting'].includes(entry.state) ? [entry.member] : []))
  for (const row of room.threads.find(t => t.id === chat?.thread)?.elsewhere ?? []) if (row.running) working.add(row.member)
  return <aside className={css.panel} aria-label={t('rooms.panel')} data-open={chosen ? '' : undefined}>
    <header className={css.pHead}><Faces members={room.members} max={4} /><h2 title={room.dir}>{room.name}</h2>
      <button type="button" className={css.icon} aria-label={t('rooms.manage')} title={t('rooms.manage')} onClick={onManage}><IconSettingsOutlineMedium size={16} /></button>
      <button type="button" className={css.icon} data-hide-panel="" aria-label={t('rooms.panel.hide')} title={t('rooms.panel.hide')} onClick={onClose}><IconPanelLeftOutlineMedium size={16} /></button></header>
    <div className={css.pBody}>
      <div className={css.pList}>
        <h3>{t('rooms.members')}{chat && Object.values(chat.context).some(used => used >= .5) && <button type="button" className={css.link} onClick={() => void bridge.compact(room.key, chat.thread).catch(() => false).then(ok => onTell(t(ok ? 'rooms.member.compacting' : 'rooms.member.compactFailed')))}>{t('rooms.member.compact')}</button>}</h3>
        <ul className={css.team}>{room.members.map(member => { const used = chat?.context[member.name]
          return <li key={member.name}><button type="button" title={member.duty} aria-label={t('rooms.member.talk', { who: member.name })} onClick={() => onAt(member.name)}><Face name={member.name} agent={member.agent} small /><b>{member.name}</b>
            <small>{working.has(member.name) ? `${t('rooms.working')} · ` : used !== undefined && used >= .5 ? `${t('rooms.member.context', { n: Math.round(used * 100) })} · ` : ''}{agentName(member.agent)}</small></button></li> })}</ul>
        <h3>{t('rooms.items')}{items.length > 0 && <button type="button" className={css.link} aria-pressed={mine} onClick={() => setMine(!mine)}>{t('rooms.items.mine')}</button>}</h3>
        {items.length > 6 && <input className={css.input} type="search" aria-label={t('rooms.items.find')} placeholder={t('rooms.items.find')} value={words} onChange={event => setWords(event.target.value)} />}
        {shown.length === 0 && <p className={css.hint}>{t(items.length ? 'rooms.items.noMatch' : 'rooms.items.none')}</p>}
        {itemStates.map(state => { const list = shown.filter(item => item.state === state); return list.length > 0 && <section key={state}><h4>{t(`rooms.item.${state}`)} {list.length}</h4>
          <ul>{list.map(item => { const owner = room.members.find(member => member.name === item.owner); return <li key={item.id}><button type="button" className={css.item} aria-current={item.id === open || undefined} onClick={() => setOpen(item.id)}>
            <i className={css.mark} data-s={state} /><span>{item.title}</span>{owner ? <Face name={owner.name} agent={owner.agent} small /> : <em>{t('rooms.me')}</em>}</button></li> })}</ul></section> })}
      </div>
      {picked && <Detail key={picked.id} auto={!chosen} item={picked} room={room} topic={topic(picked.thread)?.title} bridge={bridge} t={t} now={now} onBack={() => setOpen(undefined)} onJump={() => onJump(picked.thread, picked.source)} onChanged={onChanged} onTell={onTell} />}
    </div>
  </aside>
}

function Detail({ auto, item, room, topic, bridge, t, now, onBack, onJump, onChanged, onTell }: { /** 不是他点开的，只在够高时陪着清单出现。 */ auto: boolean; item: RoomItem; room: Room; topic: string | undefined; bridge: RoomsBridge; t: WorkbenchText; now: number; onBack: () => void; onJump: () => void; onChanged: () => void; onTell: (text: string) => void }) {
  const [text, setText] = useState(''), [busy, setBusy] = useState(false)
  const owner = room.members.find(member => member.name === item.owner)
  const act = (done: Promise<boolean>) => { setBusy(true); void done.catch(() => false).then(ok => { setBusy(false); if (!ok) onTell(t('rooms.item.failed')); onChanged() }) }
  const draft = useRef<{ id: string; text: string }>()
  const say = async () => {
    const words = text.trim()
    if (!words || busy) return
    if (draft.current?.text !== words) draft.current = { id: crypto.randomUUID(), text: words }
    setBusy(true)
    onTell('')
    const result = await bridge.comment(room.key, item.id, draft.current).catch(() => ({ state: 'failed' as const }))
    setBusy(false)
    if (result.state !== 'ok') { onTell(sendProblems[result.state]); return }
    draft.current = undefined
    setText(now => now.trim() === words ? '' : now)
    onChanged()
  }
  return <article className={css.detail} data-auto={auto ? '' : undefined}>
    <button type="button" className={css.link} onClick={onBack}><IconChevronLeftOutlineMedium size={12} />{t('rooms.items.all')}</button>
    <h3>{item.title}</h3>{item.detail && <p>{item.detail}</p>}
    <dl>
      <dt>{t('rooms.item.state')}</dt><dd><Menu className={css.pick} disabled={busy} label={t('rooms.item.state')} value={item.state} choices={itemStates.map(id => ({ id, label: t(`rooms.item.${id}`) }))} onPick={id => act(bridge.setItem(room.key, item.id, { state: id as ItemState }))}><i className={css.mark} data-s={item.state} />{t(`rooms.item.${item.state}`)}<IconChevronDownOutlineMedium size={12} /></Menu></dd>
      <dt>{t('rooms.item.owner')}</dt><dd><Menu className={css.pick} disabled={busy} label={t('rooms.item.owner')} value={item.owner} choices={[{ id: 'me', label: t('rooms.me') }, ...room.members.map(member => ({ id: member.name, label: member.name, face: member }))]} onPick={id => act(bridge.setItem(room.key, item.id, { owner: id }))}>{owner && <Face name={owner.name} agent={owner.agent} small />}{owner?.name ?? t('rooms.me')}<IconChevronDownOutlineMedium size={12} /></Menu></dd>
      {topic && <><dt>{t('rooms.item.topic')}</dt><dd><button type="button" className={css.link} onClick={onJump}>{topic}</button></dd></>}
    </dl>
    {item.comments.length > 0 && <ul className={css.comments}>{item.comments.map(one => <li key={one.id}><b>{one.who === 'me' ? t('rooms.me') : one.who}</b><time>{stampText(one.at, now, t)}</time><p>{one.text}</p></li>)}</ul>}
    <form onSubmit={event => { event.preventDefault(); void say() }}><input className={css.input} aria-label={t('rooms.item.comment')} placeholder={t('rooms.item.comment')} value={text} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && isComposing(event)) event.preventDefault() }} />
      <button type="submit" className={page.btn} disabled={busy || !text.trim()}>{t('rooms.item.say')}</button></form>
  </article>
}
