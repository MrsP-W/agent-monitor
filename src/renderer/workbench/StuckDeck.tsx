import { MinuteText } from './monitor/minute.ts'
import { useForeground } from './foreground.ts'
import type { Nodes } from 'mdast'
import { MarkdownText, type MarkdownLabels } from '../primitives/markdown/MarkdownText.tsx'
import { parseGfm } from '../primitives/markdown/parse.ts'
import { useCallback, useReducer, useEffect, useRef, useState } from 'react'
import { nativeLabels, shortSessionId, type OpenSession } from '../../shared/native-decision.ts'
import { formatLocalClock, stoppedDecisionText, stoppedReasonText } from '../../shared/failure-text.ts'
import { decisionContent, hashContent } from '../../shared/chat-decision.ts'
import type { ChatBridge, ChatError, ChatTarget, ChatTask } from '../../shared/chat.ts'
import { RequestCard, type AutoloopState } from './Autoloop.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentKey } from './MonitorSettings.tsx'
import { useExplain } from './Explain.tsx'
import { cardExplainParts } from './monitor/explain-text.ts'
import type { MonitorSession } from './monitor/model.ts'
import { splitCodexReply } from './monitor/fold.ts'
import { safeToolText } from './monitor/tool-text.ts'
import type { StuckPoint } from './monitor/stuck.ts'
import { dismiss } from './monitor/dismissed.ts'
import css from './WorkbenchShell.module.css'

export function SourceLabel({ session, t, nameOnly, cwd }: { cwd?: string | undefined; session?: MonitorSession | undefined; t: WorkbenchText; nameOnly?: boolean }) {
  const project = cwd?.split(/[/\\]/u).filter(Boolean).at(-1)
  return <span className={css.sourceLabel} data-agent={session?.agent}><b>{session ? t(agentKey(session.agent)) : '自动化中台'}</b>
    {project && !nameOnly && <span>{project}</span>}</span>
}

type Delivery = { logVersion?: string; requestId: string; phase: ChatTask['phase']; error?: ChatError; delivered?: true; retryable?: true; final?: true }
const receiptKey = 'dsh-monitor-resume-receipts'

/** Persist only request identity and outcome. Reconcile interrupted sends with the main process. */
function readReceipts(): Record<string, Delivery> {
  try {
    const values: Record<string, Delivery> = JSON.parse(sessionStorage.getItem(receiptKey) ?? '{}')
    for (const [key, receipt] of Object.entries(values)) {
      if (!receipt || typeof receipt.requestId !== 'string') delete values[key]
      else if (receipt.phase === 'starting') receipt.phase = 'unknown'
    }
    return values
  } catch { return {} }
}

