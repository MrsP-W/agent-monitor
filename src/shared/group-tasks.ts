import { haltAgain, openAsks, stoppedByMe, type DispatchRun, type GroupMessage, type GroupTask, type GroupTaskStep } from './dispatch.ts'
import { openingSentence } from './sentence.ts'

/** 把群消息按「一件事」归拢。只看消息和派活记录，旧记录也能归；不存第二份，也不调模型。 */

export interface TaskPart {
  id: string
  goal: string
  /** 目标是分工里写明的，不是从总指挥原话里截的。 */
  named: boolean
  messages: GroupMessage[]
  startedAt: number
  /** 每次开始或被切回来接着做的时间，首项即 startedAt，供 partOf 判断派活归属。 */
  activeAt: number[]
  /** 与 activeAt 一一对应的消息序号，同毫秒内按原来先后决定归属。 */
  activeOrder: number[]
}

export type PartSpan = Pick<TaskPart, 'startedAt'> & {
  readonly activeAt?: readonly number[] | undefined
  readonly activeOrder?: readonly number[] | undefined
}

/**
 * 去掉撤回了的那几句，和撤回这件事本身。算事情、算拍板、交接、总看板都从去掉以后的算起。
 * 撤回以后用同一个编号又发的算数，所以要按写进记录的先后传进来。
 */
export function kept(messages: readonly GroupMessage[]): GroupMessage[] {
  const gone = new Set<string>()
  return messages.toReversed().filter(message => {
    if (message.withdraws === undefined) return !gone.has(message.id)
    gone.add(message.withdraws)
    return false
  }).reverse()
}

/** 只忽略空白和句末标点；「1.23」和「12.3」是两回事。 */
const plain = (text: string) => text.replace(/\s+/gu, '').replace(/[。．.！!？?；;，,、…]+$/u, '')
export const sameText = (a: string, b: string) => plain(a) === plain(b)
const same = sameText
/** 派活时间只记到秒，分工的话也要排队才进群，差这么多以内算同一轮分工派的。 */
const PLAN_SLACK_MS = 5_000
function opening(message: GroupMessage): string {
  const line = message.text.split('\n').map(item => item.trim()).find(Boolean) ?? message.files?.map(file => file.name).join('、') ?? ''
  const picked = openingSentence(line, /[。！？?!；;]/gu), chars = Array.from(picked)
  return chars.length > 60 ? chars.slice(0, 60).join('') + '…' : picked
}

/** 光说一句「继续」「好的」不是新的事。 */
const carryOn = /^(?:好的?|可以|行|嗯|对|是的?)?(?:请|你)?(?:继续|接着|往下)?(?:干|做|来|吧|说|弄|改|下去)*$/u

/** 动手的词。「改动」「测试」「查询」是名词，「改到哪」「做的」是在说已有的。 */
const act = '(?:做(?!法)|改|修|补|跑|删|弄|干|加|换|查(?!询)|写|测(?!试)|处理|完成|整理|上线(?![后前时日])|发布(?![后前时说记会])|提交(?![后前时说记信]))(?![的到得过动])'
/** 句末客气的问法，去掉以后看他说的是什么。 */
const begging = /(?:好吗|好不好|行吗|行不行|可以吗|可不可以|成吗|吧)$/u
const acts = new RegExp(act, 'u'), startsActing = new RegExp('^(?:那|就|都|然后|直接)*' + act, 'u')
/** 让人别做的小句：「别再改了」「先不做了」「剩下的不用改」。「别忘了改」「哪里都别漏」不算。 */
const declines = new RegExp('别再|先别|停下|不用|不必|不要|先不|[别不]' + act, 'u')
/** 一句话里有没有哪一小句是让人动手：「把剩下的做完，好吗」「剩下的也改完行不行」「重新跑一遍，看看还有多少没过」。 */
const ordering = (text: string) => [...text.matchAll(/([^，,。.；;！!？?\n]+)([？?]?)/gu)].some(([, raw, mark]) => {
  const said = raw!.trim(), clause = said.replace(begging, ''), begged = clause !== said
  if (!acts.test(clause) || /什么|哪|啥|多少|多久|多长|怎么|怎样|咋|为何|谁|几[处个条项次]?$|[吗呢么]$|有没有|没有?$|是不是|还是|[能会要对]不|刚才|刚刚|已经|之前|先前|上次/u.test(clause)) return false
  const led = /把|别|也|再|重新|全|一起|顺便|先|剩下|其余/u.test(clause)
  // 「也修了吧」是让人修，「都改完了吧」是在问；「把剩下的改了」是让人改，「你把首页改了，登录呢」是在说做过的。
  if (clause.endsWith('了')) return begged ? led && (clause.includes('把') || !/[完好]了$/u.test(clause))
    : !mark && !/^[你我他它]/u.test(clause) && (clause.includes('把') || (text.includes('把') && /^[全都]/u.test(clause)))
  return begged ? !/[这那][样么]/u.test(clause) : led || startsActing.test(clause)
})

