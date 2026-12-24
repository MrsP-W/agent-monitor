import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { taskOwners, taskParts } from '../../shared/group-tasks.ts'
import type { DropLeft } from '../../shared/changes.ts'
import { askOutcomes, dayTokenLine, lookOf, maxThings, permitOptions, taskTokenLine, type DispatchBridge, type GroupChat, type GroupInfo, type GroupMessage } from '../../shared/dispatch.ts'
import { askView, leadView } from '../../shared/group-view.ts'
import { IconAlarmClockOutlineMedium, IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconEyeOutlineMedium, IconFilesDiffOutlineMedium } from '../primitives/icons/index.tsx'
import { AcceptanceSum, DispatchAcceptance } from './DispatchAcceptance.tsx'
import { pendingNotes, unsentChanges } from './DispatchChanges.tsx'
import { Busy, GroupUse, hardBreaks, Live, Message, nameOf, onWay, Outside, permitEnds, PermitAsk, Rivals, Sent, Spent, stampText, type ChatParts, type Closed, type Compacted, type Opened } from './DispatchPage.tsx'
import { Ava, Markdown, Results, Tag } from './DispatchParts.tsx'
import { previewUnsent, previewWaits } from './DispatchPreview.tsx'
import { DispatchSay } from './DispatchSay.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentKeys, busyThings, clockText, dayText, firstSentence, outsideOpen } from './monitor/dispatch-view.ts'
import { aimAt, aimNew, checkSend, holds, knew, locked, missingFiles, onlyProgress, quoteInto, retext, waitsOf, type Aim, type Answering, type Draft, type Mark, type Pending, type Stop, type Unsent } from './monitor/draft-view.ts'
import type { MonitorSession } from './monitor/model.ts'
import { arrange, briefOf, canTalk, chatBlocks, chatBusy, checking, dayStart, defaultTarget, fallsShort, holdOrder, lastSaid, latestBlock, onlyLooks, sameDay, thingBlock, verdictOf, type Block, type BlockLook, type Standard } from './monitor/things-view.ts'
import { isEscape } from './monitor/keys.ts'
import page from './DispatchPage.module.css'
import css from './DispatchThings.module.css'

/** 从别处跳过来要看的：带 id 是那条消息，带 accept 是那件事（GroupTask.id）的验收清单，都不带就是整块。 */
export type Reveal = { readonly key: string; readonly id?: string; readonly accept?: string }
/** 正在问要不要停：block 是在那一块里问的，没有就是群头上的「都停下」。 */
export type HaltAsk = { readonly keys: readonly string[]; readonly block?: string }
const EMPTY_CHAT: Omit<GroupChat, 'key'> = { messages: [], runs: [], outside: [], tasks: [] }
const asMessage = (item: Pending): GroupMessage => ({ id: item.id, at: item.at, from: 'me', kind: 'say', text: item.text, ...(item.answer !== undefined && { answer: item.answer }), ...(item.task !== undefined && { task: item.task }), ...(item.files && { files: [...item.files] }), ...(item.look && { look: item.look }) })
const logId = (block: Block) => `log:${block.id}`
const acceptId = (task: string) => `accept:${task}`
/** 权限询问：打字也会让它作废。 */
const isOpen = (chat: Talk | undefined, message: GroupMessage) => chat?.open.has(message.id) === true

/** 一段对话里算好的几样：还没答的问题、权限询问最后怎样。 */
interface Talk { readonly messages: readonly GroupMessage[]; readonly open: ReadonlySet<string>; readonly ends: ReturnType<typeof permitEnds> }

export interface ThingsProps {
  root: GroupInfo; live: readonly GroupInfo[]; closed: readonly GroupInfo[]
  /** 群里原来那段和每件另开的事的对话；没取到的没有。 */
  chats: ReadonlyMap<string, GroupChat>
  /** 读不到、手上也没有上次的那几段。 */
  unread: ReadonlySet<string>
  pending: readonly Pending[]; now: number; t: WorkbenchText; bridge: DispatchBridge; openId: string | undefined
  /** 展开了的那些；默认都收着。 */
  folds: ReadonlySet<string>; onFold: (id: string, open: boolean) => void
  /** 立项委员会的那一条。 */
  strip: ReactNode
  /** 后台会管立项以后的事。不会时，下面几样都没有，页面和原来一样。 */
  projects?: boolean
  /** 用量到线的提示，在说话框上面；用量上限，在「更多」里。 */
  above?: ReactNode; limits?: ReactNode
  /** 项目自己有几件等他（看结果、网站打不开、用量到线……），和下面各件事里等他的合成一个数。 */
  asking?: number
  /** 项目状态这次没读全：数不出有几件等他，不能说没有。 */
  missed?: boolean
  /** 现在做到第几阶段；结项了是无穷大。替他填进输入框、他又改过的话，那一阶段已经通过时说一声。 */
  step?: number | undefined
  rivals: readonly MonitorSession[]; titleOf: (session: MonitorSession) => string; onOpenSession: ((session: MonitorSession) => void) | undefined
  /** 关掉了哪些提示。 */
  hidden: Closed; onHide: (change: Closed) => void
  /** 这个群的草稿，只有一份；每段对话上一次是不是只看不改。 */
  draft: Draft; looks: ReadonlyMap<string, boolean>
  /** 没送到的几句，等他放回输入框。 */
  unsent: readonly Unsent[]
  /** 正在另开一件事。 */
  opening: boolean
  /** 刚才为什么没发出去；sent 是那一句没发成，换了说给谁就不再写；here 是没法另开，可以改在原来那段里做。 */
  error: { readonly key: string; readonly text: string; readonly sent?: true; readonly here?: true; readonly limit?: true } | undefined
  /** 正在回答的那一题；回完之前别的都点不动。 */
  answering: Answering | undefined
  onDraft: (change: (draft: Draft) => Draft) => void; onTyped: () => void; onAttach: (files: readonly File[], aim: Aim) => void; onUnattach: (local: string) => void; onAlert: (text: string) => void
  /** 换说给谁。 */
  onAim: (aim: Aim) => void
  /** to 是核对过的：说给哪件事、答哪题。 */
  onSay: (aim: Aim, to: Mark) => void; onPutBack: (id: string) => void
  /** 没送到的话他说不要了；没有就不出这个按钮。 */
  onDropLost?: ((id: string) => void) | undefined
  onAnswer: (key: string, ask: string, option: string) => void
  onOpen: ChatParts['onOpen']; onOpenFile: (id: string) => void; onOpenResult: (key: string, message: string, index: number) => void
  compacting: ReadonlySet<string>; compacted: (key: string) => Compacted | undefined; onCompact: (key: string) => void
  haltAsk: HaltAsk | undefined; halting: boolean; onHaltAsk: (ask: HaltAsk | undefined) => void; onHalt: () => void
  dropAsk: string | undefined; /** 删之前后台说还有这些没进项目。 */ dropLeft?: DropLeft | undefined; dropping: boolean; onDropAsk: (key: string | undefined) => void; onDrop: (key: string) => void
  /** 整页打开看改动、看效果、自动开工；block 是从哪一块点的，回来时停在那里，意见也发给它。 */
  onPanel: (key: string, panel: 'changes' | 'preview' | 'auto', block?: Block) => void; autoAlert: boolean
  onBack: () => void
  /** 上次离开时滚到哪、从哪一块去的。 */
  place: { readonly top: number; readonly block?: string | undefined } | undefined; onPlace: (top: number) => void
  reveal: Reveal | undefined; onReveal: (reveal: Reveal) => void; onRevealed: () => void
  /** 总指挥给一条没法核对的标准下结论；后台没有这项能力时不带。 */
  onJudge: ((key: string, task: string, criterion: string, verdict: 'met' | 'unmet') => Promise<boolean>) | undefined
}

