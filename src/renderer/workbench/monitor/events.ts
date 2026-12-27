import { normalizedCodexCommand } from './parse.ts'
import type { MonitorSession, MonitorStep } from './model.ts'

const descriptions: Readonly<Record<string, string>> = {
  grep: '搜索文件内容', rg: '搜索文件内容',
  ls: '列出文件', find: '查找文件', test: '检查条件', sleep: '等待', osascript: '运行 AppleScript',
  pytest: '运行测试', vitest: '运行测试', jest: '运行测试', cd: '切换目录', for: '循环处理',
  tsc: '检查类型', eslint: '检查代码规范', curl: '访问网址', wget: '下载文件', mkdir: '新建文件夹', cp: '复制文件', mv: '移动文件', rm: '删除文件',
  kill: '结束进程', pkill: '结束进程', gh: '查看 GitHub', ssh: '连接服务器', sqlite3: '查询数据库', wc: '统计行数', diff: '比较文件', echo: '输出文字', printf: '输出文字',
}
const gitDescriptions: Readonly<Record<string, string>> = {
  status: '查看改动状态', diff: '查看改动', log: '查看提交记录', show: '查看提交', add: '暂存改动', commit: '提交改动', push: '推送代码', pull: '拉取代码', 'fetch': '拉取代码',
  merge: '合并代码', rebase: '合并代码', checkout: '切换分支', switch: '切换分支', branch: '查看分支', worktree: '整理工作树',
}

/**
 * 真正干活之前的准备：进目录、建目录、设变量、先打一行字、等几秒、计时和限时、空行和注释。跳过它们，说后面那条在做什么。
 * 每个字符只有一种读法：同一段能按两种方式匹配时，遇到对不上的命令会成倍地重试，界面就卡住了。
 */
const PREPARATION = /^(?:#[^\n]*(?:\n|$)|(?:cd|pushd|mkdir|export|source|\.|set|unset|echo|printf|sleep)(?:[^\S\n]+(?:"[^"]*"|'[^']*'|[^\s;&|'"]+))+[^\S\n]*(?:&&|;|\n)|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\([^()]*\)|[^\s;&|'"()])*(?:[^\S\n]*(?:&&|;|\n)|[^\S\n]+)|(?:env|command|exec|time|nohup|sudo|npx|timeout\s+\S+)\s+|\s+)/u

export function commandDescription(raw: string) {
  // 说明只看开头，整段脚本再长也只读这么多。
  let script = normalizedCodexCommand(raw).trim().slice(0, 4000)
  for (let rest = script.replace(PREPARATION, ''); rest !== script && rest !== ''; rest = script.replace(PREPARATION, '')) script = rest
  // 整条命令只是设一个变量：不写出变量的值，里面可能有密钥。
  if (/^[A-Za-z_]\w*=/u.test(script)) return '设置变量'
  const match = /^(?:"([^"]+)"|'([^']+)'|([^\s;|&()]+))/u.exec(script)
  const bin = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').split('/').at(-1) ?? ''
  const invocation = bin + script.slice(match?.[0].length ?? 0)
  if (/^(?:npm|pnpm|yarn|bun|cargo|go|make)\s+(?:(?:run|exec)\s+)?(?:test|vitest|jest)\b/u.test(invocation) ||
      /^node\s+--test\b/u.test(invocation) || /^python[\d.]*\s+-m\s+(?:unittest|pytest)\b/u.test(invocation)) return '运行测试'
  if (bin === 'rg' && /^\S+\s+--files(?:\s|$)/u.test(invocation)) return '列出文件'
  // 循环、判断、现写的函数，一句话说不清里面做了什么。
  if (/^(?:if|while|until|case|function)\b|^[\w-]+\s*\(\)/u.test(invocation)) return '运行一段脚本'
  // 跑脚本文件的写文件名，跑一段现写代码的只说是脚本。
  if (/^(?:bash|sh|zsh|node|tsx|deno|ruby|perl|python[\d.]*)$/u.test(bin)) {
    const file = /^\S+(?:\s+-(?![ce]\b|\s)\S+)*\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&<>()-][^\s;|&<>()]*))/u.exec(invocation)
    const name = (file?.[1] ?? file?.[2] ?? file?.[3] ?? '').split('/').at(-1)
    return name ? '运行 ' + name : '运行一段脚本'
  }
  if (bin === 'sed' && /^sed\s+(?:-\S+\s+)*-i/u.test(invocation)) return '修改文件'
  if (bin === 'git') {
    const verb = /^git(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-\S+))*\s+([a-z-]+)/u.exec(invocation)?.[1] ?? ''
    return Object.hasOwn(gitDescriptions, verb) ? gitDescriptions[verb]! : '运行 git'
  }
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:(?:run|exec)\s+)?(?:typecheck|tsc)\b/u.test(invocation)) return '检查类型'
  if (/^(?:npm|pnpm|yarn|bun|cargo|go|make)\s+(?:run\s+)?build\b/u.test(invocation)) return '打包'
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:install|add|ci|i)\b/u.test(invocation)) return '安装依赖'
  const task = /^(?:npm|pnpm|yarn|bun)\s+(?:(?:run|exec)\s+)?([\w@][\w@:./-]*)/u.exec(invocation)?.[1]
  if (task) return /^(?:dev|start|serve|preview)$/u.test(task) ? '启动服务' : '运行 ' + task.split('/').at(-1)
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