export function useResume(bridge?: ChatBridge) {
  const [receipts] = useState(readReceipts)
  const [attempts] = useState<Record<string, { sessionId: string; at: number | null }>>({})
  const [, refresh] = useReducer((revision: number) => revision + 1, 0)
  const save = useCallback((key: string, result: Delivery) => {
    const version = receipts[key]?.logVersion
    if (version && result.phase !== 'starting' && result.requestId === receipts[key]?.requestId) result.logVersion = version
    receipts[key] = result
    if (result.phase !== 'starting' && result.phase !== 'sent') delete attempts[key]
    try { sessionStorage.setItem(receiptKey, JSON.stringify(receipts)) } catch { /* Keep the in-memory outcome. */ }
    refresh()
  }, [receipts, attempts])
  const accept = useCallback((task: ChatTask) => {
    const match = Object.entries(receipts).find(([, entry]) => entry.requestId === task.requestId)
    if (!match) return
    const [key, previous] = match
    const delivered = previous.delivered || task.delivered || task.phase === 'sent' || task.phase === 'done'
    const terminal = ['done', 'failed', 'cancelled', 'unknown'].includes(task.phase)
    if ((previous.final && !terminal) || (previous.phase === 'sent' && task.phase === 'starting')) return
    if (previous.final && previous.phase !== task.phase) return
    const retryable = !delivered && task.error !== 'stale' && (task.phase === 'failed' || task.phase === 'cancelled')
    save(key, { requestId: task.requestId, phase: task.phase, ...(terminal && { final: true }), ...(delivered && { delivered: true }),
      ...(retryable && { retryable: true }), ...(task.error && { error: task.error }) })
  }, [receipts, save])
  useEffect(() => {
    if (!bridge) return
    let live = true
    const observed = new Set<string>()
    let reconciling = Object.keys(receipts).length > 0
    const stop = bridge.subscribe(task => { if (reconciling) observed.add(task.requestId); accept(task) })
    if (reconciling) void bridge.state().then(state => {
      if (live) for (const task of state.tasks) if (!observed.has(task.requestId)) accept(task)
    }).catch(() => {}).finally(() => { reconciling = false; observed.clear() })
    return () => { live = false; stop() }
  }, [bridge, accept, receipts])
  const delivery = (point: StuckPoint): Delivery | undefined => {
    const previous = receipts[point.key]
    if (previous?.error === 'stale' && previous.logVersion && point.session?.logVersion !== previous.logVersion) return
    return previous
  }
  const send = async (point: StuckPoint, choice: number | 'continue') => {
    const last = delivery(point)
    if (!bridge || !point.session || (last && !last.retryable)) return
    const requestId = crypto.randomUUID()
    const id = point.decisionId
    if (!id || (point.kind !== 'question' && point.kind !== 'stopped')) return
    attempts[point.key] = { sessionId: point.session.id, at: point.at }
    save(point.key, { phase: 'starting', requestId, ...(point.session.logVersion && { logVersion: point.session.logVersion }) })
    try {
      const content = point.kind === 'stopped'
        ? decisionContent(stoppedDecisionText(point.stopped), [])
        : decisionContent(point.text, point.options)
      const digest = await hashContent(content)
      const decision = { kind: 'question' as const, id, at: point.at, digest }
      const result = await bridge.send({ requestId, mode: 'resume', sessionId: point.session.id, decision, choice })
      if (result.ok) accept(result.task)
      else if (receipts[point.key]?.requestId === requestId && !receipts[point.key]?.delivered && !receipts[point.key]?.final) {
        save(point.key, { phase: 'failed', requestId, error: result.error, final: true, ...(result.error !== 'stale' && { retryable: true }) })
      }
    } catch {
      const current = receipts[point.key]
      if (current?.requestId === requestId && current.phase === 'starting') save(point.key, { phase: 'unknown', requestId })
      const state = await bridge.state().catch(() => undefined)
      const task = state?.tasks.find(item => item.requestId === requestId)
      if (task) accept(task)
    }
  }
  return { attempts, delivery, send }
}

type Resume = ReturnType<typeof useResume>

function ResumeButtons({ point, resume, target, t, openSession, terminal }: { openSession?: OpenSession | undefined; terminal: boolean; point: StuckPoint; resume: Resume; target?: ChatTarget | undefined; t: WorkbenchText }) {
  const session = point.session!
  const name = t(agentKey(session.agent))
  const reason = target?.reason
  const older = point.kind === 'stopped' && point.older === true
  const elsewhere = older || session.agent === 'antigravity' || reason === 'running' || reason === 'open-elsewhere'
  const blocked = older ? t('deck.stopped.older') : elsewhere ? t('chat.elsewhere', { name })
    : target?.problem ? t(`chat.agent.${target.problem}`, { name })
    : reason ? t(`chat.block.${reason}`) : target?.canResume && target.agent === session.agent ? '' : t('chat.block.unknown')
  const last = resume.delivery(point)
  // 在别处开着的会话这里发不了，按钮直接带过去，不留一个点不动的。
  if (elsewhere) return <><OpenButton point={point} openSession={openSession} terminal={terminal} t={t} /><p className={css.blockReason}>{blocked}</p></>
  return <><div className={css.stuckActions}>{(point.options?.length ? point.options : ['继续']).map((label, index) =>
    <button key={label} type="button" disabled={!!blocked} onClick={() => void resume.send(point, point.options?.length ? index : 'continue')}>{label}</button>)}</div>
    {blocked && <p className={css.blockReason}>{blocked}</p>}
    {last?.phase === 'failed' && <p role="alert" className={css.blockReason}>{t(last.error ? `chat.error.${last.error}` : 'chat.phase.failed')} · 可重试</p>}
    {last?.phase === 'cancelled' && <p role="status" className={css.blockReason}>{t('chat.phase.cancelled')} · 可重试</p>}</>
}

