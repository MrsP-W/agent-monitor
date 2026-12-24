import type { Acceptance } from '../../../shared/acceptance.ts'
import { openAsks, stoppedByMe, type DispatchRun, type GroupChat, type GroupInfo, type GroupMessage, type GroupTask, type GroupTokens } from '../../../shared/dispatch.ts'
import { groupTasks, taskOwners, taskParts } from '../../../shared/group-tasks.ts'
import { taskMessages } from '../../../shared/group-view.ts'
import { firstSentence, thingLook } from './dispatch-view.ts'

/** 群页面「一件事一块」用的纯计算：每块有哪些消息、现在怎样、排在哪、说的话默认给谁。 */

/** ask 等他拍板；permit 等他允许一步；failed 出错停下，或副本没建成；stopped 他自己点了停下；queued 话已经收下，等前面那件做完就送给它；idle 停着；merged、dropped 是另开的事已经收尾。 */
export type BlockLook = 'ask' | 'permit' | 'failed' | 'stopped' | 'running' | 'preparing' | 'queued' | 'idle' | 'done' | 'merged' | 'dropped'
/** 一件事的验收标准。id 是 GroupTask.id：核对、发话都用它指明是哪件。 */
export interface Standard { readonly id: string; readonly goal: string; readonly acceptance: Acceptance
  /** 这一块现在做的就是它；没做完时还能改标准。 */
  readonly now: boolean }
export interface Block {
  /** 群里的事是那件事的 id，另开的事是它的 key。 */
  readonly id: string
  /** 停下、点选项、看改动这些操作用哪段对话的 key。 */
  readonly key: string
  /** 群里的事才有：说话时用它指定说给这件。 */
  readonly task?: string
  /** 另开的事才有。 */
  readonly info?: GroupInfo
  /** 没有名字的是更早的消息：开头已经翻不到，归不进哪件事。 */
  readonly title?: string
  readonly look: BlockLook
  readonly messages: readonly GroupMessage[]
  readonly runs: readonly DispatchRun[]
  readonly claude?: GroupChat['claude']
  readonly facts?: Pick<GroupTask, 'steps' | 'results' | 'blocked' | 'tokens' | 'state'>
  /** 列过标准的才有，新的在前；另开的事里可能先后做过几件，各有各的。 */
  readonly standards?: readonly Standard[]
  readonly startedAt: number
  readonly lastAt: number
  /** 新的一件，第一句还没读回来：只画出来，还不能说给它。 */
  readonly sending?: true
  /** 归不进哪件事、后面又有了别的事：没有编号可带，只有它在问问题时才能说给它。 */
  readonly stray?: true
}