/** 一个群：一件事一块，等他定的排最前，做完的按天收起；底下是说话框。 */
export function DispatchThings(props: ThingsProps) {
  const { root, live, closed, chats, unread, pending, now, t, bridge, folds, onFold, hidden, onHide, draft, answering, onPlace, reveal, onRevealed, haltAsk } = props
  const chat = chats.get(root.key)
  const { blocks, notices, talks } = useMemo(() => {
    const said = (key: string) => pending.filter(item => item.key === key && item.heard === undefined).map(asMessage)
    /** 群里已经读到、后台还没回「收下」的：不再单独画，那件事照样算在做。 */
    const heard = (key: string) => pending.flatMap(item => item.key === key ? item.heard ?? [] : [])
    const main = chatBlocks(chat ?? { key: root.key, ...EMPTY_CHAT }, said(root.key), heard(root.key))
    const things = [...live, ...closed], known = new Set(things.map(item => item.key))
    // 刚说的新的一件，副本还没出现在清单里：先按这句话画一块。
    const born = pending.filter(item => item.first && item.root === root.key && !known.has(item.key)).map((item): GroupInfo =>
      ({ key: item.key, name: root.name, dir: '', busy: true, waiting: false, thing: { parent: root.key, title: firstSentence(item.text, 20), state: 'preparing', openedAt: item.at } }))
    const talks = new Map([root, ...things].flatMap((item): [string, Talk][] => {
      const messages = [...chats.get(item.key)?.messages ?? [], ...said(item.key)]
      if (messages.length === 0) return []
      // 已经收尾、没建成的事不能再答：没答的权限询问写成过期。答了还没读回来的仍算等着，卡片留在原位。
      const open = askOutcomes(chats.get(item.key)?.messages ?? []).open, ends = permitEnds(messages), shut = item.thing !== undefined && item.thing.state !== 'open'
      return [[item.key, { messages, open: shut ? new Set() : open, ends: shut ? new Map([...ends, ...[...open].filter(id => ends.has(id)).map(id => [id, 'void'] as const)]) : ends }]]
    }))
    return { notices: main.notices, talks, blocks: [...main.blocks, ...things.map(item => thingBlock(item, chats.get(item.key), said(item.key), heard(item.key))),
      ...born.map(item => thingBlock(item, undefined, said(item.key)))] }
  }, [chats, chat, live, closed, pending, root.key, root.name])

  const card = useRef<HTMLElement>(null), stream = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null), input = useRef<HTMLTextAreaElement>(null)
  // 他正在打字、或在这里选着字，就先不换位置。
  const order = useRef<readonly string[]>(), sorted = arrange(blocks, now)
  const held = () => {
    if (draft.text && input.current && document.activeElement === input.current) return true
    const picked = document.getSelection()
    return picked !== null && !picked.isCollapsed && stream.current?.contains(picked.anchorNode) === true
  }

  const { active, rest } = order.current && held() ? holdOrder(sorted, order.current) : sorted

  /* ── 说给谁：草稿里有东西就照定住的来，空着时跟着现在的情况走 ── */
  const blockOf = (id: string) => blocks.find(block => block.id === id)
  /** 正在回答、还没读回来的不算还在等。 */
  const going = new Set([answering?.id, ...pending.map(item => item.answer)])
  const waitsFor = (block: Block) => { const talk = talks.get(block.key); return talk ? waitsOf(block, talk.messages, talk.open).filter(ask => !going.has(ask.id)) : [] }
  /** 一段对话里还在等他的授权。 */
  const permitsIn = (key: string) => { const talk = talks.get(key); return talk ? talk.messages.filter(message => message.permit && talk.open.has(message.id) && !going.has(message.id)) : [] }
  /** 发给 at 会碰到的、还在等他的。 */
  const waitsAt = (at: Aim) => { const block = blockOf(at.id); return block ? waitsFor(block) : at.here ? permitsIn(at.key) : [] }
  const usual = (info: GroupInfo) => props.looks.get(info.key) ?? info.look === true
  /** 新的一件要不要另开副本。 */
  const apart = chat ? chatBusy(sorted.active) : root.busy || root.waiting
  const kept = draft.aim, keptBlock = kept && blockOf(kept.id), holding = holds(draft)
  /** 还在等他的全部问题和授权；写着字时他看过的只有动笔那时的，清空了没看过的也还是没看过。 */
  const openIds = blocks.flatMap(waitsFor).map(ask => ask.id), late = draft.late === 'cleared' ? openIds.filter(id => !knew(kept!).includes(id)) : draft.late?.filter(id => openIds.includes(id))
  const seenNow = holding && kept ? knew(kept) : late ? openIds.filter(id => !late.includes(id)) : openIds
  const fix = (block: Block | undefined, look = draft.look ?? usual(block?.info ?? root), picked?: Aim['picked'], aside = draft.aside === true, seen = seenNow) => block ? aimAt(block, waitsFor(block), look, picked, chats.get(block.key), aside, seen) : aimNew(root.key, apart, look, picked, seen, !chat && picked !== true)
  // 清空以后查一次：没有他没看过的，就当从头写起。
  useLayoutEffect(() => { if (late && (late.length === 0 || draft.late === 'cleared')) props.onDraft(now => now === draft ? { ...now, late: late.length > 0 ? late : undefined, ...(late.length === 0 && { left: undefined }) } : now) })
  /** 清空前说给的那件自己就有没看过的：还照原来的定着。没看过的是别的事的，就按现在的情形重新定。 */
  const stuck = keptBlock !== undefined && canTalk(keptBlock) && waitsFor(keptBlock).some(ask => late?.includes(ask.id))
  const chosen: Aim = holding && kept ? kept : stuck && kept ? { ...(kept.ask !== undefined && !openIds.includes(kept.ask) ? fix(keptBlock, undefined, kept.picked) : kept), look: draft.look ?? usual(keptBlock?.info ?? root), seen: seenNow } : kept?.picked && (kept.id === '' || (keptBlock && canTalk(keptBlock))) ? fix(keptBlock, undefined, kept.picked) : fix(chat ? defaultTarget(sorted.active) : undefined)
  /** 起草时那段对话还没读到：读到了、里面没有他没见过的题，就定在最近的一件；有就先让他看。没选过对象的，读到了再定说给谁，附件已经存在群里的不换到别的对话。 */
  const caught = (at: Aim, block = blockOf(at.id)): Aim => {
    if (at.unread && at.id === '') {
      if (!chat) return at
      const next = fix(defaultTarget(sorted.active), at.look, at.picked, undefined, at.seen)
      return draft.files.length > 0 && next.key !== root.key ? aimNew(root.key, apart, at.look, at.picked, at.seen) : next
    }
    const read = at.unread && chats.get(at.key); if (!read || !block || waitsFor(block).length > 0) return at; const { unread: _, ...rest } = at; return { ...rest, task: read.tasks[0]?.id }
  }
  const settledAim = caught(chosen)
  /** 光问进度：没选过说给谁、也没有默认的那件，就问最近的一件，不开新任务。 */
  const query = onlyProgress(draft, settledAim, talks.get(settledAim.key))
  const recent = query && settledAim.id === '' && settledAim.picked !== true && !settledAim.unread ? latestBlock(blocks) : undefined
  const aim: Aim = recent ? fix(recent, undefined, undefined, true, openIds) : settledAim
  const to = blockOf(aim.id), waiting = to?.sending === true
  useEffect(() => { if (holding && settledAim !== kept) props.onDraft(now => now.aim === kept ? { ...now, aim: settledAim } : now) })
  /** 现在能不能发、发给谁。群里的对话还没取到时，群里的事先不判断，免得把还在的说成没了；另开的事在不在看群清单，不等它。 */
  const check = (at: Aim) => { const block = blockOf(at.id); return checkSend(draft, at, { chat: chats.get(at.key), known: chat !== undefined || at.key !== root.key, alive: block !== undefined && canTalk(block), waits: waitsAt(at), apart,
    sending: block?.sending === true, queued: answering !== undefined || pending.some(item => item.key === at.key), full: busyThings(root, live) >= maxThings }) }
  const { stale: turned, stop, to: ready } = check(aim)
  /** 没法另开副本，改在原来那段对话里做：一样先核对，能发就发；有授权在等就先定在那里，写明会怎样，等他确认。他动笔时要另开副本，那时看过的授权不算。 */
  const goHere = () => {
    const { apart: _, ...rest } = aim, permits = permitsIn(root.key).map(ask => ask.id), at: Aim = { ...rest, here: true, seen: aim.seen.filter(id => !permits.includes(id)), recheck: aim.seen.filter(id => permits.includes(id)) }, { to: mark } = check(at)
    if (mark) props.onSay(at, mark); else props.onAim(at)
  }
  const stale = holding ? turned : undefined
  const busy = locked(draft)
  /** 改在原来那段里做时，等着授权的是哪件。 */
  const waitingIn = aim.here && blocks.find(block => block.key === aim.key && waitsAt(aim).some(ask => block.messages.some(own => own.id === ask.id)))?.title
  const askText = (id: string) => { const found = talks.get(aim.key)?.messages.find(message => message.id === id); return found ? firstSentence(askView(found.text, found.options).question, 24) : '' }
  /** 看过变化以后能怎么发，每个按钮一种，按钮上写明这句话会变成什么。 */
  const ways = ((): { label: string; aim: Aim }[] => {
    if (stale === undefined || stale === 'gone') return []
    if (stale === 'permit') return [{ label: t('dispatch.sayTo.deny'), aim: { ...aim, seen: [...aim.seen, ...waitsAt(aim).map(ask => ask.id)] } }]
    if (!to) return [{ label: t('dispatch.sayTo.confirm'), aim: fix(to, aim.look, aim.picked) }]
    const waits = waitsFor(to), asks = waits.filter(ask => !ask.permit), permits = waits.filter(ask => ask.permit).map(ask => ask.id)
    const all = [...aim.seen, ...waits.map(ask => ask.id)], newest = asks.at(-1)?.id
    // 不答题的话一发，等着的授权就作废：没看过的、本来在答题用不着管的，留着再单独确认一次。
    const seen = [...aim.seen.filter(id => aim.ask === undefined || !permits.includes(id)), ...asks.map(ask => ask.id)]
    const plain: Aim = { ...(aim.ask !== undefined || aim.unread ? fix(to, aim.look, aim.picked, true) : aim), seen }
    if (draft.aside) return [{ label: t('dispatch.sayTo.confirm'), aim: plain }]
    const still = asks.some(ask => ask.id === aim.ask)
    return [...(newest !== undefined && newest !== aim.ask ? [{ label: t('dispatch.sayTo.answer', { ask: askText(newest) }), aim: fix(to, aim.look, aim.picked, false, all) }] : []),
      still ? { label: t('dispatch.sayTo.keep', { ask: askText(aim.ask!) }), aim: { ...aim, seen: all } } : { label: t(newest !== undefined ? 'dispatch.sayTo.plain' : 'dispatch.sayTo.confirm'), aim: plain }]
  })()
  const missing = props.unread.has(aim.key), whys: Record<Stop, string> = {
    full: t('dispatch.thing.new.full', { n: maxThings }), sending: t('dispatch.sayTo.waitNote'), queued: t('dispatch.sayTo.answerWait'), words: t(aim.apart ? 'dispatch.thing.new.needText' : 'dispatch.sayTo.words'),
    unread: aim.id === '' ? t(missing ? aim.here ? 'dispatch.sayTo.unreadHere' : 'dispatch.sayTo.unreadAll' : 'dispatch.sayTo.readingAll') : t(missing ? 'dispatch.sayTo.unread' : 'dispatch.sayTo.reading', { title: aim.title ?? t('dispatch.block.early') }) }
  /** 还没写字时，只有新的一件开不了才先说。 */
  const blocked = stop && (holding || stop === 'full') ? whys[stop] : undefined
  /** 改字。带进来的意见一段都不剩、框里还有别的：从这里起是普通的话，重新定答哪题；没看过的题还是没看过。 */
  const rewrite = (now: Draft, text: string): Draft => {
    const next = retext(now, text), at = next.aim
    return now.aside && !next.aside && holds(next) && at && at.id !== '' ? { ...next, aim: fix(blockOf(at.id), at.look, at.picked, false, at.seen) } : next
  }
  /** 改草稿：第一次有内容时把现在的对象定住。 */
  const edit = (change: (now: Draft) => Draft) => props.onDraft(now => change({ ...now, aim: holds(now) && now.aim ? now.aim : aim }))
  /** 换成说给这一块；没有就是新的一件。写着的字和选过的权限都留着。已经说给它的不重新定，说给过它的照原来定的：来了新题要先看过。 */
  const aimTo = (id: string) => {
    const next = blockOf(id), look = holding ? aim.look : undefined, was = id === '' ? undefined : draft.left?.find(one => one.id === id)
    if (busy || (holding && kept?.id === id && aim.id === id && !(id === '' && aim.unread)) || (id !== '' && !(next && canTalk(next)))) return
    const fresh = fix(next, look, true)
    props.onAim(was ? { ...was, look: fresh.look, seen: seenNow, picked: true, ...(draft.aside && { ask: undefined }) } : fresh)
  }
  /** 清单上的「改标准」「让他们改」「还不对」：把话放进输入框、说给那件事，不发出去，也不算回答它还在等的问题。写着给别的事、或正在答题的话时不动它，说一声：对话、哪件事、答不答题都一样才接在后面。 */
  const quote = (id: string, task: string, text: string) => {
    const block = blockOf(id)
    if (!block || !canTalk(block)) return
    const joins = (at: Aim | undefined) => at?.id === id && at.task === task && at.ask === undefined
    if (busy || (holding && !joins(kept))) { props.onAlert(t(busy ? 'dispatch.accept.wait' : 'dispatch.accept.hold')); input.current?.focus({ preventScroll: true }); return }
    const at = { ...fix(block, undefined, true, true), task }
    quoted.current = true
    props.onTyped()
    props.onDraft(now => locked(now) || (holds(now) && !joins(now.aim)) ? now : quoteInto({ ...now, aim: holds(now) ? now.aim : at }, text))
  }
  // 「还不对」要等后台记下才放字：那时照最新的草稿来。
  const quoteNow = useRef(quote), quoted = useRef(false)
  quoteNow.current = quote
  useEffect(() => {
    const box = input.current
    if (!quoted.current || !box) return
    quoted.current = false
    box.focus({ preventScroll: true })
    box.setSelectionRange(box.value.length, box.value.length)
    box.scrollTop = box.scrollHeight
  }, [draft.text])
  const talk = talks.get(aim.key), ask = aim.ask === undefined ? undefined : talk?.messages.find(message => message.id === aim.ask)
  const asked = ask && lookOf(talk!.messages, ask)
  const voids = !ask && (!query || aim.id === '') && !aim.apart && talk !== undefined && talk.messages.some(message => message.permit && talk.open.has(message.id))
  const asking = to !== undefined && waitsFor(to).some(item => !item.permit)
  const note = [ask && !query && openIds.includes(ask.id) && t('dispatch.sayTo.will', { ask: askText(ask.id) }), !ask && !query && asking && (draft.aside ? t('dispatch.sayTo.aside') : !stale && t('dispatch.sayTo.notAnswer')), voids && t('dispatch.sayTo.permit'), ask && asked !== aim.look && t(asked ? 'dispatch.sayTo.lookOn' : 'dispatch.sayTo.lookOff'), !ask && to?.info?.thing?.auto !== undefined && t('dispatch.thing.autoNote'), holding && aim.apart && t('dispatch.sayTo.apartNote'),
    draft.filled?.step !== undefined && props.step !== undefined && draft.filled.step < props.step && (props.step === Infinity ? t('project.draft.closed') : t('project.draft.passed', { n: draft.filled.step + 1 }))].filter(line => typeof line === 'string')

  /* ── 滚动：刷新时正在看的不动 ── */
  // 记的是读到的那一条和它离顶边多远；重排后节点换了新的，就按编号再找。
  const anchor = useRef<{ node: HTMLElement; id: string | undefined; top: number }>()
  const edge = () => stream.current!.getBoundingClientRect().top
  const mark = (node?: HTMLElement | null) => {
    if (!stream.current) return
    const top = edge(), all = node ? [] : [...stream.current.querySelectorAll<HTMLElement>('[data-keep], [data-msg]')].map(item => ({ item, box: item.getBoundingClientRect() }))
    // 正压着顶边的那条最要紧，没有就用下面第一条。
    const pick = node ?? (all.findLast(({ box }) => box.top <= top && box.bottom > top) ?? all.find(({ box }) => box.top >= top))?.item
    anchor.current = pick ? { node: pick, id: pick.closest<HTMLElement>('[data-msg]')?.dataset.msg ?? pick.closest<HTMLElement>('[data-block]')?.dataset.block, top: pick.getBoundingClientRect().top - top } : undefined
  }
  const settle = () => {
    const box = stream.current, at = anchor.current
    if (!box || !at || box.scrollTop <= 0) return
    const node = at.node.isConnected ? at.node : [...box.querySelectorAll<HTMLElement>('[data-msg], [data-block]')].find(item => at.id !== undefined && (item.dataset.msg === at.id || item.dataset.block === at.id))
    if (!node) return
    const moved = node.getBoundingClientRect().top - edge() - at.top
    if (Math.abs(moved) >= 1) box.scrollTop += moved
  }
  const [marked, setMarked] = useState<string>()
  const seen = useRef({ mine: pending.length, placed: false })
  // 重排会把正在用的按钮挪走、点过的卡片会收掉：焦点还给它，它没了就给那一块。
  const focused = document.activeElement instanceof HTMLElement && stream.current?.contains(document.activeElement) ? document.activeElement : undefined
  const home = focused?.closest<HTMLElement>('[data-block]')?.dataset.block
  const blockNode = (id: string | undefined) => id === undefined ? undefined : [...stream.current?.querySelectorAll<HTMLElement>('[data-block]') ?? []].find(node => node.dataset.block === id)
  /** 不在最上面时新来的、等他定的一条；看见过、点过就不再提。 */
  const [fresh, setFresh] = useState<string>()
  const met = useRef<Set<string>>()
  const look = () => {
    const box = stream.current
    if (!box || !chat) return
    const open = blocks.flatMap(block => { const talk = talks.get(block.key); return talk ? waitsOf(block, talk.messages, talk.open) : [] }).map(ask => ask.id)
    met.current ??= new Set(open)
    const view = box.getBoundingClientRect()
    for (const id of open) { const row = msgNode(id)?.getBoundingClientRect(); if (box.scrollTop <= 8 || (row && row.bottom > view.top && row.top < view.bottom)) met.current.add(id) }
    setFresh(open.find(id => !met.current!.has(id)))
  }
  const msgNode = (id: string) => [...stream.current?.querySelectorAll<HTMLElement>('[data-msg]') ?? []].find(item => item.dataset.msg === id)
  useLayoutEffect(() => {
    const box = stream.current!
    // 正在看的那件刚移进历史：接着展开。看过程或展开过里面的内容、或顶边正压在它上面，都算正在看。
    const left = rest.find(block => order.current?.includes(block.id) && !folds.has(block.id) && ((box.scrollTop > 0 && (anchor.current?.id === block.id || block.messages.some(message => message.id === anchor.current?.id)))
      || [...folds].some(id => id === logId(block) || block.messages.some(message => id.endsWith(`:${message.id}`)))))
    order.current = active.map(block => block.id)
    if (left) { onFold(left.id, true); return }
    if (focused && document.activeElement === document.body) (focused.isConnected ? focused : blockNode(home))?.focus({ preventScroll: true })
    settle()
    if (!seen.current.placed) {
      seen.current.placed = true
      if (props.place && !reveal) { box.scrollTop = props.place.top; blockNode(props.place.block)?.focus({ preventScroll: true }) }
    }
    // 自己刚说了话：那一块不在眼前就滚过去。
    if (pending.length > seen.current.mine) {
      const last = pending.at(-1)!.id, node = blockNode(blocks.find(block => block.messages.some(message => message.id === last))?.id)
      if (node) {
        const view = box.getBoundingClientRect(), row = node.getBoundingClientRect()
        if (row.top < view.top || row.top > view.bottom - 160) box.scrollTop += row.top - view.top - 12
      }
    }
    seen.current.mine = pending.length
    find()
    mark()
    look()
  })
  /** 跳到别处点过来的那条：收着的先展开，再滚过去并把焦点放上去。 */
  const find = () => {
    if (!reveal) return
    const { key, id, accept } = reveal, box = stream.current!
    const block = accept !== undefined ? blocks.find(item => item.key === key && item.standards?.some(one => one.id === accept)) : id === undefined ? blocks.find(item => item.id === key) : blocks.find(item => item.key === key && item.messages.some(message => message.id === id)) ?? blocks.find(item => item.id === key)
    if (block && rest.includes(block) && !folds.has(block.id)) { onFold(block.id, true); return }
    // 另开的事里更早那件的清单收着，先展开。
    if (block && accept !== undefined && block.standards!.some(one => one.id === accept && !one.now) && !folds.has(acceptId(accept))) { onFold(acceptId(accept), true); return }
    const node = accept !== undefined ? [...box.querySelectorAll<HTMLElement>('[data-accept]')].find(item => item.dataset.accept === accept) : id === undefined ? blockNode(block?.id) : [...box.querySelectorAll<HTMLElement>('[data-msg]')].find(item => item.dataset.msg === id && item.closest<HTMLElement>('[data-block]')?.dataset.block === block?.id)
    if (!node) {
      if (id === undefined) { if (!block && chats.has(key)) { box.scrollTop = 0; onRevealed() } }
      else if (block?.messages.some(message => message.id === id) && !folds.has(logId(block))) onFold(logId(block), true)
      // 手上还没有那条：等新的取回来再找，确实没有的由外面说一声。
      return
    }
    go(node, id)
    // 没写着东西时，接下来的话就说给它。
    if (block && !holding) aimTo(block.id)
    onRevealed()
  }
  const go = (node: HTMLElement, id?: string) => {
    // 只滚这一列，把那条放到中间，比框还高就从头看起。scrollIntoView 会连外面的框一起推走。
    const box = stream.current!, view = box.getBoundingClientRect(), row = node.getBoundingClientRect()
    box.scrollTop += row.top - view.top - (id === undefined ? 12 : Math.max(0, (view.height - row.height) / 2))
    node.focus({ preventScroll: true })
    setMarked(id ?? (node.dataset.accept === undefined ? node.dataset.block : acceptId(node.dataset.accept)))
  }
  const jump = () => { const node = fresh && msgNode(fresh); if (!node) return; met.current!.add(fresh); setFresh(undefined); go(node, fresh); const block = node.closest<HTMLElement>('[data-block]')?.dataset.block; if (block && !holding) aimTo(block) }
  useEffect(() => {
    if (marked === undefined) return
    const timer = setTimeout(() => setMarked(undefined), 6_000)
    return () => clearTimeout(timer)
  }, [marked])
  // 图片出来、窗口变宽也会把内容推走。
  const settleNow = useRef(settle)
  settleNow.current = settle
  useLayoutEffect(() => {
    if (!list.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => settleNow.current())
    observer.observe(list.current)
    return () => observer.disconnect()
  }, [])

  /* ── 各种提示 ── */
  const rivals = props.rivals.filter(session => !hidden.rivals?.has(session.id))
  const everyOutside = [...new Map([root, ...live].flatMap(item => chats.get(item.key)?.outside ?? []).map(run => [run.id, run])).values()]
  const outside = everyOutside.filter(run => !hidden.outside?.has(run.id))
  const [outsideShown, setOutsideShown] = useState<boolean>()
  const outsideOn = outsideShown ?? outsideOpen(outside)
  // 关掉提示后按钮没了，焦点交给说话框。
  const hide = (change: Closed) => { onHide(change); input.current?.focus({ preventScroll: true }) }
  const today = notices.filter(message => sameDay(message.at, now)), notice = today.at(-1)
  const older = notices.filter(message => message !== notice)
  const loading = !chat && !unread.has(root.key) && root.last !== undefined
  const empty = blocks.length === 0 && notices.length === 0 && !loading && !unread.has(root.key)
  useEffect(() => { if (empty) input.current?.focus({ preventScroll: true }) }, [empty])
  const heard = useHeard([...talks].flatMap(([key, item]) => closed.some(thing => thing.key === key) ? [] : item.messages), chat !== undefined, t)

  const busyKeys = [root, ...live].filter(item => item.busy || (chats.get(item.key)?.runs.length ?? 0) > 0 || !!chats.get(item.key)?.claude || blocks.some(block => block.key === item.key && checking(block))).map(item => item.key)
  const count = (...looks: BlockLook[]) => active.filter(block => looks.includes(block.look)).length
  const waits = count('ask', 'permit'), bad = count('failed'), halted = count('stopped'), working = count('running', 'preparing'), short = active.filter(block => block.look === 'done' && fallsShort(block)).length
  const asksAll = waits + (props.asking ?? 0), summary = [asksAll > 0 && t('dispatch.group.asks', { n: asksAll }), bad > 0 && t('dispatch.group.failed', { n: bad }), short > 0 && t('dispatch.group.short', { n: short }), working > 0 && t('dispatch.group.busy', { n: working }), halted > 0 && t('dispatch.group.stopped', { n: halted })].filter(Boolean).join(' · ')

  /** 停这段对话会一起停下的那几件；没有正在动手的，就是等着他、还占着的那件。 */
  const halts = (of: string) => { const own = active.filter(block => block.key === of), at = own.filter(block => block.look === 'running' || block.look === 'preparing' || block.look === 'queued' || block.runs.length > 0 || block.claude || checking(block)); return at.length > 0 ? at : own.filter(block => block.look === 'ask' || block.look === 'permit') }
  const titles = (list: readonly Block[]) => list.map(block => `「${block.title ?? t('dispatch.block.early')}」`).join('')

  /** 开着的确认框现在点下去会停哪些：点开以后做完了的不算，没点到的那几段也不算。 */
  const toHalt = busyKeys.filter(key => haltAsk?.keys.includes(key)).flatMap(halts), stopping = toHalt.filter(block => block.title !== undefined)
  const over = haltAsk !== undefined && !props.halting && chat !== undefined && (haltAsk.block === undefined ? !haltAsk.keys.some(key => busyKeys.includes(key)) : toHalt.length === 0 || !active.some(block => block.id === haltAsk.block))
  useEffect(() => { if (over) props.onHaltAsk(undefined) }, [over])
  const partsOf = (block: { key: string }): ChatParts => ({ t, now, openId: props.openId, bridge, onOpen: props.onOpen, onOpenFile: props.onOpenFile, onOpenResult: (message, index) => props.onOpenResult(block.key, message, index) })
  /** 一件事里的消息：分工下面跟着它的标准，核对结果能点去看清单。 */
  const blockParts = (block: Block): ChatParts => {
    const { standards } = block
    if (!standards) return partsOf(block)
    const read = chats.get(block.key), owners = read && (read.owners ?? taskOwners(read.messages, taskParts(read.messages), read.runs))
    const plans = new Map(standards.flatMap(one => {
      const plan = block.messages.findLast(message => message.kind === 'plan' && (!block.info || owners?.[message.id] === one.id))
      return plan ? [[plan.id, { acceptance: one.acceptance, onQuote: one.now && canTalk(block) && block.look !== 'done' ? (text: string) => quote(block.id, one.id, text) : undefined }] as const] : []
    }))
    return { ...partsOf(block), plans, toAccept: task => {
      const one = standards.find(item => item.id === task || item.id === owners?.[task])
      return one && (() => props.onReveal({ key: block.key, accept: one.id }))
    } }
  }
  const view = (block: Block, bare: boolean) => <BlockView key={block.id} block={block} bare={bare} props={props} talk={talks.get(block.key)} parts={blockParts(block)} onQuote={(task, text) => quoteNow.current(block.id, task, text)} marked={marked} look={(holding || kept?.picked) && aim.key === block.key ? aim.look : usual(block.info ?? root)}
    chat={chats.get(block.key)} locked={busy} onTalk={() => { aimTo(block.id); input.current?.focus({ preventScroll: true }) }}
    halts={busyKeys.length > 0 && busyKeys.includes(block.key) && (busyKeys.length > 1 || halts(block.key).length > 1) && halts(block.key).includes(block) ? halts(block.key) : NO_BLOCKS} asking={haltAsk?.block === block.id ? toHalt : NO_BLOCKS} titles={titles} />
  const dayOf = (at: number) => dayStart(Math.min(at, now)), days = [...new Set([...rest.map(block => block.lastAt), ...older.map(message => message.at)].map(dayOf))].sort((a, b) => b - a)
  // 没送到的话写在它自己那一块里；那一块不在眼前就写在说话框上面。
  const lost = props.unsent.filter(item => item.root === root.key && !active.some(block => block.id === item.key))

  // 能选的；同名的写上时间，选着的那件说不了话时也列着、点不动。
  const open = [...active, ...(to && !active.includes(to) ? [to] : [])].filter(canTalk), nameFor = (block: Block) => block.title ?? t('dispatch.block.early')
  // 群里的对话没读到、他也没选过：先不算选了哪件，他选「新的一件事」才选得上。
  const later = aim.id === '' && aim.unread === true
  const targets = [...(later ? [{ id: LATER, label: t('dispatch.sayTo.later'), off: true }] : []), { id: '', label: t('dispatch.sayTo.new') }, ...open.map(block => ({ id: block.id, label: open.some(other => other !== block && nameFor(other) === nameFor(block))
    ? t('dispatch.sayTo.dated', { title: nameFor(block), time: stampText(block.startedAt, now, t) }) : t('dispatch.sayTo.old', { title: nameFor(block) }) })),
  ...(aim.id !== '' && !(to && canTalk(to)) ? [{ id: aim.id, off: true, label: waiting ? t('dispatch.sayTo.wait') : t('dispatch.sayTo.closed', { title: aim.title ?? t('dispatch.block.early') }) }] : [])]

  /* ── 拖文件进来 ── */
  const [drop, setDrop] = useState(false)
  const carries = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files')
  const dragOver = (event: DragEvent<HTMLElement>) => { if (!carries(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDrop(true) }
  const attach = (files: readonly File[]) => props.onAttach(files, aim)

  const losts = lost.map(item => <Lost key={item.id} item={item} holding={holding} onPutBack={props.onPutBack} onDrop={props.onDropLost} t={t} />)
  return <section ref={card} className={`${page.chat} ${css.card}`} aria-label={root.name} data-projects={props.projects ? '' : undefined} onDragEnter={dragOver} onDragOver={dragOver} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(false) }}
    onDrop={event => { if (!carries(event)) return; event.preventDefault(); setDrop(false); attach(Array.from(event.dataTransfer.files)); input.current?.focus({ preventScroll: true }) }}>
    <header className={css.head}>
      <button type="button" className={page.back} aria-label={t('dispatch.back')} onClick={props.onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2 title={root.dir}>{root.name}</h2>
      <p className={css.sum}>{summary || (loading || props.missed || unread.has(root.key) ? '' : t('dispatch.group.calm'))}</p>
      {busyKeys.length > 0 && <button type="button" className={page.btn} data-quiet="" onClick={() => props.onHaltAsk({ keys: busyKeys })}>{t('dispatch.halt')}</button>}
      <More props={props} chat={chat} />
      {haltAsk && !haltAsk.block && !over && <Confirm className={css.sheet} label={t('dispatch.halt')} title={t('dispatch.haltTitle', { name: root.name })} body={(stopping.length > 0 ? t('dispatch.haltList', { titles: titles(stopping) }) : '') + t('dispatch.haltBody')}
        yes={t(props.halting ? 'dispatch.stopping' : 'dispatch.halt')} no={t('dispatch.stopNo')} busy={props.halting} onYes={props.onHalt} onNo={() => props.onHaltAsk(undefined)} />}
    </header>
    <CompactNote compacted={props.compacted(root.key)} t={t} />
    <div ref={stream} className={css.stream} onScroll={event => { onPlace(event.currentTarget.scrollTop); mark(); look() }} onClickCapture={event => mark((event.target as HTMLElement).closest<HTMLElement>('button'))}>
      <div ref={list} className={css.blocks}>
        {props.strip}
        {rivals.length > 0 && <Rivals rivals={rivals} titleOf={props.titleOf} onOpen={props.onOpenSession} onClose={() => hide({ rivals: new Set([...hidden.rivals ?? [], ...props.rivals.map(session => session.id)]) })} now={now} t={t} />}
        {notice && <Message message={notice} ended={undefined} marked={marked === notice.id} parts={partsOf(root)} />}
        {loading && <p className={css.wait} role="status">{t('dispatch.group.loading')}</p>}
        {!chat && unread.has(root.key) && <p className={css.wait} role="status">{t('dispatch.group.unread')}</p>}
        {chat?.lost && <p className={css.wait} role="note">{t('dispatch.group.lost', { n: chat.lost })}</p>}
        {empty && <div className={css.empty}><h3>{t('dispatch.empty.title')}</h3><p>{t('dispatch.empty.body')}</p></div>}
        {active.map(block => view(block, false))}
        {outside.length > 0 && <Outside runs={outside} shown={outsideOn} onToggle={() => setOutsideShown(!outsideOn)} onClose={() => hide({ outside: new Set([...hidden.outside ?? [], ...everyOutside.map(run => run.id)]) })} parts={partsOf(root)} />}
        {days.map(day => <section key={day} className={css.day} aria-label={dayName(day, now, t)}><h3>{dayName(day, now, t)}</h3>
          {older.filter(message => dayOf(message.at) === day).map(message => <Message key={message.id} message={message} ended={undefined} marked={marked === message.id} parts={partsOf(root)} />)}
          {rest.filter(block => dayOf(block.lastAt) === day).map(block => <Fold key={block.id} id={block.id} className={css.old} folds={folds} onFold={onFold}
            label={<>{(block.title !== undefined || block.look !== 'done') && <State block={block} t={t} />}<b>{block.title ?? t('dispatch.block.early')}</b><span>{briefOf(block)}</span><time>{clockText(block.lastAt)}</time></>}>{() => view(block, true)}</Fold>)}</section>)}
      </div>
    </div>
    <div className={css.dock}>
      {fresh !== undefined && <button type="button" className={`${page.btn} ${css.jump}`} data-solid="" onClick={jump}>{t('dispatch.group.jump')}</button>}
      {!props.projects ? losts : (Boolean(props.above) || lost.length > 0) && <div className={css.extras} data-extras="" role="group" aria-label={t('project.extras')} tabIndex={-1}>{props.above}{losts}</div>}
      <DispatchSay input={input} bridge={bridge} t={t} to={later ? LATER : aim.id} targets={targets} onTo={aimTo} place={aim.id === '' && !aim.unread ? t(aim.apart ? 'dispatch.sayTo.apart' : 'dispatch.sayTo.inPlace') : undefined} draft={draft} drop={drop} error={props.error?.text} onHere={props.error?.here && aim.id === '' && aim.apart ? goHere : undefined}
        stale={stale && t(`dispatch.sayTo.stale.${stale}`, { title: (aim.here ? waitingIn : aim.title) ?? t('dispatch.block.early') })} ways={ways.map(way => ({ label: way.label, onPick: () => props.onAim(way.aim) }))}
        look={aim.look} onLook={next => props.onDraft(now => ({ ...now, look: next, aim: { ...(holds(now) && now.aim ? now.aim : aim), look: next, picked: (holds(now) && now.aim ? now.aim : aim).picked ?? 'look' } }))} note={note} blocked={blocked} opening={aim.apart === true && props.opening}
        placeholder={t(aim.look ? 'dispatch.look.placeholder' : ask ? 'dispatch.sayTo.ask' : to ? 'dispatch.sayTo.placeholder' : 'dispatch.say.placeholder')}
        onDraft={text => { edit(now => rewrite(now, text)); props.onTyped() }} onSpeaking={on => on ? edit(now => ({ ...now, speaking: true })) : props.onDraft(now => ({ ...now, speaking: false }))}
        onSpeech={(tail, next) => props.onDraft(now => now.text.endsWith(tail) ? rewrite(now, now.text.slice(0, now.text.length - tail.length) + next) : now)}
        onSend={() => { if (ready) props.onSay(aim, ready) }} onAttach={attach} onUnattach={props.onUnattach} onAlert={props.onAlert} />
    </div>
    <span className={page.hidden} aria-live="polite">{heard}</span>
  </section>
}