/** 只是问一句，没让人接着做。「能把剩下的改完吗」「帮我看看还差什么」是请人动手。 */
const asking = (text: string) => {
  if (!/[?？]|[吗呢]\s*[。.…]*$|哪|什么|啥|多少|多久|多长|怎么|怎样|咋|有没有|是不是/u.test(text)) return false
  // 让它别做的那几小句不算请人动手，看剩下的。
  const rest = text.replace(/[^，,。.；;！!？?\n]+/gu, clause => declines.test(clause) ? '' : clause)
  return !/帮|请|麻烦|(?<![不没])(?:继续|接着)|(?:能|可以|可否).*(?:做|改|修|补|弄|干|完|加|删|换|查)/u.test(rest) && !ordering(rest)
}

/** 出错、停下或没派出去。 */
export const broken = (message: GroupMessage) => message.kind === 'failed' || message.kind === 'stopped' || message.missed !== undefined

/** 一小句是不是只让先停着、或只说知道了，没有交代要做什么。 */
const holdOff = /^(?:(?:(?:那|就|先|都|全|暂时|暂且|我|你们?|这件事?|它|咱们?|今天|剩下的)*|.*先)(?:放|停|搁|等)(?:着|下|一下|一放|一停|一等|一会儿?|会儿?|放|停|等|这儿?|在?这里)?|(?:.*(?:别|不用|不要|不必|先不)|(?:那|就|我|暂时|今天)*不)(?:再|着急|急着)?(?:动|改|做|弄|干|继续|急)(?:了|着|它|这个|这件)?|.*(?:想想|想一想|想一下|想好|考虑(?:考虑|一下|下|好)?)(?:再说|再定)?|(?:.*(?:明天|回头|晚点|改天|以后|过会儿?|等会儿?))?再(?:说|看|定)|算了|不做了|暂停|到此为止|(?:今天)?(?:就|先)?(?:这样|到这儿?|到这里)|知道了?|明白了?|收到|了解|谢谢|辛苦了?|不允许)[了吧啊哈啦呀]*$/u
const nod = /^(?:那|好的?|嗯+|行|可以|对|ok)[了吧啊哈啦呀]*$/iu

/** 请人说一声时的客气话，和「进度、情况」前面常带的字。「修改状态」的「修改」不在里面，那是让人动手。每个字只有一种拆法，长句子也不会算很久。 */
const polite = '请|麻烦|劳烦|帮忙|帮我|给|跟我|向我|[你您我们想要先再就那只]'
const filler = '[一下看说讲聊报这件个事的]|汇报|总结|小结|报告|介绍|告诉|同步|了解|知道|现在|目前|当前|刚才|刚刚|整体|大概|具体|最新|任务|项目'
/** 只要他说说进度：「说说进度」「只看一下现在的状态」「汇报一下」「做得怎么样了」「改完了没」。 */
const progress = new RegExp(`^(?:${polite}|${filler})*(?:进度|进展|情况|状态|现状)(?:如何|怎么?样)?(?:给我|一下|就行|就好)?$|^(?:${polite})*(?:汇报|总结|小结|报告)一?下?$|怎么?样了$|[完好了]没有?$`, 'u')
const pleading = new RegExp(`^(?:${polite})+(?=[看说讲查瞅瞧解])`, 'u')
/** 说已经改过、还没改的，不是让人动手：「看看改了哪些」「还有哪些没改完」。 */
const past = new RegExp(`没有?${act}[完好]?|${act}[完好]?了(?=什么|哪|多少|啥|几)`, 'gu')
/** 让人把已经做过的说一遍：「列一下改过的文件」「解释一下刚才的改动」「查查刚才改了哪些」。「就用刚才说的方案」不是。 */
const recounting = (said: string) => /(?:列|解释|说明|[说讲看瞅瞧查]|告诉|总结|汇报)(?![的过])/u.test(said) && /[改动做修删写加跑]过|改动|结果|刚才|刚刚/u.test(said)
  && !acts.test(said.replace(past, '').replace(/查+/gu, ''))
