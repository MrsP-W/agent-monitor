import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { acceptCount, acceptOrder, type Acceptance, type Criterion, type Proof } from '../../shared/acceptance.ts'
import { IconCheckOutlineMedium, IconChevronRightOutlineMedium, IconClockOutlineMedium, IconCloseOutlineMedium, IconQuestionOutlineMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentKeys } from './monitor/dispatch-view.ts'
import css from './DispatchAcceptance.module.css'

/**
 * 「做到什么算完」：开工前列出标准，做完逐条写明做到没有、凭什么。
 * 这里的几块都只靠传进来的数据和回调工作，样式也自己带齐。
 */

type State = Criterion['state']
export function StateMark({ state, t }: { state: State; t: WorkbenchText }) {
  return <span className={css.state} data-s={state}>
    {state === 'met' ? <IconCheckOutlineMedium size={12} /> : state === 'unmet' ? <IconCloseOutlineMedium size={12} /> : state === 'unsure' ? <IconQuestionOutlineMedium size={12} /> : state === 'checking' ? <IconClockOutlineMedium size={12} /> : <i aria-hidden="true" />}
    {t(`dispatch.accept.state.${state}`)}</span>
}

/** 一句话的进度：还没开始核对时只说有几条；有没做到、没法核对的单独点出来，带图标，不只靠颜色。 */
export function AcceptanceSum({ acceptance, t, bare = false }: { acceptance: Acceptance; t: WorkbenchText
  /** 外面已经套了自己的样式容器（这个文件里别的块）时不再带一层。 */
  bare?: boolean }) {
  const count = acceptCount(acceptance.items)
  return <span className={bare ? css.sum : `${css.vars} ${css.sum}`}>
    {count.met === count.total && count.total > 0 ? <b data-s="met"><IconCheckOutlineMedium size={11} />{t('dispatch.accept.sum.all', { n: count.total })}</b>
      : <span>{t(count.started ? 'dispatch.accept.sum.met' : 'dispatch.accept.sum.plain', { met: count.met, n: count.total })}</span>}
    {count.unmet > 0 && <b data-s="unmet"><IconCloseOutlineMedium size={11} />{t('dispatch.accept.sum.unmet', { n: count.unmet })}</b>}
    {count.unsure > 0 && <b data-s="unsure"><IconQuestionOutlineMedium size={11} />{t('dispatch.accept.sum.unsure', { n: count.unsure })}</b>}
  </span>
}

export interface DispatchAcceptanceProps {
  acceptance: Acceptance; t: WorkbenchText
  /** 取截图：给 Proof.image，得到能放进图片的地址；取不到是 null。 */
  loadImage: (image: string) => Promise<string | null>
  /** 把一句话放进输入框，不发出去；焦点也交给输入框。这件事已经不能再说话时不带，「改标准」「让他们改」不出现。 */
  onQuote?: ((text: string) => void) | undefined
  /** 总指挥给一条没法核对的标准下结论；不带时那两个按钮不出现。 */
  onJudge?: ((criterion: string, verdict: 'met' | 'unmet') => Promise<boolean>) | undefined
  /** 还能改标准（这件事没收尾）时才给「改标准」。 */
  editable?: boolean
  /** 标题旁不写进度：外面收起的那一行已经写了的时候用。 */
  bare?: boolean
}

/** 整块：标题、进度、「改标准」，下面一条一行。有问题的排最前。 */
export function DispatchAcceptance({ acceptance, t, loadImage, onQuote, onJudge, editable = false, bare = false }: DispatchAcceptanceProps) {
  const title = useId(), list = useRef<HTMLUListElement>(null)
  /** 点了「做到了」那一条会换位置、按钮也没了：结果回来后把焦点放回那一条。 */
  const [judged, setJudged] = useState<string>()
  const [busy, setBusy] = useState<string>()
  const edit = useEdit(acceptance.items, t, editable ? onQuote : undefined)
  useEffect(() => {
    if (judged === undefined) return
    [...list.current?.querySelectorAll<HTMLElement>('[data-id]') ?? []].find(node => node.dataset.id === judged)?.focus({ preventScroll: false })
    setJudged(undefined)
  }, [judged, acceptance])
  const judge = (item: Criterion, verdict: 'met' | 'unmet') => {
    if (!onJudge || busy !== undefined) return
    setBusy(item.id)
    void onJudge(item.id, verdict).catch(() => false).then(ok => {
      setBusy(undefined)
      if (!ok) return
      if (verdict === 'met') setJudged(item.id)
      else onQuote?.(t('dispatch.accept.wrongText', { text: item.text }))
    })
  }
  return <section className={`${css.vars} ${css.accept}`} aria-labelledby={title}>
    <div className={css.head}><h4 id={title}>{t('dispatch.accept.title')}</h4>{!bare && <AcceptanceSum acceptance={acceptance} t={t} bare />}
      {edit.button}</div>
    <ul ref={list} className={css.list}>{acceptOrder(acceptance.items).map(item => <Item key={item.id} item={item} t={t} loadImage={loadImage} busy={busy !== undefined} edits={edit.of(item)}
      onJudge={onJudge && (verdict => judge(item, verdict))} onFix={onQuote && (() => { if (item.state === 'unmet') onQuote(t('dispatch.accept.fixText', { text: item.text, why: item.why })) })} />)}</ul>
  </section>
}

