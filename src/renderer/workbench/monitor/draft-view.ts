import { openAsks, type DispatchBridge, type GroupChat, type GroupFile, type GroupInfo, type GroupMessage, type GroupSay } from '../../../shared/dispatch.ts'
import type { Filled } from '../../../shared/project.ts'
import { askKey } from './dispatch-view.ts'
import { asksProgress, type Block } from './things-view.ts'

/** 群页面说话框的草稿：一个群一份。发给谁、答哪道题、只看不改在有内容时就定住，刷新不改；情况变了由他重新确认。 */

/** 待发的一个附件；还在存的没有 file。raw 是选的那个文件，换到另一段对话去说时重新存一份。owner 是存在哪段对话名下。 */
export interface Attached { readonly local: string; readonly name: string; readonly size: number; readonly image: boolean; readonly raw: File; readonly owner: string; readonly file?: GroupFile }
export interface Aim {
  /** 那一块的 id；空串是新的一件事。 */
  readonly id: string
  /** 哪段对话：群里的事和新的一件是群的 key，另开的事是它自己的。 */
  readonly key: string
  readonly title?: string
  /** 说给哪件事。另开的事记起草时那段对话最近的一件（答题就是那道题所在的一件），没看到的新题就不会被这句话答掉；它还没有任何事、或还没读到时没有。 */
  readonly task?: string | undefined
  /** 起草时那段对话还没读到：不知道是哪件事、有没有题在等，读到之前不能发。没选过对象、群里原来那段又没读到的也是，读到了再定说给谁。 */
  readonly unread?: true
  /** 这句话回答的问题。 */
  readonly ask?: string | undefined
  /** 新的一件事才有意义：另开一份副本做，不在原来的项目文件夹里。 */
  readonly apart?: true
  /** 新的一件事才有意义：没法另开副本，他定了就在群里原来那段对话里做。话发进那段对话，那里等着的授权会作废。 */
  readonly here?: true
  readonly look: boolean
  /** 动笔时已经在等他的问题和授权，哪件事的都算；换说给谁也带着走，之后再来的要他看过才加进来。 */
  readonly seen: readonly string[]
  /** 只在 here 时有：他动笔时就看过、但在这里做会作废，要再确认一次的授权。换说给别的时仍算看过。 */
  readonly recheck?: readonly string[]
  /** 他亲手定的，草稿空着也留着：true 是选了说给谁，look 是只切过「只看不改」。 */
  readonly picked?: true | 'look' | undefined
}
export interface Draft { readonly text: string; readonly files: readonly Attached[]; readonly aim?: Aim | undefined
  /** 清单上点出来的意见：不回答正在问的题，说给谁、来了新题都不变，清空才算完。 */
  readonly aside?: true | undefined
  /** text 里哪几段是清单带进来的（从哪到哪）：里面的 @ 不算点名。 */
  readonly quoted?: readonly Span[] | undefined
  /** 这份草稿换走以前说给过的：换回去还是原来那样，答的题不变。 */
  readonly left?: readonly Aim[] | undefined
  /** 清空时还有他没看过的问题、授权：重新写也不算看过。cleared 是刚清空，还没查是哪几个。 */
  readonly late?: 'cleared' | readonly string[] | undefined
  /** 点「还要改」「让它查」替他填的原样；他没动过一个字，就能换掉、清掉。 */
  readonly filled?: Filled | undefined
  /** 他亲手切过「只看不改」：换对象也照这个来。没切过照那段对话上一次的。 */
  readonly look?: boolean | undefined
  /** 不确定有没有送到的那句原来的编号：原样再发时沿用，已经送到的就不会重复。 */
  readonly letter?: string | undefined
  /** 重开以前带着、只剩名字的附件：等他重新放。 */
  readonly again?: readonly string[] | undefined
  /** 正在录音或等最终文字。 */
  readonly speaking?: boolean
  /** 正在把附件存到要换去的那段对话。 */
  readonly moving?: boolean }
