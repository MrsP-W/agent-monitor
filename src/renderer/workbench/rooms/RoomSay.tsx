import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText, type DispatchBridge } from '../../../shared/dispatch.ts'
import { audience, everyone, mentions, sendProblems, shownFor, strangerIn, type Room, type RoomAccess, type RoomFile, type RoomMember, type RoomReply, type RoomsBridge } from '../../../shared/rooms.ts'
import { IconChevronDownOutlineMedium, IconCloseOutlineMedium, IconDeliverDocMedium, IconMicrophoneOutlineMedium, IconPaperclipOutlineMedium, IconStopFillMedium } from '../../primitives/icons/index.tsx'
import { joinSpeech } from './shared.tsx'
import type { WorkbenchText } from '../WorkbenchShell.tsx'
import { isComposing, isEscape } from '../monitor/keys.ts'
import page from '../DispatchPage.module.css'
import { Face, Menu, type Choice } from './parts.tsx'
import css from './Rooms.module.css'

export interface Quoted { id: string; who: string; member?: string; text: string }
/** 没发出去的字、附件和回复对象按话题留着，换群再回来还在。id 是没送成、再发时沿用的编号。 */
export interface Draft { text: string; files: RoomFile[]; reply?: Quoted | undefined; id?: string | undefined }
export const emptyDraft: Draft = { text: '', files: [] }
/** 哪个话题正在发、正在存附件。切到别处再回来，还得知道上一句没有回音。 */
interface Pending { sending: boolean; saving: number; failed: File[] }
const pending = new Map<string, Pending>()
const idle: Pending = { sending: false, saving: 0, failed: [] }

/** 正在打的「@…」：从哪开始、打了什么。 */
const typing = (text: string, caret: number) => { const found = /@([^\s@]*)$/u.exec(text.slice(0, caret)); return found && !/[A-Za-z0-9._%+-]$/u.test(text.slice(0, found.index)) ? { start: found.index, end: caret, word: found[1]! } : undefined }

