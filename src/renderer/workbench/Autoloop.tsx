import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { compareWaitingOrder } from '../../shared/waiting-order.ts'
import type { WorkbenchKey } from './locales/workbench.ts'
import type { AutoloopAnswerResult, AutoloopBridge, AutoloopCard, AutoloopSnapshot } from './monitor/model.ts'
export type { AutoloopBridge, AutoloopCard } from './monitor/model.ts'
import { focusWithoutRing } from '../primitives/focus.ts'
import { useModalLayer } from '../primitives/useModalLayer.ts'
import { useAppear } from '../motion.ts'
import css from './Autoloop.module.css'

type Text = (key: WorkbenchKey, params?: Record<string, unknown>) => string

type OpenCard = AutoloopCard & { serviceId: string }
type Outcome = { state: 'sending' } | { state: 'checking'; choice: number | null; answer: string | null } | { state: 'done' | 'answered' | 'failed'; message: string; summary?: string }
type Draft = { card: OpenCard; choice: number | undefined; text: string; origin?: string | undefined }
type Records = Record<string, { card: OpenCard; outcome: Outcome; origin?: string | undefined; hidden?: boolean }>
const cardKey = (card: OpenCard) => JSON.stringify([card.serviceId, card.id, card.version, card.digest])

const draftStorageKey = 'dsh-monitor-autoloop-drafts'
function readAnswerDrafts(): Record<string, string> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftStorageKey) ?? '{}')
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch { return {} }
}