/** 一小句是不是只要他说说进度。asking 把带「帮、请」的都当请人动手，「帮我看看还差什么」这种只请人看的在这里认出来。 */
const inquiring = (clause: string) => {
  const said = clause.replace(/[?？]$/u, '').replace(/[吧啊呀哈啦]+$/u, '')
  if (progress.test(said) || recounting(said)) return true
  const plea = pleading.exec(clause)?.[0]
  return !!plea && !acts.test(said.slice(plea.length).replace(past, '')) && asking(clause.slice(plea.length))
}
/** 整句都只是问，或只要他说说进度；夹着一小句让人动手的就不算。 */
const onlyAsks = (text: string) => {
  const said = text.replace(/请问/gu, ''), clauses = said.match(/[^\s，,。.；;！!？?、…]+[？?]?/gu) ?? []
  return asking(said) || (clauses.some(inquiring) && clauses.every(clause => inquiring(clause) || asking(clause) || nod.test(clause) || holdOff.test(clause)))
}
const clausesOf = (text: string) => text.split(/[\s\p{P}]+/u).map(clause => clause.replace(begging, '')).filter(Boolean)
/** 他又交代了要做的：只问一句、只让先停着的都不算。光说「好的」可能是同意接着做，看后来有没有人动手。 */
const tells = (message: GroupMessage) => {
  const clauses = clausesOf(message.text)
  return !onlyAsks(message.text) && !(clauses.some(clause => holdOff.test(clause)) && clauses.every(clause => holdOff.test(clause) || nod.test(clause)))
}
/** 没有交代要做的那句里，有没有让先停着：「先停一下，说说改到哪了」。 */
const holds = (message: GroupMessage) => clausesOf(message.text).some(clause => holdOff.test(clause))
const isCarryOn = (text: string) => carryOn.test(text.replace(/[\s\p{P}]+/gu, ''))
/** tells 是没认出在问、在叫停；这里是真认出了在让人动手。 */
const orders = (text: string) => {
  const plea = text.search(/帮|请|麻烦|能|可以|可否/u)
  return isCarryOn(text) || nod.test(text.trim()) || ordering(text) || /(?<![不没])(?:继续|接着)|重新|重来|重试|再[试来跑查做改弄看]/u.test(text) || (plea >= 0 && acts.test(text.slice(plea)))
}
const speaks = (message: GroupMessage) => message.from === 'claude' && (message.kind === 'say' || message.kind === 'report' || message.kind === 'summary')

/** 停在半路的那件本来就只要他说：选了只看不改，或（question）只是问一句。上一次总结以后的才算这件。 */
function talkOnly(messages: readonly GroupMessage[], stop: number, question: boolean): boolean {
  const before = messages.slice(0, stop), mine = (message: GroupMessage) => message.from === 'me' && !message.query
  const round = before.slice(before.findLastIndex(message => message.from === 'claude' && message.kind === 'summary' && !message.idle) + 1).filter(mine)
  const first = round[0] ?? before.findLast(mine)
  return !!first && (first.look === true || (question && onlyAsks(first.text))) && !round.some(message => !message.look && tells(message))
}

/**
 * 停在半路以后，Claude 哪几句只是答话，不算解决：他只问一句、只让先停着；或没认出他在让人动手，Claude 又什么都没动。
 * 真动过手再来说结果的，那句像在问也算接着做过。旧记录没记动没动过手，只看他说的是什么，有总结就算收尾。
 */
