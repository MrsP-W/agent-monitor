import { randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '../shared/atomic-write/index.ts'
import { projectRole, followDefault, accessNames, agentNames, botAccess, costText, effortNames, milestoneDate, schedule, type Bot, type BuildProblem, type BuildStep, type CommitteeCase, type Proposal } from '../shared/committee.ts'
import { commands, environment, GitError, hasIdentity } from './changes.ts'
import type { Groups } from './groups.ts'

export type ProjectGroups = Pick<Groups, 'registered' | 'registerProject' | 'returnProject' | 'say' | 'updateRoles'>

export class BuildError extends Error {
  constructor(readonly problem: BuildProblem, message: string) { super(message) }
}

type Approval = NonNullable<CommitteeCase['approved']>
const bullets = (lines: string[], indent = '') => lines.length ? lines.map(line => indent + '- ' + line).join('\n') : '无'
const ignore = '.DS_Store\n.env\n.env.*\nnode_modules/\n'
function first(p: Proposal) {
  return `请按「产品说明.md」做第一阶段：${p.milestones[0]!.title}。做完给我看，我确认前不写后台，也不进入下一阶段。

做到什么算完
${bullets(p.milestones[0]!.pass)}

做完后请逐条说明结果和依据，没有依据的请如实写明“没法核对”。`
}

export function projectModels(bots: readonly Bot[]) {
  // 界面交给了另外两家时，不再叫 Claude 开子 Agent 做。
  const pick = (kind: Bot['kind']) => { const bot = bots.find(b => b.kind === kind); return bot && (projectRole(bot) ? { model: bot.model, effort: bot.effort } : { model: 'default', effort: 'default' }) }
  const lead = pick('lead'), ui = pick('ui')
  return { ...(lead && { lead }), ...(ui && { ui }) }
}

export function charter(p: Proposal) {
  return `本项目以「产品说明.md」为依据。\n岗位分工\n${duties(p)}\n本期不做\n${bullets(p.skip)}`
}

export function duties(p: Proposal) {
  return bullets(p.bots.map(bot => {
    if (!projectRole(bot)) return `${bot.name}（${agentNames[bot.agent]}，${followDefault}，${accessNames[botAccess(bot)]}）：${bot.duty}`
    const model = bot.modelName && bot.modelName !== bot.model ? `${bot.modelName}（${bot.model}）` : bot.model
    const effort = bot.effort && `，思考强度 ${effortNames[bot.effort as keyof typeof effortNames] ?? bot.effort}`
    return `${bot.name}（${agentNames[bot.agent]}，模型 ${model}${effort}，${accessNames[botAccess(bot)]}）：${bot.duty}`
  }))
}

function product(p: Proposal, picks: CommitteeCase['picks'], approval: Approval) {
  const plan = schedule(p, picks)
  const date = (days: number) => {
    const at = milestoneDate(approval.at, days)
    return `${at.getFullYear()}年${at.getMonth() + 1}月${at.getDate()}日`
  }
  const steps = p.milestones.map((step, i) => {
    const waiting = plan.waits[i], wait = waiting ? `（含等待 ${waiting.days} 天，${waiting.why}）` : ''
    const number = `${i + 1}. `, indent = ' '.repeat(number.length)
    return [
      number + date(plan.days[i]!) + '　' + step.title + wait,
      indent + '- 成果：' + step.see,
      indent + '- 验收标准',
      bullets(step.pass, indent + '  '),
    ].join('\n')
  })
  const choices = p.disputes.map(dispute => {
    const option = dispute.options.find(o => o.id === picks[dispute.id])!
    return `${dispute.question} — ${option.title}（${option.effect}）`
  })
  return [
    '# ' + approval.name, `批准日期：${date(0)}（立项书第 ${p.version} 版）`,
    '## 目标', p.goal, '## 成功标准', bullets(p.done.map(line => line.text)),
    '## 本期不做', bullets(p.skip), '## 实施计划',
    `预计完成：${date(plan.smooth)}。最晚完成：${date(plan.steady)}。`, steps.join('\n'),
    '## 分歧选择', ...(choices.length ? ['以下为负责人批准的选择。与上文不一致时，以这里为准。'] : []), bullets(choices), `## 岗位分工（${p.bots.length} 个岗位）`, duties(p),
    '## 风险', p.risk, bullets(p.risks.map(risk => `${risk.text}\n  应对措施：${risk.plan}`)),
    '## 最终交付', bullets(p.deliver), '## 费用', `上线后每月费用：${costText(plan.cost)}。\n`,
  ].join('\n\n')
}

const info = (path: string) => lstat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return undefined
})

