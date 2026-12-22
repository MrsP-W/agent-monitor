import { openAsks, type DispatchRun, type GroupMessage, type GroupChat, type GroupTask, type GroupTaskStep } from './dispatch.ts'

/** 把群消息按「一件事」归拢。只看消息和派活记录，旧记录也能归；不存第二份，也不调模型。 */

export interface TaskPart {
  id: string
  goal: string
  /** 目标是分工里写明的，不是从总指挥原话里截的。 */
  named: boolean
  messages: GroupMessage[]
  startedAt: number
}

/** 只忽略空白和句末标点；「1.23」和「12.3」是两回事。 */
const plain = (text: string) => text.replace(/\s+/gu, '').replace(/[。．.！!？?；;，,、…]+$/u, '')
export const sameText = (a: string, b: string) => plain(a) === plain(b)
const same = sameText
/** 派活时间只记到秒，分工的话也要排队才进群，差这么多以内算同一轮分工派的。 */
const PLAN_SLACK_MS = 5_000
function opening(message: GroupMessage): string {
  const line = message.text.split('\n').map(item => item.trim()).find(Boolean) ?? message.files?.map(file => file.name).join('、') ?? ''
  const picked = /^.+?[。！？?!；;]/u.exec(line)?.[0] ?? line, chars = Array.from(picked)
  return chars.length > 60 ? chars.slice(0, 60).join('') + '…' : picked
}

/** 光说一句「继续」「好的」不是新的事。 */
const carryOn = /^(?:好的?|可以|行|嗯|对|是的?)?(?:请|你)?(?:继续|接着|往下)?(?:干|做|来|吧|说|弄|改|下去)*$/u

/** 最近一句要求之后已经有总结，或没分过工就直接答完了。open 是整个群里还没答的拍板：答的那句可能落在另一件事里。 */
export function taskClosed(part: Pick<TaskPart, 'messages'>, open: ReadonlySet<string> = openAsks(part.messages)): boolean {
  const asked = part.messages.findLastIndex(message => message.from === 'me'), after = part.messages.slice(asked + 1)
  if (part.messages.some(message => open.has(message.id))) return false
  // 直接派出的活没有 Claude 收尾，等这句话派出去的各家都交回。
  const direct = after.filter(m => m.direct && m.direct === part.messages[asked]?.id)
  if (direct.length) return direct.every(m => m.kind === 'report')
  const answer = after.findLast(message => message.from === 'claude')
  if (answer?.kind === 'summary') return true
  return !part.messages.some(message => message.kind === 'plan') && (answer?.kind === 'report' || answer?.kind === 'say')
}

/**
 * 按先后归成一件一件的事。
 * - 上一件做完了、也没有等拍板的问题，总指挥再开口就先当成新的一件，只说「继续」「好的」除外；
 * - 分工写了目标就以它为准：和上一件一样是接着做，和现在这件不一样就从刚才那句话起另算一件；
 * - 交回得晚的活归到派它出去时的那件事。
 */
export function taskParts(messages: readonly GroupMessage[]): TaskPart[] {
  const parts: TaskPart[] = []
  const begin = (message: GroupMessage) => parts.push({ id: message.id, goal: opening(message), named: false, messages: [message], startedAt: message.at })
  /** 失效的权限询问不再等人，判断一件事做没做完时要算上。 */
  const expired: GroupMessage[] = []
  for (const message of messages) {
    if (message.expired !== undefined) expired.push(message)
    if (message.kind === 'note' || message.kind === 'status' || message.query) continue
    const part = parts.at(-1)
    if (message.from === 'me') {
      if (!part || (taskClosed(part, openAsks([...part.messages, ...expired])) && (message.files?.length || !carryOn.test(message.text.replace(/[\s\p{P}]+/gu, ''))))) begin(message)
      else part.messages.push(message)
      continue
    }
    if (!part) continue
    if (message.began !== undefined) {
      (parts.findLast(item => item.startedAt <= message.began!) ?? part).messages.push(message)
      continue
    }
    part.messages.push(message)
    if (message.kind !== 'plan' || !message.goal) continue
    const prior = parts.at(-2)
    if (part.named && same(part.goal, message.goal)) continue
    if (!part.named && prior?.named && same(prior.goal, message.goal)) {
      prior.messages.push(...part.messages)
      parts.pop()
      continue
    }
    const from = part.messages.findLastIndex(item => item.from === 'me')
    if (part.named && from > 0) {
      const moved = part.messages.splice(from)
      // 这句话之前派出去、之后才交回的，还是原来那件事的。
      const late = (message: GroupMessage) => message.began !== undefined && message.began < moved[0]!.at
      part.messages.push(...moved.filter(late))
      parts.push({ id: moved[0]!.id, goal: message.goal, named: true, messages: moved.filter(item => !late(item)), startedAt: moved[0]!.at })
    } else { part.goal = message.goal; part.named = true }
  }
  return parts
}

