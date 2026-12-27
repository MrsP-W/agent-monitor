import type { CommitteeAgent } from './committee.ts'
import { everyone, type posts } from './room-posts.ts'

/** 群聊的共用约定：界面和后台都只认这一份。做法照 Orca 群聊：一个群有几个岗位和几个话题，每个岗位在每个话题里各有一段长期对话。 */
export type RoomAgent = CommitteeAgent | 'gemini'
/** 单条明显只读的命令直接执行。其他操作分为每步先问、项目内改文件免问和全部放行。 */
export type RoomAccess = 'ask' | 'edits' | 'all'
export interface RoomMember {
  /** 群里 @ 的名字，同一个群里不重复。 */
  name: string
  kind: (typeof posts)[keyof typeof posts]['kind'] | 'other'
  agent: RoomAgent
  /** 空着就跟随默认分工。 */
  model?: string
  effort?: string
  /** 这个岗位负责什么，写进它的开场说明。 */
  duty?: string
  /** 只看不改：立项书定下的审查、文案这类岗位。群里开到哪一档都不能改文件，要改每次都问。 */
  readOnly?: true
}
/** 没有点名时谁回答。member 离开群以后改成 mentions。 */
export type RoomReply = { mode: 'all' } | { mode: 'mentions' } | { mode: 'member'; name: string }

export interface RoomFile { id: string; name: string; kind: 'image' | 'file'; size: number }
export interface RoomStep { at: number; kind: 'read' | 'edit' | 'test' | 'command'; text: string; state: 'running' | 'ok' | 'failed' | 'unknown' }

/** queued 排在自己上一件后面；waiting 等你允许或回答；limited 额度用完，到点自动接着做。 */
export type TurnState = 'queued' | 'starting' | 'running' | 'waiting' | 'limited' | 'done' | 'stopped' | 'failed'
export type TurnProblem = 'login' | 'missing' | 'quota' | 'lost' | 'permission' | 'other'
export const turnLive = (state: TurnState) => state === 'queued' || state === 'starting' || state === 'running' || state === 'waiting' || state === 'limited'

export interface RoomPost {
  type: 'post'
  id: string
  at: number
  text: string
  files?: RoomFile[]
  /** 回复的是哪一条，和那一条开头的几个字。 */
  reply?: { id: string; who: string; text: string }
  /** 从手机上经 Dot 送来的。 */
  phone?: true
  /** 没有岗位要回答，只记在群里。 */
  silent?: true
}
export interface RoomChanges {
  nested?: number
  id: string
  count: number
  reason?: string
  committed?: boolean
}
export interface UndoPlan {
  files: string[]
  skipped: string[]
  token?: string
  reason?: string
  committed?: boolean
}
export interface UndoResult { count: number; skipped: string[]; reason?: string }
export interface RoomCheck {
  state: 'running' | 'passed' | 'failed' | 'skipped'
  reason: string
  command?: string
  ms?: number
  output?: string
}

export function checkText(check: RoomCheck) {
  if (check.state === 'running') return '正在核对'
  if (check.state === 'skipped' && check.reason.startsWith('没核对成')) return check.reason
  const title = { passed: '核对通过', failed: '核对没通过', skipped: '没核对' }[check.state]
  return title + '，' + check.reason
}

export interface RoomTurn {
  check?: RoomCheck
  projectWait?: string
  changes?: RoomChanges
  projectNotice?: 'rollback' | 'pause'
  type: 'turn'
  id: string
  at: number
  member: string
  agent: RoomAgent
  state: TurnState
  /** 完整回答，边写边长。 */
  text: string
  /** 过程话按双换行分段，从零计数，避免遮住密码后字数变化。beforeStep 是当时已有的步骤数，同一毫秒也能按原顺序展开。 */
  progress?: { paragraph: number; beforeStep: number }[]
  /** 旧群里随回答和过程保存的图片。 */
  files?: RoomFile[]
  /** 最近几步；全部步骤用 steps() 取。 */
  steps: RoomStep[]
  stepCount: number
  startedAt?: number
  endedAt?: number
  /** 额度几点恢复。 */
  resumeAt?: number
  problem?: TurnProblem
  /** 做的过程里问过你的，连同你怎么答的，按先后。答完了也留着。 */
  asked?: RoomAsked[]
  /** 中途又收到话，这一段接到了哪一段。 */
  continued?: string
  /** 已经点过「接着做」，后面接着做的是哪一段。 */
  resumed?: string
}