/** 说给谁还没定：和哪一块的 id 都不会重。 */
const LATER = 'later:'
const NO_BLOCKS: readonly Block[] = []
const NO_STANDARDS: readonly Standard[] = []
/** 分组的日子；不是今年的带上年份。 */
const dayName = (at: number, now: number, t: WorkbenchText) => {
  const day = new Date(at), text = dayText(at, now, t)
  return sameDay(at, now) ? t('dispatch.days.today') : day.getFullYear() !== new Date(now).getFullYear() && text !== t('dispatch.yesterday') ? t('dispatch.fullDate', { y: day.getFullYear(), m: day.getMonth() + 1, d: day.getDate() }) : text
}
/** 读屏：有人说了新的话就念一句。打开页面时已经在的不念。 */
function useHeard(messages: readonly GroupMessage[], ready: boolean, t: WorkbenchText): string {
  const last = messages.reduce<GroupMessage | undefined>((found, message) => message.from !== 'me' && message.at >= (found?.at ?? 0) ? message : found, undefined)
  const [heard, setHeard] = useState(''), known = useRef<{ id: string | undefined }>()
  useEffect(() => {
    if (!ready) return
    if (known.current && last && known.current.id !== last.id) setHeard(t('dispatch.group.heard', { who: last.kind === 'status' ? t('dispatch.monitor') : nameOf(last.from, t), text: firstSentence(last.text) }))
    known.current = { id: last?.id }
  }, [ready, last?.id])
  return heard
}