const standardsOf = (tasks: readonly GroupTask[]): { standards?: readonly Standard[] } => {
  const standards = tasks.flatMap(({ id, goal, acceptance }, index) => acceptance?.items.length ? [{ id, goal, acceptance, now: index === 0 }] : [])
  return standards.length > 0 ? { standards } : {}
}
/** 有标准没做到或没法核对：不能说成做完了。 */
export const fallsShort = (block: Pick<Block, 'standards'>) => block.standards?.some(({ acceptance }) => acceptance.items.some(item => item.state === 'unmet' || item.state === 'unsure')) === true
/** 另一家正在核对。 */
export const checking = (block: Pick<Block, 'standards'>) => block.standards?.some(({ acceptance }) => acceptance.items.some(item => item.state === 'checking')) === true
const latest = (messages: readonly GroupMessage[], fallback: number) => messages.reduce((at, message) => Math.max(at, message.at), fallback)
/** 有问题没答就是等他，不管算到哪一步；还有活在跑、或刚说的话还在送，就是在做；没在做、话排在后面的就是在排队。 */
function lookNow(messages: readonly GroupMessage[], open: ReadonlySet<string>, active: boolean, state: GroupTask['state'], queued = false): BlockLook {
  const asks = messages.filter(message => open.has(message.id))
  if (asks.length > 0) return asks.some(message => message.permit) ? 'permit' : 'ask'
  return active ? 'running' : queued ? 'queued' : state === 'waiting' ? 'ask' : state === 'blocked' ? 'failed' : state
}
/** 群里原来那段对话分成的一块一块，新的在前；notices 是整个群的提醒（当天用量超线、额度、开工前记下的要求），按时间排。pending 是还没读回来的话；heard 是已经读到、后台还没回「收下」的，也算还在送。 */
export function chatBlocks(chat: GroupChat, pending: readonly GroupMessage[] = [], heard: readonly string[] = []): { blocks: Block[]; notices: GroupMessage[] } {
  // 每条消息、每件活归哪件事，后台按完整记录算好了；没带的是旧数据，按同一套规则现算。
  const owners: Record<string, string> = { ...chat.owners ?? taskOwners(chat.messages, taskParts(chat.messages), chat.runs) }, newest = chat.tasks[0]?.id
  for (const message of pending) owners[message.id] = message.task === 'new' ? message.id : message.task ?? (message.answer !== undefined ? owners[message.answer] : undefined) ?? newest ?? message.id
  const messages = [...chat.messages, ...pending], open = openAsks(chat.messages), sending = new Set([...pending.map(message => message.id), ...heard]), queued = new Set(chat.queued), given = new Map(chat.tasks.map(task => [task.id, task]))
  // 标准的变动和核对结果写明了是哪件事，不按出现的时间归。
  for (const { id, accept } of messages) { const home = accept === undefined ? undefined : owners[accept] ?? (given.has(accept) ? accept : undefined); if (home !== undefined) owners[id] = home }
  const view = taskMessages(messages, Infinity, owners)
  const runsOf = (id: string | undefined) => chat.runs.filter(run => owners[run.id] === id)
  // 重启前接着做的那段可能不知道是哪件事：自己没有派活在跑、却算在做的那件就是它。
  const talking = chat.claude && (chat.tasks.find(task => task.state === 'running' && runsOf(task.id).length === 0) ?? chat.tasks.find(task => task.state === 'running'))?.id
  const claudeAt = view.tasks.find(task => task.id === chat.claude?.task)?.id ?? talking ?? view.tasks[0]?.id
  const blocks = view.tasks.map(({ id, messages: own }): Block => {
    const runs = runsOf(id), claude = id === claudeAt ? chat.claude : undefined
    // 后台只算最近 20 件；再早的和刚说的那件按同一套算法现算。
    const task = given.get(id) ?? groupTasks(own, runs, claude ? id : false, Infinity, owners).at(-1), startedAt = task?.startedAt ?? own[0]!.at
    return { id, key: chat.key, task: id, ...(task && { title: task.goal, facts: task, ...standardsOf([task]) }), look: lookNow(own, open, runs.length > 0 || !!claude || own.some(message => sending.has(message.id) && !queued.has(message.id)), task?.state ?? 'done', own.some(message => queued.has(message.id))), messages: own, runs, claude, startedAt, lastAt: latest(own, task?.lastAt ?? startedAt), ...(own.every(message => sending.has(message.id)) && { sending: true as const }) }
  })
  // 开工前就记下的长期要求也不属于哪件事。
  const notice = (message: GroupMessage) => message.kind === 'note' || message.quota !== undefined || message.over?.startsWith('day:') === true
  const early = view.group.filter(message => !notice(message)), loose = runsOf(undefined), claude = view.tasks.length === 0 ? chat.claude : undefined
  if (early.length > 0 || loose.length > 0 || claude) {
    const last = early.at(-1), startedAt = early[0]?.at ?? loose[0]?.startedAt ?? claude!.startedAt, stuck = last?.kind === 'failed' || last?.kind === 'stopped'
    blocks.push({ id: `early:${chat.key}`, key: chat.key, ...(view.tasks.length > 0 && !early.some(message => open.has(message.id) && !message.permit) && { stray: true as const }), look: lookNow(early, open, loose.length > 0 || !!claude, !stuck ? 'done' : stoppedByMe(last!) ? 'stopped' : 'blocked'),
      messages: early, runs: loose, claude, startedAt, lastAt: latest(early, startedAt),
      facts: { steps: [], results: [], state: 'done', ...(stuck && { blocked: { text: last!.text, message: last!.id } }) } })
  }
  return { blocks, notices: view.group.filter(notice) }
}