/** 派活记录落在哪件事里：派出去时正在做的那件。 */
export const partOf = <T extends Pick<TaskPart, 'startedAt'>>(parts: readonly T[], at: number) => parts.findLast(part => part.startedAt <= at)

/** 最近几件事，新的在前。runs 是群里自己派出去的活，speaking 表示 Claude 正在说话或动手。 */
export function groupTasks(messages: readonly GroupMessage[], runs: readonly Pick<DispatchRun, 'agent' | 'state' | 'startedAt'>[], speaking: boolean, limit = 20): GroupTask[] {
  const parts = taskParts(messages), open = openAsks(messages)
  return parts.slice(-limit).map((part): GroupTask => {
    const current = part === parts.at(-1)
    const active = runs.filter(run => run.state === 'running' && partOf(parts, run.startedAt) === part)
    const closed = taskClosed(part, open), planned = part.messages.findLastIndex(message => message.kind === 'plan' && message.tasks)
    /** 上一轮分工派的活，晚交回也不算这一轮做完。 */
    const thisRound = (began: number | undefined) => began === undefined || began + PLAN_SLACK_MS >= part.messages[planned]!.at
    const steps = (part.messages[planned]?.tasks ?? []).map((task): GroupTaskStep => {
      const last = part.messages.slice(planned + 1).findLast(message => message.from === task.from && message.kind !== 'say' && message.kind !== 'ask' && thisRound(message.began))
      const state = (task.from === 'claude' ? current && speaking : active.some(run => run.agent === task.from && thisRound(run.startedAt))) ? 'running'
        : last?.kind === 'failed' || last?.kind === 'stopped' ? 'failed' : last || closed ? 'done' : 'waiting'
      return { ...task, state }
    })
    const ask = part.messages.findLast(message => open.has(message.id))
    // 同一家后来又做成了，或整件事已经做完，就不算还卡着。
    const failed = closed ? undefined : part.messages.findLast((message, index) => (message.kind === 'failed' || message.kind === 'stopped')
      && !part.messages.slice(index + 1).some(later => later.from === message.from && later.kind !== 'failed' && later.kind !== 'stopped'))
    const stuck = ask ?? failed
    // 点「允许这一次」不是新的要求。
    const permits = new Set(part.messages.flatMap(message => message.permit ? [message.id] : []))
    const me = part.messages.filter(message => message.from === 'me' && !(message.answer && permits.has(message.answer))), latest = me.at(-1)!
    const seen = new Set<string>()
    const results = part.messages.toReversed().flatMap(message => (message.results ?? []).map(({ target, ...result }, index) => ({ ...result, target, message: message.id, index })))
      .filter(result => !seen.has(result.target) && seen.add(result.target)).slice(0, 5).map(({ target: _, ...result }) => result)
    const summary = closed ? part.messages.findLast(message => message.kind === 'summary')?.text : undefined
    return {
      id: part.id, goal: part.goal, steps, results, startedAt: part.startedAt, lastAt: Math.max(...part.messages.map(message => message.at)),
      state: ask ? 'waiting' : active.length || (current && speaking) ? 'running' : closed ? 'done' : failed ? 'blocked' : 'idle',
      ...((me.length > 1 || !same(latest.text, part.goal)) && { latest: { text: latest.text || opening(latest), at: latest.at } }),
      ...(stuck && { blocked: { text: stuck.text, message: stuck.id } }), ...(summary && { summary }),
    }
  }).reverse()
}

/** 群和副本分别有自己的聊天记录。切换时上一群的记录不能带过来。 */
export function currentTask(chat: GroupChat | undefined, key: string) {
  if (chat?.key !== key) return
  return chat.tasks.reduce<GroupTask | undefined>((latest, next) =>
    !latest || next.startedAt > latest.startedAt ? next : latest, undefined)
}
