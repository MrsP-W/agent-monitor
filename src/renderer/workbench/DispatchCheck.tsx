import { useEffect, useRef, useState } from 'react'
import { unagreed, type CommandKind, type CommandsView, type ProjectBridge, type ProjectSnapshot } from '../../shared/project.ts'
import type { MergeResult } from '../../shared/changes.ts'
import { IconChevronRightOutlineMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { Tag } from './DispatchParts.tsx'
import { Fold, sinceText, useAct } from './DispatchProject.tsx'
import type { AsideSay } from './monitor/changes-view.ts'
import page from './DispatchPage.module.css'
import css from './DispatchProject.module.css'

/** 合回前的检查：要跑的步骤先给他看，跑的时候能停，没过就写明为什么、接下来怎么办。没过时没有跳过的按钮。 */

/** 检查、上线、核实、退回要跑的步骤：每段一句说明，原文点开看；和上次同意的不一样时两份都给看。只请他同意 kinds 这几段，别的收成一行。 */
export function CommandsCard({ root, commands, kinds, go, bridge, t, label, late, onStale, onAgreed, onNo }: { root: string; commands: CommandsView; kinds: readonly CommandKind[]; bridge: ProjectBridge; t: WorkbenchText
  /** 上线那一步在这个项目里叫什么：上线还是交付。 */
  go: string
  /** 按钮上写什么；同意以后接着合回的写明。 */
  label?: string
  /** 他点了一次没算，这是重新取来的一份。 */
  late?: boolean | undefined
  /** 点的时候已经不是最新的：外面去取新的。返回新的是不是还换在这张卡上。 */
  onStale?: (() => boolean) | undefined; onAgreed?: (() => void) | undefined
  /** 「先不」：不同意，回到点之前。 */
  onNo?: (() => void) | undefined }) {
  const { busy, error, act } = useAct(t), check = kinds.every(kind => kind === 'check')
  // 同意以后这张卡马上没了，接着要做的不能等它自己来叫。
  const agree = async () => { const answer = await bridge.agreeCommands(root, commands.digest, kinds); if (answer.state === 'ok') onAgreed?.(); return answer }
  const nameOf = (kind: CommandKind) => kind === 'release' ? go : t(`project.commands.${kind}`)
  const row = ({ kind, say, run, was }: CommandsView['items'][number]) => <li key={kind}><p><b>{nameOf(kind)}</b>{say}{was !== undefined && <> <Tag s="ask">{t('project.commands.changed')}</Tag></>}</p>
    <Fold label={t('project.commands.raw')}>{was !== undefined && <><p className={css.dim}>{t('project.commands.was')}</p><pre className={css.raw} tabIndex={0}>{was}</pre><p className={css.dim}>{t('project.commands.is')}</p></>}
      <pre className={css.raw} tabIndex={0}>{run}</pre></Fold></li>
  const shown = commands.items.filter(item => kinds.includes(item.kind) && !item.agreed)
  // 正看着的步骤换了：先说一声，把键盘的位置挪到那句上，免得顺手同意了没看过的。
  const [moved, setMoved] = useState<{ how: 'fresh' | 'late' } | undefined>(late ? { how: 'late' } : undefined), seen = useRef<ReadonlyMap<CommandKind, string>>(undefined), note = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    const was = seen.current, now = shown.map(({ kind, say, run }) => [kind, `${say}\n${run}`] as const)
    seen.current = new Map([...was ?? [], ...now])
    if (was && now.some(([kind, text]) => was.get(kind) !== text)) setMoved(old => ({ how: late ? 'late' : old?.how ?? 'fresh' }))
  }, [commands])
  useEffect(() => { if (moved) note.current?.focus() }, [moved])
  const title = t(commands.items.some(item => kinds.includes(item.kind) && !item.agreed && item.was !== undefined) ? 'project.commands.titleChanged' : 'project.commands.title')
  const others = commands.items.filter(item => !kinds.includes(item.kind))
  return <section className={css.card} data-commands="" data-inside={onAgreed ? '' : undefined} aria-label={title}><h4>{title}</h4>
    {moved && <p ref={note} tabIndex={-1} className={css.why} role="alert">{t(`project.commands.moved.${moved.how}`)}</p>}
    {check && <p>{t('project.commands.onlyCheck')}</p>}<p className={css.dim}>{t('project.commands.why')}</p>
    <ul className={css.commands}>{shown.map(row)}</ul>
    {check && others.length > 0 && <Fold label={t('project.commands.others', { n: others.length, names: others.map(item => nameOf(item.kind)).join('、') })}><ul className={css.commands}>{others.map(row)}</ul></Fold>}
    <div className={css.acts}><button type="button" className={page.btn} data-solid="" disabled={busy} onClick={() => act(agree, undefined, () => { if (onStale?.() !== false) setMoved({ how: 'late' }) })}>{label ?? t('project.commands.agree')}</button>
      {onNo && <button type="button" className={page.btn} disabled={busy} onClick={onNo}>{t('project.no')}</button>}
      {error && <span className={css.alert} role="alert">{error}</span>}</div>
  </section>
}

