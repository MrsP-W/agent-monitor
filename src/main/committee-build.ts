import { createHash, randomUUID } from 'node:crypto'
import { appendFile, chmod, link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '../shared/atomic-write/index.ts'
import { projectRole, followDefault, accessNames, agentNames, botAccess, costText, effortNames, milestoneDate, schedule, type Bot, type BuildProblem, type BuildStep, type CommitteeCase, type Proposal } from '../shared/committee.ts'
import { commands, environment, GitError, hasIdentity } from './changes.ts'
import type { Groups } from './groups.ts'
import { commandFile } from './project-commands.ts'

export type ProjectGroups = Pick<Groups, 'registered' | 'registerProject' | 'returnProject' | 'say' | 'updateRoles'>

export class BuildError extends Error {
  constructor(readonly problem: BuildProblem, message: string) { super(message) }
}

type Approval = NonNullable<CommitteeCase['approved']>
const bullets = (lines: string[], indent = '') => lines.length ? lines.map(line => indent + '- ' + line).join('\n') : '无'
const ignore = '.DS_Store\n.env\n.env.*\nnode_modules/\n'
/** 第一阶段首条消息的编号。带上批准时间：继续创建不重发，改过再批准的算新的一条。 */
export const firstMessage = (id: string, approvedAt: number) => id + ':' + approvedAt
/** 下达一个阶段的话。第一阶段是立项时发的，后面的在他点「通过」或「开始」以后由监控台发。 */
export function stageTask(p: Proposal, step: number) {
  const { title, pass } = p.milestones[step]!
  const wait = !step ? '，我确认前不写后台，也不进入下一阶段' : step + 1 < p.milestones.length ? '，我确认前不进入下一阶段' : ''
  return `请按「产品说明.md」做第${step ? ` ${step + 1} ` : '一'}阶段：${title}。做完给我看${wait}。

做到什么算完
${bullets(pass)}

${step ? '' : `另外在项目根目录写好「${commandFile}」里的自动检查，写法见 AGENTS.md；上线、核实和退回的步骤，等项目能上线时再一起补齐。

`}做完后请逐条说明结果和依据，没有依据的请如实写明“没法核对”。`
}

/** 写进新项目的 AGENTS.md。升级前立的项目里没有这一段，要教它们时引用这一份，不另写。 */
export const commandRules = `项目根目录放一份「${commandFile}」，写明检查、上线、核实、退回各用什么命令。监控台会先请用户过目，用户点头后按那一份执行；文件改了，要重新过目。没有的几段先不写。

\`\`\`json
{
  "version": 1,
  "check": { "run": "自动检查的命令", "say": "这一步做什么" },
  "release": { "run": "上线的命令", "say": "这一步做什么" },
  "verify": { "run": "核实线上就是这一版的命令", "say": "这一步做什么" },
  "rollback": { "run": "退回上一版的命令", "say": "这一步做什么", "cannot": ["退不回来的事"] },
  "risks": { "money": "会不会花钱", "delete": "会不会删数据", "downtime": "会不会停服", "message": "会不会对外发消息", "secret": "会不会动密钥", "permission": "会不会改权限" },
  "carry": ["上线要带、但不在版本记录里的文件"],
  "tell": "打开网站看到什么，就是这一版"
}
\`\`\`

- 每段命令写成一行，不超过 500 字。检查要断网、不开本机端口也能跑完；上线和退回中途不能停下来提问。
- verify 在线上就是这一版时退出码为 0，不是就不为 0。它说是以后，监控台换成线上可能停着的别的版本再问，有一个也说是就不算，每次都要用户自己看。监控台会在同一个文件夹里连着问好几遍，每一遍都要能单独跑通，不留下东西，或者先清掉再建。上线时把 \`\${RELEASE_COMMIT}\` 写进网站，比如放一个 version.txt 或者写在页面里，核实时到网站上找这个编号。只看打不打得开、只看远端的编号、拿写死的字或 package.json 的版本号去比，都分不出。
- 核实时访问网站要写超时，比如 \`curl --max-time 20\`。
- say、cannot、risks、tell 写给不懂技术的用户看，每条一行；tell 不超过 200 字。
- carry 只写项目里的相对路径，最多 20 个，不写密钥的内容。

上线、核实和退回在一份干净的副本里跑，里面只有用户同意的那一版。照下面写，不然不能上线，或者上去的不是那一版：

- 用副本里的文件，写相对位置。不要写项目文件夹的完整位置，写成 \`~/…\`、\`$HOME/…\` 也一样，那里是项目此刻的内容。
- 推代码来上线的，直接写分支名，副本里的分支就停在用户同意的那一版。上线写 \`git push origin 分支名\`；退回写 \`git push --force origin 分支名\`，推旧的一版必须强制。推送失败要让步骤也失败，不要在后面加 || true。远端的主分支不许强制推的，另用一个只拿来上线的分支，比如 release，让网站从它发布：上线和退回写同一句 \`git push --force origin HEAD:refs/heads/release\`。
- 拿不准远端的主分支许不许强制推，就直接用单独分支这种写法，两种远端都能用。网站从哪个分支发布要在平台后台改：先请用户改好，再上线；改没改好看网站本身，核实不能只看远端的编号。
- 平台只认主分支的，不推代码退回，用平台自己的上线和退回命令；没有这种命令，就先请用户放开主分支的强制推。
- 第一次上线前就写好退回。退回用的是要退到的那一版里的文件，那一版里没有就退不了；推代码上线的项目没写退回，不能上线。
- 不要 \`git pull\`，也不要合并、换到远端现在的那一版。不要用 \`git push --mirror\`、\`git push --prune\`，会把远端别的分支删掉。
- 要用版本编号时，读环境变量 \`\${RELEASE_COMMIT}\`。让服务器自己拉代码的，也要让它取这一版，拉错了监控台查不出来。
- 有子模块的，副本里是空文件夹，步骤里先取：\`git submodule update --init\`。
- 上传要等它传完再结束，不要放到后台就退出。
- 版本里不放指到项目外面、或写成完整位置的软链接（symlink），网页里的网址不算。`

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
    '## 最终交付', bullets(p.deliver), '## 费用', `做好以后每月费用：${costText(plan.cost)}。\n`,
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
  let existed = false
  if (create) {
    try { await mkdir(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      existed = true
    }
  }
  if (!(await info(dir))?.isDirectory()) throw occupied
  const repo = await info(dot)
  if (repo && !repo.isDirectory()) throw occupied
  const file = await info(marker)
  if (file && !file.isFile()) throw occupied
  if (file && await readFile(marker, 'utf8') === id) return
  // 只补齐创建目录与写入标记之间的断点，不接管含有其他内容的目录。
  if (!create || (existed && !recover) || file?.size || (await readdir(dir)).some(name => name !== '.git') ||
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
    'AGENTS.md': `开工前先读「产品说明.md」，目标、阶段和验收标准以它为准。岗位分工以项目群里最新的安排为准。\n\n# 本期不做\n\n${bullets(p.skip)}\n\n# 须单独征得用户同意\n\n花钱、创建密钥、对外发送消息、变更权限、正式发布前，须逐项询问用户并取得明确同意。上线和退回由用户在监控台里点，不要自己执行。\n\n# 检查和上线的步骤\n\n${commandRules}\n`,
    'CLAUDE.md': '@AGENTS.md\n',
    '产品说明.md': product(p, picks, approval),
  }
  // 写过的每一版都留下摘要：没提交成就退回的，下次也认得出是自己写的，不是用户改的。
  const journal = join(dir, '.git', 'monitor-written')
  const digest = (name: string, content: string) => createHash('sha256').update(name + '\0' + content).digest('hex')
  const written = (await readFile(journal, 'utf8').catch(() => '')).split('\n')
  await appendFile(journal, Object.entries(files).map(([name, content]) => digest(name, content) + '\n').join(''))
  const paths: string[] = []
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    if (await createFile(path, content)) paths.push(name)
    // 退回后改过立项书再批准，上次写的那份要换成新的。用户改过的，不论提交没有，都保留。
    else if ((await info(path))?.isFile() && (written.includes(digest(name, await readFile(path, 'utf8'))) ||
      await git(['ls-files', '--', name]) && !await git(['status', '--porcelain', '--', name]) &&
      (await git(['log', '-1', '--format=%s', '--', name])).trim() === rulesCommit)) {
      await writeFileAtomic(path, content, { mode: 0o644 })
      paths.push(name)
    }
  }
  if (!paths.length) return
  const dot = join(dir, '.git'), index = join(dot, 'monitor-' + randomUUID())
  try {
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']).catch(error => {
      if (error instanceof GitError && error.code === 1) return ''
      throw error
    })
    const staged = new Set((await git(['diff', '--cached', '--name-only', '-z', '--diff-filter=d', '--', ...paths])).split('\0'))
    await git(['read-tree', head.trim() || '--empty'], { index })
    await git(['add', '-f', '--', ...paths], { index })
    const changed = await git(['diff', '--cached', '--name-only', '--', ...paths], { index })
    if (changed) {
      if (!await hasIdentity(git)) throw new BuildError('identity', '请先设置本机 Git 提交身份')
      await git(['commit', '-m', rulesCommit], { index })
    }
    // 新仓库通常还没有主暂存区。已有暂存区跟上本次提交的文件，用户自己暂存过的内容、其他文件和遗留的锁都不动。
    const main = join(dot, 'index'), fresh = paths.filter(path => !staged.has(path))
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
      const result = await groups.say(approval.key!, stageTask(p, 0), undefined, [], false, '', firstMessage(item.id, approval.at))
      if (result !== 'ok') {
        const problem = result === 'folder-missing' || result === 'closed' ? 'other' : 'claude'
        throw new BuildError(problem, '第一项任务未能送达，返回状态为 ' + result)
      }
      break
    }
  }
}