function onlyAnswers(messages: readonly GroupMessage[]): (reply: GroupMessage, stop: number) => boolean {
  const heard = new Map<GroupMessage, { told: boolean; held: boolean; orderless: number }>()
  let told = true, held = false, orderless = -1
  for (const [index, message] of messages.entries()) {
    if (message.from === 'me') {
      told = message.answer !== undefined || tells(message)
      held = !told && (held || holds(message))
      orderless = told && message.answer === undefined && !orders(message.text) ? index : -1
    } else if (speaks(message)) heard.set(message, { told, held, orderless })
  }
  return (reply, stop) => {
    const said = heard.get(reply)
    if (!said || (reply.idle === false && !said.held)) return false
    if (!said.told) return reply.kind !== 'summary' || reply.idle === true
    return reply.idle === true && said.orderless > stop && !talkOnly(messages, stop, true)
  }
}
/** 派活时间只记到秒，同一秒里派的也算之后。旧记录没有派活时间，按先后算。 */
const sentAfter = (run: GroupMessage, at: number) => run.began === undefined || run.began >= Math.floor(at / 1000) * 1000

/**
 * 出错以后又动过手，再被总指挥点停的，那次出错就过去了。只看出错的那一家：
 * Codex、Antigravity 要有出错以后才派、又被点停的活；Claude 要他又交代过，再点「都停下」。光说过一句、另一家动过手都不算。
 */
function movedOn(messages: readonly GroupMessage[], error: GroupMessage, at: number): boolean {
  const who = error.missed ?? error.from
  // 「都停下」没停成的那条，再点一次停成了就过去了。
  let told = who === 'claude' && error.text.endsWith(haltAgain)
  return messages.slice(at + 1).some(later => {
    if (later.from === 'me') { told ||= !later.query && !later.directTo && tells(later); return false }
    return later.from === who && stoppedByMe(later) && (who === 'claude' ? told : later.began !== undefined && sentAfter(later, error.at))
  })
}

/**
 * 总指挥点停以后又接着干了：他要又开过口，并且真的有人动过手——重新分了工、新派的活交回了，或 Claude 自己干过再来说结果。
 * 没有新交代就来的汇报和总结、他说「先放着」以后应的一声，都不算。被点停的那件本来就只看不改的，说出结果就是干完，不用动手。
 */
function resumed(messages: readonly GroupMessage[], stop: GroupMessage): boolean {
  const at = messages.indexOf(stop)
  // held：他让先停着，后来没再交代过；asked：没停着时又问过一句。
  let told: number | undefined, look = false, moved = false, held = false, asked = false
  for (const message of messages.slice(at + 1)) {
    if (message.from === 'me') {
      if (message.query) continue
      if (onlyAsks(message.text) && !holds(message)) { asked = !held; continue }
      told = tells(message) ? message.at : undefined
      look = message.look === true && talkOnly(messages, at, false)
      held = told === undefined
      if (held) moved = asked = false
    } else if (broken(message)) continue
    else if (speaks(message) && (told === undefined ? asked && message.idle === false : moved || look || !message.idle)) return true
    else if (told !== undefined && (message.kind === 'plan' || (message.from !== 'claude' && sentAfter(message, told)))) moved = true
  }
  return moved
}

/**
 * 还没解决的出错、停下或没派出去：同一家后来又做成了才算解决，Claude 只是答话的不算，见 onlyAnswers。
 * 真出错的排在总指挥自己点停的前面，不能因为他停了别的就看不见。
 */
function stuckOn(messages: readonly GroupMessage[]): GroupMessage | undefined {
  if (!messages.some(broken)) return undefined
  const onlyAnswer = onlyAnswers(messages)
  const left = messages.filter((message, index) => {
    if (!broken(message)) return false
    if (stoppedByMe(message) && message.from === 'claude') return !resumed(messages, message)
    return !messages.slice(index + 1).some(later => later.from === (message.missed ?? message.from) && !broken(later) && !onlyAnswer(later, index)
      // 点停的时候这一家还有别的活在跑，那件交回不算这件做成了。
      && (!stoppedByMe(message) || later.run === message.run || sentAfter(later, message.at)))
  })
  return left.findLast(message => !stoppedByMe(message) && !movedOn(messages, message, messages.indexOf(message))) ?? left.findLast(stoppedByMe) ?? left.at(-1)
}

/** 总指挥点停的那条，后来还没接着做完。 */
export function haltedOn(messages: readonly GroupMessage[]): GroupMessage | undefined {
  const stop = stuckOn(messages)
  return stop && stoppedByMe(stop) && !resumed(messages, stop) ? stop : undefined
}

