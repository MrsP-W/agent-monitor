import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { bringIntoView } from '../../motion.ts'
import { checkText, splitTurn, turnLive, type Room, type RoomAsk, type RoomEntry, type RoomFile, type RoomPage, type RoomPost, type RoomStep, type RoomTurn, type RoomsBridge } from '../../../shared/rooms.ts'
import { IconChevronDownOutlineMedium, IconDeliverDocMedium, IconStopFillMedium } from '../../primitives/icons/index.tsx'
import { markMentions, stampText } from './shared.tsx'
import { Markdown, StepAge } from '../DispatchParts.tsx'
import type { WorkbenchText } from '../WorkbenchShell.tsx'
import { clockText, spanText } from '../monitor/dispatch-view.ts'
import { isComposing } from '../monitor/keys.ts'
import page from '../DispatchPage.module.css'
import { RoomChanges } from './RoomChanges.tsx'
import { Face, Menu } from './parts.tsx'
import type { Quoted } from './RoomSay.tsx'
import css from './Rooms.module.css'

const ReplyIcon = () => <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="square" aria-hidden="true"><path d="M6 4 2.500 7.500 6 11M3 7.500h6.500a4 4 0 0 1 4 4v1" /></svg>
const opening = (text: string) => { const line = text.replace(/```[\s\S]*?```/gu, '').replace(/[#*`>]/gu, '').trim().split('\n')[0] ?? ''; return line.length > 60 ? `${line.slice(0, 60)}…` : line }

function PermitText({ note, who, t }: { note?: string | undefined; who: string; t: WorkbenchText }) {
  return <span data-permit-summary="" style={{ whiteSpace: 'pre-wrap' }}>{t('rooms.ask.commandFallback')}{note && '\n' + t('rooms.ask.commandNote', { who, note })}</span>
}

/** 话里的 @ 名字上那一家的颜色。 */
function useMentions(text: string, members: Room['members']) {
  const box = useRef<HTMLElement>(null)
  useEffect(() => box.current ? markMentions(box.current, members, text) : undefined, [text, members])
  return box
}

function stateText(turn: RoomTurn, now: number, t: WorkbenchText) {
  if (turn.check?.state === 'running' && turn.state !== 'waiting') return checkText(turn.check)
  if (turn.projectWait) return t('rooms.projectWait', { who: turn.projectWait })
  if (turn.continued) return t('rooms.state.continued')
  if (turn.state === 'limited') return turn.resumeAt ? t('rooms.state.limited', { time: stampText(turn.resumeAt, now, t) || clockText(turn.resumeAt) }) : t('rooms.state.limitedSoon')
  if (turn.state === 'failed') return t(`rooms.problem.${turn.problem ?? 'other'}`)
  if (turn.state === 'done') return turn.startedAt && turn.endedAt ? t('rooms.state.done', { span: turn.endedAt - turn.startedAt < 60_000 ? t('dispatch.time.seconds', { s: Math.max(1, Math.round((turn.endedAt - turn.startedAt) / 1000)) }) : spanText(turn.endedAt - turn.startedAt, t) }) : ''
  return t(`rooms.state.${turn.state}`)
}

function Pictures({ files, bridge }: { files: readonly RoomFile[]; bridge: RoomsBridge }) {
  const [shown, setShown] = useState<Record<string, string | null>>({})
  useEffect(() => { let live = true; for (const file of files) if (file.kind === 'image') void bridge.preview(file.id).catch(() => null).then(url => { if (live) setShown(now => ({ ...now, [file.id]: url })) }); return () => { live = false } }, [files, bridge])
  return <ul className={css.files}>{files.map(file => <li key={file.id} data-image={shown[file.id] ? '' : undefined}><button type="button" title={file.name} onClick={() => void bridge.openFile(file.id)}>{shown[file.id] ? <img src={shown[file.id]!} alt={file.name} /> : <><IconDeliverDocMedium size={14} /><span>{file.name}</span></>}</button></li>)}</ul>
}

const Post = memo(function Post({ entry, members, bridge, t, now }: { entry: RoomPost; members: Room['members']; bridge: RoomsBridge; t: WorkbenchText; now: number }) {
  const mark = entry.phone ? t('rooms.phone') : entry.silent ? t('rooms.silent') : undefined
  const box = useMentions(entry.text, members)
  return <article ref={box} className={css.mine} data-entry={entry.id}>
    <div>{entry.reply && <blockquote>{t('rooms.reply.to', { who: entry.reply.who === 'me' ? t('rooms.me') : entry.reply.who, text: entry.reply.text })}</blockquote>}{entry.text && <p>{entry.text}</p>}{entry.files && <Pictures files={entry.files} bridge={bridge} />}</div>
    <small>{mark && <span>{mark}</span>}<time>{stampText(entry.at, now, t)}</time></small>
  </article>
})

/** 每个岗位最后一次做完以后，断了或停下、又没接着做的那几段。更早的已经过去了，不再问。 */
function unfinished(entries: readonly RoomEntry[]) {
  const found = new Set<string>(), past = new Set<string>()
  for (const entry of [...entries].reverse()) {
    if (entry.type !== 'turn' || entry.continued || past.has(entry.member)) continue
    if (entry.state === 'done') past.add(entry.member)
    else if ((entry.state === 'failed' || entry.state === 'stopped') && !entry.resumed) found.add(entry.id)
  }
  return found
}

function Words({ text, links = false }: { text: string; links?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // 样式选择器分不出加粗前后的普通文字，也数不出单元格里实际显示的字数。
    for (const strong of box.current!.querySelectorAll('p > strong')) {
      const left = strong.previousSibling, right = strong.nextSibling
      const alone = (!left || /\n[ \t]*$/u.test(left.nodeValue ?? '')) && (!right || right.nodeName === 'BR' || /^[ \t]*\n/u.test(right.nodeValue ?? ''))
      strong.toggleAttribute('data-heading', alone)
      strong.toggleAttribute('data-heading-end', alone && !right)
    }
    for (const cell of box.current!.querySelectorAll('th:first-child, td:first-child')) {
      cell.toggleAttribute('data-short', Array.from(cell.textContent.trim()).length <= 12)
    }
  }, [text])
  return <div ref={box} className={css.words}><Markdown text={text} links={links} /></div>
}

function Steps({ steps, count, parts, t }: { steps: RoomStep[]; count: number; parts: ReturnType<typeof splitTurn>['parts']; t: WorkbenchText }) {
  const rows: ReactNode[] = []
  let index = 0
  const until = (end: number) => {
    while (index < steps.length && count - steps.length + index < end) {
      const step = steps[index++]!
      rows.push(<li key={index} data-s={step.state}><b>{t(`rooms.step.${step.kind}`)}</b><span title={step.text}>{step.text}</span>{step.state === 'failed' && <em>{t('rooms.step.failed')}</em>}</li>)
    }
  }
  for (const [i, part] of parts.entries()) {
    if (part.beforeStep === undefined) continue
    until(part.beforeStep)
    rows.push(<li className={css.progress} key={`p${i}`}>{part.text}</li>)
  }
  until(count)
  return rows.length ? <ol className={css.steps}>{rows}</ol> : null
}

const Turn = memo(function Turn({ entry, waitingOutside, undone, members, room, bridge, t, now, onReply, onStop, onAgain }: { entry: RoomTurn; waitingOutside: boolean; /** 没做完，后面也没有接着做。 */ undone: boolean; members: Room['members']; room: string; bridge: RoomsBridge; t: WorkbenchText; now: number; onReply: (to: Quoted) => void; onStop: (turn: string) => void; onAgain: (turn: RoomTurn) => Promise<boolean> }) {
  const [going, setGoing] = useState(false), [open, setOpen] = useState(false), [all, setAll] = useState<RoomStep[]>()
  const { answer, parts } = splitTurn(entry)
  const live = turnLive(entry.state), last = entry.steps.at(-1)
  const steps = open ? (all ?? entry.steps).toSorted((a, b) => a.at - b.at) : entry.state === 'running' ? entry.steps.slice(-2) : []
  const count = entry.stepCount || parts.filter(part => part.beforeStep !== undefined).length
  useEffect(() => { if (!open || entry.stepCount <= entry.steps.length) return; let on = true; void bridge.steps(room, entry.id).then(list => { if (on) setAll(list) }, () => {}); return () => { on = false } }, [open, entry.stepCount, entry.steps.length, entry.state, bridge, room, entry.id])
  const box = useMentions(live ? entry.text : answer, members), talked = entry.asked?.filter(one => one.kind !== 'permit' && (one.answer !== undefined || !live)) ?? [], permits = open ? entry.asked?.filter(one => one.kind === 'permit') ?? [] : []
  const changes = entry.changes && <RoomChanges room={room} turn={entry} bridge={bridge} t={t} />
  if (entry.projectNotice) return <div className={css.hand} data-entry={entry.id}>{entry.text}{changes}</div>
  return <article ref={box} className={css.turn} data-entry={entry.id} data-agent={entry.agent} data-state={entry.state}>
    <Face name={entry.member} agent={entry.agent} />
    <header><b>{entry.member}</b><span>{waitingOutside ? t('rooms.outside.wait') : stateText(entry, now, t)}{!entry.projectWait && entry.state === 'running' && !entry.check && last && <StepAge at={last.at} t={t} />}</span>
      {undone && <button type="button" className={page.btn} disabled={going} onClick={() => { setGoing(true); void onAgain(entry).then(ok => { if (!ok) setGoing(false) }) }}>{t('rooms.again')}</button>}
      {(count > 0 || entry.asked) && <button type="button" className={css.link} aria-expanded={open} aria-label={t('rooms.steps', { who: entry.member })} onClick={() => setOpen(!open)}>{t('rooms.steps.n', { n: count })}<IconChevronDownOutlineMedium size={12} /></button>}
      {live && <button type="button" className={css.icon} aria-label={t('rooms.stop', { who: entry.member })} title={t('rooms.stop', { who: entry.member })} onClick={() => onStop(entry.id)}><IconStopFillMedium size={12} /></button>}
      {entry.text && <button type="button" className={css.icon} aria-label={t('rooms.reply', { who: entry.member })} title={t('rooms.reply', { who: entry.member })} onClick={() => onReply({ id: entry.id, who: entry.member, member: entry.member, text: opening(answer) })}><ReplyIcon /></button>}</header>
    <Steps steps={steps} count={entry.stepCount} parts={open && !live ? parts : []} t={t} />
    {permits.length > 0 && <ul className={css.asked}>{permits.map(one => {
      const permit = one.permit
      if (permit?.kind === 'command') {
        return <li key={one.id}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', alignItems: 'baseline' }}>
            <PermitText note={permit.note} who={entry.member} t={t} />
            <b>{one.answer ?? t('rooms.asked.none')}</b>
          </div>
          {one.detail && <details><summary>{t('rooms.ask.rawCommand')}</summary><pre>{one.detail}</pre></details>}
        </li>
      }
      return <li key={one.id}><details><summary><span>{one.text}</span><b>{one.answer ?? t('rooms.asked.none')}</b></summary>{one.detail && <pre>{one.detail}</pre>}</details></li>
    })}</ul>}
    {live && parts.length ? parts.map((part, i) => part.beforeStep === undefined
      ? <Words key={i} text={part.text} links />
      : <p key={i} className={css.progress}>{part.text}</p>) : answer && <Words text={answer} links />}
    {entry.files && <Pictures files={entry.files} bridge={bridge} />}
    {talked.length > 0 && <dl className={css.talked}>{talked.map(one => <div key={one.id}><dt>{one.kind === 'research' ? t('rooms.asked.research', { text: one.text }) : one.text}</dt><dd>{one.answer === undefined ? t('rooms.asked.none') : one.kind === 'research' ? t(one.answer ? 'rooms.asked.sent' : 'rooms.asked.skipped') : t('rooms.asked.answer', { text: one.answer })}</dd>
      {open && one.kind === 'question' && one.options.length > 0 && <dd>{t('rooms.asked.options', { text: one.options.join('；') })}</dd>}
      {open && one.kind === 'research' && one.detail && <dd>{t('rooms.asked.first', { text: one.detail })}</dd>}</div>)}</dl>}
    {entry.check && entry.check.state !== 'running' && (entry.check.command
      ? <details className={css.changes}><summary>{checkText(entry.check)}</summary>
        {entry.check.ms !== undefined && <span>{t('rooms.check.time', { s: Math.max(1, Math.ceil(entry.check.ms / 1000)) })}</span>}
        <pre>{entry.check.command}</pre>{entry.check.output && <pre>{entry.check.output}</pre>}
      </details>
      : <p className={css.changes}>{checkText(entry.check)}</p>)}
    {changes}
  </article>
})

/** 等你的那一件，贴在输入框上面；几个岗位都在等，就在这里切换。 */
function Dock({ asks, room, bridge, t, onTell, onDone }: { asks: readonly RoomAsk[]; room: Room; bridge: RoomsBridge; t: WorkbenchText; onTell: (text: string) => void; onDone: () => void }) {
  const [id, setId] = useState<string>(), [own, setOwn] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false)
  const ask = asks.find(one => one.id === id) ?? asks[0]!, words = own[ask.id] ?? (ask.kind === 'research' ? ask.text : '')
  const command = ask.permit?.kind === 'command' ? ask.permit : undefined
  const answer = (text: string) => { if (busy) return; setBusy(true); void bridge.answer(room.key, ask.id, text).catch(() => false).then(ok => { setBusy(false); if (!ok) onTell(t('rooms.ask.failed')); onDone() }) }
  return <section className={css.dock} aria-label={t('rooms.item.need')}>
    <header><Face name={ask.member} agent={ask.agent} small /><b>{ask.member}</b>
      {asks.length > 1 && <Menu className={css.pick} label={t('rooms.ask.pick', { n: asks.length - 1 })} value={ask.id} choices={asks.map(one => {
        const hint = one.permit?.kind === 'command' ? one.permit.note ?? one.text : one.text
        const full = one.permit?.kind === 'check' || one.permit?.kind === 'permissions'
        return { id: one.id, label: one.member, hint: full ? hint : opening(hint).slice(0, 18) }
      })} onPick={setId}>{t('rooms.ask.pick', { n: asks.length - 1 })}<IconChevronDownOutlineMedium size={12} /></Menu>}</header>
    <div key={'body:' + ask.id} className={css.dockBody}>{ask.kind === 'research' ? <p>{t('rooms.ask.research', { who: ask.member })}</p> : command ? <p><PermitText note={command.note} who={ask.member} t={t} /></p> : ask.kind === 'permit' ? <p>{ask.text}</p> : <Words text={ask.text} />}
      {ask.detail && <details open={command ? !command.note || !!command.extra : ask.kind === 'permit' && !ask.permit || ask.detail.length < 200}><summary>{t(command ? 'rooms.ask.rawCommand' : 'rooms.ask.detail')}</summary><pre>{ask.detail}</pre></details>}</div>
    {ask.kind !== 'permit' && <textarea key={'say:' + ask.id} rows={ask.kind === 'research' ? 3 : 1} value={words} aria-label={t(ask.kind === 'research' ? 'rooms.ask.detail' : 'rooms.ask.own')} placeholder={ask.kind === 'question' ? t('rooms.ask.own') : undefined} onChange={event => setOwn({ ...own, [ask.id]: event.target.value })}
      onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !isComposing(event) && ask.kind === 'question' && words.trim()) { event.preventDefault(); answer(words.trim()) } }} />}
    {/* 换到另一件时按钮和输入框都要重新建，不能让停在上一件的焦点把下一件答掉。 */}
    <footer key={ask.id} className={css.dockFoot}>{ask.kind === 'research'
      ? <><button type="button" className={page.btn} data-solid="" disabled={busy || !words.trim()} onClick={() => answer(words.trim())}>{t('rooms.ask.research.go')}</button><button type="button" className={page.btn} disabled={busy} onClick={() => answer('')}>{t('rooms.ask.research.skip')}</button></>
      : words.trim() ? <button type="button" className={page.btn} data-solid="" disabled={busy} onClick={() => answer(words.trim())}>{t('rooms.ask.send')}</button>
      : ask.options.map((option, at) => <button key={option} type="button" className={page.btn} data-solid={at === 0 ? '' : undefined} disabled={busy} onClick={() => answer(option)}>{option}</button>)}</footer>
  </section>
}

