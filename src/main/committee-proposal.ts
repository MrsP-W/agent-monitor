import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { agentNames, modelText, botModels, projectRole, committeeAgents as agents, maxBots, nameProblem, steadyDays, type Bot, type BotKind, type CommitteeAgent, type CommitteeQuestion, type CommitteeView, type Proposal, type Trial } from '../shared/committee.ts'
import { botKinds, posts } from '../shared/room-posts.ts'
import type { RolesSnapshot } from '../shared/dispatch.ts'
import { roleDefaults } from './roles.ts'

// 最近十个工作树各有 4–10 件活，断续做完要 0.5–1.4 天。按每天五件估算，另留一天验收和六成余量；等待的日子是定好的，不加余量。
const perDay = 5, acceptance = 1

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function object(value: unknown, key: string) {
  check(record(value), key + '应为对象')
  return value
}
function list(value: unknown, key: string, min: number, max: number): unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max, key + '应有' + min + '至' + max + '项')
  return [...value]
}
export function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !value.includes('\0') && !!value.trim()
}
function line(value: unknown, key: string, max = 200) {
  check(validText(value, max), key + '应为非空文字，最多' + max + '字')
  return value.trim()
}
function lines(value: unknown, key: string, min = 1, max = 10, length = 200) {
  const result = list(value, key, min, max).map(item => line(item, key, length))
  check(new Set(result).size === result.length, key + '不能重复')
  return result
}
export function stageCriteria(value: unknown) {
  const pass = lines(value, '阶段验收标准 pass', 1, 5, 50)
  check(pass.every(text => !/[\r\n]/u.test(text)), '每条验收标准只写一项结果，请将多行内容拆成多条')
  return pass
}
function amount(value: unknown, key: string, max: number, min = 0) {
  check(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max, key + '应为' + min + '至' + max + '的整数')
  return value
}
function verdict(value: unknown) {
  check(value === 'do' || value === 'smaller' || value === 'dont', 'verdict 只能是 do、smaller 或 dont')
  return value
}
function agentOf(value: unknown) {
  const agent = agents.find(a => a === value)
  check(agent, 'agent 只能是 claude、codex 或 antigravity')
  return agent
}

export function questions(value: unknown): CommitteeQuestion[] {
  return list(object(value, '回答').questions, 'questions', 0, 3).map(item => {
    const row = object(item, '问题')
    return { id: randomUUID(), text: line(row.text, '问题'), options: lines(row.options, '选项', 2, 4) }
  })
}

export function assessment(value: unknown): CommitteeView {
  const row = object(value, '评估')
  return { opinion: line(row.opinion, 'opinion', 400), verdict: verdict(row.verdict), scope: line(row.scope, 'scope', 500),
    milestones: lines(row.milestones, 'milestones'), bots: lines(row.bots, 'bots', 1, maxBots),
    risks: lines(row.risks, 'risks'), cost: amount(row.cost, 'cost', 1_000_000), answers: line(row.answers, 'answers', 600) }
}
export type Reports = Partial<Record<CommitteeAgent, CommitteeView>>

function defaultBot(kind: BotKind, settings: RolesSnapshot): Bot {
  const { name, duty, agent } = posts[kind], id = projectRole({ kind, agent })!
  const setting = settings.roles.find(row => row.id === id)!
  const models = botModels(settings.models, kind, agent)
  const chosen = setting.missing || setting.agent !== agent ? roleDefaults[id] : setting
  const known = models.find(item => item.id === chosen.model) ?? models[0]
  const effort = known ? known.efforts.includes(chosen.effort) ? chosen.effort : known.efforts[0] ?? '' : chosen.effort
  return { kind, name, duty, agent, model: known?.id ?? chosen.model, effort, write: kind !== 'review' && kind !== 'copy' }
}