/** 最近一句要求之后已经有总结，或没分过工就直接答完了。open 是整个群里还没答的拍板：答的那句可能落在另一件事里。 */
export function taskClosed(part: Pick<TaskPart, 'messages'>, open: ReadonlySet<string> = openAsks(part.messages)): boolean {
  const asked = part.messages.findLastIndex(message => message.from === 'me'), after = part.messages.slice(asked + 1)
  if (part.messages.some(message => open.has(message.id))) return false
  // 直接派出的活没有 Claude 收尾，等这句话点到的各家都交回。同一件活补发过的看最后一条，旧记录没有名单就看交回的。
  const said = part.messages[asked]
  const direct = new Map(after.filter(m => m.direct && m.direct === said?.id).map(m => [m.run ?? m.id, m]))
  if (direct.size || said?.directTo) return direct.size >= (said?.directTo?.length ?? 0) && [...direct.values()].every(m => m.kind === 'report')
  const answer = after.findLast(message => message.from === 'claude')
  const summed = answer?.kind === 'summary'
  if (summed && !answer.idle) return true
  const stop = answer && stuckOn(part.messages)
  if (stop && onlyAnswers(part.messages)(answer, part.messages.indexOf(stop))) return false
  if (summed) return true
  return !part.messages.some(message => message.kind === 'plan') && (answer?.kind === 'report' || answer?.kind === 'say')
}

/** 对他说「做完了」用这个。taskClosed 只管下一句算不算新的事：他点停以后没再交代、Claude 自己来汇报或总结的，那边算收尾，这里仍是没做完。 */
export const taskDone = (part: Pick<TaskPart, 'messages'>, open?: ReadonlySet<string>) => taskClosed(part, open) && !haltedOn(part.messages)

/**
 * 按先后归成一件一件的事。
 * - 上一件做完了、也没有等拍板的问题，总指挥再开口就先当成新的一件，只说「继续」「好的」除外；
 * - 分工写了目标就以它为准：和上一件一样是接着做，和现在这件不一样就从刚才那句话起另算一件；
 * - 交回得晚的活归到派它出去时的那件事。
 */