/** 「改标准」：点了以后每条后面给「改」「删」，把原文带进输入框，不用数是第几条；只剩一条时不能删。 */
function useEdit(items: readonly Criterion[], t: WorkbenchText, onQuote: ((text: string) => void) | undefined) {
  const [editing, setEditing] = useState(false), shown = editing && onQuote
  return {
    button: onQuote && <span className={css.edit}>
      {shown && <button type="button" className={css.btn} data-quiet="" onClick={() => onQuote(t('dispatch.accept.addText'))}>{t('dispatch.accept.add')}</button>}
      <button type="button" className={css.btn} data-quiet="" onClick={() => setEditing(!editing)}>{t(editing ? 'dispatch.accept.editDone' : 'dispatch.accept.edit')}</button></span>,
    of: ({ text }: Criterion) => shown && <span className={css.acts}>
      <button type="button" className={css.btn} data-quiet="" aria-label={t('dispatch.accept.editOneLabel', { text })} onClick={() => onQuote(t('dispatch.accept.editOneText', { text }))}>{t('dispatch.accept.editOne')}</button>
      {items.length > 1 && <button type="button" className={css.btn} data-quiet="" aria-label={t('dispatch.accept.dropOneLabel', { text })} onClick={() => onQuote(t('dispatch.accept.dropOneText', { text }))}>{t('dispatch.accept.dropOne')}</button>}</span>,
  }
}

/** 一条标准：状态、标准本身，下面是差在哪、证据和要他点的按钮。 */
function Item({ item, t, loadImage, busy, edits, onJudge, onFix }: { item: Criterion; t: WorkbenchText; loadImage: DispatchAcceptanceProps['loadImage']; busy: boolean; edits: ReactNode
  onJudge: ((verdict: 'met' | 'unmet') => void) | undefined; onFix: (() => void) | undefined }) {
  const from = useMore(t('dispatch.accept.from'))
  return <li className={css.item} data-id={item.id} data-s={item.state} tabIndex={-1}>
    <StateMark state={item.state} t={t} />
    <div className={css.main}>
      <p className={css.text}>{item.text}{item.from !== undefined && <>{GAP}{from.button}</>}</p>
      {item.from !== undefined && from.shown && <p className={css.from} id={from.id}>{item.from}</p>}
      {(item.state === 'unmet' || item.state === 'unsure') && <p className={css.why}>{item.why}</p>}
      {(item.state === 'met' || item.state === 'unmet') && item.proof.map((proof, index) => <ProofView key={index} proof={proof} t={t} loadImage={loadImage} />)}
      {item.state === 'unsure' && onJudge && <p className={css.acts}>
        <button type="button" className={css.btn} data-solid="" disabled={busy} onClick={() => onJudge('met')}>{t('dispatch.accept.seen')}</button>
        <button type="button" className={css.btn} disabled={busy} onClick={() => onJudge('unmet')}>{t('dispatch.accept.wrong')}</button></p>}
      {item.state === 'unmet' && onFix && <p className={css.acts}><button type="button" className={css.btn} onClick={onFix}>{t('dispatch.accept.fix')}</button></p>}
      {edits}
    </div>
  </li>
}

/** 一句话和跟在后面的小字之间的空：是个空格，正好在这里换行时不留缩进。 */
const GAP = <span className={css.gap}> </span>

/** 点开才出现的一小段：按钮跟在一句话后面，点开的内容另起一行。 */
function useMore(label: string) {
  const [shown, setShown] = useState(false), id = useId()
  const button = <button type="button" className={css.link} aria-expanded={shown} aria-controls={shown ? id : undefined} onClick={() => setShown(!shown)}><IconChevronRightOutlineMedium size={10} />{label}</button>
  return { shown, id, button }
}