/** 按交回的岗位配人。old 是上一版的岗位；off 是设置里关掉的几家，清单为空却没关掉的是没取到。换过人就在 notes 里说明原因。 */
function staff(value: unknown, settings: RolesSnapshot, old: Bot[] | undefined, off: readonly CommitteeAgent[]) {
  const assigned = new Set<BotKind>(), names = new Set<string>(), wanted = new Map<BotKind, CommitteeAgent>(), reasons = new Map<BotKind, string>()
  const bots = list(value, 'bots', 1, maxBots).map((item): Bot => {
    const row = object(item, '岗位'), kind = row.kind as BotKind
    check(typeof kind === 'string' && botKinds.includes(kind) && !assigned.has(kind), '岗位无效或重复')
    assigned.add(kind)
    const agent = agentOf(row.agent)
    const model = projectRole({ kind, agent }) ? line(row.model, 'model', 80) : ''
    check(typeof row.effort === 'string' && row.effort.length <= 16, 'effort 无效')
    // 岗位名忽略大小写和空格，和其他岗位或助手重名时改用默认名称。
    const base = defaultBot(kind, settings)
    const clash = (text: string) => names.has(text.toLowerCase()) || text === posts.research.name ||
      kind !== 'routine' && text === posts.routine.name || /^(?:claude(?: ?code)?|codex|antigravity|gemini)$/iu.test(text)
    const given = line(row.name, '岗位名称', 24).replace(/\s+/gu, ''), name = kind === 'routine' || clash(given) ? base.name : given
    check(!clash(name), '岗位名称不能重复')
    names.add(name.toLowerCase())
    line(row.duty, '职责')
    const result = { ...base, name }
    const known = botModels(settings.models, kind, agent).find(m => m.id === model), before = old?.find(bot => bot.kind === kind)
    wanted.set(kind, agent)
    // 汇总时按默认分工纠正误派，修改时保留使用者已经选好的助手。
    if (agent !== base.agent && (kind === 'lead' || kind === 'review' || before?.agent !== agent && kind !== 'ui' && kind !== 'copy')) {
      reasons.set(kind, base.name + '由 ' + agentNames[base.agent] + ' 负责')
      return result
    }
    if (!known) {
      const unread = !settings.models[agent].length && !off.includes(agent)
      // 清单一时没取到，不代表这个岗位不能用：上一版就是这样定的，照旧。
      if (unread && before?.agent === agent && before.model === model) return { ...result, agent, model, effort: before.effort }
      reasons.set(kind, off.includes(agent) ? ` ${agentNames[agent]} 已在设置中关闭` : unread ? `没取到 ${agentNames[agent]} 的模型清单` : '原来的模型已不在清单里')
      return result
    }
    const effort = known.efforts.includes(row.effort) ? row.effort : known.efforts[0] ?? ''
    return { ...result, agent, model: known.id, effort }
  })
  check(assigned.has('lead'), '必须有总负责 lead')
  const notes: string[] = []
  for (const bot of old ? bots : []) {
    const before = old!.find(b => b.kind === bot.kind), reason = reasons.get(bot.kind), asked = wanted.get(bot.kind)!
    if (!before || before.agent !== bot.agent || before.model !== bot.model || before.effort !== bot.effort) bot.changed = true
    if (!before || !reason) continue
    if (before.agent !== bot.agent) notes.push(`${bot.name}由 ${agentNames[before.agent]} 换成 ${agentNames[bot.agent]}，因为${reason}。`)
    else if (before.agent !== asked) notes.push(`${bot.name}没有换成 ${agentNames[asked]}，因为${reason}。`)
    else if (before.model !== bot.model) notes.push(`${bot.name}的模型由 ${modelText(settings.models, before)} 换成 ${modelText(settings.models, bot)}，因为${reason}。`)
  }
  const spares = botKinds.filter(kind => !assigned.has(kind)).map(kind => defaultBot(kind, settings))
  return { bots, spares, notes }
}