export function RoomSay({ focus, room, thread, draft, onDraft, working, bridge, voice, t, onSent, onStopAll, onTell, onUpdate }: {
  /** 变一次，光标就回到输入框。 */ focus: number; room: Room; thread: string; draft: Draft; onDraft: (change: (now: Draft) => Draft) => boolean; working: boolean; bridge: RoomsBridge; voice: DispatchBridge; t: WorkbenchText
  onSent: () => void; onStopAll: () => void; onTell: (text: string) => void; onUpdate: (change: { reply?: RoomReply; access?: RoomAccess }) => void
}) {
  const input = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null), listId = useId()
  const [mention, setMention] = useState<{ start: number; end: number; word: string; pick: number }>()
  const place = `${room.key}\n${thread}`, { sending, saving, failed } = pending.get(place) ?? idle
  const mark = (change: Partial<Pending>) => { pending.set(place, { ...pending.get(place) ?? idle, ...change }) }
  const [mic, setMic] = useState<'off' | 'on' | 'closing'>('off')
  const text = draft.text.trim(), locked = sending || mic !== 'off'
  const options: readonly Pick<RoomMember, 'name' | 'agent' | 'duty'>[] = mention ? [...room.members, { name: everyone, agent: 'claude' as const }].filter(member => member.name.toLowerCase().startsWith(mention.word.toLowerCase())) : []
  const answers = audience(text, room, draft.reply?.member)
  const who = answers.length === 0 ? t('rooms.reply.mentions') : answers.length === 1 ? answers[0]! : answers.length === room.members.length ? t('rooms.reply.all') : t('rooms.reply.many', { n: answers.length })

  // 高度跟着字和宽度走，最高占半个聊天区，再长在框里滚。
  const [wide, setWide] = useState(0)
  useEffect(() => { if (typeof ResizeObserver === 'undefined' || !input.current) return; const watch = new ResizeObserver(([entry]) => setWide(entry!.contentRect.width)); watch.observe(input.current); return () => watch.disconnect() }, [])
  useEffect(() => { const box = input.current; if (box) { box.style.height = 'auto'; box.style.height = `${box.scrollHeight}px` } }, [draft.text, wide])
  // 点了回复、点名或发送之后，光标回到该在的位置。
  const caret = useRef<number>()
  useEffect(() => { input.current?.focus({ preventScroll: true }) }, [draft.reply?.id, focus, sending])
  useLayoutEffect(() => { if (caret.current === undefined) return; input.current?.focus({ preventScroll: true }); input.current?.setSelectionRange(caret.current, caret.current); caret.current = undefined }, [draft.text])
  const put = (member: string) => {
    if (!mention) return
    const next = draft.text.slice(0, mention.start) + `@${member} ` + draft.text.slice(mention.end)
    caret.current = mention.start + member.length + 2
    onDraft(now => ({ ...now, text: next, id: undefined })); setMention(undefined)
  }
  const send = async () => {
    if ((!text && draft.files.length === 0) || locked || saving > 0 || failed.length > 0) return
    if (text.length > maxGroupText) { onTell(t('dispatch.say.tooLong', { max: maxGroupText, n: text.length })); return }
    const stranger = strangerIn(text, room.members)
    if (stranger) { onTell(t('rooms.say.stranger', { name: stranger })); return }
    const gone = draft.reply?.member
    if (gone && !room.members.some(member => member.name === gone) && !mentions(text, room.members).length) { onTell(sendProblems.left); return }
    const id = draft.id ?? crypto.randomUUID()
    // 先记下编号再发：发到一半退出，重开后再点发送还是同一句，不会送两遍。
    if (!onDraft(now => ({ ...now, id }))) { onTell(t('rooms.say.idFailed')); return }
    mark({ sending: true }); setMention(undefined); onTell('')
    const result = await bridge.send({ key: room.key, thread, text, id, shown: shownFor(room, answers), ...(draft.files.length > 0 && { files: draft.files.map(file => file.id) }), ...(draft.reply && { reply: draft.reply.id }) }).catch(() => ({ state: 'failed' as const }))
    mark({ sending: false })
    // 只清掉刚发出去的那一句，后来改过的留着。
    onDraft(now => result.state === 'ok' && now.id === id ? emptyDraft : { ...now })
    if (result.state === 'ok') onSent()
    else { onTell(result.state === 'unknown-member' ? t('rooms.say.stranger', { name: result.name }) : sendProblems[result.state]); if (result.state === 'changed') onSent() }
  }
  const saveFile = async (file: File) => {
    mark({ saving: (pending.get(place)?.saving ?? 0) + 1 })
    onDraft(now => ({ ...now }))
    const saved = await file.arrayBuffer().then(bytes => bridge.attach(room.key, { name: file.name, bytes: new Uint8Array(bytes) })
      .catch(() => ({ state: 'failed' as const }))).catch(() => ({ state: 'attachment' as const }))
    const latest = pending.get(place)!
    mark({ saving: latest.saving - 1 })
    if (!saved || 'state' in saved) {
      mark({ failed: [...latest.failed, file] })
      onDraft(now => ({ ...now }))
      onTell(sendProblems[saved?.state ?? 'failed'])
    } else onDraft(now => ({ ...now, files: [...now.files, saved], id: undefined }))
  }
  const removeFailed = (index: number) => {
    onTell('')
    mark({ failed: failed.filter((_, i) => i !== index) })
    onDraft(now => ({ ...now }))
  }
  const attach = (list: readonly File[]) => {
    const room_ = Math.max(0, maxGroupFiles - draft.files.length - saving - failed.length)
    if (list.length > room_) onTell(t('dispatch.attach.tooMany', { max: maxGroupFiles }))
    for (const file of list.slice(0, room_)) {
      if (file.size > maxGroupFileBytes) { onTell(t('dispatch.attach.tooBig', { name: file.name, max: maxGroupFileBytes / 1024 / 1024 })); continue }
      void saveFile(file)
    }
  }

  const live = useRef<{ base: string; heard: string; last: string; off: () => void } | null>(null), write = useRef(onDraft)
  write.current = onDraft
  // 听写只接着自己写的那一版往下改；字被改过了，就不再动它。
  const heardText = (now: { base: string; last: string }, heard: string) => write.current(draft => draft.text === now.last ? { ...draft, text: now.last = joinSpeech(now.base, heard), id: undefined } : draft)
  const stopMic = useCallback(async () => {
    const now = live.current
    if (!now) return
    live.current = null; now.off(); setMic('closing')
    const heard = await voice.stopListening().catch(() => 'failed' as const)
    heardText(now, heard === 'failed' ? now.heard : heard.text || now.heard); setMic('off')
  }, [voice])
  useEffect(() => () => void stopMic(), [stopMic])
  const startMic = async () => {
    const now = { base: draft.text, heard: '', last: draft.text, off: () => {} }
    now.off = voice.onHearing((heard, done) => { if (done) { void stopMic(); return } now.heard = heard; heardText(now, heard) })
    live.current = now; setMic('on')
    const result = await voice.listen().catch(() => 'failed' as const)
    if (result !== 'ok') { now.off(); live.current = null; setMic('off'); onTell(t(`dispatch.mic.${result}`)) }
  }

  const keydown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event)) return
    if (mention && options.length > 0) {
      const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      if (move) setMention({ ...mention, pick: (mention.pick + move + options.length) % options.length })
      else if (event.key === 'Enter' || event.key === 'Tab') put((options[mention.pick] ?? options[0]!).name)
      else if (isEscape(event)) setMention(undefined)
      else return
      event.preventDefault()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
  }
  const modes: Choice[] = [{ id: 'all', label: t('rooms.reply.all') }, { id: 'mentions', label: t('rooms.reply.mentions') }, ...room.members.map(member => ({ id: `member:${member.name}`, label: member.name, face: member }))]
  const access: Choice[] = (['ask', 'edits', 'all'] as const).map(id => ({ id, label: t(`rooms.access.${id}`) }))
  return <form className={css.say} onSubmit={event => { event.preventDefault(); void send() }} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); attach([...event.dataTransfer.files]) }}>
    {mention && options.length > 0 && <ul id={listId} className={css.call} role="listbox" aria-label={t('rooms.members')}>{options.map((member, at) => <li key={member.name} id={`${listId}-${at}`} role="option" aria-selected={at === mention.pick} onPointerDown={event => { event.preventDefault(); put(member.name) }}>
      {member.name === everyone ? <span className={css.face} data-small="" data-all="" aria-hidden="true">@</span> : <Face name={member.name} agent={member.agent} small />}<b>{member.name}</b><small>{member.duty}</small></li>)}</ul>}
    {draft.reply && <p className={css.quoted}><span>{t('rooms.reply.to', { who: draft.reply.who, text: draft.reply.text })}</span><button type="button" className={css.icon} aria-label={t('rooms.reply.drop')} title={t('rooms.reply.drop')} onClick={() => onDraft(now => ({ ...now, reply: undefined, id: undefined }))}><IconCloseOutlineMedium size={12} /></button></p>}
    {(draft.files.length > 0 || saving > 0 || failed.length > 0) && <ul className={css.files}>{draft.files.map(file => <li key={file.id}><IconDeliverDocMedium size={14} /><span>{file.name}</span><button type="button" className={css.icon} aria-label={t('rooms.attach.remove', { name: file.name })} onClick={() => onDraft(now => ({ ...now, files: now.files.filter(one => one.id !== file.id), id: undefined }))}><IconCloseOutlineMedium size={10} /></button></li>)}
      {failed.map((file, i) => <li key={i}><span>{file.name}</span>
        <button type="button" className={css.link} onClick={() => { removeFailed(i); void saveFile(file) }}>{t('rooms.attach.retry')}</button>
        <button type="button" className={css.icon} aria-label={t('rooms.attach.remove', { name: file.name })} onClick={() => removeFailed(i)}><IconCloseOutlineMedium size={10} /></button></li>)}
      {saving > 0 && <li>{t('dispatch.attach.saving')}</li>}</ul>}
    <textarea ref={input} rows={2} value={draft.text} readOnly={locked} aria-label={t('rooms.say')} placeholder={t(mic === 'on' ? 'dispatch.mic.placeholder' : 'rooms.say.placeholder')} aria-autocomplete="list" aria-controls={mention ? listId : undefined} aria-activedescendant={mention && options.length > 0 ? `${listId}-${mention.pick}` : undefined}
      onChange={event => { const value = event.target.value, at = typing(value, event.target.selectionStart); onDraft(now => ({ ...now, text: value, id: undefined })); setMention(at && { ...at, pick: 0 }) }} onKeyDown={keydown} onBlur={() => setMention(undefined)}
      onPaste={event => { const list = [...event.clipboardData.files]; if (list.length > 0 && !event.clipboardData.types.includes('text/html')) { event.preventDefault(); attach(list) } }} />
    <div className={css.tools}>
      <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={event => { attach([...event.target.files ?? []]); event.target.value = '' }} />
      <button type="button" className={css.icon} aria-label={t('rooms.attach')} title={t('rooms.attach')} disabled={locked} onClick={() => picker.current?.click()}><IconPaperclipOutlineMedium size={16} /></button>
      <button type="button" className={css.icon} data-on={mic === 'on' ? '' : undefined} aria-label={t(mic === 'on' ? 'dispatch.mic.stop' : 'dispatch.mic.start')} title={t(mic === 'on' ? 'dispatch.mic.stop' : 'dispatch.mic.start')} disabled={sending || mic === 'closing'} onClick={() => void (mic === 'on' ? stopMic() : startMic())}>{mic === 'on' ? <IconStopFillMedium size={12} /> : <IconMicrophoneOutlineMedium size={16} />}</button>
      <Menu className={css.pick} label={t('rooms.say.answersNow')} title={t('rooms.reply.title')} choices={modes} value={room.reply.mode === 'member' ? `member:${room.reply.name}` : room.reply.mode} onPick={id => onUpdate({ reply: id === 'all' || id === 'mentions' ? { mode: id } : { mode: 'member', name: id.slice(7) } })}><small>{t('rooms.say.answers')}</small><span>{who}</span><IconChevronDownOutlineMedium size={12} /></Menu>
      <Menu className={css.pick} label={t('rooms.access')} choices={access} value={room.access} onPick={id => onUpdate({ access: id as RoomAccess })}><span>{t(`rooms.access.${room.access}`)}</span><IconChevronDownOutlineMedium size={12} /></Menu>
      {working && <button type="button" className={page.btn} onClick={onStopAll}>{t('rooms.stopAll')}</button>}
      <i />
      <button type="submit" className={page.btn} data-solid="" disabled={(!text && draft.files.length === 0) || locked || saving > 0 || failed.length > 0}>{t('rooms.say.send')}</button>
    </div>
  </form>
}
