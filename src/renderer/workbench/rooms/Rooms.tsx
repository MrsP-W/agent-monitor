import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { DispatchBridge } from '../../../shared/dispatch.ts'
import { sendProblems, shownFor, turnLive, type Room, type RoomEntry, type RoomProgress, type RoomTurn, type RoomsBridge, type RoomsSnapshot } from '../../../shared/rooms.ts'
import { IconPanelLeftOutlineMedium, IconChevronDownOutlineMedium, IconCloseOutlineMedium, IconPlusOutlineMedium, IconSearchOutlineMedium } from '../../primitives/icons/index.tsx'
import { dayText } from '../monitor/dispatch-view.ts'
import { stampText } from './shared.tsx'
import { DISPATCH_REFRESH_MS, usePolled, type Follow } from '../DispatchParts.tsx'
import { PaneSplit } from '../PaneSplit.tsx'
import type { WorkbenchText } from '../WorkbenchShell.tsx'
import { isEscape } from '../monitor/keys.ts'
import { fitPane } from '../monitor/layout.ts'
import page from '../DispatchPage.module.css'
import { Faces, Menu } from './parts.tsx'
import { RoomChat } from './RoomChat.tsx'
import { RoomForm } from './RoomForm.tsx'
import { RoomPanel } from './RoomPanel.tsx'
import { emptyDraft, RoomSay, type Draft } from './RoomSay.tsx'
import css from './Rooms.module.css'

const WIDTH = 'dsh-rooms-list'
/** 收起了哪一边，重开监控台还是那样。 */
const FOLDED = 'dsh-rooms-folded'
/** 放得下几栏，和样式表里的分界一致；再窄就是抽屉，不算收起。 */
const LIST_FITS = 700, PANEL_FITS = 1100
type Folded = { list?: boolean; panel?: boolean }
const readFolded = (): Folded => { try { const { list, panel } = JSON.parse(localStorage.getItem(FOLDED) ?? '{}') as Folded; return { list: list === true, panel: panel === true } } catch { return {} } }
/** 没发出去的字、附件、回复的是哪一条，重开监控台都还在；附件本身存在群里，这里只记是哪几个。空的也记着：旧版搬来的那几句，删掉以后不再冒出来。 */
const DRAFTS = 'dsh-monitor-room-drafts'
const draftKey = (place: string) => DRAFTS + ':' + place
function savedDrafts() {
  const drafts = new Map<string, Draft>()
  try {
    const old = localStorage.getItem(DRAFTS)
    if (old) {
      for (const [place, one] of Object.entries(JSON.parse(old) as Record<string, Draft>)) {
        if (typeof one?.text === 'string' && Array.isArray(one.files)) drafts.set(place, one)
      }
    }
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(DRAFTS + ':')) drafts.set(key.slice(DRAFTS.length + 1), JSON.parse(localStorage.getItem(key)!))
    }
    // 旧版所有话题共用一个键。分开存好之前保留原件，避免迁到一半丢掉发送编号。
    if (old) {
      for (const [place, one] of drafts) localStorage.setItem(draftKey(place), JSON.stringify(one))
      localStorage.removeItem(DRAFTS)
    }
  } catch { /* 存不下时仍保留已经读到的草稿。 */ }
  return drafts
}
function saveDraft(place: string, draft: Draft) {
  memory.drafts.set(place, draft)
  try {
    localStorage.setItem(draftKey(place), JSON.stringify(draft))
    return true
  } catch { return false }
}
/** 离开这一页再回来，还停在原来的群、话题和没发出去的字上。 */
const memory = { /** 换过几次话题，离开这一页也算。 */ moves: 0, arrived: 0, key: undefined as string | undefined, threads: new Map<string, string>(), drafts: savedDrafts(), quiet: new Set<string>() }
export function resetRoomsMemory() { Object.assign(memory, { arrived: 0, key: undefined, threads: new Map(), drafts: savedDrafts(), quiet: new Set() }) }
const readWidth = () => { try { return Number(localStorage.getItem(WIDTH)) || undefined } catch { return undefined } }