export function changeBot({ bots, spares }: Proposal, kind: unknown, change: unknown, settings: RolesSnapshot) {
  const bot = bots.find(b => b.kind === kind)
  if (change === 'add') {
    const index = spares.findIndex(b => b.kind === kind)
    if (bot || index < 0 || bots.length >= maxBots) return false
    // 写立项书以后设置可能变了，加进来时按现在的配。
    const added = defaultBot(kind as BotKind, settings), taken = new Set(bots.map(b => b.name.toLowerCase()))
    if (settings.off?.includes(added.agent)) return false
    spares.splice(index, 1)
    // 别的岗位先用了这个名字，就在后面加序号区分。
    let name = added.name
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = added.name + n
    bots.push({ ...added, name })
    return true
  }
  if (!bot) return false
  if (change === 'remove') {
    if (bot.kind === 'lead') return false
    bots.splice(bots.indexOf(bot), 1)
    spares.push(defaultBot(bot.kind, settings))
    return true
  }
  if (!record(change) || Object.keys(change).length !== 3) return false
  const agent = agents.find(a => a === change.agent)
  if (!agent || (bot.kind === 'lead' && agent !== 'claude') || (change.model !== '' && !validText(change.model, 80))) return false
  const model = botModels(settings.models, bot.kind, agent).find(m => m.id === change.model)
  const effort = change.effort
  if (!model || typeof effort !== 'string' || effort.length > 16 ||
    (model.efforts.length ? !model.efforts.includes(effort) : effort !== '')) return false
  Object.assign(bot, { agent, model: model.id, effort })
  return true
}

function disputes(value: unknown, reports: Reports, cost: number, milestones: Proposal['milestones'], old?: Proposal): Proposal['disputes'] {
  const seen = new Set<string>(), left = milestones.map(step => step.wait?.days ?? 0)
  const rows = list(value, 'disputes', 0, 3).map(item => object(item, '分歧'))
  // 原话一样的就是同一处。换了问法的才看带回来的编号，编号重复、或那一处原话还在的不认。
  const same = (row: Record<string, unknown>, question: string) => old?.disputes.find(d => d.question === question) ??
    old?.disputes.find(d => d.id === row.id && rows.filter(one => one.id === row.id).length === 1 && !rows.some(one => typeof one.question === 'string' && one.question.trim() === d.question))
  const found = rows.map(row => {
    const question = line(row.question, '分歧问题')
    check(!seen.has(question), '分歧问题不能重复')
    seen.add(question)
    const previous = same(row, question)
    const options = list(row.options, '分歧选法', 2, 3).map(entry => {
      const option = object(entry, '选法'), title = line(option.title, '选法标题', 80)
      const by = list(option.by, '主张者', 1, 3).map(agentOf)
      check(new Set(by).size === by.length && by.every(a => reports[a]), '主张者必须参会且不能重复')
      check(option.recommended === undefined || typeof option.recommended === 'boolean', 'recommended 应为布尔值')
      const wait = amount(option.wait, '选法的 wait', 90)
      // 选法只按原话认：编号填错会把他选的换成另一个，费用跟着错。
      return { id: previous?.options.find(o => o.title === title)?.id ?? randomUUID(), title, by,
        effect: line(option.effect, '选法影响'), days: amount(option.days, '选法的 days', 30, 1), cost: amount(option.cost, '选法的 cost', 10000),
        wait, ...(wait && { waitFor: line(option.waitFor, '选法的 waitFor', 40) }),
        ...(option.recommended && { recommended: true as const }) }
    })
    check(new Set(options.map(o => o.title)).size === options.length, '选法标题不能重复')
    check(options.filter(o => o.recommended).length === 1, '每处分歧应恰好推荐一个选法')
    const step = amount(row.step, '分歧的 step', milestones.length, 2)
    left[step - 1]! -= options.find(o => o.recommended)!.wait
    return { id: previous?.id ?? randomUUID(), question, step, options }
  })
  // 立项书已含推荐选法的费用和等待。加起来反而更多，说明同一笔费用或同一段等待写进了两处分歧，改选时会多算。
  const shared = '共用同一笔费用或同一段等待的分歧要合并成一处，'
  check(found.reduce((sum, d) => sum + d.options.find(o => o.recommended)!.cost, 0) <= cost, shared + '推荐选法的 cost 合计不能超过立项书的 cost。cost 只写这处分歧自己带来的费用，不影响费用的写0')
  check(left.every(days => days >= 0), shared + '推荐选法的 wait 合计不能超过对应阶段的 wait')
  return found
}