/** 状态：字、填充和边框一起变，不只靠颜色。 */
function State({ block, t }: { block: Block; t: WorkbenchText }) {
  const { look } = block, short = look === 'done' && fallsShort(block)
  return <span className={css.state} data-look={look} data-short={short ? '' : undefined}>{look === 'running' && <Busy />}{t(short ? 'dispatch.block.short' : `dispatch.block.${look}`)}</span>
}
/** 点了才展开的一行；展开了哪些由外面记着，刷新、换页都不收回去。 */
function Fold({ id, label, folds, onFold, className, children }: { id: string; label: ReactNode; folds: ReadonlySet<string>; onFold: (id: string, open: boolean) => void; className?: string | undefined; children: () => ReactNode }) {
  const open = folds.has(id), body = useId()
  return <div className={`${css.fold} ${className ?? ''}`} data-open={open ? '' : undefined}>
    <button type="button" className={css.foldBtn} data-keep="" aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => onFold(id, !open)}><IconChevronRightOutlineMedium size={12} />{label}</button>
    {open && <div id={body} className={css.foldBody}>{children()}</div>}</div>
}
const lengthOf = (text: string) => Array.from(text.replace(/\s/gu, '')).length
/** 长的话先给开头一段，其余点开看。 */
function Lead({ id, text, strong, folds, onFold, t }: { id: string; text: string; strong?: boolean; folds: ReadonlySet<string>; onFold: ThingsProps['onFold']; t: WorkbenchText }) {
  const { lead, rest, tail } = useMemo(() => leadView(text), [text]), open = folds.has(id)
  return <div className={css.say}><div data-strong={strong && rest !== undefined ? '' : undefined}><Markdown text={hardBreaks(lead)} /></div>
    {tail !== undefined && open && <Markdown text={hardBreaks(tail)} />}
    {rest !== undefined && <button type="button" className={css.link} data-keep="" aria-expanded={open} onClick={() => onFold(id, !open)}>{open ? t('dispatch.block.less') : t('dispatch.block.more', { n: lengthOf(rest) })}</button>}</div>
}
/** 停下、不要了，先问一句；焦点落在「先不」上，免得一下回车就做了。 */
function Confirm({ className, label, title, body, yes, no, busy, onYes, onNo }: { className?: string | undefined; label: string; title: string; body: string; yes: string; no: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.querySelector<HTMLElement>('button:last-child')?.focus() }, [])
  return <div ref={box} className={`${css.confirm} ${className ?? ''}`} role="alertdialog" aria-label={label}><p><b>{title}</b>{body}</p>
    <div className={css.row}><button type="button" className={page.btn} data-danger="" disabled={busy} onClick={onYes}>{yes}</button><button type="button" className={page.btn} disabled={busy} onClick={onNo}>{no}</button></div></div>
}
/** 名字最多列这么多个，其余给总数。 */
const leftText = (left: DropLeft, t: WorkbenchText) => {
  if (left.state === 'unchecked') return t('dispatch.thing.dropUnchecked')
  const paths = left.paths.slice(0, 20).join('、')
  return t('dispatch.thing.dropLeft', { paths: left.total > 20 ? t('dispatch.thing.dropMore', { paths, n: left.total }) : paths })
}
function CompactNote({ compacted, t }: { compacted: Compacted | undefined; t: WorkbenchText }) {
  if (!compacted || compacted.kind === 'ok') return null
  const small = compacted.kind === 'small'
  return <p className={page.ctxNote} data-quiet={small ? '' : undefined} role={small ? 'status' : 'alert'}>{t(`dispatch.compact.${compacted.kind}`)}</p>
}
/** 点过的那个选项正在送出；卡片停在原位等它读回来。 */
export function Picked({ option, t }: { option: string | undefined; t: WorkbenchText }) {
  return option === undefined ? null : <p className={css.dim} role="status">{t('dispatch.answering', { option })}</p>
}
/** 没送到的一句：原话、附件都在，放回输入框再发。 */
function Lost({ item, holding, onPutBack, onDrop, t }: { item: Unsent; holding: boolean; onPutBack: (id: string) => void; onDrop: ((id: string) => void) | undefined; t: WorkbenchText }) {
  const id = useId(), { text } = item.draft, files = [...item.draft.files.map(file => file.name), ...missingFiles(item.draft), ...item.again ?? []], [sure, setSure] = useState(false), keep = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (sure) keep.current?.focus() }, [sure])
  // 他写的字，点错了找不回来：再点一次才真的不要。
  return <div className={css.trouble} data-lost={item.moved ? 'moved' : ''} role="group" aria-label={t('dispatch.unsent.title')}><p>{item.why}</p>
    <blockquote>{text}{files.length > 0 && <small>{files.join('、')}</small>}</blockquote>
    <div className={css.row}>{sure && onDrop ? <><button type="button" className={page.btn} data-danger="" onClick={() => onDrop(item.id)}>{t('project.letter.dropYes')}</button><button ref={keep} type="button" className={page.btn} onClick={() => setSure(false)}>{t('project.letter.keep')}</button></>
      : <><button type="button" className={page.btn} disabled={holding} aria-describedby={holding ? id : undefined} onClick={() => onPutBack(item.id)}>{t('dispatch.unsent.back')}</button>{onDrop && <button type="button" className={page.btn} data-quiet="" onClick={() => setSure(true)}>{t('project.letter.drop')}</button>}</>}
      {holding && <span id={id} className={css.dim}>{t('dispatch.unsent.busy')}</span>}</div></div>
}