function progressLine(row: RoomProgress, now: number, t: WorkbenchText) {
  const who = row.member, time = stampText(row.at, now, t)
  if (!row.running) return t('rooms.outside.done', { who, time })
  const where = t(`rooms.outside.${row.place}`, { cli: t('monitor.origin.exec') })
  return t('rooms.outside.live', { who, where, time })
}

function RoomRow({ room, current, t, now, onClick }: { room: Room; current: boolean; t: WorkbenchText; now: number; onClick: (thread?: string) => void }) {
  const wait = room.threads.find(thread => thread.projectWait)?.projectWait
  const asks = room.threads.reduce((sum, thread) => sum + thread.asks, 0), working = room.threads.some(thread => thread.working > 0), unread = !current && room.threads.some(thread => thread.unread)
  const outside = room.threads.flatMap(thread => (thread.elsewhere ?? []).map(row => ({ ...row, thread: thread.id })))
    .sort((a, b) => Number(b.running) - Number(a.running) || b.at - a.at)[0]
  const latest = outside && (outside.running || outside.at > (room.latest?.at ?? 0)) ? outside : undefined
  const at = latest?.at ?? room.latest?.at
  const preview = latest?.running ? t('rooms.outside', { who: latest.member }) : working ? t('rooms.working')
    : latest ? progressLine(latest, now, t) : room.latest ? `${room.latest.who === 'me' ? t('rooms.me') : room.latest.who}：${room.latest.text}` : ''
  return <button type="button" className={css.row} aria-current={current || undefined} data-unread={unread ? '' : undefined} onClick={() => onClick(asks ? room.threads.find(thread => thread.asks)?.id : wait ? room.threads.find(thread => thread.projectWait)?.id : latest?.thread)}>
    <Faces members={room.members} /><b>{room.name}</b>{at !== undefined && <time>{dayText(at, now, t)}</time>}
    <small data-need={asks > 0 ? '' : undefined}>{room.missing ? t('rooms.missing') : asks > 0 ? t('rooms.asks', { n: asks }) : wait ? t('rooms.projectWait', { who: wait }) : preview}</small>
  </button>
}

export interface Arrival { key: string; n: number }