export function isWaiting(point: StuckPoint, resume: Resume, hub?: AutoloopState) {
  if (point.card) return !!hub?.waiting.includes(point.card)
  const receipt = resume.delivery(point)
  return !receipt || receipt.retryable === true
}

const markdownLabels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }

/** 展开的原文。题干单独按 Markdown 渲染；选项是另外的数据，按原顺序逐项原样列在下面，不拼进题干。 */
export function OriginalText({ text, command, options }: { text: string; command?: boolean; options?: readonly string[] | undefined }) {
  const [open, setOpen] = useState(false)
  return <><button className={css.stuckLink} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{command ? (open ? '收起' : '看原命令') : (open ? '收起原文' : '展开原文')}</button>
    {open && (command ? <pre className={css.original} data-command="">{safeToolText(text, Infinity)}</pre>
      // 提问原文和对话区的正文同一个 Markdown 渲染、同一套字体。
      : <div className={css.original}><div className={css.chatMarkdown} data-human="">
        <MarkdownText text={text} previewLimit={Infinity} labels={markdownLabels} variant="compact" readOnly /></div>
        {!!options?.length && <ol className={css.originalOptions}>{options.map((option, index) => <li key={index}>{option}</li>)}</ol>}</div>)}</>
}

/** 两行题干是纯文字：只去掉 Markdown 标题前面的井号，代码里的 # 注释和普通文字里的 # 不动。 */
export function summaryText(text: string): string {
  const cuts: [number, number][] = []
  const walk = (nodes: readonly Nodes[]): void => {
    for (const node of nodes) {
      const start = node.position?.start.offset, end = node.position?.end.offset
      if (node.type === 'heading' && start !== undefined && end !== undefined && text.charAt(start) === '#') {
        cuts.push([start, node.children[0]?.position?.start.offset ?? end])
      } else if ('children' in node) walk(node.children)
    }
  }
  walk(parseGfm(text).children)
  let out = '', from = 0
  for (const [start, end] of cuts) { out += text.slice(from, start); from = end }
  return out + text.slice(from)
}

function pendingLabel(point: StuckPoint, t: WorkbenchText) {
  if (point.kind === 'native') return point.native.kind === 'permission' ? '等你批准 · 只能在原窗口处理' : nativeLabels[point.native.kind]
  return t(point.kind === 'request' ? (point.card?.kind === 'notice' ? 'deck.notice' : 'deck.ask') : `deck.${point.kind}`)
}

function conclusion(point: StuckPoint, { resume, hub, t }: DeckProps) {
  const outcome = hub?.records[point.key]?.outcome
  if (outcome?.state === 'sending') return t('autoloop.sending')
  if (outcome?.state === 'checking') return t('chat.phase.unknown')
  if (outcome) return outcome.summary ?? (outcome.state === 'failed' ? t('deck.failed', { reason: outcome.message }) : outcome.message)
  const last = resume.delivery(point)
  if (!last) return pendingLabel(point, t)
  if (last.phase === 'sent') return t('deck.sent')
  if (last.phase === 'done') return t('deck.completed')
  if (last.phase === 'starting') return t('chat.starting')
  if (last.phase === 'unknown') return t('chat.phase.unknown')
  if (last.phase === 'cancelled' && last.delivered) return t('deck.deliveredStopped')
  const reason = t(last.error ? `chat.error.${last.error}` : `chat.phase.${last.phase}`)
  return t(last.delivered ? 'deck.deliveredFailed' : 'deck.failed', { reason: reason.split(/[，。]/u)[0] })
}

