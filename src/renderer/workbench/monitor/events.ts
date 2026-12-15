import { normalizedCodexCommand } from './parse.ts'
import type { MonitorSession, MonitorStep } from './model.ts'

const descriptions: Readonly<Record<string, string>> = {
  grep: '搜索文件内容', rg: '搜索文件内容',
  ls: '列出文件', find: '查找文件', test: '检查条件', sleep: '等待', osascript: '运行 AppleScript',
  pytest: '运行测试', vitest: '运行测试', jest: '运行测试', cd: '切换目录', for: '循环处理',
}

export function commandDescription(raw: string) {
  const script = normalizedCodexCommand(raw).replace(/^(?:(?:env|command)\s+|[A-Za-z_]\w*=\S+\s+)*/u, '')
  const match = /^(?:"([^"]+)"|'([^']+)'|([^\s;|&()]+))/u.exec(script)
  const bin = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').split('/').at(-1) ?? ''
  const invocation = bin + script.slice(match?.[0].length ?? 0)
  if (/^(?:npm|pnpm|yarn|bun|cargo|go|make)\s+(?:(?:run|exec)\s+)?(?:test|vitest|jest)\b/u.test(invocation) ||
      /^node\s+--test\b/u.test(invocation) || /^python[\d.]*\s+-m\s+(?:unittest|pytest)\b/u.test(invocation)) return '运行测试'
  if (bin === 'rg' && /^\S+\s+--files(?:\s|$)/u.test(invocation)) return '列出文件'
  if (bin === 'top') return '查看资源占用'
  if (bin === 'ps') return /cpu|mem|rss|vsz|%cpu|\baux\b/iu.test(invocation) ? '查看资源占用' : '查看运行中的程序'
  if (['cat', 'head', 'tail', 'bat', 'sed', 'less', 'more'].includes(bin)) {
    const args = (script.slice(match?.[0].length ?? 0).match(/(?:'[^']*'|"[^"]*"|[^\s|;&<>]+)|[|;&<>]/gu) ?? [])
    let skip = false
    let sedExpression = bin === 'sed'
    for (const token of args) {
      if (/^[|;&<>]$/u.test(token)) break
      if (skip) { skip = false; continue }
      if (/^-(?:n|c)$/u.test(token) && bin !== 'sed') { skip = true; continue }
      if (token.startsWith('-')) continue
      if (sedExpression) { sedExpression = false; continue }
      const name = token.replace(/^['"]|['"]$/gu, '').split('/').at(-1)
      if (name && !/[$`*?]/u.test(name)) return '查看 ' + name
      break
    }
    return '查看文件'
  }
  return Object.hasOwn(descriptions, bin) ? descriptions[bin]! : /^[\p{L}\p{N}_.+-]+$/u.test(bin) ? '运行 ' + bin : '运行命令'
}

export function stepCommand(step: MonitorStep) {
  if (step.command) return step.command
  if (step.action === 'command' && !['执行工具', '会话错误', '会话超时', '额度不足', '需要登录'].includes(step.label)) return step.label
}

export type RecordedEvent = { session: MonitorSession; step: MonitorStep }
type EventGroup = { key: string; records: [RecordedEvent, ...RecordedEvent[]] }

/** Collapse repeated activity per session and action before limiting visible groups. Failures and their recovery stay distinct. */
export function groupRecentEvents(events: readonly RecordedEvent[], limit = 24): EventGroup[] {
  const groups: EventGroup[] = []
  // Position of each group's newest record in time order, with log order breaking ties.
  const newest = new Map<EventGroup, number>()
  let position = 0
  const active = new Map<string, EventGroup>()
  const failed = new Set<string>()
  const lastBoundary = new Map<string, string>()
  for (const item of [...events].sort((a, b) => a.step.at - b.step.at)) {
    const { session, step } = item
    const id = JSON.stringify([session.id, step.action, step.command ?? step.label])
    const failure = step.status === 'error'
    const recovery = step.status === 'done' && failed.delete(id)
    if (failure || recovery) {
      if (failure) failed.add(id)
      active.delete(id)
      lastBoundary.set(id, step.id)
      const single: EventGroup = { key: JSON.stringify([session.id, step.id]), records: [item] }
      groups.push(single)
      newest.set(single, position += 1)
      continue
    }
    const group = active.get(id)
    if (group) {
      group.records.push(item)
      newest.set(group, position += 1)
    } else {
      const next: EventGroup = { key: JSON.stringify([id, lastBoundary.get(id), 'repeat']), records: [item] }
      active.set(id, next)
      groups.push(next)
      newest.set(next, position += 1)
    }
  }
  for (const group of groups) group.records.reverse()
  // Steps recorded in the same millisecond list the one logged later first.
  return groups.sort((a, b) => b.records[0].step.at - a.records[0].step.at || newest.get(b)! - newest.get(a)!).slice(0, limit)
}