/** 请他拍板：先一句话说清，再列选项和后果，背景收起。群里和总看板都用它。 */
export function AskCard({ ask, asLook, marked, off, picked, folds, onFold, onPick, labelOf, children, t }: { ask: { readonly id: string; readonly text: string; readonly options?: readonly string[] | undefined }
  /** 点选项按哪种来，和说话框旁现在选的不一样时才有。 */
  asLook: boolean | undefined; marked: boolean
  /** 有话或回答正在路上，先不能点；picked 是点过、正在送出的那个。 */
  off: boolean; picked: string | undefined; folds: ReadonlySet<string>; onFold: ThingsProps['onFold']; onPick: (option: string) => void; labelOf?: (option: string) => string; children?: ReactNode; t: WorkbenchText }) {
  const id = useId(), { question, choices, background } = useMemo(() => askView(ask.text, ask.options), [ask.text, ask.options])
  return <section className={css.ask} data-msg={ask.id} data-kind="ask" data-reveal={marked ? '' : undefined} tabIndex={-1} aria-labelledby={id}>
    <div id={id} className={css.question} role="heading" aria-level={4}><Markdown text={question} /></div>
    {choices.length > 0 && <ul className={css.options}>{choices.map(({ option, effect }, index) => <li key={index}>
      <div><p className={css.optName}>{option}{index === 0 && choices.length > 1 && <span>{t('dispatch.block.best')}</span>}</p>{effect && <div id={`${id}-${index}`} className={css.effect}><Markdown text={effect} /></div>}</div>
      <button type="button" className={page.btn} data-solid={index === 0 ? '' : undefined} disabled={off} aria-label={labelOf?.(option) ?? t('dispatch.block.pickLabel', { option })}
        aria-describedby={[labelOf && id, effect && `${id}-${index}`, asLook !== undefined && `${id}-look`].filter(Boolean).join(' ') || undefined} onClick={() => onPick(option)}>{t('dispatch.block.pick')}</button></li>)}</ul>}
    <Picked option={picked} t={t} />
    {asLook !== undefined && choices.length > 0 && <p id={`${id}-look`} className={css.dim}>{t(asLook ? 'dispatch.look.askOn' : 'dispatch.look.askOff')}</p>}
    {children}
    {background && <Fold id={`why:${ask.id}`} folds={folds} onFold={onFold} label={t('dispatch.block.background', { n: lengthOf(background) })}>{() => <div className={css.say}><Markdown text={hardBreaks(background)} /></div>}</Fold>}
  </section>
}
/** 请他允许一步：原文照登，两个按钮一样重。 */
function PermitCard({ ask, marked, off, picked, onPick, t }: { ask: GroupMessage; marked: boolean; off: boolean; picked: string | undefined; onPick: (option: string) => void; t: WorkbenchText }) {
  const id = `permit-${ask.id}`
  return <section className={css.permit} data-msg={ask.id} data-kind="ask" data-permit="" data-reveal={marked ? '' : undefined} tabIndex={-1} aria-labelledby={id}>
    <h4 id={id}>{ask.text}</h4>
    <PermitAsk permit={ask.permit!} options={ask.options?.length ? ask.options : permitOptions} id={id} disabled={off} t={t} note={t('dispatch.permit.once')} onPick={onPick} />
    <Picked option={picked} t={t} />
  </section>
}