function nativeSessionTitle(session: MonitorSession) {
  const short = shortSessionId(session.id)
  const title = session.title && !session.title.endsWith('.jsonl') ? safeToolText(session.title) : ''
  return [title, short].filter(Boolean).join(' · ') || safeToolText(session.id)
}

/** 回到会话所在的窗口。末问不是原生卡，跳转时不核对卡号。 */
function OpenButton({ point, t, openSession, terminal, openFailed }: { point: StuckPoint; t: WorkbenchText; openSession?: OpenSession | undefined; terminal: boolean; openFailed?: true | undefined }) {
  const [notice, setNotice] = useState<'missing' | 'resolved' | null>(openFailed ? 'missing' : null)
  const session = point.session!
  const open = async () => {
    const result = await openSession?.(session.id, ...(point.native ? [point.decisionId] : [])).catch(() => undefined)
    if (result?.ok) setNotice(null)
    else setNotice(result?.reason === 'decision-resolved' ? 'resolved' : 'missing')
  }
  return <><div className={css.stuckActions}><button type="button" onClick={() => void open()}>{session.agent === 'antigravity' ? '打开 Antigravity' : terminal ? '回到终端' : '回到原会话'}</button></div>
    {notice === 'resolved' && <p role="status" className={css.blockReason}>这张卡已处理</p>}
    {notice === 'missing' && <p role="alert" className={css.blockReason}>没找到原窗口，请在 {t(agentKey(session.agent))} 里打开</p>}</>
}

function NativeCardBody({ point, ...open }: { point: Extract<StuckPoint, { kind: 'native' }>; t: WorkbenchText; openSession?: OpenSession | undefined; terminal: boolean; openFailed?: true | undefined }) {
  return <>{point.native.questions.map((q, i) => <div key={i} className={css.nativeQuestion}>
    {q.header && <small>{q.header}</small>}
    <p className={css.stuckSummary}>{q.question || nativeLabels[point.native.kind]}{q.multiSelect && <small> · 可多选</small>}</p>
    {!!q.options.length && <ul>{q.options.map((o, j) => <li key={j}>{o.label}{o.description && <small> · {o.description}</small>}</li>)}</ul>}
  </div>)}
    <OpenButton point={point} {...open} /></>
}

