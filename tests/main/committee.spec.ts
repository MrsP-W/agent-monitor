import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { setup, until } from './groups-fixture.ts'
import { command } from '../command.ts'
import { duties, type ProjectGroups } from '../../src/main/committee-build.ts'
import { proposal } from '../../src/main/committee-proposal.ts'
import { Committee } from '../../src/main/committee.ts'
import { roleDefaults } from '../../src/main/roles.ts'
import { maxGroupFileBytes, maxGroupText, type AgentQuota, type RolesSnapshot } from '../../src/shared/dispatch.ts'
import { canGoWithout, nameProblem, schedule, type CommitteeCase, type Proposal } from '../../src/shared/committee.ts'
import { humanText } from '../../src/renderer/workbench/monitor/fold.ts'

const bot = (kind: string, agent = 'codex', model = 'alpha') => ({ kind, agent, model, name: kind, effort: 'high', duty: '核对结果' })
const step = { title: '查看样稿', see: '展示页面', pass: ['首页显示 3 条示例资料。', '搜索“Codex”时只显示匹配的资料。'], tasks: 5, wait: 0 }
const option = { title: '本地', by: ['codex'], effect: '无需联网', days: 1, wait: 0, cost: 0 }
const book = {
  title: '示例', verdict: 'dont', reason: '需求有限', cost: 9, goal: '整理资料', risk: '需求变化',
  done: ['找到资料'], skip: [], deliver: ['说明书'], milestones: [step, { ...step, title: '整理完成', pass: ['重新打开后能看到已保存的资料。'], tasks: 6 }],
  risks: [{ text: '需求变化', plan: '确认' }], bots: [bot('lead', 'claude', '未知'), bot('backend'), bot('review')],
  disputes: [{ question: '如何保存', step: 2, options: [{ ...option, recommended: true }, { ...option, title: '在线', days: 3 }] }],
  version: 700, days: { smooth: 2 }, opinions: [{ agent: 'codex', text: '伪造意见' }], absent: ['claude'],
}
const settings: RolesSnapshot = {
  roles: Object.entries(roleDefaults).map(([id, value]) => ({ id, ...value, changed: false,
    agent: id.startsWith('claude') ? 'claude' : id.startsWith('agy') ? 'antigravity' : 'codex',
    model: id === 'claude-lead' ? 'opus' : id.startsWith('codex') ? 'alpha' : value.model })),
  models: { codex: [{ id: 'alpha', name: '甲模型', efforts: ['high'] }],
    claude: ['opus', 'fable'].map(id => ({ id, name: id, efforts: ['default'] })),
    antigravity: [{ id: 'gemini-4-carbon', name: '乙模型', efforts: ['high'] }] },
}
const script = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const home = process.env.HOME, args = process.argv.slice(2)
const agent = path.basename(process.argv[1]), claude = agent === 'claude'
const task = claude ? fs.readFileSync(0,'utf8') : args.at(-1)
const phase = task.slice(1, task.indexOf('】'))
const config = JSON.parse(fs.readFileSync(home + '/配置','utf8'))
const mode = config[phase + agent] || config[phase]
fs.appendFileSync(home + '/调用', JSON.stringify({ phase, agent, task, args, pid: process.pid, cwd: process.cwd(),
  digest: process.env.REPORT_DIGEST, skip: process.env.AGY_SKIP_FAMILIES, nested: process.env.CLAUDECODE }) + '\\n')
if (mode === '挂起') { setInterval(() => {}, 1000); return }
if (mode === '失败') process.exit(2)
if (agent === 'codex-worker' && ['用完', '错误日志用完', '早期错误'].includes(mode)) {
  const dir = fs.mkdtempSync(home + '/记录 ')
  const quota = JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit" } })
  const lines = JSON.stringify({ type: 'item.completed', text: '甲'.repeat(9000) })
  fs.writeFileSync(dir + '/events.jsonl', mode === '用完' ? lines + '\\n' + quota : mode === '早期错误' ? quota + '\\n' + lines : lines)
  fs.writeFileSync(dir + '/stderr.log', mode === '错误日志用完' ? 'insufficient quota' : '')
  console.log('记录目录：' + dir)
  process.exit(1)
}
if (agent === 'agy-ask' && mode === '用完') process.exit(75)
if (claude && mode === '额度报错') { console.log(JSON.stringify({is_error:true,result:"You've hit your weekly limit"})); process.exit(1) }
let result = mode || { opinion: agent + '独立意见', verdict: 'do', cost: 0, scope: '小范围', answers: '建议试用',
  milestones: ['样稿'], bots: ['总负责使用指定模型'], risks: ['时间不足'] }