export function splitTurn(turn: RoomTurn, text = turn.text) {
  const parts: { text: string; beforeStep?: number }[] = []
  if (!turn.progress?.length) return { answer: text, parts }
  const paragraphs = text.split('\n\n')
  let from = 0
  const body = (end: number) => {
    if (end > from) parts.push({ text: paragraphs.slice(from, end).join('\n\n') })
  }
  for (const { paragraph, beforeStep } of turn.progress) {
    if (paragraph >= paragraphs.length) break
    body(paragraph)
    parts.push({ text: paragraphs[paragraph]!, beforeStep })
    from = paragraph + 1
  }
  body(paragraphs.length)
  const answer = parts.filter(part => part.beforeStep === undefined).map(part => part.text).join('\n\n')
  if (answer.trim()) return { answer, parts }
  return { answer: text, parts: turnLive(turn.state) ? parts : [] }
}

export type RoomPermit =
  | { kind: 'command'; scope: 'once'; note?: string; extra?: true }
  | { kind: 'edit' | 'read' | 'tool'; scope: 'once' }
  | { kind: 'permissions'; scope: 'turn' }
  | { kind: 'check'; scope: 'once' | 'unchanged' }

/** answer 没有值就是没等到回答（停下、断了）。research 的 text 是真正发出去的那一句。 */
export interface RoomAsked extends Pick<RoomAsk, 'id' | 'at' | 'kind' | 'text' | 'detail' | 'options' | 'permit'> { answer?: string }
/** 岗位在回答里点了别人，对方接着做。 */
export interface RoomHandoff { type: 'handoff'; id: string; at: number; from: string; to: string; turn: string }
export type RoomEntry = RoomPost | RoomTurn | RoomHandoff

export interface RoomAsk {
  id: string
  thread: string
  turn: string
  member: string
  agent: RoomAgent
  at: number
  /** permit 要你决定是否允许；question 要你选；research 要发给 Gemini 的问题，发之前先给你看，能改。 */
  kind: 'permit' | 'question' | 'research'
  text: string
  /** 旧记录没有审批类型，直接显示原文。 */
  permit?: RoomPermit
  /** 要跑的命令、要改的内容，原样给出。 */
  detail?: string
  options: string[]
}

/** 总览只交给群会话编号和进度。id 用来跳回总览，session 是岗位保存的编号。 */
export interface RoomActivity {
  agent: CommitteeAgent
  session: string
  id: string
  place: 'chatgpt' | 'claude' | 'cli' | 'other'
  at: number
  /** 同一条对话里仍在做的那一段最后有动静的时间，全部结束时为零。 */
  runningAt: number
}
export interface RoomProgress extends Pick<RoomActivity, 'id' | 'place' | 'at'> { member: string; running: boolean }

export interface RoomThread { projectWait?: string; id: string; title: string; at: number; working: number; asks: number; /** 这个话题里等得最久的一条提问的时间。 */ oldestAskAt?: number; unread: boolean
  elsewhere?: RoomProgress[]
  /** 名字是从第一句话里取的，不是你起的：可能带着聊天内容，不往手机同步。 */
  auto?: true
  /** 还没有人说过话。 */
  empty?: true
  /** 你关掉了，不排在标签里，记录都在。里面再有新话就自动回来。 */
  closed?: true
  /** 旧版没发出去的字和附件，搬来时放回输入框。 */
  draft?: { text: string; files?: RoomFile[] }
}
export interface Room {
  key: string
  name: string
  dir: string
  members: RoomMember[]
  reply: RoomReply
  access: RoomAccess
  /** 可以从手机下指令。 */
  phone: boolean
  threads: RoomThread[]
  latest?: { at: number; who: string; text: string }
  /** 立项委员会建的群，对应哪份立项书。 */
  caseId?: string
  /** 项目文件夹不见了。 */
  missing?: true
  /** 今天用了多少 token，超过 dayTokenLine 才有。 */
  spent?: number
}
/** 一个群一天用到这么多就提醒一次。口径和「项目用量」页一样：读进去的（含缓存）加写出来的。 */
export const dayTokenLine = 50_000_000
export function validRoomRecord(value: unknown, key: string) {
  const data = value as { room?: Room; jobs?: unknown; seats?: unknown; items?: unknown; asks?: unknown; files?: unknown } | null
  return data?.room?.key === key && [data.room.members, data.room.threads, data.jobs, data.seats, data.items, data.asks, data.files].every(Array.isArray)
}

export interface RoomsSnapshot { at: number; rooms: Room[]; roles?: boolean; /** 哪几家现在用不了。 */ off: RoomAgent[]; /** 聊天记录读不完整、没打开的群。 */ damaged?: string[]; /** 这次没搬成的旧群。 */ unmoved?: string[] }
export interface RoomPage {
  key: string
  thread: string
  entries: RoomEntry[]
  asks: RoomAsk[]
  /** 还有更早的。 */
  more: boolean
  /** 每个岗位这段对话装了多少，0 到 1。 */
  context: Record<string, number>
}