export function RoomsPage({ rooms: bridge, voice, initial, arrival, t, onProgress, onList }: { rooms: RoomsBridge; onProgress: (id: string) => void; /** 新取到的群清单交给外壳用，外壳不另取一份。 */ onList?: ((next: RoomsSnapshot) => void) | undefined; /** 说话输入用的那一份。 */ voice: DispatchBridge; initial?: RoomsSnapshot | null | undefined; /** 从提醒点过来的，要直接打开的群。 */ arrival?: Arrival | undefined; t: WorkbenchText }) {
  const follow = useMemo((): Follow => ({ on: listener => bridge.onChange(key => listener(key ?? '')) }), [bridge])
  const [snapshot, refresh] = usePolled(useCallback(() => bridge.list(), [bridge]), DISPATCH_REFRESH_MS, initial, follow)
  useEffect(() => { if (snapshot) onList?.(snapshot) }, [snapshot, onList])
  const [picked, setPicked] = useState(memory.key), [, redraw] = useState(0), [now, setNow] = useState(Date.now)
  const [side, setSide] = useState<'list' | 'panel'>(), [form, setForm] = useState<{ /** 打开时是哪个群，关上之前一直是它。 */ room?: Room }>(), [toast, setToast] = useState<string>()
  const [finding, setFinding] = useState(false), [words, setWords] = useState(''), [found, setFound] = useState<Awaited<ReturnType<RoomsBridge['find']>>>()
  const [focus, setFocus] = useState(0), [target, setTarget] = useState<{ id: string; n: number }>(), [older, setOlder] = useState<{ thread: string; entries: RoomEntry[]; more: boolean }>(), [naming, setNaming] = useState<string>()
  const rooms = snapshot?.rooms ?? [], room = rooms.find(one => one.key === picked) ?? rooms[0]
  const thread = room && (room.threads.find(one => one.id === memory.threads.get(room.key)) ?? room.threads[0]), key = room?.key, topic = thread?.id
  const otherAsks = rooms.reduce((sum, one) => (one.key === key ? sum : sum + one.threads.reduce((count, item) => count + item.asks, 0)), 0)
  const listButtonLabel = otherAsks > 0 ? t('rooms.back.asks', { n: otherAsks }) : t('rooms.back')
  const own = useMemo((): Follow => ({ ...follow, of: changed => changed === key || !changed }), [follow, key])
  const readChat = useMemo(() => key && topic ? () => bridge.read(key, topic) : undefined, [bridge, key, topic])
  const [chat, refreshChat] = usePolled(readChat, DISPATCH_REFRESH_MS, undefined, own)
  const [items, refreshItems] = usePolled(useMemo(() => key ? () => bridge.items(key) : undefined, [bridge, key]), DISPATCH_REFRESH_MS, undefined, own)
  const need = items?.filter(item => item.state === 'need').length ?? 0
  const again = () => { refresh(); refreshChat(); refreshItems() }

  // 没选过、或选的那个没了，就定在第一个上；不然清单一换顺序，眼前的群会跟着变。刚建的要等清单里有了再说。
  const fresh = useRef<string>()
  useEffect(() => {
    if (!snapshot?.rooms[0] || snapshot.rooms.some(one => one.key === picked)) { if (picked === fresh.current) fresh.current = undefined; return }
    if (picked === undefined || picked !== fresh.current) setPicked(snapshot.rooms[0].key)
  }, [snapshot, picked])
  useEffect(() => { memory.key = key }, [key])
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer) }, [])
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(undefined), 6_000); return () => clearTimeout(timer) }, [toast])
  useEffect(() => { setOlder(undefined); setFinding(false); setWords(''); setFound(undefined); setTarget(undefined); setNaming(undefined) }, [key, topic])
  useEffect(() => { if (key && topic && thread?.unread && chat) void bridge.seen(key, topic).then(refresh, () => {}) }, [bridge, key, topic, thread?.unread, chat, refresh])
  useEffect(() => {
    if (!finding || !words.trim() || !key || !topic) { setFound(undefined); return }
    let live = true
    const timer = setTimeout(() => void bridge.find(key, topic, words.trim()).then(list => { if (live) setFound(list) }, () => {}), 200)
    return () => { live = false; clearTimeout(timer) }
  }, [bridge, finding, words, key, topic])

  const place = `${key}\n${topic}`, here = useRef(place), first = thread?.draft, draft = memory.drafts.get(place) ?? (first ? { ...emptyDraft, ...first } : emptyDraft)
  here.current = place
  useLayoutEffect(() => () => { memory.moves++ }, [place])
  const onDraft = useCallback((change: (now: Draft) => Draft) => {
    const saved = saveDraft(place, change(memory.drafts.get(place) ?? (first ? { ...emptyDraft, ...first } : emptyDraft)))
    if (!saved) setToast(t('rooms.say.draftFailed'))
    redraw(n => n + 1)
    return saved
  }, [place, first, t])
  const go = (next: string) => { setPicked(next); setSide(undefined) }
  useEffect(() => {
    if (!arrival || memory.arrived === arrival.n) return
    memory.arrived = arrival.n
    setForm(undefined); setSide(undefined)
    // 提醒说的是哪个话题，就打开哪个：先看有没有在等人的，再看没读过的。
    void bridge.list().catch(() => null).then(next => {
      const [to = '', said] = arrival.key.split('#'), threads = next?.rooms.find(one => one.key === to)?.threads
      const wanted = threads?.find(one => one.id === said) ?? threads?.find(one => one.asks > 0) ?? threads?.find(one => one.unread)
      if (wanted) memory.threads.set(to, wanted.id)
      setPicked(to); refresh()
    })
  }, [arrival, bridge, refresh])
  const turnTo = (id: string) => { if (key) { memory.threads.set(key, id); redraw(n => n + 1) } }
  const at = (name: string) => { onDraft(old => ({ ...old, text: `@${name} ${old.text}`, id: undefined })); setSide(undefined); setFocus(n => n + 1) }
  // 还空着的新话题就接着用那一个，不再开一个同名的。
  const newThread = () => { const blank = room?.threads.slice(1).find(one => !one.closed && one.empty && one.title === '新话题' && !one.draft && !memory.drafts.get(`${key}\n${one.id}`)?.text && !memory.drafts.get(`${key}\n${one.id}`)?.files.length); if (blank) { turnTo(blank.id); setFocus(n => n + 1) } else if (key) { const from = memory.moves; void bridge.newThread(key).catch(() => null).then(id => { if (id) { if (memory.moves === from) turnTo(id); refresh() } else setToast(t('rooms.item.failed')) }) } }
  const rename = () => { const title = naming?.trim(); setNaming(undefined); if (title && key && topic && title !== thread?.title) void bridge.renameThread(key, topic, title).catch(() => false).then(ok => { if (!ok) setToast(t('rooms.item.failed')); refresh() }) }
  const setClosed = (id: string, closed: boolean, stopping = false) => {
    if (!key) return
    const from = memory.moves
    void bridge.closeThread(key, id, closed, stopping).catch(() => false as const).then(done => {
      if (done !== true) setToast(t(done === 'busy' ? 'rooms.topic.close.busy' : 'rooms.item.failed'))
      // 等结果时你已经去过别处（哪怕又回来了），就留在眼前这个话题，不然接着打的字会发错地方。
      else if (memory.moves === from) turnTo(closed ? room!.threads[0]!.id : id)
      refresh()
    })
  }
  const closedTopics = room?.threads.filter(one => one.closed) ?? []
  const stop = useCallback((turn?: string) => { if (key && topic) void bridge.stop(key, topic, turn).catch(() => false).then(ok => { if (!ok) setToast(t('rooms.stopFailed')); refreshChat() }) }, [bridge, key, topic, t, refreshChat])
  const carryOn = useCallback(({ id, member }: RoomTurn) => {
    if (!room || !topic) return Promise.resolve(false)
    if (!room.members.some(m => m.name === member)) {
      setToast(sendProblems.left)
      return Promise.resolve(false)
    }
    setToast(undefined)
    return bridge.send({ key: room.key, thread: topic, id: crypto.randomUUID(), text: t('rooms.again.say', { who: member }),
      retry: id, shown: shownFor(room, [member]) }).catch(() => ({ state: 'failed' as const })).then(result => {
      if (result.state !== 'ok') setToast(sendProblems[result.state])
      if (result.state === 'changed') refresh()
      refreshChat(); reread.current()
      return result.state === 'ok'
    })
  }, [bridge, room, topic, t, refresh, refreshChat])
  const before = useRef<typeof chat>()
  const earlier = async (until?: string): Promise<void> => {
    if (!key || !topic || !chat) return
    const first = older?.entries[0] ?? chat.entries[0]
    if (!first || !(older?.more ?? chat.more)) return
    const next = await bridge.read(key, topic, first.id, until).catch(() => null)
    // 等这一页的时候又来了新消息：最近一页已经往后挪，挪出去的接上。
    const start = before.current?.thread === topic ? chat.entries.findIndex(entry => entry.id === before.current!.entries[0]?.id) : 0
    if (next && place === here.current) setOlder(old => ({ thread: topic, entries: [...next.entries, ...old?.entries ?? chat.entries.slice(0, Math.max(0, start))], more: next.more }))
  }
  const jump = async (id: string) => { if (![...older?.entries ?? [], ...chat?.entries ?? []].some(entry => entry.id === id)) await earlier(id); setTarget(old => ({ id, n: (old?.n ?? 0) + 1 })) }

  // 往前翻着时来了新消息，最近一页会往后挪：挪出去的那几条接到翻出来的后面，中间不缺。
  useEffect(() => {
    const was = before.current
    before.current = chat
    if (!was || !chat || was.thread !== chat.thread || was === chat) return
    const cut = was.entries.findIndex(entry => entry.id === chat.entries[0]?.id)
    if (cut > 0) setOlder(old => old && old.thread === chat.thread ? { ...old, entries: [...old.entries, ...was.entries.slice(0, cut)] } : old)
    else if (cut < 0) setOlder(undefined)
  }, [chat])
  // 翻出来的旧消息里还有在做的，跟着最近一页一起重读，不停在旧样子上。
  const reread = useRef(() => {})
  reread.current = () => {
    const from = older?.entries[0], to = chat?.entries[0]
    if (!key || !topic || !from || !to || older.thread !== topic) return
    void bridge.read(key, topic, to.id, from.id).catch(() => null).then(next => { if (next && place === here.current) setOlder(old => old && { ...old, entries: next.entries, more: next.more }) })
  }
  useEffect(() => { if (older?.entries.some(entry => entry.type === 'turn' && turnLive(entry.state))) reread.current() }, [chat])
  // 事项来自别的话题：等那个话题读出来再找那一条。
  const [seek, setSeek] = useState<{ thread: string; entry: string }>()
  useEffect(() => { if (seek && seek.thread === topic && chat?.thread === topic) { setSeek(undefined); void jump(seek.entry) } })

  const dayDate = new Date(now)
  const todayKey = `${dayDate.getFullYear()}-${String(dayDate.getMonth() + 1).padStart(2, '0')}-${String(dayDate.getDate()).padStart(2, '0')}`
  const quietKey = room ? `${room.key}:${todayKey}` : ''
  const box = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0), [wanted, setWanted] = useState(readWidth), [folded, setFolded] = useState(readFolded)
  useEffect(() => { if (typeof ResizeObserver === 'undefined' || !box.current) return; const watch = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width)); watch.observe(box.current); return () => watch.disconnect() }, [])
  const fit = fitPane(wanted ?? Math.min(320, Math.max(240, width * .18)), width, 190, 560, 400)
  const resize = (next?: number) => { setWanted(next); try { if (next === undefined) localStorage.removeItem(WIDTH); else localStorage.setItem(WIDTH, String(Math.round(next))) } catch { /* 这次窗口里仍然有效。 */ } }

  const fold = (which: keyof Folded, to: boolean) => { const next = { ...folded, [which]: to }; setFolded(next); try { localStorage.setItem(FOLDED, JSON.stringify(next)) } catch { /* 这次窗口里仍然有效。 */ } }
  // 放得下就把那一栏放回来或收起来，放不下就开关抽屉。
  const drawer = (which: keyof Folded) => width > 0 && width < (which === 'list' ? LIST_FITS : PANEL_FITS)
  const show = (which: keyof Folded) => { if (drawer(which)) setSide(which); else fold(which, false) }
  const hide = (which: keyof Folded) => { if (side === which) setSide(undefined); if (!drawer(which)) fold(which, true) }

  return <div ref={box} className={`${page.dispatch} ${css.rooms}`} data-rooms="" onKeyDown={event => { if (isEscape(event) && side) { event.preventDefault(); setSide(undefined) } }}>
    <div className={css.page} data-side={side} data-no-list={folded.list ? '' : undefined} data-no-panel={folded.panel ? '' : undefined} data-none={!room ? '' : undefined} style={width > 0 ? { '--list': `${fit.value}px` } as CSSProperties : undefined}>
      <nav className={css.list} aria-label={t('rooms.list')}>
        <header><h2>{t('rooms.list')}</h2><button type="button" className={css.icon} aria-label={t('rooms.list.hide')} title={t('rooms.list.hide')} onClick={() => hide('list')}><IconPanelLeftOutlineMedium size={16} /></button><Menu className={css.icon} label={t('rooms.new')} choices={[{ id: 'group', label: t('rooms.new.group') }]} onPick={() => setForm({})}><IconPlusOutlineMedium size={16} /></Menu></header>
        {snapshot?.damaged && <p className={css.unmoved} role="note">{t('rooms.damaged', { names: snapshot.damaged.join('、') })}</p>}
        {snapshot?.unmoved && <p className={css.unmoved} role="note">{t('rooms.unmoved', { names: snapshot.unmoved.join('、') })}</p>}
        <ul className={css.rows}>{rooms.map(one => <li key={one.key}><RoomRow room={one} current={one.key === key} t={t} now={now} onClick={topic => { if (topic) memory.threads.set(one.key, topic); go(one.key); redraw(n => n + 1) }} /></li>)}</ul>
      </nav>
      {width > 0 && <div className={css.split}><PaneSplit pane="rooms" axis="x" label={t('rooms.resize')} fit={fit} onResize={resize} onReset={() => resize()} /></div>}
      {side && <button type="button" className={css.shade} data-window-drag-exclude="" aria-label={t('rooms.panel.close')} onClick={() => setSide(undefined)} />}
      {room && thread ? <>
          <main className={css.chat}>
            <header className={css.tabs}>
              <button type="button" className={css.icon} data-list="" aria-label={listButtonLabel} title={listButtonLabel} onClick={() => show('list')}><IconPanelLeftOutlineMedium size={16} /><b>{room.name}</b>{otherAsks > 0 && <em>{otherAsks}</em>}</button>
              <div role="tablist" aria-label={t('rooms.topics')}>{room.threads.filter(one => !one.closed || one.id === topic).map(one => one.id === topic && naming !== undefined
                ? <input key={one.id} ref={node => node?.focus()} value={naming} maxLength={40} aria-label={t('rooms.topic.rename')} onChange={event => setNaming(event.target.value)} onBlur={rename} onKeyDown={event => { if (event.key === 'Enter') rename(); else if (isEscape(event)) { event.stopPropagation(); setNaming(undefined) } }} />
                : <Fragment key={one.id}><button type="button" role="tab" aria-selected={one.id === topic} data-unread={one.unread && one.id !== topic ? '' : undefined} title={one.id === topic ? t('rooms.topic.rename') : one.title} onClick={() => one.id === topic ? setNaming(one.title) : turnTo(one.id)}>{one.asks > 0 ? <i data-need="" /> : (one.working > 0 || one.elsewhere?.some(p => p.running)) && <i />}<span>{one.title}</span></button>{one.id === topic && one !== room.threads[0] && !one.closed && (one.working > 0 || one.asks > 0
                  ? <Menu className={css.shut} label={t('rooms.topic.close')} choices={[{ id: 'close', label: t('rooms.topic.close.sure') }]} onPick={() => setClosed(one.id, true, true)}><IconCloseOutlineMedium size={14} /></Menu>
                  : <button type="button" className={css.shut} aria-label={t('rooms.topic.close')} title={t('rooms.topic.close')} onClick={() => setClosed(one.id, true)}><IconCloseOutlineMedium size={14} /></button>)}</Fragment>)}</div>
              <button type="button" className={css.icon} aria-label={t('rooms.topic.new')} title={t('rooms.topic.new')} onClick={newThread}><IconPlusOutlineMedium size={16} /></button>{closedTopics.length > 0 && <Menu className={css.icon} label={t('rooms.topic.closed')} choices={closedTopics.map(one => ({ id: one.id, label: one.title }))} onPick={id => setClosed(id, false)}><IconChevronDownOutlineMedium size={14} /></Menu>}<s />
              <button type="button" className={css.icon} aria-pressed={finding} aria-label={t('rooms.find')} title={t('rooms.find')} onClick={() => setFinding(!finding)}><IconSearchOutlineMedium size={16} /></button>
              <button type="button" className={css.icon} data-panel="" aria-label={need ? t('rooms.panel.need', { n: need }) : t('rooms.panel')} title={t('rooms.panel')} onClick={() => show('panel')}><IconPanelLeftOutlineMedium size={16} />{need > 0 && <em>{need}</em>}</button>
            </header>
            {room.spent && !memory.quiet.has(quietKey) && <p className={css.spent} role="note">{t('rooms.spent')}<button type="button" className={css.link} onClick={() => { memory.quiet.add(quietKey); redraw(n => n + 1) }}>{t('rooms.spent.close')}</button></p>}
            {finding && <div className={css.find}><input ref={node => { if (node && !words) node.focus() }} className={css.input} type="search" aria-label={t('rooms.find')} placeholder={t('rooms.find')} value={words} onChange={event => setWords(event.target.value)} /><button type="button" className={css.icon} aria-label={t('rooms.find.close')} onClick={() => setFinding(false)}><IconCloseOutlineMedium size={14} /></button></div>}
            <RoomChat key={place} found={found && <ul className={css.found}>{found.length === 0 ? <li>{t('rooms.find.none')}</li> : found.map(one => <li key={one.id}><button type="button" onClick={() => void jump(one.id)}><b>{one.who === 'me' ? t('rooms.me') : one.who}</b><span>{one.text}</span><time>{stampText(one.at, now, t)}</time></button></li>)}</ul>} room={room} chat={chat ? { ...chat, more: older?.more ?? chat.more } : undefined} older={older && older.thread === topic ? older.entries : []} bridge={bridge} t={t} now={now} target={target} onEarlier={() => void earlier()} onReply={reply => onDraft(old => ({ ...old, reply, id: undefined }))} onStop={stop} onAgain={carryOn} onAt={at} onTell={setToast} onChanged={again} />
            {!!thread.elsewhere?.length && <div className={css.elsewhere}>
              {thread.elsewhere.map(row => <p key={row.member}><span>{progressLine(row, now, t)}</span>
                <button type="button" className={css.link} onClick={() => onProgress(row.id)}>{t('rooms.outside.open')}</button></p>)}
            </div>}
            <RoomSay key={`${place}\nsay`} focus={focus} room={room} thread={thread.id} draft={draft} onDraft={onDraft} working={thread.working > 0} bridge={bridge} voice={voice} t={t} onSent={again} onStopAll={() => stop()} onTell={setToast} onUpdate={change => void bridge.update(room.key, change).catch(() => ({ state: 'failed' as const })).then(result => { if (result.state !== 'ok') setToast(t('rooms.form.error.failed')); refresh() })} />
          </main>
          <RoomPanel key={room.key} room={room} chat={chat ?? undefined} items={items ?? []} bridge={bridge} t={t} now={now} onAt={at} onJump={(to, entry) => { turnTo(to); setSide(undefined); if (entry) setSeek({ thread: to, entry }) }} onManage={() => setForm({ room })} onClose={() => hide('panel')} onChanged={again} onTell={setToast} />
        </> : <main className={css.chat} data-none=""><header className={css.tabs}><button type="button" className={css.icon} data-list="" aria-label={listButtonLabel} title={listButtonLabel} onClick={() => show('list')}><IconPanelLeftOutlineMedium size={16} />{otherAsks > 0 && <em>{otherAsks}</em>}</button></header>
          <div className={css.start}><p>{t(snapshot === null ? 'rooms.loadFailed' : 'rooms.none')}</p><div><button type="button" className={page.btn} data-solid="" onClick={() => setForm({})}>{t('rooms.new.group')}</button></div></div></main>}
      {toast && <p className={css.toast} role="alert">{toast}</p>}
    </div>
    {form && <RoomForm room={form.room} bridge={bridge} t={t} onClose={() => setForm(undefined)} onSaved={saved => { setForm(undefined); fresh.current = saved; refresh(); go(saved) }} onRemoved={() => { setForm(undefined); setPicked(undefined); refresh() }} />}
  </div>
}