/** 还要他重新放的附件：放回同名的、或放够了数，就不再提。 */
export const missingFiles = ({ again = [], files }: Pick<Draft, 'again' | 'files'>): readonly string[] => files.length >= again.length ? [] : again.filter(name => !files.some(file => file.name === name))
type Span = readonly [from: number, to: number]
export const EMPTY_DRAFT: Draft = { text: '', files: [] }
/** 前后刚好同一个字、同一个标点，不算那一段还留着。 */
const remains = (part: string) => (part.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2
/** 改字：带进来的几段跟着挪；改到里面的，改的那几个字算他写的。清空、或带进来的一段都不剩，就不再是意见。 */
export function retext(draft: Draft, text: string): Draft {
  if (!draft.aside) return { ...draft, text }
  if (text === '') return { ...draft, text, aside: undefined, quoted: undefined, filled: undefined }
  const was = draft.text, most = Math.min(was.length, text.length)
  let head = 0, tail = 0
  while (head < most && was[head] === text[head]) head++
  while (tail < most - head && was[was.length - 1 - tail] === text[text.length - 1 - tail]) tail++
  const cut = was.length - tail, moved = text.length - was.length
  const quoted = (draft.quoted ?? []).flatMap(([from, to]): Span[] => [[from, Math.min(to, head)], [Math.max(from, cut) + moved, to + moved]]).filter(([from, to]) => to > from)
  return quoted.some(([from, to]) => remains(text.slice(from, to))) ? { ...draft, text, quoted } : { ...draft, text, aside: undefined, quoted: undefined, filled: undefined }
}
/** 还是不是原来那句话：字、附件、说给谁、答哪题、是不是只看不改都没变。换了一样就是新的一句，不能再用原来的编号，不然后台会当成已经送到过。 */
const sameWords = (a: Draft, b: Draft) => a.text.trim() === b.text.trim() && a.files.map(file => file.local).join() === b.files.map(file => file.local).join()
  && (!a.aim || (a.aim.id === b.aim?.id && a.aim.key === b.aim.key && a.aim.ask === b.aim.ask && a.aim.look === b.aim.look && a.aim.apart === b.aim.apart && a.aim.here === b.aim.here && (a.aim.task === undefined || a.aim.task === b.aim.task)))
export const freshWords = (draft: Draft, was: Draft): Draft => draft.letter !== undefined && draft.letter === was.letter && !sameWords(was, draft) ? { ...draft, letter: undefined } : draft
/** 框里只有替他填的那段，他一个字没动过。 */
export const untouched = (draft: Draft) => draft.filled !== undefined && draft.text === draft.filled.text && draft.files.length === 0
/** 清单上的一句话接在后面，另起一行。 */
export function quoteInto(draft: Draft, line: string): Draft {
  const base = draft.text.trim() ? retext(draft, `${draft.text.replace(/\s+$/u, '')}\n`) : { ...draft, text: '' }
  return { ...base, text: base.text + line, aside: true, quoted: [...base.quoted ?? [], [base.text.length, base.text.length + line.length]] }
}
/** 他亲手写的那部分；没有带进来的就不分，整句都是。 */
export function ownOf({ text, aside, quoted = [] }: Draft): string | undefined {
  if (!aside) return undefined
  let at = 0
  const own = quoted.map(([from, to]) => { const part = text.slice(at, from); at = to; return part })
  return [...own, text.slice(at)].map(part => part.trim()).filter(Boolean).join('\n')
}
/** 只记得整句和他亲手写的那部分时，认出哪几段是带进来的。对不上就整句都算带进来的：宁可不点名，不能派错活。 */
export function quotedIn(text: string, own: string): readonly Span[] {
  const quoted: Span[] = []
  let at = 0
  for (const line of own.split('\n').map(part => part.trim()).filter(Boolean)) {
    const from = text.indexOf(line, at)
    if (from < 0) return [[0, text.length]]
    if (from > at) quoted.push([at, from])
    at = from + line.length
  }
  return at < text.length ? [...quoted, [at, text.length]] : quoted
}
/** 里面有东西，发送对象就不能再跟着变。 */
export const holds = (draft: Draft) => draft.text !== '' || draft.files.length > 0 || draft.speaking === true || draft.moving === true
/** 录音中、附件没存完：这时不能换对象，也不能发。 */
export const locked = (draft: Draft) => draft.speaking === true || draft.moving === true || draft.files.some(item => !item.file)

/** 一段对话里和这一块有关、还在等他的：这件事的问题，和整段对话的授权（打字会让授权作废）。 */
export const waitsOf = (block: Pick<Block, 'messages'>, messages: readonly GroupMessage[], open: ReadonlySet<string>) =>
  messages.filter(message => open.has(message.id) && (message.permit !== undefined || block.messages.some(own => own.id === message.id)))
/** 他看过的问题和授权，要再确认一次的也算。 */
export const knew = ({ seen, recheck = [] }: Aim): readonly string[] => recheck.length > 0 ? [...new Set([...seen, ...recheck])] : seen
/** 说给这一块：连同现在要答的那道题一起定下来，只从他看过的 seen 里挑。chat 是它那段对话；aside 是意见、问进度，不答题。 */
export function aimAt(block: Block, waits: readonly GroupMessage[], look: boolean, picked: Aim['picked'], chat: GroupChat | undefined, aside: boolean, seen: readonly string[]): Aim {
  const ask = aside ? undefined : waits.findLast(message => !message.permit && seen.includes(message.id))?.id
  const task = !block.info ? block.task : ask !== undefined ? chat?.owners?.[ask] : chat?.tasks[0]?.id
  return { id: block.id, key: block.key, look, seen, ...(block.title !== undefined && { title: block.title }), ...(task !== undefined && { task }), ...(ask !== undefined && { ask }), ...(block.info && !chat && { unread: true as const }), ...(picked && { picked }) }
}
export const aimNew = (root: string, apart: boolean, look: boolean, picked: Aim['picked'], seen: readonly string[], unread = false): Aim => ({ id: '', key: root, look, seen, ...(apart && { apart }), ...(unread && { unread }), ...(picked && { picked }) })

/** 附件转存好了：换成新的对象和附件。字和「只看不改」以草稿现在的为准，等的时候可能变过。 */
export const retargeted = (now: Draft, aim: Aim, files: readonly Attached[]): Draft => ({ ...now, moving: false, files, aim: { ...aim, look: now.aim?.look ?? aim.look } })
/** 换成说给 aim 以后，这份草稿说给过谁。 */
export const leftFor = (now: Draft, aim: Aim) => !now.aim || now.aim.id === aim.id || (!holds(now) && !now.late) ? now.left : [...(now.left ?? []).filter(one => one.id !== now.aim!.id), now.aim]

/** 起草以后情况变了：那件收尾了；答的题已经不用答；又来了没看过的问题或授权（permit 是只差授权，这句不答题、一发就作废）；新的一件换了做的地方。没变就没有。 */
export type Stale = 'gone' | 'answered' | 'asked' | 'permit' | 'apart' | 'inPlace'
export function staleOf(aim: Aim, now: { alive: boolean; waits: readonly Pick<GroupMessage, 'id' | 'permit'>[]; apart: boolean }): Stale | undefined {
  if (aim.id === '' && !aim.here) return (aim.apart === true) === now.apart ? undefined : now.apart ? 'apart' : 'inPlace'
  if (!aim.here && !now.alive) return 'gone'
  const late = now.waits.filter(ask => !aim.seen.includes(ask.id))
  if (late.length > 0) return aim.ask === undefined && late.every(ask => ask.permit) ? 'permit' : 'asked'
  return aim.ask !== undefined && !now.waits.some(ask => ask.id === aim.ask) ? 'answered' : undefined
}

/** 这份草稿只是问进度：后台按记录自己答，不算回答那道题；和那道题的选项一样的字除外。chat 是说给的那段对话。 */
export const onlyProgress = (draft: Draft, aim: Aim, chat: { readonly messages: readonly GroupMessage[] } | undefined) => draft.files.length === 0 && asksProgress(draft.text) && !chat?.messages.find(message => message.id === aim.ask)?.options?.includes(draft.text.trim())

/** 读到过、里面确实一件事都没有的那段对话。 */
type EmptyChat = GroupChat & { readonly tasks: readonly never[] }
const isEmpty = (chat: GroupChat): chat is EmptyChat => chat.tasks.length === 0
/** 说给哪件事、答哪道题。不带编号只有一种写法：拿出读到过、里面一件事都没有的那段对话；没读到的写不出来。 */
export type Mark =
  | { readonly task: string; readonly ask?: string | undefined; readonly empty?: undefined }
  | { readonly ask: string; readonly task?: undefined; readonly empty?: undefined }
  | { readonly empty: EmptyChat; readonly task?: undefined; readonly ask?: undefined }
/** 说给这段对话最近的一件。 */
export const markIn = (chat: GroupChat): Mark => isEmpty(chat) ? { empty: chat } : { task: chat.tasks[0]!.id }
/** 定得出是哪件事才给；chat 是那段对话手上最新的，没读到过、或 waits 里有他没看过的题就没有。waits 是和这句有关、还在等他的，不带就算整段对话的。 */
export function markOf(aim: Aim, chat: GroupChat | undefined, waits: readonly string[] = chat ? [...openAsks(chat.messages)] : []): Mark | undefined {
  if (aim.id === '') return aim.unread || (aim.here && !chat) ? undefined : { task: 'new' }
  if (aim.task === undefined || aim.unread) {
    if (!chat || waits.some(id => !aim.seen.includes(id))) return undefined
    return aim.ask !== undefined ? { ask: aim.ask } : markIn(chat)
  }
  return { task: aim.task, ask: aim.ask }
}
/** 说话框现在的情形。 */
export interface Scene {
  /** 说给的那段对话，没读到过就没有。 */
  readonly chat: GroupChat | undefined
  /** 群里原来那段还没读到时，群里的事在不在、新的一件在哪做都先不判断。 */
  readonly known: boolean
  /** 那件事还能接着说；和它有关、还在等他的题和授权；改在原来那段里做的新的一件，只算那段对话的授权。现在新的一件要不要另开副本。 */
  readonly alive: boolean; readonly waits: readonly Pick<GroupMessage, 'id' | 'permit'>[]; readonly apart: boolean
  /** 上一句还在送；上一个回答还没送到；同时在做的已经满了。 */
  readonly sending: boolean; readonly queued: boolean; readonly full: boolean
}
/** 情况没变、现在也不能发的原因。每一种在说话框上都有一句话，写明为什么、怎么办。 */
export type Stop = 'full' | 'sending' | 'unread' | 'queued' | 'words'
/** 发送前只在这里核对一次：说话框上写的、发送键能不能点、真正发给谁，看的是同一个结果。问进度后台按记录自己答，不答题、不动授权，来了新题也不拦；说成新的一件的，后台照新的一件办，不算问进度。 */
export function checkSend(draft: Draft, aim: Aim, now: Scene): { readonly to?: Mark; readonly stale?: Stale; readonly stop?: Stop } {
  const query = aim.id !== '' && onlyProgress(draft, aim, now.chat), at: Aim = query ? { ...aim, ask: undefined } : aim, waits = query ? [] : now.waits
  // 上次另开没送到的原样再发，编号没换：后台认得出是那一件，现在忙不忙都接着送进它的副本。
  const resend = at.id === '' && at.apart === true && draft.letter !== undefined
  const stale = now.sending || !now.known || resend ? undefined : staleOf(at, { ...now, waits })
  if (stale) return { stale }
  if (at.apart && now.full) return { stop: 'full' }
  if (now.sending) return { stop: 'sending' }
  if (at.ask !== undefined && now.queued) return { stop: 'queued' }
  // 后台不收只有附件的回答，新的一件也要有一句话才知道做什么。
  if ((at.ask !== undefined || at.apart) && draft.files.length > 0 && !draft.text.trim()) return { stop: 'words' }
  // 问进度也带着原来那题的编号，后台不会当成回答；那一题已经不用答了就不带，带了后台不收。
  const to = markOf(query && now.waits.some(ask => ask.id === aim.ask) ? aim : at, now.chat, waits.map(ask => ask.id))
  return to ? { to } : { stop: 'unread' }
}
/** 发到群里的一句话，五样都要写明。 */
export interface Letter {
  /** 这句话的编号，群里的消息也用它。答题的、点选项的不交给后台：题过期了就不能再发，带了后台不收。 */
  readonly id?: string | undefined
  /** 说给谁：哪段对话。 */
  readonly key: string
  /** 哪件事、答哪题。 */
  readonly to: Mark
  readonly text: string; readonly files: readonly GroupFile[]
  /** 权限：是不是只看不改；asked 是照问那一题时的来。 */
  readonly look: boolean | 'asked'
  /** 谁亲手写的：里面只有一部分是他写的就给那部分，点名派活只看它；整句都是就写 all。 */
  readonly own: 'all' | { readonly text: string } }
/** 界面里只有这一处调后台的发话接口。 */
export function sendLetter(bridge: Pick<DispatchBridge, 'say'>, { id, key, to, text, files, look, own }: Letter): Promise<GroupSay> {
  const args: [string | undefined, string[] | undefined, boolean | undefined, string | undefined, string | undefined, string | undefined] =
    [to.ask, files.length > 0 ? files.map(file => file.id) : undefined, look === 'asked' ? undefined : look, own === 'all' ? undefined : own.text, to.task, to.ask === undefined ? id : undefined]
  // 用不上的不传。
  return bridge.say(key, text, ...args.slice(0, args.findLastIndex(value => value !== undefined) + 1) as typeof args)
}

/** 发出去了、还没在群里读回来的一句。 */
export interface Pending {
  readonly id: string
  /** 哪段对话；另开的事在后台给出 key 以前用自己的 id 占着。 */
  readonly key: string; readonly root: string; readonly text: string; readonly at: number
  /** 后台收下时的先后号；0 是还没收下。 */
  readonly sent: number
  /** 还没回「收下」，群里已经读到的那一条：只画那一条，这句留到收下再撤。 */
  readonly heard?: string
  /** 发的时候那段对话里已经有的消息：同样的话早就说过，不当成这一句的回执。 */
  readonly known: ReadonlySet<string>
  readonly answer?: string | undefined; readonly task?: string | undefined; readonly files?: readonly GroupFile[] | undefined; readonly look?: true | undefined
  /** 另开一件事的第一句。 */
  readonly first?: true
  /** 这句是从没送到的话放回来再发的：那几份的编号，发送途中不再列出来。 */
  readonly olds?: readonly string[]
  /** 自己打的才有：没送到时原样放回来。 */
  readonly draft?: Draft }
/** 没送到的一句，等他放回输入框；id 是这句话的编号，key 是另开的那件事，没有就写在说话框上面。 */
export interface Unsent { readonly id: string; readonly root: string; readonly key?: string; readonly draft: Draft; readonly why: string; /** 这句是从更早没送到的话放回来再发的：那几份的编号，跟着一起清。 */ readonly olds?: readonly string[]; /** 答题的那句，后台没有存。 */ readonly unkept?: true; /** 带过的附件只剩名字，要重新放。 */ readonly again?: readonly string[] | undefined; /** 不是没发成，是从收尾的副本里移来的：不用报错的颜色；写的是那件事的编号。 */ readonly moved?: string }

const sameText = (a: string, b: string) => a.replace(/\s+/gu, ' ').trim() === b.replace(/\s+/gu, ' ').trim()
const sameFiles = (a: readonly GroupFile[] = [], b: readonly GroupFile[] = []) => a.map(file => file.name).join('\n') === b.map(file => file.name).join('\n')
/** 群里哪一条就是这句话：先认编号，后台没照这个编号记的再认原文；used 是别的话已经认走的。 */
const receipt = (item: Pending, chat: GroupChat | undefined, used: ReadonlySet<string>) => item.heard ?? chat?.messages.find(message => message.id === item.id)?.id ?? chat?.messages.find(message =>
  message.from === 'me' && message.at >= item.at && !item.known.has(message.id) && !used.has(message.id) && sameText(message.text, item.text) && sameFiles(message.files, item.files))?.id
const heardIn = (pending: readonly Pending[]) => new Set(pending.flatMap(item => item.heard ?? []))
/** 后台先记下、过一会儿才回「收下」的：记住群里读到的是哪一条，另开的事换成清单里那件的 key，免得画两份。没有新认出来的就原样返回；names 同 claim。 */
export function hear(pending: readonly Pending[], chats: ReadonlyMap<string, GroupChat>, groups: readonly GroupInfo[]): { pending: readonly Pending[]; names: ReadonlyMap<string, string> } {
  const names = new Map<string, string>(), used = heardIn(pending), keys = new Set(pending.map(item => item.key))
  const next = pending.map((item): Pending => {
    if (item.heard !== undefined) return item
    // 已经收下的那句由 claim 认，它的那一条先留给它。
    if (item.sent) { const own = receipt(item, chats.get(item.key), used); if (own !== undefined) used.add(own); return item }
    // 清单里那件记着第一句的编号。
    const made = item.first && item.key === item.id ? groups.find(({ key, thing }) => thing?.first === item.id && thing.openedAt >= item.at && !keys.has(key)) : undefined
    if (made) { keys.add(made.key); names.set(item.id, made.key) }
    const key = made?.key ?? item.key, heard = receipt(item, chats.get(key), used)
    if (heard !== undefined) { used.add(heard); if (!item.first) names.set(item.id, heard) }
    return made || heard !== undefined ? { ...item, key, ...(heard !== undefined && { heard }) } : item
  })
  return next.some((item, index) => item !== pending[index]) ? { pending: next, names } : { pending, names }
}
/** 编号已经在群里的，不再另画一份。 */
export function seenIn(pending: readonly Pending[], chats: ReadonlyMap<string, GroupChat>): readonly Pending[] {
  const next = pending.map(item => item.heard === undefined && chats.get(item.key)?.messages.some(message => message.id === item.id) ? { ...item, heard: item.id } : item)
  return next.some((item, index) => item !== pending[index]) ? next : pending
}
/** 哪几句已经在群里读回来了：按先后一句认一条，发之前就有的不算。返回还没回来的，和临时编号换成了哪个正式编号。 */
export function claim(pending: readonly Pending[], chats: ReadonlyMap<string, GroupChat>): { left: readonly Pending[]; names: ReadonlyMap<string, string> } {
  const names = new Map<string, string>(), used = heardIn(pending)
  const left = pending.filter(item => {
    const chat = item.sent ? chats.get(item.key) : undefined
    if (!chat) return true
    const found = receipt(item, chat, used)
    if (found !== undefined) { used.add(found); names.set(item.id, found); return false }
    // 离开很久再回来，那一句已经翻到取回来的范围以外。
    return item.first === true || (chat.messages[0]?.at ?? 0) <= item.at
  })
  if (left.length === pending.length) return { left: pending, names }
  return { left: used.size === 0 ? left : left.map(item => ({ ...item, known: new Set([...item.known, ...used]) })), names }
}
/** 另开的事，第一句肯定送不到了：副本没建成，或建好了但没能交给 Claude。 */
export function undelivered(item: Pending, info: GroupInfo | undefined, chat: GroupChat | undefined): 'copy' | 'first' | undefined {
  if (!item.first || !item.sent || !info?.thing) return undefined
  if (info.thing.state === 'failed') return 'copy'
  return info.thing.state === 'open' && chat !== undefined && !chat.messages.some(message => message.from === 'me') && chat.messages.some(message => message.kind === 'failed') ? 'first' : undefined
}

/** 正在回答的那一题：一次只回一题，点选项和打字都算；option 是点的哪个选项，打字的没有。sent 是后台收下时的先后号；done 已经读回来，再停一小会儿才放开，免得连点落到补上来的下一题。 */
export interface Answering { readonly key: string; readonly id: string; readonly option?: string; readonly sent?: number; readonly done?: true }
export const ANSWER_GUARD_MS = 800
/** 读到的一份总看板：began 是开始读时的先后号，asks 是还在等的题（askKey，连是哪段对话一起）。 */
export interface BoardRead { readonly began: number; readonly asks: ReadonlySet<string> }
/** 答完了没有：那段对话正开着就看对话；没开着的聊天停在旧处，看收下之后才开始读的总看板。 */
export const answerSettled = ({ key, id, sent }: Answering, chat: GroupChat | null | undefined, board: BoardRead | undefined) =>
  sent !== undefined && (chat?.messages.some(message => message.id === id) ? !openAsks(chat.messages).has(id) : board !== undefined && board.began > sent && !board.asks.has(askKey({ project: key, source: { id } })))

/** 收好一份草稿：刚清空的先都留着，等查过有没有他没看过的问题；空了又没亲手选过的，不留发送对象。只带过附件、字是空的那份，要重新放哪几个还留着，他自己清空才不留。was 是改之前的。 */
export const tidy = (draft: Draft, was: Draft): Draft | undefined => {
  const kept = tidied(draft, was)
  return holds(draft) || holds(was) || !draft.again?.length ? kept : { ...EMPTY_DRAFT, ...kept, again: draft.again }
}
const tidied = (draft: Draft, was: Draft): Draft | undefined => holds(draft) ? draft.late ? { ...draft, late: undefined } : draft
  : draft.aim && (holds(was) || draft.late) ? { text: '', files: [], aim: draft.aim, look: draft.aim.picked && draft.look, left: draft.left, late: holds(was) ? 'cleared' : draft.late } : draft.aim?.picked ? { text: '', files: [], aim: draft.aim, look: draft.look } : undefined
