import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react'
import { maxGroupFiles, maxGroupText, type DispatchBridge } from '../../shared/dispatch.ts'
import { IconMicrophoneOutlineMedium, IconPaperclipOutlineMedium, IconStopFillMedium } from '../primitives/icons/index.tsx'
import { AGENTS, clipTime, joinSpeech, LookPick, Waiting, type Agent } from './DispatchPage.tsx'
import { Ava } from './DispatchParts.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentKeys } from './monitor/dispatch-view.ts'
import type { Draft } from './monitor/draft-view.ts'
import { isComposing, isEscape } from './monitor/keys.ts'
import page from './DispatchPage.module.css'
import css from './DispatchThings.module.css'

/** 群页面底下的说话框：说给哪件事、附件、点名、说话输入、只看不改。草稿由外面记着，这里只管输入。 */
export function DispatchSay({ input, bridge, t, targets, to, onTo, place, draft: { text: draft, files, speaking = false, moving = false }, error, stale, ways, onHere, look, onLook, note, blocked, opening, placeholder, drop, onDraft, onSpeaking, onSpeech, onSend, onAttach, onUnattach, onAlert }: {
  input: RefObject<HTMLTextAreaElement>; bridge: DispatchBridge; t: WorkbenchText
  /** 能说给谁；id 是空串的是新的一件事，off 是现在选着、但说不了话的。 */
  targets: readonly { id: string; label: string; off?: boolean }[]; to: string; onTo: (id: string) => void
  /** 新的一件在哪做。 */
  place: string | undefined
  draft: Draft; error: string | undefined
  /** 起草以后情况变了，先不能发；看过以后能怎么发，每种一个按钮；一种都没有的要他重新选。 */
  stale: string | undefined; ways: readonly { readonly label: string; readonly onPick: () => void }[]
  /** 没法另开时改在原来那段对话里做；只有那时才带。和发送走同一次核对。 */
  onHere: (() => void) | undefined
  look: boolean; onLook: (look: boolean) => void
  /** 发出去会怎样，要先让他知道的那几句。 */
  note: readonly string[]
  /** 现在不能发的原因，一直写着。 */
  blocked: string | undefined
  opening: boolean
  placeholder: string
  /** 正拖着文件经过。 */
  drop: boolean
  onDraft: (text: string) => void; onSpeaking: (on: boolean) => void
  /** 把录音写在草稿末尾的 tail 换成 next。 */
  onSpeech: (tail: string, next: string) => void
  onSend: () => void; onAttach: (files: readonly File[]) => void; onUnattach: (local: string) => void; onAlert: (text: string) => void
}) {
  const noteId = useId(), blockedId = useId(), listId = useId()

  /** 正在打的「@」：从哪到哪、清单里选中第几个。 */
  const [mention, setMention] = useState<{ start: number; end: number; pick: number }>()
  const options = mention ? AGENTS.filter(agent => t(agentKeys[agent]).toLowerCase().startsWith(draft.slice(mention.start + 1, mention.end).toLowerCase())) : []
  const caretTo = useRef<number>()
  useLayoutEffect(() => {
    if (caretTo.current === undefined) return
    input.current?.setSelectionRange(caretTo.current, caretTo.current)
    caretTo.current = undefined
  }, [draft])
  /** 把「@名字 」写进输入框，换掉从 start 到 end 的字。 */
  const name = (agent: Agent, start: number, end: number) => {
    const word = `@${t(agentKeys[agent])} `
    onDraft(draft.slice(0, start) + word + draft.slice(end))
    caretTo.current = start + word.length
    setMention(undefined)
    input.current?.focus({ preventScroll: true })
  }
  /** 点「@」按钮：在光标处写一个 @ 并弹出三家；前面紧挨着字就先空一格。 */
  const call = () => {
    const start = input.current?.selectionStart ?? draft.length, end = input.current?.selectionEnd ?? draft.length
    const lead = start > 0 && !/\s/u.test(draft[start - 1]!) ? ' ' : '', at = start + lead.length
    onDraft(`${draft.slice(0, start)}${lead}@${draft.slice(end)}`)
    caretTo.current = at + 1
    setMention({ start: at, end: at + 1, pick: 0 })
    input.current?.focus({ preventScroll: true })
  }
  const typed = (value: string, caret: number) => {
    onDraft(value)
    const found = /@[^\s@]*$/u.exec(value.slice(0, caret))
    setMention(found ? { start: found.index, end: caret, pick: 0 } : undefined)
  }

  /** 话筒：开始听时记下原有草稿，边说边出的字接在它后面。 */
  const [hearing, setHearing] = useState<number>()
  const [starting, setStarting] = useState(false)
  // 点了停止、最终文字还没回来：这时也不许改，免得回来的字盖掉新写的。
  const [closing, setClosing] = useState(false)
  const voice = useRef<{ base: string; heard: string; tail: string; on: boolean; off: () => void } | null>(null)
  const alive = useRef(true)
  const latest = useRef({ onSpeaking, onSpeech, onAlert, t })
  latest.current = { onSpeaking, onSpeech, onAlert, t }
  const [caretEnd, setCaretEnd] = useState(0)
  useLayoutEffect(() => {
    const box = input.current
    if (!caretEnd || !box) return
    box.focus({ preventScroll: true })
    box.setSelectionRange(box.value.length, box.value.length)
  }, [caretEnd])
  const listen = async () => {
    if (starting || voice.current || speaking) return
    const base = draft, state = { base, heard: '', tail: '', on: true, off: () => {} }
    setStarting(true)
    onSpeaking(true)
    // 先订阅再开始听，开头几个字不漏。
    state.off = bridge.onHearing((text, done) => {
      if (!state.on) return
      if (done) { void finish(); return }
      const tail = joinSpeech(base, text).slice(base.length)
      latest.current.onSpeech(state.tail, tail)
      state.heard = text; state.tail = tail
    })
    const result = await bridge.listen().catch(() => 'failed' as const)
    if (result !== 'ok' || !alive.current) { state.on = false; state.off() }
    if (!alive.current) {
      const { onSpeaking: done, onSpeech: write } = latest.current
      if (result === 'ok') {
        void bridge.stopListening().catch(() => 'failed' as const).then(heard => {
          // 启动时已经切走：照常留下听到的字，取不回最终文字就留中间那段。
          if (heard !== 'failed') write(state.tail, joinSpeech(base, heard.text || state.heard).slice(base.length))
          done(false)
        })
      }
      else { write(state.tail, ''); done(false) }
      return
    }
    setStarting(false)
    if (result !== 'ok') { onSpeech(state.tail, ''); onSpeaking(false); onAlert(t(`dispatch.mic.${result}`)); return }
    voice.current = state
    setHearing(Date.now())
  }
  const finish = useCallback(async () => {
    const state = voice.current
    if (!state) return
    voice.current = null
    state.on = false
    state.off()
    if (alive.current) { setHearing(undefined); setClosing(true) }
    const heard = await bridge.stopListening().catch(() => 'failed' as const)
    if (alive.current) setClosing(false)
    const { onSpeaking: done, onSpeech: write, onAlert: warn, t: text } = latest.current
    // 停不下来或出错时，已经显示的字照样留着。
    if (heard === 'failed') { if (alive.current) warn(text('dispatch.mic.failed')) }
    else write(state.tail, joinSpeech(state.base, heard.text || state.heard).slice(state.base.length))
    done(false)
    if (alive.current) setCaretEnd(n => n + 1)
  }, [bridge])
  // 切群、离开页面时停下，听到的字留在原来那个群的草稿里。
  useEffect(() => { alive.current = true; return () => { alive.current = false; void finish() } }, [finish])
  const [, setClock] = useState(0)
  useEffect(() => {
    if (hearing === undefined) return
    const timer = setInterval(() => setClock(n => n + 1), 1000)
    // 录音中按 Esc 先停录音，比页面上一层层关的那套先收到。
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (!isEscape(event) || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      event.preventDefault()
      void finish()
    }
    document.addEventListener('keydown', keydown, true)
    return () => { clearInterval(timer); document.removeEventListener('keydown', keydown, true) }
  }, [hearing, finish])

  /** 附件：回形针、粘贴截图；拖进来的由整页接住。 */
  const picker = useRef<HTMLInputElement>(null)
  const pasted = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const list = Array.from(event.clipboardData.files)
    // 从网页、表格里复制的内容常常同时带图和字，这时照常贴字。
    if (list.length === 0 || event.clipboardData.types.includes('text/html')) return
    event.preventDefault()
    onAttach(list)
  }

  /** 超长时不发也不截，全文留在输入框里；附件还在存或在听的时候先不发。 */
  const length = draft.trim().length, tooLong = length > maxGroupText
  const saving = moving || files.some(item => !item.file)
  // 录音中、等最终文字（包括切走前没等完的那次）、附件正在转存时都锁住，免得回来的盖掉新写、新选的。
  const locked = speaking || hearing !== undefined || starting || closing || moving
  const stop = stale ?? blocked
  const canSend = (length > 0 || files.length > 0) && !tooLong && !saving && !locked && stop === undefined && !opening
  const submit = () => { if (!canSend) return; onSend(); setMention(undefined); input.current?.focus({ preventScroll: true }) }
  const keydown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法选词时的回车只是上屏，不算发送，也不算选人。
    if (isComposing(event)) return
    if (options.length > 0 && mention) {
      const move = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      if (move) setMention({ ...mention, pick: (mention.pick + move + options.length) % options.length })
      else if (event.key === 'Enter' || event.key === 'Tab') name(options[mention.pick] ?? options[0]!, mention.start, mention.end)
      else if (isEscape(event)) setMention(undefined)
      else return
      event.preventDefault()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    event.preventDefault()
    submit()
  }

  return <>
    {(tooLong || error) && <p className={css.alert} role="alert">{tooLong ? t('dispatch.say.tooLong', { max: maxGroupText, n: length }) : error}
      {!tooLong && onHere && <button type="button" className={page.btn} disabled={locked || saving || opening} onClick={() => { onHere(); input.current?.focus({ preventScroll: true }) }}>{t('dispatch.sayTo.here')}</button>}</p>}
    {stop !== undefined && <p id={blockedId} className={css.alert} data-wait="" role="status">{stop}
      {ways.map(way => <button key={way.label} type="button" className={page.btn} disabled={locked || saving} onClick={() => { way.onPick(); input.current?.focus({ preventScroll: true }) }}>{way.label}</button>)}</p>}
    <form className={css.composer} data-look={look ? '' : undefined} data-drop={drop ? '' : undefined} onSubmit={event => { event.preventDefault(); submit() }}>
      {options.length > 0 && mention && <ul id={listId} className={page.at} role="listbox" aria-label={t('dispatch.mention')}>{options.map((agent, index) =>
        // 按下时不让输入框失去焦点。
        <li key={agent} id={`${listId}-${agent}`} role="option" aria-selected={index === mention.pick} data-agent={agent} onMouseDown={event => { event.preventDefault(); name(agent, mention.start, mention.end) }}>
          <Ava who={agent} small t={t} />@{t(agentKeys[agent])}</li>)}</ul>}
      {drop && <p className={page.dropHint} aria-hidden="true">{t('dispatch.attach.drop')}</p>}
      {/* 录音、存附件的时候不换，免得字和文件落到别的事上。 */}
      <div className={css.target}><label htmlFor={`${noteId}-to`}>{t('dispatch.sayTo')}</label><select id={`${noteId}-to`} value={to} aria-describedby={place !== undefined ? `${noteId}-place` : undefined} disabled={locked || saving} onChange={event => { onTo(event.target.value); input.current?.focus({ preventScroll: true }) }}>
        {targets.map(item => <option key={item.id} value={item.id} disabled={item.off}>{item.label}</option>)}</select>{place !== undefined && <span id={`${noteId}-place`}>{place}</span>}</div>
      {files.length > 0 && <ul className={css.tray} aria-label={t('dispatch.attach.list')}>{files.map(item =>
        <Waiting key={item.local} item={item} bridge={bridge} t={t} onRemove={() => { onUnattach(item.local); input.current?.focus({ preventScroll: true }) }} />)}</ul>}
      <textarea ref={input} rows={1} aria-label={t('dispatch.say.label')} aria-describedby={note.length > 0 ? noteId : undefined} aria-autocomplete="list" aria-controls={options.length > 0 ? listId : undefined}
        aria-activedescendant={options.length > 0 && mention ? `${listId}-${options[mention.pick] ?? options[0]!}` : undefined}
        placeholder={hearing !== undefined ? t('dispatch.mic.placeholder') : placeholder} value={draft} readOnly={locked}
        onChange={event => typed(event.target.value, event.target.selectionStart)} onKeyDown={keydown} onPaste={pasted} onBlur={() => setMention(undefined)} />
      {note.length > 0 && <p id={noteId} className={css.sayNote}>{note.map(line => <span key={line}>{line}</span>)}</p>}
      <div className={css.tools}>
        <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={event => { onAttach(Array.from(event.target.files ?? [])); event.target.value = '' }} />
        <button type="button" className={page.tool} aria-label={t('dispatch.attach')} title={t('dispatch.attach')} disabled={moving || files.length >= maxGroupFiles} onClick={() => picker.current?.click()}><IconPaperclipOutlineMedium size={16} /></button>
        <button type="button" className={page.tool} aria-label={t('dispatch.mention')} title={t('dispatch.mention')} disabled={locked} onMouseDown={event => event.preventDefault()} onClick={call}><b className={css.atSign} aria-hidden="true">@</b></button>
        {hearing !== undefined
          ? <button type="button" className={page.tool} data-on="" aria-label={t('dispatch.mic.stop')} title={t('dispatch.mic.stop')} onClick={() => void finish()}><IconStopFillMedium size={12} /><time>{clipTime(Date.now() - hearing)}</time></button>
          : <button type="button" className={page.tool} aria-label={t('dispatch.mic.start')} title={t('dispatch.mic.start')} disabled={locked} onClick={() => void listen()}><IconMicrophoneOutlineMedium size={16} /></button>}
        <LookPick look={look} disabled={moving} t={t} onLook={onLook} />
        <button type="submit" className={page.btn} data-solid="" disabled={!canSend} aria-describedby={stop !== undefined ? blockedId : undefined} title={saving ? t('dispatch.attach.saving') : undefined}>{t(opening ? 'dispatch.thing.opening' : 'dispatch.say.send')}<kbd aria-hidden="true">↵</kbd></button>
      </div>
    </form>
  </>
}