/** 一件事一块：左边是要他定的、结论和正在做的，右边是做到哪、验收清单、成果。窄了上下排。 */
function BlockView({ block, bare, props, talk, parts, chat, marked, look, locked, onTalk, onQuote, halts, asking, titles }: {
  block: Block
  /** 收着的那一行已经写了名字和状态，里面不再写一遍。 */
  bare: boolean; props: ThingsProps; talk: Talk | undefined; parts: ChatParts; chat: GroupChat | undefined; marked: string | undefined; look: boolean
  /** 录音中、附件没存完：先不能换对象。 */
  locked: boolean; onTalk: () => void
  /** 清单上的一句话放进输入框，说给哪件事。 */
  onQuote: (task: string, text: string) => void
  /** 点「停下」会停下的那几件；空的就不出按钮。 */
  halts: readonly Block[]; /** 正在问要不要停的那几件；没在问就是空的。 */ asking: readonly Block[]; titles: (list: readonly Block[]) => string
}) {
  const { t, now, folds, onFold } = props, { info, messages, facts } = block, thing = info?.thing, title = block.title ?? t('dispatch.block.early'), heading = useId()
  const state = thing?.state, shut = state === 'merged' || state === 'dropped', alive = !thing || state === 'open'
  const asks = messages.filter(message => isOpen(talk, message)), log = messages.filter(message => !asks.includes(message))
  const said = lastSaid(messages)
  const others = log.filter(message => message.from !== 'me' && message.kind !== 'note' && message.kind !== 'ask')
  const done = block.look === 'done' || shut, end = done ? verdictOf(messages) : undefined
  const trouble = (block.look === 'failed' || block.look === 'stopped') && facts?.blocked ? messages.find(message => message.id === facts.blocked!.message) : undefined
  const lost = props.unsent.filter(item => item.key === block.id)
  const off = props.answering !== undefined || props.pending.some(item => item.key === block.key), pickedOf = (ask: GroupMessage) => props.answering?.id === ask.id && !props.answering.done ? props.answering.option : undefined
  const more = (message: GroupMessage) => message.run !== undefined && <button type="button" className={css.link} aria-pressed={parts.openId === message.run} onClick={event => parts.onOpen({ id: message.run!, agent: message.from as Opened['agent'], title: firstSentence(message.text) }, event)}>{t('dispatch.detail')}</button>
  // 合回没成的那句，红条里已经写着，底下不再写一遍。
  const told = alive && thing?.unmerged ? t(`project.unmerged.${thing.unmerged}`) : undefined
  // 他最近一句之后别人说的最新一句：答进度、中途的汇报都在这里，不用翻过程。
  const latest = others.at(-1), news = latest && latest.text !== told && lost.length === 0 && latest !== end && latest !== trouble && latest.kind !== 'plan' && (!said || messages.indexOf(latest) > messages.indexOf(said)) ? latest : undefined
  const toAccept = news?.accept === undefined ? undefined : parts.toAccept?.(news.accept)
  const canChanges = alive && (thing ? !(props.projects && onlyLooks(messages)) : chat?.repo === true), canPreview = alive && props.bridge.previews !== undefined
  const steps = done ? [] : facts?.steps ?? [], results = facts?.results ?? [], standards = block.standards ?? NO_STANDARDS
  const loadImage = useCallback((image: string) => props.bridge.preview(image), [props.bridge])
  const dropping = props.dropAsk === block.id, droppable = thing !== undefined && !shut && state !== 'preparing'
  const side = steps.length > 0 || standards.length > 0 || results.length > 0 || droppable
  const haltName = (n: number) => n > 1 ? t('dispatch.block.haltMany', { n }) : t('dispatch.block.halt')
  const unsaid = unsentChanges(block.key) + previewUnsent(block.key)
  return <section className={css.block} data-block={block.id} data-look={block.look} data-bare={bare ? '' : undefined} data-reveal={marked === block.id ? '' : undefined} tabIndex={-1} {...(bare ? { 'aria-label': title } : { 'aria-labelledby': heading })}>
    {!bare && <header data-keep=""><State block={block} t={t} />{thing?.auto !== undefined && <Tag s="live">{t('dispatch.thing.auto')}</Tag>}<h3 id={heading}>{title}</h3><time>{stampText(block.lastAt, now, t)}</time></header>}
    <div className={css.cols} data-side={side ? '' : undefined}>
      <div className={css.left}>
        {said && <Mine message={said} parts={parts} folds={folds} onFold={onFold} />}
        {asks.map(ask => ask.permit ? <PermitCard key={ask.id} ask={ask} marked={marked === ask.id} off={off} picked={pickedOf(ask)} t={t} onPick={option => props.onAnswer(block.key, ask.id, option)} />
          : <AskCard key={ask.id} ask={ask} asLook={talk && lookOf(talk.messages, ask) !== look ? !look : undefined} marked={marked === ask.id} off={off} picked={pickedOf(ask)} folds={folds} onFold={onFold} t={t} onPick={option => props.onAnswer(block.key, ask.id, option)}>{more(ask)}</AskCard>)}
        {trouble && <div className={css.trouble} data-calm={block.look === 'stopped' ? '' : undefined}><Lead id={`more:${trouble.id}`} text={trouble.text} folds={folds} onFold={onFold} t={t} />
          {more(trouble)}</div>}
        {lost.map(item => <Lost key={item.id} item={item} holding={holds(props.draft)} onPutBack={props.onPutBack} onDrop={props.onDropLost} t={t} />)}
        {told && <p className={css.trouble} data-unmerged="" data-calm={thing!.unmerged === 'stopped' ? '' : undefined}>{told}</p>}
        {state === 'failed' && lost.length === 0 && <p className={css.trouble}>{t('dispatch.thing.failed')}</p>}
        {state === 'preparing' && <p>{t('dispatch.block.preparingNote')}</p>}
        {block.runs.map(item => <Live key={item.id} run={item} parts={parts} />)}
        {block.claude && <Live key="claude" run={{ id: '', agent: 'claude', title: '', state: 'running', steps: [], startedAt: block.claude.startedAt, lastAt: block.claude.lastAt }} text={block.claude.text} stepAt={block.claude.stepAt} parts={parts} />}
        {block.look === 'running' && block.runs.length === 0 && !block.claude && steps.length === 0 && <p>{t('dispatch.task.bare.running')}</p>}
        {block.look === 'queued' && <p>{t('dispatch.block.queuedNote')}</p>}
        {block.look === 'idle' && <p>{t('dispatch.task.bare.idle')}</p>}
        {end && <div className={css.verdict}><span>{t('dispatch.block.end')}</span><Lead id={`more:${end.id}`} text={end.text} strong folds={folds} onFold={onFold} t={t} /></div>}
        {news && <div className={css.news} data-over={news.over ? '' : undefined}><p><b data-agent={news.kind === 'status' ? 'monitor' : news.from}>{news.kind === 'status' ? t('dispatch.monitor') : nameOf(news.from, t)}</b><time>{stampText(news.at, now, t)}</time></p><Lead id={`more:${news.id}`} text={news.text} folds={folds} onFold={onFold} t={t} />
          {toAccept && <button type="button" className={css.link} onClick={toAccept}>{t('dispatch.accept.result')}</button>}</div>}
        {shut && <p className={css.dim} role="note">{t(`dispatch.thing.${state}`)}</p>}
        {props.unread.has(block.key) && thing && <p className={css.dim} role="status">{t('dispatch.group.unread')}</p>}
        {thing && chat?.lost && <p className={css.dim} role="note">{t('dispatch.group.lost', { n: chat.lost })}</p>}
        {(alive || halts.length > 0) && <div className={css.row}>
          {canPreview && <PanelButton kind="preview" info={info ?? props.root} from={thing ? undefined : block.id} off={block.sending} chat={chat} solid={block.look === 'done'} t={t} onClick={() => props.onPanel(block.key, 'preview', block)} />}
          {alive && <button type="button" className={page.btn} disabled={locked || block.sending} onClick={onTalk}>{t('dispatch.block.talk')}</button>}
          {canChanges && <PanelButton kind="changes" info={info ?? props.root} from={thing ? undefined : block.id} off={block.sending} chat={chat} {...(thing && block.look === 'done' && { label: t('dispatch.block.merge') })} t={t} onClick={() => props.onPanel(block.key, 'changes', block)} />}
          {halts.length > 0 && <button type="button" className={page.btn} data-quiet="" onClick={() => props.onHaltAsk({ keys: [block.key], block: block.id })}>{haltName(halts.length)}</button>}
        </div>}
        {asking.length > 0 && <Confirm label={haltName(asking.length)} title={t('dispatch.block.haltManyTitle', { titles: titles(asking) })} body={(asking.length > 1 ? t('dispatch.block.haltTogether') : '') + t('dispatch.haltBody')} yes={props.halting ? t('dispatch.stopping') : haltName(asking.length)} no={t('dispatch.stopNo')} busy={props.halting} onYes={props.onHalt} onNo={() => props.onHaltAsk(undefined)} />}
      </div>
      {side && <div className={css.right}>
        {steps.length > 0 && <section><h4>{t('dispatch.task.steps')}</h4><ul className={css.steps}>{steps.map((step, index) => <li key={index} data-agent={step.from} data-state={step.state}>
          <Ava who={step.from} small t={t} /><span><span className={page.hidden}>{t(agentKeys[step.from])}：</span>{step.text}</span><b>{step.state === 'running' && <Busy />}{t(`dispatch.task.step.${step.state}`)}</b></li>)}</ul></section>}
        {standards.map(one => {
          const list = <div key={one.id} className={css.accept} data-accept={one.id} data-reveal={marked === acceptId(one.id) ? '' : undefined} tabIndex={-1}>
            <DispatchAcceptance acceptance={one.acceptance} t={t} loadImage={loadImage} bare={!one.now} editable={one.now && block.look !== 'done'} onQuote={canTalk(block) ? text => onQuote(one.id, text) : undefined}
              onJudge={alive && props.onJudge ? (criterion, verdict) => props.onJudge!(block.key, one.id, criterion, verdict) : undefined} /></div>
          // 另开的事里更早做的那几件，各收成一行，写着是哪件。
          return one.now ? list : <Fold key={one.id} id={acceptId(one.id)} className={css.oldAccept} folds={folds} onFold={onFold} label={<><span>{one.goal}</span><AcceptanceSum acceptance={one.acceptance} t={t} /></>}>{() => list}</Fold>
        })}
        {results.length > 0 && <section><h4>{t('dispatch.results')}</h4><Results results={results} onOpen={index => { const result = results[index]!; parts.onOpenResult(result.message, result.index) }} t={t} /></section>}
        {droppable && (dropping
          ? <Confirm label={t('dispatch.thing.dropLabel', { title })} title={t('dispatch.thing.dropTitle', { title })} body={(props.dropLeft ? leftText(props.dropLeft, t) : t('dispatch.thing.dropBody')) + (unsaid > 0 ? t('dispatch.thing.dropNotes', { n: unsaid }) : '')} yes={t(props.dropping ? 'dispatch.thing.dropping' : props.dropLeft ? 'dispatch.thing.dropLeftYes' : 'dispatch.thing.dropYes')} no={t('dispatch.thing.dropNo')} busy={props.dropping}
            onYes={() => props.onDrop(block.key)} onNo={() => props.onDropAsk(undefined)} />
          : <button type="button" className={css.link} aria-label={t('dispatch.thing.dropLabel', { title })} onClick={() => props.onDropAsk(block.key)}>{t('dispatch.thing.drop')}</button>)}
      </div>}
    </div>
    {thing && <CompactNote compacted={props.compacted(block.key)} t={t} />}
    {log.length > 0 && <Fold id={logId(block)} className={css.process} folds={folds} onFold={onFold} label={t('dispatch.block.log', { n: log.length })}>{() => <>
      <div className={css.facts}><span>{t('dispatch.block.started', { time: stampText(block.startedAt, now, t) })}</span><Spent kind="task" tokens={facts?.tokens} line={taskTokenLine} t={t} />
        {thing && alive && chat?.context && <GroupUse context={chat.context} compacting={props.compacting.has(block.key)} compacted={props.compacted(block.key)} working={!!chat.claude} now={now} t={t} onCompact={() => props.onCompact(block.key)} />}</div>
      {log.map(message => <Message key={message.id} message={message} ended={talk?.ends.get(message.id)} marked={marked === message.id} parts={parts} />)}</>}</Fold>}
  </section>
}