/** 文件已有改动时保留原文，也不把改动包含在首次提交中。 */
async function createFile(path: string, content: string) {
  const temp = join(dirname(path), '.git', 'monitor-' + randomUUID())
  try {
    await writeFile(temp, content, { flag: 'wx' })
    try {
      await link(temp, path)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return (await lstat(path)).isFile() && await readFile(path, 'utf8') === content
    }
  } finally {
    await rm(temp, { force: true })
  }
}

async function folder(dir: string, id: string, create: boolean, recover: boolean) {
  const dot = join(dir, '.git'), marker = join(dot, 'monitor-case')
  const occupied = new BuildError('occupied', '项目文件夹与立项记录不符')
  if (create) {
    try { await mkdir(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!recover) throw occupied
    }
  }
  if (!(await info(dir))?.isDirectory()) throw occupied
  const repo = await info(dot)
  if (repo && !repo.isDirectory()) throw occupied
  const file = await info(marker)
  if (file && !file.isFile()) throw occupied
  if (file && await readFile(marker, 'utf8') === id) return
  // 只补齐创建目录与写入标记之间的断点，不接管含有其他内容的目录。
  if (!create || file?.size || (await readdir(dir)).some(name => name !== '.git') ||
    (repo && (await readdir(dot)).some(name => name !== 'monitor-case'))) throw occupied
  if (!repo) await mkdir(dot)
  await writeFile(marker, id, { flag: file ? 'r+' : 'wx' })
}

export async function ownsFolder(dir: string, id: string) {
  try { await folder(dir, id, false, false); return true } catch { return false }
}

async function projectGit(home: string, dir: string, signal?: AbortSignal) {
  return commands(dir, { ...await environment(home), GIT_CEILING_DIRECTORIES: dirname(dir) }, signal)
}

const rulesCommit = '记录批准的项目范围和实施计划'

async function rules(home: string, approval: Approval, p: Proposal, picks: CommitteeCase['picks'], signal?: AbortSignal) {
  const dir = approval.dir, git = await projectGit(home, dir, signal)
  const files = {
    '.gitignore': ignore,
    'AGENTS.md': `开工前先读「产品说明.md」，目标、阶段和验收标准以它为准。岗位分工以项目群里最新的安排为准。\n\n# 本期不做\n\n${bullets(p.skip)}\n\n# 须单独征得用户同意\n\n花钱、创建密钥、对外发送消息、变更权限、正式发布前，须逐项询问用户并取得明确同意。\n`,
    'CLAUDE.md': '@AGENTS.md\n',
    '产品说明.md': product(p, picks, approval),
  }
  const paths: string[] = [], renewed = new Set<string>()
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    if (await createFile(path, content)) paths.push(name)
    // 退回后改过立项书再批准，上次提交的那份要换成新的。用户改过的，不论提交没有，都保留。
    else if ((await info(path))?.isFile() && await git(['ls-files', '--', name]) && !await git(['status', '--porcelain', '--', name]) &&
      (await git(['log', '-1', '--format=%s', '--', name])).trim() === rulesCommit) {
      await writeFileAtomic(path, content, { mode: 0o644 })
      paths.push(name)
      renewed.add(name)
    }
  }
  if (!paths.length) return
  const dot = join(dir, '.git'), index = join(dot, 'monitor-' + randomUUID())
  try {
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']).catch(error => {
      if (error instanceof GitError && error.code === 1) return ''
      throw error
    })
    const staged = new Set((await git(['ls-files', '-z', '--', ...paths])).split('\0'))
    await git(['read-tree', head.trim() || '--empty'], { index })
    await git(['add', '-f', '--', ...paths], { index })
    const changed = await git(['diff', '--cached', '--name-only', '--', ...paths], { index })
    if (changed) {
      if (!await hasIdentity(git)) throw new BuildError('identity', '请先设置本机 Git 提交身份')
      await git(['commit', '-m', rulesCommit], { index })
    }
    // 新仓库通常还没有主暂存区。已有暂存区只补本次提交里它还没有的文件，用户自己暂存的内容、其他文件和遗留的锁都不动。
    const main = join(dot, 'index'), fresh = paths.filter(path => !staged.has(path) || renewed.has(path))
    if (!await info(main)) await link(index, main)
    else if (fresh.length && !await info(main + '.lock')) await git(['reset', '-q', 'HEAD', '--', ...fresh])
  } finally {
    await rm(index, { force: true })
    await rm(index + '.lock', { force: true })
  }
}

