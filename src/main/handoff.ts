import { askOutcomes, type GroupMessage } from '../shared/dispatch.ts'
import { groupTasks, taskDone, taskParts } from '../shared/group-tasks.ts'
import { openingSentence } from '../shared/sentence.ts'
import { firstSentence } from '../renderer/workbench/monitor/dispatch-view.ts'

const MAX_LENGTH = 3000
const ME_MIN = 80
const MORE = '…（后面略，原文见群记录）'

const length = (text: string) => Array.from(text).length
const clip = (text: string, room: number, suffix = '…') => {
  if (length(text) <= room) return text
  if (room <= 0) return ''
  const keep = room - length(suffix)
  if (keep <= 0) return Array.from(text).slice(0, Math.max(0, room - 1)).join('') + '…'
  return Array.from(text).slice(0, keep).join('') + suffix
}

/** 照原文取第一句（到首个换行或句末问号/句号），不删改原字符，太长截到上限。 */
function rawFirstSentence(text: string, limit = 200): string {
  const line = text.split(/\r?\n|\r/u).find(part => part.trim())?.trim() ?? ''
  return clip(openingSentence(line, /[。！？?!]/gu), limit)
}

/** 按重要程度和新旧分配篇幅，最后按交接顺序排回去。 */
export function handoff(history: readonly GroupMessage[], { historyPath, dir, task }: { historyPath?: string; dir: string; task?: string }): string {
  const permits = new Set(history.filter(m => m.permit).map(m => m.id))
  const messages = history.filter(m => !m.permit && !(m.answer && permits.has(m.answer)))
  const intro = !historyPath ? '以前同意过的事不等于这次也同意。' : '这是同一个群，换了一段新对话。以前同意过的事不等于这次也同意，要拍板的动作照样先问。是接着做上一件时，【分工】的目标照抄上一件的目标。'
  const end = !historyPath ? '' : '完整群记录在 ' + historyPath + '，只有要查细节时才读。'
  interface Line {
    text: string
    priority: number
    order: number
    me?: true
    reserve?: number
  }
  const lines: Line[] = []
  const add = (priority: number, text: string, me?: true) => lines.push(me ? { text, priority, order: lines.length, me } : { text, priority, order: lines.length })
  add(3, '项目目录：' + dir)
  const notes = messages.filter(m => m.kind === 'note').slice(-12)
  if (notes.length) {
    add(8, '总指挥定过的要求（后面的为准）：')
    for (const note of notes) add(7, note.text)
  }
  const parts = taskParts(messages)
  const { open: waiting, replies } = askOutcomes(messages)
  const closed = (part: (typeof parts)[number]) => taskDone(part, waiting)
  const current = task === 'new' ? undefined : (task !== undefined ? parts.find(part => part.id === task) : undefined) ?? parts.at(-1)
  const currentIds = new Set(current?.messages.map(m => m.id))
  const taskById = new Map(groupTasks(messages, [], false, parts.length).map(item => [item.id, item]))
  const asks = new Map(messages.filter(m => m.kind === 'ask').map(m => [m.id, m]))
  const decisions: { text: string; inCurrent: boolean }[] = []
  for (const [id, reply] of replies) {
    const question = asks.get(id)
    if (!question) continue
    decisions.push({
      text: '拍板：' + rawFirstSentence(question.text) + ' → ' + (reply.text || reply.files?.map(f => f.name).join('、')),
      inCurrent: currentIds.has(reply.id),
    })
  }
  const recentDecisions = decisions.slice(-8)
  const latestDecision = recentDecisions.findLast(decision => decision.inCurrent)
  // 当前这件事里最新一条拍板提到优先级 8，避免被前面总指挥的长话挤掉；其余拍板保持优先级 2。
  for (const decision of recentDecisions) add(decision === latestDecision ? 8 : 2, decision.text)
  for (const part of parts.filter(closed).slice(-3)) {
    const summary = part.messages.findLast(m => m.from === 'claude' && ['summary', 'report', 'say'].includes(m.kind))
    if (summary) add(1, '已做完：' + part.goal + '：' + firstSentence(summary.text))
  }
  // 群里可能同时推进几件事，交接时把没展开的其他未完事也列出来，避免换新对话后漏掉。
  const otherOpen = parts.filter(part => part !== current && !closed(part))
  if (otherOpen.length) {
    add(11, current ? '其他还没做完的事：' : '还没做完的事：')
    for (const part of otherOpen) {
      const { state, blocked } = taskById.get(part.id) ?? {}
      add(11, '- ' + part.goal + (state === 'stopped' ? '（总指挥自己点了停下，不是出错，没做完，已经改的文件留着）' : blocked ? '（卡在：' + rawFirstSentence(blocked.text, 80) + '）' : ''))
    }
  }
  if (current) {
    add(10, (closed(current) ? '刚做完' : '现在') + '这件事的目标：' + current.goal)
    const me = current.messages.filter(m => m.from === 'me')
    for (const m of me) {
      const latest = m === me.at(-1)
      const text = m.text || m.files?.map(f => f.name).join('、') || ''
      add(latest ? 9 : 5, (m.look ? '总指挥（只看不改）：' : '总指挥：') + text, true)
    }
    const plan = current.messages.findLast(m => m.kind === 'plan')
    if (plan) add(4, '分工：' + [plan.text, ...plan.tasks?.map(t => t.from + '：' + t.text) ?? []].join(' '))
    for (const m of current.messages) {
      if (['report', 'summary', 'failed', 'stopped'].includes(m.kind) || (m.from === 'claude' && m.kind === 'say')) add(3, m.from + '：' + m.text)
    }
    const { state, blocked } = taskById.get(current.id) ?? {}
    if (state === 'stopped') add(6, '总指挥自己点了停下，不是出错，没做完，已经改的文件留着：' + blocked!.text)
    else if (blocked) add(6, '卡在：' + blocked.text)
    for (const m of current.messages) for (const r of m.results ?? []) add(4, '成果：' + r.name + ' | ' + r.target)
  }
  const footer = clip(end, MAX_LENGTH - length(intro) - 1)
  let room = MAX_LENGTH - length(intro) - length(footer) - 1
  // 为当前这件事里总指挥说的每一句预留保底开头空间，避免被长句或低优先级内容整句挤掉。
  const meLines = lines.filter(line => line.me)
  const target = lines.find(line => line.priority === 10)
  const targetBudget = target ? Math.min(length(target.text) + 1, 200) : 0
  // 其他未完事也要留得下目标，长话和背景只能分剩下的篇幅。
  const others = lines.filter(line => line.priority === 11)
  const cap = Math.floor((room - targetBudget - (meLines.length ? ME_MIN + 1 : 0)) / Math.max(1, others.length)) - 1
  for (const line of others) line.text = clip(line.text, cap)
  const meBudget = Math.max(0, room - targetBudget - others.reduce((sum, line) => sum + length(line.text) + 1, 0))
  let reserved = 0
  if (meLines.length && meBudget > 0) {
    const ideal = meLines.reduce((sum, line) => sum + Math.min(length(line.text), ME_MIN) + 1, 0)
    const cap = ideal <= meBudget ? ME_MIN : Math.floor(meBudget / meLines.length) - 1
    if (cap >= 1) {
      for (const line of meLines) {
        line.reserve = Math.min(length(line.text), cap) + 1
        reserved += line.reserve
      }
    }
  }
  const kept: Line[] = []
  for (const line of lines.sort((a, b) => b.priority - a.priority || b.order - a.order)) {
    if (line.reserve) reserved -= line.reserve
    const avail = room - reserved
    if (avail <= 1) continue
    if (line.me) {
      line.text = clip(line.text, avail - 1, MORE)
    } else {
      if (length(line.text) >= avail && line.priority < 7) continue
      line.text = clip(line.text, avail - 1)
    }
    kept.push(line)
    room -= length(line.text) + 1
  }
  return [intro, ...kept.sort((a, b) => a.order - b.order).map(line => line.text), footer].filter(Boolean).join('\n')
}