export const itemStates = ['need', 'work', 'wait', 'plan', 'hold', 'done', 'dropped'] as const
export type ItemState = typeof itemStates[number]
export interface RoomItem {
  id: string
  title: string
  detail: string
  state: ItemState
  /** 交给谁；me 是你。 */
  owner: string
  thread: string
  /** 从哪条回答来的，点了能跳过去。 */
  source?: string
  at: number
  comments: { id: string; at: number; who: string; text: string }[]
}

export interface RoomSend {
  key: string
  thread: string
  text: string
  /** 重发同一句沿用编号，已经收到的不会重复。 */
  id: string
  files?: string[]
  reply?: string
  /** 点「接着做」时，指定失败或停下的那一段。 */
  retry?: string
  /** 点发送或接着做时，群里显示的岗位、助手、权限和项目文件夹。 */
  shown: { to: [name: string, agent: RoomAgent][]; access: RoomAccess; dir: string }
}

export function shownFor(room: Room, names: string[]): RoomSend['shown'] {
  return { dir: room.dir, access: room.access, to: names.map(name => [name, room.members.find(m => m.name === name)!.agent]) }
}
// 手机回执和群聊共用这些提示，回执不带聊天原文、文件名和路径。
export const sendProblems = {
  folder: '项目文件夹找不到了。请在电脑上把它放回原处，或在群设置里重新选。',
  attachment: '附件找不到了。请拿掉后重新添加。如果是旧消息里的附件，请带上原文件另发一条。',
  gone: '这个话题或群已经不在了。请另选一个话题或群再发。',
  original: '找不到引用的那条消息了。请点「取消回复」，或重新选择要回复的消息。',
  segment: '找不到要接着做的那一段了。请在群里点名，说清楚还要做什么。',
  left: '原来的岗位已离群。请在群里点名让其他岗位接手。',
  item: '找不到这件事项了。请重新选择要留言的事项。',
  unsaved: '记录没存上，还没发出去。请再试一次。',
  changed: '群设置刚变了，还没发出去。请核对岗位、权限和项目文件夹后再试。',
  'unknown-member': '群里没有这个岗位，请重新点名。',
  failed: '没能确认是否发出。请先看一下群里的记录，没收到再发。',
}
export type SendFailure = { state: Exclude<keyof typeof sendProblems, 'unknown-member'> } | { state: 'unknown-member'; name: string }
export type SendResult = { state: 'ok'; to: string[] } | SendFailure
export type RoomComment = Pick<RoomSend, 'id' | 'text'>
export interface RoomDraft { name: string; dir?: string; members: RoomMember[]; reply: RoomReply; access: RoomAccess; phone: boolean }
export type SaveRoom = { state: 'ok'; key: string } | { state: 'name' | 'members' | 'same-name' | 'review' | 'folder' | 'busy' | 'failed' }

export const roomLogDelay = 10_000
export interface RoomsBridge {
  /** 随总览清单一起收到的岗位会话编号。 */
  sessionIds(): readonly string[] | undefined
  reportActivity(rows: RoomActivity[]): Promise<boolean>
  list(): Promise<RoomsSnapshot | null>
  /** before 是已经有的最早一条的编号，取更早的一页。传 until 就一直取到该条（含），至少取一页。 */
  read(key: string, thread: string, before?: string, until?: string): Promise<RoomPage | null>
  changedFiles(key: string, turn: string): Promise<string[] | null>
  previewUndo(key: string, turn: string): Promise<UndoPlan>
  undo(key: string, turn: string, token: string): Promise<UndoResult>
  steps(key: string, turn: string): Promise<RoomStep[]>
  find(key: string, thread: string, text: string): Promise<{ id: string; at: number; who: string; text: string }[]>
  seen(key: string, thread: string): Promise<void>
  send(message: RoomSend): Promise<SendResult>
  /** 不写 turn 就停下这个话题里所有正在做的。 */
  stop(key: string, thread: string, turn?: string): Promise<boolean>
  answer(key: string, ask: string, text: string): Promise<boolean>
  compact(key: string, thread: string): Promise<boolean>
  newThread(key: string): Promise<string | null>
  renameThread(key: string, thread: string, title: string): Promise<boolean>
  /** 里面还有活时不直接关，返回 busy；带上 stop 才停下再关。主群关不掉。 */
  closeThread(key: string, thread: string, closed: boolean, stop: boolean): Promise<boolean | 'busy'>
  create(room: RoomDraft): Promise<SaveRoom>
  update(key: string, room: Partial<RoomDraft>): Promise<SaveRoom>
  /** 只删群和记录，项目文件夹留着。 */
  remove(key: string): Promise<boolean>
  items(key: string): Promise<RoomItem[]>
  setItem(key: string, id: string, change: { state?: ItemState; owner?: string }): Promise<boolean>
  comment(key: string, id: string, comment: RoomComment): Promise<{ state: 'ok' } | SendFailure>
  pickFolder(): Promise<string | null>
  attach(key: string, source: { name: string; bytes: Uint8Array }): Promise<RoomFile | SendFailure>
  preview(file: string): Promise<string | null>
  openFile(file: string): Promise<boolean>
  models(): Promise<Record<CommitteeAgent, { id: string; name: string; efforts: string[] }[]>>
  /** 哪个群变了；没有编号是群清单变了。 */
  onChange(listener: (key?: string) => void): () => void
}