// 同时支持有、无首尾竖线的表格。转义后的竖线属于单元格内容。
function cells(line: string) {
  const row = line.trim()
  if (!row.includes('|')) return []
  const parts = row.split(/(?<!\\)\|/u).map(part => part.trim())
  if (!parts[0]) parts.shift()
  if (!parts.at(-1)) parts.pop()
  return parts
}

function addRow(text: string, name: string, goal: string) {
  const lines = text.split('\n')
  let fence = '', comment = false
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = lines[i]!, mark = /^ {0,3}(`{3,}|~{3,})/u.exec(header)?.[1]
    if (!comment && mark) {
      if (!fence) fence = mark
      else if (mark.startsWith(fence)) fence = ''
      continue
    }
    if (fence) continue
    if (comment || header.includes('<!--')) {
      comment = !header.includes('-->')
      continue
    }
    const columns = cells(header), divider = cells(lines[i + 1]!)
    if (columns[0] !== '项目' || divider.length !== columns.length || !divider.every(cell => /^:?-+:?$/u.test(cell))) continue
    let end = i + 2
    while (end < lines.length) {
      const row = cells(lines[end]!)
      if (!row.length) break
      if (row[0]?.replaceAll('`', '').replace(/\/$/u, '').normalize() === name.normalize()) return text
      end++
    }
    const summary = goal.replace(/\s+/gu, ' ').replace(/[\\|`*_<>[\]~&]/gu, '\\$&')
    const data = columns.map((_, index) => index === 0 ? name : index === 1 ? summary : '')
    const row = '| ' + data.join(' | ') + ' |', cr = header.endsWith('\r') ? '\r' : ''
    if (end === lines.length) lines[end - 1] += cr + '\n' + row
    else lines.splice(end, 0, row + cr)
    return lines.join('\n')
  }
  return text
}

async function projectList({ name, dir }: Approval, goal: string) {
  const path = join(dirname(dir), 'README.md')
  const read = async () => {
    const file = await lstat(path).catch(() => undefined)
    if (!file?.isFile()) return
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path)) }
    catch { return }
    const next = addRow(text, name, goal)
    if (text !== next) return { next, mode: file.mode & 0o777 }
  }
  // 不需要登记时不写锁文件。取得锁后以最新内容重新定位表格并去重。
  if (!await read()) return
  await withFileLock(path, async () => {
    const update = await read()
    if (!update) return
    await writeFileAtomic(path, update.next, { mode: update.mode })
    await chmod(path, update.mode)
  })
}

export async function buildStep(step: BuildStep, home: string, groups: ProjectGroups, item: Pick<CommitteeCase, 'id' | 'approved' | 'proposal' | 'picks'>,
  { recover = false, signal }: { recover?: boolean; signal?: AbortSignal } = {}) {
  const approval = item.approved!, { dir } = approval, p = item.proposal!
  await folder(dir, item.id, step === 'folder', recover)
  switch (step) {
    case 'folder':
      await (await projectGit(home, dir, signal))(['init'])
      await createFile(join(dir, '.gitignore'), ignore)
      break
    case 'rules': await rules(home, approval, p, item.picks, signal); break
    case 'list': await projectList(approval, p.goal); break
    case 'group': {
      approval.key = await groups.registerProject(dir, item.id, charter(p), projectModels(p.bots))
      break
    }
    case 'first': {
      // 第一件活叫 Claude 照着这份文件做，它被删掉或换成链接时先停下。
      if (!(await info(join(dir, '产品说明.md')))?.isFile()) throw new BuildError('occupied', '产品说明.md 不在项目文件夹里')
      // 验收标准来自立项书，不作为用户手写的点名指令。
      const result = await groups.say(approval.key!, first(p), undefined, [], false, '', item.id)
      if (result !== 'ok') {
        const problem = result === 'folder-missing' || result === 'closed' ? 'other' : 'claude'
        throw new BuildError(problem, '第一项任务未能送达，返回状态为 ' + result)
      }
      break
    }
  }
}