/** 他说的最近一句，长了先露两行。 */
function Mine({ message, parts, folds, onFold }: { message: GroupMessage; parts: ChatParts; folds: ReadonlySet<string>; onFold: ThingsProps['onFold'] }) {
  const { t } = parts, id = `mine:${message.id}`, long = message.text.length > 90 || message.text.split('\n').length > 2, open = folds.has(id)
  return <div className={css.quote} data-wait={onWay(message.id) ? '' : undefined}><span>{t(message.tap ? `project.tap.${message.tap}` : 'dispatch.block.said')}</span><div>
    {message.look && !message.query && <Tag s="look">{t('dispatch.look.on')}</Tag>}
    {message.files && message.files.length > 0 && <ul className={page.sent} aria-label={t('dispatch.attach.sent')}>{message.files.map(file => <li key={file.id}><Sent file={file} parts={parts} /></li>)}</ul>}
    {message.text && <p data-clip={long && !open ? '' : undefined}>{long ? <button type="button" data-keep="" aria-expanded={open} onClick={() => onFold(id, !open)}>{message.text}</button> : message.text}</p>}</div></div>
}

/** 「看效果」「看改动」：写了意见还没发、改好了等他看，都在按钮上留个数。from 是哪件事，只数记在它名下的；「更多」里的不带，数整个群的。 */
function PanelButton({ kind, info, from, off, chat, solid, label, t, onClick }: { kind: 'preview' | 'changes'; info: GroupInfo; from?: string | undefined; off?: boolean | undefined; chat: GroupChat | undefined; solid?: boolean; label?: string; t: WorkbenchText; onClick: () => void }) {
  const id = useId(), waits = kind === 'preview' ? previewWaits(info, chat, from) : undefined, n = kind === 'preview' ? waits?.n ?? 0 : pendingNotes(info.key, from).length
  const text = label ?? t(kind === 'preview' ? 'dispatch.preview' : 'dispatch.changes')
  return <button type="button" className={page.btn} data-solid={solid ? '' : undefined} disabled={off} aria-label={text} aria-describedby={n > 0 ? id : undefined} onClick={onClick}>
    {kind === 'preview' ? <IconEyeOutlineMedium size={12} /> : <IconFilesDiffOutlineMedium size={12} />}<span>{text}</span>
    {n > 0 && <b id={id} className={page.count} role="img" aria-label={t(waits?.check ? 'dispatch.preview.toCheck' : kind === 'preview' ? 'dispatch.preview.pending' : 'dispatch.changes.pending', { n })}>{n}</b>}</button>
}

