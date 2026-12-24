import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { LimitsView, ProjectBridge } from '../../shared/project.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { useAct } from './DispatchProject.tsx'
import { fromWan, wanText } from './monitor/project-view.ts'
import page from './DispatchPage.module.css'
import css from './DispatchProject.module.css'

/** 用量上限：每天、每件事最多多少万，空着不限；到线不再开始新的活，先问他。 */
const fields = ['day', 'task'] as const
export function LimitsForm({ root, limits, unread, bridge, t, onSaved }: { root: string; limits: LimitsView; /** 现在的上限没读出来：空着的格子不等于不限，不给改。 */ unread?: boolean; bridge: ProjectBridge; t: WorkbenchText; onSaved?: (() => void) | undefined }) {
  // 他没动过的那一格一直照现在的上限写，不然只改一项会把另一项清掉。
  const [typed, setTyped] = useState<Partial<Record<typeof fields[number], string>>>({}), valueOf = (field: typeof fields[number]) => typed[field] ?? (limits[field] === undefined ? '' : wanText(limits[field]))
  const [bad, setBad] = useState<string>(), [saved, setSaved] = useState(false), note = useId(), { busy, error, act } = useAct(t)
  const save = (event: FormEvent) => {
    event.preventDefault()
    const day = fromWan(valueOf('day')), task = fromWan(valueOf('task'))
    setBad(day === null ? 'day' : task === null ? 'task' : undefined)
    if (day === null || task === null) return
    act(() => bridge.setLimits(root, { ...(day === undefined ? {} : { day }), ...(task === undefined ? {} : { task }) }), () => { setSaved(true); onSaved?.() })
  }
  if (unread) return <section className={css.limits} aria-label={t('project.limits')}><h4>{t('project.limits')}</h4><p className={css.why} role="status">{t('project.limits.unread')}</p></section>
  return <form className={css.limits} noValidate aria-label={t('project.limits')} onSubmit={save}><h4>{t('project.limits')}</h4>
    <Usual limits={limits} t={t} />
    {fields.map(field => <label key={field}><span>{t(`project.limits.${field}`)}</span><input className={css.input} inputMode="decimal" data-limit={field} placeholder={t('project.limits.free')} aria-invalid={bad === field ? true : undefined} aria-describedby={note} value={valueOf(field)} onChange={event => { setTyped({ ...typed, [field]: event.target.value }); setBad(undefined); setSaved(false) }} /><span>{t('project.limits.unit')}</span></label>)}
    <p id={note} className={bad || error ? css.alert : css.dim} role={bad || error ? 'alert' : undefined}>{bad ? t('project.limits.bad') : error ?? t('project.limits.note')}</p>
    <div className={css.acts}><button type="submit" className={page.btn} disabled={busy}>{t('project.limits.save')}</button>{saved && <span className={css.dim} role="status">{t('project.limits.saved')}</span>}</div>
  </form>
}
/** 平时用多少，填数时好有个底。 */
const Usual = ({ limits: { usual }, t }: { limits: LimitsView; t: WorkbenchText }) => usual ? <p className={css.dim}>{t('project.limits.usual', { day: wanText(usual.day), task: wanText(usual.task) })}</p> : null