export function taskParts(messages: readonly GroupMessage[]): TaskPart[] {
  const parts: TaskPart[] = []
  // 人显式指定或恢复过的事不能被后来的分工整件并进别的事，避免丢掉原 id、startedAt 和 activeAt。
  const explicit = new WeakSet<TaskPart>()
  const msgIndex = new Map<GroupMessage, number>()
  // 边遍历边按 dispatch.ts 的 askOutcomes 规则维护全群拍板状态，避免每句话重扫全群。
  const open = new Set<string>(), permits = new Set<string>()
  const trackAsk = (message: GroupMessage) => {
    if (message.expired !== undefined) open.delete(message.expired)
    if (message.kind === 'ask') {
      open.delete(message.id)
      open.add(message.id)
      if (message.permit) permits.add(message.id)
    } else if (message.from === 'me' && !message.query) {
      if (message.answer !== undefined) {
        open.delete(message.answer)
      } else {
        let latest: string | undefined
        for (const id of open) {
          if (permits.has(id)) open.delete(id)
          else latest = id
        }
        if (latest !== undefined && message.task === undefined) open.delete(latest)
      }
    }
  }
  const begin = (message: GroupMessage, order: number, isExplicit: boolean) => {
    const created: TaskPart = {
      id: message.id, goal: opening(message), named: false, messages: [message],
      startedAt: message.at, activeAt: [message.at], activeOrder: [order],
    }
    if (isExplicit) explicit.add(created)
    parts.push(created)
  }
  // 接着做旧事时挪到最后，保留原 id 和 startedAt，另记切换时间与原序号供派活归属判断。
  const resume = (index: number, message: GroupMessage, order: number) => {
    const target = parts[index]!
    target.messages.push(message)
    explicit.add(target)
    if (index !== parts.length - 1) {
      parts.splice(index, 1)
      parts.push(target)
      target.activeAt.push(message.at)
      target.activeOrder.push(order)
    }
  }
  // 最近一句总指挥的话是由人指定归属的，随后的分工不能改掉归属。
  let pinned = false
  let latest: string | undefined
  for (let order = 0; order < messages.length; order++) {
    const message = messages[order]!
    msgIndex.set(message, order)
    if (message.kind === 'note' || message.kind === 'status' || message.query) {
      if (message.missed) parts.findLast(item => item.messages.some(m => m.id === message.origin))?.messages.push(message)
      trackAsk(message)
      continue
    }
    const part = parts.at(-1)
    if (message.from === 'me') {
      latest = message.id
      const owner = message.task ?? (message.answer === undefined ? message.owner : undefined)
      if (message.task === 'new' || (message.task === undefined && owner === message.id)) {
        pinned = message.task === 'new'
        begin(message, order, pinned)
        trackAsk(message)
        continue
      }
      if (owner !== undefined) {
        const index = parts.findIndex(item => item.id === owner)
        const target = parts[index]
        // 只有手打回答旧拍板才需要凭初步归属切回去，普通补充仍能由分工改判。
        if (target && (message.task !== undefined || (target !== part && target.messages.some(m => open.has(m.id) && !permits.has(m.id))))) {
          resume(index, message, order)
          pinned = true
          trackAsk(message)
          continue
        }
      }
      if (message.answer !== undefined) {
        const index = parts.findLastIndex(item => item.messages.some(item => item.id === message.answer && item.kind === 'ask'))
        if (index >= 0) {
          resume(index, message, order)
          pinned = true
          trackAsk(message)
          continue
        }
      }
      pinned = false
      if (!part || (owner !== part.id && taskClosed(part, open) && (message.files?.length || !isCarryOn(message.text)))) {
        begin(message, order, false)
      } else {
        part.messages.push(message)
      }
      trackAsk(message)
      continue
    }
    if (!part) {
      trackAsk(message)
      continue
    }
    const origin = message.origin ?? message.direct
    if (origin !== undefined && (message.kind !== 'plan' || origin !== latest)) {
      const target = parts.findLast(item => item.messages.some(m => m.id === origin))
      if (target) {
        target.messages.push(message)
        if (message.kind === 'plan' && message.goal && !target.named) { target.goal = message.goal; target.named = true }
      }
      trackAsk(message)
      continue
    }
    if (message.began !== undefined) {
      (partOf(parts, message.began) ?? part).messages.push(message)
      trackAsk(message)
      continue
    }
    part.messages.push(message)
    trackAsk(message)
    if (message.kind !== 'plan' || !message.goal) continue
    if (pinned) {
      if (!part.named) { part.goal = message.goal; part.named = true }
      continue
    }
    const prior = parts.at(-2)
    if (part.named && same(part.goal, message.goal)) continue
    if (!part.named && !explicit.has(part) && prior?.named && same(prior.goal, message.goal)) {
      prior.messages.push(...part.messages)
      parts.pop()
      continue
    }
    const from = part.messages.findLastIndex(item => item.from === 'me')
    if (part.named && from > 0) {
      const moved = part.messages.splice(from)
      // 这句话之前派出去、之后才交回的，还是原来那件事的。
      const late = (item: GroupMessage) => {
        const source = item.origin ?? item.direct
        return source !== undefined ? source !== moved[0]!.id : item.began !== undefined && item.began < moved[0]!.at
      }
      part.messages.push(...moved.filter(late))
      const first = moved[0]!
      parts.push({
        id: first.id, goal: message.goal, named: true, messages: moved.filter(item => !late(item)),
        startedAt: first.at, activeAt: [first.at], activeOrder: [msgIndex.get(first) ?? order],
      })
    } else { part.goal = message.goal; part.named = true }
  }
  return parts
}

/** 派活记录落在哪件事里：派出去时正在做的那件。同毫秒按消息原来的先后决定，不按最终数组顺序。 */
export const partOf = <T extends PartSpan>(parts: readonly T[], at: number, order = Infinity): T | undefined => {
  let picked: T | undefined
  let bestTime = -Infinity
  let bestOrder = -Infinity
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]!
    const times = part.activeAt ?? [part.startedAt]
    const orders = part.activeOrder
    for (let i = 0; i < times.length; i++) {
      const time = times[i]!
      // 只传了 startedAt 或 activeAt 的旧调用方按数组顺序兜底。
      const seq = orders?.[i] ?? p
      if (time > at || (time === at && seq > order)) continue
      if (time > bestTime || (time === bestTime && seq >= bestOrder)) {
        bestTime = time
        bestOrder = seq
        picked = part
      }
    }
  }
  return picked
}