function trial(value: unknown): Trial | undefined {
  if (value === undefined || value === null) return
  const row = object(value, 'trial')
  return { tool: line(row.tool, 'trial 的 tool', 80), steps: lines(row.steps, 'trial 的 steps', 1, 5, 100), look: lines(row.look, 'trial 的 look', 1, 4, 60),
    enough: line(row.enough, 'trial 的 enough', 100), days: amount(row.days, 'trial 的 days', 7, 1), cost: amount(row.cost, 'trial 的 cost', 10000) }
}
export function validTrial(value: unknown) { try { return trial(value) !== undefined } catch { return false } }

export function proposal(value: unknown, settings: RolesSnapshot, reports: Reports, old?: Proposal, off: readonly CommitteeAgent[] = []): Proposal {
  const row = object(value, '立项书'), title = line(row.title, '项目名', 40)
  check(!nameProblem(title), '项目名限二十字，只用文字和数字，不能带日期')
  const cost = amount(row.cost, 'cost', 1_000_000)
  let smooth = 0, waits = 0
  const steps = list(row.milestones, 'milestones', 2, 10)
  const milestones = steps.map((entry, i) => {
    const step = object(entry, '里程碑'), before = old?.milestones[i]
    const title = line(step.title, '里程碑标题', 80), see = line(step.see, '可见成果'), pass = stageCriteria(step.pass)
    check(i || /样稿|原型|样图|样例|样品/u.test(title + see), '第一步应展示可供确认的样稿')
    // 备案、试用观察这类只能等的日子不算件数，漏了它完成日会早好几周。
    const days = amount(step.wait, 'wait', 90), wait = days ? { days, why: line(step.waitFor, 'waitFor', 40) } : undefined
    waits += days
    smooth += Math.ceil(amount(step.tasks, 'tasks', 10, 1) / perDay) + days + (i === steps.length - 1 ? acceptance : 0)
    const changed = old && (before?.title !== title || before.see !== see || !isDeepStrictEqual(before.pass, pass) || before.day !== smooth)
    return { id: randomUUID(), title, see, pass, day: smooth, ...(wait && { wait }), ...(!i && { fixed: true as const }), ...(changed && { changed: true as const }) }
  })
  const done = lines(row.done, 'done').map(text => ({ text, ...(old && !old.done.some(d => d.text === text) && { changed: true as const }) }))
  const risks = list(row.risks, 'risks', 1, 10).map(entry => {
    const risk = object(entry, '风险')
    return { text: line(risk.text, '风险说明'), plan: line(risk.plan, '应对措施') }
  })
  const first = trial(row.trial)
  const { bots, spares, notes } = staff(row.bots, settings, old?.bots, off)
  return { title, version: (old?.version ?? 0) + 1, verdict: verdict(row.verdict), reason: line(row.reason, 'reason'),
    cost, risk: line(row.risk, 'risk'), goal: line(row.goal, 'goal'), done,
    skip: lines(row.skip, 'skip', 0), deliver: lines(row.deliver, 'deliver'), risks, milestones, ...(first && { trial: first }),
    days: { smooth, steady: steadyDays(smooth, waits), ...(old && old.days.smooth !== smooth && { changed: true }) },
    disputes: disputes(row.disputes, reports, cost, milestones, old), bots, spares,
    opinions: agents.flatMap(agent => reports[agent] ? [{ agent, text: reports[agent].opinion }] : []),
    absent: agents.filter(agent => !reports[agent]), changes: old ? [...lines(row.changes, 'changes'), ...notes] : [] }
}