function StuckCard({ point, resume, target, hub, t, now, focused, openSession, processes, nativeFocus }: DeckProps & { point: StuckPoint; target?: ChatTarget | undefined; focused?: number | undefined }) {
  const [answer, setAnswer] = useState<boolean>()
  const article = useRef<HTMLElement>(null)
  useEffect(() => {
    if (focused !== undefined) {
      setAnswer(true)
      article.current?.scrollIntoView?.({ block: 'nearest' })
      if (point.kind === 'native' || point.kind === 'question' || point.kind === 'stopped') article.current?.focus({ preventScroll: true })
    }
  }, [focused, point.kind])
  const last = resume.delivery(point)
  const hubRecord = hub?.records[point.key], sent = hubRecord?.outcome.state
  // 回完的留着回执，不能再回答，也就没有展开收起；没送成的重新打开，写着为什么。其余听他的，没动过就看有没有正在送的。
  const settled = sent === 'done' || sent === 'answered', open = settled || (answer ?? hubRecord !== undefined)
  useEffect(() => { if (sent === 'failed') setAnswer(true) }, [sent])
  const cwd = point.sourceCwd
  const parts = cwd?.trim() ? cardExplainParts(point) : undefined
  const explain = useExplain(parts ? point.key : undefined,
    () => ({request: {kind: 'card', cwd: cwd!, parts: parts!}}), t)
  if (!point.card && last && !last.retryable) return <div className={css.sentLine} role="status">
    <SourceLabel session={point.session} t={t} nameOnly /><span>{conclusion(point, { resume, hub, t, now })}</span></div>
  const text = point.kind === 'question' && point.session?.agent === 'codex' ? splitCodexReply(point.text)?.body ?? point.text : point.text
  const terminal = !!point.session && !!processes?.[point.session.agent].some(p => p.terminal && p.sessionId === point.session!.id)
  const waitingQuotaReset = point.kind === 'stopped' && point.stopped.reason === 'quota' && point.stopped.resetsAt !== undefined && now < point.stopped.resetsAt
  return <article ref={article} tabIndex={point.native || focused !== undefined ? -1 : undefined} className={css.stuckCard} data-kind={point.native?.kind ?? point.kind} data-focused={focused !== undefined ? '' : undefined}>
    <header><strong>▲ {pendingLabel(point, t)}</strong>
      <SourceLabel session={point.session} cwd={cwd} t={t} />{point.native && point.session && <span className={css.sourceLabel}>{nativeSessionTitle(point.session)}</span>}<small>{point.at === null ? '等待时间未知' : <MinuteText now={now} format={time => `已等 ${Math.max(0, Math.floor((time - point.at!) / 60_000))} 分钟`} />}</small></header>
    {point.kind === 'native' ? <NativeCardBody key={focused} openFailed={focused === undefined ? undefined : nativeFocus?.openFailed} point={point} t={t} openSession={openSession} terminal={terminal} />
      : point.kind === 'stopped' ? <><p className={css.stuckSummary}>{stoppedReasonText(point.stopped)}</p>
        {point.session.agent !== 'antigravity' && (waitingQuotaReset
          ? <div className={css.stuckActions}><button type="button" disabled>{`${formatLocalClock(point.stopped.resetsAt!)} 恢复后可以继续`}</button></div>
          : <ResumeButtons point={point} resume={resume} target={target} t={t} openSession={openSession} terminal={terminal} />)}</>
      : <><p className={css.stuckSummary}>{summaryText(text)}</p>
    {point.card ? !settled && <div className={css.stuckActions}><button type="button" aria-expanded={open} onClick={() => setAnswer(!open)}>{open ? '收起回答' : '去回答'}</button></div>
      : <ResumeButtons point={point} resume={resume} target={target} t={t} openSession={openSession} terminal={terminal} />}
    <OriginalText text={text} options={point.card?.options} /></>}
    {!point.card && <button type="button" className={css.stuckLink} onClick={() => dismiss(point)}>{t('deck.dismiss')}</button>}
    {explain && <button type="button" className={css.explainButton} aria-expanded={explain.open} onClick={explain.toggle}>{t(explain.open ? 'explain.cardClose' : 'explain.card')}</button>}
    {explain?.panel}
    {point.card && hub && open && <div className={css.hubAnswer}>
      <RequestCard card={point.card} state={hub.cardState} t={t} focused={focused} {...(point.origin && { origin: point.origin })} /></div>}
  </article>
}

type DeckProps = { openSession?: OpenSession | undefined; processes?: import('./monitor/model.ts').MonitorSnapshot['processes'];
  nativeFocus?: { decisionId?: string; sequence: number; openFailed?: true } | undefined; t: WorkbenchText; now: number; resume: Resume; chat?: ChatBridge | undefined; hub?: AutoloopState | undefined }
