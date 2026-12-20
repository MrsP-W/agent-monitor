import { openAsks, type GroupMessage } from '../shared/dispatch.ts'
import { groupTasks, taskClosed, taskParts } from '../shared/group-tasks.ts'
import { firstSentence } from '../renderer/workbench/monitor/dispatch-view.ts'

const length = (text: string) => Array.from(text).length
const clip = (text: string, room: number) => length(text) <= room ? text : Array.from(text).slice(0, room - 1).join('') + '…'

/** 按重要程度和新旧分配篇幅，最后按交接顺序排回去。 */
export function handoff(history: readonly GroupMessage[], { historyPath, dir }: { historyPath?: string; dir: string }): string {
  const permits = new Set(history.filter(m => m.permit).map(m => m.id))
  const messages = history.filter(m => !m.permit && !(m.answer && permits.has(m.answer)))
  const intro = !historyPath ? '以前同意过的事不等于这次也同意。' : '这是同一个群，换了一段新对话。以前同意过的事不等于这次也同意，要拍板的动作照样先问。是接着做上一件时，【分工】的目标照抄上一件的目标。'
  const end = !historyPath ? '' : '完整群记录在 ' + historyPath + '，只有要查细节时才读。'
  const lines: { text: string; priority: number; order: number }[] = []
  const add = (priority: number, text: string) => lines.push({ text, priority, order: lines.length })
  add(3, '项目目录：' + dir)
  const notes = messages.filter(m => m.kind === 'note').slice(-12)
  if (notes.length) {
    add(8, '总指挥定过的要求（后面的为准）：')
    for (const note of notes) add(7, note.text)
  }
  const open = new Map<string, GroupMessage>(), decisions: string[] = []
  for (const m of messages) {
    if (m.kind === 'ask') open.set(m.id, m)
    if (m.from !== 'me' || m.query) continue
    const question = m.answer === undefined ? [...open.values()].at(-1) : open.get(m.answer)
    if (question) {
      decisions.push('拍板：' + firstSentence(question.text) + ' → ' + (m.text || m.files?.map(f => f.name).join('、')))
      open.delete(question.id)
    }
  }
  for (const text of decisions.slice(-8)) add(2, text)
  const parts = taskParts(messages), waiting = openAsks(messages), closed = (part: (typeof parts)[number]) => taskClosed(part, waiting)
  for (const part of parts.filter(closed).slice(-3)) {
    const summary = part.messages.findLast(m => m.from === 'claude' && ['summary', 'report', 'say'].includes(m.kind))
    if (summary) add(1, '已做完：' + part.goal + '：' + firstSentence(summary.text))
  }
  const current = parts.at(-1)
  if (current) {
    add(10, (closed(current) ? '刚做完' : '现在') + '这件事的目标：' + current.goal)
    const me = current.messages.filter(m => m.from === 'me')
    for (const m of me) {
      const latest = m === me.at(-1)
      const text = m.text || m.files?.map(f => f.name).join('、') || ''
      add(latest ? 9 : 5, (m.look ? '总指挥（只看不改）：' : '总指挥：') + (latest ? clip(text, 1500) : text))
    }
    const plan = current.messages.findLast(m => m.kind === 'plan')
    if (plan) add(4, '分工：' + [plan.text, ...plan.tasks?.map(t => t.from + '：' + t.text) ?? []].join(' '))
    for (const m of current.messages) {
      if (['report', 'summary', 'failed', 'stopped'].includes(m.kind) || (m.from === 'claude' && m.kind === 'say')) add(3, m.from + '：' + m.text)
    }
    const blocked = groupTasks(messages, [], false, 1)[0]?.blocked
    if (blocked) add(6, '卡在：' + blocked.text)
    for (const m of current.messages) for (const r of m.results ?? []) add(4, '成果：' + r.name + ' | ' + r.target)
  }
  const footer = clip(end, 3000 - length(intro) - 1)
  let room = 3000 - length(intro) - length(footer) - 1
  const kept = []
  for (const line of lines.sort((a, b) => b.priority - a.priority || b.order - a.order)) {
    if (room <= 1) break
    if (length(line.text) >= room && line.priority < 7) continue
    line.text = clip(line.text, room - 1)
    kept.push(line)
    room -= length(line.text) + 1
  }
  return [intro, ...kept.sort((a, b) => a.order - b.order).map(line => line.text), footer].filter(Boolean).join('\n')
}