export { everyone }
const nameEnd = /[\s，。！？、；：,.!?;:()（）「」“”"'<>《》\[\]…]|$/u
type Names = readonly Pick<RoomMember, 'name'>[]
// 行内代码只能在同一行等长配对，围栏可以跨行。串中更短的反引号属于代码正文。
function maskCode(text: string) {
  const runs = [...text.matchAll(/`+|~{3,}/gu)]
  const next = new Map<string, number>(), pairs: (number | undefined)[] = []
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!, mark = run[0], close = next.get(mark)
    next.set(mark, i)
    if (close === undefined) continue
    if (mark.length < 3 && /[\r\n\u2028\u2029]/u.test(text.slice(run.index, runs[close]!.index))) continue
    pairs[i] = close
  }
  let start = 0, plain = ''
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!, close = pairs[i]
    if (close === undefined && open[0].length < 3) continue
    const end = close === undefined ? text.length : runs[close]!.index + open[0].length
    plain += text.slice(start, open.index) + ' '.repeat(end - open.index)
    start = end
    i = close ?? runs.length
  }
  return plain + text.slice(start)
}
function scanNames(text: string, members: Names) {
  const lower = (one: string) => one.replace(/[A-Z]/gu, letter => letter.toLowerCase())
  const names = [everyone, ...members.map(member => member.name)].sort((a, b) => b.length - a.length)
  const found: { start: number; end: number; name: string }[] = []
  const plain = lower(maskCode(text).replace(/https?:\/\/[^\s，。！？、；：「」]+/gu, url => ' '.repeat(url.length)))
  let leading = text.search(/\S|$/u), stranger: string | undefined
  for (let at = plain.indexOf('@'); at >= 0; at = plain.indexOf('@', at + 1)) {
    if (at > 0 && /[A-Za-z0-9._%+-]/u.test(plain[at - 1]!) || /^@[\w.-]+\//u.test(plain.slice(at))) continue
    // 先选最长的名字再看边界，否则「校对2b」会退回到「校对」。
    const name = names.find(one => plain.startsWith(lower(one), at + 1))
    if (!name) {
      if (!stranger && (at === leading || /[\s，。！？、；：（）「」“”《》…]/u.test(text[at - 1]!))) {
        const rest = text.slice(at + 1), word = rest.slice(0, rest.search(nameEnd))
        if (word) stranger = word
      }
      continue
    }
    const end = at + 1 + name.length
    const boundary = /[A-Za-z0-9_]$/u.test(name) ? /^(?:\w|-[a-z0-9])[\w-]*/u : /^\d[\w-]*/u
    const suffix = boundary.exec(plain.slice(end))
    if (suffix) {
      stranger ??= text.slice(at + 1, end + suffix[0].length)
      continue
    }
    found.push({ start: at, end, name })
    if (at === leading) leading = end + text.slice(end).search(/[^\s，、,]|$/u)
  }
  return { found, stranger }
}
/** 界面高亮、发送、接力、手机共用一份点名规则。 */
export function mentions(text: string, members: Names) {
  return scanNames(text, members).found
}
/** 开头连点的陌生岗位，以及整句话里像岗位名但没写对的词。 */
export function strangerIn(text: string, members: Names) {
  return scanNames(text, members).stranger
}
/** 这句话该谁回答：点了名的 → 回复的那个岗位 → 群里定的默认。 */
export function audience(text: string, room: Pick<Room, 'members' | 'reply'>, replied?: string): string[] {
  const all = room.members.map(member => member.name), named = mentions(text, room.members).map(one => one.name)
  if (named.includes(everyone)) return all
  if (named.length) return [...new Set(named)]
  if (replied !== undefined && all.includes(replied)) return [replied]
  if (room.reply.mode === 'all') return all
  return room.reply.mode === 'member' && all.includes(room.reply.name) ? [room.reply.name] : []
}