export function StuckDeck({ points, filter, showAll, ...props }: DeckProps & {
  points: readonly StuckPoint[]; filter: string; showAll: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const handledFocus = useRef<string>()
  const { resume, hub } = props
  const nativeFocus = props.nativeFocus
  const focus = hub?.focus
  useEffect(() => {
    const nativeMatch = nativeFocus?.decisionId !== undefined && points.some(point => point.decisionId === nativeFocus.decisionId)
    const hubMatch = focus !== undefined && (!focus.id || points.some(point => point.card?.id === focus.id))
    const key = nativeMatch ? `native:${nativeFocus.sequence}:${nativeFocus.decisionId}`
      : hubMatch ? `hub:${focus.sequence}:${focus.id}`
        : undefined
    if (key && handledFocus.current !== key) {
      handledFocus.current = key
      setExpanded(true)
    }
  }, [focus, nativeFocus, points])
  const [nowTick, setNowTick] = useState<{ base: number; offset: number }>({ base: props.now, offset: 0 })
  const effectiveNow = nowTick.base === props.now ? props.now + nowTick.offset : props.now
  const visible = points.filter(point => filter === 'all' || point.session?.agent === filter)
  // 额度停下的卡片到达恢复时刻后自动解锁「继续」按钮。
  useEffect(() => {
    let nextReset = Infinity
    for (const point of visible) {
      if (point.kind !== 'stopped' || point.stopped.reason !== 'quota' || point.stopped.resetsAt === undefined) continue
      if (point.stopped.resetsAt > effectiveNow) nextReset = Math.min(nextReset, point.stopped.resetsAt)
    }
    if (!Number.isFinite(nextReset)) return
    const wait = Math.min(2_147_483_647, Math.max(0, nextReset - effectiveNow) + 1)
    const timer = setTimeout(() => setNowTick({ base: props.now, offset: nextReset - props.now }), wait)
    return () => clearTimeout(timer)
  }, [visible, effectiveNow, props.now])
  const others = points.filter(point => point.session && filter !== 'all' && point.session.agent !== filter && isWaiting(point, resume, hub)).length
  const latest = visible[0]
  const summary = latest ? [conclusion(latest, props), latest.native?.questions[0]?.question ?? (latest.kind === 'stopped' && !resume.delivery(latest) ? stoppedReasonText(latest.stopped) : undefined)].filter(Boolean).join(' · ') : ''
  const shown = expanded ? visible : []
  const sessionIds = JSON.stringify([...new Set(shown.flatMap(point => isWaiting(point, resume, hub)
    && (point.kind === 'question' || (point.kind === 'stopped' && !(point.stopped.reason === 'quota' && point.stopped.resetsAt !== undefined && effectiveNow < point.stopped.resetsAt)))
    && point.session && point.session.agent !== 'antigravity' ? [point.session.id] : []))].sort())
  const [targets, setTargets] = useState<ReadonlyMap<string, ChatTarget>>(new Map())
  const chat = props.chat
  const foreground = useForeground()
  useEffect(() => {
    let live = true
    let busy = false
    const ids: string[] = JSON.parse(sessionIds)
    if (!foreground) return
    setTargets(new Map())
    if (!chat || !ids.length) return
    const check = async () => {
      if (busy) return
      busy = true
      try {
        const state = await chat.state(ids)
        if (live) setTargets(new Map(state.targets?.map(target => [target.sessionId, target])))
      } catch { if (live) setTargets(new Map()) }
      finally { busy = false }
    }
    void check()
    const timer = setInterval(check, 5000)
    return () => { live = false; clearInterval(timer) }
  }, [chat, sessionIds, foreground])
  if (!visible.length && !others) return null
  return <section className={css.stuckDeck} data-monitor-region="stuck" aria-label="等你处理">
    {latest && <button type="button" className={css.stackFold} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {!expanded && <><SourceLabel session={latest.session} t={props.t} nameOnly />
      <span className={css.stackConclusion} title={summary}>{summary}</span></>}
      {!expanded && visible.length > 1 && <span className={css.stackMore}>{props.t(visible.slice(1).every(point => isWaiting(point, resume, hub)
        && !resume.delivery(point) && !hub?.records[point.key]?.outcome) ? 'deck.morePending' : 'deck.more', { n: visible.length - 1 })}</span>}{' '}
      <span className={css.stackToggle}>{props.t(expanded ? 'deck.collapse' : 'deck.expand')}</span>
    </button>}
    {(shown.length > 0 || others > 0) && <div className={css.stuckList}>
      {shown.map(point => <StuckCard key={point.key} point={point} {...props} now={effectiveNow} target={point.session && targets.get(point.session.id)}
        focused={nativeFocus?.decisionId && point.decisionId === nativeFocus.decisionId ? nativeFocus.sequence : point.card && focus?.id === point.card.id ? focus.sequence : undefined} />)}
      {!!others && <button type="button" className={css.stuckLink} onClick={showAll}>其他助手还有 {others} 件等你处理 · 看全部</button>}
    </div>}
  </section>
}
