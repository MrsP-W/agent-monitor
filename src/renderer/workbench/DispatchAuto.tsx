import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { maxCheckText, maxFixes, maxGroupText, maxRules, type AutoDraft, type AutoRule, type DispatchBridge, type GroupThing } from '../../shared/dispatch.ts'
import { IconChevronLeftOutlineMedium, IconPlusOutlineMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { DISPATCH_REFRESH_MS, Tag } from './DispatchParts.tsx'
import { useForeground } from './foreground.ts'
import { blankForm, checkExamples, draftOf, firstRun, formOf, formProblem, markAutoSeen, resetAutoSeen, resultLive, resultTag, resultTagText, resultText, resultUrgent, stoppedAs, whenText, type AutoForm } from './monitor/auto-view.ts'
import { isEscape } from './monitor/keys.ts'
import { itemOf, keepNotes, listOf, noteChanged, noteFailed, useNotes, wordOf } from './monitor/notes.ts'
import page from './DispatchPage.module.css'
import css from './DispatchAuto.module.css'

type AutoBridge = Pick<DispatchBridge, 'rules' | 'saveRule' | 'pauseRule' | 'removeRule' | 'runRule' | 'project'>
/** 一份没存的草稿：dirty 是他动过，unsaved 是存过一次没存上，restored 是重开后放回来的，表单自己出现时不抢焦点。 */
interface Draft { form: AutoForm; dirty?: boolean | undefined; unsaved?: boolean | undefined; restored?: true | undefined }
/** 新加的那一条的草稿放在这个位置，改的放在各自规则的 id 下。 */
const NEW = ''
/**
 * 一个群记着的：上次读到的规则、每条规则（和新加的那条）各自的草稿、现在开着哪一份、正在存哪一份、展开着的输出。
 * 按群的 key 分开，换群、换页回来都还在，也不会串。
 */
interface Kept { rules?: AutoRule[] | undefined; drafts: Map<string, Draft>; open?: string | undefined; saving?: string | undefined; shown: ReadonlySet<string> }
const memory = new Map<string, Kept>()
const watchers = new Set<() => void>()
const placeOf = (key: string) => `auto:${key}` as const
const keptOf = (key: string): Kept => { let kept = memory.get(key); if (!kept) memory.set(key, kept = { drafts: new Map(), shown: new Set() }); return kept }
/** 收起开着的那一份：动过或没存上的留着，原样没动的不留。 */
function leave(kept: Kept) {
  const draft = kept.open !== undefined ? kept.drafts.get(kept.open) : undefined
  if (draft && !draft.dirty && !draft.unsaved && kept.saving !== kept.open) kept.drafts.delete(kept.open!)
  kept.open = undefined
}
keepNotes('auto', {
  read: key => {
    const kept = memory.get(key), drafts = [...kept?.drafts ?? []].filter(([, draft]) => draft.dirty || draft.unsaved).map(([slot, { form, unsaved }]) => ({ slot, form, ...(unsaved && { unsaved }) }))
    return drafts.length > 0 ? { drafts, ...(drafts.some(draft => draft.slot === kept!.open) && { open: kept!.open }) } : null
  },
  put: (key, value) => {
    const drafts = listOf(value.drafts, (item): [string, Draft] | undefined => {
      const slot = wordOf(item.slot), form = itemOf(item.form), kind = form?.kind, time = wordOf(form?.time), text = wordOf(form?.text), command = wordOf(form?.command)
      if (slot === undefined || (kind !== 'say' && kind !== 'check') || time === undefined || text === undefined || command === undefined) return undefined
      return [slot, { form: { ...(slot !== NEW && { id: slot }), kind, time, text, command }, dirty: true, unsaved: item.unsaved === true || undefined, restored: true }]
    })
    if (drafts.length === 0) return
    const kept = keptOf(key)
    kept.drafts = new Map([...drafts, ...kept.drafts])
    kept.open ??= drafts.find(([slot]) => slot === value.open)?.[0]
    for (const watcher of watchers) watcher()
  },
})
export function resetAutoMemory() { memory.clear(); resetAutoSeen() }

/**
 * 自动开工：这个群每天到点自己做的事。占着聊天的位置，和「看改动」一样从群头进、左上角回。
 * 规则跟着群清单同样的节奏重读，正在检查、正在干的结果自己会变。
 */
export function DispatchAuto({ group, bridge, t, now, thingOf, onThing, onBack }: {
  group: { key: string; name: string }; bridge: AutoBridge; t: WorkbenchText; now: number
  /** 自动开的那件事现在怎样；已经不在了就没有，也就不给点。 */
  thingOf: (key: string) => GroupThing | undefined
  /** 去那件事；changes 是直接进它的「看改动」。 */
  onThing: (key: string, changes: boolean) => void; onBack: () => void
}) {
  const key = group.key, kept = keptOf(key)
  const [, redraw] = useState(0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // 离开这一页时还没回来的请求，回来后落在记着的那份上：开着的页面不管是不是发请求的那一个，都跟着重画。
  useEffect(() => { const mine = () => redraw(count => count + 1); watchers.add(mine); return () => { watchers.delete(mine) } }, [])
  const update = useCallback((change: (kept: Kept) => void) => { change(keptOf(key)); noteChanged(placeOf(key)); for (const watcher of watchers) watcher() }, [key])
  useNotes(bridge.project)
  const lost = noteFailed(placeOf(key))
  /** 读不出来：上次读到的还留着看。 */
  const [unread, setUnread] = useState(false)
  /** 正在做的那个动作，和没做成的那一条。 */
  const [doing, setDoing] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const [removing, setRemoving] = useState<string>()

  // 定时重读和各个动作的返回可能交错：只认最后发出去的那一次，晚到的旧结果不盖掉新的。
  const asked = useRef(0), applied = useRef(0)
  const land = useCallback((turn: number, list: AutoRule[] | null) => {
    if (turn < applied.current) return false
    applied.current = turn
    // 规则已经不在了的草稿不留；正开着的那一份留着，好告诉他存不上。
    if (list) update(now => { now.rules = list; for (const id of now.drafts.keys()) if (id !== NEW && id !== now.open && id !== now.saving && !list.some(rule => rule.id === id)) now.drafts.delete(id) })
    return true
  }, [update])
  const foreground = useForeground()
  useEffect(() => {
    if (!foreground) return
    let live = true
    const load = () => { const turn = ++asked.current; void bridge.rules(key).then(list => { if (live && land(turn, list)) setUnread(list === null) }, () => { if (live && turn >= applied.current) setUnread(true) }) }
    load()
    const timer = setInterval(load, DISPATCH_REFRESH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [bridge, key, foreground, land])
  /** 做一个动作；返回有没有做成。 */
  const act = async (call: () => Promise<AutoRule[] | null>) => {
    const turn = ++asked.current
    const list = await call().catch(() => null)
    land(turn, list)
    return list !== null
  }
  const each = async (id: string, call: () => Promise<AutoRule[] | null>) => {
    if (doing !== undefined) return
    setDoing(id); setFailed(undefined)
    const ok = await act(call)
    if (!alive.current) return
    setDoing(undefined)
    if (!ok) setFailed(id)
    return ok
  }

  const rules = kept.rules, slot = kept.open, draft = slot !== undefined ? kept.drafts.get(slot) : undefined, form = draft?.form
  const full = (rules?.length ?? 0) >= maxRules
  const setForm = (change: (form: AutoForm) => AutoForm) => update(now => { const mine = now.open !== undefined ? now.drafts.get(now.open) : undefined; if (mine) { mine.form = change(mine.form); mine.dirty = true; mine.unsaved = undefined } })
  /** 打开一份：别的那份先收起（填过的留着），这一份有草稿就接着填。 */
  const start = (to: string, make: () => AutoForm, kind?: AutoDraft['kind']) => {
    setRemoving(undefined); setFailed(undefined)
    update(now => {
      leave(now)
      const had = now.drafts.get(to)
      if (!had) now.drafts.set(to, { form: make() })
      else { had.restored = undefined; if (kind !== undefined && now.saving !== to) had.form = { ...had.form, kind } }
      now.open = to
    })
  }
  const problem = form ? formProblem(form, t) : undefined
  /** 改的那一条已经不在了（在别处删了）：填的内容留着，说明存不上。 */
  const gone = form !== undefined && slot !== NEW && rules !== undefined && !rules.some(rule => rule.id === slot)
  const save = async () => {
    if (!draft || slot === undefined || problem !== undefined || kept.saving !== undefined) return
    const filled = draft.form
    update(now => { now.saving = slot })
    const ok = await act(() => filled.id === undefined ? bridge.saveRule(key, draftOf(filled)) : bridge.saveRule(key, draftOf(filled), filled.id))
    // 正在存记在群上：这会儿他离开再回来，按钮也还点不了。存上了才清掉这份草稿，没存上原样留着。
    update(now => {
      now.saving = undefined
      const mine = now.drafts.get(slot)
      if (!mine) return
      if (!ok) mine.unsaved = true
      else if (mine.form === filled) { now.drafts.delete(slot); if (now.open === slot) now.open = undefined }
    })
    if (ok) noteChanged(placeOf(key), true)
  }
  /** 改的那一条在原位展开；新加的，或改的那条已经不在列表里了，放在列表下面。 */
  const inRow = form !== undefined && slot !== NEW && !gone && rules !== undefined
  /** 被表单盖住的那一条，结果他看不到。 */
  const covered = inRow ? slot : undefined
  // 页面在前台、结果真的显示出来了，才算他看过。
  useEffect(() => { if (foreground && rules) markAutoSeen(key, rules, covered) }, [foreground, rules, covered, key])

  const formBox = form && <RuleForm quiet={draft?.restored === true} lost={lost && draft?.dirty === true} form={form} t={t} now={now} saving={kept.saving === slot} locked={kept.saving !== undefined} paused={rules?.find(rule => rule.id === slot)?.paused === true} problem={problem}
    error={draft?.unsaved ? t(gone ? 'dispatch.auto.form.gone' : 'dispatch.auto.form.failed', { n: maxRules }) : undefined}
    onChange={setForm} onSave={() => void save()} onCancel={() => update(now => { if (now.open !== undefined) now.drafts.delete(now.open); now.open = undefined })} />
  const adds = (first: boolean) => <div className={css.adds}>
    {(['say', 'check'] as const).map(kind => <button type="button" key={kind} className={page.btn} data-solid={first && kind === 'say' ? '' : undefined} disabled={full} onClick={() => start(NEW, () => blankForm(kind), kind)}>
      <IconPlusOutlineMedium size={12} />{t(`dispatch.auto.add.${kind}`)}</button>)}
    {full && <span>{t('dispatch.auto.full', { n: maxRules })}</span>}
  </div>

  return <section className={page.chat} aria-label={t('dispatch.auto.of', { name: group.name })}>
    <header className={page.cHead}>
      <button type="button" className={page.back} data-always="" aria-label={t('dispatch.auto.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.auto.of', { name: group.name })}</h2>
    </header>
    <div className={css.auto}>
      <p className={css.intro}>{t(rules && rules.length === 0 ? 'dispatch.auto.empty' : 'dispatch.auto.intro')}</p>
      {unread && <p className={css.bad} role="status">{t(rules ? 'dispatch.auto.unreadKept' : 'dispatch.auto.unread')}</p>}
      {!rules && !unread && <p className={css.wait}>{t('dispatch.detailLoading')}</p>}
      {rules && rules.length > 0 && <ul className={css.rules} aria-label={t('dispatch.auto.list')}>{rules.map(rule =>
        <RuleRow key={rule.id} rule={rule} now={now} t={t} editing={inRow && slot === rule.id ? formBox : undefined} drafted={kept.drafts.has(rule.id)} busy={doing === rule.id} locked={doing !== undefined} failed={failed === rule.id} asking={removing === rule.id}
          shown={kept.shown.has(rule.id)} onShown={() => update(now => { const next = new Set(now.shown); if (!next.delete(rule.id)) next.add(rule.id); now.shown = next })}
          thingOf={thingOf} onThing={onThing}
          onPause={() => void each(rule.id, () => bridge.pauseRule(key, rule.id, !rule.paused))} onRun={() => void each(rule.id, () => bridge.runRule(key, rule.id))}
          onEdit={() => start(rule.id, () => formOf(rule))} onRemoveAsk={on => { setFailed(undefined); setRemoving(on ? rule.id : undefined) }}
          onRemove={() => void each(rule.id, () => bridge.removeRule(key, rule.id)).then(ok => { if (ok) { setRemoving(undefined); update(now => { now.drafts.delete(rule.id); if (now.open === rule.id) now.open = undefined }) } })} />)}</ul>}
      {rules && !(form !== undefined && slot === NEW) && adds(rules.length === 0)}
      {!inRow && formBox}
    </div>
  </section>
}

function RuleRow({ rule, now, t, editing, drafted, busy, locked, failed, asking, shown, onShown, thingOf, onThing, onPause, onRun, onEdit, onRemoveAsk, onRemove }: {
  rule: AutoRule; now: number; t: WorkbenchText
  /** 正在改这一条时，是它的表单，在原位展开；busy 这一条的动作还没回来；locked 别的动作还没回来。 */
  editing: ReactNode; /** 这一条有改到一半没存的内容。 */ drafted: boolean; busy: boolean; locked: boolean; failed: boolean; asking: boolean; shown: boolean; onShown: () => void
  thingOf: (key: string) => GroupThing | undefined; onThing: (key: string, changes: boolean) => void
  onPause: () => void; onRun: () => void; onEdit: () => void; onRemoveAsk: (on: boolean) => void; onRemove: () => void
}) {
  const last = rule.last, outId = useId(), keep = useRef<HTMLButtonElement>(null), remove = useRef<HTMLButtonElement>(null), asked = useRef(false)
  // 焦点先落在「先留着」上，免得一下回车就删了；收起后放回原来的按钮。
  useEffect(() => {
    if (asking) keep.current?.focus({ preventScroll: true })
    else if (asked.current) remove.current?.focus({ preventScroll: true })
    asked.current = asking
  }, [asking])
  const what = rule.kind === 'say' ? rule.text : rule.command
  const thing = last?.thing !== undefined ? thingOf(last.thing) : undefined
  const live = resultLive(last), as = last && stoppedAs(last, thing), urgent = last !== undefined && resultUrgent(last.state)
  /** 有改动等他看、那件事还开着：直接进它的「看改动」。 */
  const toChanges = last?.state === 'review' && thing?.state === 'open'
  if (editing) return <li className={css.rule} data-editing="" aria-label={t('dispatch.auto.rule', { time: rule.time, what })}>{editing}</li>
  return <li className={css.rule} data-paused={rule.paused ? '' : undefined} aria-label={t('dispatch.auto.rule', { time: rule.time, what })}>
    <span className={css.time}>{rule.time}</span>
    <p className={css.what}><b>{t(`dispatch.auto.kind.${rule.kind}`)}</b>{rule.kind === 'say' ? rule.text : <code>{rule.command}</code>}</p>
    <p className={css.next}>{rule.paused ? t('dispatch.auto.paused') : rule.next !== undefined ? t('dispatch.auto.next', { when: whenText(rule.next, now, t) }) : t('dispatch.auto.nextUnknown')}</p>
    <div className={css.last}>
      {!last ? <p className={css.lastRow}><b>{t('dispatch.auto.last')}</b>{t('dispatch.auto.never')}</p> : <>
        <p className={css.lastRow} data-state={last.state}><b>{t('dispatch.auto.last')}</b><Tag s={as === 'merged' ? 'done' : resultTag(last.state)}>{resultTagText(last, t, as)}</Tag>
          <span>{resultText(last, t, as)}</span><time>{whenText(last.at, now, t)}</time>
          {last.thing !== undefined && thing && <button type="button" className={urgent ? page.btn : css.link} data-solid={urgent ? '' : undefined} onClick={() => onThing(last.thing!, toChanges)}>{t(toChanges ? 'dispatch.auto.toChanges' : 'dispatch.auto.toThing', { title: thing.title })}</button>}
          {last.text && last.text !== resultText(last, t, as) && <button type="button" className={css.link} aria-expanded={shown} aria-controls={shown ? outId : undefined} onClick={onShown}>{t(shown ? 'dispatch.auto.textHide' : 'dispatch.auto.textShow')}</button>}</p>
        {last.text && last.text !== resultText(last, t, as) && shown && <pre id={outId} className={css.out} tabIndex={0}>{last.text}</pre>}</>}
    </div>
    {asking ? <div className={css.ask} role="alertdialog" aria-label={t('dispatch.auto.removeAsk')} onKeyDown={event => { if (isEscape(event)) { event.preventDefault(); if (!busy) onRemoveAsk(false) } }}>
      <p>{t('dispatch.auto.removeAsk')}</p>
      <button type="button" className={page.btn} data-danger="" disabled={locked} onClick={onRemove}>{t(busy ? 'dispatch.auto.removing' : 'dispatch.auto.removeYes')}</button>
      <button ref={keep} type="button" className={page.btn} disabled={busy} onClick={() => onRemoveAsk(false)}>{t('dispatch.auto.removeNo')}</button>
      {failed && <span className={css.bad} role="status">{t('dispatch.auto.failed')}</span>}
    </div> : <div className={css.acts}>
      <button type="button" className={page.btn} data-quiet="" disabled={locked} onClick={onPause}>{t(rule.paused ? 'dispatch.auto.resume' : 'dispatch.auto.pause')}</button>
      <button type="button" className={page.btn} data-quiet="" disabled={locked || live} title={live ? t('dispatch.auto.runLive') : undefined} onClick={onRun}>{t('dispatch.auto.run')}</button>
      <button type="button" className={page.btn} data-quiet="" onClick={onEdit}>{t(drafted ? 'dispatch.auto.editDraft' : 'dispatch.auto.edit')}</button>
      <button ref={remove} type="button" className={page.btn} data-quiet="" disabled={locked} onClick={() => onRemoveAsk(true)}>{t('dispatch.auto.remove')}</button>
      {failed && <span role="status">{t('dispatch.auto.failed')}</span>}
    </div>}
  </li>
}

const KINDS: readonly AutoDraft['kind'][] = ['say', 'check']
function RuleForm({ form, quiet, lost, t, now, saving, locked, paused, problem, error, onChange, onSave, onCancel }: {
  form: AutoForm; /** 重开后自己放回来的：出现时不抢焦点。 */ quiet: boolean; /** 填的内容没存住，和「存上这条」没成不是一回事。 */ lost: boolean; t: WorkbenchText; now: number
  /** saving 这一份正在存；locked 有一份正在存，这会儿都不能再存；paused 改的那一条暂停着。 */
  saving: boolean; locked: boolean; paused: boolean; problem: string | undefined
  /** 上一次没存上的说明。 */
  error: string | undefined
  onChange: (change: (form: AutoForm) => AutoForm) => void; onSave: () => void; onCancel: () => void
}) {
  const why = useId(), box = useRef<HTMLFormElement>(null)
  // 一打开就能填；换着改另一条时也回到第一格。
  useEffect(() => { if (quiet) return; box.current?.querySelector<HTMLElement>('input[type="time"]')?.focus({ preventScroll: true }); box.current?.scrollIntoView?.({ block: 'nearest' }) }, [form.id])
  const kindKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const next = form.kind === 'say' ? 'check' : 'say'
    onChange(now => ({ ...now, kind: next }))
    event.currentTarget.querySelector<HTMLElement>(`[data-kind="${next}"]`)?.focus({ preventScroll: true })
  }
  const title = t(form.id === undefined ? 'dispatch.auto.form.add' : 'dispatch.auto.form.edit')
  const first = paused ? undefined : firstRun(form.time, now), firstId = useId(), firstText = paused ? t('dispatch.auto.form.firstPaused') : first !== undefined ? t('dispatch.auto.form.first', { when: whenText(first, now, t) }) : undefined
  return <form ref={box} className={css.form} aria-label={title} onSubmit={event => { event.preventDefault(); onSave() }}>
    <h3>{title}</h3>
    <div className={css.kinds} role="radiogroup" aria-label={t('dispatch.auto.form.kind')} onKeyDown={kindKey}>{KINDS.map(kind =>
      <button type="button" key={kind} role="radio" aria-checked={form.kind === kind} tabIndex={form.kind === kind ? 0 : -1} data-kind={kind} disabled={saving} onClick={() => onChange(now => ({ ...now, kind }))}>{t(`dispatch.auto.add.${kind}`)}</button>)}</div>
    <div className={css.timeRow}><label className={css.field}><span>{t('dispatch.auto.form.time')}</span>
      <input type="time" required value={form.time} disabled={saving} aria-describedby={firstText !== undefined ? firstId : undefined} onChange={event => onChange(now => ({ ...now, time: event.target.value }))} /></label>
      {firstText !== undefined && <p id={firstId}>{firstText}</p>}</div>
    {form.kind === 'say' ? <label className={css.field}><span>{t('dispatch.auto.form.text')}</span>
      <textarea rows={3} maxLength={maxGroupText} placeholder={t('dispatch.auto.form.textHint')} value={form.text} disabled={saving} onChange={event => onChange(now => ({ ...now, text: event.target.value }))} /></label>
      : <><label className={css.field}><span>{t('dispatch.auto.form.command')}</span>
        <input type="text" data-code="" maxLength={maxCheckText} spellCheck={false} autoCapitalize="off" autoCorrect="off" placeholder={t('dispatch.auto.form.commandHint')} value={form.command} disabled={saving} onChange={event => onChange(now => ({ ...now, command: event.target.value }))} /></label>
        <div className={css.eg} role="group" aria-label={t('dispatch.auto.form.examples')}><span aria-hidden="true">{t('dispatch.auto.form.examples')}</span>
          {checkExamples.map(command => <button type="button" key={command} disabled={saving} aria-label={t('dispatch.auto.form.example', { command })} onClick={() => onChange(now => ({ ...now, command }))}>{command}</button>)}</div></>}
    <ul className={css.rulesOf} aria-label={t('dispatch.auto.promise')}>
      <li>{t('dispatch.auto.promise.copy')}</li><li>{t('dispatch.auto.promise.permit')}</li><li>{t('dispatch.auto.promise.asleep')}</li>
      {form.kind === 'check' && <li>{t('dispatch.auto.promise.check', { n: maxFixes })}</li>}
    </ul>
    <div className={css.fRow}>
      <button type="submit" className={page.btn} data-solid="" disabled={locked || problem !== undefined} aria-describedby={why}>{t(saving ? 'dispatch.auto.form.saving' : 'dispatch.auto.form.save')}</button>
      <button type="button" className={page.btn} disabled={saving} onClick={onCancel}>{t('dispatch.auto.form.cancel')}</button>
      <span id={why} data-s={error !== undefined ? 'bad' : undefined} role={error !== undefined ? 'alert' : undefined}>{error ?? problem ?? ''}</span>
    </div>
    {lost && <p className={css.bad} role="alert">{t('dispatch.notes.lost')}</p>}
  </form>
}