/** 另开的一件事整段对话是一块。聊天还没取到时先按群清单带来的状态画。heard 同上。 */
export function thingBlock(info: GroupInfo, chat: GroupChat | undefined, pending: readonly GroupMessage[] = [], heard: readonly string[] = []): Block {
  const thing = info.thing!, messages = [...chat?.messages ?? [], ...pending], listed = thingLook({ ...info, thing })
  const base = { id: info.key, key: info.key, info, title: thing.title, messages, startedAt: thing.openedAt, lastAt: latest(messages, thing.closedAt ?? info.last?.at ?? thing.openedAt) }
  const plain: BlockLook = listed === 'busy' ? 'running' : listed
  if (!chat) return { ...base, look: plain, runs: [] }
  const tasks = chat.tasks.length > 0 ? chat.tasks : groupTasks(messages, chat.runs, !!chat.claude), now = tasks[0], last = messages.at(-1)
  const tokens: GroupTokens = {}
  for (const task of tasks) for (const [agent, n] of Object.entries(task.tokens ?? {})) tokens[agent as keyof GroupTokens] = (tokens[agent as keyof GroupTokens] ?? 0) + n
  const facts = now && { ...now, results: tasks.flatMap(task => task.results).slice(0, 5), tokens }
  // 第一句没送到时一件事也没有，只有一条出错的记录。
  const state = now?.state ?? (last?.kind === 'failed' ? 'blocked' : last && stoppedByMe(last) ? 'stopped' : listed === 'done' ? 'done' : 'idle')
  return { ...base, look: thing.state !== 'open' ? plain : lookNow(messages, openAsks(chat.messages), info.busy || pending.length + heard.length > 0 || chat.runs.length > 0 || !!chat.claude, state),
    runs: chat.runs, claude: chat.claude, ...(facts && { facts }), ...standardsOf(tasks) }
}

/** 从头到尾只让看、没让改过的事：没有东西可以合回。问进度不算要求。 */
export const onlyLooks = (messages: readonly GroupMessage[]) => { const said = messages.filter(message => message.from === 'me' && !message.query); return said.length > 0 && said.every(message => message.look === true) }
/** 他最近一次要求；点「允许这一次」、问进度都不算。 */
export function lastSaid(messages: readonly GroupMessage[]): GroupMessage | undefined {
  const permits = new Set(messages.flatMap(message => message.permit ? [message.id] : []))
  return messages.findLast(message => message.from === 'me' && !message.query && !(message.answer !== undefined && permits.has(message.answer)))
}
/** 结论：只看最近一次要求之后说的，有总结用总结，没有就用最后一条汇报。 */
export function verdictOf(messages: readonly GroupMessage[]): GroupMessage | undefined {
  const said = lastSaid(messages), round = said ? messages.slice(messages.indexOf(said) + 1) : messages
  const others = round.filter(message => message.from !== 'me' && message.kind !== 'note' && message.kind !== 'ask' && message.kind !== 'status' && message.kind !== 'plan')
  return others.findLast(message => message.kind === 'summary') ?? others.at(-1)
}

/** 那天零点；分组、比较都用它，不用显示出来的文字。 */
export const dayStart = (at: number) => { const day = new Date(at); return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime() }
export const sameDay = (a: number, b: number) => dayStart(a) === dayStart(b)
const RANK: Record<BlockLook, number> = { ask: 0, permit: 0, failed: 1, running: 2, preparing: 2, queued: 2, stopped: 3, idle: 3, done: 4, merged: 5, dropped: 5 }

/**
 * 哪些一直摊开、按什么顺序：等他定的、出错的、在做和排着队的、他点停的和停着的、做完的，同一类里后开始的在前（不按最近动静排，免得两件都在做时来回换位置）。
 * 群里的事：最近一件只要没做完，或今天才做完，或还有标准没过，就摊开；更早停着的已经被后面的事接过去了，收起。没解决的出错、他点停还没接着做的不论哪天都摊开。
 * 另开的事没收尾前都摊开。其余按最后一次动静排，新的在前。
 */