export function useAutoloop(bridge: AutoloopBridge | undefined, t: Text, reveal: (id: number) => void, focus?: { id: number; sequence: number }) {
  const handled = (card: OpenCard, choice: number | null | undefined, words: string | null) => {
    const detail = (choice == null ? '' : card.options[choice]) || words
    return detail ? t(card.kind === 'ask' ? 'deck.replied' : 'deck.doneWith', { detail }) : t('deck.done')
  }
  const [snapshot, setSnapshot] = useState<AutoloopSnapshot>({ unconfigured: true, serviceId: null, running: false, cards: [] })
  const [records, setRecords] = useState<Records>({})
  const [draft, setDraft] = useState<Draft>()
  const confirming = useRef(new Set<string>())
  const revision = useRef(0)
  const accept = useCallback((value: AutoloopSnapshot | null) => {
    if (!value) return
    revision.current++
    setSnapshot(value)
    if (!value.running) return
    setRecords(previous => {
      let next = previous
      for (const [key, { card, outcome }] of Object.entries(previous)) {
        if (outcome.state !== 'checking') continue
        const current = value.cards.find(item => item.id === card.id)
        const stale = value.serviceId !== card.serviceId || (current && (current.version !== card.version || current.digest !== card.digest))
        const decision = value.recentCards?.find(item => item.id === card.id && item.digest === card.digest && item.version > card.version)
        let checked: Outcome
        if (stale) checked = { state: 'answered', message: t('chat.phase.unknown') }
        else if (current) checked = { state: 'failed', message: t('autoloop.retry') }
        else if (!decision) checked = { state: 'answered', message: t('autoloop.unconfirmed') }
        else if (decision.byOwner && decision.choice === outcome.choice && decision.answer === outcome.answer &&
          (card.kind === 'ask' || decision.acknowledged)) checked = { state: 'done', message: handled(card, outcome.choice, outcome.answer) }
        else checked = { state: 'answered', message: t('autoloop.otherDecision'), summary: t('deck.elsewhere') }
        if (next === previous) next = { ...previous }
        next[key] = { ...previous[key]!, outcome: checked }
      }
      return next
    })
  }, [t])
  useEffect(() => {
    if (!bridge) return
    let live = true
    const initial = revision.current
    void bridge.get().then(value => { if (live && revision.current === initial) accept(value) }, () => {})
    const stop = bridge.subscribe(accept)
    const stopFocus = bridge.onFocus(reveal)
    return () => { live = false; stop(); stopFocus() }
  }, [bridge, accept, reveal])
  const cards = useMemo(() => snapshot.serviceId === null ? [] : snapshot.cards.map(card => ({ ...card, serviceId: snapshot.serviceId! })), [snapshot])
  const [answerDrafts, setAnswerDrafts] = useState(readAnswerDrafts)
  useLayoutEffect(() => {
    try {
      if (Object.keys(answerDrafts).length) sessionStorage.setItem(draftStorageKey, JSON.stringify(answerDrafts))
      else sessionStorage.removeItem(draftStorageKey)
    } catch { /* 存储不可用时仍可在当前页面编辑。 */ }
  }, [answerDrafts])
  const current = useMemo(() => new Set(cards.map(cardKey)), [cards])
  useEffect(() => {
    if (!snapshot.running) return
    setAnswerDrafts(previous => Object.keys(previous).some(key => !current.has(key))
      ? Object.fromEntries(Object.entries(previous).filter(([key]) => current.has(key))) : previous)
  }, [current, snapshot.running])
  const retiredByOrigin = useMemo(() => {
    const retained = new Map<string, OpenCard | null>()
    for (const [key, entry] of Object.entries(records)) {
      if (entry.origin && !current.has(key)) retained.set(entry.origin, entry.hidden ? null : entry.card)
    }
    return retained
  }, [records, current])
  const sortByWaiting = useCallback((list: readonly OpenCard[]) => [...list].sort((a, b) => compareWaitingOrder(
    { at: a.createdAt, key: 'autoloop:' + String(a.id).padStart(12, '0') },
    { at: b.createdAt, key: 'autoloop:' + String(b.id).padStart(12, '0') },
  )), [])
  const waiting = useMemo(() => sortByWaiting(cards.filter(card => {
    const state = records[cardKey(card)]?.outcome.state
    return state !== 'done' && state !== 'answered'
  })), [cards, records, sortByWaiting])
  const shown = useMemo(() => {
    const waitingSet = new Set(waiting)
    const visible = [
      ...cards.filter(card => !records[cardKey(card)]?.hidden || waitingSet.has(card)),
      ...Object.entries(records).filter(([key, entry]) => !entry.hidden && !current.has(key)).map(([, entry]) => entry.card),
    ]
    return visible.sort((a, b) => {
      const wa = waitingSet.has(a)
      const wb = waitingSet.has(b)
      if (wa !== wb) return wa ? -1 : 1
      return compareWaitingOrder(
        { at: a.createdAt, key: 'autoloop:' + String(a.id).padStart(12, '0') },
        { at: b.createdAt, key: 'autoloop:' + String(b.id).padStart(12, '0') },
      )
    })
  }, [cards, current, records, waiting])
  const confirm = async () => {
    if (!bridge || !draft) return
    const { card, choice, text } = draft
    const key = cardKey(card)
    if (confirming.current.has(key)) return
    confirming.current.add(key)
    const save = (outcome: Outcome) => setRecords(previous => ({ ...previous, [key]: { card, outcome, origin: draft.origin } }))
    const words = text.trim()
    setDraft(undefined)
    save({ state: 'sending' })
    try {
      const result = await bridge.answer(card.id, choice, words || undefined, card.serviceId, card.version, card.digest)
        .catch((): AutoloopAnswerResult => ({ ok: false, reason: 'unknown' }))
      if (result.ok || result.reason === 'answered') setAnswerDrafts(previous => {
        const { [key]: removed, ...rest } = previous
        return removed === undefined ? previous : rest
      })
      if (!result.ok && result.reason === 'unknown') {
        save({ state: 'checking', choice: choice ?? null, answer: words || null })
        const prior = revision.current
        const checked = await bridge.get(true).catch(() => null)
        if (prior === revision.current) accept(checked)
        return
      }
      const picked = choice === undefined ? '' : card.options[choice] ?? ''
      if (result.ok) save({ state: 'done', summary: handled(card, choice, words), message: card.kind === 'notice' ? t(words ? 'autoloop.doneNoticeNote' : 'autoloop.doneNotice', { text: words })
        : picked && words ? t('autoloop.doneBoth', { option: picked, text: words }) : picked ? t('autoloop.doneChoice', { option: picked }) : t('autoloop.doneText', { text: words }) })
      else if (result.reason === 'answered') save({ state: 'answered', message: t('autoloop.answeredElsewhere'), summary: t('deck.elsewhere') })
      else if (result.reason === 'stale') {
        save({ state: 'failed', message: t('autoloop.stale') })
      }
      else {
        const reason = result.reason === 'network' ? t('autoloop.failNetwork')
          : result.reason === 'offline' ? t('autoloop.offline') : result.message || t('autoloop.failRejected')
        save({ state: 'failed', message: t('autoloop.failed', { reason }), summary: t('deck.failed', { reason: reason.split(/[，。\n]/u)[0] || reason }) })
      }
    } finally { confirming.current.delete(key) }
  }
  const cardState = useMemo(() => ({
    running: snapshot.running, records, current, retiredByOrigin, answerDrafts,
    edit: (card: OpenCard, text: string) => setAnswerDrafts(previous => ({ ...previous, [cardKey(card)]: text })),
    propose: (card: OpenCard, choice: number | undefined, text: string, origin?: string) => setDraft({ card, choice, text, origin }),
    dismiss: (card: OpenCard) => setRecords(previous => {
      const key = cardKey(card)
      const { [key]: entry, ...rest } = previous
      return entry && (entry.origin || current.has(key)) ? { ...rest, [key]: { ...entry, hidden: true } } : rest
    }),
  }), [snapshot.running, records, current, retiredByOrigin, answerDrafts])
  return {
    ...cardState, cardState, onlineService: snapshot.running ? snapshot.serviceId : null, available: bridge !== undefined && !snapshot.unconfigured, count: waiting.length, cards, waiting, shown, draft, focus,
    cancel: () => setDraft(undefined), confirm,
    reveal: (id = waiting[0]?.id ?? 0) => reveal(id),
  }
}
export type AutoloopState = ReturnType<typeof useAutoloop>

