import type { ExplainAction, ExplainActivity, ExplainQuestion, ExplainRequest } from './ipc.ts'
import { redactExplainText } from './explain-sensitive.ts'

const labels: Record<ExplainAction, string> = { read: '读取文件', edit: '修改文件', write: '写入文件', command: '运行命令', other: '调用工具' }
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const action = (v: unknown): v is ExplainAction => typeof v === 'string' && Object.hasOwn(labels, v)
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function optionText({label, description}: ExplainQuestion['options'][number]) {
  return description ? label + '：' + description : label
}

function cardText(questions: ExplainQuestion[], questionLimit?: number) {
  return questions.map(({question, options}) => {
    const mode = options.length ? (options.some(o => o.multi) ? '（多选）' : '（单选）') : ''
    return [question.slice(0, questionLimit) + mode, ...options.map(o => '- ' + optionText(o))].join('\n')
  }).join('\n\n')
}

function activity(source: Record<string, unknown>): ExplainActivity | undefined {
  const {sequence, idleMinutes, failureCount, lastFailed, consecutiveFailures, sameTypeRetry} = source
  if (!Array.isArray(sequence) || sequence.length > 12 || !count(idleMinutes) || !count(failureCount) ||
    failureCount > sequence.length || typeof lastFailed !== 'boolean' || typeof consecutiveFailures !== 'boolean' || typeof sameTypeRetry !== 'boolean') return
  // 展开稀疏数组再检查，空位也不能作为动作。
  const actions: unknown[] = [...sequence]
  if (!actions.every(action)) return
  if ((lastFailed && !failureCount) || (consecutiveFailures && (!lastFailed || failureCount < 2)) ||
    (sameTypeRetry && (!failureCount || actions.length < 2 || actions.at(-1) !== actions.at(-2)))) return
  return {sequence: actions, idleMinutes, failureCount, lastFailed, consecutiveFailures, sameTypeRetry}
}

export function readExplainRequest(value: unknown): {request: ExplainRequest; raw: string[]} | undefined {
  if (!object(value) || !object(value.parts) || typeof value.cwd !== 'string' || value.cwd.length > 200_000) return
  const {kind, cwd, parts} = value
  const raw = [cwd]
  if (kind === 'activity') {
    const summary = activity(parts)
    if (summary) return { request: { kind, cwd, parts: summary }, raw }
    return
  }
  if (kind !== 'card' || !Array.isArray(parts.questions) || !parts.questions.length) return
  let size = cwd.length
  const accept = (text: unknown): text is string => {
    if (typeof text !== 'string' || text.length > 200_000) return false
    size += 1 + text.length
    if (size > 400_000) return false
    raw.push(text)
    return true
  }
  const questions: ExplainQuestion[] = []
  for (const item of parts.questions) {
    if (!object(item) || !accept(item.question) || !item.question.trim() || !Array.isArray(item.options)) return
    const options: ExplainQuestion['options'] = []
    for (const option of item.options) {
      if (!object(option) || !accept(option.label) || (option.description !== undefined && !accept(option.description)) ||
        (option.multi !== undefined && typeof option.multi !== 'boolean')) return
      const choice = {label: option.label, ...(option.description && {description: option.description}), ...(option.multi !== undefined && {multi: option.multi})}
      options.push(choice)
      if (choice.description) raw.push(optionText(choice))
    }
    questions.push({question: item.question, options})
  }
  raw.push(cardText(questions))
  return {request: {kind, cwd, parts: {questions}}, raw}
}

function activityText({sequence, failureCount, idleMinutes, lastFailed, consecutiveFailures, sameTypeRetry}: ExplainActivity) {
  const counts = new Map<ExplainAction, number>()
  for (const action of sequence) counts.set(action, (counts.get(action) ?? 0) + 1)
  const totals = [...counts].map(([action, n]) => labels[action] + '×' + n)
  totals.push('失败×' + failureCount)
  return [
    '动作统计：' + totals.join('、'), '最近动作（由早到晚）：' + (sequence.map(a => labels[a]).join(' → ') || '无'),
    '距最后一次动静 ' + idleMinutes + ' 分钟', '最后一步失败：' + (!sequence.length ? '无步骤' : lastFailed ? '是' : '否'),
    '连续失败：' + (consecutiveFailures ? '是' : '否'), '连续同类重试迹象：' + (sameTypeRetry ? '是' : '否'),
  ].join('\n')
}

export function explainInput(request: ExplainRequest) {
  let text: string, version: string
  if (request.kind === 'activity') {
    text = version = activityText(request.parts)
  } else {
    const questions = request.parts.questions.map(({question, options}) => ({
      question: redactExplainText(question),
      options: options.map(o => ({ label: redactExplainText(o.label), description: redactExplainText(o.description ?? ''), multi: o.multi === true })),
    }))
    version = JSON.stringify(questions)
    text = cardText(questions, 2400).slice(0, 6000).toWellFormed()
  }
  return {input: '<片段>\n' + JSON.stringify(text).replaceAll('<', '\\u003c') + '\n</片段>', version}
}