export function arrange(blocks: readonly Block[], now: number): { active: Block[]; rest: Block[] } {
  const newest = blocks.find(block => !block.info)
  const shown = (block: Block) => block.look === 'merged' || block.look === 'dropped' ? false
    : block.info !== undefined || RANK[block.look] < 3 || block.look === 'stopped'
    || (block === newest && (block.look !== 'done' || sameDay(block.lastAt, now) || fallsShort(block)))
  return {
    active: blocks.filter(shown).sort((a, b) => RANK[a.look] - RANK[b.look] || b.startedAt - a.startedAt),
    rest: blocks.filter(block => !shown(block)).sort((a, b) => b.lastAt - a.lastAt),
  }
}
/** 他正在打字或选着字时先不重排：摊开的留在原位，新来的接在后面，收走的不动。 */
export function holdOrder(sorted: { active: Block[]; rest: Block[] }, prior: readonly string[]): { active: Block[]; rest: Block[] } {
  const all = new Map([...sorted.active, ...sorted.rest].map(block => [block.id, block]))
  const kept = prior.flatMap(id => all.get(id) ?? []), ids = new Set(kept.map(block => block.id))
  return { active: [...kept, ...sorted.active.filter(block => !ids.has(block.id))], rest: sorted.rest.filter(block => !ids.has(block.id)) }
}

/** 能接着说的：第一句还在送、副本还在准备、没建成、已经收尾的都不行。 */
export const canTalk = (block: Block) => !block.sending && !block.stray && (block.info === undefined || block.info.thing!.state === 'open')
/** 还没做完的。早先出错或点停、后来没再管的那几件不算：不然它一直留着，新的一件就永远要另开副本。 */
const unfinished = (blocks: readonly Block[]) => { const newest = blocks.reduce<Block | undefined>((found, block) => !block.info && block.lastAt >= (found?.lastAt ?? 0) ? block : found, undefined); return blocks.filter(block => block.look !== 'done' && !((block.look === 'failed' || block.look === 'stopped') && !block.info && block !== newest)) }
/** 说的话默认给谁：只有一件没做完就接着它（第一句还在送的，等它送到再发），否则是新的一件（undefined）。 */
export function defaultTarget(active: readonly Block[]): Block | undefined {
  const open = unfinished(active)
  return open.length === 1 && (open[0]!.sending || canTalk(open[0]!)) ? open[0] : undefined
}
/** 群里原来那段对话还有事没做完：这时新的一件要另开副本，两件才不会互相改到。 */
export const chatBusy = (active: readonly Block[]) => unfinished(active).some(block => !block.info)

/** 光是问进度的话：后台按记录自己答，不开新任务。和后台 progressQuery 是同一条规则，有测试对着。 */
export function asksProgress(text: string) {
  const clean = text.replace(/[\s\p{P}]/gu, '')
  const words = clean.replace(/[了呢吗么嘛呀啊啦]+$/u, '')
  // 「好」「好了」「做完」也可能是同意或指令，必须带疑问语气。
  if (/^(?:现在)?(?:有结果|做完|好|还在跑)$/u.test(words)) return /[吗么呢？?]/u.test(text)
  return /^(?:现在)?(?:进度(?:怎么样|如何)|什么进度|到哪一步|做到哪(?:里)?|怎么样)$/u.test(words)
}
/** 没说是哪件时，问的就是最近有动静、还能接着说的那件。 */
export const latestBlock = (blocks: readonly Block[]) => blocks.filter(canTalk).reduce<Block | undefined>((found, block) => block.lastAt >= (found?.lastAt ?? 0) ? block : found, undefined)

/** 收起的一行后面那句话。 */
export const briefOf = (block: Block) => firstSentence(((block.look === 'failed' || block.look === 'stopped') && block.facts?.blocked ? block.facts.blocked.text : (verdictOf(block.messages) ?? block.messages.findLast(message => message.from !== 'me' && message.kind !== 'note'))?.text) ?? '')