/** 近期活动按多久算。每个会话只留最近 80 步，窗口再长，忙的会话前半段就缺了。 */
export const RECENT_MS = 30 * 60_000

/** 近期活动图的格数，每格半分钟。 */
const ACTIVITY_SLOTS = 60
/** 每格多长。 */
export const ACTIVITY_SLOT_MS = RECENT_MS / ACTIVITY_SLOTS

/** 近期统计与活动图共用的时间下界：精确回看最近 30 分钟（不含下界本身，含 now）。 */
export function recentWindowStart(now: number): number {
  return now - RECENT_MS
}

/** 这一步是否有可靠时间且落在近期活动统计窗口内（事件栏与活动图共用同一判断）。 */
export function isRecentRecordedStep(step: MonitorStep, now: number): boolean {
  return step.at > 0 && Number.isFinite(step.at) && step.atRecorded !== false && step.at > recentWindowStart(now) && step.at <= now
}

/** 近期每半分钟各家做了几步、出错几次，从早到晚。格子对齐到整半分钟，时间往前走时整排左移，不会每次重算都变样。 */
export function activitySlots(order: readonly MonitorSession['agent'][], now: number) {
  const size = ACTIVITY_SLOT_MS, from = (Math.floor(now / size) + 1) * size - RECENT_MS
  return Array.from({ length: ACTIVITY_SLOTS }, (_, n) => ({ at: from + n * size, counts: order.map(() => 0), errors: 0 }))
}

/** 导致会话停下的那次错误步骤编号：只算进「出错停下」，不再重复计入「过程中报错」。 */
export function terminalErrorStepIds(session: MonitorSession): ReadonlySet<string> {
  const ids = new Set<string>()
  const issues = session.attentions ?? (session.attention ? [session.attention] : [])
  for (const issue of issues) {
    if (issue.kind !== 'error') continue
    if (issue.stepId) ids.add(issue.stepId)
    if (issue.step?.id) ids.add(issue.step.id)
  }
  return ids
}

/** 这一步是否属于过程中遇到的小错（排除导致会话停下的终止错误，即使会话后续重新开工也不再算入）。 */
export function isProcessErrorStep(session: MonitorSession, step: MonitorStep, terminalIds = terminalErrorStepIds(session)): boolean {
  if (step.status !== 'error') return false
  if (step.terminalError) return false
  if (terminalIds.has(step.id)) return false
  const issues = session.attentions ?? (session.attention ? [session.attention] : [])
  if (issues.some(issue => issue.kind === 'error' && !issue.stepId && !issue.step && issue.at > 0 && step.at === issue.at)) return false
  return true
}

/** 近一段时间里的步数、改过几个文件、过程中报错几次（不含导致停下的终止错误；与活动图共用时间窗口和有效时间判断）。 */
export function recentTotals(events: readonly RecordedEvent[], now: number, files = new Set<string>()) {
  let steps = 0, errors = 0
  const terminals = new Map<MonitorSession, ReadonlySet<string>>()
  for (const { session, step } of events) {
    if (!isRecentRecordedStep(step, now)) continue
    steps++
    if (step.status === 'error') {
      let ids = terminals.get(session)
      if (!ids) terminals.set(session, ids = terminalErrorStepIds(session))
      if (isProcessErrorStep(session, step, ids)) errors++
    }
    // 主会话和它开的子代理常改同一个文件，只算一个。有的日志写相对路径，按会话的目录补全再比。
    if ((step.action === 'edit' || step.action === 'write') && !step.labelIsPlaceholder) files.add(/^[/~]/u.test(step.label) ? step.label : session.cwd + '/' + step.label)
  }
  return { steps, files: files.size, errors }
}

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