/** 整个项目的入口和用量，少用的都收在这里；里面有要看的，按钮上带一个点。Esc 或点别处收起。 */
function More({ props, chat }: { props: ThingsProps; chat: GroupChat | undefined }) {
  const { root, t, now, bridge } = props, [open, setOpen] = useState(false), box = useRef<HTMLDivElement>(null), id = useId()
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false) }
    // 比页面上一层层关的那套先收到。
    const keydown = (event: globalThis.KeyboardEvent) => { if (!isEscape(event) || event.defaultPrevented) return; event.preventDefault(); setOpen(false); box.current?.querySelector('button')?.focus() }
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', keydown, true)
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', keydown, true) }
  }, [open])
  const alert = props.autoAlert || pendingNotes(root.key).length > 0 || previewWaits(root, chat) !== undefined, dot = useId()
  return <div ref={box} className={css.more} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}>
    <button type="button" className={page.btn} data-quiet="" aria-label={t('dispatch.group.more')} aria-expanded={open} aria-controls={open ? id : undefined} aria-describedby={alert ? dot : undefined} onClick={() => setOpen(!open)}>{t('dispatch.group.more')}{alert && <i id={dot} className={css.dot} role="img" aria-label={t('dispatch.group.alert')} />}</button>
    {open && <div id={id} className={css.menu}>
      {chat?.repo === true && <PanelButton kind="changes" info={root} chat={chat} t={t} onClick={() => props.onPanel(root.key, 'changes')} />}
      {bridge.previews !== undefined && <PanelButton kind="preview" info={root} chat={chat} t={t} onClick={() => props.onPanel(root.key, 'preview')} />}
      <button type="button" className={page.btn} aria-label={t('dispatch.auto')} aria-describedby={props.autoAlert ? `${dot}-auto` : undefined} onClick={() => props.onPanel(root.key, 'auto')}><IconAlarmClockOutlineMedium size={12} /><span>{t('dispatch.auto')}</span>
        {props.autoAlert && <b id={`${dot}-auto`} className={css.menuAlert}>{t('dispatch.auto.alert')}</b>}</button>
      {(chat?.today || chat?.context) && <div className={css.use}><Spent kind="day" tokens={chat.today} line={dayTokenLine} t={t} />
        {chat.context && <GroupUse context={chat.context} compacting={props.compacting.has(root.key)} compacted={props.compacted(root.key)} working={!!chat.claude} now={now} t={t} onCompact={() => props.onCompact(root.key)} />}</div>}
      {props.limits}
    </div>}</div>
}