/** 状态、进度和提醒不参与开事和切换，归拢时才补上它们。 */
export function taskOwners(messages: readonly GroupMessage[], parts: readonly TaskPart[], runs: readonly Pick<DispatchRun, 'id' | 'startedAt'>[], origins: Readonly<Record<string, string>> = {}) {
  const owners: Record<string, string> = Object.create(null)
  for (const part of parts) for (const message of part.messages) owners[message.id] = part.id
  for (const [index, message] of messages.entries()) {
    if (message.quota !== undefined || message.over?.startsWith('day:')) continue
    if (!owners[message.id]) {
      const target = message.over?.startsWith('task:') ? message.over.slice(5) : message.owner ?? message.task ?? message.accept
      const source = message.origin ?? message.direct ?? message.expired
      const id = target ? owners[target] : source ? owners[source] : partOf(parts, message.at, index)?.id
      if (id) owners[message.id] = id
    }
    if (message.run && owners[message.id]) owners[message.run] = owners[message.id]!
  }
  for (const run of runs) {
    const origin = run.id.startsWith('direct:') ? run.id.split(':')[1] : origins[run.id]
    const id = origin ? owners[origin] : owners[run.id] ?? partOf(parts, run.startedAt)?.id
    if (id) owners[run.id] = id
  }
  return owners
}

/** 最近几件事，新的在前。runs 是群里自己派出去的活，speaking 表示 Claude 正在说话或动手。 */
export function groupTasks(messages: readonly GroupMessage[], runs: readonly (Pick<DispatchRun, 'agent' | 'state' | 'startedAt'> & { id?: string })[], speaking: boolean | string, limit = 20, owners?: Record<string, string>): GroupTask[] {
  const parts = taskParts(messages), open = openAsks(messages)
  return (limit <= 0 ? [] : parts.slice(-limit)).map((part): GroupTask => {
    const current = typeof speaking === 'string' ? part.id === speaking : part === parts.at(-1)
    const active = runs.filter(run => run.state === 'running' && (owners && run.id ? owners[run.id] === part.id : partOf(parts, run.startedAt) === part))
    const closed = taskDone(part, open), planned = part.messages.findLastIndex(message => message.kind === 'plan' && message.tasks)
    /** 上一轮分工派的活，晚交回也不算这一轮做完。 */
    const thisRound = (began: number | undefined) => began === undefined || began + PLAN_SLACK_MS >= part.messages[planned]!.at
    // 他点了「都停下」还没接着干，Claude 后来说的话不算它那一份做完了。
    const halted = haltedOn(part.messages)?.from === 'claude'
    const steps = (part.messages[planned]?.tasks ?? []).map((task): GroupTaskStep => {
      const last = part.messages.slice(planned + 1).findLast(message => message.from === task.from && message.kind !== 'say' && message.kind !== 'ask' && message.kind !== 'status' && thisRound(message.began))
      const state = (task.from === 'claude' ? current && speaking : active.some(run => run.agent === task.from && thisRound(run.startedAt))) ? 'running'
        : (halted && task.from === 'claude') || (last && stoppedByMe(last)) ? 'stopped' : last?.kind === 'failed' || last?.kind === 'stopped' ? 'failed' : last || closed ? 'done' : 'waiting'
      return { ...task, state }
    })
    const ask = part.messages.findLast(message => open.has(message.id))
    // 整件事已经做完，就不算还卡着。
    const failed = closed ? undefined : stuckOn(part.messages)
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
      state: ask ? 'waiting' : active.length || (current && speaking) ? 'running' : closed ? 'done' : failed ? stoppedByMe(failed) ? 'stopped' : 'blocked' : 'idle',
      ...((me.length > 1 || !same(latest.text, part.goal)) && { latest: { text: latest.text || opening(latest), at: latest.at } }),
      ...(stuck && { blocked: { text: stuck.text, message: stuck.id } }), ...(summary && { summary }),
    }
  }).reverse()
}