/** The mark for anything that waits on the owner. */
export function DecisionMark({ label }: { label: string }) {
  return <span className={css.mark} data-decision-mark="">{label}</span>
}

export function RequestCard({ card, t, state, focused, origin }: {
  card: OpenCard
  t: Text
  state: AutoloopState['cardState']
  origin?: string
  focused?: number | undefined
}) {
  const text = state.answerDrafts[cardKey(card)] ?? ''
  const root = useRef<HTMLElement>(null)
  useLayoutEffect(() => { if (focused !== undefined) root.current?.scrollIntoView?.({ block: 'nearest' }) }, [focused])
  const record = state.records[cardKey(card)]
  const outcome = record?.outcome
  const pending = state.current.has(cardKey(card))
  const locked = !pending || outcome?.state === 'checking' || outcome?.state === 'sending' || outcome?.state === 'done' || outcome?.state === 'answered'
  const propose = (button: HTMLButtonElement, choice?: number) => { if (!locked) { button.focus(); state.propose(card, choice, text, origin) } }
  return <article tabIndex={-1} ref={root} className={css.card} data-autoloop-card={card.id} data-focused={focused !== undefined ? '' : undefined} data-readonly={pending ? undefined : ''}>
    <header className={css.cardHead}>
      {pending && (!outcome || outcome.state === 'failed') ? <DecisionMark label={t(card.kind === 'ask' ? 'deck.ask' : 'deck.notice')} /> : <span />}
      <span className={css.cardNo}>#{card.id} {t(card.kind === 'ask' ? 'autoloop.kindAsk' : 'autoloop.kindNotice')}</span>
    </header>
    <h4 className={css.cardTitle}>{card.title}</h4>
    {card.text && <p className={css.cardText}>{card.text}</p>}
    {card.kind === 'ask' && <ol className={css.options}>{card.options.map((option, index) => <li key={index}>
      <button type="button" className={css.option} disabled={locked} data-recommended={card.recommend === index ? '' : undefined} onClick={event => propose(event.currentTarget, index)}>
        <b>{index + 1}</b><span>{option}</span>{card.recommend === index && <em>{t('autoloop.recommended')}</em>}
      </button>
    </li>)}</ol>}
    {!locked && <div className={css.reply}>
      <input type="text" className={css.replyInput} value={text} maxLength={4000} aria-label={t(card.kind === 'ask' ? 'autoloop.thought' : 'autoloop.note')}
        placeholder={t(card.kind === 'ask' ? 'autoloop.thought' : 'autoloop.note')} onChange={event => state.edit(card, event.target.value)} />
      {card.kind === 'ask'
        ? <button type="button" className={css.replySend} disabled={text.trim() === ''} onClick={event => propose(event.currentTarget)}>{t('autoloop.sendText')}</button>
        : <button type="button" className={css.replySend} onClick={event => propose(event.currentTarget)}>{t('autoloop.acknowledge')}</button>}
    </div>}
    {outcome && !record?.hidden && <p className={css.outcome} role="status" data-state={outcome.state}>
      <span>{outcome.state === 'sending' ? t('autoloop.sending') : outcome.state === 'checking' ? t('autoloop.checking') : outcome.message}</span>
      {outcome.state !== 'sending' && outcome.state !== 'checking' && <button type="button" onClick={() => state.dismiss(card)}>{t('autoloop.dismiss')}</button>}
    </p>}
    {!pending && outcome?.state === 'failed' && <p className={css.cardNote}>{t('autoloop.gone')}</p>}
  </article>
}