interface LimitCardProps { root: string; limits: LimitsView; /** 同步骤卡：这个项目叫上线还是交付。 */ go: string; bridge: ProjectBridge; t: WorkbenchText; /** 点的时候情形已经变了：重新读一遍。 */ onStale: () => void }
/** 到线的提示卡，在说话框上面。换成另一件事的卡就从头画：正展开的填数框收起来，免得他以为还是在给刚才那件加。 */
export function LimitCard(props: LimitCardProps) {
  const { hit } = props.limits, [stale, setStale] = useState(false)
  return hit ? <HitCard key={`${hit.kind}:${hit.task ?? ''}`} {...props} hit={hit} stale={stale} setStale={setStale} /> : null
}
/** 几个按钮一样重，不劝他多花。点了「今天先停」收成一行。 */
function HitCard({ root, limits, hit, go, bridge, t, onStale, stale, setStale }: LimitCardProps & { hit: NonNullable<LimitsView['hit']>; stale: boolean; setStale: (stale: boolean) => void }) {
  const { busy, error, act } = useAct(t), [form, setForm] = useState<'more' | 'change'>(), [more, setMore] = useState('50'), [bad, setBad] = useState(false), card = useRef<HTMLElement>(null), amount = useRef<HTMLInputElement>(null)
  useEffect(() => { if (form === 'more') amount.current?.focus() }, [form])
  // 展开的几格在下面：只滚装着这张卡的那一小块，让「存好」「加上」露出来。
  useEffect(() => { const box = card.current?.closest<HTMLElement>('[data-extras]'), last = card.current?.querySelector('form')?.getBoundingClientRect(); if (form && box && last) box.scrollTop += Math.max(0, last.bottom + 12 - box.getBoundingClientRect().bottom) }, [form])
  /** 只对他看到的这张卡算数。 */
  const choose = (tokens: number, done?: () => void) => { setStale(false); act(async () => { const answer = await bridge.limitMore(root, hit, tokens); if (answer.state === 'changed') { setStale(true); onStale() } return answer }, done, () => {}) }
  const add = (event: FormEvent) => { event.preventDefault(); const tokens = fromWan(more); setBad(!tokens); if (tokens) choose(tokens) }
  const title = hit.kind === 'task' ? t('project.limit.task', { title: hit.title ?? '' }) : t(`project.limit.${hit.kind}`)
  // 已经放行、还没用掉：没有要他点的了，只说接下来怎么做。
  if (hit.go && !hit.put) return <section className={css.card} data-tone="plain" data-limit-card={hit.kind} aria-label={title}><h4>{title}</h4>{hit.held !== undefined && <p>{t('project.limit.held', { held: hit.held })}</p>}<p role="status">{t(`project.limit.gone.${hit.go}`)}</p></section>
  return <section ref={card} className={css.card} data-tone={hit.put || hit.idle ? 'plain' : undefined} data-limit-card={hit.kind} aria-label={title}><h4>{title}</h4>
    <p>{hit.kind === 'unread' ? t('project.limit.unreadLine') : t('project.limit.line', { used: wanText(hit.used), max: wanText(hit.max) })}{hit.put ? t('project.limit.put') : hit.held !== undefined && t('project.limit.held', { held: hit.held })}</p>
    {!hit.put && <p className={css.dim}>{t('project.limit.still', { go })}</p>}
    <div className={css.acts}>{hit.kind === 'unread' ? <button type="button" className={page.btn} disabled={busy} onClick={() => choose(1)}>{t('project.limit.go')}</button> : <>
      <button type="button" className={page.btn} aria-expanded={form === 'more'} disabled={busy} onClick={() => setForm(form === 'more' ? undefined : 'more')}>{t(hit.kind === 'task' ? 'project.limit.moreTask' : 'project.limit.more')}</button>
      <button type="button" className={page.btn} aria-expanded={form === 'change'} disabled={busy} onClick={() => setForm(form === 'change' ? undefined : 'change')}>{t('project.limit.change')}</button></>}
      {!hit.put && <button type="button" className={page.btn} disabled={busy} onClick={() => choose(0, () => setForm(undefined))}>{t('project.limit.stop')}</button>}</div>
    {form === 'more' && <form className={css.form} noValidate onSubmit={add}><Usual limits={limits} t={t} /><label htmlFor="limit-more">{t('project.limit.moreLabel')}</label><input ref={amount} id="limit-more" className={css.input} style={{ flex: '0 1 90px' }} inputMode="decimal" aria-invalid={bad ? true : undefined} value={more} onChange={event => { setMore(event.target.value); setBad(false) }} /><button type="submit" className={page.btn} disabled={busy}>{t('project.limit.add')}</button>{bad && <p className={css.alert} role="alert">{t('project.limits.bad')}</p>}</form>}
    {form === 'change' && <LimitsForm root={root} limits={limits} bridge={bridge} t={t} />}
    {stale && <p className={css.why} role="alert">{t('project.limit.changed')}</p>}
    {error && <p className={css.alert} role="alert">{error}</p>}
  </section>
}