export function RoomChat({ found, room, chat, older, bridge, t, now, target, onEarlier, onReply, onStop, onAgain, onAt, onTell, onChanged }: {
  /** 找到的几条，只盖住聊天记录，不碰等你的和输入框。 */ found: ReactNode; room: Room; chat: RoomPage | undefined; /** 往前翻出来的。 */ older: readonly RoomEntry[]; bridge: RoomsBridge; t: WorkbenchText; now: number
  /** 要跳到的那一条；n 变了就再跳一次。 */ target: { id: string; n: number } | undefined
  onEarlier: () => void; onReply: (to: Quoted) => void; onStop: (turn: string) => void; onAgain: (turn: RoomTurn) => Promise<boolean>; onAt: (name: string) => void; onTell: (text: string) => void; onChanged: () => void
}) {
  const box = useRef<HTMLDivElement>(null), stick = useRef(true), top = useRef(0), kept = useRef<{ id: string; top: number }>(), [away, setAway] = useState(false), [fresh, setFresh] = useState(false)
  const outside = room.threads.find(t => t.id === chat?.thread)?.elsewhere
  const seen = new Set(chat?.entries.map(entry => entry.id)), entries = [...older.filter(entry => !seen.has(entry.id)), ...chat?.entries ?? []], last = entries.at(-1), undone = unfinished(entries)
  const mark = last && last.id + (last.type === 'turn' ? last.text.length + last.state : '')
  // 停在底部就跟着新字走，图片晚一步出来也跟着，自己往上翻才算离开；往上翻着看时原地不动，只提示有新回答。
  useLayoutEffect(() => {
    const view = box.current
    if (!view) return
    if (kept.current) { const row = view.querySelector<HTMLElement>(`[data-entry="${CSS.escape(kept.current.id)}"]`); if (row) view.scrollTop += row.getBoundingClientRect().top - kept.current.top; kept.current = undefined }
    else if (stick.current) view.scrollTop = view.scrollHeight
    else setFresh(true)
  }, [mark, older.length])
  useEffect(() => {
    const view = box.current
    if (!view || typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(() => { if (stick.current) view.scrollTop = view.scrollHeight })
    watch.observe(view); if (view.firstElementChild) watch.observe(view.firstElementChild)
    return () => watch.disconnect()
  }, [])
  useEffect(() => { if (!target) return; const row = box.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(target.id)}"]`); if (row) { stick.current = false; bringIntoView(row, 'center'); row.dataset.found = ''; const timer = setTimeout(() => delete row.dataset.found, 2_000); return () => clearTimeout(timer) } }, [target, older.length])
  const down = () => { stick.current = true; setAway(false); setFresh(false); box.current!.scrollTop = box.current!.scrollHeight }
  return <>
    <div className={css.flowBox}>
      {found}
      <div ref={box} className={css.flow} tabIndex={0} role="log" aria-label={room.name} onScroll={event => { const view = event.currentTarget, near = view.scrollHeight - view.scrollTop - view.clientHeight < 48, up = view.scrollTop < top.current; top.current = view.scrollTop; if (near || up) stick.current = near; setAway(!near && !stick.current); if (near) setFresh(false) }}>
        <div className={css.column}>
          {(older.length ? older[0]?.type !== undefined && chat?.more : chat?.more) && <button type="button" className={css.link} data-center="" onClick={() => { const first = entries[0]; if (first) { const row = box.current?.querySelector(`[data-entry="${CSS.escape(first.id)}"]`); if (row) kept.current = { id: first.id, top: row.getBoundingClientRect().top } } onEarlier() }}>{t('rooms.earlier')}</button>}
          {chat && entries.length === 0 && <div className={css.start}><h3>{room.name}</h3><p>{t('rooms.start')}</p><div>{room.members.map(member => <button key={member.name} type="button" className={page.btn} onClick={() => onAt(member.name)}>@{member.name}</button>)}</div></div>}
          {entries.map(entry => entry.type === 'post' ? <Post key={entry.id} entry={entry} members={room.members} bridge={bridge} t={t} now={now} />
            : entry.type === 'handoff' ? <p key={entry.id} className={css.hand} data-entry={entry.id}>{t('rooms.handoff', { from: entry.from, to: entry.to })}</p>
            : <Turn key={entry.id} entry={entry}
              waitingOutside={entry.state === 'queued' && !!outside?.some(p => p.member === entry.member && p.running)} members={room.members} room={room.key} bridge={bridge} t={t} now={now} onReply={onReply} onStop={onStop} onAgain={onAgain} undone={undone.has(entry.id)} />)}
        </div>
      </div>
      {away && <button type="button" className={`${page.btn} ${css.latest}`} onClick={down}>{t(fresh ? 'rooms.gotNew' : 'rooms.latest')}<IconChevronDownOutlineMedium size={12} /></button>}
    </div>
    {chat && chat.asks.length > 0 && <Dock asks={chat.asks} room={room} bridge={bridge} t={t} onTell={onTell} onDone={onChanged} />}
  </>
}