/** The left rail's count; quiet when the hub is not there. */
export function AutoloopCount({ state, t, onOpen, count: totalCount, nativeCount = 0 }: { count?: number; nativeCount?: number; state: AutoloopState; t: Text; onOpen: () => void }) {
  const count = totalCount ?? (state.count + nativeCount)
  if (count > 0) return <button type="button" className={css.count} data-autoloop-count={count} onClick={onOpen}><span key={count} data-tick="">{t('autoloop.count', { n: count })}</span></button>
  return !state.available || state.running ? null : <span className={css.offline} data-autoloop-offline="">{t('autoloop.offline')}</span>
}

/** The second look before anything is sent: which option, its words, and the owner's own words. */
export function AutoloopConfirm({ state, t }: { state: AutoloopState; t: Text }) {
  const dialog = useRef<HTMLDivElement>(null), veil = useAppear<HTMLDivElement>('veil'), sheet = useAppear<HTMLDivElement>('sheet', { ref: dialog })
  const draft = state.draft
  const returnCard = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (draft) returnCard.current = document.activeElement?.closest('article') ?? null
  }, [draft])
  useModalLayer(dialog, !!draft, state.cancel)
  useLayoutEffect(() => {
    if (!draft && returnCard.current && document.activeElement === document.body) {
      const target = returnCard.current.isConnected ? returnCard.current
        : document.querySelector<HTMLElement>('[data-monitor-region="stuck"] button')
      if (target) focusWithoutRing(target, { preventScroll: true })
    }
    if (!draft) returnCard.current = null
  }, [draft])
  if (!draft) return null
  const { card, choice, text } = draft
  const words = text.trim()
  return <div ref={veil} className={css.scrim} onClick={(event) => { if (event.target === event.currentTarget) state.cancel() }}>
    <div ref={sheet} className={css.dialog} role="dialog" aria-modal="true" aria-label={t(card.kind === 'notice' ? 'autoloop.confirmTitleNotice' : 'autoloop.confirmTitle')}>
      <h3>{t(card.kind === 'notice' ? 'autoloop.confirmTitleNotice' : 'autoloop.confirmTitle')}</h3>
      <p className={css.dialogCard}>#{card.id} {card.title}</p>
      {card.text && <p className={css.dialogCard}>{card.text.length > 240 ? card.text.slice(0, 240) + '…' : card.text}</p>}
      <dl>
        {card.kind === 'notice' ? <><dt>{t('autoloop.confirmAction')}</dt><dd>{t('autoloop.acknowledge')}</dd></>
          : choice !== undefined ? <><dt>{t('autoloop.confirmChoice', { n: choice + 1 })}</dt><dd>{card.options[choice]}</dd></>
            : <><dt>{t('autoloop.confirmAction')}</dt><dd>{t('autoloop.confirmTextOnly')}</dd></>}
        {words !== '' && <><dt>{t(card.kind === 'ask' ? 'autoloop.confirmThought' : 'autoloop.confirmNote')}</dt><dd>{words}</dd></>}
      </dl>
      <p className={css.dialogHint}>{t('autoloop.confirmHint')}</p>
      <div className={css.dialogActions}>
        <button type="button" data-modal-autofocus="" onClick={state.cancel}>{t('autoloop.cancel')}</button>
        <button type="button" data-primary="" onClick={() => { void state.confirm() }}>{t('autoloop.confirmSend')}</button>
      </div>
    </div>
  </div>
}