if (claude) console.log(JSON.stringify({ result: JSON.stringify(result) }))
else {
  const dir = fs.mkdtempSync(home + '/记录 ')
  fs.writeFileSync(dir + (agent === 'codex-worker' ? '/report.md' : '/answer.md'), JSON.stringify(result))
  // 真脚本开头和结尾各报一次，开头那行带说明。
  console.log('记录目录：' + dir + '（已开始，进度在 answer.md；超过 30 分钟会自动停下）')
  console.log('记录目录：' + dir)
  console.log('这里不是全文')
}
`

const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })

async function fixture(initial: Record<string, unknown> = {}, groups: ProjectGroups = { registered: async () => false, registerProject: vi.fn(), returnProject: vi.fn(), updateRoles: vi.fn(), say: vi.fn() }) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'committee-')))
  const store = join(home, '立项'), bin = join(home, 'bin')
  clean.push(() => rm(home, { recursive: true, force: true }))
  await mkdir(bin)
  await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  for (const name of ['claude', 'codex-worker', 'agy-ask']) command(join(bin, name), script)
  const config = (values = {}) => writeFile(join(home, '配置'), JSON.stringify({
    整理问题: { questions: [] }, 汇总立项书: book, 修改立项书: { ...book, done: [...book.done, '检查'], changes: ['增加检查'] }, ...values }))
  await config(initial)
  const calls = async (phase: string) => (await readFile(join(home, '调用'), 'utf8')).trim().split('\n')
    .map(row => JSON.parse(row)).filter(row => row.phase === phase)
  const env = { HOME: home, PATH: process.env.PATH, CLAUDECODE: '不应继承' }
  const cli = { root: async () => home, environment: () => env, refreshShellEnvironment: async () => env,
    available: async () => ({ binary: { path: join(bin, 'claude') }, state: { available: true }, env }) }
  const notify = vi.fn(), state = { now: Date.now(), off: false, closed: [] as string[], supported: true, quotas: [] as AgentQuota[], folders: [] as string[] }
  const changed = vi.fn()
  /** 先后要他定过哪几样：同一轮只算一次，换一轮才算新的。 */
  const asked = new Map<string, string>()
  let gate: Promise<void> | undefined
  const slow = () => { const { promise, resolve } = Promise.withResolvers<void>(); gate = promise; return resolve }
  const start = () => {
    const c = new Committee({ home, store, shutdownMs: 250, cli, notify, groups, now: () => state.now, disabled: () => state.off ? ['claude'] : state.closed as never,
      changed: () => { changed(); for (const { id } of c.waiting()) asked.set(id, id.split(':')[2]!) },
      folders: async () => state.folders, quotas: async () => { await gate; return state.quotas },
      roles: { supported: async () => state.supported, read: async () => settings } })
    clean.push(() => c.shutdown())
    return c
  }
  const c = start()
  const wait = async (id: string, condition: CommitteeCase['stage'] | ((item: CommitteeCase) => unknown), instance = c) =>
    vi.waitFor(async () => {
      const item = (await instance.read())?.cases.find(item => item.id === id)
      expect(item && (typeof condition === 'string' ? item.stage === condition : !!condition(item))).toBe(true)
      return item!
    }, { timeout: 10000, interval: 25 })
  return { c, home, bin, store, wait, start, calls, notify, config, state, changed, slow, asked: () => [...asked.values()] }
}

const ask = { 整理问题: { questions: [{ text: '谁使用', options: ['个人', '团队'] }] } }
const out: AgentQuota = { agent: 'antigravity', state: 'out', resetsAt: Date.now() + 600000, left: 0, window: '5h' }

it('从附件和问题到立项书，三家只读且不互传意见，按岗位、工作量和本人原话校正结果', async () => {
  const { c, store, calls, wait, notify, asked } = await fixture(ask)
  const file = await c.attach({ name: '../演示\\图.txt', bytes: Buffer.from('示例资料') })
  if (typeof file === 'string') throw new Error(file)
  const id = (await c.begin('整理', [file.id]))!
  const item = await wait(id, 'asking'), key = item.questions[0]!.id
  expect(c.waiting()).toMatchObject([{ title: '「整理」有 1 个问题要你答', body: '答完就开始评估，没选的由委员会决定。' }])
  expect(await c.discard(file.id)).toBe(false)
  expect(await c.meet(id, { [key]: '字'.repeat(201) })).toBe(false)
  expect(await c.meet(id, { '../': '团队' })).toBe(false)
  expect(await Promise.all([c.meet(id, { [key]: '团队' }), c.meet(id, {})])).toEqual([true, false])
  const ready = await wait(id, 'ready'), p = ready.proposal!
  expect(ready.answers).toEqual(['团队'])
  expect(ready.seats.find(s => s.agent === 'codex')).toMatchObject({ model: '甲模型', state: 'done' })
  expect(p).toMatchObject({ version: 1, verdict: 'dont', days: { smooth: 4, steady: 7 }, absent: [], changes: [] })
  expect(p.milestones[0]).toMatchObject({ day: 1, fixed: true })
  expect(p.milestones[1].day).toBe(4)
  expect(p.bots.map(b => [b.agent, b.model, b.write])).toEqual([['claude', 'opus', true], ['codex', 'alpha', true], ['antigravity', 'gemini-4-carbon', false]])
  expect(p.spares.map(b => b.kind)).toEqual(['ui', 'test', 'copy'])
  expect(p.opinions.map(o => o.text)).toEqual(['claude独立意见', 'codex-worker独立意见', 'agy-ask独立意见'])
  const dir = join(store, id), work = join(dir, 'work')
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
  expect((await stat(join(dir, 'case.json'))).mode & 0o777).toBe(0o600)
  expect(await readFile(join(work, file.id, '..演示图.txt'), 'utf8')).toBe('示例资料')
  expect(await readFile(join(work, '说明.md'), 'utf8')).toContain('"' + key + '":"团队"')
  expect((await calls('整理问题'))[0].args).toContain('opus')
  const rows = await calls('独立评估')
  expect(rows).toHaveLength(3)
  for (const row of rows) {
    expect(row.cwd).toBe(work)
    expect(row.nested).toBeUndefined()
    expect(row.task).not.toContain('独立意见')
    if (row.agent === 'claude') expect(row.args).toEqual(['-p','--model','fable','--output-format','json','--no-session-persistence','--strict-mcp-config','--tools','Read,Grep,Glob'])
    if (row.agent === 'codex-worker') { expect(row.args.slice(0, 2)).toEqual(['--read', work]); expect(row.digest).toBe('0') }
    if (row.agent === 'agy-ask') {
      expect(row.args.slice(0, 3)).toEqual(['--model', 'gemini-4-carbon-high', work])
      expect(row.skip.split('\n')).toEqual(['gemini-4-neon', 'claude-opus-5-5', 'claude-sonnet-5-5'])
    }
  }
  // 等他定的归提醒名单，这里不另外弹。
  expect(asked()).toEqual(['asking', 'ready'])
  expect(c.waiting()).toEqual([{ id: `case:${id}:ready:1`, key: 'committee:' + id, title: `「${p.title}」的立项书写好了，等你看`, body: '看过以后，可以批准、提出修改，或者先搁置。' }])
  expect((await c.read())!.waiting).toEqual([id])
  expect(notify).not.toHaveBeenCalled()
  expect(ready.merger).toBe('claude')
  expect(await c.setBot(id, 'lead', 'remove')).toBe(false)
  expect(await c.setBot(id, 'lead', 'add')).toBe(false)
  expect(await c.setBot(id, 'review', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe(true)
  expect((await wait(id, 'ready')).proposal!.bots[2]).toMatchObject({ agent: 'codex', write: false })
})

it('零问题直接检查额度，等到重启后自动开会，快用完仍能参加', async () => {
  const { c, state, wait, start, calls } = await fixture()
  state.quotas = [out]
  const id = (await c.begin('测试', []))!
  await wait(id, 'short')
  expect((await c.read())!.members[2]!.backAt).toBe(out.resetsAt)
  expect(c.waiting()).toMatchObject([{ title: '「测试」要你选：等不等额度恢复', body: 'Antigravity 的额度用完了。点「等待恢复」，或者点「先由两家评估」。' }])
  expect(await c.settle(id, 'wait')).toBe(true)
  // 选了等，恢复了会自己接着做。
  expect([c.waiting(), (await c.read())!.waiting]).toEqual([[], []])
  await c.shutdown()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const next = start()
    await next.tick()
    await wait(id, 'waiting', next)
    state.quotas = [{ ...out, state: 'low', left: 4 }]
    await vi.advanceTimersByTimeAsync(60_000)
    await wait(id, 'ready', next)
    expect(await calls('独立评估')).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('Claude 明确报额度用完，另两家的成果保留，等待中改选缺席时由 Codex 汇总', async () => {
  const { c, calls, wait } = await fixture({ 独立评估claude: '额度报错' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'short')
  expect(await c.settle(id, 'wait')).toBe(true)
  expect(await c.settle(id, 'without')).toBe(true)
  const ready = await wait(id, 'ready')
  expect(ready.proposal!.absent).toEqual(['claude'])
  expect(ready.merger).toBe('codex')
  expect(await c.revise(id, '再核对一次')).toBe(true)
  await wait(id, item => item.proposal?.version === 2)
  expect((await calls('修改立项书')).map(row => row.agent)).toEqual(['codex-worker'])
  expect((await calls('汇总立项书'))[0].agent).toBe('codex-worker')
  expect(await calls('独立评估')).toHaveLength(3)
})

it('脚本退出码 75 不重试，用户选缺席后保留两份意见', async () => {
  const { c, calls, wait } = await fixture({ '独立评估agy-ask': '用完' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'short')
  await c.settle(id, 'without')
  expect((await wait(id, 'ready')).proposal!.absent).toEqual(['antigravity'])
  expect(await calls('独立评估')).toHaveLength(3)
})

it('一家连续失败两次就缺席，已有两家时仍汇总', async () => {
  const { c, calls, wait } = await fixture({ '独立评估agy-ask': '失败' })
  const id = (await c.begin('测试', []))!
  expect((await wait(id, 'ready')).proposal!.absent).toEqual(['antigravity'])
  expect((await calls('独立评估')).filter(row => row.agent === 'agy-ask')).toHaveLength(2)
})

it('每个阶段仅接收一至五条单独的验收结果，每条最多五十字，修改时按内容和顺序比较', () => {
  const parse = (pass: unknown, old?: Proposal) => proposal({ ...book, changes: ['调整验收标准'], disputes: [], milestones: [{ ...step, pass }, book.milestones[1]] }, settings, {}, old)
  for (const bad of ['原先的一段话', [], [''], ['  '], [false], ['甲', '甲'], ['甲\n乙'], ['字'.repeat(51)], ['甲', '乙', '丙', '丁', '戊', '己']]) {
    expect(() => parse(bad)).toThrow('验收标准')
  }
  const pass = ['字'.repeat(50), '乙', '丙', '丁', '戊']
  const first = parse(pass)
  expect(first.milestones[0]!.pass).toEqual(pass)
  expect(parse([...pass], first).milestones[0]!.changed).toBeUndefined()
  expect(parse([...pass].reverse(), first).milestones[0]!.changed).toBe(true)
  expect(parse(['甲'], first).milestones[0]!.changed).toBe(true)
})

it('汇总两次不合格时说明错误并暂停，继续只重做汇总', async () => {
  const { c, calls, wait, config, notify } = await fixture({ 汇总立项书: { ...book, milestones: [step, { ...step, tasks: 11 }] } })
  const id = (await c.begin('测试', []))!
  expect(await wait(id, item => item.paused)).toMatchObject({ trouble: true, stage: 'meeting' })
  // 停在半路，他不点就不会接着做：提醒、菜单栏、左栏都算。另弹的那一条要说明名单里有，免得弹两次。
  const halted = { title: '「测试」的评估停在半路', body: '这次没评估成，做完的都留着。点「继续评估」接着做。' }
  expect(c.waiting()).toEqual([{ id: `case:${id}:paused:meeting`, key: 'committee:' + id, ...halted }])
  expect((await c.read())!.waiting).toEqual([id])
  expect(notify.mock.calls).toEqual([[id, 'error', halted.title, halted.body, true]])
  expect((await calls('汇总立项书'))[1].task).toContain('tasks')
  await config()
  expect(await c.carryOn(id)).toBe(true)
  await wait(id, 'ready')
  expect(await calls('独立评估')).toHaveLength(3)
  expect(await calls('汇总立项书')).toHaveLength(3)
})

it('汇总和修改都要求逐条验收，标准不合格时重试，修改失败时保留原版', async () => {
  const invalid = { ...book, milestones: [step, { ...step, pass: [] }] }
  const { c, calls, wait, config } = await fixture({ 汇总立项书: invalid })
  const id = (await c.begin('测试', []))!
  await wait(id, item => item.paused)
  await config({ 修改立项书: invalid })
  expect(await c.carryOn(id)).toBe(true)
  const first = await wait(id, 'ready')
  expect(await c.revise(id, '调整验收标准')).toBe(true)
  const after = await wait(id, item => item.reviseFailed)
  expect(after.proposal).toEqual(first.proposal)
  for (const phase of ['汇总立项书', '修改立项书']) {
    const requests = await calls(phase)
    expect(requests[0].task).toContain('每个阶段的 pass 写 1 至 5 条验收标准，每条不超过 50 字')
    expect(requests[0].task).toContain('"pass":[')
    expect(requests[1].task).toContain('阶段验收标准 pass应有1至5项')
  }
})

it('退出时停掉未交回的进程，重启后只补那一家', async () => {
  const { c, start, calls, wait, config } = await fixture({ '独立评估agy-ask': '挂起' })
  const id = (await c.begin('测试', []))!
  await wait(id, item => item.seats.filter(s => s.state === 'done').length === 2)
  await until(async () => expect(await calls('独立评估')).toHaveLength(3))
  await c.shutdown()
  await config()
  const next = start()
  expect((await wait(id, item => item.paused, next)).trouble).toBeUndefined()
  expect(next.waiting()).toMatchObject([{ id: `case:${id}:paused:meeting`, body: '上次退出监控台时停下了，做完的都留着。点「继续评估」接着做。' }])
  expect(await next.carryOn(id)).toBe(true)
  await wait(id, 'ready', next)
  expect((await calls('独立评估')).map(row => row.agent).sort()).toEqual(['agy-ask', 'agy-ask', 'claude', 'codex-worker'])
})

it('搁置后修改，选法仍在就保留。修改失败或中断不覆盖旧版', async () => {
  const { c, wait, config, store, start, notify } = await fixture()
  const id = (await c.begin('测试', []))!
  const first = (await wait(id, 'ready')).proposal!, d = first.disputes[0]!
  expect(await c.pick(id, d.id, d.id)).toBe(false)
  expect(await c.pick(id, d.id, d.options[1]!.id)).toBe(true)
  expect(await c.shelve(id)).toBe(true)
  expect(await c.shelve(id)).toBe(false)
  expect(await c.revise(id, '字'.repeat(501))).toBe(false)
  expect(await c.revise(id, '补上检查')).toBe(true)
  expect(await c.revise(id, '重复')).toBe(false)
  const second = await wait(id, item => item.proposal?.version === 2)
  expect(second.stage).toBe('ready')
  expect(second.proposal!.done[1]).toMatchObject({ changed: true })
  expect(second.picks).toEqual({ [d.id]: d.options[1]!.id })
  expect(await readdir(join(store, id))).toEqual(expect.arrayContaining(['proposal-1.json', 'proposal-2.json']))
  await config({ 修改立项书: '失败' })
  await c.revise(id, '再次修改')
  // 正在改的是助手，不算等他；没改成又轮到他。
  expect([c.waiting(), (await c.read())!.waiting]).toEqual([[], []])
  expect((await wait(id, item => item.reviseFailed)).proposal).toEqual(second.proposal)
  const failed = { title: `「${second.proposal!.title}」的立项书没改成`, body: '还是上一版，你写的修改意见留着。可以点「提出修改」再交一次，或者就按这一版批准。' }
  expect(c.waiting()).toEqual([{ id: `case:${id}:ready:2:failed`, key: 'committee:' + id, ...failed }])
  expect(notify).toHaveBeenLastCalledWith(id, 'error', failed.title, failed.body, true)
  // 搁置着的他先不管，名单里没有，没改成只另弹一次。
  expect(await c.shelve(id)).toBe(true)
  expect(await c.revise(id, '搁着也改改')).toBe(true)
  await wait(id, item => item.reviseFailed)
  expect([c.waiting(), (await c.read())!.waiting]).toEqual([[], []])
  expect(notify).toHaveBeenLastCalledWith(id, 'error', failed.title, failed.body, false)
  await config({ 修改立项书: '挂起' })
  await c.revise(id, '再试')
  expect((await wait(id, item => item.revising)).reviseFailed).toBeUndefined()
  await c.shutdown()
  const restored = await wait(id, item => item.reviseFailed, start())
  expect(restored.proposal).toEqual(second.proposal)
  expect(restored.reviseKept).toBe('再试')
})

it('只允许两个立项同时运行，放弃停进程且只删除自己的目录', async () => {
  const { c, calls, store } = await fixture({ 整理问题: '挂起' })
  const [one, two, three] = await Promise.all(['甲','乙','丙'].map(idea => c.begin(idea, [])))
  expect(three).toBeNull()
  expect((await c.read())!.busy).toBe(true)
  await until(async () => expect(await calls('整理问题')).toHaveLength(2))
  const pid = (await calls('整理问题')).find(row => row.cwd === join(store, one, 'work')).pid
  expect(await c.drop('../')).toBe(false)
  expect(await c.drop(one)).toBe(true)
  expect((await c.read())!.busy).toBe(false)
  expect(() => process.kill(pid, 0)).toThrow()
  expect(await readdir(store)).toEqual([two])
  expect(await c.drop(one)).toBe(false)
})

it('拒绝越界输入、未领用的附件和错误阶段，损坏的立项不影响其余记录', async () => {
  const { c, wait, store, start, home, state } = await fixture(ask)
  expect(await c.begin('字'.repeat(maxGroupText + 1), [])).toBeNull()
  expect(await c.begin('测试', ['../../'])).toBeNull()
  expect(await c.begin('测试', ['00000000-0000-0000-0000-000000000000'])).toBeNull()
  expect(await c.attach({ name: '大文件', bytes: new Uint8Array(maxGroupFileBytes + 1) })).toBe('too-big')
  expect(await c.discard('../')).toBe(false)
  const id = (await c.begin('测试', []))!, bad = (await c.begin('损坏', []))!
  await wait(id, 'asking')
  expect(await c.revise(id, '越界')).toBe(false)
  expect(await c.settle(id, 'without')).toBe(false)
  await c.shutdown()
  const path = join(store, bad, 'case.json')
  await writeFile(path, '{')
  expect(await c.read()).toBeNull()
  const next = start()
  // 坏的那份认不出是哪个项目的，只说有几份。
  expect(await next.read()).toMatchObject({ cases: [{ id }], lost: 1 })
  expect(await readFile(path, 'utf8')).toBe('{')
  expect((await next.read())!.home).toBe(join(home, 'Documents'))
  state.folders = [join(home, '甲', '一'), join(home, '乙', '二'), join(home, '乙', '三')]
  await mkdir(join(home, '乙', 'ABC'), { recursive: true })
  expect(await next.checkName('abc', id)).toBe('taken')
  expect(await next.checkName('abcd', id)).toBe('ok')
  for (const name of ['', '../', 'a b', '2026年', '字'.repeat(21)]) {
    expect(nameProblem(name)).toBeTruthy()
    expect(await next.checkName(name, id)).toBe('taken')
  }
})

it('关闭 Claude、分工不支持或任一脚本缺失时隐藏入口', async () => {
  const { c, state, bin } = await fixture()
  state.off = true
  expect(await c.read()).toBeNull()
  state.off = false
  state.supported = false
  expect(await c.read()).toBeNull()
  state.supported = true
  for (const name of ['codex-worker', 'agy-ask']) {
    await rm(join(bin, name))
    expect(await c.read()).toBeNull()
    command(join(bin, name), script)
  }
})

it('不能开会时已有立项照常能看并说明原因，要叫人评估或建项目的动作都不做', async () => {
  const { c, state, wait, bin, config, calls } = await fixture({ 整理问题: { questions: [{ text: '谁使用', options: ['个人', '团队'] }] } })
  const asking = (await c.begin('另一项', []))!
  await wait(asking, 'asking')
  await config()
  const id = (await c.begin('整理', []))!
  const { proposal: p } = await wait(id, 'ready')
  const count = (await calls('独立评估')).length
  const refused = async () => {
    expect(await c.begin('再来一项', [])).toBeNull()
    expect(await c.meet(asking, {})).toBe(false)
    expect(await c.revise(id, '改一下')).toBe(false)
    expect(await c.approve(id, '资料册', (await c.read())!.home)).toBe(false)
  }
  state.closed = ['codex', 'antigravity']
  let now = (await c.read())!
  expect(now.blocked).toBe('agents')
  expect(now.cases.map(item => item.id).sort()).toEqual([asking, id].sort())
  expect(now.cases.find(item => item.id === id)!.proposal).toEqual(p)
  expect(now.models.claude.length).toBeGreaterThan(0)
  await refused()
  state.closed = []
  for (const name of ['codex-worker', 'agy-ask']) {
    await rm(join(bin, name))
    expect(await c.read()).toMatchObject({ blocked: 'tools', cases: [{}, {}] })
    await refused()
    command(join(bin, name), script)
  }
  // 分工读不出来也一样：立项不消失，只是给不出模型清单。
  const read = vi.spyOn(Reflect.get(c, 'options').roles, 'read').mockResolvedValue(null)
  Reflect.set(c, 'seen', undefined)
  now = (await c.read())!
  expect(now).toMatchObject({ blocked: 'tools', models: { claude: [], codex: [], antigravity: [] }, cases: [{}, {}] })
  expect(now.members.map(member => member.agent)).toEqual(['claude', 'codex', 'antigravity'])
  read.mockRestore()
  Reflect.set(c, 'seen', undefined)
  expect((await c.read())!.blocked).toBeUndefined()
  expect((await calls('独立评估')).length).toBe(count)
  // 关掉 Claude 时整个调度都停用，入口照旧不出现。
  state.off = true
  expect(await c.read()).toBeNull()
})

it('额度用完但读不到恢复时间时，成员也标成用完，不当成能参加', async () => {
  const { c, state } = await fixture()
  state.quotas = [{ agent: 'codex', state: 'out', left: 0, window: '5h' } as AgentQuota, out]
  expect((await c.read())!.members.map(({ agent, out, backAt }) => ({ agent, out, backAt }))).toEqual([
    { agent: 'claude', out: undefined, backAt: undefined }, { agent: 'codex', out: true, backAt: undefined },
    { agent: 'antigravity', out: true, backAt: out.resetsAt }])
})

it('问题不合格先暂停，继续时重整问题。两家失败只补没写成的两家', async () => {
  const { c, calls, wait, config } = await fixture({ 整理问题: { questions: [{ text: '问题', options: ['一个'] }] } })
  const id = (await c.begin('测试', []))!
  expect(await wait(id, item => item.paused)).toMatchObject({ stage: 'preparing', trouble: true })
  expect(await calls('整理问题')).toHaveLength(2)
  await config({ '独立评估agy-ask': '失败', '独立评估codex-worker': '失败' })
  expect(await c.carryOn(id)).toBe(true)
  expect(await wait(id, item => item.paused)).toMatchObject({ stage: 'meeting', trouble: true })
  expect(await calls('独立评估')).toHaveLength(5)
  await config()
  expect(await c.carryOn(id)).toBe(true)
  await wait(id, 'ready')
  expect(await calls('独立评估')).toHaveLength(7)
  expect(await calls('整理问题')).toHaveLength(3)
})

it('汇总时用完额度，改由另一家汇总时保留三份原话', async () => {
  const { c, calls, wait } = await fixture({ 汇总立项书claude: '额度报错' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'short')
  expect(await c.settle(id, 'without')).toBe(true)
  const item = await wait(id, 'ready')
  expect(item.proposal!.opinions).toHaveLength(3)
  expect((await calls('汇总立项书')).map(row => row.agent)).toEqual(['claude', 'codex-worker'])
  expect(await calls('独立评估')).toHaveLength(3)
})

it('修改后删除的选法不再保留，里程碑和完成日据实标记', async () => {
  const { c, wait } = await fixture({ 修改立项书: { ...book, disputes: [], changes: ['缩小范围'], milestones: [step, { ...step, title: '只交付样稿', wait: 20, waitFor: '等待备案' }] } })
  const id = (await c.begin('测试', []))!
  const d = (await wait(id, 'ready')).proposal!.disputes[0]!
  expect(await c.pick(id, d.id, d.options[0]!.id)).toBe(true)
  expect(await c.revise(id, '缩小范围')).toBe(true)
  const second = await wait(id, item => item.proposal?.version === 2)
  expect(second.picks).toEqual({})
  expect(second.proposal!.milestones.map(m => m.changed)).toEqual([undefined, true])
  expect(second.proposal!.days).toEqual({ smooth: 23, steady: 25, changed: true })
  expect(second.proposal!.milestones.map(m => m.wait)).toEqual([undefined, { days: 20, why: '等待备案' }])
})

const minute = 60_000
it('Codex 退出码为 1 时从事件末尾认出额度。读不到用量每半小时只补它一次，重启不重置间隔', async () => {
  const { c, state, wait, start, calls, asked, config } = await fixture({ '独立评估codex-worker': '用完' })
  const id = (await c.begin('测试', []))!
  const short = await wait(id, 'short')
  expect(short.missing).toEqual(['codex'])
  expect(canGoWithout(short)).toBe(true)
  expect(await calls('独立评估')).toHaveLength(3)
  expect(await c.settle(id, 'wait')).toBe(true)
  state.now += 29 * minute
  await c.tick()
  expect((await c.read())!.cases[0]!.stage).toBe('waiting')
  state.now += minute
  await c.tick()
  const waiting = await wait(id, 'waiting')
  expect(waiting.seats.filter(s => s.state === 'done')).toHaveLength(2)
  expect(await calls('独立评估')).toHaveLength(4)
  await c.shutdown()
  state.now += 29 * minute
  const next = start()
  await next.tick()
  expect((await next.read())!.cases[0]!.stage).toBe('waiting')
  expect(await calls('独立评估')).toHaveLength(4)
  expect(asked()).toEqual(['short'])
  await config()
  state.now += minute
  await next.tick()
  await wait(id, 'ready', next)
  expect((await calls('独立评估')).slice(3).map(row => row.agent)).toEqual(['codex-worker', 'codex-worker'])
  expect(asked()).toEqual(['short', 'ready'])
})

it('整理问题时额度不明不提前重跑，再次用完静候，正常读数一到立即继续', async () => {
  const { c, state, wait, calls, asked, config } = await fixture({ 整理问题: '额度报错' })
  const id = (await c.begin('测试', []))!
  expect((await wait(id, 'short')).missing).toEqual(['claude'])
  expect(await c.settle(id, 'wait')).toBe(true)
  state.now += minute
  await c.tick()
  expect((await c.read())!.cases[0]!.stage).toBe('waiting')
  state.now += 29 * minute
  await c.tick()
  await wait(id, 'waiting')
  expect(await calls('整理问题')).toHaveLength(2)
  expect(asked()).toEqual(['short'])
  state.quotas = [{ ...out, agent: 'claude', state: 'ok', left: 80 }]
  state.now += minute
  await c.tick()
  await wait(id, 'waiting')
  expect(await calls('整理问题')).toHaveLength(3)
  expect(asked()).toEqual(['short'])
  // 读数说还有、试了却仍用完：不能每分钟白试一次。
  state.now += minute
  await c.tick()
  expect(await calls('整理问题')).toHaveLength(3)
  await config(ask)
  state.now += 29 * minute
  await c.tick()
  await wait(id, 'asking')
  expect(await calls('整理问题')).toHaveLength(4)
  expect((await c.read())!.members[0]!.backAt).toBeUndefined()
})

it('两家用完不能缺席。恢复一家后更新缺席名单，明确用完的一家即使超过半小时也不试跑', async () => {
  const { c, state, wait, calls } = await fixture()
  state.quotas = [out, { ...out, agent: 'codex' }]
  const id = (await c.begin('测试', []))!
  expect(canGoWithout(await wait(id, 'short'))).toBe(false)
  expect(await c.settle(id, 'without')).toBe(false)
  expect(await c.settle(id, 'wait')).toBe(true)
  state.quotas = [out, { ...out, agent: 'codex', state: 'ok', left: 60 }]
  state.now += 31 * minute
  await c.tick()
  const waiting = await wait(id, 'waiting')
  expect(waiting.missing).toEqual(['antigravity'])
  expect(canGoWithout(waiting)).toBe(true)
  expect(await calls('独立评估')).toHaveLength(0)
  expect(await c.settle(id, 'without')).toBe(true)
  expect((await wait(id, 'ready')).proposal!.absent).toEqual(['antigravity'])
})

it('Codex 负责汇总时从错误日志识别额度，不能再让它缺席。恢复后只补汇总', async () => {
  const { c, state, wait, calls, config, asked } = await fixture({ 汇总立项书claude: '额度报错', '汇总立项书codex-worker': '错误日志用完' })
  const id = (await c.begin('测试', []))!
  expect(canGoWithout(await wait(id, 'short'))).toBe(true)
  expect(await c.settle(id, 'without')).toBe(true)
  const short = await wait(id, 'short')
  expect(short).toMatchObject({ missing: ['codex'], merger: 'codex' })
  expect(canGoWithout(short)).toBe(false)
  expect(await c.settle(id, 'without')).toBe(false)
  expect(await c.settle(id, 'wait')).toBe(true)
  state.now += 30 * minute
  await c.tick()
  await wait(id, 'waiting')
  expect(asked()).toEqual(['short', 'short'])
  await config()
  state.quotas = [{ ...out, agent: 'codex', state: 'ok', left: 40 }]
  await c.tick()
  expect((await wait(id, 'ready')).merger).toBe('codex')
  expect(await calls('独立评估')).toHaveLength(3)
  expect((await calls('汇总立项书')).map(row => row.agent)).toEqual(['claude', 'codex-worker', 'codex-worker', 'codex-worker'])
})

it('改选只动受影响的阶段和之后的日期，等待、最晚日期和费用按所选重算，推荐的不重复计', () => {
  const at = (id: string, day: number, wait?: { days: number; why: string }) => ({ id, title: id, see: '', pass: ['确认页面'], day, ...(wait && { wait }) })
  const way = (id: string, days: number, wait: number, cost: number, more = {}) => ({ id, title: id, effect: '', by: [], days, wait, ...(wait && { waitFor: id }), cost, ...more })
  const plan = { cost: 45, days: { smooth: 55, steady: 58 }, milestones: [at('样稿', 1), at('整理', 3), at('上线', 25, { days: 20, why: '备案' }), at('试用', 55, { days: 29, why: '试用' })],
    disputes: [{ id: '放哪', question: '', step: 3, options: [way('免费', 1, 0, 0), way('备案', 2, 20, 35, { recommended: true }), way('审核', 4, 25, 60)] }] } as unknown as Proposal
  expect(schedule(plan, {})).toEqual({ days: [1, 3, 25, 55], waits: [undefined, undefined, { days: 20, why: '备案' }, { days: 29, why: '试用' }], smooth: 55, steady: 59, cost: 45 })
  expect(schedule(plan, { 放哪: '备案' })).toEqual(schedule(plan, {}))
  expect(schedule(plan, { 放哪: '免费' })).toEqual({ days: [1, 3, 4, 34], waits: [undefined, undefined, undefined, { days: 29, why: '试用' }], smooth: 34, steady: 37, cost: 10 })
  expect(schedule(plan, { 放哪: '审核' })).toEqual({ days: [1, 3, 32, 62], waits: [undefined, undefined, { days: 25, why: '审核' }, { days: 29, why: '试用' }], smooth: 62, steady: 67, cost: 70 })
  // 阶段里原本就要等的保留，只换掉选法要等的那部分。
  plan.milestones[2]!.wait = { days: 22, why: '备案和上架' }
  expect(schedule(plan, { 放哪: '审核' }).waits[2]).toEqual({ days: 27, why: '备案和上架、审核' })
})

it('同一阶段有两处分歧时，先合计差额再算日期，和先后顺序无关', () => {
  const at = (id: string, day: number) => ({ id, title: id, see: '', pass: ['确认页面'], day })
  const way = (id: string, days: number, more = {}) => ({ id, title: id, effect: '', by: [], days, wait: 0, cost: 0, ...more })
  const less = { id: '少', question: '', step: 2, options: [way('三天', 3, { recommended: true }), way('一天', 1)] }
  const more = { id: '多', question: '', step: 2, options: [way('一天', 1, { recommended: true }), way('三天', 3)] }
  const days = (disputes: object[]) => schedule({ cost: 0, milestones: [at('样稿', 1), at('上线', 2)], disputes } as unknown as Proposal, { 少: '一天', 多: '三天' }).days
  expect(days([less, more])).toEqual([1, 2])
  expect(days([more, less])).toEqual([1, 2])
})

it('设置里关掉的助手不参会、不收资料；开会中途关掉也不再叫它，只剩一家时不能立项', async () => {
  const { c, calls, state, wait } = await fixture({ 汇总立项书: { ...book, disputes: [] } })
  state.closed = ['codex']
  expect((await c.read())!.members.map(m => m.off)).toEqual([undefined, true, undefined])
  const id = (await c.begin('资料册', []))!
  const item = await wait(id, 'ready')
  expect(item.seats.map(s => s.state)).toEqual(['done', 'absent', 'done'])
  expect(item.proposal!.absent).toEqual(['codex'])
  expect((await calls('独立评估')).map(row => row.agent).sort()).toEqual(['agy-ask', 'claude'])
  state.closed = ['codex', 'antigravity']
  // 已经有立项记录：不能开新会，但以前的照常能看，不再整个消失。
  expect(await c.read()).toMatchObject({ blocked: 'agents', cases: [{ id }] })
  expect(await c.begin('资料册', [])).toBeNull()
  state.closed = []
  const next = (await c.begin('资料册二', []))!
  state.closed = ['antigravity']
  expect((await wait(next, 'ready')).proposal!.absent).toEqual(['antigravity'])
  expect((await calls('独立评估')).filter(row => row.agent === 'agy-ask')).toHaveLength(1)
})

it('岗位只配给开着的助手：立项书以后关掉的，不能再添加或改派，也不能带着批准', async () => {
  const { c, state, wait } = await fixture({ 汇总立项书: { ...book, disputes: [] } })
  const id = (await c.begin('资料册', []))!
  const bots = (await wait(id, 'ready')).proposal!.bots
  expect(bots.map(b => b.agent)).toEqual(['claude', 'codex', 'antigravity'])
  state.closed = ['codex']
  expect((await c.read())!.models.codex).toEqual([])
  expect(await c.approve(id, '资料册', (await c.read())!.home)).toBe(false)
  expect(await c.setBot(id, 'review', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe(false)
  // 功能开发换成 Antigravity 后，审查避开同一家；测试原来默认 Codex，也换成开着的。
  for (const kind of ['backend', 'review']) expect(await c.setBot(id, kind, 'remove')).toBe(true)
  for (const kind of ['backend', 'review', 'test']) expect(await c.setBot(id, kind, 'add')).toBe(true)
  const after = (await c.read())!.cases.find(item => item.id === id)!.proposal!
  expect(after.bots.map(b => [b.kind, b.agent, b.model])).toEqual([['lead', 'claude', 'opus'], ['backend', 'antigravity', 'gemini-4-carbon'], ['review', 'claude', ''], ['test', 'antigravity', 'gemini-4-carbon']])
})

it('关着一家时写的立项书，岗位和备选岗位都不配给它', () => {
  const closed = { ...settings, models: { ...settings.models, codex: [] } }
  const p = proposal({ ...book, disputes: [] }, closed, { antigravity: {} } as never)
  expect([...p.bots, ...p.spares].filter(b => b.agent === 'codex')).toEqual([])
  expect(p.bots.map(b => b.agent)).toEqual(['claude', 'antigravity', 'claude'])
})

it('修改立项书的途中关掉一家，改好的这一版不再把岗位配给它；批准途中关掉也不放行', async () => {
  const { c, state, wait } = await fixture({ 汇总立项书: { ...book, disputes: [] }, 修改立项书: { ...book, disputes: [], changes: ['改'] } })
  const id = (await c.begin('资料册', []))!
  await wait(id, 'ready')
  const home = (await c.read())!.home
  // 批准时要先看文件夹，就在这一步关掉。
  const folders = vi.spyOn(state, 'folders', 'get').mockImplementation(() => { state.closed = ['codex']; return [] })
  expect(await c.approve(id, '资料册', home)).toBe(false)
  expect(folders).toHaveBeenCalled()
  folders.mockRestore()
  state.closed = []
  expect(await c.revise(id, '改一下')).toBe(true)
  state.closed = ['codex']
  const after = await wait(id, item => item.proposal?.version === 2)
  expect([...after.proposal!.bots, ...after.proposal!.spares].filter(b => b.agent === 'codex')).toEqual([])
})

it.each([['claude', 'opus', 'default', 'model 填 opus'], ['codex', '', '', undefined]])('批准时选的总负责和界面模型带进新项目群（界面用 %s）', async (agent, model, effort, told) => {
  const { c, id, name, dir, host, key, wait } = await building()
  expect(await c.setBot(id, 'lead', { agent: 'claude', model: 'fable', effort: 'default' })).toBe(true)
  expect(await c.setBot(id, 'ui', 'add')).toBe(true)
  expect(await c.setBot(id, 'ui', { agent: agent as 'claude', model, effort })).toBe(true)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  const { args } = await until(async () => (await host.calls())[0]!)
  expect(args[args.indexOf('--model') + 1]).toBe('fable')
  expect(/model 填 \w+/u.exec(args[args.indexOf('--append-system-prompt') + 1]!)?.[0]).toBe(told)
  expect(JSON.parse(await readFile(join(host.store, 'groups.json'), 'utf8'))[key].models).toEqual({ lead: { model: 'fable', effort: 'default' }, ui: agent === 'claude' ? { model, effort } : { model: 'default', effort: 'default' } })
})

it('同一笔费用或同一段等待写进两处分歧时要求合并，不让改选多算', () => {
  const parse = (cost: number, wait: number, a: object, b = a) => proposal({ ...book, cost, milestones: [step, { ...step, title: '上线', wait, waitFor: '备案' }],
    disputes: [a, b].map((more, i) => ({ question: '分歧' + i, step: 2, options: [{ ...option, recommended: true, ...more }, { ...option, title: '其他' }] })) }, settings, { codex: {} } as never)
  expect(() => parse(45, 0, { cost: 45 })).toThrow('合并成一处')
  expect(() => parse(0, 20, { wait: 20, waitFor: '备案' })).toThrow('合并成一处')
  // 选了就整段不做的，阶段会空着留在计划里，要写进相邻阶段。
  expect(() => parse(0, 0, { days: 0 })).toThrow('选法的 days应为1至30的整数')
  expect(parse(90, 0, { cost: 45 }).disputes.map(d => d.step)).toEqual([2, 2])
  expect(parse(0, 20, { wait: 20, waitFor: '备案' }, {}).disputes[0]!.options[0]).toMatchObject({ wait: 20, waitFor: '备案' })
})

it('额度过期后要联网取，页面先看到上次的，取到新的再通知', async () => {
  const { c, state, changed, slow } = await fixture()
  await c.read()
  state.quotas = [out]
  const release = slow()
  expect((await c.read())!.members.every(m => m.backAt === undefined)).toBe(true)
  changed.mockClear()
  release()
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  expect((await c.read())!.members.find(m => m.agent === out.agent)!.backAt).toBe(out.resetsAt)
})

it('事件开头的额度字样不会掩盖后面的普通失败', async () => {
  const { c, wait, calls } = await fixture({ '独立评估codex-worker': '早期错误', 汇总立项书: { ...book, disputes: [] } })
  const id = (await c.begin('测试', []))!
  expect((await wait(id, 'ready')).proposal!.absent).toEqual(['codex'])
  expect((await calls('独立评估')).filter(row => row.agent === 'codex-worker')).toHaveLength(2)
})

it('修改途中 Claude 额度用完自动交给 Codex。两家都用完时保留原话，重启后重新提交清掉', async () => {
  const { c, wait, config, calls, start } = await fixture({ 修改立项书claude: '额度报错' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  expect(await c.revise(id, '先修改范围')).toBe(true)
  const second = await wait(id, item => item.proposal?.version === 2)
  expect((await calls('修改立项书')).map(row => row.agent)).toEqual(['claude', 'codex-worker'])
  expect((await calls('修改立项书'))[1].task).toContain('先修改范围')
  await config({ 修改立项书claude: '额度报错', '修改立项书codex-worker': '用完' })
  const text = '  再修改花费。\n保留范围。'
  expect(await c.revise(id, text)).toBe(true)
  const failed = await wait(id, item => item.reviseFailed)
  expect(failed.reviseKept).toBe(text)
  expect(failed.proposal).toEqual(second.proposal)
  expect(await calls('修改立项书')).toHaveLength(4)
  await c.shutdown()
  const next = start()
  expect((await wait(id, 'ready', next)).reviseKept).toBe(text)
  await config()
  expect(await next.revise(id, text)).toBe(true)
  const submitted = (await next.read())!.cases[0]!
  expect(submitted.reviseKept).toBeUndefined()
  expect(submitted.reviseFailed).toBeUndefined()
  expect((await wait(id, item => item.proposal?.version === 3, next)).reviseKept).toBeUndefined()
})

it('连续修改不同岗位只更新各自字段，用户选的同家冲突重启后保留，增删以最新名单为准', async () => {
  const { c, wait, start } = await fixture()
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  const choice = { agent: 'claude', model: '', effort: '' }
  expect(await Promise.all([c.setBot(id, 'backend', choice), c.setBot(id, 'review', choice), c.setBot(id, 'test', 'add'),
    c.setBot(id, 'test', choice), c.setBot(id, 'test', 'add')])).toEqual([true, true, true, true, false])
  for (const change of [null, '换人', { ...choice, effort: '无效' }, { ...choice, model: '无效' }, { ...choice, write: true }]) {
    expect(await c.setBot(id, 'review', change)).toBe(false)
  }
  expect(await c.setBot(id, '未知', 'add')).toBe(false)
  expect(await c.setBot(id, 'lead', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe(false)
  await c.shutdown()
  const next = start()
  const p = (await wait(id, 'ready', next)).proposal!
  expect(p.bots.slice(1).map(b => [b.kind, b.agent, b.model, b.write])).toEqual([
    ['backend', 'claude', '', true], ['review', 'claude', '', false], ['test', 'claude', '', true],
  ])
  expect(await next.setBot(id, 'test', 'remove')).toBe(true)
  expect(await next.setBot(id, 'test', 'remove')).toBe(false)
  expect((await wait(id, 'ready', next)).proposal!.spares.some(b => b.kind === 'test')).toBe(true)
})

async function building(pick = true) {
  const host = await setup([]), groups = host.open()
  const data = await fixture({ 汇总立项书: { ...book, risks: [{ text: '质量下降。', plan: '核对' }], skip: ['不做推送'], goal: '整理 | 资料\n按 *类型* 查找',
    disputes: [{ question: '如何保存', step: 2, options: [{ ...option, recommended: true, days: 1, cost: 2 },
      { ...option, title: '在线', effect: '多端可用', days: 4, cost: 7 }] }] } }, groups)
  const { c, home, state, wait } = data
  const gitConfig = join(home, '.gitconfig'), root = join(home, 'Documents'), name = '资料册', dir = join(root, name)
  const identity = '[user]\nname = 测试\nemail = test@example.com\n'
  await mkdir(root)
  await writeFile(gitConfig, identity)
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig)
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(key, undefined)
  clean.push(async () => { vi.unstubAllEnvs(); await groups.shutdown() })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: home } }).trim()
  state.now = new Date(2026, 11, 29, 12).getTime()
  const id = (await c.begin('整理', []))!, ready = await wait(id, 'ready'), dispute = ready.proposal!.disputes[0]!
  if (pick) expect(await c.pick(id, dispute.id, dispute.options[1]!.id)).toBe(true)
  return { ...data, host, groups, name, dir, git, gitConfig, identity, id, dispute, list: join(root, 'README.md'),
    path: join(data.store, id, 'case.json'), key: 'dir:' + dir, broken: () => wait(id, item => item.build?.broken) }
}

it('搁置后确认两次只建一个项目，先保存批准再逐步通知，日期和费用按所选分歧，向新群下达首项任务', async () => {
  const { c, name, dir, path, id, key, git, gitConfig, identity, list, host, groups, notify, wait, changed, start, state } = await building()
  const table = '开头\r\n|名称|项目|\r\n|---|---|\r\n\r\n| 项目 | 说明 | 日期 |\r\n| :--- | --- | ---: |\r\n| 旧 | a\\|b |  |\r\n'
  const tail = '\r\n项目 | 说明\r\n---|---\r\n末尾'
  await writeFile(list, table + tail)
  expect(await c.shelve(id)).toBe(true)
  const seen: number[] = []
  changed.mockImplementation(() => {
    const item = JSON.parse(readFileSync(path, 'utf8'))
    if (item.build) seen.push(item.build.done)
  })
  expect(c.forGroup(key)).toBeUndefined()
  const say = vi.spyOn(groups, 'say')
  expect(await Promise.all([c.approve(id, name, dirname(dir)), c.approve(id, name, dirname(dir))])).toEqual([true, false])
  const built = await wait(id, 'started')
  expect(built.approved).toEqual({ at: state.now, name, dir, step: 0, key })
  expect(c.stageOf(key)!.approved.progress).toEqual({ version: 1, passed: [], started: { 0: id + ':' + state.now } })
  expect(built.build).toEqual({ done: 5 })
  expect(seen).toEqual([0, 1, 2, 3, 4, 5])
  expect(notify).toHaveBeenLastCalledWith(key, 'done', expect.stringContaining(name), expect.stringContaining('样稿'))
  const product = await readFile(join(dir, '产品说明.md'), 'utf8')
  expect(built.proposal!.milestones.map(m => m.pass)).toEqual(book.milestones.map(m => m.pass))
  expect(product).toContain('## 成功标准\n\n- 找到资料\n\n## 本期不做')
  const blocks = product.split('   - 验收标准\n').slice(1)
  expect(blocks.map(block => block.split('\n').filter(line => line.startsWith('     - ')).map(line => line.slice(7))))
    .toEqual(book.milestones.map(m => m.pass))
  const match = c.forGroup(key)!
  expect(match).toEqual({ proposal: built.proposal, step: 0 })
  match.proposal.milestones[0]!.pass.pop()
  expect(c.forGroup(key)!.proposal.milestones[0]!.pass).toEqual(step.pass)
  expect(c.forGroup(key + '其他')).toBeUndefined()
  expect(schedule(built.proposal!, built.picks)).toEqual({ days: [1, 7], waits: [undefined, undefined], smooth: 7, steady: 12, cost: 14 })
  for (const text of ['资料册', '整理 | 资料', '找到资料', '不做推送', '2026年12月30日', '查看样稿', '展示页面',
    '预计完成：2027年1月5日', '最晚完成：2027年1月10日', '如何保存 — 在线（多端可用）', '约 14 元', '质量下降。\n  应对措施：核对', '说明书',
    '3 个岗位', 'Claude Code', 'Codex', 'Antigravity', '甲模型（alpha）', '乙模型（gemini-4-carbon）', '思考强度 深', '只读', '可修改本项目，其余沿用 Claude 现有权限', '核对结果']) expect(product).toContain(text)
  const rules = await readFile(join(dir, 'AGENTS.md'), 'utf8')
  for (const text of ['不做推送', '花钱', '创建密钥', '对外发送消息', '变更权限', '正式发布', '用户']) expect(rules).toContain(text)
  expect(rules.startsWith('开工前先读「产品说明.md」，目标、阶段和验收标准以它为准。岗位分工以项目群里最新的安排为准。\n')).toBe(true)
  expect(rules).not.toContain('核对结果')
  expect(await readFile(join(dir, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n')
  expect(await readFile(join(dir, '.gitignore'), 'utf8')).toContain('.env')
  expect(git('log', '--format=%an <%ae>')).toBe('测试 <test@example.com>')
  expect(git('-c', 'core.quotePath=false', 'ls-tree', '--name-only', 'HEAD').split('\n')).toEqual(['.gitignore', 'AGENTS.md', 'CLAUDE.md', '产品说明.md'])
  expect(git('status', '--porcelain')).toBe('')
  expect(git('remote')).toBe('')
  expect(await readFile(gitConfig, 'utf8')).toBe(identity)
  expect(await readFile(list, 'utf8')).toBe(table + '| 资料册 | 整理 \\| 资料 按 \\*类型\\* 查找 |  |\r\n' + tail)
  expect((await groups.groups())!.groups.map(group => group.key)).toEqual([key])
  expect(say).toHaveBeenCalledWith(key, expect.stringContaining('请按「产品说明.md」做第一阶段：查看样稿。做完给我看，我确认前不写后台，也不进入下一阶段。'), undefined, [], false, '', id + ':' + state.now)
  await until(async () => expect(await host.texts()).toHaveLength(1))
  const [words] = await host.texts()
  const criteria = words!.split('做到什么算完\n')[1]!.split('\n\n')[0]!
  expect(criteria.split('\n')).toEqual(step.pass.map(text => '- ' + text))
  expect(words).not.toContain(book.milestones[1]!.pass[0])
  expect(words).toContain('逐条说明结果和依据')
  expect(words).toContain('没有依据的请如实写明“没法核对”')
  expect(words).toContain('另外在项目根目录写好「项目命令.json」里的自动检查')
  for (const text of ['产品说明.md', '不做推送', '岗位分工', '核对结果', '甲模型（alpha）', '思考强度 深', '可修改本项目，其余沿用 Claude 现有权限']) expect(words).toContain(text)
  expect(await c.drop(id)).toBe(false)
  expect(await c.shelve(id)).toBe(false)
  expect(await c.revise(id, '重写')).toBe(false)
  expect(await c.setBot(id, 'ui', 'add')).toBe(false)
  expect(await c.resume(id)).toBe(false)
  await c.shutdown()
  const restarted = start()
  await restarted.initialize()
  expect(restarted.forGroup(key)).toEqual({ proposal: built.proposal, step: 0 })
  expect((await restarted.read())!.cases[0]).toMatchObject({ stage: 'started', approved: { key } })
  await restarted.shutdown()
  const saved = JSON.parse(await readFile(path, 'utf8'))
  saved.approved.step = 1
  await writeFile(path, JSON.stringify(saved))
  const later = start()
  await later.initialize()
  expect(later.forGroup(key)?.step).toBe(1)
})

it('拒绝未决分歧、同家开发和审查、修改中、无效名称、临时重名和不可用脚本', async () => {
  const { c, id, name, dir, state, dispute, config, bin } = await building(false)
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
  await c.pick(id, dispute.id, dispute.options[0]!.id)
  await c.setBot(id, 'review', { agent: 'codex', model: 'alpha', effort: 'high' })
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
  await c.setBot(id, 'review', { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'high' })
  expect(await c.approve(id, '../项目', dirname(dir))).toBe(false)
  expect(await c.checkName(name, id)).toBe('ok')
  await mkdir(dir)
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
  expect(await readdir(dir)).toEqual([])
  state.off = true
  expect(await c.approve(id, '项目', dirname(dir))).toBe(false)
  state.off = false
  await rename(join(bin, 'agy-ask'), join(bin, '停用'))
  expect(await c.approve(id, '项目', dirname(dir))).toBe(false)
  await rename(join(bin, '停用'), join(bin, 'agy-ask'))
  await config({ 修改立项书: '挂起' })
  expect(await c.revise(id, '修改')).toBe(true)
  expect(await c.approve(id, '项目', dirname(dir))).toBe(false)
})

it('批准落盘后目录被抢占，继续也不接管；移走冲突后完成，清单不存在时跳过', async () => {
  const { c, id, name, dir, path, changed, broken, wait, list, state, bin } = await building()
  let initial
  changed.mockImplementationOnce(() => {
    initial = JSON.parse(readFileSync(path, 'utf8'))
    mkdirSync(dir)
  })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toEqual({ done: 0, broken: 'occupied' })
  expect(initial).toMatchObject({ stage: 'building', approved: { dir, step: 0, name }, build: { done: 0 } })
  expect(await c.resume(id)).toBe(true)
  expect((await broken()).build).toEqual({ done: 0, broken: 'occupied' })
  expect(await readdir(dir)).toEqual([])
  await writeFile(join(dir, '原件'), '保留')
  expect(await c.resume(id)).toBe(true)
  await broken()
  expect(await readdir(dir)).toEqual(['原件'])
  await rename(dir, dir + '原有')
  state.off = true
  expect(await c.resume(id)).toBe(false)
  state.off = false
  await rename(join(bin, 'codex-worker'), join(bin, '停用'))
  expect(await c.resume(id)).toBe(false)
  await rename(join(bin, '停用'), join(bin, 'codex-worker'))
  expect(await Promise.all([c.resume(id), c.resume(id)])).toEqual([true, false])
  await wait(id, 'started')
  await expect(stat(list)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('缺少提交身份断在规则，重开只提交生成的文件并保留手改内容；一列表头不多写列', async () => {
  const { c, id, name, dir, gitConfig, git, identity, start, list, broken, wait, path } = await building()
  await writeFile(list, '|项目|\n|---|')
  await writeFile(gitConfig, '')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toEqual({ done: 1, broken: 'identity' })
  expect(c.waiting()).toEqual([{ id: `case:${id}:broken:1:identity`, key: 'committee:' + id, title: `「${name}」没建成，停在半路`, body: '打开看看停在哪一步，处理好以后点「继续创建」。' }])
  expect((await c.read())!.waiting).toEqual([id])
  await c.shutdown()
  const product = join(dir, '产品说明.md')
  await writeFile(product, '用户改过的内容')
  await writeFile(join(dir, '其他文件'), '保留')
  git('add', '其他文件')
  await writeFile(gitConfig, identity)
  expect(JSON.parse(await readFile(path, 'utf8')).proposal.bots.find((b: { model: string }) => b.model === 'alpha').modelName).toBe('甲模型')
  const next = start()
  expect((await next.read())!.cases[0]?.build?.broken).toBe('identity')
  expect(next.waiting()).toHaveLength(1)
  expect(await next.resume(id)).toBe(true)
  expect(next.waiting()).toEqual([])
  await wait(id, 'started', next)
  expect(await readFile(product, 'utf8')).toBe('用户改过的内容')
  expect(git('-c', 'core.quotePath=false', 'diff', '--cached', '--name-only')).toBe('其他文件')
  expect(git('rev-list', '--count', 'HEAD')).toBe('1')
  expect(await readFile(list, 'utf8')).toBe('|项目|\n|---|\n| 资料册 |')
})

it('清单不可写时停在第三步；目录被替换后拒绝继续，恢复后跳过无关表格', async () => {
  const { c, id, name, dir, list, broken, wait } = await building()
  await writeFile(list, '| 项目 |\n| --- |\n')
  await mkdir(list + '.lock')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toEqual({ done: 2, broken: 'other' })
  await rename(dir, dir + '备份')
  await mkdir(dir)
  await rm(list + '.lock', { recursive: true })
  const text = '名称 | 项目\n--- | ---\n甲 | 乙\n'
  await writeFile(list, text)
  expect(await c.resume(id)).toBe(true)
  expect((await broken()).build).toEqual({ done: 2, broken: 'occupied' })
  await rm(dir, { recursive: true })
  await rename(dir + '备份', dir)
  expect(await c.resume(id)).toBe(true)
  await wait(id, 'started')
  expect(await readFile(list, 'utf8')).toBe(text)
})

it('群已登记但进度未保存，继续时不重复登记或写入长期要求', async () => {
  const { c, id, name, dir, groups, broken, wait, key, store } = await building()
  const register = groups.registerProject.bind(groups)
  vi.spyOn(groups, 'registerProject').mockImplementationOnce(async (...args) => {
    await register(...args)
    throw new Error('登记后中断，输入为整理')
  })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toEqual({ done: 3, broken: 'other' })
  const folder = join(store, id)
  const records = (await readdir(folder)).filter(file => /^build-error-.*\.txt$/u.test(file))
  expect(records).toHaveLength(1)
  const detail = await readFile(join(folder, records[0]!), 'utf8')
  expect(detail).toContain('Error: 登记后中断')
  expect(detail).not.toContain('整理')
  expect((await stat(join(folder, records[0]!))).mode & 0o777).toBe(0o600)
  expect(await readFile(join(folder, 'case.json'), 'utf8')).not.toContain('登记后中断')
  expect(await c.resume(id)).toBe(true)
  await wait(id, 'started')
  expect((await groups.groups())!.groups.map(g => g.key)).toEqual([key])
  expect((await groups.chat(key))!.messages.filter(m => m.kind === 'note')).toHaveLength(1)
})

it('首条任务失败后继续，已送达但未保存进度的任务重启也不重复发送', async () => {
  const { c, id, name, dir, groups, host, broken, wait, key, path, start } = await building()
  const send = vi.spyOn(groups, 'say')
  for (const result of ['not-installed', 'signed-out', 'full', 'failed'] as const) {
    send.mockResolvedValueOnce(result)
    expect(await (result === 'not-installed' ? c.approve(id, name, dirname(dir)) : c.resume(id))).toBe(true)
    expect((await broken()).build).toEqual({ done: 4, broken: 'claude' })
    expect(c.forGroup(key)?.step).toBe(0)
  }
  const saved = JSON.parse(await readFile(path, 'utf8'))
  expect(await c.resume(id)).toBe(true)
  await wait(id, 'started')
  await until(async () => expect(await host.texts()).toHaveLength(1))
  await c.shutdown()
  delete saved.build.broken
  // 旧版批准、升级以后才建完的：记录里没有进度，建完时补上，不用再问他做到第几阶段。
  delete saved.approved.progress
  await writeFile(path, JSON.stringify(saved))
  const next = start()
  await next.initialize()
  expect(JSON.parse(await readFile(path, 'utf8')).build).toEqual({ done: 4, broken: 'quit' })
  expect(await next.resume(id)).toBe(true)
  await wait(id, 'started', next)
  expect(next.stageOf(key)!.approved.progress).toEqual({ version: 1, passed: [], started: { 0: id + ':' + saved.approved.at } })
  expect(await host.texts()).toHaveLength(1)
  expect((await groups.chat(key))!.messages.filter(m => m.from === 'me')).toHaveLength(1)
})

it('创建中退出，重启停在断点，重做已完成的提交和清单也只有一份', async () => {
  const { c, id, name, dir, path, changed, start, git, list, wait } = await building()
  const table = '项目 | 说明\n--- | ---\n'
  await writeFile(list, table)
  let shutdown: Promise<void> | undefined
  changed.mockImplementation(() => {
    if (JSON.parse(readFileSync(path, 'utf8')).build?.done === 3) shutdown ??= c.shutdown()
  })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  // 建文件夹、提交要起好几个程序，电脑忙的时候一秒不够。
  await vi.waitFor(() => expect(shutdown).toBeDefined(), { timeout: 20_000 })
  await shutdown
  const saved = JSON.parse(await readFile(path, 'utf8'))
  expect(saved.build).toEqual({ done: 3, broken: 'quit' })
  const previous = await readFile(list, 'utf8')
  expect(previous).toBe(table + '| 资料册 | 整理 \\| 资料 按 \\*类型\\* 查找 |\n')
  saved.build = { done: 1 }
  await writeFile(path, JSON.stringify(saved))
  const next = start()
  expect((await next.read())!.cases[0]?.build).toEqual({ done: 1, broken: 'quit' })
  expect(await next.resume(id)).toBe(true)
  await wait(id, 'started', next)
  expect(await readFile(list, 'utf8')).toBe(previous)
  expect(git('rev-list', '--count', 'HEAD')).toBe('1')
})

it('确认位置改变时拒绝并通知刷新，文件夹已移走但同路径群仍在时也拒绝', async () => {
  const { c, id, dir, name, changed, state } = await building()
  state.folders = [join(dirname(dir), '另一个位置', '项目')]
  changed.mockClear()
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
  expect(changed).toHaveBeenCalled()
  state.folders = [dir]
  expect(await c.checkName(name, id)).toBe('taken')
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
})

it('只在中断时可返回立项书，保留原目录和群，允许换名重批', async () => {
  const { c, id, dir, name, groups, broken, wait, key } = await building()
  vi.spyOn(groups, 'say').mockResolvedValueOnce('failed')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect(await c.back(id)).toBe(false)
  await broken()
  expect(await c.back(id)).toBe(true)
  const ready = await wait(id, 'ready')
  expect(ready.approved).toBeUndefined()
  expect(ready.build).toBeUndefined()
  expect(c.forGroup(key)).toBeUndefined()
  expect(await readFile(join(dir, '产品说明.md'), 'utf8')).toContain(name)
  expect(await c.shelve(id)).toBe(true)
  expect(await c.approve(id, name + '新版', dirname(dir))).toBe(true)
  await wait(id, 'started')
  expect((await groups.groups())!.groups.map(group => group.key).sort()).toEqual([key + '新版'])
  expect(await c.back(id)).toBe(false)
})

it('磁盘无法保存中断状态时仍通知界面，修复后可直接继续', async () => {
  const { c, id, dir, name, groups, path, wait, broken, changed } = await building()
  vi.spyOn(groups, 'registerProject').mockImplementationOnce(async () => {
    await rename(path, path + '.备份')
    await mkdir(path)
    changed.mockClear()
    throw new Error('无法登记')
  })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toEqual({ done: 3, broken: 'other' })
  expect(changed).toHaveBeenCalled()
  await rm(path, { recursive: true })
  expect(await c.resume(id)).toBe(true)
  await wait(id, 'started')
})

it('提交钩子挂起不阻塞其他立项，退出超时终止 Git 并保留断点', async () => {
  const { c, id, dir, name, wait, gitConfig, identity, home, path } = await building()
  const other = (await c.begin('另一项', []))!
  await wait(other, 'ready')
  await writeFile(gitConfig, identity + '[core]\nhooksPath = "' + home + '"\n')
  await writeFile(join(home, 'pre-commit'), '#!/bin/sh\necho $$ > "$HOME/钩子"\nexec sleep 5\n', { mode: 0o700 })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  const pid = await vi.waitFor(async () => Number(await readFile(join(home, '钩子'), 'utf8')), { timeout: 4000 })
  const start = Date.now()
  expect(await c.shelve(other)).toBe(true)
  await c.shutdown()
  expect(Date.now() - start).toBeLessThan(2500)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u))
  expect(JSON.parse(await readFile(path, 'utf8')).build).toEqual({ done: 1, broken: 'quit' })
})

it('退出期限内完成当前步骤时先记下进度，未送出的任务留待用户继续', async () => {
  const { c, id, name, dir, groups, path, key } = await building()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const register = groups.registerProject.bind(groups)
  vi.spyOn(groups, 'registerProject').mockImplementationOnce(async (...args) => {
    const result = await register(...args)
    entered.resolve()
    await release.promise
    return result
  })
  const send = vi.spyOn(groups, 'say')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await entered.promise
  const stopped = c.shutdown()
  release.resolve()
  await stopped
  expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ approved: { key }, build: { done: 4, broken: 'quit' } })
  expect(send).not.toHaveBeenCalled()
})

it('岗位修改独立校验，串行保存；已开的对话和副本使用同一份项目分工，批准记录不变', async () => {
  const { c, host, groups, state, key, id, name, dir, wait, start, notify } = await building()
  Reflect.get(groups, 'options').forGroup = (key: string) => c.forGroup(key)
  const global = join(host.home, 'agent-tools/roles.json')
  await mkdir(dirname(global), { recursive: true })
  const raw = JSON.stringify({ version: 1, note: '保留', roles: { 'agy-plan': { model: '原样' }, 'codex-write': { context: 200000 }, 'codex-review': { effort: 'low' } } })
  await writeFile(global, raw)
  const lead = { agent: 'claude', model: 'fable', effort: 'default' }
  const test = { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'high' }
  expect(await c.setProjectBot(id, 'lead', lead)).toBe(false)
  for (const kind of ['ui', 'test', 'copy']) expect(await c.setBot(id, kind, 'add')).toBe(true)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  const initial = await wait(id, 'started')
  const file = await until(async () => (await host.calls())[0]!.rolesFile)
  const roles = async () => JSON.parse(await readFile(file, 'utf8')).roles
  expect(await roles()).toMatchObject({ 'codex-write': { model: 'alpha', effort: 'high', context: 200000 },
    'codex-read': { model: 'alpha' }, 'agy-copy': { model: 'gemini-4-carbon-high' }, 'agy-plan': { model: '原样' } })
  expect((await roles())['codex-review']).toEqual({ model: 'gemini-4-carbon-high' })
  const saved = await readFile(file)
  await until(() => expect(groups.count).toBe(0))
  for (const [kind, choice] of [['lead', test], ['lead', { ...lead, effort: 'bad' }], ['lead', { ...lead, model: 'bad' }],
    ['lead', { ...lead, context: 1 }], ['lead', { ...lead, write: true }], ['ui', { ...lead, context: 0 }], ['backend', test],
    ['review', { agent: 'codex', model: 'alpha', effort: 'high' }], ['test', 'remove'], ['unknown', lead]]) {
    expect(await c.setProjectBot(id, kind, choice)).toBe(false)
  }
  state.closed = ['antigravity']
  expect(await c.setProjectBot(id, 'test', test)).toBe(false)
  state.closed = []
  expect(await readFile(file)).toEqual(saved)
  notify.mockClear()
  expect(await groups.say(key, '一直干')).toBe('ok')
  await until(async () => expect((await host.texts()).at(-1)).toContain('一直干'))
  expect(await Promise.all([c.setProjectBot(id, 'lead', { ...lead, context: 300000 }), c.setProjectBot(id, 'ui', { ...lead, model: 'opus' }),
    c.setProjectBot(id, 'test', test), c.setProjectBot(id, 'test', test)])).toEqual([true, true, true, true])
  expect(notify).not.toHaveBeenCalled()
  expect(await roles()).toMatchObject({ 'claude-lead': { model: 'fable', context: 300000 }, 'claude-ui': { model: 'opus' }, 'agy-read': { model: 'gemini-4-carbon-high' } })
  const current = await wait(id, 'started', start())
  expect(current.proposal).toEqual(initial.proposal)
  expect(current.approved!.bots).toEqual(c.forGroup(key)!.proposal.bots)
  const messages = (await groups.chat(key))!.messages
  expect(messages.find(m => m.kind === 'note')!.text).toContain('测试（Antigravity')
  expect(messages.filter(m => m.text.includes('改成了') && m.text.startsWith('测试'))).toHaveLength(1)
  expect(await groups.say(key, '继续')).toBe('ok')
  await until(async () => expect((await host.texts()).at(-1)).toContain('岗位分工已更新'))
  expect(await host.calls()).toHaveLength(1)
  await until(() => expect(groups.count).toBe(0))
  expect(await groups.say(key, '下一件')).toBe('ok')
  await until(async () => expect(await host.calls()).toHaveLength(2))
  const last = (await host.calls()).at(-1)!
  expect(last.args).toContain('fable')
  expect(last.args.join(' ')).toContain('model 填 opus')
  expect(last.limit).toBe('300000')
  const thing = await groups.openThing(key, '另做一件')
  expect(thing.state).toBe('ok')
  await until(async () => expect((await host.calls()).at(-1)!.cwd).not.toBe(dir))
  expect((await host.calls()).at(-1)).toMatchObject({ rolesFile: file, limit: '300000' })
  expect(await readFile(global, 'utf8')).toBe(raw)
})

it('首项任务已送达、进度没存上，退回改过再批准会把新要求发出去；同一次批准里继续创建不重发，旧版编号也认', async () => {
  const { c, id, name, dir, path, groups, broken, wait, key, host, dispute, state } = await building()
  const real = groups.say.bind(groups), say = vi.spyOn(groups, 'say')
  const lost = () => say.mockImplementationOnce(async (...args) => {
    const sent = await real(...args as Parameters<typeof real>)
    await rm(path); await mkdir(path)
    return sent
  })
  const mine = async () => (await groups.chat(key))!.messages.filter(m => m.from === 'me')
  const note = '立项书改过，以新的产品说明为准。'
  for (const round of [1, 2, 3]) {
    lost()
    expect(await c.approve(id, name, dirname(dir))).toBe(true)
    await broken()
    await rm(path, { recursive: true })
    await until(() => expect(groups.count).toBe(0))
    // 已经送达的，同一次批准里点「继续创建」不再发。
    lost()
    expect(await c.resume(id)).toBe(true)
    await wait(id, item => !item.build?.broken)
    await broken()
    await rm(path, { recursive: true })
    await until(() => expect(groups.count).toBe(0))
    const sent = await mine()
    expect(sent.map(m => m.text.startsWith(note))).toEqual([false, true, true].slice(0, round))
    // 编号原样交给 Claude Code，要是标准 UUID；每次批准各是各的。
    for (const m of sent) expect(m.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    expect(new Set(sent.map(m => m.id)).size).toBe(round)
    expect(await host.texts()).toHaveLength(round)
    expect((await host.texts()).at(-1)).toContain('请按「产品说明.md」做第一阶段')
    expect(await c.back(id)).toBe(true)
    await wait(id, 'ready')
    expect(await c.pick(id, dispute.id, dispute.options[round % 2]!.id)).toBe(true)
    state.now += 60_000
  }
  // 旧版拿立项编号，或立项编号加批准时间，当消息编号：升级前已经送达、只差记进度的，升级后继续创建也不重发。
  for (const old of [(at: number) => `${id}:${at}`, () => id]) {
    say.mockResolvedValueOnce('failed')
    expect(await c.approve(id, name, dirname(dir))).toBe(true)
    await broken()
    const at = JSON.parse(await readFile(path, 'utf8')).approved.at
    await groups['post'](key, { id: old(at), at, from: 'me', kind: 'say', text: '旧版发的' } as never)
    if (old(at) !== id) lost()
    expect(await c.resume(id)).toBe(true)
    await wait(id, item => item.stage === 'started' || !item.build?.broken)
    if (old(at) === id) break
    await broken()
    await rm(path, { recursive: true })
    expect(await host.texts()).toHaveLength(3)
    expect(await c.back(id)).toBe(true)
    await wait(id, 'ready')
    expect(await c.pick(id, dispute.id, dispute.options[0]!.id)).toBe(true)
    state.now += 60_000
  }
  await wait(id, 'started')
  expect(await host.texts()).toHaveLength(3)
}, 60_000)

it('群消息写入失败，分工文件和立项记录一起退回', async () => {
  const { c, host, groups, key, id, name, path, dir, wait } = await building()
  Reflect.get(groups, 'options').forGroup = (key: string) => c.forGroup(key)
  await c.approve(id, name, dirname(dir))
  await wait(id, 'started')
  await until(async () => expect((await groups.groups())!.groups[0]!.busy).toBe(false))
  const file = await until(async () => (await host.calls())[0]!.rolesFile)
  const before = await Promise.all([readFile(file), readFile(path)])
  const log = join(host.store, (await readdir(host.store)).find(name => name.endsWith('.jsonl'))!)
  await rename(log, log + '.bak')
  await mkdir(log)
  expect(await c.setProjectBot(id, 'lead', { agent: 'claude', model: 'fable', effort: 'default' })).toBe(false)
  expect(await Promise.all([readFile(file), readFile(path)])).toEqual(before)
  expect(c.forGroup(key)?.changed).toBeUndefined()
  expect((await groups.chat(key))!.messages.some(m => m.text.includes('改成了'))).toBe(false)
})

it('分工随对话登记，重开不重复，再改才通知，新对话和副本只在交接里带一次', async () => {
  const { c, host, groups, id, key, dir, name, wait } = await building()
  const bind = (g: typeof groups) => { Reflect.get(g, 'options').forGroup = (k: string) => c.forGroup(k) }
  bind(groups)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  await until(() => expect(groups.count).toBe(0))
  const change = (model: string) => c.setProjectBot(id, 'lead', { agent: 'claude', model, effort: 'default' })
  const send = async (g: typeof groups, text: string) => {
    expect(await g.say(key, text)).toBe('ok')
    await until(async () => expect((await host.texts()).at(-1)).toContain(text))
    await until(() => expect(g.count).toBe(0))
    const sent = (await host.texts()).at(-1)!
    // 不管前面加了什么，总览里只显示他说的这句。
    expect(humanText(sent, 'claude')).toBe(text)
    return sent
  }
  expect(await change('fable')).toBe(true)
  expect(await send(groups, '第二轮')).toContain('岗位分工已更新')
  await groups.shutdown()
  const again = host.open()
  bind(again)
  expect.soft(await send(again, '第三轮')).not.toContain('岗位分工已更新')
  expect(await change('opus')).toBe(true)
  expect(await send(again, '第四轮')).toContain('岗位分工已更新')
  await again.shutdown()
  const session = JSON.parse(await readFile(join(host.store, 'groups.json'), 'utf8'))[key].session
  await rm(join(host.project, session + '.jsonl'))
  const fresh = host.open()
  bind(fresh)
  const next = await send(fresh, '第五轮')
  expect(next).toMatch(/^本项目以/u)
  expect(next).toContain('模型 opus')
  expect((await fresh.openThing(key, '单独做')).state).toBe('ok')
  await until(async () => expect((await host.texts()).at(-1)).toContain('单独做'))
  const copy = (await host.texts()).at(-1)!
  expect(copy).toContain('模型 opus')
  expect(copy).not.toContain('岗位分工已更新')
  expect(humanText(copy, 'claude')).toBe('单独做')
})

it('首项任务失败退回后保留登记和消息，只有原立项可同名接回一个项目', async () => {
  const { c, id, name, dir, host, groups, broken, wait, key, start, state } = await building()
  vi.spyOn(groups, 'say').mockResolvedValueOnce('failed')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await broken()
  const messages = (await groups.chat(key))!.messages
  expect(await c.back(id)).toBe(true)
  expect.soft(JSON.parse(await readFile(join(host.store, 'groups.json'), 'utf8'))[key]).toEqual({ dir, added: name })
  expect.soft((await groups.groups())!.groups).toEqual([])
  await c.shutdown()
  const next = start()
  state.folders = await groups.folders()
  expect(await next.checkName(name, '12345678-0000-4000-8000-000000000001')).toBe('taken')
  const marker = join(dir, '.git/monitor-case')
  await writeFile(marker, '另一个编号')
  expect(await next.checkName(name, id)).toBe('taken')
  expect(await next.approve(id, name, dirname(dir))).toBe(false)
  await writeFile(marker, id)
  expect(await next.checkName(name, id)).toBe('ok')
  expect(await next.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started', next)
  expect((await groups.groups())!.groups.map(g => g.key)).toEqual([key])
  expect((await groups.chat(key))!.messages.filter(m => m.kind === 'note')).toEqual(messages)
})

it.each(['', '没提交', '已提交'])('退回后改了立项书再用原名批准，产品说明和立项通知换成新的，用户改过的文件保留 %s', async edited => {
  const { c, id, name, dir, git, groups, broken, wait, key, dispute } = await building()
  vi.spyOn(groups, 'say').mockResolvedValueOnce('failed')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await broken()
  const file = join(dir, '产品说明.md'), before = await readFile(file, 'utf8')
  expect(before).toContain('在线')
  expect(await c.back(id)).toBe(true)
  expect(await c.pick(id, dispute.id, dispute.options[0]!.id)).toBe(true)
  expect(await c.setBot(id, 'review', 'remove')).toBe(true)
  if (edited) await writeFile(file, '我自己写的')
  if (edited === '已提交') git('-c', 'user.name=我', '-c', 'user.email=me@example.com', 'commit', '-qam', '改产品说明')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  const after = await readFile(file, 'utf8')
  if (edited) expect(after).toBe('我自己写的')
  else {
    expect(after).not.toBe(before)
    expect(after).not.toContain('## 分歧选择\n\n以下为负责人批准的选择。与上文不一致时，以这里为准。\n\n- 如何保存 — 在线')
    expect(after).toContain('岗位分工（2 个岗位）')
  }
  expect(git('status', '--porcelain')).toBe(edited === '没提交' ? 'M "' + git('ls-files', '--', '产品说明.md').replaceAll('"', '') + '"' : '')
  Reflect.get(groups, 'options').forGroup = (k: string) => c.forGroup(k)
  expect((await groups.chat(key))!.messages.filter(m => m.kind === 'note').map(m => m.text)).toEqual([expect.not.stringContaining('审查')])
})

it.each(['写规则', '记清单', '退出'])('断在登记项目群之前也能退回，改完用原名接回同一个文件夹，沿用最新内容：%s', async at => {
  const { c, id, name, dir, git, gitConfig, identity, list, start, broken, wait, dispute, state, groups } = await building()
  if (at === '记清单') { await writeFile(list, '| 项目 |\n| --- |\n'); await mkdir(list + '.lock') }
  else await writeFile(gitConfig, '')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  if (at !== '退出') await broken()
  let next = c
  if (at === '退出') { await c.shutdown(); next = start(); await wait(id, item => item.build?.broken, next) }
  expect(await next.back(id)).toBe(true)
  expect(await next.pick(id, dispute.id, dispute.options[0]!.id)).toBe(true)
  await writeFile(gitConfig, identity)
  await rm(list + '.lock', { recursive: true, force: true })
  expect(await next.checkName(name, '12345678-0000-4000-8000-000000000001')).toBe('taken')
  expect(await next.checkName(name, id)).toBe('ok')
  expect(await next.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started', next)
  expect(await readFile(join(dir, '产品说明.md'), 'utf8')).toContain('如何保存 — 本地')
  expect(git('show', 'HEAD:产品说明.md')).toContain('如何保存 — 本地')
  expect(git('status', '--porcelain')).toBe('')
  expect((await readdir(dirname(dir))).filter(entry => entry !== 'README.md')).toEqual([name])
  state.folders = await groups.folders()
  expect(state.folders).toEqual([dir])
})

it.each([false, true])('接回后又断在写规则，再退回仍能用原名，接回的还是同一个群（中途自己改过文件：%s）', async edited => {
  const { c, id, name, dir, git, gitConfig, identity, groups, broken, wait, dispute, key } = await building()
  vi.spyOn(groups, 'say').mockResolvedValueOnce('failed')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await broken()
  expect(await c.back(id)).toBe(true)
  expect(await c.pick(id, dispute.id, dispute.options[0]!.id)).toBe(true)
  await writeFile(gitConfig, '')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toMatchObject({ done: 1, broken: 'identity' })
  expect(await c.back(id)).toBe(true)
  await writeFile(gitConfig, identity)
  expect(await c.setBot(id, 'review', 'remove')).toBe(true)
  const file = join(dir, '产品说明.md')
  if (edited) await writeFile(file, '我自己写的')
  expect(await c.checkName(name, id)).toBe('ok')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  const text = await readFile(file, 'utf8')
  if (edited) expect(text).toBe('我自己写的')
  else {
    expect(text).toContain('岗位分工（2 个岗位）')
    expect(git('status', '--porcelain')).toBe('')
  }
  expect((await groups.groups())!.groups.map(group => group.key)).toEqual([key])
})

it('换过名字又断一次，两个名字都能接回自己建的文件夹，别人的和照抄标记的都不接', async () => {
  const { c, id, name, dir, git, gitConfig, identity, start, broken, wait } = await building()
  const home = dirname(dir), second = name + '二', other = '12345678-0000-4000-8000-000000000001'
  await writeFile(gitConfig, '')
  for (const used of [name, second]) {
    expect(await c.approve(id, used, home)).toBe(true)
    await broken()
    expect(await c.back(id)).toBe(true)
  }
  await c.shutdown()
  const next = start()
  for (const used of [name, second]) {
    expect(await next.checkName(used, id)).toBe('ok')
    expect(await next.checkName(used, other)).toBe('taken')
  }
  // 里面的标记一样，但不是这个立项建的。
  await mkdir(join(home, '抄来的/.git'), { recursive: true })
  await writeFile(join(home, '抄来的/.git/monitor-case'), id)
  expect(await next.checkName('抄来的', id)).toBe('taken')
  const marker = join(dir, '.git/monitor-case')
  await writeFile(marker, other)
  expect(await next.checkName(name, id)).toBe('taken')
  expect(await next.approve(id, name, home)).toBe(false)
  await writeFile(marker, id)
  await writeFile(gitConfig, identity)
  expect(await next.approve(id, name, home)).toBe(true)
  await wait(id, 'started', next)
  expect(git('status', '--porcelain')).toBe('')
  expect(await next.checkName(second, id)).toBe('taken')
  expect((await next.read())!.cases[0]).not.toHaveProperty('returnedDirs')
  await next.shutdown()
})

it('以前退回时只记了一个文件夹的立项，升级后仍能用原名接回', async () => {
  const { c, id, name, dir, gitConfig, start, broken, path } = await building()
  await writeFile(gitConfig, '')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await broken()
  expect(await c.back(id)).toBe(true)
  await c.shutdown()
  const { returnedDirs, ...saved } = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...saved, returnedDir: dir }))
  const next = start()
  expect(await next.checkName(name, id)).toBe('ok')
  await next.shutdown()
})

it('接回后断在写规则，修好直接继续，项目里不留下像是撤回的暂存', async () => {
  const { c, id, name, dir, git, gitConfig, identity, groups, broken, wait, dispute } = await building()
  vi.spyOn(groups, 'say').mockResolvedValueOnce('failed')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await broken()
  expect(await c.back(id)).toBe(true)
  expect(await c.pick(id, dispute.id, dispute.options[0]!.id)).toBe(true)
  await writeFile(gitConfig, '')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await broken()
  await writeFile(gitConfig, identity)
  expect(await c.resume(id)).toBe(true)
  await wait(id, 'started')
  expect(git('status', '--porcelain')).toBe('')
})

it('改立项书时那一家的模型清单没取到，使用者选好的岗位原样留着', async () => {
  const { c, config, wait } = await fixture({ 汇总立项书: { ...book, disputes: [] } })
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  const mine = { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'high' }
  expect(await c.setBot(id, 'review', mine)).toBe(true)
  await config({ 修改立项书: { ...book, disputes: [], bots: [bot('lead', 'claude', 'opus'), bot('backend'), { ...bot('review'), ...mine }], done: [...book.done, '检查'], changes: ['增加检查'] } })
  const kept = settings.models.antigravity
  settings.models.antigravity = []
  try {
    expect(await c.revise(id, '加一条成功标准')).toBe(true)
    const next = (await wait(id, item => item.proposal?.version === 2)).proposal!
    expect(next.bots.find(b => b.kind === 'review')).toMatchObject(mine)
    expect(next.bots.filter(b => b.changed)).toEqual([])
    expect(next.changes).toEqual(['增加检查'])
  } finally { settings.models.antigravity = kept }
})

it('改立项书时程序换了岗位：写进改了什么并标成刚改的；交回的和上一版一样就不标', () => {
  const plain = { ...book, disputes: [], changes: ['改名'] }
  const old = proposal(plain, settings, { antigravity: {} } as never)
  expect(old.bots.map(b => [b.agent, b.changed])).toEqual([['claude', undefined], ['codex', undefined], ['antigravity', undefined]])
  expect(old.changes).toEqual([])
  const bots = [bot('lead', 'claude', 'opus'), bot('backend'), bot('review', 'antigravity', 'gemini-4-carbon')]
  const next = (rows: unknown[], models = settings.models, off: ('codex' | 'antigravity')[] = []) =>
    proposal({ ...plain, bots: rows }, { ...settings, models }, { antigravity: {} } as never, old, off)
  expect(next(bots)).toMatchObject({ changes: ['改名'] })
  expect(next(bots).bots.some(b => b.changed)).toBe(false)
  // 关掉了、型号没了、清单没取到又不是上一版那一个、两个岗位撞到同一家。
  const closed = next(bots, { ...settings.models, antigravity: [] }, ['antigravity'])
  expect(closed.changes[1]).toBe('review由 Antigravity 换成 Claude Code，因为 Antigravity 已在设置中关闭。')
  expect(closed.bots.map(b => b.changed)).toEqual([undefined, undefined, true])
  const gone = next(bots, { ...settings.models, antigravity: [{ id: 'gemini-4-new', name: '新模型', efforts: ['high'] }] })
  expect(gone.bots[2]).toMatchObject({ agent: 'antigravity', model: 'gemini-4-new', changed: true })
  expect(gone.changes[1]).toBe('review的模型由 gemini-4-carbon 换成 新模型，因为原来的模型已不在清单里。')
  const clash = next([bots[0], { ...bots[2], kind: 'backend', name: 'backend' }, bots[2]])
  expect(clash.bots.map(b => b.agent)).toEqual(['claude', 'antigravity', 'codex'])
  expect(clash.changes[1]).toBe('review由 Antigravity 换成 Codex，因为功能开发和审查不能由同一家承担。')
  // 使用者要求换的由汇总的那家自己写进改动，程序只标出来，不重复说。
  const asked = next([bots[0], { ...bot('backend', 'antigravity', 'gemini-4-carbon') }, bot('review', 'codex', 'alpha')])
  expect(asked.changes).toEqual(['改名'])
  expect(asked.bots.map(b => b.changed)).toEqual([undefined, true, true])
})

it('立项书生成、备选、手动改派和项目改派均排除脚本不认的审查模型', async () => {
  const bad = { id: 'other', name: '其他', efforts: ['high'] }
  const local = structuredClone(settings)
  local.models.antigravity.unshift(bad)
  local.roles.find(r => r.id === 'agy-read')!.model = bad.id
  const candidate = bot('review', 'antigravity', bad.id)
  for (const bots of [[book.bots[0], candidate], [book.bots[0]]]) {
    const p = proposal({ ...book, disputes: [], bots }, local, { antigravity: {} } as never)
    expect.soft([...p.bots, ...p.spares].find(b => b.kind === 'review')!.model).toBe('gemini-4-carbon')
  }
  const { c, id, name, dir, wait } = await building()
  Reflect.get(c, 'options').roles.read = async () => local
  const choice = { agent: candidate.agent, model: candidate.model, effort: candidate.effort }
  expect.soft(await c.setBot(id, 'review', choice)).toBe(false)
  await c.setBot(id, 'review', { ...choice, model: 'gemini-4-carbon' })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  expect(await c.setProjectBot(id, 'review', choice)).toBe(false)
})

it('没有专用角色的岗位生成和修改时沿用默认分工，旧记录的型号和强度不交给总负责', () => {
  const ui = bot('ui')
  const input = { ...book, disputes: [], bots: [...book.bots, ui] }
  const p = proposal(input, settings, {})
  expect(p.bots.at(-1)).toMatchObject({ agent: 'codex', model: '', effort: '' })
  const revised = proposal({ ...input, bots: p.bots, changes: ['更新'] }, settings, {}, p)
  expect(revised.bots.at(-1)).toMatchObject({ agent: 'codex', model: '', effort: '' })
  Object.assign(p.bots.at(-1)!, { model: '旧型号', modelName: '历史型号', effort: 'high' })
  const told = duties(p).split('\n').at(-1)!
  expect(told).toContain('Codex，跟随默认分工')
  expect(told).not.toMatch(/型号|思考强度/u)
})