/** 一条证据：一句话说明了什么、谁核对的；截图给缩略图，其余的原始内容点开才看。 */
export function ProofView({ proof, t, loadImage }: { proof: Proof; t: WorkbenchText; loadImage: DispatchAcceptanceProps['loadImage'] }) {
  const by = proof.by === 'monitor' || proof.by === 'me' ? t(`dispatch.accept.by.${proof.by}`) : t('dispatch.accept.by.agent', { agent: t(agentKeys[proof.by]) })
  const raw = useMore(t('dispatch.accept.raw')), has = proof.kind === 'test' || proof.kind === 'file' || proof.kind === 'reply'
  return <div className={css.proof}>
    <p className={css.say}>{proof.text}{GAP}<span className={css.by}>{by}</span>{has && <>{GAP}{raw.button}</>}</p>
    {proof.kind === 'shot' && <Shot image={proof.image} text={proof.text} t={t} loadImage={loadImage} />}
    {has && raw.shown && <div className={css.raw} id={raw.id}><p>{proof.kind === 'file' ? t('dispatch.accept.raw.file', { name: proof.name }) : t(`dispatch.accept.raw.${proof.kind}`)}</p>
      <pre tabIndex={0}>{proof.raw}</pre></div>}
  </div>
}

/** 截图：缩略图点了放大。还在取时留一块空位，取不到就照实说，证据不能悄悄没了。 */
function Shot({ image, text, t, loadImage }: { image: string; text: string; t: WorkbenchText; loadImage: DispatchAcceptanceProps['loadImage'] }) {
  const [got, setGot] = useState<{ image: string; url: string | null }>()
  const [big, setBig] = useState(false)
  useEffect(() => { let live = true; void loadImage(image).catch(() => null).then(url => { if (live) setGot({ image, url }) }); return () => { live = false } }, [image, loadImage])
  const url = got?.image === image ? got.url : undefined
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => { const node = box.current; if (big && node && !node.open) node.showModal?.() }, [big])
  if (url === null) return <p className={css.why}>{t('dispatch.accept.shot.gone')}</p>
  return <>
    <button type="button" className={css.shot} aria-label={t('dispatch.accept.shot', { text })} aria-haspopup="dialog" disabled={url === undefined} onClick={() => setBig(true)}>
      {url ? <img src={url} alt="" /> : <span aria-hidden="true" />}</button>
    {big && url && <dialog ref={box} className={`${css.vars} ${css.zoom}`} aria-label={text} onClose={() => setBig(false)} onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
      <div><p><span>{text}</span><button type="button" className={css.btn} data-quiet="" autoFocus onClick={() => box.current?.close()}>{t('dispatch.accept.shot.close')}</button></p>
        <img src={url} alt={text} /></div></dialog>}
  </>
}

/** 分工消息下面：这件事做到什么算完，照原来的先后列出来。 */
export function AcceptancePlan({ acceptance, t, onQuote }: { acceptance: Acceptance; t: WorkbenchText
  /** 把一句话放进输入框；还能改标准时才带。 */
  onQuote?: ((text: string) => void) | undefined }) {
  const title = useId(), edit = useEdit(acceptance.items, t, onQuote)
  return <section className={`${css.vars} ${css.plan}`} aria-labelledby={title}>
    <h4 id={title}>{t('dispatch.accept.title')}</h4>
    <ol>{acceptance.items.map(item => <li key={item.id}><span>{item.text}</span>{edit.of(item)}</li>)}</ol>
    {edit.button}
  </section>
}

/** 合回项目、提交旁边：全做到了写一句；没全做到的逐条写明是哪几条，点了回去看。只提醒，合不合由他定。 */
export function AcceptanceMerge({ acceptance, t, onOpen }: { acceptance: Acceptance; t: WorkbenchText; onOpen: () => void }) {
  const count = acceptCount(acceptance.items), title = useId()
  if (count.total === 0) return null
  if (count.met === count.total) return <p className={`${css.vars} ${css.merge}`} data-ok=""><IconCheckOutlineMedium size={11} />{t('dispatch.accept.merge.ok')}</p>
  const left = acceptOrder(acceptance.items).filter(item => item.state === 'unmet' || item.state === 'unsure')
  return <section className={`${css.vars} ${css.left}`} aria-labelledby={title}>
    <p><b id={title}>{t('dispatch.accept.merge.left')}</b><button type="button" className={css.link} onClick={onOpen}>{t('dispatch.accept.merge.open')}<IconChevronRightOutlineMedium size={10} /></button></p>
    {left.length > 0 && <ul>{left.map(item => <li key={item.id}><StateMark state={item.state} t={t} /><span>{item.text}</span></li>)}</ul>}
    {count.pending > 0 && <p>{t('dispatch.accept.sum.pending', { n: count.pending })}</p>}
  </section>
}