/** 点过「停下检查」的是哪件事的哪一次。停下可能要等十几秒，换页再回来还写着「正在停下…」。 */
const stopping = new Map<string, number>()
/** 这个项目正在做合回前的检查：查的是这件事，或者这件排在后面等着。 */
export function CheckRunning({ thing, checking: { key, startedAt }, bridge, t }: { root: string; /** 要合回的这件事。 */ thing: string; checking: NonNullable<ProjectSnapshot['checking']>; bridge: ProjectBridge; t: WorkbenchText }) {
  const { busy, error, act } = useAct(t), mine = key === thing, going = busy || stopping.get(thing) === startedAt
  const stop = async () => {
    stopping.set(thing, startedAt)
    // 只停这一件：点的时候它可能刚查完，按项目停就会停掉后面那件。
    const ok = await bridge.stopCheck(thing).catch(() => false)
    if (!ok) stopping.delete(thing)
    return ok
  }
  return <div className={css.acts} role="status" data-check={mine ? 'running' : 'waiting'}><span>{mine ? t('project.check.running', { span: sinceText(Date.now() - startedAt, t) }) : t('project.check.waiting')}</span>
    <button type="button" className={page.btn} disabled={going} onClick={() => act(stop)}>{t(going ? 'project.check.stopping' : 'project.check.stop')}</button>{error && <span className={css.alert} role="alert">{error}</span>}</div>
}

/** 看改动、看效果里发意见没发出去的原因。用量到线的卡、「停下检查」都不在眼前时，写明去哪里点。 */
export const asideWhy = (said: Exclude<AsideSay, 'ok'> | undefined, t: WorkbenchText, from: 'changes' | 'preview') => t(said === 'limit' ? 'dispatch.aside.limit' : said === 'checking' ? from === 'preview' ? 'dispatch.aside.checking' : 'dispatch.aside.checkingHere' : `dispatch.say.${said ?? 'failed'}`)

export type CheckOutcome = Extract<MergeResult, { state: 'check' | 'commands' | 'no-check' }>
export const isCheckOutcome = (result: MergeResult): result is CheckOutcome => result.state === 'check' || result.state === 'commands' || result.state === 'no-check'

export interface MergeCheckProps {
  root: string; outcome: CheckOutcome; bridge: ProjectBridge; t: WorkbenchText
  /** 同 CommandsCard。 */
  go: string
  /** 现在不能合回：还在干、有没发的意见。 */
  held: boolean
  /** 再合一次；unchecked 是这次不查，former 是用他同意过的那条查。 */
  onMerge: (how?: 'unchecked' | 'former') => void
  /** 同意的时候步骤已经不是最新的：重新合一次，取新的给他看。late 是现在这一份就是这样取来的。 */
  onAgain?: (() => void) | undefined; late?: boolean | undefined
  /** 先不合了：收起这一段，什么都没动。 */
  onNo: () => void
  /** 带进说话框，由他自己发；lead 是说给总负责，不带是说给这件事。 */
  onQuote: (text: string, lead?: true) => void
}
/** 没合回的几种：检查没过、没跑起来、太久、被停下；步骤还没看过；项目没有检查。 */
export function MergeCheck({ root, outcome, go, bridge, t, held, onMerge, onAgain, late, onNo, onQuote }: MergeCheckProps) {
  // 有活在干、有意见没发时不能重新合：写明这份作废了、怎么看新的。
  const [old, setOld] = useState(false)
  useEffect(() => setOld(false), [outcome])
  if (outcome.state === 'commands') return <>
    <p>{t('project.check.commands')}</p>{unagreed(outcome.commands, ['check']) && <CommandsCard root={root} commands={outcome.commands} kinds={['check']} go={go} bridge={bridge} t={t} label={t('project.commands.agreeMerge')} late={late} onStale={() => { if (held || !onAgain) setOld(true); else onAgain(); return false }} onAgreed={() => onMerge()} onNo={onNo} />}
    {old && <p className={css.alert} role="alert">{t('project.commands.gone')}</p>}</>
  const was = outcome.state === 'no-check' ? outcome.was : undefined
  if (was) return <><p>{t(was.here ? 'project.check.dropped' : 'project.check.gone')}</p><p className={css.dim}>{t('project.check.was', { say: was.say })}</p><pre className={css.raw} tabIndex={0}>{was.run}</pre>
    <div className={css.acts}>{was.agreed && <button type="button" className={page.btn} data-solid="" disabled={held} onClick={() => onMerge('former')}>{t('project.check.former')}</button>}
      <button type="button" className={page.btn} disabled={held} onClick={() => onMerge('unchecked')}>{t('project.check.skipGone')}</button><button type="button" className={page.btn} onClick={onNo}>{t('project.no')}</button></div></>
  if (outcome.state === 'no-check') return <><p>{t('project.check.none')}</p>
    <div className={css.acts}><button type="button" className={page.btn} data-solid="" onClick={() => onQuote(t('project.check.writeText'), true)}>{t('project.check.write')}</button>
      <button type="button" className={page.btn} disabled={held} onClick={() => onMerge('unchecked')}>{t('project.check.skip')}</button><button type="button" className={page.btn} onClick={onNo}>{t('project.no')}</button></div></>
  const { why, detail } = outcome, fixable = why === 'failed' || why === 'unrun'
  return <><p>{t(`project.check.${why}`)}</p>
    {detail && <><p className={css.dim}>{t('project.check.tail')}</p><pre className={css.raw} tabIndex={0}>{detail}</pre></>}
    <div className={css.acts}>{fixable && <button type="button" className={page.btn} data-solid="" onClick={() => onQuote(t('project.check.fixText', { detail }))}>{t('project.check.fix')}<IconChevronRightOutlineMedium size={10} /></button>}
      <button type="button" className={page.btn} disabled={held} onClick={() => onMerge()}>{t('project.check.again')}</button></div></>
}
